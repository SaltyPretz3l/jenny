'use strict';

// new-test-file: a new module (services/team/project-attachments.js) and the http client's one session attachment route.
//
// Row 223 L73 / L74.2: a Project Chat's attachments read by the member client (a sent ask's file, or a side-thread reply's
// file). Covers the wire (the one allowed GET path, the client headers, raw bytes only with the four types the host
// serves, a larger answer refused), the module's rules on a fake live link (a picture only when the type, the first
// bytes and the declared size agree; text under the channel read's rules; a peek's bounds; a host refusal passed
// through by its checked code and reason; at most three reads at once; a stop ends reads in flight), the payload checks
// that run before any request, and the routing through the project client.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const test = require('node:test');

const { createTeamHttp } = require('../services/team/http-client');
const { MEMBER_PREAMBLE_BYTES } = require('../server/team/transport/preamble');
const { createTeamSession } = require('../services/team/team-session');
const { DOWNLOADS_AT_ONCE } = require('../services/team/chat-attachments');
const { createProjectAttachments } = require('../services/team/project-attachments');
const { createTeamProjects } = require('../services/team/team-projects');
const { PROJECT_OPERATIONS, validatePayload } = require('../services/team/ipc-methods');
const { PROJECT_REASONS } = require('../services/team/project-reasons');
const TEAM_DESCRIPTORS = require('../services/ipc-contract/descriptors-team');
const { createDeferred } = require('./helpers/deferred');

const launchSecret = new Uint8Array(crypto.randomBytes(32));
const TEAM = 'team_' + 'a'.repeat(26);
const PROJECT = 'project_' + 'b'.repeat(22);
const SESSION = 'sess_' + 'c'.repeat(22);
const PROMPT_FILE = 'attachment_' + '123e4567-e89b-42d3-a456-426614174000';
const REPLY_FILE = 'tfile_' + 'ab'.repeat(16);
const CLIENT = { client_id: 'client_1', client_token: 'tok_' + 'x'.repeat(40) };
const MIB4 = 4 * 1024 * 1024;

// Real headers: a PNG's IHDR, a JPEG's SOF0 after an APP0, a WebP's VP8X.
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const png = (w, h) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), u32(13), Buffer.from('IHDR'), u32(w), u32(h),
  Buffer.from([8, 6, 0, 0, 0, 0, 0, 0, 0]), Buffer.from('rest of a picture')]);
const jpeg = (w, h) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
  0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
const webp = (w, h) => { const b = Buffer.alloc(40); b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(32, 4); b.write('WEBPVP8X', 8, 'latin1');
  b.writeUInt32LE(10, 16); b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3); return b; };
const gif = (w, h) => { const b = Buffer.alloc(20); b.write('GIF89a', 0, 'latin1'); b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8); return b; };
const PNG = png(64, 48);
const PATH = (session, file) => `/api/v1/sessions/${session}/attachments/${file}`;

// ------------------------------------------------------------------ the wire

async function rawServer(t, respond) {
  const sockets = [];
  const server = net.createServer((socket) => {
    const record = { chunks: [], socket };
    sockets.push(record);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      record.chunks.push(chunk);
      const all = Buffer.concat(record.chunks).subarray(MEMBER_PREAMBLE_BYTES);
      if (all.indexOf('\r\n\r\n') >= 0 && !record.done) { record.done = true; respond(socket, record); }
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { for (const r of sockets) r.socket.destroy(); server.close(() => resolve()); }));
  return { port: server.address().port, sockets };
}

function reply(socket, status, type, body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 ${status} OK\r\nContent-Type: ${type}\r\nContent-Length: ${bytes.length}\r\nConnection: close\r\n\r\n`, 'latin1'), bytes]));
}

const sentHead = (record) => Buffer.concat(record.chunks).subarray(MEMBER_PREAMBLE_BYTES).toString('latin1');

test('a read is one GET to the session attachment path with the client headers; bytes come back with the served type', async (t) => {
  let mode = 'png';
  const server = await rawServer(t, (socket) => {
    if (mode === 'png') reply(socket, 200, 'image/png', PNG);
    else if (mode === 'text') reply(socket, 200, 'text/plain; charset=utf-8', Buffer.from('hello'));
    else if (mode === 'gif') reply(socket, 200, 'image/gif', gif(4, 4));
    else if (mode === 'octet') reply(socket, 200, 'application/octet-stream', Buffer.from('x'));
    else reply(socket, 403, 'application/json', { ok: false, error: { code: 'CMP-HOST-0003', reason: 'attachment_reference_not_found' } });
  });
  const session = createTeamSession({ http: createTeamHttp({ port: server.port, launchSecret }), appVersion: '1.7.1' });
  const get = (file = PROMPT_FILE) => session.conversationFile(CLIENT, { sessionId: SESSION, attachmentId: file });
  const png1 = await get();
  assert.deepEqual([png1.ok, png1.type, png1.bytes.equals(PNG)], [true, 'image/png', true]);
  const head = sentHead(server.sockets[0]);
  assert.ok(head.startsWith(`GET ${PATH(SESSION, PROMPT_FILE)} HTTP/1.1\r\n`), head.split('\r\n')[0]);
  assert.match(head, /\r\nX-Client-Id: client_1\r\n/i);
  mode = 'text';
  const text = await get(REPLY_FILE);
  assert.deepEqual([text.ok, text.type, text.bytes.toString()], [true, 'text/plain', 'hello']);
  assert.ok(sentHead(server.sockets[1]).startsWith(`GET ${PATH(SESSION, REPLY_FILE)} HTTP/1.1\r\n`));
  // The host serves four types here; any other 200 is not read as a file.
  for (const other of ['gif', 'octet']) {
    mode = other;
    await assert.rejects(get(), (error) => error.reason === 'team_response_invalid', other);
  }
  mode = 'refused';
  assert.deepEqual(await get(), { ok: false, error: { code: 'CMP-HOST-0003', reason: 'attachment_reference_not_found' } });
});

test('a file answer over 4 MiB is refused, not cut', async (t) => {
  const server = await rawServer(t, (socket) => reply(socket, 200, 'image/png', Buffer.concat([PNG, Buffer.alloc(MIB4)])));
  const session = createTeamSession({ http: createTeamHttp({ port: server.port, launchSecret }), appVersion: '1.7.1' });
  await assert.rejects(session.conversationFile(CLIENT, { sessionId: SESSION, attachmentId: PROMPT_FILE }),
    (error) => error.reason === 'team_response_too_large');
});

test('the new path reaches nothing else: any other shape is refused before a socket opens, and no other call takes it', async (t) => {
  const server = await rawServer(t, (socket) => reply(socket, 200, 'application/json', { ok: true }));
  const http = createTeamHttp({ port: server.port, launchSecret });
  const refused = (error) => ['team_request_invalid', 'team_path_invalid', 'team_request_too_large'].includes(error.reason);
  const good = PATH(SESSION, PROMPT_FILE);
  const bad = [
    PATH(SESSION, '..'), PATH(SESSION, `${PROMPT_FILE}/extra`), `${good}?x=1`, `${good}#x`, `${good}/`, PATH(`${SESSION}/..`, PROMPT_FILE),
    PATH('session_x', PROMPT_FILE), PATH('x', PROMPT_FILE), PATH(SESSION, `${PROMPT_FILE}%2e`), PATH(SESSION, 'a.b'), PATH(SESSION, ''),
    PATH(SESSION, 'x'.repeat(129)), `/api/v1/sessions/${SESSION}/messages/${PROMPT_FILE}`, `/api/v1/sessions/${SESSION}/snapshot`,
    `/api/v1/sessions/${SESSION}/attachments`, `/api/v1/sessions/${SESSION}`, '/api/v1/attachments', `/api/v1/sessions/${SESSION}/attachments/${PROMPT_FILE}\n`,
    `/api/v1/team/chat/attachments/${SESSION}/${PROMPT_FILE}`,
  ];
  for (const path of bad) await assert.rejects(http.getConversationFile(path), refused, JSON.stringify(path));
  // The one pattern serves a GET of this getter only.
  await assert.rejects(http.getChatFile(good), refused);
  await assert.rejects(http.request('GET', good), refused);
  await assert.rejects(http.openStream(good), refused);
  await assert.rejects(http.postChatUpload(good, PNG, { type: 'image/png' }), refused);
  await assert.rejects(http.putPart(good, PNG), refused);
  await assert.rejects(http.getPart(good), refused);
  assert.equal(server.sockets.length, 0, 'no socket opened');
});

// ------------------------------------------------------------------ the module, on a fake live link

// A manager whose live link records each file read; `file` answers it (a function or a value).
function fakeLink({ file, state = 'online' } = {}) {
  const calls = [];
  const status = { state };
  const session = {
    conversationFile: async (client, args) => { calls.push(args); return typeof file === 'function' ? file(args) : file; },
  };
  const link = { session, client: CLIENT };
  const manager = {
    snapshot: () => ({ state: status.state, member_id: 'member_me', member_state: 'active', role: 'writer' }),
    borrow: () => ({ online: status.state === 'online', link, ensureClient: async () => null }),
    onEvent: () => () => {},
    command: async () => ({ ok: true, projects: [], sessions: [] }),
  };
  return { manager, calls, status };
}

const IDS = { team_id: TEAM, project_id: PROJECT, session_id: SESSION, attachment_id: PROMPT_FILE };
const build = (fake, logs = []) => createProjectAttachments({ teamId: TEAM, manager: fake.manager, log: (level, event, fields) => logs.push({ level, event, fields }) });
const served = (bytes, type) => ({ ok: true, bytes, type });
const refusal = (reason, code = 'invalid_request') => ({ ok: false, error: { code, reason } });

test('a picture is answered as a data: URL only for PNG, JPEG or WebP whose type, first bytes and declared size agree', async () => {
  const fake = fakeLink({ file: served(PNG, 'image/png') });
  const att = build(fake);
  assert.deepEqual(await att.handle('conversationAttachmentImage', IDS), { ok: true, data_url: `data:image/png;base64,${PNG.toString('base64')}` });
  assert.deepEqual(fake.calls[0].sessionId, SESSION);
  assert.deepEqual(fake.calls[0].attachmentId, PROMPT_FILE);
  for (const [bytes, type] of [[jpeg(80, 60), 'image/jpeg'], [webp(80, 60), 'image/webp'], [png(8192, 4000), 'image/png']]) {
    const own = build(fakeLink({ file: served(bytes, type) }));
    assert.deepEqual(await own.handle('conversationAttachmentImage', IDS), { ok: true, data_url: `data:${type};base64,${bytes.toString('base64')}` }, type);
  }
});

test('anything that is not a drawable picture is team_attachment_not_image', async () => {
  const wrong = [
    [PNG, 'image/jpeg'], // a JPEG served with PNG bytes
    [jpeg(80, 60), 'image/png'],
    [png(9000, 10), 'image/png'], // a side over 8192
    [png(8192, 8192), 'image/png'], // over 40 megapixels
    [png(0, 10), 'image/png'],
    [Buffer.from('hello'), 'text/plain'], // not a picture
    [Buffer.from('<html>'), 'image/png'],
    [gif(4, 4), 'application/octet-stream'], // no GIF path here
    [gif(4, 4), 'image/gif'],
    [PNG, 'application/octet-stream'],
    [PNG, undefined],
  ];
  for (const [bytes, type] of wrong) {
    const answer = await build(fakeLink({ file: served(bytes, type) })).handle('conversationAttachmentImage', IDS);
    assert.deepEqual(answer, refusal('team_attachment_not_image'), `${type} ${bytes.length}`);
  }
});

test('text: the same answers as the channel read, full and peek', async () => {
  const text = (bytes, type = 'text/plain') => build(fakeLink({ file: served(Buffer.from(bytes), type) }));
  const FULL = { ...IDS, attachment_id: REPLY_FILE };
  assert.deepEqual(await text('h\u00e9llo\nworld\n').handle('conversationAttachmentText', FULL),
    { ok: true, text: 'h\u00e9llo\nworld\n', truncated: false, total_bytes: 13 });
  // a BOM is dropped
  assert.deepEqual(await text(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom')])).handle('conversationAttachmentText', FULL),
    { ok: true, text: 'bom', truncated: false, total_bytes: 6 });
  // cut at 512,000 bytes back to a whole character
  const long = 'a' + '\u00e9'.repeat(300_000);
  const cut = await text(long).handle('conversationAttachmentText', FULL);
  assert.equal(cut.ok, true);
  assert.equal(cut.truncated, true);
  assert.equal(Buffer.byteLength(cut.text), 511_999);
  assert.equal(cut.total_bytes, 600_001);
  // an extension on a name makes a served picture type read as text; the bytes still decide
  assert.deepEqual(await text('x = 1', 'image/png').handle('conversationAttachmentText', { ...FULL, name: 'a.py' }),
    { ok: true, text: 'x = 1', truncated: false, total_bytes: 5 });
  assert.deepEqual(await text('x = 1', 'image/png').handle('conversationAttachmentText', FULL), refusal('team_attachment_not_text'));
  // binary: a NUL, bytes that are not UTF-8, a picture
  for (const bytes of [Buffer.from([0x68, 0x00, 0x69]), Buffer.from([0xff, 0xfe, 0x41]), Buffer.from([0xc3]), PNG]) {
    assert.deepEqual(await text(bytes).handle('conversationAttachmentText', FULL), refusal('team_attachment_not_text'), bytes.toString('hex'));
  }
  assert.deepEqual(await text(PNG, 'image/png').handle('conversationAttachmentText', FULL), refusal('team_attachment_not_text'));
});

test('a peek is the first three non-blank lines, each cut to 200 characters, of a file of at most 64 KiB', async () => {
  const peek = (bytes) => build(fakeLink({ file: served(Buffer.from(bytes), 'text/plain') })).handle('conversationAttachmentText', { ...IDS, peek: true });
  assert.deepEqual(await peek('\n  \none\r\ntwo\n\nthree\nfour\n'), { ok: true, lines: ['one', 'two', 'three'] });
  assert.deepEqual(await peek(`${'x'.repeat(250)}\nb`), { ok: true, lines: ['x'.repeat(200), 'b'] });
  const edge = Buffer.alloc(65_536, 0x61);
  assert.equal((await peek(edge)).ok, true, 'exactly 64 KiB is allowed');
  assert.deepEqual(await peek(Buffer.alloc(65_537, 0x61)), refusal('team_attachment_too_large_for_peek'));
  assert.deepEqual(await peek(Buffer.from([0x68, 0x00])), refusal('team_attachment_not_text'));
});

test('a host refusal passes through with only its checked code and reason; an answer off shape is team_answer_invalid', async () => {
  const host = { ok: false, error: { code: 'CMP-HOST-0003', reason: 'attachment_reference_not_found', retryable: true, detail: 'C:\\secret\\a.png', file: PROMPT_FILE } };
  const logs = [];
  const answer = await build(fakeLink({ file: host }), logs).handle('conversationAttachmentImage', IDS);
  assert.deepEqual(answer, { ok: false, error: { code: 'CMP-HOST-0003', reason: 'attachment_reference_not_found', retryable: true } });
  const odd = { ok: false, error: { code: 'x y', reason: 'Bad Reason!' } };
  assert.deepEqual((await build(fakeLink({ file: odd })).handle('conversationAttachmentText', IDS)).error, { code: 'CMP-TEAM-0001', reason: 'team_unavailable' });
  for (const wrong of [served(Buffer.alloc(0), 'image/png'), served(Buffer.alloc(MIB4 + 1), 'text/plain'), { ok: true }, { ok: true, bytes: 'text' }]) {
    assert.equal((await build(fakeLink({ file: wrong })).handle('conversationAttachmentText', IDS)).error.reason, 'team_answer_invalid');
  }
  // Every refusal word the module answers is on the client's closed list.
  for (const word of ['attachment_reference_not_found', 'team_attachment_not_image', 'team_attachment_not_text', 'team_attachment_too_large_for_peek',
    'team_not_connected', 'team_connection_stopped', 'team_answer_invalid', 'team_request_aborted']) {
    assert.ok(PROJECT_REASONS.includes(word), word);
  }
  const text = JSON.stringify(logs);
  for (const secret of [PROMPT_FILE, SESSION, 'secret', 'a.png']) assert.equal(text.includes(secret), false, `no ${secret} in the log`);
  for (const entry of logs) assert.deepEqual(Object.keys(entry.fields).sort(), ['reason', 'team_id']);
});

test('logs carry the team id and a reason word, never a name, an id or a byte', async () => {
  const logs = [];
  await build(fakeLink({ file: served(Buffer.from('hello'), 'image/png') }), logs).handle('conversationAttachmentImage', IDS);
  await build(fakeLink({ file: refusal('attachment_reference_not_found', 'CMP-HOST-0003') }), logs).handle('conversationAttachmentText', { ...IDS, name: 'secret.txt' });
  assert.ok(logs.length >= 1);
  const text = JSON.stringify(logs);
  for (const secret of [PROMPT_FILE, SESSION, PROJECT, 'secret.txt', 'hello']) assert.equal(text.includes(secret), false, secret);
  for (const entry of logs) assert.equal(entry.fields.team_id, TEAM);
});

test('a team that is not online answers team_not_connected and sends nothing; a stopped one answers team_connection_stopped', async () => {
  const fake = fakeLink({ file: served(PNG, 'image/png'), state: 'reconnecting' });
  const att = build(fake);
  for (const method of ['conversationAttachmentImage', 'conversationAttachmentText']) {
    assert.equal((await att.handle(method, IDS)).error.reason, 'team_not_connected');
  }
  assert.equal(fake.calls.length, 0);
  att.stop();
  assert.equal((await att.handle('conversationAttachmentImage', IDS)).error.reason, 'team_connection_stopped');
  assert.equal(fake.calls.length, 0);
});

test('a payload the module cannot trust sends nothing', async () => {
  const fake = fakeLink({ file: served(PNG, 'image/png') });
  const att = build(fake);
  for (const wrong of [{ ...IDS, attachment_id: '../x' }, { ...IDS, attachment_id: 'a/b' }, { ...IDS, session_id: 'x/y' }, { ...IDS, session_id: '..' },
    { ...IDS, attachment_id: 5 }, { ...IDS, attachment_id: '' }, { ...IDS, session_id: undefined }]) {
    assert.equal((await att.handle('conversationAttachmentImage', wrong)).error.reason, 'team_request_invalid', JSON.stringify(wrong));
  }
  assert.equal((await att.handle('conversationAttachmentNope', IDS)).error.reason, 'team_request_invalid');
  assert.equal(fake.calls.length, 0);
});

test('at most three reads are in flight; the rest wait their turn and a stop ends them all', async () => {
  const gates = [];
  const fake = fakeLink({ file: () => { const gate = createDeferred(); gates.push(gate); return gate.promise; } });
  const att = build(fake);
  assert.equal(DOWNLOADS_AT_ONCE, 3);
  const reads = Array.from({ length: 5 }, (_, i) => att.handle('conversationAttachmentImage', { ...IDS, attachment_id: `attachment_${i}` }));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(fake.calls.length, 3, 'three reads started, two wait');
  assert.equal(att.inFlight(), 3);
  gates[0].resolve(served(PNG, 'image/png'));
  assert.equal((await reads[0]).ok, true);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(fake.calls.length, 4, 'one finished, the next one started');
  assert.deepEqual(fake.calls.map((call) => call.attachmentId), ['attachment_0', 'attachment_1', 'attachment_2', 'attachment_3']);
  att.stop();
  const ended = await Promise.all(reads.slice(1));
  assert.deepEqual(ended.map((answer) => answer.error.reason), Array(4).fill('team_connection_stopped'));
  assert.equal(fake.calls.length, 4, 'the waiting read never sent a request');
  assert.equal(att.inFlight(), 0);
  for (const gate of gates) gate.resolve(served(PNG, 'image/png'));
});

// ------------------------------------------------------------------ the payloads and the project client

test('payloads: the project and session in the other conversation methods\' shapes, the attachment id one of the two host shapes', () => {
  const image = (over = {}) => validatePayload('conversationAttachmentImage', { ...IDS, ...over });
  const text = (over = {}) => validatePayload('conversationAttachmentText', { ...IDS, ...over });
  assert.equal(image().ok, true);
  assert.equal(image({ attachment_id: REPLY_FILE }).ok, true);
  assert.deepEqual(image().value, IDS);
  assert.equal(text({ peek: true, name: 'a.md' }).ok, true);
  assert.equal(text({ peek: false }).ok, true);
  const bads = [{ attachment_id: 'a/b' }, { attachment_id: '..' }, { attachment_id: 'a.b' }, { attachment_id: 'a b' }, { attachment_id: '' },
    { attachment_id: 'x'.repeat(129) }, { attachment_id: 5 }, { attachment_id: undefined }, { attachment_id: `${PROMPT_FILE}?x` },
    { session_id: 'x/y' }, { session_id: 'session_1' }, { session_id: '' }, { project_id: 'x' }, { project_id: '../p' }, { team_id: 'x' },
    { extra: 1 }];
  for (const bad of bads) {
    assert.equal(image(bad).ok, false, `image ${JSON.stringify(bad)}`);
    assert.equal(text(bad).ok, false, `text ${JSON.stringify(bad)}`);
  }
  for (const bad of [{ peek: 'yes' }, { name: '' }, { name: 'x'.repeat(256) }, { name: 5 }]) assert.equal(text(bad).ok, false, JSON.stringify(bad));
  assert.equal(image({ peek: true }).ok, false, 'a picture read takes no peek');
  assert.equal(image({ name: 'a.png' }).ok, false, 'a picture read takes no name');
  assert.equal(validatePayload('conversationAttachmentImage', null).ok, false);
});

test('both methods are local reads: descriptors, channels and no host operation', () => {
  assert.equal(PROJECT_OPERATIONS.conversationAttachmentImage, null);
  assert.equal(PROJECT_OPERATIONS.conversationAttachmentText, null);
  assert.ok(Object.hasOwn(PROJECT_OPERATIONS, 'conversationAttachmentImage') && Object.hasOwn(PROJECT_OPERATIONS, 'conversationAttachmentText'));
  assert.deepEqual(TEAM_DESCRIPTORS['team.conversationAttachmentImage'], { kind: 'invoke', channel: 'team:conversation-attachment-image' });
  assert.deepEqual(TEAM_DESCRIPTORS['team.conversationAttachmentText'], { kind: 'invoke', channel: 'team:conversation-attachment-text' });
});

test('the project client routes both methods to the team\'s reads and ends them when the team stops', async () => {
  const fake = fakeLink({ file: served(Buffer.from('hello'), 'text/plain') });
  const projects = createTeamProjects({ push: () => {}, timers: { setInterval: () => ({ unref() {} }), clearInterval() {}, setTimeout: () => ({ unref() {} }), clearTimeout() {} } });
  projects.connectionChanged(TEAM, fake.manager);
  assert.deepEqual(await projects.call('conversationAttachmentText', { ...IDS, peek: true }), { ok: true, lines: ['hello'] });
  assert.deepEqual(fake.calls.map((call) => [call.sessionId, call.attachmentId]), [[SESSION, PROMPT_FILE]]);
  assert.equal((await projects.call('conversationAttachmentImage', { ...IDS, team_id: 'team_' + 'z'.repeat(26) })).error.reason, 'team_not_found');
  // A read in flight when the team is dropped ends, and the team answers nothing more.
  const gate = createDeferred();
  const slow = fakeLink({ file: () => gate.promise });
  const other = createTeamProjects({ push: () => {}, timers: { setInterval: () => ({ unref() {} }), clearInterval() {}, setTimeout: () => ({ unref() {} }), clearTimeout() {} } });
  other.connectionChanged(TEAM, slow.manager);
  const pending = other.call('conversationAttachmentImage', IDS);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(slow.calls.length, 1);
  other.drop(TEAM);
  assert.equal((await pending).error.reason, 'team_connection_stopped');
  assert.equal((await other.call('conversationAttachmentImage', IDS)).error.reason, 'team_not_found');
  gate.resolve(served(PNG, 'image/png'));
  await projects.stopAll();
  await other.stopAll();
});
