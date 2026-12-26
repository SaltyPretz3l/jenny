'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createJennyShellBridge } = require('../services/ipc-contract');
const { registerAuxiliaryIpcHandlers } = require('../services/auxiliary-ipc-handlers');
const { pngBytes } = require('./helpers/png-bytes');

const artifact = {
  status: 'available',
  artifact_kind: 'image',
  mime_type: 'image/png',
  file_name: 'generated.png',
  absolute_path: path.join(os.tmpdir(), 'resolved-image.png'),
};

function createHarness(overrides = {}) {
  const calls = [];
  const image = { isEmpty: () => false };
  const dependencies = {
    artifactService: {
      async resolveArtifact(...args) {
        calls.push(['resolve', ...args]);
        return artifact;
      },
    },
    dialog: {
      async showSaveDialog(...args) {
        calls.push(['dialog', ...args]);
        return { canceled: false, filePath: 'chosen.png' };
      },
    },
    clipboard: { writeImage: (value) => calls.push(['clipboard', value]) },
    nativeImage: {
      createFromPath(filePath) {
        calls.push(['image', filePath]);
        return image;
      },
    },
    fs: { promises: { copyFile: async (...args) => calls.push(['copy', ...args]), readFile: async () => pngBytes() } },
    ...overrides,
  };
  const { createArtifactFileActions } = require('../services/artifact-file-actions');
  return { actions: createArtifactFileActions(dependencies), calls, image, dependencies };
}

test('saveAs copies the resolved file to the selected destination with a live parent window', async (t) => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jenny-artifact-actions-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source.png');
  const destination = path.join(directory, 'saved.png');
  const bytes = Buffer.from([137, 80, 78, 71, 0, 255]);
  await fs.promises.writeFile(source, bytes);
  const win = { isDestroyed: () => false };
  const { actions, calls } = createHarness({
    fs,
    getMainWindow: () => win,
    artifactService: {
      async resolveArtifact(...args) {
        calls.push(['resolve', ...args]);
        return { ...artifact, absolute_path: source };
      },
    },
    dialog: {
      async showSaveDialog(...args) {
        calls.push(['dialog', ...args]);
        return { canceled: false, filePath: destination };
      },
    },
  });
  assert.deepEqual(await actions.saveAs('session-a', 'artifact-a'), { ok: true });
  assert.deepEqual(await fs.promises.readFile(destination), bytes);
  assert.deepEqual(await fs.promises.readFile(source), bytes);
  assert.deepEqual(calls, [
    ['resolve', 'session-a', 'artifact-a'],
    ['dialog', win, {
      defaultPath: 'generated.png', filters: [{ name: 'PNG image', extensions: ['png'] }],
    }],
    ['resolve', 'session-a', 'artifact-a'],
  ]);
});

test('saveAs re-resolves after the dialog and refuses an artifact that moved, vanished or fails to resolve', async () => {
  for (const later of [{ ...artifact, absolute_path: path.join(os.tmpdir(), 'elsewhere.png') },
    { ...artifact, status: 'missing' }, null]) {
    let resolves = 0;
    const { actions, calls } = createHarness({ artifactService: { async resolveArtifact() {
      resolves += 1;
      if (resolves === 1) return artifact;
      if (!later) throw new Error('gone');
      return later;
    } } });
    assert.deepEqual(await actions.saveAs('session-a', 'artifact-a'), { ok: false, reason: 'artifact_unavailable' });
    assert.equal(resolves, 2);
    assert.equal(calls.some((call) => call[0] === 'copy'), false);
  }
});

test('saveAs cancellation or a missing destination copies nothing', async () => {
  for (const result of [{ canceled: true, filePath: 'ignored.png' }, { canceled: false }]) {
    const { actions, calls } = createHarness({ dialog: { showSaveDialog: async () => result } });
    assert.deepEqual(await actions.saveAs('session-a', 'artifact-a'), { ok: false, canceled: true });
    assert.deepEqual(calls, [['resolve', 'session-a', 'artifact-a']]);
  }
});

test('both actions short-circuit unavailable artifacts before dialog, decoding, or copying', async () => {
  for (const method of ['saveAs', 'copyImage']) {
    const { actions, calls } = createHarness({
      artifactService: { resolveArtifact: async () => ({ ...artifact, status: 'missing' }) },
    });
    assert.deepEqual(await actions[method]('session-a', 'artifact-a'), {
      ok: false, reason: 'artifact_unavailable',
    });
    assert.deepEqual(calls, []);
  }
});

test('saveAs uses PNG MIME filters, other file extensions, or no filters without an extension', async () => {
  for (const [fileName, mimeType, filters] of [
    ['generated.bin', 'image/png', [{ name: 'PNG image', extensions: ['png'] }]],
    ['generated.jpeg', 'image/jpeg', [{ name: 'File', extensions: ['jpeg'] }]],
    ['generated', 'application/octet-stream', undefined],
  ]) {
    const { actions, calls } = createHarness({
      artifactService: {
        resolveArtifact: async () => ({ ...artifact, file_name: fileName, mime_type: mimeType }),
      },
    });
    assert.deepEqual(await actions.saveAs('session-a', 'artifact-a'), { ok: true });
    const options = { defaultPath: fileName };
    if (filters) options.filters = filters;
    assert.deepEqual(calls, [['dialog', options], ['copy', artifact.absolute_path, 'chosen.png']]);
  }
});

test('saveAs uses the unparented dialog overload without a live BrowserWindow', async () => {
  for (const getMainWindow of [undefined, () => null, () => ({ isDestroyed: () => true }), () => ({})]) {
    const { actions, calls } = createHarness({ getMainWindow });
    await actions.saveAs('session-a', 'artifact-a');
    assert.deepEqual(calls[1], ['dialog', {
      defaultPath: 'generated.png', filters: [{ name: 'PNG image', extensions: ['png'] }],
    }]);
  }
});

test('copyImage decodes the resolved image and writes it to the clipboard', async () => {
  const { actions, calls, image } = createHarness();
  assert.deepEqual(await actions.copyImage('session-a', 'artifact-a'), { ok: true });
  assert.deepEqual(calls, [
    ['resolve', 'session-a', 'artifact-a'], ['image', artifact.absolute_path], ['clipboard', image],
  ]);
});

test('copyImage awaits the async clipboard write and surfaces its rejection', async () => {
  const { actions } = createHarness({
    clipboard: { writeImage: async () => { throw new Error('clipboard busy'); } },
  });
  await assert.rejects(actions.copyImage('session-a', 'artifact-a'), /clipboard busy/);
});

test('copyImage refuses a non-image artifact before decoding', async () => {
  const { actions, calls } = createHarness({
    artifactService: { resolveArtifact: async () => ({ ...artifact, artifact_kind: 'text' }) },
  });
  assert.deepEqual(await actions.copyImage('session-a', 'artifact-a'), { ok: false, reason: 'not_an_image' });
  assert.deepEqual(calls, []);
});

test('JB-361: copyImage never decodes a picture whose header names a huge size', async () => {
  const { actions, calls } = createHarness({ fs: { promises: { readFile: async () => pngBytes('', { width: 40000, height: 40000 }) } } });
  assert.deepEqual(await actions.copyImage('session-a', 'artifact-a'), { ok: false, reason: 'image_unreadable' });
  assert.equal(calls.some(([name]) => name === 'image' || name === 'clipboard'), false);
});

test('copyImage reports empty images without writing the clipboard', async () => {
  const { actions, calls } = createHarness({
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  });
  assert.deepEqual(await actions.copyImage('session-a', 'artifact-a'), { ok: false, reason: 'image_unreadable' });
  assert.deepEqual(calls, [['resolve', 'session-a', 'artifact-a']]);
});

test('both actions propagate the original resolveArtifact rejection without side effects', async () => {
  const error = Object.assign(new Error('Artifact lookup rejected'), { code: 'CMP-ARTIFACT-0001' });
  for (const method of ['saveAs', 'copyImage']) {
    const { actions, calls } = createHarness({
      artifactService: { resolveArtifact: async () => { throw error; } },
    });
    await assert.rejects(actions[method]('session-a', 'artifact-a'), (caught) => caught === error);
    assert.deepEqual(calls, []);
  }
});

test('saveAs reports a copy failure without the paths from the Node error', async () => {
  const error = new Error("EPERM: operation not permitted, copyfile 'C:/scratch/img.png' -> 'D:/out.png'");
  const { actions } = createHarness({ fs: { promises: { copyFile: async () => { throw error; } } } });
  assert.deepEqual(await actions.saveAs('session-a', 'artifact-a'), { ok: false, reason: 'copy_failed' });
});

test('openWith resolves identifiers and hands only validated raster image paths to the adapter', async () => {
  const { actions, calls } = createHarness({ openWithAdapter: {
    capabilities: () => ({ openWith: true }),
    openWith: async (filePath) => { calls.push(['open-with', filePath]); return { ok: false, canceled: true }; },
  } });
  assert.deepEqual(actions.capabilities(), { openWith: true });
  assert.deepEqual(await actions.openWith('source-session', 'image-id'), { ok: false, canceled: true });
  assert.deepEqual(calls, [['resolve', 'source-session', 'image-id'], ['open-with', artifact.absolute_path]]);
});

test('openWith refuses unavailable, dangerous, mismatched or non-raster metadata', async () => {
  for (const override of [
    { status: 'missing' }, { artifact_kind: 'text' }, { absolute_path: path.join(os.tmpdir(), 'image.exe') },
    { file_name: 'image.svg', mime_type: 'image/svg+xml' }, { mime_type: 'application/octet-stream' },
    { absolute_path: path.join(os.tmpdir(), 'image.cmd') },
  ]) {
    let opened = false;
    const { actions } = createHarness({ artifactService: { resolveArtifact: async () => ({ ...artifact, ...override }) },
      openWithAdapter: { capabilities: () => ({ openWith: true }), openWith: () => { opened = true; } } });
    assert.deepEqual(await actions.openWith('s', 'a'), { ok: false, reason: override.status ? 'artifact_unavailable' : 'not_an_image' });
    assert.equal(opened, false);
  }
});

test('openWith reports unsupported platforms and redacts native errors', async () => {
  const unsupported = createHarness({ openWithAdapter: { capabilities: () => ({ openWith: false }) } });
  assert.deepEqual(await unsupported.actions.openWith('s', 'a'), { ok: false, reason: 'unsupported' });
  assert.deepEqual(unsupported.calls, []);
  const failed = createHarness({ openWithAdapter: { capabilities: () => ({ openWith: true }),
    openWith: async () => { throw new Error('native failure C:/private/image.png'); } } });
  assert.deepEqual(await failed.actions.openWith('s', 'a'), { ok: false, reason: 'open_with_failed' });
});

test('preload artifact actions invoke the registered main handlers with session and artifact IDs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-artifact-copy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const onDisk = { ...artifact, absolute_path: path.join(dir, 'generated.png') };
  fs.writeFileSync(onDisk.absolute_path, pngBytes());
  const handlers = new Map();
  const calls = [];
  const image = { isEmpty: () => false };
  registerAuxiliaryIpcHandlers({
    ipcAuthorization: { authorize: () => true },
    ipcMainLike: { handle: (channel, handler) => handlers.set(channel, handler) },
    backendService: { chatgptAuthService: {} },
    artifactService: {
      async resolveArtifact(...args) {
        calls.push(['resolve', ...args]);
        return onDisk;
      },
    },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    clipboard: { writeImage: (value) => calls.push(['clipboard', value]) },
    nativeImage: { createFromPath: () => image },
  });
  const bridge = createJennyShellBridge({
    ipcRenderer: {
      invoke(channel, ...args) {
        calls.push(['invoke', channel, ...args]);
        return handlers.get(channel)({}, ...args);
      },
    },
  });
  assert.deepEqual(await bridge.artifacts.saveAs('session-a', 'artifact-a'), { ok: false, canceled: true });
  assert.deepEqual(await bridge.artifacts.copyImage('session-a', 'artifact-a'), { ok: true });
  assert.deepEqual(calls, [
    ['invoke', 'artifacts:save-as', 'session-a', 'artifact-a'],
    ['resolve', 'session-a', 'artifact-a'],
    ['invoke', 'artifacts:copy-image', 'session-a', 'artifact-a'],
    ['resolve', 'session-a', 'artifact-a'],
    ['clipboard', image],
  ]);
});
