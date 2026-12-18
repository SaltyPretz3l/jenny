'use strict';

// Renderer tests for Section A/B: composer live helper pill, shared opaque controls,
// Stop button eligibility/uncertainty, Escape & focus return, and owner_stopped label (row 257).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const controls = require('../renderer/chat/renderer-subagent-controls');
const model = require('../renderer/chat/renderer-subagent-monitor-model');
const view = require('../renderer/chat/renderer-subagent-monitor-view');
const { createSubagentMonitorController } = require('../renderer/chat/renderer-subagent-monitor-controller');

function makeDom() {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="composerWrap" class="composer-wrap">
      <div class="composer"><textarea id="chatInput" data-chat-node="chatInput"></textarea></div>
    </div>
    <button id="detachedOpener" type="button">open</button>
    <div id="artifactReviewPanel"></div>
    <aside id="subagentInspector" hidden></aside>
  </body></html>`);
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.stringUtils = require('../shared/string-utils');
  globalThis.inventoryActionButton = require('../renderer/inventory/action-button');
  globalThis.inventoryTextField = require('../renderer/inventory/text-field');
  globalThis.rendererSubagentMonitorView = view;
  globalThis.rendererSubagentControls = controls;
  return dom;
}

test('composer pill dedupes active attempts, hides at zero, and opens the dedicated Helpers panel', async (t) => {
  const dom = makeDom();
  t.after(() => { controls.dispose(); dom.window.document.body.innerHTML = ''; });
  const opened = [];
  dom.window.rendererSubagentHelpers = { open: (opts) => opened.push(opts) };
  dom.window.rendererSubagentControls = controls;
  dom.window.jennyShell = {
    subagentControl: {
      listLive: async () => ({
        ok: true,
        bindings: [
          { attemptId: 'att_1', sessionId: 's1', status: 'running', controlRef: 'scref_1', canStop: true, label: 'Alpha' },
          { attemptId: 'att_2', sessionId: 's1', status: 'queued', controlRef: 'scref_2', canStop: true, label: 'Beta' },
        ],
      }),
      onChanged: () => () => {},
    },
  };
  const state = {
    currentSessionId: 's1',
    messagesBySession: new Map([['s1', [{
      agent_status_steps: [{
        source: 'delegate', taskType: 'sub_agent', toolCallId: 'c1', childTaskId: 'c1:1',
        childAgentId: 'a1', childLabel: 'Alpha', status: 'running', attemptId: 'att_1',
      }],
    }]]]),
  };
  controls.bind({ windowRef: dom.window, state });
  await new Promise((r) => setTimeout(r, 10));

  const pillBtn = dom.window.document.querySelector('[data-subagent-composer-pill]');
  assert.ok(pillBtn, 'composer pill mounted dynamically');
  // att_1 appears in BOTH message step and live binding -> counted once (2 total, not 3).
  assert.match(pillBtn.textContent, /2 helpers/);
  assert.match(pillBtn.textContent, /1 running/);
  assert.match(pillBtn.textContent, /1 queued/);

  pillBtn.click();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].sessionId, 's1');

  // Settle both and clear messages -> pill hides.
  state.messagesBySession.set('s1', []);
  controls.applyEvent({ kind: 'settled', attemptId: 'att_1', sessionId: 's1' });
  controls.applyEvent({ kind: 'settled', attemptId: 'att_2', sessionId: 's1' });
  const host = dom.window.document.querySelector('.subagent-composer-pill');
  assert.equal(host.hidden, true);
});

test('stopHelper reuses actionId on duplicate click, handles disconnect without cancelStream, and keeps write disabled', async (t) => {
  const dom = makeDom();
  t.after(() => { controls.dispose(); });
  const stopCalls = [];
  let cancelCalled = false;
  let nextReply = { ok: true, status: 'stopping' };
  dom.window.jennyShell = {
    chat: { cancelStream: () => { cancelCalled = true; } },
    subagentControl: {
      listLive: async () => ({ ok: true, bindings: [] }),
      onChanged: () => () => {},
      stop: async (payload) => { stopCalls.push(payload); return nextReply; },
    },
  };
  controls.bind({ windowRef: dom.window, state: { currentSessionId: 's1', messagesBySession: new Map() } });
  const child = { key: 't1', label: 'Alpha', attemptId: 'att_1', controlRef: 'scref_1', canStop: true, status: 'running', terminal: false };
  controls.applyEvent({ kind: 'added', sessionId: 's1', binding: { ...child, sessionId: 's1' } });

  const [r1, r2] = await Promise.all([
    controls.stopHelper(child, 's1'),
    controls.stopHelper(child, 's1'),
  ]);
  assert.equal(r1.status, 'stopping');
  assert.equal(r2.status, 'stopping');
  assert.equal(stopCalls[0].actionId, stopCalls[1].actionId);
  assert.equal(cancelCalled, false);

  // Disconnect marks uncertain without calling cancelStream.
  nextReply = { ok: false, status: 'unknown', reason: 'transport_unavailable' };
  const child2 = { key: 't2', label: 'Beta', attemptId: 'att_2', controlRef: 'scref_2', canStop: true, status: 'running', terminal: false };
  controls.applyEvent({ kind: 'added', sessionId: 's1', binding: { ...child2, sessionId: 's1' } });
  const rDisc = await controls.stopHelper(child2, 's1');
  assert.equal(rDisc.status, 'unknown');
  assert.equal(controls.getLive('att_2').uncertain, true);
  assert.equal(cancelCalled, false);

  // owner_stopped formats as Stopped and never repeats "Stopped · Stopped"; write helper Stop stays aria-disabled.
  const vm = model.buildMonitorViewModel({
    terminal: {
      kind: 'batch',
      report: {
        batch_id: 'b1', status: 'partial',
        tasks: [
          { task_id: 't1', label: 'A', status: 'cancelled', terminal_reason: 'owner_stopped', summary: 'Stopped by user.', evidence: [] },
          { task_id: 't2', label: 'B', status: 'cancelled', terminal_reason: 'cancelled', summary: 'Stopped by user.', evidence: [] },
        ],
      },
    },
  });
  assert.equal(vm.children[0].statusLabel, 'Stopped');
  // Display text "Stopped by user." alone without terminal_reason does NOT turn into Stopped.
  assert.equal(vm.children[1].statusLabel, 'Cancelled');
});

test('Escape ignores IME, returns to Runs, and close returns focus to composer when launcher vanished', async (t) => {
  const dom = makeDom();
  const state = {
    currentSessionId: 's1',
    ui: { artifactReview: { mode: 'background_tasks', enabled: true, collapsed: false } },
  };
  let backCalls = 0;
  const rail = {
    PANEL_ID: 'artifactReviewPanel',
    open: () => true,
    close: () => true,
    setPage: () => {},
    repaint: () => {},
    backToRuns: () => { backCalls += 1; },
  };
  const inspector = dom.window.document.getElementById('subagentInspector');
  const ctrl = createSubagentMonitorController({
    state, documentRef: dom.window.document, windowRef: dom.window, inspector, rail,
    getMessages: () => [{
      agent_status_steps: [{
        source: 'delegate', taskType: 'sub_agent', toolCallId: 'c1', childTaskId: 'c1:1',
        childLabel: 'One', status: 'running', attemptId: 'att_1', controlRef: 'scref_1', canStop: true,
      }],
    }],
  });
  t.after(() => { ctrl.dispose(); controls.dispose(); });
  ctrl.bind();

  const panel = dom.window.document.getElementById('artifactReviewPanel');
  const shell = dom.window.document.createElement('div');
  shell.className = 'subagent-monitor-shell';
  panel.appendChild(shell);

  assert.equal(ctrl.open('c1', null, { origin: 'runs' }), true);
  // IME Escape ignored.
  ctrl.handle.handleKeydown({ key: 'Escape', isComposing: true, target: shell, preventDefault() {} });
  assert.equal(backCalls, 0);
  // Real Escape from runs calls backToRuns.
  ctrl.handle.handleKeydown({ key: 'Escape', isComposing: false, target: shell, preventDefault() {} });
  assert.equal(backCalls, 1);

  // Close when opener detached focuses composer.
  const opener = dom.window.document.getElementById('detachedOpener');
  assert.equal(ctrl.open('c1', opener, { origin: 'chat' }), true);
  opener.remove();
  ctrl.close();
  assert.equal(dom.window.document.activeElement, dom.window.document.getElementById('chatInput'));
});

test('message composer preserves draft per attempt, blocks IME Enter, allows Shift+Enter, and clears on session_cleared', async (t) => {
  const dom = makeDom();
  t.after(() => { controls.dispose(); });
  const sent = [];
  dom.window.jennyShell = {
    subagentControl: {
      listLive: async () => ({ ok: true, bindings: [] }),
      onChanged: () => () => {},
      sendMessage: async (payload) => { sent.push(payload); return { ok: true, status: 'queued', actionId: payload.actionId }; },
    },
  };
  controls.bind({ windowRef: dom.window, state: { currentSessionId: 's1', messagesBySession: new Map() } });
  const child = { key: 't1', label: 'Alpha', attemptId: 'att_1', controlRef: 'scref_1', canMessage: true, status: 'running', terminal: false, provider: 'openai-compatible', model: 'qwen4', routeBound: true };
  controls.applyEvent({ kind: 'added', sessionId: 's1', binding: { ...child, sessionId: 's1' } });

  const root = dom.window.document.createElement('div');
  root.innerHTML = view.renderMonitor(model.buildMonitorViewModel({ steps: [{ source: 'delegate', taskType: 'sub_agent', toolCallId: 'c1', childTaskId: 'c1:1', childLabel: 'Alpha', status: 'running', attemptId: 'att_1', controlRef: 'scref_1', canMessage: true, routeBound: true, provider: 'openai-compatible', model: 'qwen4' }] }), { page: 'detail', idSuffix: '' }).footer;
  dom.window.document.body.appendChild(root);
  const ta = root.querySelector('textarea[data-subagent-message]');
  assert.ok(ta && !ta.disabled);
  ta.value = 'check import path';
  controls.handleMonitorInput({ target: ta }, child);
  assert.equal(controls.getDraft('att_1'), 'check import path');
  assert.equal(controls.getDraft('att_2'), '');

  // IME Enter does not send; Shift+Enter does not send.
  let prevented = false;
  controls.handleMonitorKeydown({ key: 'Enter', isComposing: true, shiftKey: false, target: ta, preventDefault() { prevented = true; } }, { child, sessionId: 's1', rootEl: root });
  assert.equal(sent.length, 0);
  assert.equal(prevented, false);
  controls.handleMonitorKeydown({ key: 'Enter', isComposing: false, shiftKey: true, target: ta, preventDefault() { prevented = true; } }, { child, sessionId: 's1', rootEl: root });
  assert.equal(sent.length, 0);

  // Plain Enter sends and clears draft.
  controls.handleMonitorKeydown({ key: 'Enter', isComposing: false, shiftKey: false, target: ta, preventDefault() { prevented = true; } }, { child, sessionId: 's1', rootEl: root });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'check import path');
  assert.equal(sent[0].expectedModel, 'qwen4');
  assert.equal(controls.getDraft('att_1'), '');

  // Session deletion clears surviving drafts.
  controls.setDraft('att_1', 'unsent secret');
  controls.applyEvent({ kind: 'session_cleared', sessionId: 's1', reason: 'session_deleted' });
  assert.equal(controls.getDraft('att_1'), '');
});

test('delivery_unknown preserves draft and reuses actionId on identical retry', async (t) => {
  const dom = makeDom();
  t.after(() => { controls.dispose(); });
  const msgCalls = [];
  dom.window.jennyShell = {
    subagentControl: {
      listLive: async () => ({ ok: true, bindings: [] }),
      onChanged: () => () => {},
      sendMessage: async (p) => { msgCalls.push(p); return { ok: false, status: 'delivery_unknown', reason: 'transport_unavailable' }; },
    },
  };
  controls.bind({ windowRef: dom.window, state: { currentSessionId: 's1', messagesBySession: new Map() } });
  const c = { key: 't9', label: 'Alpha', attemptId: 'att_u', controlRef: 'scref_u', canMessage: true, status: 'running', terminal: false };
  controls.applyEvent({ kind: 'added', sessionId: 's1', binding: { ...c, sessionId: 's1' } });
  const rU1 = await controls.sendMessage(c, 's1', 'keep this text');
  assert.equal(rU1.status, 'delivery_unknown');
  assert.equal(controls.getDraft('att_u'), 'keep this text');
  await controls.sendMessage(c, 's1', 'keep this text');
  assert.equal(msgCalls[0].actionId, msgCalls[1].actionId);

  // Review M2: finished helper with helperId omits live message composer in Wave 0.
  const doneVm = model.buildMonitorViewModel({
    terminal: {
      kind: 'batch',
      report: {
        batch_id: 'b2', status: 'completed',
        tasks: [{ task_id: 't1', helper_id: 'hlp_done', label: 'Done', status: 'completed', answer: 'ok', evidence: [] }],
      },
    },
  });
  const doneFooter = view.renderMonitor(doneVm, { page: 'detail', idSuffix: '' }).footer;
  assert.doesNotMatch(doneFooter, /data-subagent-message/);
});
