'use strict';
// new-test-file: `view_picture` (look again at a picture attached earlier) and its per-turn gate are a new surface.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionExecutionAuthority } = require('../services/backend/session-execution-authority');
const { chatPictures, withPictureEngineGate, withPictureToolGate } = require('../services/backend/chat-picture-tool-gate');
const { managedToolPreferenceInput } = require('../services/backend/managed-sidecar-chat-helpers');
const { attachmentHistoryNote } = require('../services/backend/chat-attachment-history-note');
const { createViewPictureTool } = require('../services/tools/builtin/view-picture-tool');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=', 'base64');
const picture = (id, name) => ({ id, kind: 'image', displayName: name, mimeType: 'image/png', assetPath: `managed/${id}.png` });
const OLD = picture('image_old', 'old.png');
const NEW = picture('image_new', 'new.png');
const HISTORY = [
  { role: 'user', content: 'a', attachments: [OLD] }, { role: 'assistant', content: 'b' },
  { role: 'user', content: 'c', attachments: [NEW, { id: 't1', kind: 'text', displayName: 'notes.txt' }] },
];

function setup(t, { messages = HISTORY, flags = {}, bytes = PNG, engine = 'ollama' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'view-picture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const entry of [OLD, NEW]) fs.writeFileSync(path.join(dir, `${entry.id}.png`), bytes);
  const read = [];
  const native = { isEmpty: () => false, toPNG: () => PNG };
  const tool = createViewPictureTool({ readImage: (file) => { read.push(path.basename(file)); return native; } });
  const captured = { project_id: 'p', root_path: null, root_id: null, root_revision: 0, device_id: null, inode: null };
  const executionAuthority = new SessionExecutionAuthority({
    projectAuthority: { captureSession: () => captured, requireCurrent: (c) => c,
      _sessionStore: { getSessionSummary: () => ({ id: 'chat', run_mode: 'ask', plan_mode: false }) } },
    permissionStore: { getSnapshot: () => ({ version: 1, legacy_policies: {}, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
  }).captureSession('chat', { requestId: 'stream', mode: 'assist', approvalMode: 'auto' });
  const service = {
    currentEngineType: engine, featureFlags: flags,
    sessionStore: { getActiveTurn: () => ({ stream_id: 'stream', turn_id: 'turn', session_incarnation: 'inc' }), peekSessionMessages: () => messages },
    attachmentAssetStore: { resolveManagedAssetRealPath: (asset) => path.join(dir, path.basename(asset)) },
  };
  const context = { sessionId: 'chat', streamId: 'stream', logicalTurnId: 'turn', sessionIncarnation: 'inc', callId: 'call-1',
    backendService: service, executionAuthority, abortSignal: new AbortController().signal };
  return { tool, context, service, read };
}

test('the newest picture by default, any earlier one by the id its note gives', async (t) => {
  const { tool, context, read } = setup(t);
  assert.match(attachmentHistoryNote([OLD]), /old\.png \(image, id image_old\)/, 'the note names the id the tool takes');
  const newest = await tool.execute({}, context);
  assert.equal(newest.isError, false);
  assert.match(newest.content, /"new\.png" \(id image_new\)/);
  assert.equal(newest.previewImage.mime_type, 'image/png');
  assert.equal((await tool.execute({ picture_id: 'image_old' }, context)).isError, false);
  assert.deepEqual(read, ['image_new.png', 'image_old.png']);
});

test('an unknown id, a bad input, a stale turn or an unreadable file gives a reason and reads nothing', async (t) => {
  const { tool, context, read } = setup(t);
  for (const [input, over, status] of [
    [{ picture_id: 'image_elsewhere' }, {}, 'not_found'], [{ picture_id: 't1' }, {}, 'not_found'], [{ picture_id: 4 }, {}, 'invalid_input'],
    [{ path: 'C:/x.png' }, {}, 'invalid_input'], [{}, { streamId: 'other' }, 'unavailable'],
  ]) {
    const result = await tool.execute(input, { ...context, ...over });
    assert.deepEqual([result.isError, result.metadata.status, result.previewImage], [true, status, undefined], JSON.stringify(input));
  }
  assert.deepEqual(read, []);
  const broken = setup(t, { bytes: Buffer.from('not a picture') });
  assert.equal((await broken.tool.execute({}, broken.context)).metadata.status, 'unreadable');
  assert.deepEqual(broken.read, [], 'a file whose size cannot be read is never decoded');
});

test('a model that is not on this computer never gets an earlier picture: no offer, and a refusal at the call', async (t) => {
  const cloud = setup(t, { engine: 'openai' });
  assert.deepEqual(withPictureEngineGate(cloud.service, {}).disabled_tools, ['view_picture']);
  const fixed = { enabled_tools: ['read_file'] };
  assert.equal(withPictureEngineGate(cloud.service, fixed), fixed);
  const prefs = {};
  assert.equal(withPictureEngineGate(setup(t).service, prefs), prefs, 'a local model keeps the offer');
  const refused = await cloud.tool.execute({}, cloud.context);
  assert.deepEqual([refused.metadata.status, refused.previewImage, cloud.read], ['unavailable', undefined, []]);
});

test('row 212: at the call, the turn\'s own model decides, not the one loaded beside it', async (t) => {
  const beside = (loaded, own) => {
    const chat = setup(t, { engine: loaded });
    chat.service.activeStreams = new Map([['stream', own ? { stackSlot: 'second', turnView: { ...chat.service, currentEngineType: own } } : {}]]);
    return chat;
  };
  const cloud = beside('ollama', 'chatgpt');
  const refused = await cloud.tool.execute({}, cloud.context);
  assert.deepEqual([refused.metadata.status, refused.previewImage, cloud.read], ['unavailable', undefined, []]);
  const local = beside('ollama', '');
  assert.equal((await local.tool.execute({}, local.context)).isError, false);
});

test('a format Electron cannot open is not offered: its chat asks for the picture again', async (t) => {
  const webp = { ...picture('image_webp', 'shot.webp'), mimeType: 'image/webp' };
  const only = setup(t, { messages: [{ role: 'user', content: 'a', attachments: [webp] }] });
  assert.deepEqual(chatPictures(only.service, 'chat'), []);
  assert.deepEqual(withPictureToolGate(only.service, { sessionId: 'chat' }, {}).disabled_tools, ['view_picture']);
});

test('only a chat that holds a picture is offered the tool, and the flag hides it', (t) => {
  const target = { sessionId: 'chat', session: { id: 'chat' } };
  const { service } = setup(t);
  assert.deepEqual(chatPictures(service, 'chat').map((entry) => entry.id), ['image_new', 'image_old']);
  const prefs = { disabled_tools: ['write_file'] };
  assert.equal(withPictureToolGate(service, target, prefs), prefs);
  const none = setup(t, { messages: [{ role: 'user', content: 'hi' }] }).service;
  assert.deepEqual(withPictureToolGate(none, target, prefs).disabled_tools, ['view_picture', 'write_file']);
  assert.deepEqual(withPictureToolGate(setup(t, { flags: { tools_view_picture: false } }).service, target, {}).disabled_tools, ['view_picture']);
  assert.deepEqual(withPictureToolGate({}, target, null).disabled_tools, ['view_picture'], 'unreadable: hidden');
  assert.ok(managedToolPreferenceInput({}, { service: none, sessionId: 'chat', session: { id: 'chat' } }).disabled_tools.includes('view_picture'));
});
