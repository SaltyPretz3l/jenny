'use strict';
// new-test-file: new surface (row 224 D3): paths and file URIs between this PC and an open dev container

const assert = require('node:assert/strict');
const test = require('node:test');

const { UNMAPPED_SCHEME, createContainerPaths } = require('../services/workspace-container-paths');

const win = createContainerPaths({ root: 'C:\\work\\app', workspaceFolder: '/workspaces/app/', platform: 'win32' });
const posix = createContainerPaths({ root: '/home/me/app', workspaceFolder: '/workspaces/app', platform: 'linux' });

test('a path inside the project maps into the workspace folder, and nothing outside does', () => {
  assert.equal(win.workspaceFolder, '/workspaces/app');
  assert.equal(win.toContainer('C:\\work\\app'), '/workspaces/app');
  assert.equal(win.toContainer('c:\\WORK\\app\\a b\\x.c'), '/workspaces/app/a b/x.c');
  for (const outside of ['C:\\work', 'C:\\work\\app2\\x', 'C:\\work\\app\\..\\other', 'D:\\work\\app\\x', 'src\\a.c', '', null, 7, 'C:\\work\\app\\a\nb', `C:\\work\\app\\${'x'.repeat(5000)}`]) {
    assert.equal(win.toContainer(outside), null, String(outside).slice(0, 40));
  }
  assert.equal(posix.toContainer('/home/me/app/src/a.c'), '/workspaces/app/src/a.c');
  assert.equal(posix.toContainer('/home/me/App/src/a.c'), null, 'case matters off Windows');
  assert.equal(posix.toContainer('/home/me/app/a\\b'), '/workspaces/app/a\\b');
});

test('a path inside the workspace folder maps back, and nothing outside does', () => {
  assert.equal(win.toHost('/workspaces/app'), 'C:\\work\\app');
  assert.equal(win.toHost('/workspaces/app/src/../a b.c'), 'C:\\work\\app\\a b.c');
  for (const outside of ['/workspaces/app/../etc/passwd', '/workspaces/app2/x', '/workspaces', '/usr/include/stdio.h', 'workspaces/app/x', '', null,
    '/workspaces/app/a:b', '/workspaces/app/a\\..\\..\\x', '/workspaces/app/a\u0000b']) {
    assert.equal(win.toHost(outside), null, String(outside));
  }
  assert.equal(posix.toHost('/workspaces/app/a:b'), '/home/me/app/a:b', 'a colon is a plain character off Windows');
  assert.equal(posix.toHost('/workspaces/App/x'), null);
});

test('file URIs map both ways; a container file outside the project never reads as a file on this PC', () => {
  assert.equal(win.uriToContainer('file:///c%3A/work/app/a%20b/x.c'), 'file:///workspaces/app/a%20b/x.c');
  assert.equal(win.uriToContainer('file:///C:/other/x.c'), null);
  assert.equal(win.uriToContainer('untitled:1'), null);
  assert.equal(win.uriToHost('file:///workspaces/app/src/x.c'), 'file:///C:/work/app/src/x.c');
  assert.equal(win.uriToHost('file:///usr/include/stdio.h'), `${UNMAPPED_SCHEME}///usr/include/stdio.h`);
  assert.equal(win.uriToHost('file:///workspaces/app/../../etc/passwd'), `${UNMAPPED_SCHEME}///etc/passwd`.replace('///etc/passwd', '///workspaces/app/../../etc/passwd'));
  assert.equal(win.uriToHost('untitled:1'), 'untitled:1');
  assert.equal(win.uriToHost(7), 7);
  // On a Linux PC a container path can be a real path here too: it still does not map.
  assert.equal(posix.uriToHost('file:///home/me/app/x'), `${UNMAPPED_SCHEME}///home/me/app/x`);
  assert.equal(posix.uriToHost('file:///workspaces/app/x'), 'file:///home/me/app/x');
  assert.equal(posix.uriToContainer('file:///home/me/app/x'), 'file:///workspaces/app/x');
});

test('a mapper without a usable root or folder maps nothing', () => {
  for (const broken of [createContainerPaths({ root: 'relative', workspaceFolder: '/w', platform: 'linux' }), createContainerPaths({ root: '/a', workspaceFolder: 'w', platform: 'linux' })]) {
    assert.equal(broken.toContainer('/a/x'), null);
    assert.equal(broken.toHost('/w/x'), null);
  }
  const rootFolder = createContainerPaths({ root: '/a', workspaceFolder: '/', platform: 'linux' });
  assert.equal(rootFolder.toContainer('/a/x'), '/x');
  assert.equal(rootFolder.toHost('/x/y'), '/a/x/y');
});

test('a name Windows reads as a device or cannot hold does not map to this PC', () => {
  const paths = createContainerPaths({ root: 'C:\\work\\app', workspaceFolder: '/workspaces/app', platform: 'win32' });
  for (const name of ['NUL', 'con', 'COM1.txt', 'src/aux', 'trailing.', 'space ']) assert.equal(paths.toHost(`/workspaces/app/${name}`), null, name);
  assert.equal(paths.toHost('/workspaces/app/console.js'), 'C:\\work\\app\\console.js');
  const posix = createContainerPaths({ root: '/home/me/app', workspaceFolder: '/workspaces/app', platform: 'linux' });
  assert.equal(posix.toHost('/workspaces/app/NUL'), '/home/me/app/NUL');
});
