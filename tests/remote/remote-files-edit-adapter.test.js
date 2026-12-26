'use strict';

// new-test-file: changing project files from a phone with Full control (row 277, G18) is a security boundary of its own:
// what may be named, what is never written over, and what a save refuses. On a real folder with real links.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createRemoteFilesAdapter } = require('../../services/remote/remote-files-adapter');
const { createRemoteFilesEditAdapter, lineEndsOf } = require('../../services/remote/remote-files-edit-adapter');
const { createRemoteFilesPlace } = require('../../services/remote/remote-files-place');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { cleanupTrackedResources, createTrackedTempDir } = require('../helpers/resource-cleanup');
const { OTHER, PHONE, codeWorld } = require('./helpers/remote-code-world');

test.afterEach(async () => cleanupTrackedResources());

const SECRET = 'TOP-SECRET-VALUE';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function rig(contents = {}) {
  const root = createTrackedTempDir('jenny-remote-edit-');
  for (const [name, text] of Object.entries(contents)) {
    const file = path.join(root, ...name.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const world = codeWorld(root, { trash: async (target) => fs.rmSync(target, { recursive: true }) });
  let changed = 0;
  const adapter = createRemoteFilesEditAdapter({ ...world, onChanged: () => { changed += 1; } });
  const reading = createRemoteFilesAdapter(world);
  const handlers = { ...reading.handlers, ...adapter.handlers };
  const call = (name, params = {}, { by = PHONE, target = { project_id: 'p1' } } = {}) => handlers[`files.${name}`](by, { ...target, ...params }, {});
  return {
    ...world, root, call, changes: () => changed, dispose: reading.dispose,
    told: (name, params, options) => world.wordOf(() => call(name, params, options)),
    at: (name) => path.join(root, ...name.split('/')),
    disk: (name) => fs.readFileSync(path.join(root, ...name.split('/')), 'utf8'),
  };
}

function link(target, at) {
  try { fs.symlinkSync(target, at, 'junction'); return true; } catch { return false; }
}

test('a project opens without a chat, by the same rules as a chat', async () => {
  const w = rig({ 'src/a.txt': 'one', '.env': SECRET });
  assert.deepEqual((await w.call('list')).entries.map((entry) => entry.name), ['src', '.env']);
  assert.equal((await w.call('read', { path: 'src/a.txt' })).text, 'one');
  assert.equal(await w.told('read', { path: '.env' }), 'desktop_only/private_file');
  assert.equal(await w.told('list', {}, { target: { project_id: 'p9' } }), 'not_found/null');
  w.state.enabled = false;
  assert.equal(await w.told('list'), 'desktop_only/files_off');
  assert.equal(await w.told('save', { path: 'src/a.txt', version: 'x', text: '' }), 'desktop_only/files_off');
  w.dispose();
});

test('a save lands on the version that was read, keeps the line ends, and never on a changed file', async () => {
  const w = rig({ 'win.txt': 'one\r\ntwo\r\n', 'unix.txt': 'one\ntwo\n', 'mixed.txt': 'one\r\ntwo\n', 'data.bin': Buffer.from([0, 1, 2, 3]) });
  const open = await w.call('open', { path: 'win.txt' });
  assert.deepEqual([open.kind, open.text], ['text', 'one\ntwo\n'], 'the phone sees plain line ends');
  const saved = await w.call('save', { path: 'win.txt', version: open.version, text: 'one\nthree\n' });
  assert.equal(w.disk('win.txt'), 'one\r\nthree\r\n');
  assert.notEqual(saved.version, open.version);
  assert.equal(await w.told('save', { path: 'win.txt', version: open.version, text: 'lost' }), 'stale_approval/file_changed');
  assert.equal(w.disk('win.txt'), 'one\r\nthree\r\n');
  await w.call('save', { path: 'win.txt', version: saved.version, text: 'four' });
  assert.equal(w.disk('win.txt'), 'four', 'the answer of a save is the version of the next one');

  const unix = await w.call('open', { path: 'unix.txt' });
  fs.writeFileSync(w.at('unix.txt'), 'jenny was here\n');
  assert.equal(await w.told('save', { path: 'unix.txt', version: unix.version, text: 'mine' }), 'stale_approval/file_changed');
  assert.equal(w.disk('unix.txt'), 'jenny was here\n');

  assert.deepEqual(await w.call('open', { path: 'mixed.txt' }), { path: 'mixed.txt', kind: 'mixed_line_ends' });
  assert.deepEqual(await w.call('open', { path: 'data.bin' }), { path: 'data.bin', kind: 'other' });
  fs.writeFileSync(w.at('big.txt'), 'x'.repeat(REMOTE_LIMITS.FILE_EDIT_MAX_BYTES + 1));
  assert.equal(await w.told('open', { path: 'big.txt' }), 'payload_too_large/file_too_big');
  assert.deepEqual(['a', 'a\nb', 'a\r\nb', 'a\rb', 'a\r\nb\n'].map(lineEndsOf), ['lf', 'lf', 'crlf', 'mixed', 'mixed']);
});

test('no command that changes a file names a private one, an outside one or a taken name', async () => {
  const outside = createTrackedTempDir('jenny-remote-outside-');
  fs.writeFileSync(path.join(outside, 'other.txt'), SECRET);
  const w = rig({ 'a.txt': 'a', 'b.txt': 'b', '.env': SECRET, '.ssh/id': SECRET, 'my-secrets/plain.txt': 'p' });
  assert.ok(link(outside, w.at('away')) && link(w.at('.ssh'), w.at('notes')));
  const version = (await w.call('open', { path: 'a.txt' })).version;
  const forTeam = w.assets.upload(PHONE, { kind: 'raw', name: 'x', scope: 'team_file', targetId: '' }, Buffer.from('x')).asset_id;
  assert.equal(await w.told('put', { path: 'x.txt', asset_id: forTeam }), 'not_found/upload', 'sent for a post of a team');
  const upload = () => w.assets.upload(PHONE, { kind: 'raw', name: 'x', scope: 'project_file', targetId: '' }, Buffer.from('x')).asset_id;
  const commands = (name) => [
    ['open', { path: name }], ['save', { path: name, version, text: 'x' }], ['create', { path: name, kind: 'file' }],
    ['create', { path: `${name}/x`, kind: 'folder' }], ['move', { from: name, to: 'c.txt' }], ['move', { from: 'a.txt', to: name }],
    ['trash', { path: name }], ['get', { path: name }], ['put', { path: name, asset_id: upload() }],
  ];
  for (const name of ['.ssh/id', '.git', 'notes/id']) {
    for (const [command, params] of commands(name)) assert.equal(await w.told(command, params), 'desktop_only/private_file', `${command} ${name}`);
  }
  for (const [command, params] of commands('.env').filter((row) => !row[1].path?.endsWith('/x'))) assert.equal(await w.told(command, params), 'desktop_only/private_file', command);
  for (const name of ['../x.txt', 'away/other.txt', 'away/new.txt', 'C:/x.txt', '//host/share/x', 'a.txt:s']) {
    for (const [command, params] of commands(name)) assert.equal(await w.told(command, params), 'not_found/no_file', `${command} ${name}`);
  }
  for (const [command, params] of [['create', { path: 'b.txt', kind: 'file' }], ['create', { path: 'b.txt', kind: 'folder' }],
    ['move', { from: 'a.txt', to: 'b.txt' }], ['put', { path: 'b.txt', asset_id: upload() }]]) {
    assert.equal(await w.told(command, params), 'invalid_request/name_taken', command);
  }
  assert.equal(await w.told('create', { path: 'src/what?.txt', kind: 'file' }), 'invalid_request/bad_name');
  assert.equal(await w.told('move', { from: 'my-secrets', to: 'my-secrets/in' }), 'invalid_request/into_itself');
  assert.deepEqual([w.disk('a.txt'), w.disk('b.txt'), w.disk('.env')], ['a', 'b', SECRET]);
  assert.deepEqual(fs.readdirSync(outside), ['other.txt']);
  assert.equal(w.changes(), 0);
  assert.deepEqual(w.state.trashed, []);
});

test('making, renaming, moving and deleting work, and delete is the recycle bin', async () => {
  const w = rig({ 'a.txt': 'a', 'my-secrets/plain.txt': 'p' });
  await w.call('create', { path: 'new/deep.txt', kind: 'file' });
  await w.call('create', { path: 'new/folder', kind: 'folder' });
  assert.equal(w.disk('new/deep.txt'), '');
  assert.ok(fs.statSync(w.at('new/folder')).isDirectory());
  assert.deepEqual(await w.call('move', { from: 'a.txt', to: 'new/b.txt' }), { path: 'new/b.txt' });
  assert.equal(w.disk('new/b.txt'), 'a');
  await w.call('move', { from: 'new/b.txt', to: 'new/B.txt' });
  assert.ok(fs.readdirSync(w.at('new')).includes('B.txt'), 'only the case of a name can change');
  await w.call('move', { from: 'my-secrets', to: 'plain' });
  assert.equal(w.disk('plain/plain.txt'), 'p', 'a folder is held to the folder names alone');
  await w.call('trash', { path: 'new' });
  assert.equal(fs.existsSync(w.at('new')), false);
  assert.equal(w.state.trashed.length, 1);
  assert.equal(w.changes(), 6);
  delete w.backendService.discardFile;
  assert.equal(await w.told('trash', { path: 'plain/plain.txt' }), 'not_reachable/recycle_bin');
  assert.equal(w.disk('plain/plain.txt'), 'p');
});

test('a file travels once, only for the phone that asked, and an upload lands on a free name', async () => {
  const w = rig({ 'shot.png': PNG, 'doc.pdf': '%PDF-1.7 x', 'pic.svg': '<svg/>' });
  const got = await w.call('get', { path: 'shot.png' });
  assert.deepEqual([got.kind, got.mime, got.size, got.name], ['image', 'image/png', PNG.length, 'shot.png']);
  assert.throws(() => w.assets.read(OTHER, got.asset_id), { reason: 'not_found' });
  assert.deepEqual(w.assets.read(PHONE, got.asset_id).bytes, PNG);
  assert.throws(() => w.assets.read(PHONE, got.asset_id), { reason: 'not_found' }, 'read once');
  assert.equal((await w.call('get', { path: 'doc.pdf' })).kind, 'pdf');
  assert.equal((await w.call('get', { path: 'pic.svg' })).mime, 'image/svg+xml');

  const up = (by = PHONE) => w.assets.upload(by, { kind: 'raw', name: 'photo.heic', scope: 'project_file', targetId: '' }, Buffer.from([0, 9, 0]));
  assert.equal(await w.told('put', { path: 'in/photo.heic', asset_id: up(OTHER).asset_id }), 'not_found/upload');
  const mine = up();
  const refused = up(PHONE);
  assert.equal(await w.told('put', { path: 'doc.pdf', asset_id: refused.asset_id }), 'invalid_request/name_taken');
  assert.equal(await w.told('put', { path: 'b.txt', asset_id: refused.asset_id }), 'not_found/upload', 'a refused one is let go');
  await w.call('put', { path: 'in/photo.heic', asset_id: mine.asset_id });
  assert.deepEqual([...fs.readFileSync(w.at('in/photo.heic'))], [0, 9, 0]);
  assert.equal(await w.told('put', { path: 'in/again.heic', asset_id: mine.asset_id }), 'not_found/upload', 'used once');
  await assert.rejects(w.assets.take(PHONE, [up().asset_id], 's1'), { reason: 'not_found' }, 'never an attachment of a message');
  assert.throws(() => w.assets.precheck(PHONE, { kind: 'raw', scope: 'personal', targetId: 's1' }), { reason: 'invalid_request' });
  assert.throws(() => w.assets.precheck(PHONE, { kind: 'raw', scope: 'project_file', targetId: '' }, { size: REMOTE_LIMITS.FILE_CARRY_MAX_BYTES + 1 }), { reason: 'payload_too_large' });
});

test('searching inside files finds the words and never a line of a private file', async () => {
  const w = rig({ 'src/a.js': 'let needle = 1;\nNEEDLE\n', '.env': 'needle=1', '.ssh/x': 'needle', 'keys/server.key': 'needle' });
  const found = await w.call('search', { query: 'needle' });
  assert.deepEqual(found.hits.map((hit) => [hit.path, hit.line, hit.text.slice(hit.at, hit.end)]), [['src/a.js', 1, 'needle'], ['src/a.js', 2, 'NEEDLE']]);
  assert.equal((await w.call('search', { query: 'needle', match_case: true })).hits.length, 1);
  const both = await Promise.all([w.call('search', { query: 'needle' }), w.told('search', { query: 'needle' })]);
  assert.equal(both[1], 'rate_limited/search_busy');
});

test('what Jenny keeps for each chat of a project is private, so a hidden chat stays hidden', async () => {
  const w = rig();
  fs.mkdirSync(path.join(w.root, '.jenny/artifacts/lock1'), { recursive: true });
  fs.writeFileSync(path.join(w.root, '.jenny/artifacts/lock1/plan.md'), 'hush\n');
  for (const [name, params] of [['open', { path: '.jenny/artifacts/lock1/plan.md' }], ['get', { path: '.Jenny/artifacts/lock1/plan.md' }], ['trash', { path: '.jenny' }]]) {
    assert.equal(await w.told(name, params), 'desktop_only/private_file', name);
  }
  assert.deepEqual((await w.call('search', { query: 'hush' })).hits, []);
});

test('JB-482: a folder is not moved or deleted while something private is inside it', async () => {
  const outside = createTrackedTempDir('jenny-remote-outside-');
  fs.writeFileSync(path.join(outside, 'other.txt'), SECRET);
  const w = rig({ 'api/.env': SECRET, 'api/a.js': '1', 'keys/x/.ssh/id': SECRET, 'sub/.git/config': 'x', 'deep/x/y/server.key': 'k', 'own/.jenny/a': 'x',
    'away/a.txt': 'a', 'peek/a.txt': 'a', 'ok/a.txt': 'a', 'ok/n/b.txt': 'b', 'pointed/c.txt': 'c' });
  assert.ok(link(outside, w.at('away/out')) && link(w.at('sub/.git'), w.at('peek/git')) && link(w.at('pointed'), w.at('ok/in')));
  for (const name of ['api', 'keys', 'sub', 'deep', 'own', 'away', 'peek']) {
    assert.equal(await w.told('trash', { path: name }), 'desktop_only/private_file', `trash ${name}`);
    assert.equal(await w.told('move', { from: name, to: `moved-${name}` }), 'desktop_only/private_file', `move ${name}`);
  }
  assert.deepEqual([w.changes(), w.state.trashed.length, w.disk('api/.env')], [0, 0, SECRET]);
  const few = createRemoteFilesPlace({ backendService: w.backendService, sessionAccess: w.sessionAccess, treeMax: 2 });
  await assert.rejects(few.requireOpenTree({ root: w.root }, 'ok'), { reason: 'desktop_only', detail: 'private_file' }, 'too much to look through');
  await w.call('move', { from: 'ok', to: 'done' });
  assert.equal(w.disk('done/n/b.txt'), 'b');
});

test('JB-517: private matches never fill the room of a search', async () => {
  const many = 'needle\n'.repeat(REMOTE_LIMITS.FILE_SEARCH_MAX + 1);
  const w = rig({ '.jenny/artifacts/lock1/big.txt': many, 'a.key': many, '.git/x': many, 'src/z.js': 'needle' });
  const found = await w.call('search', { query: 'needle' });
  assert.deepEqual([found.hits.map((hit) => hit.path), found.truncated], [['src/z.js'], false]);
});

test('JB-512: a file put aside for a phone is not handed over once reading is off or its chat is locked down', async () => {
  const w = rig({ 'a.txt': 'a' });
  const get = async (target) => (await w.call('get', { path: 'a.txt' }, { target })).asset_id;
  const chat = { session_id: 's1' };
  assert.equal(w.assets.read(PHONE, await get(chat)).bytes.toString(), 'a');
  const off = await get({ project_id: 'p1' });
  w.state.enabled = false;
  assert.throws(() => w.assets.read(PHONE, off), { reason: 'not_found' });
  w.state.enabled = true;
  const locked = await get(chat);
  w.state.chats.get('s1').lockdown = true;
  assert.throws(() => w.assets.read(PHONE, locked), { reason: 'not_found' });
});
