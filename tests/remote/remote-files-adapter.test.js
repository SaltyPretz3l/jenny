'use strict';

// Read-only project files for a phone: what is refused, on a real folder with real links, and what a change shows, on a
// real Git repository.
// new-test-file: a new adapter and a security boundary of its own.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const { createRemoteFilesAdapter, isPrivatePath } = require('../../services/remote/remote-files-adapter');
const { createRemotePersonalAdapter } = require('../../services/remote/remote-personal-adapter');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { ChatWorkspaceService } = require('../../services/chat-workspace-service');
const { WorkspaceGitService } = require('../../services/workspace-git-service');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { createTrackedTempDir } = require('../helpers/resource-cleanup');
const { linkDirectory } = require('../helpers/platform-skips');
const { createGitTemplates, buildCommittedRepo } = require('../helpers/git-template-repo');

const SECRET = 'TOP-SECRET-VALUE';
const ACTOR = Object.freeze({ device_id: 'rdev_1' });
const templates = createGitTemplates();
test.after(() => templates.dispose());

function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, ...name.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

const edit = (file, oldText, newText) => ({ tool_name: 'edit_file', input: { path: file, old_string: oldText, new_string: newText } });
const row = (call, status = 'completed') => ({ id: Math.random().toString(36), role: 'assistant', kind: 'tool_use', tool_call: { call_id: 'c', status, ...call } });

function gitServiceFor(root) {
  return new WorkspaceGitService({
    configService: { getToolsWorkspaceRoot: () => root }, featureFlagProvider: () => ({ workspace_git: true }), logger() {},
  });
}

// What the personal adapter needs of the same fakes, for a chat bound to `root`.
function backendFor(root, messages) {
  const summary = { id: 'sess_1', title: 'Chat', project_id: 'p1', run_mode: 'ask' };
  const backendService = {
    featureFlags: {},
    sessionStore: { getSessionSummary: (id) => (id === summary.id ? summary : null), listSessions: () => [summary], peekActiveTurn: () => null },
    projectAuthority: { captureSession: () => ({ root_path: root }) },
    getSessionMessages: async () => ({ data: messages, active_turn: null }),
    getActiveTurnState: async () => null,
  };
  return { backendService, sessionAccess: createSessionAccess({ backendService }) };
}

function make(root, { summary = {}, messages = [], enabled = () => true, git = false, listChanges = null, staleList = null, now = Date.now } = {}) {
  const sessions = new Map([['sess_1', { id: 'sess_1', title: 'Chat', project_id: 'p1', ...summary }]]);
  const backendService = {
    featureFlags: {},
    sessionStore: { getSessionSummary: (id) => sessions.get(id) || null, listSessions: () => [...sessions.values()] },
    projectAuthority: { captureSession: () => { if (root instanceof Error) throw root; return { root_path: root, root_id: 'root_1', root_revision: 1, project_id: 'p1' }; } },
    getSessionMessages: async () => ({ data: messages }),
  };
  if (git) {
    backendService.chatWorkspace = new ChatWorkspaceService({
      viewStore: { read: () => ({ ok: true }), write: () => ({ ok: false }) },
      getStore: () => backendService.sessionStore,
      captureAuthority: () => backendService.projectAuthority.captureSession(),
      resolveGitService: () => gitServiceFor(root),
    });
  }
  if (staleList) {
    const live = backendService.chatWorkspace;
    backendService.chatWorkspace = { listChanges: async () => ({ ok: true, state: 'stale', data: { files: staleList } }), getChangeDiff: (raw) => live.getChangeDiff(raw) };
  }
  if (listChanges) backendService.chatWorkspace = { listChanges, getChangeDiff: async () => ({ ok: false, reason: 'git_failed' }) };
  const adapter = createRemoteFilesAdapter({ backendService, sessionAccess: createSessionAccess({ backendService }), isEnabled: enabled, now });
  const call = (name, params = {}) => adapter.handlers[`files.${name}`](ACTOR, { session_id: 'sess_1', ...params });
  const refusal = async (name, params) => {
    let answer;
    try { answer = await call(name, params); } catch (err) { return `${err.reason}/${err.detail}`; }
    assert.fail(`${name} ${JSON.stringify(params)} was answered: ${JSON.stringify(answer).slice(0, 200)}`);
    return '';
  };
  return { call, refusal, sessions };
}

function link(target, at, type) {
  try { fs.symlinkSync(target, at, type); return true; } catch (err) { if (err.code === 'EPERM') return false; throw err; }
}

test('folders list folders first, name private entries without a size, and hide .git', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { 'b.txt': 'b', 'A.md': 'a', '.env': SECRET, '.git/config': 'x', '.ssh/id': SECRET, 'src/deep/x.js': '1', 'deploy.key': SECRET, 'my-secret-notes.txt': SECRET });
  const { call } = make(root);
  const top = await call('list');
  assert.equal(top.path, '');
  assert.deepEqual(top.entries, [
    { name: '.ssh', kind: 'dir', private: true }, { name: 'src', kind: 'dir' },
    { name: '.env', kind: 'file', private: true }, { name: 'A.md', kind: 'file' }, { name: 'b.txt', kind: 'file' },
    { name: 'deploy.key', kind: 'file', private: true }, { name: 'my-secret-notes.txt', kind: 'file', private: true },
  ]);
  assert.equal(top.truncated, false);
  assert.deepEqual((await call('list', { path: 'src/deep' })).entries, [{ name: 'x.js', kind: 'file' }]);
  assert.equal(JSON.stringify(top).includes(root.replace(/\\/g, '\\\\')), false, 'the folder itself is not named');
});

test('a path outside the folder, an odd one and a private one are refused, by the asked and by the real path', async () => {
  const outside = createTrackedTempDir('jenny-remote-outside-');
  write(outside, { 'other.txt': SECRET });
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { 'ok.txt': 'fine', '.env': SECRET, 'server.key': SECRET, '.git/config': SECRET, '.ssh/id_x': SECRET, 'src/.ENV': SECRET });
  const { call, refusal } = make(root);
  assert.equal((await call('read', { path: 'ok.txt' })).text, 'fine');
  const odd = [
    '../x', 'src/../../x', `${outside}${path.sep}other.txt`, '/etc/passwd', 'C:/Windows/win.ini', '\\\\server\\share\\x', '//server/share/x',
    'ok.txt:stream', '.env::$DATA', 'ok.txt\u0000', 'a\nb', '', '.', ' ',
  ];
  for (const value of odd) assert.equal(await refusal('read', { path: value }), 'not_found/no_file', JSON.stringify(value));
  for (const value of odd.slice(0, -3)) assert.equal(await refusal('list', { path: value }), 'not_found/no_file', JSON.stringify(value));
  const hidden = ['.env', '.ENV', 'src/.env', 'server.key', 'SERVER.KEY', '.git/config', '.GIT/config', '.ssh/id_x', '.ssh/absent', './.env', 'src//.env'];
  for (const value of hidden) assert.equal(await refusal('read', { path: value }), 'desktop_only/private_file', value);
  for (const value of ['.git', '.ssh', '.ssh/x']) assert.equal(await refusal('list', { path: value }), 'desktop_only/private_file', value);
  // Windows drops a dot or a space at the end of a name; such a spelling never reaches the disk.
  for (const value of ['server.key.', '.env ', '.ssh./id_x']) assert.match(await refusal('read', { path: value }), /^(not_found\/no_file|desktop_only\/private_file)$/, value);
  assert.equal(await refusal('read', { path: 'src' }), 'not_found/no_file', 'a folder is not a file');
  assert.equal(await refusal('list', { path: 'ok.txt' }), 'not_found/no_file');
  assert.equal(await refusal('read', { path: 'absent.txt' }), 'not_found/no_file');
});

test('a link is listed as a link; one to the outside or to a private file is never read', async (t) => {
  const outside = createTrackedTempDir('jenny-remote-outside-');
  write(outside, { 'other.txt': SECRET });
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { '.ssh/plain.txt': SECRET, '.env': SECRET, 'docs/a.txt': 'a' });
  // A junction needs no right on Windows, so the folder half of this always runs there.
  assert.ok(link(outside, path.join(root, 'away'), 'junction'));
  assert.ok(link(path.join(root, '.ssh'), path.join(root, 'notes'), 'junction'));
  const { call, refusal } = make(root);
  assert.deepEqual((await call('list')).entries.filter((entry) => entry.kind === 'link').map((entry) => entry.name).sort(), ['away', 'notes']);
  assert.equal(await refusal('list', { path: 'away' }), 'not_found/no_file');
  assert.equal(await refusal('read', { path: 'away/other.txt' }), 'not_found/no_file');
  assert.equal(await refusal('list', { path: 'notes' }), 'desktop_only/private_file');
  assert.equal(await refusal('read', { path: 'notes/plain.txt' }), 'desktop_only/private_file');
  const found = await call('find', { query: 'txt' });
  assert.deepEqual(found.results, [{ path: 'docs/a.txt' }]);
  if (!link(path.join(root, '.env'), path.join(root, 'innocent.txt'), 'file')) { t.diagnostic('file links need a right this account lacks'); return; }
  link(path.join(outside, 'other.txt'), path.join(root, 'leak.txt'), 'file');
  assert.equal(await refusal('read', { path: 'innocent.txt' }), 'desktop_only/private_file');
  assert.equal(await refusal('read', { path: 'leak.txt' }), 'not_found/no_file');
});

test('a Windows short name does not get round a private name', { skip: process.platform !== 'win32' }, async (t) => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { 'my-long-secret-name.txt': SECRET, 'credentials-folder-long.pem': SECRET });
  const listing = execFileSync('cmd', ['/c', 'dir', '/x', root], { encoding: 'utf8', windowsHide: true });
  const short = /\s(\S+~\d\S*)\s+my-long-secret-name\.txt/i.exec(listing);
  if (!short) { t.skip('short names are off on this drive'); return; }
  assert.equal(await make(root).refusal('read', { path: short[1] }), 'desktop_only/private_file');
});

test('private means a credential folder or .git anywhere, or a file name on the broad list', () => {
  for (const name of ['.env', 'a/.env.local', 'x/id_rsa', 'client_secret.json', 'CREDENTIALS', '.aws/config', 'a/.git/HEAD', '.git', 'x.pem', 'a\\.ssh\\b', '.ssh./b']) assert.equal(isPrivatePath(name), true, name);
  for (const name of ['a.txt', '.env.example', '.gitignore', '.github/x.yml', 'keys/readme.md']) assert.equal(isPrivatePath(name), false, name);
  assert.equal(isPrivatePath('secrets', { directory: true }), false, 'a folder is judged by the folder names only');
  assert.equal(isPrivatePath('.docker', { directory: true }), true);
});

test('a chat the phone may not see, one with no folder and one whose folder is gone', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { 'a.txt': 'a' });
  const all = [['list', {}], ['find', { query: 'a' }], ['read', { path: 'a.txt' }], ['changes', {}], ['change', { path: 'a.txt' }]];
  for (const summary of [{ lockdown: true }, { archived_at: '2026-01-01' }, { plugin_session: true }]) {
    const w = make(root, { summary });
    for (const [name, params] of all) assert.equal(await w.refusal(name, params), 'not_found/null', name);
  }
  for (const [name, params] of all) assert.equal(await make(root).refusal(name, { ...params, session_id: 'sess_9' }), 'not_found/null');
  for (const [name, params] of all.filter(([op]) => op !== 'changes')) {
    assert.equal(await make(null).refusal(name, params), 'not_found/no_folder', name);
  }
  assert.deepEqual(await make(null).call('changes', {}), { files: [], truncated: false, folder: false });
  for (const [name, params] of all) assert.equal(await make(new Error('gone')).refusal(name, params), 'not_reachable/folder', name);
  const missing = make(path.join(root, 'not-there'));
  assert.equal(await missing.refusal('list'), 'not_reachable/folder');
  assert.equal(await missing.refusal('read', { path: 'a.txt' }), 'not_reachable/folder');
});

test('the switch is read on every call, also at the end of one', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { 'a.txt': 'a' });
  let on = true;
  const w = make(root, { enabled: () => on });
  assert.equal((await w.call('read', { path: 'a.txt' })).text, 'a');
  const running = w.refusal('read', { path: 'a.txt' });
  on = false;
  assert.equal(await running, 'desktop_only/files_off');
  for (const [name, params] of [['list', {}], ['find', { query: 'a' }], ['read', { path: 'a.txt' }], ['changes', {}], ['change', { path: 'a.txt' }]]) {
    assert.equal(await w.refusal(name, params), 'desktop_only/files_off', name);
  }
});

test('a chat locked down while a file is read gets nothing', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { 'a.txt': 'a' });
  const w = make(root);
  const running = w.refusal('read', { path: 'a.txt' });
  w.sessions.get('sess_1').lockdown = true;
  assert.equal(await running, 'not_found/null');
});

test('a file arrives as whole lines within the bounds, and one that is not text says so', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, {
    'crlf.txt': 'one\r\ntwo\r\n', 'none.txt': '', 'pic.png': Buffer.from([0x89, 0x50, 0, 1]), 'latin.txt': Buffer.from([0x63, 0xe9]),
    'many.txt': 'x\n'.repeat(REMOTE_LIMITS.FILE_READ_MAX_LINES + 3), 'big.txt': `${'y'.repeat(99)}\n`.repeat(4000), 'name with space.md': '# hi',
  });
  const { call } = make(root);
  assert.deepEqual(await call('read', { path: 'crlf.txt' }), { path: 'crlf.txt', kind: 'text', text: 'one\ntwo', line_count: 2, truncated: false });
  assert.deepEqual(await call('read', { path: 'none.txt' }), { path: 'none.txt', kind: 'text', text: '', line_count: 0, truncated: false });
  assert.deepEqual(await call('read', { path: 'pic.png' }), { path: 'pic.png', kind: 'other' });
  assert.deepEqual(await call('read', { path: 'latin.txt' }), { path: 'latin.txt', kind: 'other' });
  assert.equal((await call('read', { path: 'name with space.md' })).text, '# hi');
  const many = await call('read', { path: 'many.txt' });
  assert.deepEqual([many.line_count, many.truncated], [REMOTE_LIMITS.FILE_READ_MAX_LINES, true]);
  const big = await call('read', { path: 'big.txt' });
  assert.equal(big.truncated, true);
  assert.ok(Buffer.byteLength(big.text) <= REMOTE_LIMITS.FILE_READ_MAX_BYTES);
  assert.equal(big.text.split('\n').at(-1).length, 99, 'the last line is a whole one');
});

test('find looks at names, best first, says when there is more, and leaves private files out', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  const many = Object.fromEntries(Array.from({ length: REMOTE_LIMITS.FILE_FIND_MAX + 5 }, (_, at) => [`lots/item-${at}.log`, '']));
  write(root, { 'report.md': '', 'src/my-report.js': '', 'src/a.js': '', 'secret-report.txt': '', '.ssh/report': '', ...many });
  const { call } = make(root);
  assert.deepEqual((await call('find', { query: 'Report' })).results.map((item) => item.path), ['report.md', 'src/my-report.js']);
  assert.deepEqual((await call('find', { query: 'src/a' })).results, [{ path: 'src/a.js' }]);
  assert.deepEqual(await call('find', { query: 'nothing-like-it' }), { results: [], truncated: false });
  const lots = await call('find', { query: 'item' });
  assert.deepEqual([lots.results.length, lots.truncated], [REMOTE_LIMITS.FILE_FIND_MAX, true]);
});

function repo() {
  return templates.copy('base', (dir) => buildCommittedRepo(dir, {
    'a.txt': 'one\ntwo\nthree\n', 'kept.txt': 'kept\n', 'gone.txt': 'gone\n', '.env': `KEY=${SECRET}\nline two\nline three\nline four\n`, 'dash.txt': '-- x\nkeep\n',
  }), 'jenny-remote-files-');
}

test('three edits of one file are one diff since the commit, beside what a command changed', async () => {
  const root = await repo();
  write(root, { 'a.txt': 'ONE\nTWO\nTHREE\n', 'made-by-command.txt': 'new\n', 'dash.txt': 'keep\n' });
  fs.rmSync(path.join(root, 'gone.txt'));
  const messages = [
    row(edit('a.txt', 'one', 'ONE')), row(edit(path.join(root, 'a.txt'), 'two', 'TWO')), row(edit('./a.txt', 'three', 'THREE')),
    row(edit('kept.txt', 'kep', 'kept')), row(edit('failed.txt', 'a', 'b'), 'error'),
  ];
  const w = make(root, { git: true, messages });
  const { files, truncated } = await w.call('changes');
  assert.equal(truncated, false);
  assert.deepEqual(files, [
    { path: 'kept.txt', added: 1, removed: 1, change: 'modified', in_chat: true },
    { path: 'a.txt', added: 3, removed: 3, change: 'modified', in_chat: true },
    { path: 'dash.txt', added: 0, removed: 1, change: 'modified', in_chat: false },
    { path: 'gone.txt', added: 0, removed: 1, change: 'deleted', in_chat: false },
    { path: 'made-by-command.txt', added: 1, removed: 0, change: 'untracked', in_chat: false },
  ]);
  const whole = await w.call('change', { path: 'a.txt' });
  assert.deepEqual([whole.since, whole.exists, whole.diff.added, whole.diff.removed, whole.diff.truncated], ['commit', true, 3, 3, false]);
  assert.equal(whole.diff.unified, '--- a.txt\n+++ a.txt\n@@ -1,3 +1,3 @@\n-one\n-two\n-three\n+ONE\n+TWO\n+THREE');
  const committed = await w.call('change', { path: 'kept.txt' });
  assert.deepEqual([committed.since, committed.exists, committed.diffs.length], ['edits', true, 1]);
  assert.equal((await w.call('change', { path: 'gone.txt' })).exists, false);
  assert.match((await w.call('change', { path: 'dash.txt' })).diff.unified, /\n--- x\n keep$/, 'a removed line that looks like a header is kept');
  assert.equal(await w.refusal('change', { path: 'failed.txt' }), 'not_found/no_file');
  assert.equal(await w.refusal('change', { path: '../a.txt' }), 'not_found/no_file');
});

test('a private file that changed, or that a file was renamed from, shows counts and no contents', async () => {
  const root = await repo();
  fs.appendFileSync(path.join(root, '.env'), 'MORE=1\n');
  const messages = [row({ tool_name: 'write_file', input: { path: 'server.key', content: SECRET } })];
  const w = make(root, { git: true, messages });
  const listed = await w.call('changes');
  assert.deepEqual(listed.files.map((file) => file.path), ['server.key', '.env']);
  assert.equal(JSON.stringify(listed).includes(SECRET), false);
  for (const name of ['.env', 'server.key']) {
    const answer = await w.call('change', { path: name });
    const diffs = answer.diffs || [answer.diff];
    assert.ok(diffs.every((diff) => diff.sensitive === true && diff.unified === ''), name);
    assert.equal(JSON.stringify(answer).includes(SECRET), false, name);
  }
  const renamed = await repo();
  execFileSync('git', ['mv', '.env', 'plain.txt'], { cwd: renamed, windowsHide: true });
  const after = make(renamed, { git: true });
  assert.deepEqual((await after.call('changes')).files.map((file) => file.path), ['plain.txt']);
  // The second list was made before the rename: Git's own answer is what tells.
  const late = make(renamed, { git: true, staleList: [{ path: 'plain.txt', orig_path: null, change: 'modified', additions: 1, deletions: 0 }] });
  for (const world of [after, late]) {
    const answer = await world.call('change', { path: 'plain.txt' });
    assert.equal(answer.diff.sensitive, true);
    assert.equal(JSON.stringify(answer).includes(SECRET), false);
  }
});

test('an edit made through a link to a private place shows no contents; one made outside the folder is not read at all', async (t) => {
  const root = createTrackedTempDir('jenny-remote-files-');
  const outside = createTrackedTempDir('jenny-remote-outside-');
  write(root, { '.git/config': 'x' });
  write(outside, { '.git/config': 'x', 'plain/a.txt': 'x' });
  if (!link(path.join(root, '.git'), path.join(root, 'vcs'), 'junction')) { t.skip('links are not allowed here'); return; }
  link(path.join(outside, '.git'), path.join(outside, 'vcs'), 'junction');
  const files = ['vcs/config', path.join(outside, 'vcs', 'config'), path.join(outside, 'plain', 'a.txt')];
  const w = make(root, { messages: files.map((file) => row({ tool_name: 'write_file', input: { path: file, content: SECRET } })) });
  const answer = await w.call('change', { path: files[0] });
  assert.equal(JSON.stringify(answer).includes(SECRET), false);
  assert.equal(answer.diffs[0].sensitive, true);
  for (const file of files.slice(1)) await assert.rejects(w.call('change', { path: file.replace(/\\/g, '/') }), file);
});

test('counting stops at its budget, and many large edits show the newest that fit', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { 'a.txt': 'x', 'b.txt': 'x' });
  const big = 'x'.repeat(50 * 1024);
  const messages = [row(edit('b.txt', '1', '2')), ...[1, 2, 3, 4].map((at) => row(edit('a.txt', `${at}`, `${at}${big}`)))];
  let clock = 0;
  const w = make(root, { messages, now: () => { clock += 100; return clock; } });
  assert.deepEqual((await w.call('changes')).files.map((file) => [file.path, file.added]), [['a.txt', null], ['b.txt', null]]);
  assert.deepEqual((await make(root, { messages, now: () => 0 }).call('changes')).files.map((file) => file.added), [4, 1]);
  const answer = await w.call('change', { path: 'a.txt' });
  assert.deepEqual([answer.diffs.length, answer.truncated], [2, true]);
  assert.match(answer.diffs[1].unified, /\n-4\n/, 'the newest is last');
  assert.equal((await w.call('change', { path: 'b.txt' })).truncated, false);
});

test('without Git the chat keeps its own edits, in order; an edit elsewhere is left out (JB-392)', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { 'a.txt': 'x' });
  const elsewhere = path.join(createTrackedTempDir('jenny-remote-outside-'), 'far.txt');
  const messages = [row(edit('a.txt', '1', '2')), row(edit('a.txt', '2', '3')), row(edit('a.txt', '3', '4')), row(edit(elsewhere, 'p', 'q'))];
  const w = make(root, { messages });
  const listed = await w.call('changes');
  assert.deepEqual(listed.files.map((file) => [file.path, file.added]), [['a.txt', 3]]);
  const answer = await w.call('change', { path: 'a.txt' });
  assert.deepEqual(answer.diffs.map((diff) => diff.unified.split('\n').at(-1)), ['+2', '+3', '+4']);
});

test('Git failing on one file falls back to the stored edits, and the list is cut at its bound', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  const files = Array.from({ length: REMOTE_LIMITS.FILE_CHANGES_MAX + 1 }, (_, at) => ({ path: `f${at}.txt`, orig_path: null, change: 'modified', additions: 1, deletions: 0 }));
  const listChanges = async () => ({ ok: true, state: 'available', data: { files, truncated: false } });
  const w = make(root, { listChanges, messages: [row(edit('f0.txt', 'a', 'b'))] });
  const listed = await w.call('changes');
  assert.deepEqual([listed.files.length, listed.truncated], [REMOTE_LIMITS.FILE_CHANGES_MAX, true]);
  assert.equal((await w.call('change', { path: 'f0.txt' })).since, 'edits');
  assert.equal(await w.refusal('change', { path: 'f1.txt' }), 'not_reachable/folder');
});

test('a chat in a worktree reads its worktree', async () => {
  const root = await repo();
  const tree = path.join(createTrackedTempDir('jenny-remote-tree-'), 'wt');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'side', tree], { cwd: root, windowsHide: true });
  write(tree, { 'a.txt': 'from the worktree\n' });
  const w = make(tree, { git: true });
  assert.equal((await w.call('read', { path: 'a.txt' })).text, 'from the worktree');
  assert.deepEqual((await w.call('changes')).files.map((file) => file.path), ['a.txt']);
  assert.equal(await w.refusal('read', { path: '.git' }), 'desktop_only/private_file', 'the worktree pointer names a place on the PC');
});

test('snapshot gives a phone no path and no lines of an edit outside the chat folder, by real path (JB-449)', async () => {
  const base = createTrackedTempDir('jenny-jb449-');
  const root = path.join(base, 'project');
  const outside = path.join(base, 'elsewhere');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'canary-name.txt'), 'x');
  linkDirectory(outside, path.join(root, 'shortcut'));
  const away = path.join(outside, 'canary-name.txt');
  const call = (id, toolName, input, status = 'completed') => ({ id: `t_${id}`, role: 'assistant', kind: 'tool_use', content: '', timestamp: 't',
    tool_call: { call_id: id, tool_name: toolName, status, summary: `Edit ${input.file_path || input.path}`, input } });
  const editing = (field, value) => ({ [field]: value, old_string: 'a', new_string: 'canary-body' });
  const rows = [
    call('inside', 'edit_file', { file_path: 'a.css', old_string: 'x', new_string: 'y' }),
    call('inside_whole', 'write_file', { path: path.join(root, 'b.txt'), content: 'kept-text' }),
    call('away', 'write_file', { path: away, content: 'canary-body' }),
    call('up', 'edit_file', editing('file_path', '../elsewhere/canary-name.txt')),
    call('linked', 'write_file', { path: 'shortcut/canary-name.txt', content: 'canary-body' }),
    call('two_names', 'edit_file', { ...editing('path', away), file_path: 'a.css' }),
    call('refused', 'edit_file', editing('file_path', away), 'error'),
    call('gone', 'delete_file', { path: away }),
  ];
  const snapshot = (folder) => createRemotePersonalAdapter({ ...backendFor(folder, rows), getBootEpoch: () => 'boot_1', getEventCursor: () => 1 })
    .handlers['sessions.snapshot'](ACTOR, { session_id: 'sess_1' });

  const snap = await snapshot(root);
  const steps = snap.messages.map((message) => message.tool_calls[0]);
  assert.deepEqual(steps.map((step) => step.call_id), rows.map((row) => row.tool_call.call_id), 'every step keeps its place');
  assert.doesNotMatch(JSON.stringify(snap), /canary|elsewhere|shortcut/);
  assert.deepEqual(steps.slice(2).map((step) => [step.summary, 'diff' in step]), steps.slice(2).map(() => ['', false]));
  assert.deepEqual(steps.slice(0, 2).map((step) => [step.summary !== '', step.diff.added]), [[true, 1], [true, 1]]);
  assert.deepEqual(snap.session_changes.map((change) => path.basename(change.path_label)).sort(), ['a.css', 'b.txt']);

  // A chat with no folder has no place an edit is inside of.
  const bare = await snapshot(null);
  assert.deepEqual(bare.session_changes, []);
  assert.equal(bare.messages.length, rows.length);
  assert.doesNotMatch(JSON.stringify(bare), /canary|a\.css|b\.txt|kept-text/);
});

test('JB-518: an edit through a link that leaves the folder is not listed and has no change to show', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  const outside = createTrackedTempDir('jenny-remote-outside-');
  write(root, { 'a.txt': 'a' });
  write(outside, { 'other.txt': SECRET });
  assert.ok(link(outside, path.join(root, 'away'), 'junction'));
  const messages = [
    row(edit('a.txt', 'a', 'b')), row(edit('away/other.txt', 'a', SECRET)), row(edit('away/gone.txt', 'a', 'b')),
    row({ tool_name: 'write_file', input: { file_path: 'b.txt', path: 'away/other.txt', content: SECRET } }),
  ];
  const w = make(root, { messages });
  assert.deepEqual((await w.call('changes')).files.map((file) => file.path), ['a.txt']);
  for (const name of ['away/other.txt', 'away/gone.txt', 'b.txt']) assert.equal(await w.refusal('change', { path: name }), 'not_found/no_file', name);
  assert.equal((await w.call('change', { path: 'a.txt' })).path, 'a.txt');
});

test('a search never enters a private folder, so one cannot use up what a search may look at', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { 'src/math.js': '1', '.aws/math.js': SECRET, '.ssh/math': SECRET });
  const opened = [];
  const opendir = fs.promises.opendir;
  const readdir = fs.promises.readdir;
  fs.promises.opendir = (dir, ...rest) => { opened.push(String(dir)); return opendir.call(fs.promises, dir, ...rest); };
  fs.promises.readdir = (dir, ...rest) => { opened.push(String(dir)); return readdir.call(fs.promises, dir, ...rest); };
  try {
    assert.deepEqual((await make(root).call('find', { query: 'math' })).results, [{ path: 'src/math.js' }]);
  } finally {
    fs.promises.opendir = opendir;
    fs.promises.readdir = readdir;
  }
  assert.ok(opened.some((dir) => dir.endsWith('src')), 'the walk is seen');
  assert.deepEqual(opened.filter((dir) => /\.(?:aws|ssh)$/u.test(dir)), []);
});

test('a chat whose folder lies inside a .git is refused whole', async () => {
  const root = createTrackedTempDir('jenny-remote-files-');
  write(root, { '.git/hooks/pre-commit': SECRET });
  const { refusal } = make(path.join(root, '.git', 'hooks'));
  const answers = [await refusal('list'), await refusal('read', { path: 'pre-commit' }), await refusal('find', { query: 'pre' })];
  assert.deepEqual([...new Set(answers)].length, 1);
  assert.match(answers[0], /private_file/u);
});
