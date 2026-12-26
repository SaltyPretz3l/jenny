'use strict';
// new-test-file: renderer-specialist-commands.js is a new module (row 257 Wave 5): the open chat's /helper-<id> commands.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const { createSlashCommandRegistry } = require('../renderer/shell/renderer-slash-command-registry');
const { createSendSlashDispatch } = require('../renderer/chat/renderer-skill-slash-commands');

const specialistRow = (ref, extra = {}) => ({ ref, origin: ref.split('.')[0], id: ref.split('.')[1], status: 'ready', applies: true,
  name: ref.split('.')[1], description: `About ${ref}`, mode: 'read', ...extra });
const specialistList = (rows) => ({ ok: true, enabled: true, project: { state: 'ok', rows }, personal: { state: 'none', rows: [] },
  builtin: { state: 'none', rows: [] } });
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

// Two composers can share one registry: `composer()` adds another send path over the same state.
function rig(t, { rows = [specialistRow('project.reviewer')], replies = [{ ok: true, helperSessionId: 'h1' }], answer, confirm, session = 's1', skills } = {}) {
  const dom = new JSDOM('<!doctype html><body><textarea id="chatInput"></textarea></body>', { url: 'https://jenny.local/chat' });
  const state = { currentSessionId: session, sessions: [{ id: 's1', project_id: 'p1' }, { id: 's2', project_id: 'p2' }], ui: {}, composerSessionState: new Map() };
  const chatInput = dom.window.document.getElementById('chatInput');
  const registry = createSlashCommandRegistry({ state });
  registry.register('/help', 'Help', () => {}, { requiresSession: false });
  const calls = { list: [], launch: [], toast: [], announce: [] };
  const queue = [...replies];
  const clock = { at: 1000 };
  let nextId = 0;
  const shell = {
    specialists: { list: async (request) => { calls.list.push(request.projectId); return answer ? answer(request) : specialistList(rows); } },
    subagentControl: { launchHelper: async (request) => { calls.launch.push(request); const reply = queue.length > 1 ? queue.shift() : queue[0]; if (reply instanceof Error) throw reply; return reply; } },
  };
  const composer = (input = chatInput) => {
    const dispatch = createSendSlashDispatch({
      state, registry, chatInput: input, shell, confirm, now: () => clock.at, newLaunchId: () => `launch-id-${++nextId}`,
      showToastMessage: (message) => calls.toast.push(message), announce: (message) => calls.announce.push(message),
      ...(skills ? { getSkillsState: () => ({ scopes: [{ scope: 'bundled', enabled: true, entries: skills() }] }) } : {}),
    });
    t.after(() => dispatch.dispose());
    return dispatch;
  };
  const dispatch = composer();
  const send = async (text) => { chatInput.value = text; const result = await dispatch.dispatch(text, {}); await settle(); return result; };
  const fire = async (type) => { chatInput.dispatchEvent(new dom.window.Event(type, { bubbles: true })); await settle(); };
  const typeInto = async (value) => { chatInput.value = value; await fire('input'); };
  const commands = () => registry.listCommands().filter((entry) => entry.name.startsWith('/helper-')).map((entry) => entry.name);
  return { dom, state, chatInput, registry, calls, clock, dispatch, composer, send, fire, typeInto, commands };
}

test('/helper-reviewer do this starts one helper, sends no chat message and clears the draft', async (t) => {
  const r = rig(t);
  const result = await r.send('/helper-reviewer do this');
  assert.equal(result.handled, true, 'nothing goes to the chat');
  assert.deepEqual(r.calls.launch, [{ sessionId: 's1', launchId: 'launch-id-1', task: 'do this', mode: 'read', specialist: 'project.reviewer' }]);
  assert.equal(r.chatInput.value, '');
  assert.deepEqual(r.calls.announce, ['Helper started.']);
  assert.deepEqual(r.calls.toast, []);
});

test('a specialist that may write starts a writing helper', async (t) => {
  const r = rig(t, { rows: [specialistRow('project.fixer', { mode: 'write' })] });
  await r.send('/helper-fixer tidy up');
  assert.equal(r.calls.launch[0].mode, 'write');
});

test('no task keeps the draft and asks for one', async (t) => {
  const r = rig(t);
  const result = await r.send('/helper-reviewer   ');
  assert.equal(result.handled, true);
  assert.equal(r.calls.launch.length, 0);
  assert.equal(r.chatInput.value, '/helper-reviewer   ');
  assert.deepEqual(r.calls.toast, ['Add a task after the command.']);
});

test('a refusal keeps the draft and says why in the launcher\'s words; a thrown call keeps its launch id', async (t) => {
  const refused = rig(t, { replies: [{ ok: false, reason: 'specialist_changed' }] });
  const result = await refused.send('/helper-reviewer go');
  assert.equal(result.handled, true);
  assert.equal(refused.chatInput.value, '/helper-reviewer go');
  assert.deepEqual(refused.calls.toast, ['That specialist was edited. Review it in Settings > Extensions first.']);
  assert.deepEqual(refused.calls.announce, []);

  const thrown = rig(t, { replies: [new Error('ipc down'), { ok: false, reason: 'capacity' }, { ok: true }] });
  await thrown.send('/helper-reviewer go');
  assert.equal(thrown.chatInput.value, '/helper-reviewer go');
  assert.deepEqual(thrown.calls.toast, ['The helper could not be started.']);
  await thrown.send('/helper-reviewer go');
  await thrown.send('/helper-reviewer go');
  assert.deepEqual(thrown.calls.launch.map((call) => call.launchId), ['launch-id-1', 'launch-id-1', 'launch-id-2']);
});

test('the shared folder is confirmed by name: Cancel keeps the draft, yes starts it for that folder', async (t) => {
  const asked = [];
  const replies = [{ ok: false, reason: 'confirm_shared', folder: 'C:\\notes' }, { ok: true }];
  const rows = [specialistRow('project.fixer', { mode: 'write' })];
  const no = rig(t, { rows, replies, confirm: async (spec) => { asked.push(spec.message); return false; } });
  await no.send('/helper-fixer tidy');
  assert.match(asked[0], /C:\\notes/);
  assert.equal(no.calls.launch.length, 1);
  assert.equal(no.chatInput.value, '/helper-fixer tidy');
  assert.deepEqual(no.calls.toast, []);

  const yes = rig(t, { rows, replies, confirm: async () => true });
  await yes.send('/helper-fixer tidy');
  assert.deepEqual(yes.calls.launch.map((call) => [call.launchId, call.confirmedShared, call.sharedFolder]),
    [['launch-id-1', undefined, undefined], ['launch-id-2', true, 'C:\\notes']]);
  assert.equal(yes.chatInput.value, '');
});

test('only specialists that apply become commands, and an unknown /helper- command is sent as typed', async (t) => {
  const r = rig(t, { rows: [specialistRow('project.reviewer'), specialistRow('personal.reviewer', { applies: false }),
    specialistRow('project.fresh', { applies: false, status: 'new' })] });
  const result = await r.send('/helper-nobody do this');
  assert.equal(result.handled, false);
  assert.equal(result.prompt, '/helper-nobody do this');
  assert.equal(r.calls.launch.length, 0);
  assert.deepEqual(r.commands(), ['/helper-reviewer']);
  const entry = r.registry.listCommands().find((row) => row.name === '/helper-reviewer');
  assert.deepEqual([entry.kind, entry.label, entry.description], ['specialist', 'reviewer', 'About project.reviewer']);
});

test('a queued message stays a message: draining the outbox never starts a helper', async (t) => {
  const r = rig(t);
  await r.fire('focus');
  const result = await r.dispatch.dispatch('/helper-reviewer later', { outboxDispatch: true });
  assert.deepEqual([result.handled, result.prompt], [false, '/helper-reviewer later']);
  assert.equal(r.calls.launch.length, 0);
});

test('nothing is asked before a chat is open; the commands follow the chat\'s project and the menu re-reads at most every 5 s', async (t) => {
  const r = rig(t, { session: '', answer: ({ projectId }) => specialistList([specialistRow(`project.from-${projectId}`)]) });
  await r.fire('focus');
  await r.typeInto('/');
  assert.deepEqual(r.calls.list, []);

  r.state.currentSessionId = 's1';
  await r.fire('focus');
  assert.deepEqual(r.commands(), ['/helper-from-p1']);
  r.state.currentSessionId = 's2';
  await r.fire('focus');
  assert.deepEqual(r.commands(), ['/helper-from-p2']);
  r.state.sessions[1].project_id = 'p1'; // the same chat, moved to another project
  await r.typeInto('hello');
  assert.deepEqual(r.commands(), ['/helper-from-p1']);
  assert.deepEqual(r.calls.list, ['p1', 'p2', 'p1']);

  await r.typeInto('/');
  await r.fire('jenny:open-slash-menu');
  assert.equal(r.calls.list.length, 3, 'fresh enough');
  r.clock.at += 6000;
  await r.fire('focus');
  await r.typeInto('plain words');
  assert.equal(r.calls.list.length, 3, 'only the menu re-reads an unchanged chat');
  await r.typeInto('/');
  assert.equal(r.calls.list.length, 4);
  r.clock.at += 6000;
  await r.fire('jenny:open-slash-menu');
  assert.equal(r.calls.list.length, 5);
});

test('a late answer for the chat that was left is dropped, and coming back reads again', async (t) => {
  const waiting = [];
  const r = rig(t, { answer: () => new Promise((resolve) => waiting.push(resolve)) });
  await r.fire('focus');
  r.state.currentSessionId = 's2';
  waiting[0](specialistList([specialistRow('project.old')]));
  await settle();
  assert.deepEqual(r.commands(), []);
  r.state.currentSessionId = 's1';
  await r.fire('focus');
  assert.equal(waiting.length, 2);
  waiting[1](specialistList([specialistRow('project.back')]));
  await settle();
  assert.deepEqual(r.commands(), ['/helper-back']);
});

test('switched off, there are no commands', async (t) => {
  const r = rig(t, { answer: () => ({ ...specialistList([specialistRow('project.reviewer')]), enabled: false }) });
  const result = await r.send('/helper-reviewer go');
  assert.equal(result.handled, false);
  assert.deepEqual(r.commands(), []);
});

test('a skill or a built-in command of the same name wins', async (t) => {
  let entries = [];
  const r = rig(t, { rows: [specialistRow('project.reviewer'), specialistRow('project.taken')], skills: () => entries });
  r.registry.register('/helper-taken', 'Built in', () => ({ ok: true }));
  await r.fire('focus');
  assert.deepEqual(r.registry.listCommands().map((row) => [row.name, row.action]), [['/help', 'run'], ['/helper-taken', 'run'], ['/helper-reviewer', 'insert']]);
  entries = [{ id: 'bundled/reviewer', name: 'Skill reviewer', command: 'helper-reviewer', description: 'A skill', enabled: true }];
  await r.dispatch.refreshSkills();
  r.clock.at += 6000;
  await r.typeInto('/'); // the specialists are read again: the skill keeps the name
  assert.deepEqual(r.registry.listCommands().filter((row) => row.name === '/helper-reviewer').map((row) => row.action), ['attach']);
  r.dispatch.dispose();
  assert.deepEqual(r.registry.listCommands().map((row) => row.name), ['/help', '/helper-taken']);
});

test('two composers share one set of commands until the last one is gone', async (t) => {
  const r = rig(t);
  const other = r.dom.window.document.createElement('textarea');
  const second = r.composer(other);
  await r.fire('focus');
  other.dispatchEvent(new r.dom.window.Event('focus'));
  await settle();
  assert.equal(r.calls.list.length, 1, 'one read for both');
  assert.deepEqual(r.commands(), ['/helper-reviewer']);
  r.dispatch.dispose();
  assert.deepEqual(r.commands(), ['/helper-reviewer']);
  second.dispose();
  assert.deepEqual(r.commands(), []);
});

test('in the app the commands\' scripts load when a chat is first open, never at boot', async () => {
  const loaded = [];
  const context = vm.createContext({ setTimeout, clearTimeout });
  context.scriptLoaderUtils = { ensureScript: async ({ src }) => {
    loaded.push(src);
    if (src.endsWith('renderer-specialist-commands.js')) {
      context.rendererSpecialistCommands = { shareSpecialistCommands: () => ({ ensureScope: () => { loaded.push('ensureScope'); return null; }, dispose() {} }) };
    }
    return true;
  } };
  // The browser branch of the module: no `module`, no `require`.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'chat', 'renderer-skill-slash-commands.js'), 'utf8'), context);
  const state = { currentSessionId: '', sessions: [] };
  const listeners = {};
  const chatInput = { value: '', addEventListener: (type, listener) => { (listeners[type] = listeners[type] || []).push(listener); }, removeEventListener() {} };
  const focus = async () => { for (const listener of listeners.focus) listener({ type: 'focus' }); await settle(); };
  const dispatch = context.rendererSkillSlashCommands.createSendSlashDispatch({
    state, chatInput, registry: { listCommands: () => [] }, shell: { specialists: { list: async () => ({}) } },
  });
  await focus();
  assert.deepEqual(loaded, []);
  state.currentSessionId = 's1';
  await focus();
  assert.deepEqual(loaded, ['renderer/chat/renderer-subagent-launcher.js', 'renderer/chat/renderer-specialist-commands.js', 'ensureScope']);
  dispatch.dispose();
});
