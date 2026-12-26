'use strict';

// Rows 223 and 145, Phase 0: the contract module (server/team/collab-contract.js) agrees with the live registry, the
// operation vocabulary and the chat schema it is built beside. The validators have their own tests
// (team-collab-schemas.test.js, team-collab-schemas-work.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');

const { PARAM_SCHEMAS } = require('../../server/api-contract');
const registry = require('../../server/team/operation-registry');
const contract = require('../../server/team/collab-contract');
const chat = require('../../services/host/team-chat-schema');
const { PULSE_KINDS } = require('../../services/host/team-chat-extras');

const { ACTIONS, OPERATION_ACTIONS, ROUTE_ACTIONS, RESERVED_ACTIONS, actionForOperation, actionForRoute } = registry;
const { COLLAB_ACTIONS, EVENTS, LIMITS, PLANNED_OPERATIONS, PLANNED_ROUTES, REASONS, SCHEMA_VERSIONS } = contract;
const PHASES = ['1', '2', '3', '4', '5', '6', '7', 'E1', 'E2', 'E3', 'E4', 'T']; // T: row 272, project tickets

const usedActions = () => new Set([
  ...Object.keys(OPERATION_ACTIONS).map((operation) => actionForOperation(operation, {})),
  ...Object.values(ROUTE_ACTIONS),
]);

test('every planned operation maps to a registry action and a known phase', () => {
  const operations = Object.entries(PLANNED_OPERATIONS);
  assert.ok(operations.length > 0);
  for (const [operation, { action, phase }] of operations) {
    assert.ok(Object.hasOwn(ACTIONS, action), `${operation} -> ${action} is not a registry action`);
    assert.ok(PHASES.includes(phase), `${operation} has phase ${phase}`);
    assert.ok(/^team\.[a-z_.]+$/u.test(operation), operation);
  }
  for (const [route, { action, phase }] of Object.entries(PLANNED_ROUTES)) {
    assert.ok(Object.hasOwn(ACTIONS, action), `${route} -> ${action}`);
    assert.ok(PHASES.includes(phase), route);
  }
});

test('every reserved collab action exists and is either reserved or used by a live operation or route', () => {
  assert.equal(new Set(COLLAB_ACTIONS).size, COLLAB_ACTIONS.length);
  const used = usedActions();
  for (const action of COLLAB_ACTIONS) {
    assert.ok(Object.hasOwn(ACTIONS, action), `${action} is not a registry action`);
    assert.ok(RESERVED_ACTIONS.includes(action) || used.has(action), `${action} is neither reserved nor used`);
  }
});

test('a planned operation is live exactly when it has a PARAM_SCHEMAS entry, and then maps to the planned action', () => {
  for (const [operation, { action }] of Object.entries(PLANNED_OPERATIONS)) {
    if (Object.hasOwn(PARAM_SCHEMAS, operation)) {
      assert.equal(actionForOperation(operation, {}), action, `${operation} is live under another action`);
    } else {
      assert.equal(Object.hasOwn(OPERATION_ACTIONS, operation), false, `${operation} is registered but not live`);
    }
  }
});

test('a planned route is either absent from the registry or mapped to the planned action', () => {
  for (const [route, { action }] of Object.entries(PLANNED_ROUTES)) {
    if (Object.hasOwn(ROUTE_ACTIONS, route)) assert.equal(actionForRoute(route), action, route);
    else assert.equal(actionForRoute(route), null, route);
  }
});

test('limits are positive safe integers and the approval wait bounds are ordered', () => {
  for (const [name, value] of Object.entries(LIMITS)) {
    assert.ok(Number.isSafeInteger(value) && value > 0, name);
  }
  assert.ok(LIMITS.APPROVAL_TTL_MIN_MS <= LIMITS.APPROVAL_TTL_DEFAULT_MS);
  assert.ok(LIMITS.APPROVAL_TTL_DEFAULT_MS <= LIMITS.APPROVAL_TTL_MAX_MS);
  assert.ok(Object.isFrozen(LIMITS));
});

test('store versions are positive integers and the channel version is not behind the chat schema', () => {
  for (const [name, version] of Object.entries(SCHEMA_VERSIONS)) {
    assert.ok(Number.isSafeInteger(version) && version >= 1, name);
  }
  assert.ok(chat.CHANNEL_SCHEMA_VERSION >= 3);
  assert.ok(chat.CHANNEL_SCHEMA_VERSION <= SCHEMA_VERSIONS.channel);
  assert.equal(new Set(Object.values(contract.STORE_DIRS)).size, Object.keys(contract.STORE_DIRS).length);
});

test('reason words and event types are well formed and unique', () => {
  assert.equal(new Set(REASONS).size, REASONS.length);
  for (const reason of REASONS) assert.match(reason, /^team_[a-z_]{1,60}$/u);
  const all = [];
  for (const [scope, list] of Object.entries(EVENTS)) {
    assert.equal(new Set(list).size, list.length, scope);
    for (const type of list) assert.match(type, /^team_[a-z_]+$/u);
    all.push(...list);
  }
  assert.equal(new Set(all).size, all.length, 'an event type is listed under two scopes');
});

test('the enums are frozen and carry no duplicates', () => {
  for (const list of [contract.REVIEW_MODES, contract.EXECUTION_MODES, contract.PULSE_EVENTS,
    contract.PARKED_APPROVAL_STATES, contract.TEAM_STATUSES]) {
    assert.ok(Object.isFrozen(list));
    assert.equal(new Set(list).size, list.length);
  }
});

test("the pulse events are the chat record's own pulse kinds, one list; a recap is cancelled on the recap's own row", () => {
  assert.deepEqual([...contract.PULSE_EVENTS], [...PULSE_KINDS]);
  assert.deepEqual(PLANNED_OPERATIONS['team.chat.catch_up_cancel'], { action: PLANNED_OPERATIONS['team.chat.catch_up'].action, phase: '7' });
  assert.ok(REASONS.includes('team_catch_up_cancelled'));
  assert.equal(actionForOperation('team.chat.catch_up_cancel', {}), 'chat.jenny');
  assert.deepEqual(Object.keys(PARAM_SCHEMAS['team.chat.catch_up_cancel'].properties).sort(), ['catch_up_id', 'channel_id']);
});
