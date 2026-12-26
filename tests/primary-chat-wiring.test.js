'use strict';

/* The primary-chat composition (row 76): attachPrimaryChat wires the controls service and
 * the activity log over a backend-shaped object with a real ElectronSessionStore, so the
 * ports the other slices rely on (the wake gate's isPaused, the IPC's getState / list /
 * permissions, the bridge invalidation) answer against real records, not stubs. */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { attachPrimaryChat } = require('../services/main/primary-chat-wiring');
const { normalizePrimaryChat } = require('../services/shell-config-primary-chat');
const { GENERAL_PROJECT_ID } = require('../services/projects/project-schema');
const { freshStore, seedConversation } = require('./helpers/session-truncate-fixtures');

function fakeConfigService() {
  let block = normalizePrimaryChat({});
  return {
    getState: () => ({ primaryChat: block }),
    updatePrimaryChat(patch) { block = normalizePrimaryChat({ ...block, ...patch }); return block; },
  };
}

function setup(t) {
  const { store } = freshStore();
  t.after(() => store.dispose());
  const primary = store.createSession({ title: 'Jenny', projectId: GENERAL_PROJECT_ID, sessionRole: 'primary' });
  const other = store.createSession({ title: 'Other chat', projectId: GENERAL_PROJECT_ID });
  seedConversation(store, primary.id);
  const events = [];
  const logs = [];
  const config = fakeConfigService();
  const backendService = {
    sessionStore: store,
    featureFlags: {},
    projectService: { get: (id) => (id === GENERAL_PROJECT_ID ? { id, name: 'General' } : null) },
    chatMessages: { resumeWake: (id) => ({ outcome: 'none', session_id: id }) },
  };
  attachPrimaryChat(backendService, {
    configService: () => config,
    emit: (event) => events.push(event),
    log: (level, event, details) => logs.push({ level, event, details }),
  });
  return { store, backendService, primary, other, events, logs };
}

test('attaches both services and the controls find the primary through the real store', (t) => {
  const { backendService, primary, other } = setup(t);
  assert.equal(typeof backendService.primaryChatControls.isPaused, 'function');
  assert.equal(typeof backendService.primaryActivityLog.list, 'function');
  assert.equal(backendService.primaryChatControls.primarySessionId(), primary.id);
  assert.equal(backendService.primaryChatControls.isPaused(primary.id), false);
  assert.equal(backendService.primaryChatControls.isPaused(other.id), false);
});

test('pause writes the config block, emits the invalidation, and the activity log reads it back', async (t) => {
  const { backendService, primary, events } = setup(t);
  const paused = backendService.primaryChatControls.pause();
  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.equal(backendService.primaryChatControls.isPaused(primary.id), true);
  assert.equal(events.at(-1).paused, true);
  assert.equal(events.at(-1).session_id, primary.id);

  const activity = backendService.primaryActivityLog.list({ limit: 10 });
  assert.equal(activity.ok, true, JSON.stringify(activity));
  assert.equal(activity.session_id, primary.id);
  assert.deepEqual(activity.entries.map((entry) => entry.kind), ['paused']);

  const resumed = await backendService.primaryChatControls.resume();
  assert.equal(resumed.ok, true);
  assert.deepEqual(resumed.woke, { outcome: 'none', session_id: primary.id });
  assert.equal(backendService.primaryChatControls.isPaused(primary.id), false);
});

test('permissions read the real containers: no grants, no permissions, ok envelope', (t) => {
  const { backendService } = setup(t);
  const permissions = backendService.primaryActivityLog.permissions();
  assert.equal(permissions.ok, true, JSON.stringify(permissions));
  assert.deepEqual(permissions.launch, []);
  assert.deepEqual(permissions.message_grants, []);
  assert.deepEqual(permissions.turn_grants, []);
});

test('the kill switch turns both services off without throwing', (t) => {
  const { backendService, primary } = setup(t);
  backendService.featureFlags = { primary_chat: false };
  assert.equal(backendService.primaryChatControls.isPaused(primary.id), false);
  assert.deepEqual(backendService.primaryChatControls.pause(), { ok: false, reason: 'disabled' });
  assert.deepEqual(backendService.primaryActivityLog.list(), { ok: false, reason: 'disabled' });
});

test('row 87: the rules wake check counts wake turns, mail-admitted turns and a missing turn id as wakes', (t) => {
  const { backendService } = setup(t);
  const mailTurns = new Set(['turn-mail']);
  backendService.chatMessages.wakeDepth = (turnId) => (turnId === 'turn-wake' ? 1 : 0);
  backendService.chatMessages.mailTurn = (turnId) => mailTurns.has(turnId);
  const controls = backendService.primaryChatControls; // per-test instance, so the overrides below need no restore
  const listed = [{ rule_id: `ar_${'a'.repeat(32)}`, action: 'message', target: { kind: 'any' }, effect: 'allow', run_modes: null, created_at: '2026-11-02T00:00:00.000Z', revoked_at: null }];
  Object.assign(controls, { actionRulesEnabled: () => true, isPrimary: () => true, listActionRules: () => listed });
  const match = (turnId) => backendService.primaryActionRules.match({ action: 'message', sessionId: 'p', turnId, target: { session_id: 'x' }, runMode: 'ask' });
  assert.equal(match('turn-user')?.effect, 'allow');
  assert.equal(match('turn-wake'), null);
  assert.equal(match('turn-mail'), null);
  assert.equal(match(null), null);
});

test('row 144: a model pin write retries held checks, and held notices go to the bridge', async (t) => {
  const { backendService } = setup(t);
  let retried = 0;
  const realOps = backendService.primaryScheduledChecks;
  assert.equal(typeof realOps.onModelsChanged, 'function');
  backendService.primaryScheduledChecks = { onModelsChanged: async () => { retried += 1; return { outcome: 'retried' }; } };
  const answer = await backendService.primaryChatControls.setModels({ check_model: 'qwen3.8:27b' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.check_model, 'qwen3.8:27b');
  assert.equal(retried, 1);

  const bridged = [];
  const second = { sessionStore: backendService.sessionStore, featureFlags: {}, projectService: backendService.projectService, chatMessages: backendService.chatMessages };
  attachPrimaryChat(second, { configService: () => fakeConfigService(), sendBridgeEvent: (path, payload) => bridged.push([path, payload]) });
  assert.equal(typeof second.primaryScheduledChecks.listHeld, 'function');
  assert.deepEqual(second.primaryScheduledChecks.listHeld(), []);
  assert.deepEqual(bridged, []);
});

test('the manage port sees the real store: an ordinary chat changes, a locked one reads as unknown (JB-445)', async (t) => {
  const { backendService, store, primary, other } = setup(t);
  backendService.setSessionMeta = async (id, meta) => store.setSessionMeta(id, meta);
  const pin = () => backendService.primaryChatManage.organize({ target_session_id: other.id, caller_session_id: primary.id, action: 'pin' });
  assert.equal((await pin()).ok, true);
  store.setSessionPreferences(other.id, { lockdown: true });
  assert.deepEqual(await pin(), { ok: false, reason: 'not_found' });
});
