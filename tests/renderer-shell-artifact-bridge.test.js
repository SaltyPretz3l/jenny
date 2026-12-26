'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createShellArtifactBridge } = require('../renderer/shell/renderer-shell-artifact-bridge');

const STORAGE_KEY = 'jenny.artifactReview.test';

function makeBridge(store) {
  const state = { ui: {}, artifacts: {} };
  const bridge = createShellArtifactBridge({
    state,
    windowRef: { localStorage: { getItem: (key) => (key in store ? store[key] : null) } },
    constants: { ARTIFACT_REVIEW_STORAGE_KEY: STORAGE_KEY },
  });
  return { state, bridge };
}

describe('renderer-shell-artifact-bridge review-preference cache', () => {
  test('parses the stored blob once across repeated reads, re-parses when it changes', () => {
    const store = { [STORAGE_KEY]: JSON.stringify({ enabled: true, width: 480 }) };
    const { bridge } = makeBridge(store);
    const originalParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = (...args) => { parseCount += 1; return originalParse(...args); };
    try {
      bridge.getArtifactReviewPreferenceState();
      bridge.getArtifactReviewPreferenceState();
      bridge.getArtifactReviewPreferenceState();
      assert.equal(parseCount, 1);
      store[STORAGE_KEY] = JSON.stringify({ enabled: false, width: 480 });
      bridge.getArtifactReviewPreferenceState();
      assert.equal(parseCount, 2);
    } finally {
      JSON.parse = originalParse;
    }
  });

  test('reflects the latest stored value', () => {
    const store = { [STORAGE_KEY]: JSON.stringify({ enabled: true }) };
    const { bridge } = makeBridge(store);
    assert.equal(bridge.getArtifactReviewPreferenceState().enabled, true);
    store[STORAGE_KEY] = JSON.stringify({ enabled: false });
    assert.equal(bridge.getArtifactReviewPreferenceState().enabled, false);
    delete store[STORAGE_KEY];
    assert.equal(bridge.getArtifactReviewPreferenceState().enabled, false);
  });

  test('falls back to defaults on malformed state', () => {
    const { bridge } = makeBridge({ [STORAGE_KEY]: '{not valid json' });
    assert.doesNotThrow(() => bridge.getArtifactReviewPreferenceState());
    assert.equal(bridge.getArtifactReviewPreferenceState().enabled, false);
  });
});

describe('renderer-shell-artifact-bridge subagent rail hook', () => {
  test('publishes a lazy rail builder for the pane monitors and removes it on cleanup', () => {
    const cleanups = [];
    const windowRef = { localStorage: { getItem: () => null } };
    createShellArtifactBridge({
      state: { ui: {}, artifacts: {} },
      windowRef,
      constants: { ARTIFACT_REVIEW_STORAGE_KEY: STORAGE_KEY },
      registerCleanup: (fn) => cleanups.push(fn),
    });
    assert.equal(typeof windowRef.rendererEnsureSubagentRail, 'function');
    const rail = windowRef.rendererEnsureSubagentRail();
    assert.equal(typeof rail?.open, 'function', 'the hook builds the rail');
    assert.equal(windowRef.rendererEnsureSubagentRail(), rail, 'a second call reuses it');
    for (const fn of cleanups) fn();
    assert.equal(Object.hasOwn(windowRef, 'rendererEnsureSubagentRail'), false);
  });
});

describe('renderer-shell-artifact-bridge preference normalization', () => {
  test('the retired global userDismissed is ignored; per-chat dismissal and per-kind wrap ride the lockstep', () => {
    const legacy = makeBridge({ [STORAGE_KEY]: JSON.stringify({ enabled: true, collapsed: true, userDismissed: true }) }).bridge.getArtifactReviewPreferenceState();
    assert.equal('userDismissed' in legacy, false);
    assert.equal(legacy.enabled, false, 'a retired collapsed:true reads as the one closed state');
    assert.deepEqual(legacy.textWrap, { output: true, code: true });
    const current = makeBridge({ [STORAGE_KEY]: JSON.stringify({ enabled: true, dismissedForSession: { 's1': true }, textWrap: { output: false } }) }).bridge.getArtifactReviewPreferenceState();
    assert.deepEqual(current.dismissedForSession, { s1: true });
    assert.deepEqual(current.textWrap, { output: false, code: true });
  });

  test('resetArtifactsState clears auto-open session state', () => {
    const { state, bridge } = makeBridge({});
    state.artifacts.autoOpenedSessionIds = ['s1', 's2'];
    bridge.resetArtifactsState();
    assert.deepEqual(state.artifacts.autoOpenedSessionIds, []);
  });
});

test('the dormant artifact auto-open pre-check stops before projection when the preference is off', () => {
  let projections = 0;
  let builds = 0;
  let renders = 0;
  const state = {
    currentSessionId: 's1', sessions: [{ id: 's1' }],
    messagesBySession: new Map([['s1', [{ role: 'tool' }]]]),
    ui: { activeView: 'chat', appearance: {} }, artifacts: {},
  };
  const bridge = createShellArtifactBridge({
    state, constants: { ARTIFACT_REVIEW_STORAGE_KEY: STORAGE_KEY },
    callbacks: { getActiveSession: () => state.sessions[0] },
    windowRef: { localStorage: { getItem: () => null } },
    buildArtifactsFromMessages: () => { projections += 1; return [{ id: 'a1' }]; },
    artifactsUtils: { createArtifactManager: () => {
      builds += 1;
      return { renderArtifactReviewPanel: () => { renders += 1; return 'rendered'; } };
    } },
  });
  for (const value of [undefined, false, 'true', 1]) {
    state.ui.appearance.artifactAutoOpen = value;
    assert.equal(bridge.renderArtifactReviewPanelSafe(), null);
  }
  assert.equal(projections, 0);
  assert.equal(builds, 0);
  assert.equal(renders, 0);
  state.ui.appearance.artifactAutoOpen = true;
  assert.equal(bridge.renderArtifactReviewPanelSafe(), 'rendered');
  assert.equal(projections, 1);
  assert.equal(builds, 1);
  assert.equal(renders, 1);
});

describe('renderer-shell-artifact-bridge owner line (row 59 checkpoint 2)', () => {
  const { JSDOM } = require('jsdom');
  const sidePanelOwner = require('../renderer/chat/renderer-side-panel-owner');

  function ownerBridge(panes) {
    const state = {
      currentSessionId: 'sess_a',
      sessions: [{ id: 'sess_a', title: 'Alpha chat' }, { id: 'sess_b', title: 'Beta chat' }],
      panes: { panes: panes.map((sessionId, index) => ({ paneId: String(index), sessionId })) },
      ui: { activeView: 'chat' }, artifacts: {},
    };
    const bridge = createShellArtifactBridge({
      state,
      sidePanelOwner,
      callbacks: { getActiveSession: () => state.sessions[0] },
      windowRef: { localStorage: { getItem: () => null } },
      constants: { ARTIFACT_REVIEW_STORAGE_KEY: STORAGE_KEY },
    });
    const panel = new JSDOM('<aside id="panel"></aside>').window.document.getElementById('panel');
    return { state, bridge, panel };
  }
  const line = (panel) => panel.querySelector(':scope > .side-panel-owner-line');

  test('row 195: with one pane no tab names its chat; with two every chat tab does and Project never does', () => {
    const one = ownerBridge(['sess_a']);
    for (const mode of ['artifact', 'context', 'code_review', 'activity', 'background_tasks', 'subagents', 'terminal', 'file_preview', 'browser', 'tasks', 'notes']) {
      one.bridge.sidePanel.syncOwnerLine(one.panel, mode);
      assert.equal(line(one.panel), null, `${mode}: no line with one pane`);
    }
    const two = ownerBridge(['sess_a', 'sess_b']);
    for (const mode of ['background_tasks', 'subagents', 'terminal', 'file_preview', 'browser', 'code_review']) {
      two.bridge.sidePanel.syncOwnerLine(two.panel, mode);
      assert.equal(line(two.panel).querySelector('.side-panel-owner-title').textContent, 'Alpha chat', mode);
    }
    for (const mode of ['tasks', 'notes']) {
      two.bridge.sidePanel.syncOwnerLine(two.panel, mode);
      assert.equal(line(two.panel), null, `${mode}: Project belongs to the project`);
    }
  });

  test('with two panes every panel names the explicit owner, not the focused chat', () => {
    const { state, bridge, panel } = ownerBridge(['sess_a', 'sess_b']);
    state.ui.sidePanelOwnerSessionId = 'sess_b';
    for (const mode of ['artifact', 'context', 'code_review', 'activity']) {
      bridge.sidePanel.syncOwnerLine(panel, mode);
      assert.equal(line(panel).querySelector('.side-panel-owner-title').textContent, 'Beta chat', mode);
    }
    assert.equal(state.currentSessionId, 'sess_a', 'focus is on the other pane');
  });

  test('the session rail detail entry points are wired at construction, before any panel is built', (t) => {
    const original = globalThis.rendererChatWorkspaceDetail;
    let deps = null;
    globalThis.rendererChatWorkspaceDetail = { configure: (next) => { deps = { ...(deps || {}), ...next }; } };
    t.after(() => { globalThis.rendererChatWorkspaceDetail = original; });
    let builds = 0;
    const state = { currentSessionId: 's1', sessions: [{ id: 's1' }], ui: { activeView: 'chat' }, artifacts: {} };
    createShellArtifactBridge({
      state, constants: { ARTIFACT_REVIEW_STORAGE_KEY: STORAGE_KEY },
      callbacks: { getActiveSession: () => state.sessions[0] },
      windowRef: { localStorage: { getItem: () => null } },
      artifactsUtils: { createArtifactManager: () => { builds += 1; return { openArtifactTarget: (ref, options) => `opened ${ref} from ${options.source}` }; } },
    });
    assert.equal(builds, 0, 'the artifact surface is still dormant');
    for (const name of ['claimOwner', 'openArtifact', 'openChanges', 'closePanel']) assert.equal(typeof deps?.[name], 'function', name);
    assert.equal(deps.openArtifact('art_1'), 'opened art_1 from session-rail', 'a rail row builds the surface on first use');
    assert.equal(builds, 1);
  });

  test('explicit claims move the owner with two panes and are a no-op with one', () => {
    const split = ownerBridge(['sess_a', 'sess_b']);
    assert.equal(split.bridge.sidePanel.claim('sess_b'), true);
    assert.equal(split.state.ui.sidePanelOwnerSessionId, 'sess_b');
    assert.equal(ownerBridge(['sess_a']).bridge.sidePanel.claim('sess_a'), false);
  });
});

// External review of e52ad957c.
describe("renderer-shell-artifact-bridge: new artifacts for the Chat rail’s Artifacts dot", () => {
  function countingBridge() {
    const events = [];
    class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail; } }
    const windowRef = { localStorage: { getItem: () => null }, CustomEvent, dispatchEvent: (event) => { if (event.type === 'jenny:artifacts-arrived') events.push([event.type, event.detail.sessionId]); } };
    const bridge = createShellArtifactBridge({
      state: { ui: {}, artifacts: {}, messagesBySession: new Map() }, windowRef, constants: { ARTIFACT_REVIEW_STORAGE_KEY: STORAGE_KEY },
      buildArtifactsFromMessages: (messages) => messages.filter((message) => message.artifact).map((message) => ({ id: message.artifact })),
    });
    return { bridge, events };
  }

  test("a draft chat’s count moves with it when it is promoted, so its first artifact is news", () => {
    const { bridge, events } = countingBridge();
    bridge.invalidateSessionArtifacts('draft-1', [{ role: 'user' }]);
    bridge.rekeySessionArtifacts('draft-1', 'real-1');
    bridge.invalidateSessionArtifacts('real-1', [{ role: 'user' }, { role: 'assistant', artifact: 'a1' }]);
    assert.deepEqual(events, [['jenny:artifacts-arrived', 'real-1']]);
  });

  test("an invalidation without messages keeps the count; a chat’s first list and a reset are not news", () => {
    const { bridge, events } = countingBridge();
    bridge.invalidateSessionArtifacts('s1', [{ artifact: 'a1' }]);
    assert.deepEqual(events, [], 'the first list of a chat is not news');
    bridge.invalidateSessionArtifacts('s1', { preserveLoaded: true });
    bridge.invalidateSessionArtifacts('s1', [{ artifact: 'a1' }, { artifact: 'a2' }]);
    assert.deepEqual(events, [['jenny:artifacts-arrived', 's1']]);
    bridge.resetArtifactsState();
    bridge.invalidateSessionArtifacts('s1', [{ artifact: 'a1' }, { artifact: 'a2' }, { artifact: 'a3' }]);
    assert.equal(events.length, 1, 'after a reset the next list is a first list again');
  });
});

describe('renderer-shell-artifact-bridge: the Session tab reads Jenny’s checklist from the chat’s todo_write results', () => {
  const todoWrite = (todos) => ({
    kind: 'tool_result',
    timestamp: '2026-12-11T09:00:00.000Z',
    tool_result: { tool_name: 'todo_write', output_text: JSON.stringify({ count: todos.length, todos }), is_error: false, error_code: '' },
  });

  test('checklist() maps the latest todo_write list to done / now / todo rows, and is empty without one', () => {
    const windowRef = { localStorage: { getItem: () => null } };
    const state = { currentSessionId: 's1', ui: {}, artifacts: {}, messagesBySession: new Map([['s1', []]]) };
    createShellArtifactBridge({ state, windowRef, constants: { ARTIFACT_REVIEW_STORAGE_KEY: STORAGE_KEY } });
    assert.deepEqual(windowRef.rendererProjectTabSignals.checklist(), []);
    state.messagesBySession.set('s1', [
      todoWrite([{ content: 'Old list', status: 'pending' }]),
      todoWrite([
        { content: 'Load the ledger', status: 'completed' },
        { content: 'Compare to plan', status: 'in_progress' },
        { content: 'Chart FX', status: 'pending' },
      ]),
    ]);
    assert.deepEqual(windowRef.rendererProjectTabSignals.checklist(), [
      { text: 'Load the ledger', state: 'done' },
      { text: 'Compare to plan', state: 'now' },
      { text: 'Chart FX', state: 'todo' },
    ]);
    state.currentSessionId = 's2';
    assert.deepEqual(windowRef.rendererProjectTabSignals.checklist(), [], 'another chat reads its own messages');
  });
});
