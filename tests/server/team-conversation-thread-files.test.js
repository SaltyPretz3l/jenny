'use strict';

// new-test-file: row 223 L73 adds files to a side-thread reply (server/team/conversation-thread-files.js, the thread
// store and module, the asset route's read of a reply's file); tests/server/team-conversation-threads.test.js would pass
// its line cap. Through the real router on the team project fixture: P has Alice admin, Carl writer, Rae reader; Q has
// Bob admin. The fixture's backend has no asset store, so one is lent to it for each test.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { validateCommand } = require('../../server/api-contract');
const { AttachmentAssetStore } = require('../../services/attachment-asset-store');
const { createAttachmentContentStore } = require('../../services/host/attachment-content-store');
const { newCollabId } = require('../../server/team/collab-schemas');
const { readReplyFile } = require('../../server/team/conversation-thread-files');
const { createConversationThreads } = require('../../server/team/conversation-threads');
const { createConversationThreadStore } = require('../../server/team/conversation-threads-store');
const { BackendHarness } = require('../helpers/command-router-fixture');
const { BOUNDED, reasonOf, setup } = require('./helpers/team-approvals-fixture');
require('./helpers/no-disk-flush').stubForFile();

const [READ, POST, EDIT, DELETE] = ['read', 'post', 'edit', 'delete'].map((name) => `team.project.thread.${name}`);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(48)]);
const PUBLIC_KEYS = ['display_name', 'id', 'kind', 'mime_type', 'size_bytes'];
const FILE_ID = /^tfile_[0-9a-f]{32}$/u;
const MISSING = `tfile_${'0'.repeat(32)}`;

// The team host fixture with an asset store on its backend (restored after the test).
async function hosted(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-thread-files-'));
  const assets = new AttachmentAssetStore({ rootDir, nativeImage: null });
  Object.defineProperty(BackendHarness.prototype, 'attachmentAssetStore', {
    configurable: true,
    get: () => assets,
    set() {},
  });
  t.after(() => { delete BackendHarness.prototype.attachmentAssetStore; fs.rmSync(rootDir, { recursive: true, force: true }); });
  return setup(t);
}

const call = (s, who, operation, params = {}, sessionId = s.sP) => s.send(who, operation,
  { project_id: s.P, session_id: sessionId, ...params }, { session_id: sessionId });
function stage(s, who, name, bytes, type = 'text/plain') {
  const staged = s.h.core.assets.upload({ deviceId: s.device(who), bytes, displayName: name, mimeType: type });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  return staged.attachment.id;
}
async function rootOf(s, who = 'carl', sessionId = s.sP) {
  const answer = await call(s, who, 'team.project.message.post', { text: 'root words' }, sessionId);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.message_id;
}
const postWith = (s, who, root, ids, sessionId = s.sP) => call(s, who, POST, { root_id: root, root_kind: 'message', text: 'with files',
  ...(ids ? { attachment_ids: ids } : {}) }, sessionId);
const replies = async (s, root, who = 'alice') => (await call(s, who, READ, { root_id: root })).thread.replies;
const fetchFile = (s, who, sessionId, id) => s.h.fileRoute(who, 'GET', `/api/v1/sessions/${sessionId}/attachments/${id}`,
  { routes: s.h.core.assetRoutes });
const notFound = (served) => [served.status, served.json?.error?.reason ?? null, served.bytes.length > 0 && served.json === null];
const threadsDir = (s) => path.join(s.h.config.userDataPath, 'team-conv-threads');
const filesDir = (s, sessionId = s.sP) => path.join(threadsDir(s), `${sessionId}.files`);
const onDisk = (s, sessionId) => { try { return fs.readdirSync(filesDir(s, sessionId)).sort(); } catch { return []; } };

test('a reply with one file and one with four: public records with host-made ids, served to a reader byte for byte', BOUNDED, async (t) => {
  const s = await hosted(t);
  const root = await rootOf(s);
  const texts = ['alpha', 'beta', 'gamma', 'delta'].map((word) => Buffer.from(`${word} notes\n`));
  const first = await postWith(s, 'carl', root, [stage(s, 'carl', 'one.txt', texts[0])]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(Object.keys(first).sort(), ['ok', 'reply_count', 'reply_id', 'rev', 'root_id']);
  const staged = [stage(s, 'carl', 'shot.png', PNG, 'image/png'), ...texts.slice(1).map((bytes, index) => stage(s, 'carl', `n${index}.txt`, bytes))];
  const second = await postWith(s, 'carl', root, staged);
  assert.equal(second.ok, true, JSON.stringify(second));
  const [one, four] = await replies(s, root, 'rae');
  assert.deepEqual([one.attachments.length, four.attachments.length], [1, 4]);
  const kept = [...one.attachments, ...four.attachments];
  for (const file of kept) {
    assert.deepEqual(Object.keys(file).sort(), PUBLIC_KEYS);
    assert.match(file.id, FILE_ID);
  }
  assert.deepEqual(four.attachments.map((file) => [file.kind, file.mime_type, file.size_bytes]),
    [['image', 'image/png', PNG.length], ...texts.slice(1).map((bytes) => ['text', 'text/plain', bytes.length])]);
  assert.deepEqual(four.attachments.slice(1).map((file) => file.display_name), ['n0.txt', 'n1.txt', 'n2.txt']);
  assert.equal(new Set(kept.map((file) => file.id)).size, 5);
  assert.equal(kept.some((file) => staged.includes(file.id)), false, 'never the staged id');
  assert.deepEqual(onDisk(s), kept.map((file) => file.id).sort(), 'the bytes are kept under host-made names');
  const expected = [texts[0], PNG, ...texts.slice(1)];
  for (const [index, file] of kept.entries()) {
    const served = await fetchFile(s, 'rae', s.sP, file.id);
    assert.equal(served.status, null, JSON.stringify(served.json));
    assert.equal(served.bytes.equals(expected[index]), true, file.display_name);
    assert.equal(served.headers['Content-Type'], file.mime_type);
  }
  const logs = s.h.logText();
  assert.equal(['one.txt', 'n0.txt', 'shot.png', 'alpha notes'].some((word) => logs.includes(word)), false, 'no file name or content in a log');
});

test('the schema takes 1 to 4 distinct well-formed ids', () => {
  const base = { api_version: 1, operation: POST, request_id: 'request_1', client_id: 'client_1', boot_epoch: 'boot_1', session_id: 'session_1' };
  const check = (ids) => validateCommand({ ...base, params: { project_id: 'project_p', session_id: 'session_1', root_id: 'm1',
    root_kind: 'message', text: 'hi', attachment_ids: ids } }).ok;
  assert.equal(check(['attachment_1']), true);
  assert.equal(check(['a1', 'a2', 'a3', 'a4']), true);
  assert.equal(check(['a1', 'a2', 'a3', 'a4', 'a5']), false, 'a fifth id');
  assert.equal(check(['a1', 'a1']), false, 'a repeat');
  assert.equal(check(['has space']), false, 'a malformed id');
  assert.equal(check(['../x']), false);
  assert.equal(check([]), false, 'an empty list');
});

test('an id the resolver refuses refuses the whole post with its word: nothing is stored and the staged files stay usable', BOUNDED, async (t) => {
  const s = await hosted(t);
  const root = await rootOf(s);
  const hers = stage(s, 'alice', 'hers.txt', Buffer.from('hers'));
  const mine = stage(s, 'carl', 'mine.txt', Buffer.from('mine'));
  assert.equal(reasonOf(await postWith(s, 'carl', root, [hers])), 'attachment_not_owned', 'staged by another device');
  assert.equal(reasonOf(await postWith(s, 'carl', root, [mine, hers])), 'attachment_not_owned', 'one bad id refuses all');
  assert.equal(reasonOf(await postWith(s, 'carl', root, ['attachment_never_staged'])), 'attachment_not_owned');
  const real = Date.now;
  const later = real() + 25 * 60 * 60 * 1000;
  Date.now = () => later;
  try { assert.equal(reasonOf(await postWith(s, 'carl', root, [mine])), 'attachment_not_owned', 'expired'); }
  finally { Date.now = real; }
  assert.deepEqual((await call(s, 'alice', READ)).threads, [], 'no thread was opened');
  assert.deepEqual(onDisk(s), []);
  assert.equal((await postWith(s, 'alice', root, [hers])).ok, true, 'still hers to send');
  assert.equal((await postWith(s, 'carl', root, [mine])).ok, true, 'still his');
});

test('a thread at its reply cap refuses a post with files before any file is kept', BOUNDED, async (t) => {
  const s = await hosted(t);
  const root = await rootOf(s);
  const seed = (index) => ({ id: newCollabId('thr_', 1_700_000_000_000 + index, crypto.randomBytes),
    author: { kind: 'member', member_id: s.member('carl') }, text: `seed ${index}`, created_at: '2026-12-07T10:00:00.000Z',
    edited_at: null, edits: [], reactions: {}, deleted: null });
  fs.mkdirSync(threadsDir(s), { recursive: true });
  fs.writeFileSync(path.join(threadsDir(s), `${s.sP}.json`), JSON.stringify({ schema_version: 1, session_id: s.sP, rev: 1,
    threads: [{ root_id: root, root_kind: 'message', created_at: '2026-12-07T10:00:00.000Z', reply_count: 200,
      last_reply_at: '2026-12-07T10:00:00.000Z', replies: Array.from({ length: 200 }, (_, index) => seed(index)) }] }));
  assert.equal(reasonOf(await postWith(s, 'carl', root, [stage(s, 'carl', 'late.txt', Buffer.from('late'))])), 'team_thread_limit');
  assert.deepEqual(onDisk(s), []);
  assert.equal(Object.hasOwn((await replies(s, root))[0], 'attachments'), false, 'an earlier reply without the key reads as no files');
});

test('who reads: outside the project, another conversation and a missing file answer alike; a deleted reply\'s file is gone', BOUNDED, async (t) => {
  const s = await hosted(t);
  const root = await rootOf(s);
  const posted = await postWith(s, 'carl', root, [stage(s, 'carl', 'plan.txt', Buffer.from('the plan'))]);
  const [{ attachments: [file] }] = await replies(s, root);
  assert.equal((await fetchFile(s, 'alice', s.sP, file.id)).bytes.toString(), 'the plan');
  const outsider = [await fetchFile(s, 'bob', s.sP, file.id), await fetchFile(s, 'bob', s.sP, MISSING)];
  assert.notEqual(outsider[0].status, null, 'a member of another project reads nothing');
  assert.deepEqual(notFound(outsider[0]), notFound(outsider[1]), 'no difference between not yours and not there');
  const elsewhere = [await fetchFile(s, 'carl', s.sP2, file.id), await fetchFile(s, 'carl', s.sP2, MISSING)];
  assert.deepEqual(notFound(elsewhere[0]), notFound(elsewhere[1]));
  assert.equal(elsewhere[0].json.error.reason, 'attachment_reference_not_found');
  // An edit keeps the files; a delete takes them from the stub and the disk.
  assert.equal((await call(s, 'carl', EDIT, { root_id: root, reply_id: posted.reply_id, text: 'edited' })).ok, true);
  assert.deepEqual((await replies(s, root))[0].attachments, [file]);
  assert.equal((await call(s, 'carl', DELETE, { root_id: root, reply_id: posted.reply_id })).ok, true);
  const [stub] = await replies(s, root);
  assert.deepEqual([stub.text, Object.hasOwn(stub, 'attachments')], ['', false]);
  assert.deepEqual(onDisk(s), []);
  assert.deepEqual(notFound(await fetchFile(s, 'alice', s.sP, file.id)), notFound(await fetchFile(s, 'alice', s.sP, MISSING)));
});

test('a restart keeps the files; deleting the project removes them; a start prune drops a gone conversation\'s files', BOUNDED, async (t) => {
  const s = await hosted(t);
  const root = await rootOf(s);
  assert.equal((await postWith(s, 'carl', root, [stage(s, 'carl', 'keep.txt', Buffer.from('kept bytes'))])).ok, true);
  const [{ attachments: [file] }] = await replies(s, root);
  const profile = s.h.config.userDataPath;
  const fresh = createConversationThreadStore({ userDataPath: profile }).read(s.sP);
  assert.deepEqual(fresh.doc.threads[0].replies[0].attachments, [file], 'a new store over the same folder');
  assert.equal(readReplyFile(profile, s.sP, file.id).bytes.toString(), 'kept bytes');
  assert.equal(readReplyFile(profile, s.sP2, file.id), null, 'only under its own conversation');
  await s.h.ok(s.send('alice', 'team.project.delete', { project_id: s.P }), 'delete');
  assert.equal(fs.existsSync(filesDir(s)), false, 'the conversation took its files with it');
  const ghost = filesDir(s, 'sess_ghost_conversation');
  fs.mkdirSync(ghost, { recursive: true });
  fs.writeFileSync(path.join(ghost, MISSING), 'orphan');
  assert.equal(s.h.core.router.pruneThreads() >= 1, true);
  assert.equal(fs.existsSync(ghost), false);
});

test('a hostile file name is cleaned before any client sees it', BOUNDED, async (t) => {
  const s = await hosted(t);
  const root = await rootOf(s);
  assert.equal((await postWith(s, 'carl', root, [stage(s, 'carl', 'evil name\u0085x.txt', Buffer.from('x'))])).ok, true);
  const [{ attachments: [file] }] = await replies(s, root, 'rae');
  assert.equal(file.display_name, 'evil name x.txt');
});

// A thread module on its own with a stand-in resolver over a real text store, to bound the bytes a conversation keeps.
function alone(t, bytesMax) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-thread-files-bound-'));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  const sessionId = 'sess_aaaaaaaaaaaaaaaaaaaaaaaa';
  const content = createAttachmentContentStore(userDataPath);
  const staged = new Map();
  const stageText = (id, text) => {
    const bytes = Buffer.from(text);
    content.save({ id }, bytes);
    staged.set(id, { id, kind: 'text', displayName: `${id}.txt`, mimeType: 'text/plain', sizeBytes: bytes.length, text });
  };
  const resolveAttachments = async (ids, { deviceId }) => (deviceId === 'device_x' && ids.every((id) => staged.has(id))
    ? { ok: true, attachments: ids.map((id) => staged.get(id)) } : { ok: false, error: { kind: 'forbidden', reason: 'attachment_not_owned' } });
  const module = createConversationThreads({
    backend: { sessionStore: { peekSessionMessages: () => [{ id: 'message_root', role: 'user', content: 'a prompt' }],
      peekSessionSummary: () => ({ project_id: 'project_p' }) } },
    conversationGate: { gate: () => null }, receipts: { lookup: () => ({ found: false }) }, runReceipt: (_command, _context, run) => run(),
    queue: { run: (_id, run) => run() }, trustedAuthor: () => ({ member_id: 'member_carl' }), publish: () => {}, canAdmit: () => true,
    approvalKnown: () => false, resolveAttachments,
    threads: createConversationThreadStore({ userDataPath, attachmentBytesMax: bytesMax }) });
  const send = (operation, params) => module.dispatch({ operation, request_id: `request_${crypto.randomUUID()}`, session_id: sessionId,
    params: { project_id: 'project_p', session_id: sessionId, root_id: 'message_root', ...params } }, { deviceId: 'device_x' });
  const disk = () => { try { return fs.readdirSync(path.join(userDataPath, 'team-conv-threads', `${sessionId}.files`)); } catch { return []; } };
  return { send, stageText, disk };
}

test('a conversation keeps at most its byte bound of reply files: a post past it is refused and keeps nothing', BOUNDED, async (t) => {
  const { send, stageText, disk } = alone(t, 10);
  for (const id of ['first', 'second', 'third']) stageText(id, 'six b!');
  const first = await send(POST, { root_kind: 'message', text: 'one', attachment_ids: ['first'] });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(reasonOf(await send(POST, { root_kind: 'message', text: 'two', attachment_ids: ['second'] })), 'team_thread_limit');
  assert.equal(disk().length, 1, 'the refused post kept no file');
  assert.equal(reasonOf(await send(POST, { root_kind: 'message', text: 'x', attachment_ids: ['nope'] })), 'attachment_not_owned');
  assert.equal((await send(DELETE, { reply_id: first.reply_id })).ok, true);
  assert.equal(disk().length, 0);
  assert.equal((await send(POST, { root_kind: 'message', text: 'two', attachment_ids: ['second'] })).ok, true, 'a delete frees its bytes');
});

test('a file no live reply names is swept from the folder when the next post keeps files', BOUNDED, async (t) => {
  const s = await hosted(t);
  const root = await rootOf(s);
  const first = await postWith(s, 'alice', root, [stage(s, 'alice', 'a.txt', Buffer.from('one'))]);
  assert.equal(first.ok, true);
  const stray = `tfile_${'ab'.repeat(16)}`;
  fs.writeFileSync(path.join(filesDir(s), stray), 'left by a crash');
  fs.writeFileSync(path.join(filesDir(s), 'notes.txt'), 'not ours'); // a name of another shape is left alone
  assert.equal((await postWith(s, 'alice', root, [stage(s, 'alice', 'b.txt', Buffer.from('two'))])).ok, true);
  const names = onDisk(s);
  assert.equal(names.includes(stray), false);
  assert.equal(names.includes('notes.txt'), true);
  assert.equal(names.filter((name) => FILE_ID.test(name)).length, 2);
});
