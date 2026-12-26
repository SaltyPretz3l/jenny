// new-test-file: the chat timeline event matrix is a new surface (tests/fixtures/timeline-reference/events.json).
// Keeps the matrix level with what main emits and what the JS and Python sides persist.
'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { scanChatStreamTypes } = require('./helpers/chat-stream-type-scan');
const { makeTempDir } = require('./helpers/temp-dir');
const { observedStreamTypes } = require('./helpers/timeline-reference-files');
const {
  LIVE_CAPTURED_KINDS,
} = require('../services/backend/canonical-turn-event-collector-normalize');
const { buildTurnEventFromStreamPayload } = require('../renderer/chat/renderer-turn-reducer');
const { projectTurn, projectTurnRows } = require('../renderer/chat/renderer-stream-rehydrate');
const {
  projectTurnTree,
  EVENT_KIND_PRIORITY,
  SUPPORTED_TURN_EVENT_LOG_VERSION,
} = require('../shared/renderer-turn-tree-projector');

const ROOT = path.resolve(__dirname, '..');
const matrix = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/timeline-reference/events.json'), 'utf8'));

// Reviewed emit sites whose `type` the scan cannot read. `sites` is the count in
// the file, so a new dynamic site fails even in a listed file.
const DYNAMIC_SITES = {
  // Forwards the terminal coordinator's rendererPayload.
  'services/backend/backend-conversation-storage.js': { sites: 1, types: ['complete', 'error', 'question_batch'] },
  // rendererPayload plus the durability port, whose literal type is at the port.
  'services/backend/chat-stream-terminal-coordinator.js': {
    sites: 2, types: ['complete', 'error', 'question_batch', 'message_updated'],
  },
  // agent.progress status and buildContextUsageStreamEvent.
  'services/backend/chat-stream-managed-runtime-notifications.js': {
    sites: 2, types: ['agent_status', 'context_usage'],
  },
  // emitChatStream itself: every caller is scanned.
  'services/backend/chat-stream-managed-runtime.js': { sites: 1, types: [] },
  // emitSteerEvent's two branches: its callers are scanned.
  'services/backend/user-steer-mid-turn.js': { sites: 2, types: ['user_steer', 'user_steer_released'] },
  // The wait-notice port: its caller is scanned.
  'services/session-runtime/composition.js': { sites: 1, types: ['runtime_waiting'] },
};

const ORDERS = ['sequence', 'event_seq', 'anchor', 'none'];
const TEXT_OPS = ['append', 'replace', 'reset', 'checkpoint', 'none'];
const LAYERS = ['row', 'entry', 'status', 'control', 'none'];
const UNKNOWN_CLASSES = ['known', 'ephemeral'];
const FIELDS = ['name', 'emitters', 'identity', 'order', 'persisted', 'coalesced', 'text_op', 'layer',
  'unknown_class', 'consumer'];

const scan = scanChatStreamTypes({ root: ROOT });

function unlistedTypes(types, entries) {
  const listed = new Set(entries.map((entry) => entry.name));
  return [...types.keys()].filter((type) => !listed.has(type)).sort();
}

function pythonPersistedKinds() {
  const script = [
    'import ast, json, sys',
    'tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())',
    'node = next(n for n in tree.body if isinstance(n, ast.AnnAssign) and n.target.id == "ALLOWED_TURN_EVENT_KINDS")',
    'print(json.dumps(sorted(ast.literal_eval(node.value.args[0]))))',
  ].join('\n');
  const file = path.join(ROOT, 'tests/sidecar/replay/fixture_format.py');
  return JSON.parse(execFileSync('python', ['-c', script, file], { encoding: 'utf8', timeout: 30000 }));
}

test('every scanned chat-stream type is in the matrix', () => {
  assert.deepEqual(unlistedTypes(scan.types, matrix.stream), [], 'types missing from events.json');
});

test('every type the recorded chats sent to the page is in the matrix', () => {
  assert.deepEqual(unlistedTypes(new Map([...observedStreamTypes].map((type) => [type, []])), matrix.stream), []);
});

test('dynamic emit sites are exactly the reviewed ones, and their types are listed', () => {
  const counts = {};
  for (const site of scan.dynamic) counts[site.file] = (counts[site.file] || 0) + 1;
  const reviewed = Object.fromEntries(Object.entries(DYNAMIC_SITES).map(([file, row]) => [file, row.sites]));
  assert.deepEqual(counts, reviewed, `dynamic sites: ${JSON.stringify(scan.dynamic)}`);
  const listed = new Set(matrix.stream.map((entry) => entry.name));
  const missing = Object.values(DYNAMIC_SITES).flatMap((row) => row.types).filter((type) => !listed.has(type));
  assert.deepEqual(missing, []);
});

test('each matrix stream emitter still emits its type, and no emitter is left out', () => {
  for (const entry of matrix.stream) {
    const scanned = scan.types.get(entry.name) || [];
    const reviewed = Object.keys(DYNAMIC_SITES).filter((file) => DYNAMIC_SITES[file].types.includes(entry.name));
    assert.ok(entry.emitters.length, `${entry.name} has no emitter`);
    assert.deepEqual(entry.emitters.filter((file) => !scanned.includes(file) && !reviewed.includes(file)), [],
      `${entry.name}: listed emitters that no longer emit it`);
    assert.deepEqual(scanned.filter((file) => !entry.emitters.includes(file)), [],
      `${entry.name}: emitters missing from events.json`);
  }
});

test('every persisted kind from the JS and Python lists and the projector is in the matrix', () => {
  const listed = new Set(matrix.persisted.map((entry) => entry.name));
  const kinds = new Set([...LIVE_CAPTURED_KINDS, ...pythonPersistedKinds(), ...Object.keys(EVENT_KIND_PRIORITY)]);
  assert.deepEqual([...kinds].filter((kind) => !listed.has(kind)).sort(), []);
});

test('entries carry every field with an allowed value', () => {
  assert.equal(matrix.version, 1);
  const persisted = new Set(matrix.persisted.map((entry) => entry.name));
  for (const entry of [...matrix.stream, ...matrix.persisted]) {
    for (const field of FIELDS) assert.ok(field in entry, `${entry.name} lacks ${field}`);
    assert.ok(ORDERS.includes(entry.order), `${entry.name} order`);
    for (const op of [entry.text_op].flat()) assert.ok(TEXT_OPS.includes(op), `${entry.name} text_op ${op}`);
    assert.ok(LAYERS.includes(entry.layer), `${entry.name} layer`);
    assert.ok(UNKNOWN_CLASSES.includes(entry.unknown_class), `${entry.name} unknown_class`);
    assert.equal(typeof entry.coalesced, 'boolean', `${entry.name} coalesced`);
    assert.deepEqual(entry.persisted.filter((kind) => !persisted.has(kind)), [], `${entry.name} persisted`);
    assert.ok(!JSON.stringify(entry).includes('UNVERIFIED'), `${entry.name} has an UNVERIFIED value`);
  }
  for (const list of [matrix.stream, matrix.persisted]) {
    assert.equal(new Set(list.map((entry) => entry.name)).size, list.length, 'duplicate entry name');
  }
});

test('the recorded handling of unknown events is what the page does today', () => {
  assert.equal(matrix.unknown.stream.behaviour, 'ignored');
  assert.equal(buildTurnEventFromStreamPayload({ type: 'not_a_type', streamId: 's' }, { turn_id: 't' }), null);

  assert.equal(matrix.unknown.persisted.behaviour, 'no_row');
  const events = [{
    event_id: 't:x', turn_id: 't', kind: 'not_a_kind', event_seq: 0, primary_message_id: 'a',
    source_message_ids: ['a'], payload: { content: 'x' },
  }];
  const tree = projectTurnTree({
    messages: [{ id: 'a', role: 'assistant', content: '' }],
    turn_events: events,
    turn_event_log_version: SUPPORTED_TURN_EVENT_LOG_VERSION,
  });
  assert.deepEqual(tree.turns[0].events.map((event) => event.kind), ['not_a_kind']);
  assert.deepEqual(projectTurn(tree.turns[0], { sessionId: 's' }).rows, []);
  assert.deepEqual(projectTurnRows(events, { sessionId: 's', turnId: 't' }), []);
});

test('negative control: an unlisted type in a scanned file is reported', (t) => {
  const root = makeTempDir(t, 'jenny-matrix-');
  fs.mkdirSync(path.join(root, 'services'));
  fs.writeFileSync(path.join(root, 'services', 'extra.js'), [
    "service.emit('chat-stream', { type: 'planted_type' });",
    "function send(payload) { ctx.emitChatStream(payload); }",
    "send({ type: flag ? 'planted_left' : 'planted_right' });",
    'function local() { const event = { type: \'planted_const\' }; service.emit(\'chat-stream\', event); }',
    "service.emit('chat-stream', unreadable);",
    "service['emit']('chat-stream', { type: 'planted_computed' });",
    "function late() { const event = { type: 'complete' }; event.type = flag; service.emit('chat-stream', event); }",
  ].join('\n'));
  const planted = scanChatStreamTypes({ root });
  assert.deepEqual(unlistedTypes(planted.types, matrix.stream),
    ['planted_computed', 'planted_const', 'planted_left', 'planted_right', 'planted_type']);
  assert.deepEqual(planted.dynamic.map((site) => site.line), [2, 5, 7]);
});
