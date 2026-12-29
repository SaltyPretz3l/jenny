'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSlashCommandRegistry } = require('../renderer/shell/renderer-slash-command-registry');
const { createSkillSlashCommands, createSendSlashDispatch } = require('../renderer/chat/renderer-skill-slash-commands');
const composerState = require('../renderer/chat/renderer-composer-v2-state');

function snapshot(entries) {
  return { scopes: [{ scope: 'bundled', enabled: true, entries }] };
}

test('skill commands register, diff, unregister, and log deterministic collisions', async () => {
  const logs = [];
  const listeners = [];
  let current = snapshot([
    { id: 'bundled/verify', name: 'Verifier', description: 'Check work', command: 'verify', enabled: true },
    { id: 'bundled/collision', name: 'Collision', description: 'Duplicate', command: 'verify', enabled: true },
    { id: 'bundled/help', name: 'Bad help', description: 'Reserved', command: 'help', enabled: true },
    { id: 'bundled/off', name: 'Off', description: 'Disabled', command: 'off', enabled: false },
  ]);
  const registry = createSlashCommandRegistry({ state: { currentSessionId: '' } });
  registry.register('/help', 'Help', () => {}, { requiresSession: false });
  const manager = createSkillSlashCommands({
    registry,
    getSkillsState: () => current,
    onChanged: (listener) => { listeners.push(listener); return () => listeners.splice(0); },
    log: (...args) => logs.push(args),
  });
  await manager.refresh();
  assert.deepEqual(registry.listCommands().map((row) => row.name), ['/help', '/verify']);
  assert.ok(logs.some((entry) => entry[1] === 'slash.skill_command_collision'
    && entry[2].firstId === 'bundled/verify' && entry[2].secondId === 'bundled/collision'));
  assert.ok(logs.some((entry) => entry[2].firstId === 'builtin/help'));

  current = snapshot([{ id: 'bundled/mermaid', name: 'Mermaid', description: 'Draw diagrams', command: 'mermaid', enabled: true }]);
  listeners[0](current);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(registry.listCommands().map((row) => row.name), ['/help', '/mermaid']);
  manager.dispose();
  assert.deepEqual(registry.listCommands().map((row) => row.name), ['/help']);
});

test('skills cannot take the memory command names', async () => {
  const logs = [];
  const registry = createSlashCommandRegistry({ state: { currentSessionId: '' } });
  const manager = createSkillSlashCommands({
    registry,
    getSkillsState: () => snapshot(['remember', 'forget', 'memory'].map((command) => (
      { id: `bundled/${command}`, name: command, description: 'Reserved', command, enabled: true }))),
    onChanged: () => () => {},
    log: (...args) => logs.push(args),
  });
  await manager.refresh();
  assert.deepEqual(registry.listCommands(), []);
  assert.deepEqual(logs.map((entry) => entry[2].firstId).sort(), ['builtin/forget', 'builtin/memory', 'builtin/remember']);
});

test('a skill cannot shadow a command the app registered: one collision warning, no duplicate rejections', async () => {
  // The bundled delegation skill shipped as `command: handoff` next to the built-in
  // /handoff; the registry rejected it as a duplicate on every refresh (5x per run).
  const logs = [];
  const registryLogs = [];
  const registry = createSlashCommandRegistry({
    state: { currentSessionId: '' },
    appendClientLog: (...args) => registryLogs.push(args),
  });
  registry.register('/handoff', 'Hand this chat off', () => ({ ok: true }));
  registry.register('/linked', 'Linked chats', () => ({ ok: true }));
  const manager = createSkillSlashCommands({
    registry,
    getSkillsState: () => snapshot([
      { id: 'bundled/claude_code_delegation', name: 'Delegation', description: 'Handoff prompt', command: 'handoff', enabled: true },
      { id: 'bundled/other', name: 'Other', description: 'Linked', command: 'linked', enabled: true },
      { id: 'bundled/delegate', name: 'Delegate', description: 'Reachable', command: 'delegate', enabled: true },
    ]),
    onChanged: () => () => {},
    log: (...args) => logs.push(args),
  });
  await manager.refresh();
  await manager.refresh();

  assert.deepEqual(registry.listCommands().map((entry) => [entry.name, entry.action]).sort(),
    [['/delegate', 'attach'], ['/handoff', 'run'], ['/linked', 'run']]);
  assert.deepEqual(logs.map((entry) => [entry[1], entry[2].firstId, entry[2].secondId]), [
    ['slash.skill_command_collision', 'builtin/handoff', 'bundled/claude_code_delegation'],
    ['slash.skill_command_collision', 'builtin/linked', 'bundled/other'],
    ['slash.skill_command_collision', 'builtin/handoff', 'bundled/claude_code_delegation'],
    ['slash.skill_command_collision', 'builtin/linked', 'bundled/other'],
  ]);
  assert.equal(registryLogs.filter((entry) => entry[1] === 'slash.registration_rejected').length, 0);
});

test('send slash dispatch attaches, strips the token, carries the full invocation, and clears only on acceptance', async () => {
  const state = { currentSessionId: 's1', ui: {}, composerSessionState: new Map([['s1', { generation: 1 }]]) };
  const chatInput = { value: '/verify check this', focusCalls: 0, focus() { this.focusCalls += 1; } };
  const registry = createSlashCommandRegistry({ state });
  const skill = { id: 'bundled/verify', name: 'Verifier', scope: 'bundled', command: 'verify' };
  registry.register('/verify', 'Check work', null, { action: 'attach', skill });
  let renders = 0;
  const dispatch = createSendSlashDispatch({
    state, registry, chatInput, renderComposerState: () => { renders += 1; },
  });
  const result = await dispatch.dispatch('/verify check this', {});
  assert.equal(result.handled, false);
  assert.equal(result.prompt, 'check this');
  assert.deepEqual(result.settings.skillInvocation, skill);
  assert.equal(chatInput.value, 'check this');
  assert.deepEqual(composerState.getPendingSkillInvocation(state), skill);
  assert.equal(dispatch.clearAccepted({ queued: true }, skill, {}), false);
  assert.deepEqual(composerState.getPendingSkillInvocation(state), skill);
  assert.equal(dispatch.clearAccepted({ streamId: 'stream-1' }, skill, {}), true);
  assert.equal(composerState.getPendingSkillInvocation(state), null);
  assert.ok(renders >= 2);
  dispatch.dispose();
});

test('a bare skill runs at once, leaves nothing armed, and pending chips do not decorate edits', async () => {
  const state = { currentSessionId: 's1', ui: {}, composerSessionState: new Map() };
  const chatInput = { value: '/verify', focusCalls: 0, focus() { this.focusCalls += 1; } };
  const registry = createSlashCommandRegistry({ state });
  const skill = { id: 'bundled/verify', name: 'Verifier', scope: 'bundled', command: 'verify' };
  registry.register('/verify', 'Check work', null, { action: 'attach', skill });
  const dispatch = createSendSlashDispatch({ state, registry, chatInput });
  const bare = await dispatch.dispatch('/verify', {});
  assert.equal(bare.handled, false);
  assert.equal(bare.prompt, '/verify');
  assert.deepEqual(bare.settings.skillInvocation, skill);
  const later = await dispatch.dispatch('hello', {});
  assert.equal(later.settings.skillInvocation, undefined, 'nothing stays armed');
  const replay = await dispatch.dispatch('/verify', { outboxDispatch: true, skillInvocation: skill });
  assert.equal(replay.prompt, '/verify');
  assert.equal(composerState.getPendingSkillInvocation(state), null, 'a replay never arms the chip');
  await dispatch.dispatch('/verify now', {});
  const armed = await dispatch.dispatch('hello', {});
  assert.deepEqual(armed.settings.skillInvocation, skill, 'a skill with text still applies through the chip');
  const edit = await dispatch.dispatch('edited text', { editedMessageId: 'user-1' });
  assert.equal(edit.settings.skillInvocation, undefined);
  dispatch.dispose();
});

const { JSDOM } = require('jsdom');
const { attachSkillInvocation, renderSkillChip } = require('../renderer/chat/renderer-skill-slash-commands');

function chipHarness() {
  const dom = new JSDOM('<!doctype html><html><body><div id="composerSkillChip" class="hidden"></div><textarea id="chatInput"></textarea></body></html>');
  const doc = dom.window.document;
  const state = { currentSessionId: 's1', ui: {}, composerSessionState: new Map([['s1', { generation: 1 }]]) };
  const registry = createSlashCommandRegistry({ state });
  const skill = { id: 'bundled/verify', name: 'Verifier', scope: 'bundled', command: 'verify' };
  registry.register('/verify', 'Check evidence', null, { action: 'attach', skill });
  return { dom, doc, state, registry, skill, chatInput: doc.getElementById('chatInput'), host: doc.getElementById('composerSkillChip') };
}

test('attaching renders a removable composer chip and removing it clears the pending skill', async () => {
  const h = chipHarness();
  const slash = createSendSlashDispatch({ state: h.state, registry: h.registry, chatInput: h.chatInput });
  h.chatInput.value = '/verify now';
  const result = await slash.dispatch('/verify now', {});
  assert.equal(result.handled, false);
  assert.equal(result.prompt, 'now');
  assert.equal(h.host.classList.contains('hidden'), false);
  const chip = h.host.querySelector('[data-inv-chip="skill_pending"]');
  assert.ok(chip, 'chip button rendered');
  assert.equal(chip.getAttribute('aria-label'), 'Skill attached: Verifier. Remove');
  assert.match(chip.textContent, /Verifier/);
  chip.click();
  assert.equal(composerState.getPendingSkillInvocation(h.state), null);
  assert.equal(h.host.classList.contains('hidden'), true);
  assert.equal(h.host.innerHTML, '');
  slash.dispose();
});

test('a bare skill replaces a chip that was already armed', async () => {
  const h = chipHarness();
  attachSkillInvocation({ state: h.state, skill: { ...h.skill, id: 'bundled/other', command: 'other' }, document: h.doc });
  const slash = createSendSlashDispatch({ state: h.state, registry: h.registry, chatInput: h.chatInput });
  const result = await slash.dispatch('/verify', {});
  assert.deepEqual(result.settings.skillInvocation, h.skill);
  assert.equal(composerState.getPendingSkillInvocation(h.state), null);
  assert.equal(h.host.classList.contains('hidden'), true);
  slash.dispose();
});

test('palette attach sets the chip without touching the composer draft', () => {
  const h = chipHarness();
  h.chatInput.value = 'please review the auth refactor';
  const attached = attachSkillInvocation({ state: h.state, skill: h.skill, document: h.doc });
  assert.deepEqual(attached, h.skill);
  assert.equal(h.chatInput.value, 'please review the auth refactor');
  assert.equal(h.host.classList.contains('hidden'), false);
  assert.notEqual(h.doc.activeElement, h.chatInput);
  attachSkillInvocation({ state: h.state, skill: h.skill, document: h.doc, focus: true });
  assert.equal(h.doc.activeElement, h.chatInput);
});

test('attaching from outside the composer has it draw the tray that holds the chip', () => {
  const h = chipHarness();
  h.host.remove();
  let pendingAtDraw = null;
  const slash = createSendSlashDispatch({ state: h.state, registry: h.registry, chatInput: h.chatInput,
    renderComposerState: () => { pendingAtDraw = composerState.getPendingSkillInvocation(h.state); } });
  attachSkillInvocation({ state: h.state, skill: h.skill, document: h.doc, focus: true });
  assert.equal(pendingAtDraw?.id, h.skill.id);
  slash.dispose();
});

test('a pending skill belongs to the session that attached it and the chip follows a switch', () => {
  const h = chipHarness();
  attachSkillInvocation({ state: h.state, skill: h.skill, document: h.doc });
  h.state.currentSessionId = 's2';
  assert.equal(composerState.getPendingSkillInvocation(h.state), null);
  assert.equal(renderSkillChip({ state: h.state, document: h.doc }), null);
  assert.equal(h.host.classList.contains('hidden'), true);
});

test('an outbox replay keeps the skill captured at queue time instead of the one pending now', async () => {
  const h = chipHarness();
  const slash = createSendSlashDispatch({ state: h.state, registry: h.registry, chatInput: h.chatInput });
  attachSkillInvocation({ state: h.state, skill: { ...h.skill, id: 'bundled/mermaid', name: 'Mermaid', command: 'mermaid' }, document: h.doc });
  const replay = await slash.dispatch('do X', { outboxDispatch: true });
  assert.equal(replay.settings.skillInvocation, undefined);
  const live = await slash.dispatch('do Y', {});
  assert.equal(live.settings.skillInvocation.id, 'bundled/mermaid');
  slash.dispose();
});

// W3 review P2-3: an accepted send consumes its skill by id even after focus moved to the other pane.
test('clearAccepted clears the sent skill after focus moved to the other pane', () => {
  const previous = globalThis.rendererPaneVisibilityUtils;
  globalThis.rendererPaneVisibilityUtils = require('../renderer/chat/renderer-pane-visibility-utils');
  try {
    const state = { ui: { activeView: 'chat' }, currentSessionId: 'A',
      panes: { panes: [{ paneId: 0, sessionId: 'A' }, { paneId: 1, sessionId: 'B' }], focusedPaneId: 0 } };
    composerState.setPendingSkillInvocation(state, { id: 'sk1', name: 'Skill', command: 'skill', scope: 'user' });
    const dispatch = createSendSlashDispatch({ state, registry: { register() {}, unregister() {}, listCommands() { return []; } } });
    const sent = dispatch.dispatch('hello', {});
    assert.equal(sent.settings.skillInvocation.id, 'sk1');
    state.currentSessionId = 'B';
    state.panes.focusedPaneId = 1;
    assert.equal(dispatch.clearAccepted({ streamId: 's1' }, sent.settings.skillInvocation, {}), true);
    assert.equal(composerState.peekPendingSkillInvocation(state, 'A'), null);
    state.currentSessionId = 'A';
    state.panes.focusedPaneId = 0;
    assert.equal(dispatch.dispatch('second', {}).settings.skillInvocation, undefined, 'the next send carries no skill');
  } finally {
    globalThis.rendererPaneVisibilityUtils = previous;
  }
});
