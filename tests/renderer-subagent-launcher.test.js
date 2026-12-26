'use strict';
// new-test-file: the manual helper launcher (row 257 2H) is a new surface: its header button, launch page, form and refusals.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const helpersList = require('../renderer/chat/renderer-subagent-helpers-list');
const launcherModule = require('../renderer/chat/renderer-subagent-launcher');

const CATALOGS = {
  chatgpt: { available: true, models: [
    { id: 'gpt-5.5', label: 'GPT 5.5', available: true, reasoning_efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-5.4-mini', label: '<img src=x onerror=alert(1)> mini', available: true, reasoning_efforts: [] },
    { id: 'gpt-5.2', label: 'GPT 5.2', available: false, reasoning_efforts: ['low'] },
  ] },
  'codex-cli': { available: true, models: [{ id: 'codex-cli/gpt-5.5', label: 'Codex 5.5', available: true, reasoning_efforts: ['default', 'low'] }] },
  'api-provider': { available: false, models: [] },
};
const COMPOSER_HTML = '<select id="composerModelSelect"><option value="gpt-5.5" selected>GPT</option></select>'
  + '<select id="composerEffortSelect" data-reasoning-supported="true"><option value="default" selected>Use default</option>'
  + '<option value="low">Low</option><option value="high">High</option></select>';

// One launcher over a jsdom page. `cloud: false` is a local chat (a loaded llama model, no cloud pick).
function rig(t, { cloud = true, replies = [{ ok: true, helperSessionId: 'helper-1', workId: 'work-1' }], sessionId = 'chat-a', opened = true, confirm, specialists } = {}) {
  const dom = new JSDOM(`<!doctype html><body>${COMPOSER_HTML}<div id="host"></div></body>`, { url: 'https://jenny.local/chat' });
  const { document: doc } = dom.window;
  if (!cloud) {
    doc.getElementById('composerModelSelect').innerHTML = '<option value="" selected>Default</option>';
    doc.getElementById('composerEffortSelect').dataset.reasoningSupported = 'false';
  }
  const state = {
    features: { subagentModelCatalogs: CATALOGS },
    sessions: [{ id: 'chat-a', project_id: 'proj-a' }],
    modelList: { active_model: cloud ? '' : 'qwen3:8b', data: [{ id: 'gpt-5.5', engine_type: 'chatgpt' }, { id: 'qwen3:8b', engine_type: 'llama-server' }] },
    status: cloud ? {} : { model: 'qwen3:8b', engine: 'llama-server' },
  };
  const calls = { launch: [], open: [], announce: [], change: 0 };
  let session = sessionId;
  let nextId = 0;
  const queue = [...replies];
  const host = doc.getElementById('host');
  const write = (el, html) => { el.innerHTML = html; };
  const launcher = launcherModule.createLauncher({
    windowRef: dom.window, documentRef: doc, getSessionId: () => session, getState: () => state, confirm,
    specialistsBridge: specialists ? () => specialists : undefined,
    newLaunchId: () => `launch-id-${++nextId}`,
    bridge: () => ({ launchHelper: async (request) => { calls.launch.push(request); const reply = queue.length > 1 ? queue.shift() : queue[0]; if (reply instanceof Error) throw reply; return reply; } }),
    openHelperSession: (id) => { calls.open.push(id); return opened; },
    announce: (message, key) => calls.announce.push([message, key]),
    onChange: () => { calls.change += 1; if (launcher.isOpen()) launcher.paint(host, { write }); else host.innerHTML = helpersList.renderProjection({ needsYou: [], working: [], finished: [] }, { launch: { available: true } }); },
  });
  t.after(() => launcher.dispose());
  const $ = (selector) => host.querySelector(selector);
  const open = () => { launcher.open(); assert.equal(launcher.paint(host, { write }), true); };
  const click = (selector) => { $(selector).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const type = (selector, value) => { const el = $(selector); el.value = value; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const press = (selector, init) => { const event = new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }); $(selector).dispatchEvent(event); return event; };
  const settle = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };
  const setSession = (id) => { session = id; };
  return { dom, doc, host, launcher, state, calls, $, open, click, type, press, settle, setSession, write };
}

const optionValues = (select) => [...select.options].map((option) => option.value);
const START = '[data-subagent-launch-start]';
const TASK = '#subagentLaunchTask';

test('the header button is enabled when owner launch can work and carries no reason', () => {
  const markup = helpersList.renderProjection({ needsYou: [], working: [], finished: [] }, { launch: { available: true, reason: '' } });
  const doc = new JSDOM(markup).window.document;
  const button = doc.querySelector('.subagent-monitor-header [data-subagent-launch-open]');
  assert.equal(button.textContent.trim(), 'New helper');
  assert.equal(button.hasAttribute('aria-disabled'), false);
  assert.equal(button.hasAttribute('title'), false);
  assert.equal(doc.querySelector('[data-subagent-launch-open]') === button, true, 'one button');
});

test('the header button is disabled yet focusable, with its reason, per missing bridge and flag', () => {
  const make = (flags, withBridge) => {
    const windowRef = { jennyShell: { subagentControl: { listHelpers: async () => ({ ok: true, helpers: [] }), ...(withBridge ? { launchHelper: async () => ({ ok: false }) } : {}) } } };
    const list = helpersList.createHelpersList({ windowRef, documentRef: null, getSessionId: () => 'chat-a', getFeatureFlags: () => flags });
    return new JSDOM(list.markup('chat-a', [])).window.document.querySelector('[data-subagent-launch-open]');
  };
  const cases = [
    [make({}, true), 'enabled', null],
    [make({}, false), 'a hosted or team host has no launch method', "Helpers can't be started here."],
    [make({ subagent_unified_runtime: false }, true), 'unified runtime off', "Helpers can't be started here."],
    [make({ subagent_background: false }, true), 'background helpers off', 'Background helpers are turned off.'],
  ];
  for (const [button, label, reason] of cases) {
    assert.ok(button, label);
    assert.equal(button.hasAttribute('disabled'), false, `${label}: still focusable`);
    if (!reason) { assert.equal(button.hasAttribute('aria-disabled'), false, label); continue; }
    assert.equal(button.getAttribute('aria-disabled'), 'true', label);
    assert.equal(button.getAttribute('title'), reason, label);
    assert.equal(button.getAttribute('aria-description'), reason, label);
  }
});

test('a click on the header button asks the rail to open the launcher, and a disabled one asks for nothing', () => {
  const asked = [];
  const make = (flags) => {
    const windowRef = { jennyShell: { subagentControl: { listHelpers: async () => ({ ok: true, helpers: [] }), launchHelper: async () => ({ ok: false }) } } };
    const list = helpersList.createHelpersList({ windowRef, documentRef: null, getSessionId: () => 'chat-a', getFeatureFlags: () => flags, onLaunch: () => asked.push('open') });
    const dom = new JSDOM(list.markup('chat-a', []));
    const button = dom.window.document.querySelector('[data-subagent-launch-open]');
    return { list, event: { target: button, preventDefault() {} } };
  };
  const on = make({});
  assert.equal(on.list.handleClick(on.event), true);
  const off = make({ subagent_background: false });
  assert.equal(off.list.handleClick(off.event), true, 'the click is taken');
  assert.equal(asked.length, 1, 'only the enabled click opened the launcher');
});

test('the page has Task, Title, Model, Effort, Mode and Specialist in that order, focus on Task, Start and Cancel last', (t) => {
  const r = rig(t);
  r.open();
  assert.equal(r.doc.activeElement, r.$(TASK), 'focus goes to Task on open');
  assert.equal(r.$('[data-subagent-page="launch"]') !== null, true);
  const labels = [...r.host.querySelectorAll('.inv-text-field-label, .inv-select-field-label')].map((el) => el.textContent.trim());
  assert.deepEqual(labels, ['Task', 'Title (optional)', 'Model', 'Effort', 'Mode', 'Specialist']);
  assert.equal(r.$(TASK).tagName, 'TEXTAREA');
  assert.equal(r.$(TASK).hasAttribute('required') || r.$(TASK).getAttribute('aria-required') === 'true', true);
  assert.equal(r.$('#subagentLaunchTitle').getAttribute('placeholder'), 'First line of the task');
  assert.equal(r.$('#subagentLaunchTitle').getAttribute('maxlength'), '80');
  const stops = [...r.host.querySelectorAll('textarea, input, select, button, [tabindex="0"]')].filter((el) => el.tabIndex >= 0 && !el.closest('.subagent-monitor-header'));
  assert.deepEqual(stops.map((el) => el.id || el.getAttribute('data-value') || el.textContent.trim()),
    ['subagentLaunchTask', 'subagentLaunchTitle', 'subagentLaunchModel', 'subagentLaunchEffort', 'read', 'subagentLaunchSpecialist', 'subagentLaunchCopy', 'Start', 'Cancel']);
  assert.equal(r.$('.subagent-monitor-header [data-subagent-launch-back]') !== null, true, 'the Back control sits in the header like the detail page');
});

test('a cloud chat offers its own provider\'s available models, escaped, and the chat\'s own pick by default', (t) => {
  const r = rig(t);
  r.open();
  const select = r.$('#subagentLaunchModel');
  assert.deepEqual(optionValues(select), ['', 'gpt-5.5', 'gpt-5.4-mini'], 'chatgpt only: no codex-cli model, no unavailable one');
  assert.equal(select.options[0].textContent, 'Same as this chat');
  assert.equal(select.options[2].textContent, '<img src=x onerror=alert(1)> mini');
  assert.equal(r.host.querySelector('img'), null, 'a model label is text');
  assert.equal(select.getAttribute('aria-disabled'), null);
});

test('a local chat keeps its loaded model: the Model select is greyed, focusable, and says why', (t) => {
  const r = rig(t, { cloud: false });
  r.open();
  const select = r.$('#subagentLaunchModel');
  assert.deepEqual(optionValues(select), ['']);
  assert.equal(select.hasAttribute('disabled'), false, 'still focusable');
  assert.equal(select.getAttribute('aria-disabled'), 'true');
  const note = r.$(`#${select.getAttribute('aria-describedby').split(' ')[0]}`);
  assert.equal(note.textContent, 'Local helpers use the model that is loaded.');
});

test('the Effort select follows the model: the composer\'s efforts, then the picked model\'s, then none', async (t) => {
  const r = rig(t);
  r.open();
  const effort = () => r.$('#subagentLaunchEffort');
  assert.deepEqual(optionValues(effort()), ['default', 'low', 'high'], 'Same as this chat: what the composer offers');
  assert.equal(effort().options[0].textContent, 'Default');
  r.$('#subagentLaunchModel').focus();
  r.$('#subagentLaunchModel').value = 'gpt-5.5';
  r.$('#subagentLaunchModel').dispatchEvent(new r.dom.window.Event('change', { bubbles: true }));
  assert.deepEqual(optionValues(effort()), ['default', 'low', 'medium', 'high']);
  assert.equal(r.doc.activeElement.id, 'subagentLaunchModel', 'a repaint keeps focus where it was');
  r.$('#subagentLaunchModel').value = 'gpt-5.4-mini';
  r.$('#subagentLaunchModel').dispatchEvent(new r.dom.window.Event('change', { bubbles: true }));
  assert.deepEqual(optionValues(effort()), ['default']);
  assert.equal(effort().getAttribute('aria-disabled'), 'true');
  assert.equal(r.$(`#${effort().getAttribute('aria-describedby').split(' ')[0]}`).textContent, 'This model has no effort setting.');
});

test('Write (turned off) is greyed with a visible reason, never hidden, and cannot be chosen', (t) => {
  const r = rig(t);
  r.state.helpersWrite = false;
  r.open();
  const write = r.$('[data-inv-segmented="subagentLaunchMode"] [data-value="write"]');
  assert.ok(write, 'shown');
  assert.equal(write.hasAttribute('disabled'), false, 'focusable');
  assert.equal(write.getAttribute('aria-disabled'), 'true');
  assert.equal(r.$('[data-inv-segmented="subagentLaunchMode"] [data-value="read"]').getAttribute('aria-checked'), 'true');
  write.focus();
  assert.equal(r.doc.activeElement, write);
  const modeNote = r.$('#subagentLaunchModeNote');
  assert.equal(modeNote.textContent, 'Helpers that edit files are turned off. Turn them on in Settings > Chat.');
  assert.ok(write.getAttribute('aria-describedby').includes('subagentLaunchModeNote'));
  r.click('[data-value="write"]');
  assert.equal(write.getAttribute('aria-checked'), 'false', 'a click does not choose it');
  const arrow = r.press('[data-value="read"]', { key: 'ArrowRight' });
  assert.equal(arrow.defaultPrevented, true, 'the shared handler never selects it');
  assert.equal(r.$('[data-value="read"]').getAttribute('aria-checked'), 'true');
});

test('Write is picked, sent, and its shared folder confirmed by name before anything starts', async (t) => {
  const asked = [];
  const r = rig(t, { replies: [{ ok: false, reason: 'confirm_shared', folder: 'C:\\notes' }, { ok: true, helperSessionId: 'h', workId: 'w' }], confirm: async (spec) => { asked.push(spec); return asked.length > 1; } });
  const pick = (value) => { const option = r.$(`[data-inv-segmented="subagentLaunchMode"] [data-value="${value}"]`); option.dispatchEvent(new r.dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { value } })); };
  r.open();
  r.type(TASK, 'Tidy the notes');
  assert.match(r.$('#subagentLaunchModeNote').textContent, /can't change files/);
  pick('write');
  assert.equal(r.$('[data-value="write"]').getAttribute('aria-checked'), 'true');
  assert.equal(r.$(TASK).value, 'Tidy the notes', 'the text survives the switch');
  assert.match(r.$('#subagentLaunchModeNote').textContent, /works on its own copy/);

  r.click(START);
  await r.settle(); await r.settle();
  assert.equal(r.calls.launch.length, 1, 'Cancel starts nothing');
  assert.equal(r.calls.launch[0].mode, 'write');
  assert.equal('confirmedShared' in r.calls.launch[0], false);
  assert.match(asked[0].message, /C:\\notes/);
  assert.equal(r.$('[role="alert"]'), null, 'a Cancel is no error');
  assert.equal(r.$(START).hasAttribute('aria-busy'), false);

  const again = rig(t, { replies: [{ ok: false, reason: 'confirm_shared', folder: 'D:\\x' }, { ok: true, helperSessionId: 'h', workId: 'w' }], confirm: async () => true });
  again.open();
  again.type(TASK, 'x');
  again.$('[data-value="write"]').dispatchEvent(new again.dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { value: 'write' } }));
  again.click(START);
  await again.settle(); await again.settle(); await again.settle();
  assert.equal(again.calls.launch.length, 2);
  assert.deepEqual([again.calls.launch[1].confirmedShared, again.calls.launch[1].sharedFolder], [true, 'D:\\x'], 'the yes is for the folder it named');
  assert.notEqual(again.calls.launch[1].launchId, again.calls.launch[0].launchId);
  assert.deepEqual(again.calls.open, ['h']);
});

test('the task limit is 16,000 bytes: a counter past 14,000, and nothing is sent over', async (t) => {
  const r = rig(t);
  r.open();
  const counter = r.$('[data-subagent-launch-counter]');
  assert.equal(counter.hidden, true);
  r.type(TASK, 'a'.repeat(14000));
  assert.equal(counter.hidden, true, 'at 14,000 bytes it stays quiet');
  r.type(TASK, 'a'.repeat(14001));
  assert.equal(counter.hidden, false);
  assert.match(counter.textContent, /14,?001/);
  r.type(TASK, 'é'.repeat(8001)); // 2 bytes each: 16,002 bytes in 8,001 characters
  r.click(START);
  await r.settle();
  assert.equal(r.calls.launch.length, 0, 'over the byte limit is refused before it is sent');
  assert.equal(r.$('[role="alert"]').textContent, 'Check the task and title.');
  r.type(TASK, 'é'.repeat(8000)); // exactly 16,000 bytes
  r.click(START);
  await r.settle();
  assert.equal(r.calls.launch.length, 1, 'exactly 16,000 bytes goes');
  assert.equal(launcherModule.utf8Bytes('€😀a'), 3 + 4 + 1);
});

test('an empty task is refused before it is sent, and the form keeps its other values', async (t) => {
  const r = rig(t);
  r.open();
  r.type('#subagentLaunchTitle', 'Keep me');
  r.click(START);
  await r.settle();
  assert.equal(r.calls.launch.length, 0);
  assert.equal(r.$('[role="alert"]').textContent, 'Check the task and title.');
  assert.equal(r.$('#subagentLaunchTitle').value, 'Keep me');
});

test('the request carries the form: read mode, the model and effort picked, no title when empty', async (t) => {
  const r = rig(t);
  r.open();
  r.type(TASK, 'Survey the renderer');
  r.$('#subagentLaunchModel').value = 'gpt-5.5';
  r.$('#subagentLaunchModel').dispatchEvent(new r.dom.window.Event('change', { bubbles: true }));
  r.$('#subagentLaunchEffort').value = 'high';
  r.click(START);
  await r.settle();
  assert.deepEqual(r.calls.launch, [{ sessionId: 'chat-a', launchId: 'launch-id-1', task: 'Survey the renderer', model: 'gpt-5.5', effort: 'high', mode: 'read' }]);
  const plain = rig(t);
  plain.open();
  plain.type(TASK, 'Just this');
  plain.type('#subagentLaunchTitle', '  A title  ');
  plain.click(START);
  await plain.settle();
  assert.deepEqual(plain.calls.launch, [{ sessionId: 'chat-a', launchId: 'launch-id-1', task: 'Just this', title: 'A title', mode: 'read' }]);
});

test('a double Start sends one launch id once; a refusal gives the next try a fresh one', async (t) => {
  const r = rig(t, { replies: [{ ok: false, reason: 'capacity' }, { ok: true, helperSessionId: 'helper-9', workId: 'w' }] });
  r.open();
  r.type(TASK, 'Do the thing');
  r.click(START);
  r.click(START);
  assert.equal(r.$(START).getAttribute('aria-busy'), 'true', 'Start shows it is pending');
  assert.equal(r.doc.activeElement === r.doc.body || r.host.contains(r.doc.activeElement), true);
  await r.settle();
  assert.equal(r.calls.launch.length, 1, 'the second Start while pending does nothing');
  assert.equal(r.$('[role="alert"]').textContent, 'Too many helpers are running in this chat. Wait for one to finish.');
  assert.equal(r.$(TASK).value, 'Do the thing', 'the form stays filled');
  assert.equal(r.$(START).hasAttribute('aria-busy'), false);
  r.click(START);
  await r.settle();
  assert.deepEqual(r.calls.launch.map((call) => call.launchId), ['launch-id-1', 'launch-id-2']);
});

test('each refusal has its own one-line copy', async (t) => {
  const copy = {
    capacity: 'Too many helpers are running in this chat. Wait for one to finish.',
    route_unavailable: "This chat's model can't start a helper right now.",
    model_unavailable: "That model isn't available for helpers in this chat.",
    disabled: "Helpers can't be started here.",
    not_found: 'This chat is no longer available.',
    invalid: 'Check the task and title.',
    storage_low: 'Not enough disk space to start a helper. Free some space and try again.',
    write_unavailable: 'Helpers that edit files are turned off. Turn them on in Settings > Chat.',
    write_mode: "This chat's mode doesn't allow editing files.",
    write_no_folder: 'This chat has no project folder to edit.',
    write_capacity: 'Too many helpers are editing files. Wait for one to finish.',
    write_backlog: "Nine helper copies are waiting in this project. Merge or discard some, or delete old ones from this chat's branch menu.",
    write_worktree_failed: "A copy of the project couldn't be made for this helper.",
    launch_id_conflict: 'The helper could not be started.',
    specialist_disabled: 'Specialists are turned off.',
    specialist_not_found: 'That specialist no longer exists.',
    specialist_not_approved: 'Review that specialist in Settings > Extensions first.',
    specialist_changed: 'That specialist was edited. Review it in Settings > Extensions first.',
    specialist_off: 'That specialist is turned off.',
    specialist_unusable: "That specialist's file has a mistake. See Settings > Extensions.",
    specialist_read_only: "That specialist only reads, so it can't be asked to edit files.",
    specialist_no_tools: 'That specialist has nothing it may use in this chat.',
    unavailable: 'The helper could not be started.',
    surprise: 'The helper could not be started.',
  };
  for (const [reason, text] of Object.entries(copy)) {
    const r = rig(t, { replies: [{ ok: false, reason }] });
    r.open();
    r.type(TASK, 'x');
    r.click(START);
    await r.settle();
    assert.equal(r.host.querySelectorAll('[role="alert"]').length, 1, reason);
    assert.equal(r.$('[role="alert"]').textContent, text, reason);
    assert.equal(r.calls.announce.length, 0, `${reason}: one owner for the message, no second announcement`);
  }
});

test('a thrown launch keeps the launch id (a replay is answered once) and says it could not start', async (t) => {
  const r = rig(t, { replies: [new Error('ipc down'), { ok: true, helperSessionId: 'h', workId: 'w' }] });
  r.open();
  r.type(TASK, 'x');
  r.click(START);
  await r.settle();
  assert.equal(r.$('[role="alert"]').textContent, 'The helper could not be started.');
  r.click(START);
  await r.settle();
  assert.deepEqual(r.calls.launch.map((call) => call.launchId), ['launch-id-1', 'launch-id-1']);
});

test('on ok the helper opens through openHelperSession and "Helper started." is announced once', async (t) => {
  const r = rig(t);
  r.open();
  r.type(TASK, 'Go');
  r.click(START);
  await r.settle();
  assert.deepEqual(r.calls.open, ['helper-1']);
  assert.deepEqual(r.calls.announce, [['Helper started.', 'subagent-launch:launch-id-1']]);
  assert.equal(r.launcher.isOpen(), false, 'the page is gone once the helper is open');
  assert.equal(r.launcher.paint(r.host, { write: r.write }), false, 'the rail paints the list again');
});

test('the list replaces the submitted form while the monitor reads the detail', async (t) => {
  const r = rig(t, { opened: true });
  r.open();
  r.type(TASK, 'Go');
  r.click(START);
  await r.settle();
  assert.equal(r.host.querySelector('[data-subagent-launch-open]') !== null, true, 'the list is shown');
  assert.equal(r.calls.announce.length, 1);
});

test('Back, Cancel and Escape return to the list with focus on New helper; Enter in Title does not submit; Ctrl+Enter in Task does', async (t) => {
  for (const how of ['back', 'cancel', 'escape']) {
    const r = rig(t);
    r.open();
    r.type(TASK, 'draft');
    if (how === 'escape') {
      const event = r.press(TASK, { key: 'Escape' });
      assert.equal(event.defaultPrevented, true);
    } else r.click(how === 'back' ? '[data-subagent-launch-back]' : '[data-subagent-launch-cancel]');
    assert.equal(r.launcher.isOpen(), false, how);
    assert.equal(r.doc.activeElement, r.$('[data-subagent-launch-open]'), `${how}: focus is back on New helper`);
    assert.equal(r.calls.launch.length, 0, how);
  }
  const r = rig(t);
  r.open();
  r.type(TASK, 'ship it');
  r.press('#subagentLaunchTitle', { key: 'Enter' });
  await r.settle();
  assert.equal(r.calls.launch.length, 0, 'Enter in Title does nothing');
  r.press(TASK, { key: 'Enter', ctrlKey: true });
  await r.settle();
  assert.equal(r.calls.launch.length, 1, 'Ctrl+Enter in Task starts it');
});

test('a repaint from a list refresh keeps what is being typed, and another chat closes the page', (t) => {
  const r = rig(t);
  r.open();
  r.type(TASK, 'half a thou');
  r.$(TASK).focus();
  const node = r.$(TASK);
  assert.equal(r.launcher.paint(r.host, { write: r.write }), true);
  assert.equal(r.$(TASK), node, 'the field node is the same one');
  assert.equal(r.$(TASK).value, 'half a thou');
  assert.equal(r.doc.activeElement, node);
  r.setSession('chat-b');
  assert.equal(r.launcher.paint(r.host, { write: r.write }), false);
  assert.equal(r.launcher.isOpen(), false);
  r.setSession('chat-a');
  r.launcher.open();
  r.launcher.paint(r.host, { write: r.write });
  assert.equal(r.$(TASK).value, '', 'no draft is kept across opens');
});

// ---- Specialists (row 257 Wave 5) -----------------------------------------

const row = (ref, extra = {}) => ({ ref, origin: ref.split('.')[0], id: ref.split('.')[1], status: 'ready', applies: true, shadowed: false,
  name: ref.split('.')[1], description: `About ${ref}`, mode: '', ...extra });
const listing = ({ project = [], personal = [], builtin = [] } = {}) => ({ ok: true, enabled: true,
  project: { state: 'ok', rows: project }, personal: { state: 'ok', rows: personal }, builtin: { state: 'ok', rows: builtin } });
const answering = (answer, asked = []) => ({ list: async (request) => { asked.push(request); return answer; } });
const SPECIALIST = '#subagentLaunchSpecialist';
const choose = (r, value) => { r.$(SPECIALIST).value = value; r.$(SPECIALIST).dispatchEvent(new r.dom.window.Event('change', { bubbles: true })); };

test('the request carries the picked ref, and no specialist when none is picked', async (t) => {
  const asked = [];
  const r = rig(t, { specialists: answering(listing({ project: [row('project.reviewer')] }), asked) });
  r.open();
  await r.settle(); await r.settle();
  assert.deepEqual(asked, [{ projectId: 'proj-a' }]);
  r.type(TASK, 'Check it');
  choose(r, 'project.reviewer');
  r.click(START);
  await r.settle();
  assert.deepEqual(r.calls.launch, [{ sessionId: 'chat-a', launchId: 'launch-id-1', task: 'Check it', mode: 'read', specialist: 'project.reviewer' }]);

  const none = rig(t, { specialists: answering(listing({ project: [row('project.reviewer')] })) });
  none.open();
  await none.settle(); await none.settle();
  none.type(TASK, 'Check it');
  none.click(START);
  await none.settle();
  assert.equal(Object.hasOwn(none.calls.launch[0], 'specialist'), false);
});

test('the list offers None, then ready ones by project, personal and built-in; a shared name says where it is from, and all of it is text', async (t) => {
  const r = rig(t, { specialists: answering(listing({
    project: [row('project.reviewer', { name: 'Reviewer' }), row('project.fresh', { status: 'new', applies: false })],
    personal: [row('personal.reviewer', { name: 'Reviewer', applies: false, shadowed: true }), row('personal.evil', { name: '<img src=x onerror=alert(1)>', description: '<b>bold</b> **x**' })],
    builtin: [row('builtin.explore', { name: 'Explore' }), row('builtin.plan', { name: 'Plan', status: 'off', applies: false })],
  })) });
  r.open();
  await r.settle(); await r.settle();
  const select = r.$(SPECIALIST);
  assert.deepEqual(optionValues(select), ['none', 'project.reviewer', 'personal.reviewer', 'personal.evil', 'builtin.explore']);
  assert.deepEqual([...select.options].map((option) => option.textContent),
    ['None', 'Reviewer · Project', 'Reviewer · Personal', '<img src=x onerror=alert(1)>', 'Explore']);
  assert.equal(select.getAttribute('aria-disabled'), null);
  assert.equal(r.$('#subagentLaunchSpecialistNote').textContent, "Runs with the chat's own instructions.");
  choose(r, 'personal.evil');
  assert.equal(r.$('#subagentLaunchSpecialistNote').textContent, '<b>bold</b> **x**');
  assert.equal(r.host.querySelector('img, b'), null);
  assert.equal(r.$(SPECIALIST).value, 'personal.evil', 'the pick survives the repaint');
});

test('the Specialist select is greyed with its reason when it cannot be used, and says where to add one when there is none', async (t) => {
  const cases = [
    ['off', answering({ ok: true, enabled: false, project: { rows: [] }, personal: { rows: [] }, builtin: { rows: [] } }), 'true', 'Specialists are turned off.'],
    ['disabled', answering({ ok: false, code: 'disabled' }), 'true', 'Specialists are turned off.'],
    ['refused', answering({ ok: false, code: 'failed' }), 'true', 'Specialists could not be loaded.'],
    ['rejected', { list: async () => { throw new Error('down'); } }, 'true', 'Specialists could not be loaded.'],
    ['no bridge', undefined, 'true', 'Specialists could not be loaded.'],
    ['nothing approved', answering(listing()), null, "Runs with the chat's own instructions. Add your own in Settings > Extensions."],
  ];
  for (const [label, specialists, greyed, text] of cases) {
    const r = rig(t, { specialists });
    r.open();
    await r.settle(); await r.settle();
    const select = r.$(SPECIALIST);
    assert.deepEqual(optionValues(select), ['none'], label);
    assert.equal(select.options[0].textContent, 'None', label);
    assert.equal(select.hasAttribute('disabled'), false, `${label}: still focusable`);
    assert.equal(select.getAttribute('aria-disabled'), greyed, label);
    assert.equal(r.$('#subagentLaunchSpecialistNote').textContent, text, label);
    assert.equal(select.getAttribute('aria-describedby'), 'subagentLaunchSpecialistNote', label);
  }
});

test('a specialist that only reads sets Mode to Read and greys Write; None gives it back', async (t) => {
  const r = rig(t, { specialists: answering(listing({ project: [row('project.reader', { mode: 'read' }), row('project.writer', { mode: 'write' })] })) });
  r.open();
  await r.settle(); await r.settle();
  const write = () => r.$('[data-inv-segmented="subagentLaunchMode"] [data-value="write"]');
  write().dispatchEvent(new r.dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { value: 'write' } }));
  assert.equal(write().getAttribute('aria-checked'), 'true');
  choose(r, 'project.reader');
  assert.equal(write().getAttribute('aria-disabled'), 'true');
  assert.equal(write().getAttribute('aria-checked'), 'false');
  assert.equal(r.$('#subagentLaunchModeNote').textContent, 'This specialist only reads.');
  r.type(TASK, 'x');
  choose(r, 'none');
  assert.equal(write().getAttribute('aria-disabled'), null);
  choose(r, 'project.writer');
  assert.equal(write().getAttribute('aria-disabled'), null);
});

test('a late list answer does not touch a closed page, a reopened one or another chat', async (t) => {
  const answers = [];
  const r = rig(t, { specialists: { list: () => new Promise((resolve) => answers.push(resolve)) } });
  r.open();
  await r.settle();
  r.click('[data-subagent-launch-cancel]');
  const changes = r.calls.change;
  const listMarkup = r.host.innerHTML;
  answers[0](listing({ project: [row('project.old')] }));
  await r.settle(); await r.settle();
  assert.equal(r.calls.change, changes, 'closed: nothing repaints');
  assert.equal(r.host.innerHTML, listMarkup);

  r.open();
  await r.settle();
  r.open(); // reopened: only the newest page's answer counts
  await r.settle();
  answers[1](listing({ project: [row('project.old')] }));
  await r.settle(); await r.settle();
  assert.deepEqual(optionValues(r.$(SPECIALIST)), ['none']);
  r.setSession('chat-b');
  answers[2](listing({ project: [row('project.other')] }));
  const before = r.calls.change;
  await r.settle(); await r.settle();
  assert.equal(r.calls.change, before, 'another chat: dropped');
});

test('when the chat moves to another project the pick is dropped and that project\'s list is read', async (t) => {
  const asked = [];
  const r = rig(t, { specialists: { list: async ({ projectId }) => { asked.push(projectId); return listing({ project: [row(projectId === 'proj-a' ? 'project.reviewer' : 'project.other')] }); } } });
  r.open();
  await r.settle(); await r.settle();
  r.type(TASK, 'Look.');
  choose(r, 'project.reviewer');
  r.state.sessions[0].project_id = 'proj-b';
  r.click(START);
  await r.settle(); await r.settle();
  assert.deepEqual([asked, r.calls.launch.length], [['proj-a', 'proj-b'], 0]);
  assert.deepEqual(optionValues(r.$(SPECIALIST)), ['none', 'project.other']);
  r.click(START);
  await r.settle();
  assert.equal(r.calls.launch[0].specialist, undefined);
  assert.equal(r.calls.launch[0].task, 'Look.');
});

test('the list arriving while the owner types keeps the text and the caret, and a shared-folder yes keeps the pick', async (t) => {
  const answers = [];
  const r = rig(t, { specialists: { list: () => new Promise((resolve) => answers.push(resolve)) },
    replies: [{ ok: false, reason: 'confirm_shared', folder: 'D:\\x' }, { ok: true, helperSessionId: 'h', workId: 'w' }], confirm: async () => true });
  r.open();
  await r.settle();
  r.type(TASK, 'half typed');
  r.$(TASK).setSelectionRange(4, 4);
  answers[0](listing({ project: [row('project.writer', { mode: 'write' })] }));
  await r.settle(); await r.settle();
  assert.equal(r.$(TASK).value, 'half typed');
  assert.equal(r.doc.activeElement, r.$(TASK));
  assert.deepEqual([r.$(TASK).selectionStart, r.$(TASK).selectionEnd], [4, 4]);
  choose(r, 'project.writer');
  r.$('[data-value="write"]').dispatchEvent(new r.dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { value: 'write' } }));
  r.click(START);
  for (let i = 0; i < 4; i += 1) await r.settle();
  assert.deepEqual(r.calls.launch.map((call) => [call.mode, call.specialist, call.confirmedShared === true]),
    [['write', 'project.writer', false], ['write', 'project.writer', true]]);
});
// Row 257 Wave 6: start with a copy of the chat.
const COPY = '#subagentLaunchCopy';
const copyState = (r) => [r.$(COPY).checked, r.$(COPY).getAttribute('aria-disabled'), r.$(`#${r.$(COPY).getAttribute('aria-describedby')}`).textContent];
const start = async (r) => { r.type(TASK, 'Look'); r.click(START); await r.settle(); return r.calls.launch.at(-1); };
test('Start with a copy of this chat is off on a fresh page and sends fork only when ticked', async (t) => {
  const r = rig(t);
  r.open(); assert.deepEqual([r.$(COPY).closest('label').textContent, ...copyState(r)], ['Start with a copy of this chat', false, null, 'It starts with only the task.']);
  assert.equal('fork' in await start(r), false);
  r.open(); r.type(TASK, 'Typed first'); r.$(COPY).focus(); r.click(COPY);
  assert.deepEqual(copyState(r), [true, null, "It gets this chat's messages up to now. Later messages are not shared."]);
  assert.deepEqual([r.doc.activeElement.id, r.$(TASK).value], ['subagentLaunchCopy', 'Typed first'], 'the repaint keeps focus and text');
  assert.equal((await start(r)).fork, true);
});
test('the box is greyed with its reason while copying is off or the specialist always copies, and fork is not sent', async (t) => {
  const off = rig(t);
  off.state.features.featureFlags = { subagent_context_fork: false };
  off.open(); off.click(COPY);
  assert.deepEqual([off.$(COPY).disabled, ...copyState(off)], [false, false, 'true', 'Copying the chat is turned off.']);
  assert.equal('fork' in await start(off), false);
  const r = rig(t, { specialists: answering(listing({ personal: [row('personal.copier', { copiesChat: true })] })) });
  r.open(); await r.settle(); choose(r, 'personal.copier'); r.click(COPY);
  assert.deepEqual(copyState(r), [true, 'true', 'This specialist always starts with a copy of this chat.']);
  choose(r, 'none');
  assert.deepEqual(copyState(r), [false, null, 'It starts with only the task.'], 'its tick was never the owner\'s');
  choose(r, 'personal.copier');
  const sent = await start(r);
  assert.deepEqual([sent.specialist, 'fork' in sent], ['personal.copier', false]);
  assert.deepEqual(['fork_unavailable', 'specialist_copy'].map(launcherModule.errorCopy), ['Copying the chat is turned off.', 'That specialist needs a copy of the chat, and that is turned off.']);
});
