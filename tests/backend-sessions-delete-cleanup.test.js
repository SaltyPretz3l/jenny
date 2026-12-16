'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AttachmentAssetStore } = require('../services/attachment-asset-store');
const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const { deleteSession } = require('../services/backend/backend-sessions');
const { drainTurnDiagnosticsPurges } = require('../services/backend/session-delete-purges');

// Deleting a chat reports what it could not remove. Real stores in temp
// directories drive the production deleteSession; only the injected failure
// differs between cases.

const TODO_VECTOR_SESSION_ID = 'sess_todo_vector_1';
const TODO_VECTOR_FILE = 'ceadff8805ae294664945583b1e02698.json';

function createFixture(t) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-delete-cleanup-'));
  const sessionStore = new ElectronSessionStore(path.join(userDataPath, 'sessions.json'), {
    logger() {},
  });
  t.after(() => {
    t.mock.restoreAll();
    sessionStore.dispose();
    fs.rmSync(userDataPath, { recursive: true, force: true });
  });
  const attachmentAssetStore = new AttachmentAssetStore({
    rootDir: path.join(userDataPath, 'attachments'),
  });
  const service = {
    options: { userDataPath },
    sessionStore,
    attachmentAssetStore,
    _emitServiceLog() {},
  };
  return { service, sessionStore, attachmentAssetStore, userDataPath };
}

function seedImageChat(fixture, sessionId) {
  const imageDir = fixture.attachmentAssetStore.ensureKindDir('image');
  const assetPath = path.join(imageDir, `${sessionId}.png`);
  fs.writeFileSync(assetPath, 'synthetic image bytes');
  assert.ok(fixture.sessionStore.createSessionWithId(sessionId, { title: 'Image chat' }));
  fixture.sessionStore.appendMessage(sessionId, {
    id: `msg_${sessionId}`,
    role: 'user',
    content: 'look at this',
    timestamp: '2026-10-01T10:00:00.000Z',
    attachments: [{
      id: `image_${sessionId}`,
      kind: 'image',
      displayName: 'Synthetic.png',
      mimeType: 'image/png',
      assetPath,
      sourceKind: 'file',
    }],
  });
  return assetPath;
}

function denyUnlink(t, deniedPath) {
  const realUnlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (target, ...rest) => {
    if (path.resolve(String(target)) === path.resolve(deniedPath)) {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' });
    }
    return realUnlink.call(fs, target, ...rest);
  });
}

function expectedTodoFile(userDataPath, sessionId) {
  const digest = crypto.createHash('sha256').update(sessionId, 'utf8').digest('hex').slice(0, 32);
  return path.join(userDataPath, 'todo-lists', `${digest}.json`);
}

test('chat delete is degraded when a managed image cannot be removed', async (t) => {
  const fixture = createFixture(t);
  const assetPath = seedImageChat(fixture, 'sess_image_denied');
  denyUnlink(t, assetPath);

  const result = await deleteSession(fixture.service, 'sess_image_denied');

  assert.equal(result.deleted, true);
  assert.equal(result.cleanup_status, 'degraded');
  assert.deepEqual(result.cleanup_errors, [{ step: 'attachment_assets', code: 'cleanup_failed' }]);
  assert.equal(fs.existsSync(assetPath), true);
});

test('chat delete is complete and removes the managed image when nothing fails', async (t) => {
  const fixture = createFixture(t);
  const assetPath = seedImageChat(fixture, 'sess_image_ok');

  const result = await deleteSession(fixture.service, 'sess_image_ok');

  assert.equal(result.deleted, true);
  assert.equal(result.cleanup_status, 'complete');
  assert.deepEqual(result.cleanup_errors, []);
  assert.equal(fs.existsSync(assetPath), false);
});

test('chat delete removes that chat\'s todo list and keeps other chats\' lists', async (t) => {
  const fixture = createFixture(t);
  const todoDir = path.join(fixture.userDataPath, 'todo-lists');
  fs.mkdirSync(todoDir, { recursive: true });
  assert.ok(fixture.sessionStore.createSessionWithId(TODO_VECTOR_SESSION_ID, { title: 'Todo chat' }));
  assert.ok(fixture.sessionStore.createSessionWithId('sess_todo_other', { title: 'Other chat' }));
  const deletedFile = path.join(todoDir, TODO_VECTOR_FILE);
  const otherFile = expectedTodoFile(fixture.userDataPath, 'sess_todo_other');
  assert.equal(expectedTodoFile(fixture.userDataPath, TODO_VECTOR_SESSION_ID), deletedFile);
  fs.writeFileSync(deletedFile, '{"items":[]}');
  fs.writeFileSync(otherFile, '{"items":[]}');

  const result = await deleteSession(fixture.service, TODO_VECTOR_SESSION_ID);

  assert.equal(result.cleanup_status, 'complete');
  assert.equal(fs.existsSync(deletedFile), false);
  assert.equal(fs.existsSync(otherFile), true);
});

test('chat delete without a todo list or todo directory stays complete', async (t) => {
  const fixture = createFixture(t);
  assert.ok(fixture.sessionStore.createSessionWithId('sess_no_todo', { title: 'No todo' }));

  const result = await deleteSession(fixture.service, 'sess_no_todo');

  assert.equal(result.cleanup_status, 'complete');
  assert.deepEqual(result.cleanup_errors, []);
});

test('chat delete is degraded when the todo list cannot be removed', async (t) => {
  const fixture = createFixture(t);
  const todoDir = path.join(fixture.userDataPath, 'todo-lists');
  fs.mkdirSync(todoDir, { recursive: true });
  assert.ok(fixture.sessionStore.createSessionWithId('sess_todo_denied', { title: 'Denied' }));
  const todoFile = expectedTodoFile(fixture.userDataPath, 'sess_todo_denied');
  fs.writeFileSync(todoFile, '{"items":[]}');
  denyUnlink(t, todoFile);

  const result = await deleteSession(fixture.service, 'sess_todo_denied');

  assert.equal(result.cleanup_status, 'degraded');
  assert.deepEqual(result.cleanup_errors, [{ step: 'todo_list', code: 'cleanup_failed' }]);
  assert.equal(fs.existsSync(todoFile), true);
});

test('chat delete reports recovery copies it could not purge', async (t) => {
  const fixture = createFixture(t);
  const calls = [];
  fixture.sessionStore.purgeSessionRecoveryCopies = (sessionId) => {
    calls.push(sessionId);
    return { removed: 0, failed: 1 };
  };
  assert.ok(fixture.sessionStore.createSessionWithId('sess_recovery_failed', { title: 'Recovery' }));

  const result = await deleteSession(fixture.service, 'sess_recovery_failed');

  assert.deepEqual(calls, ['sess_recovery_failed']);
  assert.equal(result.cleanup_status, 'degraded');
  assert.deepEqual(result.cleanup_errors, [{ step: 'recovery_copies', code: 'cleanup_failed' }]);
});

test('chat delete stays complete when every recovery copy was purged', async (t) => {
  const fixture = createFixture(t);
  fixture.sessionStore.purgeSessionRecoveryCopies = () => ({ removed: 2, failed: 0 });
  assert.ok(fixture.sessionStore.createSessionWithId('sess_recovery_ok', { title: 'Recovery' }));

  const result = await deleteSession(fixture.service, 'sess_recovery_ok');

  assert.equal(result.cleanup_status, 'complete');
  assert.deepEqual(result.cleanup_errors, []);
});

test('chat delete reports what it freed: the image, the todo list and the sidecar repo anchor', async (t) => {
  const fixture = createFixture(t);
  const assetPath = seedImageChat(fixture, 'sess_freed');
  const todoFile = expectedTodoFile(fixture.userDataPath, 'sess_freed');
  fs.mkdirSync(path.dirname(todoFile), { recursive: true });
  fs.writeFileSync(todoFile, '{"items":[]}');
  const anchorDir = path.join(fixture.userDataPath, 'background-memory', 'repo-anchors', 'sess_freed');
  fs.mkdirSync(anchorDir, { recursive: true });
  fs.writeFileSync(path.join(anchorDir, 'anchor.json'), '{"a":1}');
  const keptAnchor = path.join(fixture.userDataPath, 'background-memory', 'repo-anchors', 'sess_other', 'anchor.json');
  fs.mkdirSync(path.dirname(keptAnchor), { recursive: true });
  fs.writeFileSync(keptAnchor, 'keep');
  const expectedBytes = fs.statSync(assetPath).size + fs.statSync(todoFile).size + fs.statSync(path.join(anchorDir, 'anchor.json')).size;

  const result = await deleteSession(fixture.service, 'sess_freed');

  assert.equal(result.cleanup_status, 'complete');
  assert.deepEqual(result.freed, { files: 3, bytes: expectedBytes });
  assert.equal(fs.existsSync(anchorDir), false);
  assert.equal(fs.existsSync(keptAnchor), true);
});

test('chat delete with nothing to free reports zero and stays complete', async (t) => {
  const fixture = createFixture(t);
  assert.ok(fixture.sessionStore.createSessionWithId('sess_nothing', { title: 'Empty' }));

  const result = await deleteSession(fixture.service, 'sess_nothing');

  assert.equal(result.cleanup_status, 'complete');
  assert.deepEqual(result.freed, { files: 0, bytes: 0 });
});

test('a file that could not be removed is not counted as freed', async (t) => {
  const fixture = createFixture(t);
  const assetPath = seedImageChat(fixture, 'sess_not_freed');
  denyUnlink(t, assetPath);

  const result = await deleteSession(fixture.service, 'sess_not_freed');

  assert.equal(result.cleanup_status, 'degraded');
  assert.deepEqual(result.freed, { files: 0, bytes: 0 });
});

test('chat delete counts purged recovery copies and degrades when a new purge step fails', async (t) => {
  const fixture = createFixture(t);
  fixture.sessionStore.purgeSessionRecoveryCopies = () => ({ removed: 2, failed: 0 });
  // A workspace root that is a file, not a directory: the job-output purge refuses it.
  const notADirectory = path.join(fixture.userDataPath, 'a-file');
  fs.writeFileSync(notADirectory, 'x');
  fixture.service.backgroundJobTracker = {
    getSessionJobRoots: () => [{ jobId: 'aaaaaaaaaaaa', workspaceRoot: notADirectory }],
  };
  assert.ok(fixture.sessionStore.createSessionWithId('sess_recovery_count', { title: 'Counted' }));

  const result = await deleteSession(fixture.service, 'sess_recovery_count');

  assert.deepEqual(result.cleanup_errors, [{ step: 'job_outputs', code: 'cleanup_failed' }]);
  assert.deepEqual(result.freed, { files: 2, bytes: 0 });
});

test('chat delete leaves turn diagnostics to one deferred sweep and never degrades on them', async (t) => {
  const fixture = createFixture(t);
  const diagnostics = path.join(fixture.userDataPath, 'diagnostics', '2026-11-01');
  fs.mkdirSync(diagnostics, { recursive: true });
  const header = (sessionId) => JSON.stringify({ session_id: sessionId });
  fs.writeFileSync(path.join(diagnostics, 'mine.json'), header('sess_diag'));
  fs.writeFileSync(path.join(diagnostics, 'theirs.json'), header('sess_other_chat'));
  fs.writeFileSync(path.join(diagnostics, 'broken.json'), '{ not json');
  assert.ok(fixture.sessionStore.createSessionWithId('sess_diag', { title: 'Diag' }));
  const realOpen = fs.promises.open;
  t.mock.method(fs.promises, 'open', (target, ...rest) => {
    if (path.basename(String(target)) === 'broken.json') throw Object.assign(new Error('io'), { code: 'EIO' });
    return realOpen.call(fs.promises, target, ...rest);
  });

  const result = await deleteSession(fixture.service, 'sess_diag');

  assert.equal(result.cleanup_status, 'complete', 'an unreadable file of another chat cannot degrade this delete');
  assert.equal(fs.existsSync(path.join(diagnostics, 'mine.json')), true, 'the delete itself does not scan');
  await drainTurnDiagnosticsPurges(fixture.service);
  assert.equal(fs.existsSync(path.join(diagnostics, 'mine.json')), false);
  assert.equal(fs.existsSync(path.join(diagnostics, 'theirs.json')), true);
  assert.equal(fs.existsSync(path.join(diagnostics, 'broken.json')), true);
});

test('JB-028: chat delete removes the chat\'s saved tool results from the folder captured before the record went', async (t) => {
  const fixture = createFixture(t);
  assert.ok(fixture.sessionStore.createSessionWithId('sess_spill', { title: 'Spill chat' }));
  const worktree = path.join(fixture.userDataPath, 'wt');
  const tag = crypto.createHash('sha256').update('sess_spill', 'utf8').digest('hex').slice(0, 12);
  const spill = path.join(worktree, '.jenny', 'tool-results', `tool-s${tag}-0123456789abcdef.txt`);
  const other = path.join(worktree, '.jenny', 'tool-results', 'tool-0123456789abcdef.txt');
  fs.mkdirSync(path.dirname(spill), { recursive: true });
  fs.writeFileSync(spill, 'full result');
  fs.writeFileSync(other, 'untagged');
  const captured = [];
  fixture.service.projectAuthority = {
    captureSession(sessionId) {
      captured.push(fixture.sessionStore.getSessionSummary?.(sessionId) ? 'present' : 'gone');
      return { project_id: 'p', root_path: worktree };
    },
  };

  const result = await deleteSession(fixture.service, 'sess_spill');

  assert.equal(result.cleanup_status, 'complete');
  assert.deepEqual(captured, ['present']);
  assert.equal(fs.existsSync(spill), false);
  assert.equal(fs.existsSync(other), true);
});
