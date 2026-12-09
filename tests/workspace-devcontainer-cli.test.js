'use strict';
// new-test-file: new surface (row 224 D1): finding the devcontainer CLI and docker on a PATH

const assert = require('node:assert/strict');
const test = require('node:test');

const { findDevcontainerTools } = require('../services/workspace-devcontainer-cli');

// An in-memory file system: only the listed files exist; `links` maps a link to its real path.
function memFs(files, { platform = 'win32', links = {} } = {}) {
  const fold = (p) => (platform === 'win32' ? p.toLowerCase().replace(/\//g, '\\') : p);
  const set = new Set(files.map(fold));
  return {
    statSync(p) {
      if (!set.has(fold(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
    accessSync() {},
    realpathSync(p) {
      if (!set.has(fold(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return links[p] ?? p;
    },
  };
}

const NPM = 'C:\\Users\\me\\AppData\\Roaming\\npm';
const SCRIPT = `${NPM}\\node_modules\\@devcontainers\\cli\\devcontainer.js`;

test('a win32 npm launcher is resolved to the node beside it and the package script', () => {
  const fsImpl = memFs([`${NPM}\\devcontainer.cmd`, SCRIPT, `${NPM}\\node.exe`, 'C:\\nodejs\\node.exe']);
  const found = findDevcontainerTools({ env: { PATH: `${NPM};C:\\nodejs` }, platform: 'win32', fsImpl });
  assert.deepEqual(found.cli, { program: `${NPM}\\node.exe`, args: [SCRIPT] });
});

test('a win32 launcher with no node beside it uses the first node.exe on PATH', () => {
  const fsImpl = memFs([`${NPM}\\devcontainer.cmd`, SCRIPT, 'C:\\other\\node.exe', 'C:\\nodejs\\node.exe']);
  const found = findDevcontainerTools({ env: { PATH: `${NPM};C:\\other;C:\\nodejs` }, platform: 'win32', fsImpl });
  assert.deepEqual(found.cli, { program: 'C:\\other\\node.exe', args: [SCRIPT] });
});

test('a launcher whose package script is missing is skipped and the search goes on', () => {
  const second = 'D:\\tools';
  const secondScript = `${second}\\node_modules\\@devcontainers\\cli\\devcontainer.js`;
  const fsImpl = memFs([
    `${NPM}\\devcontainer.cmd`, `${NPM}\\node.exe`,
    `${second}\\devcontainer.cmd`, secondScript, `${second}\\node.exe`,
  ]);
  const found = findDevcontainerTools({ env: { PATH: `${NPM};${second}` }, platform: 'win32', fsImpl });
  assert.deepEqual(found.cli, { program: `${second}\\node.exe`, args: [secondScript] });
});

test('a win32 launcher with no node anywhere is not a result, and a .cmd is never the program', () => {
  const fsImpl = memFs([`${NPM}\\devcontainer.cmd`, SCRIPT]);
  const found = findDevcontainerTools({ env: { PATH: NPM }, platform: 'win32', fsImpl });
  assert.equal(found.cli, null);
});

test('a devcontainer.exe on PATH is the program with no arguments', () => {
  const fsImpl = memFs(['C:\\bin\\devcontainer.exe']);
  const found = findDevcontainerTools({ env: { PATH: 'C:\\bin' }, platform: 'win32', fsImpl });
  assert.deepEqual(found.cli, { program: 'C:\\bin\\devcontainer.exe', args: [] });
});

test('on posix the first devcontainer file is used by its real path', () => {
  const fsImpl = memFs(['/usr/local/bin/devcontainer', '/opt/cli/devcontainer.js', '/usr/bin/devcontainer'], {
    platform: 'linux',
    links: { '/usr/local/bin/devcontainer': '/opt/cli/devcontainer.js' },
  });
  const found = findDevcontainerTools({ env: { PATH: '/nope:/usr/local/bin:/usr/bin' }, platform: 'linux', fsImpl });
  assert.deepEqual(found.cli, { program: '/opt/cli/devcontainer.js', args: [] });
});

test('nothing on PATH gives nulls, and the real file system is the default', () => {
  const found = findDevcontainerTools({ env: { PATH: '' }, platform: process.platform });
  assert.deepEqual(found, { cli: null, docker: null });
  assert.deepEqual(findDevcontainerTools({ env: { PATH: 'C:\\x' }, platform: 'win32', fsImpl: memFs([]) }), { cli: null, docker: null });
});

test('relative and empty PATH entries are skipped, and quotes around an entry are removed', () => {
  const fsImpl = memFs(['bin\\docker.exe', '\\docker.exe', 'C:\\ok\\docker.exe']);
  const win = findDevcontainerTools({ env: { PATH: ';bin;;"C:\\ok"' }, platform: 'win32', fsImpl });
  assert.deepEqual(win.docker, { program: 'C:\\ok\\docker.exe' });
  const posix = findDevcontainerTools({
    env: { PATH: ':bin::/ok' }, platform: 'linux', fsImpl: memFs(['bin/docker', '/docker', '/ok/docker'], { platform: 'linux' }),
  });
  assert.deepEqual(posix.docker, { program: '/ok/docker' });
});

test('on win32 the PATH variable name is matched without regard to case; on posix it is exact', () => {
  const fsImpl = memFs(['C:\\bin\\docker.exe']);
  assert.deepEqual(findDevcontainerTools({ env: { Path: 'C:\\bin' }, platform: 'win32', fsImpl }).docker, { program: 'C:\\bin\\docker.exe' });
  assert.deepEqual(findDevcontainerTools({ env: { pAtH: 'C:\\bin' }, platform: 'win32', fsImpl }).docker, { program: 'C:\\bin\\docker.exe' });
  const posixFs = memFs(['/bin/docker'], { platform: 'linux' });
  assert.equal(findDevcontainerTools({ env: { Path: '/bin' }, platform: 'linux', fsImpl: posixFs }).docker, null);
  assert.deepEqual(findDevcontainerTools({ env: { PATH: '/bin' }, platform: 'linux', fsImpl: posixFs }).docker, { program: '/bin/docker' });
});

test('docker is the first docker.exe found on win32 and the first docker elsewhere, or null', () => {
  const fsImpl = memFs(['C:\\a\\docker.cmd', 'C:\\b\\docker.exe', 'C:\\c\\docker.exe']);
  const found = findDevcontainerTools({ env: { PATH: 'C:\\a;C:\\b;C:\\c' }, platform: 'win32', fsImpl });
  assert.deepEqual(found.docker, { program: 'C:\\b\\docker.exe' });
  assert.equal(found.cli, null);
  assert.equal(findDevcontainerTools({ env: { PATH: 'C:\\a' }, platform: 'win32', fsImpl }).docker, null);
});

test('a missing env is treated as an empty PATH', () => {
  assert.deepEqual(findDevcontainerTools({ env: {}, platform: 'linux', fsImpl: memFs([], { platform: 'linux' }) }), { cli: null, docker: null });
});
