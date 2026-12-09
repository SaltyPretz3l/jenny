'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildWorkerContext, FILES } = require('../scripts/packaging/build-command-worker-context');
test('packaged worker context is closed, reproducible and rejects tampering', async t => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jenny-worker-context-test-'));
 t.after(() => fs.rm(root, { recursive: true, force: true }));
 const sourceRoot = path.join(root, 'resources', 'command-worker');
 for (const relative of FILES) {
  const target = path.join(sourceRoot, relative); await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(path.join(__dirname, '..', relative), target);
 }
 const outputDirectory = path.join(root, 'staging');
 const first = await buildWorkerContext({ sourceRoot, outputDirectory });
 assert.deepEqual(await buildWorkerContext({ sourceRoot, outputDirectory }), first);
 assert.equal(FILES.some(file => /auth|browser|credential|host-/.test(file)), false);
 const relay = path.join(first.directory, 'server/worker/relay.py');
 await fs.writeFile(relay, 'tampered');
 await assert.rejects(buildWorkerContext({ sourceRoot, outputDirectory }), /target_changed/);
 const manifest = path.join(sourceRoot, 'config/command-worker-image.json');
 const invalid = JSON.parse(await fs.readFile(manifest, 'utf8')); invalid.base_image = 'node:latest';
 await fs.writeFile(manifest, JSON.stringify(invalid));
 await assert.rejects(buildWorkerContext({ sourceRoot, outputDirectory }), /manifest_invalid/);
});

async function stagedSource(t) {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jenny-worker-manifest-test-'));
 t.after(() => fs.rm(root, { recursive: true, force: true }));
 const sourceRoot = path.join(root, 'resources', 'command-worker');
 for (const relative of FILES) {
  const target = path.join(sourceRoot, relative); await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(path.join(__dirname, '..', relative), target);
 }
 return { sourceRoot, outputDirectory: path.join(root, 'staging') };
}
async function rewrite(sourceRoot, relative, change) {
 const file = path.join(sourceRoot, relative);
 await fs.writeFile(file, change(await fs.readFile(file, 'utf8')));
}
const PINNED = {
 'linux/amd64': 'sha256:' + 'a'.repeat(64),
 'linux/arm64': 'sha256:' + 'b'.repeat(64),
};
test('the worker manifest accepts exactly the amd64 and arm64 index entries and a platform-free FROM', async t => {
 const source = await stagedSource(t);
 await rewrite(source.sourceRoot, 'Dockerfile.worker', text => text.replace(/^(FROM )--platform=\S+ /mu, '$1'));
 assert.doesNotMatch(await fs.readFile(path.join(source.sourceRoot, 'Dockerfile.worker'), 'utf8'), /--platform/u);
 await rewrite(source.sourceRoot, 'config/command-worker-image.json', text => {
  const manifest = JSON.parse(text); delete manifest.platform; manifest.platforms = PINNED;
  return JSON.stringify(manifest);
 });
 const built = await buildWorkerContext(source);
 assert.match(built.digest, /^[a-f0-9]{64}$/u);
});
test('the shipped worker files carry both platforms and no platform flag', async () => {
 const manifest = JSON.parse(await fs.readFile(path.join(__dirname, '..', 'config/command-worker-image.json'), 'utf8'));
 assert.deepEqual(Object.keys(manifest.platforms).sort(), ['linux/amd64', 'linux/arm64']);
 assert.equal('platform' in manifest, false);
 const dockerfile = await fs.readFile(path.join(__dirname, '..', 'Dockerfile.worker'), 'utf8');
 const froms = dockerfile.split(/\r?\n/u).filter(line => line.startsWith('FROM'));
 assert.deepEqual(froms, ['FROM ' + manifest.base_image]);
});
test('the worker manifest gate refuses a bad platform table or a Dockerfile that still pins a platform', async t => {
 const cases = {
  'a third platform': manifest => { manifest.platforms['linux/s390x'] = 'sha256:' + 'c'.repeat(64); },
  'a missing platform': manifest => { delete manifest.platforms['linux/arm64']; },
  'a value that is not a digest': manifest => { manifest.platforms['linux/arm64'] = 'latest'; },
  'a platform table that is not an object': manifest => { manifest.platforms = ['linux/amd64', 'linux/arm64']; },
  'the retired single platform key': manifest => { manifest.platform = 'linux/amd64'; },
 };
 for (const [label, change] of Object.entries(cases)) {
  const source = await stagedSource(t);
  await rewrite(source.sourceRoot, 'config/command-worker-image.json', text => {
   const manifest = JSON.parse(text); manifest.platforms = { ...PINNED }; delete manifest.platform; change(manifest);
   return JSON.stringify(manifest);
  });
  await assert.rejects(buildWorkerContext(source), /worker_image_manifest_invalid/u, label);
 }
 const pinned = await stagedSource(t);
 await rewrite(pinned.sourceRoot, 'config/command-worker-image.json', text => {
  const manifest = JSON.parse(text); manifest.platforms = { ...PINNED }; delete manifest.platform;
  return JSON.stringify(manifest);
 });
 await rewrite(pinned.sourceRoot, 'Dockerfile.worker', text => text.replace(/^FROM /mu, 'FROM --platform=linux/amd64 '));
 await assert.rejects(buildWorkerContext(pinned), /worker_image_manifest_invalid/u);
 const second = await stagedSource(t);
 await rewrite(second.sourceRoot, 'config/command-worker-image.json', text => {
  const manifest = JSON.parse(text); manifest.platforms = { ...PINNED }; delete manifest.platform;
  return JSON.stringify(manifest);
 });
 await rewrite(second.sourceRoot, 'Dockerfile.worker', text => text + '\nFROM --platform=linux/arm64 scratch\n');
 await assert.rejects(buildWorkerContext(second), /worker_image_manifest_invalid/u);
});
