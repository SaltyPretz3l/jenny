// new-test-file: new surface, the Model roles block (row 194, C6)
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { mountModelRoles } = require('../renderer/shell/renderer-settings-lazy-renderers.js');
const inventory = {
  settingsField: require('../renderer/inventory/settings-field'),
  selectField: require('../renderer/inventory/select-field'),
  actionButton: require('../renderer/inventory/action-button'),
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const MODELS = [
  { id: 'qwen3:27b', engine_type: 'ollama', parameter_size: '27.8B' },
  { id: 'qwen3:8b', engine_type: 'ollama', parameter_size: '8.2B' },
  { id: 'lfm3:2b', engine_type: 'ollama', parameter_size: '2.6B' },
  { id: 'gpt-6', engine_type: 'chatgpt' },
];
const CATALOGS = {
  chatgpt: { available: true, models: [{ id: 'astra', label: 'Astra' }, { id: 'luna', label: 'Luna' }] },
  'codex-cli': { available: true, models: [] },
};

function harness({ snapshot = {}, preferred = 'qwen3:27b', loaded = 'qwen3:27b', routing = {}, catalogs = CATALOGS, store: withStore = true, sessions = [], features: extraFeatures = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><button id="settingsNav-tools"></button>'
    + '<section class="settings-card" data-settings-section="models"><div class="settings-group" id="library"></div>'
    + '<div class="settings-group"><h4 id="modelServicesHeading">Engines and providers</h4></div></section></body>', { url: 'http://localhost/' });
  const snap = { status: 'ready', session_id: 'p', model: '', check_model: '', ...snapshot };
  let listener = null;
  const storeCalls = [];
  const store = {
    answer: { ok: true },
    getSnapshot: () => ({ ...snap }),
    subscribe: (fn) => { listener = fn; return () => { listener = null; }; },
    async setModels(patch) { storeCalls.push(patch); return store.answer; },
  };
  const state = {
    modelList: { data: MODELS, active_model: loaded }, status: { model: loaded }, sessions,
    offline: { preferredLocalModel: preferred },
    features: { subagentModelCatalogs: catalogs, subagentRouting: { chatgpt: { defaultModel: '' }, ...routing }, ...extraFeatures },
  };
  const offlineCalls = [];
  const featureCalls = [];
  const bridge = { refuse: false };
  const windowRef = {
    document: dom.window.document, inventory, scriptLoaderUtils: null,
    jennyShell: {
      offline: { async updateSettings(patch) { offlineCalls.push(patch); return bridge.refuse ? { preferredLocalModel: preferred } : patch; } },
      features: {
        async updateSettings(patch) {
          featureCalls.push(patch);
          if (patch.localSubagentEngine) {
            const f = state.features;
            const sent = patch.localSubagentEngine;
            return { localSubagentEngine: bridge.refuse ? (f.localSubagentEngine || { engine: '', model: '' }) : { engine: sent.engine, model: sent.model || '' },
              localSubagentEngineStatus: bridge.status || f.localSubagentEngineStatus, localSubagentEngineModels: f.localSubagentEngineModels, subagentRouting: f.subagentRouting };
          }
          if (bridge.refuse) return { subagentRouting: { chatgpt: { defaultModel: '' } } };
          return { subagentRouting: { chatgpt: { defaultModel: patch.subagentRouting.chatgpt.defaultModel } }, subagentModelCatalogs: catalogs };
        },
      },
    },
  };
  let defaultChanges = 0;
  const options = { windowRef, documentRef: dom.window.document, state, store: withStore ? store : null, onDefaultChange: () => { defaultChanges += 1; } };
  return {
    dom, snap, state, store, bridge, offlineCalls, featureCalls, storeCalls, options,
    defaultChanges: () => defaultChanges,
    mount: () => mountModelRoles(options),
    emit: () => listener && listener(),
    q: (selector) => dom.window.document.querySelector(selector),
    select: (id) => dom.window.document.getElementById(`${id}Select`),
    line: (id) => dom.window.document.getElementById(`${id}Effective`),
    async change(select, value) {
      select.value = value;
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      await settle();
      await settle();
    },
    cleanup() { dom.window.close(); },
  };
}
const values = (select) => Array.from(select.options, (option) => option.value);
const optionOf = (select, value) => Array.from(select.options).find((option) => option.value === value);
const titles = (h) => Array.from(h.dom.window.document.querySelectorAll('#modelRolesList .settings-field-title'), (el) => el.textContent);

test('the block is one ordinary group placed before Engines and providers, with its heading focusable', async (t) => {
  const h = harness();
  t.after(() => h.cleanup());
  assert.ok(await h.mount());
  const group = h.q('#modelRolesGroup');
  assert.ok(group);
  assert.equal(group.nextElementSibling.querySelector('#modelServicesHeading') !== null, true, 'directly before Engines and providers');
  const heading = h.q('#modelRolesHeading');
  assert.equal(heading.textContent, 'Model roles');
  assert.equal(heading.getAttribute('tabindex'), '-1');
  assert.equal(group.getAttribute('aria-labelledby'), 'modelRolesHeading');
  await h.mount();
  assert.equal(h.dom.window.document.querySelectorAll('#modelRolesGroup').length, 1, 'mounting again keeps one group');
});

test('the four row kinds, in order, with a row per provider that has routing', async (t) => {
  const h = harness();
  t.after(() => h.cleanup());
  await h.mount();
  assert.deepEqual(titles(h), ['New chats', "Jenny's own chat", 'Scheduled checks', 'Helpers under ChatGPT chats', 'Local helper']);
  assert.match(h.q('#modelRoleDefaultHelp').textContent, /Always a model on this PC\.$/);
  assert.match(h.q('#modelRoleCheckHelp').textContent, /Models under 7B can't run checks/);
  assert.equal(h.q('#modelRoleHelper-chatgptHelp').textContent, 'The model that ChatGPT chats hand side work to.');
  assert.equal(h.select('modelRoleDefault').getAttribute('aria-describedby'), 'modelRoleDefaultHelp');
  assert.equal(h.dom.window.document.querySelectorAll('#modelRolesList select').length, 5);
});

test('New chats lists local models only with no group labels; the other lists group On this PC then Cloud', async (t) => {
  const h = harness();
  t.after(() => h.cleanup());
  await h.mount();
  const fresh = h.select('modelRoleDefault');
  assert.deepEqual(values(fresh), ['qwen3:27b', 'qwen3:8b', 'lfm3:2b']);
  assert.equal(fresh.querySelectorAll('optgroup').length, 0);
  assert.equal(fresh.value, 'qwen3:27b');
  const jenny = h.select('modelRoleJenny');
  assert.deepEqual(values(jenny), ['', 'qwen3:27b', 'qwen3:8b', 'lfm3:2b', 'gpt-6']);
  assert.equal(jenny.options[0].textContent, "Follow the chat's picker");
  assert.deepEqual(Array.from(jenny.querySelectorAll('optgroup'), (group) => [group.label, group.children.length]),
    [['On this PC', 3], ['Cloud · leaves this PC', 1]]);
  const check = h.select('modelRoleCheck');
  assert.equal(check.options[0].textContent, "Same as Jenny's model");
  assert.equal(optionOf(check, 'lfm3:2b').textContent, 'lfm3:2b · under 7B, too small for checks');
  assert.equal(optionOf(check, 'lfm3:2b').disabled, true);
  assert.equal(optionOf(check, 'qwen3:8b').disabled, false);
  assert.equal(optionOf(check, 'gpt-6').disabled, false);
  const helper = h.select('modelRoleHelper-chatgpt');
  assert.deepEqual(values(helper), ['', 'astra', 'luna', 'local']);
  assert.deepEqual(Array.from(helper.querySelectorAll('optgroup'), (group) => group.label), ['Cloud · leaves this PC', 'On this PC']);
  assert.equal(helper.options[0].textContent, 'Same model as the chat');
  assert.equal(optionOf(helper, 'astra').textContent, 'Astra');
});

test('the line under each row says what runs, and the helper row links to Tools', async (t) => {
  const h = harness();
  t.after(() => h.cleanup());
  await h.mount();
  assert.equal(h.line('modelRoleDefault').textContent, 'qwen3:27b is loaded now.');
  assert.equal(h.line('modelRoleJenny').textContent, 'Now: qwen3:27b, your default.');
  assert.equal(h.line('modelRoleCheck').textContent, 'Checks run on qwen3:27b.');
  assert.equal(h.line('modelRoleCheck').querySelector('strong').textContent, 'qwen3:27b');
  const helperLine = h.line('modelRoleHelper-chatgpt');
  assert.equal(helperLine.textContent, 'Side work runs on the chat’s own model. Limits are in Tools › Subagents.');
  assert.equal(helperLine.querySelector('strong').textContent, 'the chat’s own model');
  assert.equal(helperLine.querySelector('[data-open-settings-section="tools"]').textContent, 'Tools › Subagents');
  let opened = 0;
  h.dom.window.document.getElementById('settingsNav-tools').addEventListener('click', () => { opened += 1; });
  helperLine.querySelector('[data-open-settings-section]').click();
  assert.equal(opened, 1);
  h.state.status.model = 'lfm3:2b';
  h.snap.model = 'gpt-6';
  h.snap.check_model = 'lfm3:2b';
  h.emit();
  assert.equal(h.line('modelRoleDefault').textContent, 'Default chats use lfm3:2b while it stays loaded.', 'owner 2026-12-04: the loaded local model carries Default chats');
  assert.equal(h.line('modelRoleJenny').textContent, 'Every Jenny chat turn runs on gpt-6.');
  assert.equal(h.line('modelRoleCheck').textContent, 'Checks will wait: lfm3:2b is under 7B. Pick a bigger model here or above.');
  assert.ok(h.line('modelRoleCheck').classList.contains('settings-field-effective--warn'));
});

test('the first sentence counts the roles that use a cloud model: none, one, two', async (t) => {
  const none = harness({ catalogs: { chatgpt: { models: [] } }, routing: {} });
  t.after(() => none.cleanup());
  await none.mount();
  assert.deepEqual(titles(none), ['New chats', "Jenny's own chat", 'Scheduled checks', 'Local helper']);
  const summary = (h) => h.q('#modelRolesSummary').textContent;
  assert.equal(summary(none), 'Every model Jenny may load or call on her own. None of these uses a cloud model.');
  assert.ok(none.q('#modelRolesSummary').classList.contains('model-roles-summary'));
  const one = harness();
  t.after(() => one.cleanup());
  await one.mount();
  assert.equal(summary(one), 'Every model Jenny may load or call on her own. 1 of these uses a cloud model: Helpers under ChatGPT chats.');
  const two = harness({ snapshot: { model: 'gpt-6' } });
  t.after(() => two.cleanup());
  await two.mount();
  assert.equal(summary(two), "Every model Jenny may load or call on her own. 3 of these use a cloud model: Jenny's own chat, Scheduled checks, Helpers under ChatGPT chats.");
  const checksOnly = harness({ snapshot: { check_model: 'gpt-6' }, catalogs: { chatgpt: { models: [] } } });
  t.after(() => checksOnly.cleanup());
  await checksOnly.mount();
  assert.equal(summary(checksOnly), 'Every model Jenny may load or call on her own. 1 of these uses a cloud model: Scheduled checks.');
});

test('New chats saves the default through offline settings and tells the Library; Set as default shows here at once', async (t) => {
  const h = harness();
  t.after(() => h.cleanup());
  await h.mount();
  await h.change(h.select('modelRoleDefault'), 'qwen3:8b');
  assert.deepEqual(h.offlineCalls, [{ preferredLocalModel: 'qwen3:8b' }]);
  assert.equal(h.state.offline.preferredLocalModel, 'qwen3:8b');
  assert.equal(h.defaultChanges(), 1);
  assert.equal(h.line('modelRoleDefault').textContent, 'Default chats use qwen3:27b while it stays loaded.');
  assert.equal(h.line('modelRoleJenny').textContent, 'Now: qwen3:27b, the model loaded on this PC.', 'the loaded model is not called the default');
  h.state.status.model = '';
  h.state.modelList.active_model = '';
  h.emit();
  assert.equal(h.line('modelRoleDefault').textContent, 'Jenny loads qwen3:8b with the next message in a Default chat.', 'nothing loaded: the default loads');
  h.state.offline.preferredLocalModel = 'lfm3:2b';
  await h.mount();
  assert.equal(h.select('modelRoleDefault').value, 'lfm3:2b', 'the Library wrote the default: this row follows');
});

test('Jenny and checks save through the chat store; Helper saves only the default model through features', async (t) => {
  const h = harness();
  t.after(() => h.cleanup());
  await h.mount();
  await h.change(h.select('modelRoleJenny'), 'gpt-6');
  await h.change(h.select('modelRoleCheck'), 'qwen3:8b');
  await h.change(h.select('modelRoleCheck'), '');
  assert.deepEqual(h.storeCalls, [{ model: 'gpt-6' }, { check_model: 'qwen3:8b' }, { check_model: '' }]);
  await h.change(h.select('modelRoleHelper-chatgpt'), 'luna');
  assert.deepEqual(h.featureCalls, [{ subagentRouting: { chatgpt: { defaultModel: 'luna' } } }]);
  assert.equal(h.state.features.subagentRouting.chatgpt.defaultModel, 'luna');
  assert.equal(h.select('modelRoleHelper-chatgpt').value, 'luna');
  assert.equal(h.dom.window.document.querySelector('.settings-field-error:not([hidden])'), null);
});

test('a refused save restores the earlier value and says so in that row only', async (t) => {
  const h = harness({ snapshot: { check_model: 'qwen3:8b' } });
  t.after(() => h.cleanup());
  await h.mount();
  h.store.answer = { ok: false, reason: 'invalid_request' };
  await h.change(h.select('modelRoleCheck'), 'qwen3:27b');
  assert.equal(h.select('modelRoleCheck').value, 'qwen3:8b');
  const row = h.q('[data-settings-field="modelRoleCheckRow"]');
  assert.equal(row.querySelector('.settings-field-error').textContent, 'Could not save this choice. Try again.');
  assert.doesNotMatch(row.textContent, /invalid_request/);
  assert.equal(h.q('[data-settings-field="modelRoleJennyRow"] .settings-field-error').hidden, true);
  h.store.answer = { ok: true };
  await h.change(h.select('modelRoleCheck'), 'qwen3:27b');
  assert.equal(row.querySelector('.settings-field-error').hidden, true, 'a good write clears it');
  h.bridge.refuse = true;
  await h.change(h.select('modelRoleDefault'), 'qwen3:8b');
  assert.equal(h.select('modelRoleDefault').value, 'qwen3:27b');
  assert.equal(h.state.offline.preferredLocalModel, 'qwen3:27b');
  assert.equal(h.defaultChanges(), 0);
  await h.change(h.select('modelRoleHelper-chatgpt'), 'astra');
  assert.equal(h.select('modelRoleHelper-chatgpt').value, '');
  assert.equal(h.q('[data-settings-field="modelRoleHelper-chatgptRow"] .settings-field-error').hidden, false);
});

test('with the Jenny chat unavailable its two rows are disabled with the reason; the others stay editable', async (t) => {
  const h = harness({ snapshot: { status: 'unavailable' } });
  t.after(() => h.cleanup());
  await h.mount();
  for (const id of ['modelRoleJenny', 'modelRoleCheck']) {
    assert.equal(h.select(id).disabled, true, id);
    assert.equal(h.line(id).textContent, 'Available when the Jenny chat is on.');
  }
  assert.equal(h.select('modelRoleDefault').disabled, false);
  assert.equal(h.select('modelRoleHelper-chatgpt').disabled, false);
});

test('with Subagents off the helper row stays, disabled, with the reason', async (t) => {
  const h = harness();
  t.after(() => h.cleanup());
  h.state.features.tools = { subagents: false };
  await h.mount();
  assert.equal(h.select('modelRoleHelper-chatgpt').disabled, true);
  assert.equal(h.line('modelRoleHelper-chatgpt').textContent, 'Subagents are off in Tools, so helpers do not run.');
});

test('a saved model missing from the list stays as an option so a row never shows the wrong value', async (t) => {
  const h = harness({ preferred: 'old:70b', snapshot: { model: 'old:70b' }, routing: { chatgpt: { defaultModel: 'gone' } } });
  t.after(() => h.cleanup());
  await h.mount();
  assert.equal(h.select('modelRoleDefault').value, 'old:70b');
  assert.equal(h.select('modelRoleJenny').value, 'old:70b');
  assert.equal(h.select('modelRoleHelper-chatgpt').value, 'gone');
});

test('with no model chosen New chats shows a disabled placeholder, and no store leaves the other rows disabled', async (t) => {
  const h = harness({ preferred: '', loaded: '', store: false });
  t.after(() => h.cleanup());
  await h.mount();
  assert.equal(h.select('modelRoleDefault').value, '');
  assert.equal(h.select('modelRoleDefault').options[0].textContent, 'No model chosen');
  assert.equal(h.select('modelRoleDefault').options[0].disabled, true);
  assert.equal(h.line('modelRoleDefault').textContent, '');
  assert.equal(h.select('modelRoleJenny').disabled, true);
});

// Row 201 C1 / OD-1: team models are a third source class; no local-only role offers one.
const TEAM_MODEL = { id: 'team/team_alpha1/qwen3:70b', engine_type: 'openai-compatible', team_id: 'team_alpha1', team_name: 'Alpha crew' };

test('no role offers a team model, and the summary stays true', async (t) => {
  const plain = harness();
  t.after(() => plain.cleanup());
  await plain.mount();
  const h = harness();
  t.after(() => h.cleanup());
  h.state.modelList.data = [...MODELS, TEAM_MODEL];
  await h.mount();
  for (const id of ['modelRoleDefault', 'modelRoleJenny', 'modelRoleCheck']) {
    assert.deepEqual(values(h.select(id)).filter((value) => value.startsWith('team/')), [], id);
  }
  assert.equal(h.q('#modelRolesSummary').textContent, plain.q('#modelRolesSummary').textContent, 'a listed team model changes nothing in the summary');
  assert.doesNotMatch(h.q('#modelRolesSummary').textContent, /team model/);
});

test('a team id saved in a local-only role is ignored for New chats and checks, shown disabled, and named in the summary', async (t) => {
  const h = harness({ preferred: TEAM_MODEL.id, loaded: 'qwen3:27b', snapshot: { model: TEAM_MODEL.id } });
  t.after(() => h.cleanup());
  h.state.modelList.data = [...MODELS, TEAM_MODEL];
  await h.mount();
  assert.equal(h.select('modelRoleDefault').value, 'qwen3:27b', 'a saved team default reads as unset');
  assert.equal(values(h.select('modelRoleDefault')).includes(TEAM_MODEL.id), false);
  const jenny = optionOf(h.select('modelRoleJenny'), TEAM_MODEL.id);
  assert.equal(jenny.disabled, true);
  assert.equal(jenny.textContent, 'qwen3:70b', 'the formatted name, not team/<teamId>/<modelId>');
  assert.match(h.line('modelRoleCheck').textContent, /^Checks run on qwen3:27b\./, 'a team pin is skipped for the check model');
  assert.match(h.q('#modelRolesSummary').textContent, /Jenny's own chat runs on a team model/);
});

// Row 179 P5 (C4, C5): the Local helper role and its choice in each helper list.
const LOCAL_MODELS = {
  ninfer: [{ model: 'qwen3:8b', label: 'Qwen3 8B', eligible: true, reason: '' }, { model: 'big:70b', label: 'Big 70B', eligible: false, reason: 'cannot_run' }],
  'llama-server': [{ model: 'gemma:4b', label: 'Gemma 4B', eligible: true, reason: '' }],
};
const localFeatures = (status = {}, saved = { engine: '', model: '' }, models = LOCAL_MODELS) => ({
  localSubagentEngine: saved,
  localSubagentEngineStatus: { applies: true, ready: false, reason: 'not_picked', engine: saved.engine, model: saved.model, provider: '', ...status },
  localSubagentEngineModels: models,
});
const row = (h, id) => h.q(`[data-settings-field="${id}Row"]`);
const dotTone = (h, id) => h.line(id).querySelector('.settings-page-status-dot.mp-dot')?.getAttribute('data-tone');
const withLocal = (status, saved, extra = {}) => ({ features: { ...localFeatures(status, saved), ...extra } });

test('the Local helper row exists after the helper rows, with None then one group per engine', async (t) => {
  const h = harness(withLocal());
  t.after(() => h.cleanup());
  await h.mount();
  assert.ok(row(h, 'modelRoleLocalHelper'));
  assert.equal(row(h, 'modelRoleLocalHelper').querySelector('select').dataset.modelRole, 'localHelper');
  assert.equal(titles(h).at(-1), 'Local helper');
  assert.equal(h.q('#modelRoleLocalHelperHelp').textContent, 'A model on this PC that cloud chats can hand read-only side work to. It reads on this PC; its results go back to the cloud chat.');
  const select = h.select('modelRoleLocalHelper');
  assert.equal(select.disabled, false);
  assert.deepEqual(values(select), ['', 'ninfer|qwen3:8b', 'ninfer|big:70b', 'llama-server|gemma:4b']);
  assert.equal(select.options[0].textContent, 'None');
  assert.deepEqual(Array.from(select.querySelectorAll('optgroup'), (group) => [group.label, group.children.length]), [['NInfer', 2], ['llama-server', 1]]);
  assert.equal(optionOf(select, 'ninfer|qwen3:8b').textContent, 'Qwen3 8B');
  assert.equal(optionOf(select, 'ninfer|big:70b').textContent, 'Big 70B · NInfer can’t run this model');
  assert.equal(optionOf(select, 'ninfer|big:70b').disabled, true);
  assert.equal(optionOf(select, 'ninfer|qwen3:8b').disabled, false);
  assert.equal(h.line('modelRoleLocalHelper').textContent, '', 'nothing picked: no line');
});

test('a group with no models is left out, and an engine that cannot run a model says so by name', async (t) => {
  const h = harness(withLocal({}, undefined, { localSubagentEngineModels: { ninfer: [], 'llama-server': [{ model: 'x.gguf', label: 'X', eligible: false, reason: 'cannot_run' }, { model: 'y.gguf', label: 'Y', eligible: true, reason: '' }] } }));
  t.after(() => h.cleanup());
  await h.mount();
  const select = h.select('modelRoleLocalHelper');
  assert.deepEqual(Array.from(select.querySelectorAll('optgroup'), (group) => group.label), ['llama-server']);
  assert.equal(optionOf(select, 'llama-server|x.gguf').textContent, 'X · llama-server can’t run this model');
  const pin = harness(withLocal({}, undefined, { localSubagentEngineModels: { ninfer: [{ model: 'p', label: 'P', eligible: false, reason: 'not_downloaded' }], 'llama-server': LOCAL_MODELS['llama-server'] } }));
  t.after(() => pin.cleanup());
  await pin.mount();
  const greyed = optionOf(pin.select('modelRoleLocalHelper'), 'ninfer|p');
  assert.deepEqual([greyed.textContent, greyed.disabled], ['P · not downloaded', true]);
});

test('a saved pick that no list holds is appended last, disabled and selected', async (t) => {
  const h = harness(withLocal({ reason: 'model_unavailable', ready: false }, { engine: 'ninfer', model: 'old:13b' }));
  t.after(() => h.cleanup());
  await h.mount();
  const select = h.select('modelRoleLocalHelper');
  assert.equal(values(select).at(-1), 'ninfer|old:13b');
  assert.equal(select.value, 'ninfer|old:13b');
  const last = optionOf(select, 'ninfer|old:13b');
  assert.equal(last.textContent, 'old:13b · not on this PC');
  assert.equal(last.disabled, true);
  assert.equal(last.parentElement, select, 'after the groups, not inside one');
});

test('each reason that disables the Local helper, in the order decide() checks them', async (t) => {
  const reasonOf = (h) => h.q('#modelRoleLocalHelperHelp').textContent;
  const tagOf = (h) => row(h, 'modelRoleLocalHelper').querySelector('.settings-field-tag');
  const flag = harness(withLocal({ applies: false, reason: 'flag_off' }));
  t.after(() => flag.cleanup());
  flag.state.features.tools = { subagents: false }; // a lower rule never wins over the start-up switch
  await flag.mount();
  assert.equal(flag.select('modelRoleLocalHelper').disabled, true);
  assert.match(reasonOf(flag), /^Switched off for this PC by a start-up setting\./);
  assert.equal(tagOf(flag).textContent, 'Managed');
  assert.equal(tagOf(flag).getAttribute('data-tone'), 'managed');
  assert.equal(flag.line('modelRoleLocalHelper').textContent, '');
  const hosted = harness(withLocal({ reason: 'hosted' }));
  t.after(() => hosted.cleanup());
  await hosted.mount();
  assert.equal(hosted.select('modelRoleLocalHelper').disabled, true);
  assert.match(reasonOf(hosted), /^Not available on a PC that hosts a team\./);
  assert.equal(tagOf(hosted), null);
  const forced = harness(withLocal({ reason: 'forced_local' }));
  t.after(() => forced.cleanup());
  forced.state.features.tools = { subagents: false };
  await forced.mount();
  assert.match(reasonOf(forced), /^Force local inference is on, so no cloud model runs the chat\. Turn it off to use this\./);
  const off = harness(withLocal({ reason: 'not_picked' }));
  t.after(() => off.cleanup());
  off.state.features.tools = { subagents: false };
  await off.mount();
  assert.equal(off.select('modelRoleLocalHelper').disabled, true);
  assert.match(reasonOf(off), /^Turn on "Delegated research" in Tools to use this\./);
  for (const [why, text] of [['cannot_run', 'No model on this PC runs on NInfer or llama-server. Add one in Models to use this.'], ['not_downloaded', 'Big is not downloaded. Download it in Models to use this.']]) {
    const empty = harness(withLocal({ reason: 'not_picked' }, undefined, { localSubagentEngineModels: { ninfer: [{ model: 'big:70b', label: 'Big', eligible: false, reason: why }], 'llama-server': [] } }));
    t.after(() => empty.cleanup());
    await empty.mount();
    assert.equal(empty.select('modelRoleLocalHelper').disabled, true);
    assert.ok(reasonOf(empty).startsWith(text) && reasonOf(empty).includes('A model on this PC that cloud chats can hand'), 'the reason, then the help for screen readers');
  }
  const picked = harness(withLocal({ reason: 'stopped' }, { engine: 'ninfer', model: 'big:70b' }, { localSubagentEngineModels: { ninfer: [{ model: 'big:70b', label: 'Big', eligible: false, reason: 'cannot_run' }], 'llama-server': [] } }));
  t.after(() => picked.cleanup());
  await picked.mount();
  assert.equal(picked.select('modelRoleLocalHelper').disabled, false, 'a saved pick keeps the row usable so it can be changed to None');
});

test('the Local helper line: its dot tone and sentence for each state', async (t) => {
  const saved = { engine: 'ninfer', model: 'qwen3:8b' };
  const cases = [
    [{ reason: '', ready: true, provider: 'Anthropic' }, 'ready', 'Ready on NInfer. Its results are sent to Anthropic, the chat’s provider.'],
    [{ reason: '', ready: true }, 'ready', 'Ready on NInfer.'],
    [{ reason: 'starting' }, 'busy', 'Starting on NInfer. It stays in graphics memory while a cloud model runs the chat.'],
    [{ reason: 'primary_local' }, 'off', 'Starts on NInfer when a cloud model runs the chat. Now the chat runs on this PC.'],
    [{ reason: 'team' }, 'off', 'Not used while a team model runs the chat.'],
    [{ reason: 'stopped' }, 'off', 'Stopped. It starts again with the next cloud model load.'],
    [{ reason: 'other_model' }, 'off', 'Stopped. It starts again with the next cloud model load.'],
    [{ reason: 'crashed' }, 'failed', 'Stopped unexpectedly. It starts again with the next cloud model load.'],
    [{ reason: 'model_unavailable', model: 'qwen3:8b' }, 'failed', 'qwen3:8b is no longer on this PC. Work for the local helper fails until you pick another model or None.'],
  ];
  for (const [status, tone, text] of cases) {
    const h = harness(withLocal(status, saved));
    t.after(() => h.cleanup());
    await h.mount();
    assert.equal(h.line('modelRoleLocalHelper').textContent, text, status.reason);
    assert.equal(dotTone(h, 'modelRoleLocalHelper'), tone, status.reason);
    assert.equal(h.line('modelRoleLocalHelper').querySelector('.mp-dot').getAttribute('aria-hidden'), 'true');
    assert.equal(h.line('modelRoleLocalHelper').getAttribute('data-tone'), status.reason === 'model_unavailable' ? 'failed' : null, status.reason);
  }
  const unpicked = harness(withLocal({ reason: 'primary_local' }));
  t.after(() => unpicked.cleanup());
  await unpicked.mount();
  assert.equal(unpicked.line('modelRoleLocalHelper')?.textContent || '', '', 'nothing picked: no sentence with an engine missing from it');
  const none = harness(withLocal({ reason: 'not_picked' }));
  t.after(() => none.cleanup());
  await none.mount();
  assert.equal(none.line('modelRoleLocalHelper').innerHTML, '');
  const evil = harness(withLocal({ reason: '', ready: true, provider: '<img src=x onerror=1>' }, saved));
  t.after(() => evil.cleanup());
  await evil.mount();
  assert.equal(evil.line('modelRoleLocalHelper').querySelector('img'), null, 'a provider name is escaped');
});

test('picking a model and None save the exact patch, and the payload fills the block', async (t) => {
  const h = harness(withLocal({ reason: 'not_picked' }));
  t.after(() => h.cleanup());
  await h.mount();
  h.bridge.status = { reason: 'starting' }; // a reply older than a push already applied: its status is not taken
  await h.change(h.select('modelRoleLocalHelper'), 'llama-server|gemma:4b');
  assert.equal(h.state.features.localSubagentEngineStatus.reason, 'not_picked');
  assert.deepEqual(h.featureCalls, [{ localSubagentEngine: { engine: 'llama-server', model: 'gemma:4b' } }]);
  assert.deepEqual(h.state.features.localSubagentEngine, { engine: 'llama-server', model: 'gemma:4b' });
  assert.equal(h.select('modelRoleLocalHelper').value, 'llama-server|gemma:4b');
  assert.equal(h.q('[data-settings-field="modelRoleLocalHelperRow"] .settings-field-error').hidden, true);
  await h.change(h.select('modelRoleLocalHelper'), '');
  assert.deepEqual(h.featureCalls[1], { localSubagentEngine: { engine: '' } });
  assert.equal(h.select('modelRoleLocalHelper').value, '');
  const bar = harness(withLocal({ reason: 'not_picked' }, undefined, { localSubagentEngineModels: { ninfer: [{ model: 'a|b', label: 'AB', eligible: true, reason: '' }], 'llama-server': [] } }));
  t.after(() => bar.cleanup());
  await bar.mount();
  await bar.change(bar.select('modelRoleLocalHelper'), 'ninfer|a|b');
  assert.deepEqual(bar.featureCalls, [{ localSubagentEngine: { engine: 'ninfer', model: 'a|b' } }], 'split on the first bar only');
});

test('a refused Local helper save restores the old value and shows the error line', async (t) => {
  const h = harness(withLocal({ reason: 'stopped' }, { engine: 'ninfer', model: 'qwen3:8b' }));
  t.after(() => h.cleanup());
  await h.mount();
  h.bridge.refuse = true;
  await h.change(h.select('modelRoleLocalHelper'), 'llama-server|gemma:4b');
  assert.equal(h.select('modelRoleLocalHelper').value, 'ninfer|qwen3:8b');
  assert.deepEqual(h.state.features.localSubagentEngine, { engine: 'ninfer', model: 'qwen3:8b' });
  assert.equal(row(h, 'modelRoleLocalHelper').querySelector('.settings-field-error').textContent, 'Could not save this choice. Try again.');
  assert.equal(row(h, 'modelRoleLocalHelper').querySelector('.settings-field-error').hidden, false);
});

test('a helper row offers the local helper under On this PC, and saving it uses the routing patch', async (t) => {
  const h = harness(withLocal({ reason: 'stopped' }, { engine: 'ninfer', model: 'qwen3:8b' }));
  t.after(() => h.cleanup());
  await h.mount();
  const helper = h.select('modelRoleHelper-chatgpt');
  assert.deepEqual(Array.from(helper.querySelectorAll('optgroup'), (group) => [group.label, Array.from(group.children, (o) => o.value)]),
    [['Cloud · leaves this PC', ['astra', 'luna']], ['On this PC', ['local']]]);
  assert.equal(optionOf(helper, 'local').textContent, 'Local helper · Qwen3 8B');
  assert.equal(optionOf(helper, 'local').disabled, false);
  await h.change(helper, 'local');
  assert.deepEqual(h.featureCalls, [{ subagentRouting: { chatgpt: { defaultModel: 'local' } } }]);
  assert.equal(h.state.features.subagentRouting.chatgpt.defaultModel, 'local');
  assert.equal(h.select('modelRoleHelper-chatgpt').value, 'local');
});

test('the local option is disabled with nothing picked or with the helper row disabled; a saved local stays selected', async (t) => {
  const none = harness(withLocal({ reason: 'not_picked' }));
  t.after(() => none.cleanup());
  await none.mount();
  assert.equal(optionOf(none.select('modelRoleHelper-chatgpt'), 'local').textContent, 'Local helper · none picked');
  assert.equal(optionOf(none.select('modelRoleHelper-chatgpt'), 'local').disabled, true);
  const hosted = harness(withLocal({ reason: 'hosted' }, { engine: 'ninfer', model: 'qwen3:8b' }));
  t.after(() => hosted.cleanup());
  await hosted.mount();
  assert.equal(optionOf(hosted.select('modelRoleHelper-chatgpt'), 'local').disabled, true, 'the helper row is disabled');
  const gone = harness({ ...withLocal({ reason: 'model_unavailable' }, { engine: 'ninfer', model: 'old:13b' }), routing: { chatgpt: { defaultModel: 'local' } } });
  t.after(() => gone.cleanup());
  await gone.mount();
  const select = gone.select('modelRoleHelper-chatgpt');
  assert.equal(optionOf(select, 'local').disabled, true);
  assert.equal(select.value, 'local');
  assert.equal(optionOf(select, 'local').textContent, 'Local helper · old:13b');
});

test('the line under a helper row names what runs: the local helper, a catalog model, or the chat\'s own model', async (t) => {
  const local = harness({ ...withLocal({ reason: 'stopped' }, { engine: 'ninfer', model: 'qwen3:8b' }), routing: { chatgpt: { defaultModel: 'local' } } });
  t.after(() => local.cleanup());
  await local.mount();
  const line = local.line('modelRoleHelper-chatgpt');
  assert.equal(line.textContent, 'Side work runs on Qwen3 8B on this PC. Limits are in Tools › Subagents.');
  assert.equal(line.querySelector('strong').textContent, 'Qwen3 8B on this PC');
  assert.equal(line.querySelector('[data-open-settings-section="tools"]').textContent, 'Tools › Subagents');
  assert.equal(line.classList.contains('settings-field-effective--warn'), false);
  const catalog = harness({ routing: { chatgpt: { defaultModel: 'luna' } } });
  t.after(() => catalog.cleanup());
  await catalog.mount();
  assert.equal(catalog.line('modelRoleHelper-chatgpt').querySelector('strong').textContent, 'Luna');
  const same = harness();
  t.after(() => same.cleanup());
  await same.mount();
  assert.equal(same.line('modelRoleHelper-chatgpt').querySelector('strong').textContent, 'the chat’s own model');
  const off = harness({ ...withLocal({ reason: 'not_picked' }), routing: { chatgpt: { defaultModel: 'local' } } });
  t.after(() => off.cleanup());
  off.state.features.tools = { subagents: false };
  await off.mount();
  assert.equal(off.line('modelRoleHelper-chatgpt').textContent, 'Subagents are off in Tools, so helpers do not run.');
});

test('a helper set to the local helper whose model is gone gets the warned line', async (t) => {
  const h = harness({ ...withLocal({ reason: 'model_unavailable', model: 'old:13b' }, { engine: 'ninfer', model: 'old:13b' }), routing: { chatgpt: { defaultModel: 'local' } } });
  t.after(() => h.cleanup());
  await h.mount();
  const line = h.line('modelRoleHelper-chatgpt');
  assert.ok(line.classList.contains('settings-field-effective--warn'));
  assert.equal(line.textContent, 'Side work fails: the local helper’s model is gone. Pick another helper here or in Local helper below.');
  assert.equal(line.querySelector('strong').textContent, 'Side work fails: the local helper’s model is gone.');
  const other = harness({ ...withLocal({ reason: 'model_unavailable', model: 'old:13b' }, { engine: 'ninfer', model: 'old:13b' }), routing: { chatgpt: { defaultModel: 'luna' } } });
  t.after(() => other.cleanup());
  await other.mount();
  assert.equal(other.line('modelRoleHelper-chatgpt').classList.contains('settings-field-effective--warn'), false, 'only a helper set to local is warned');
  for (const [status, saved, text] of [[{ reason: 'not_picked' }, undefined, 'no local helper is picked'], [{ reason: 'hosted' }, { engine: 'ninfer', model: 'qwen3:8b' }, 'the local helper is unavailable here']]) {
    const unusable = harness({ ...withLocal(status, saved), routing: { chatgpt: { defaultModel: 'local' } } });
    t.after(() => unusable.cleanup());
    await unusable.mount();
    assert.equal(unusable.line('modelRoleHelper-chatgpt').querySelector('strong').textContent, `Side work fails: ${text}.`, 'never "runs on  on this PC"');
  }
});

test('the summary does not count a helper row saved as local, nor the Local helper row', async (t) => {
  const h = harness({ ...withLocal({ reason: 'stopped' }, { engine: 'ninfer', model: 'qwen3:8b' }), routing: { chatgpt: { defaultModel: 'local' } } });
  t.after(() => h.cleanup());
  await h.mount();
  assert.equal(h.q('#modelRolesSummary').textContent, 'Every model Jenny may load or call on her own. None of these uses a cloud model.');
  const cloud = harness({ ...withLocal({ reason: 'stopped' }, { engine: 'ninfer', model: 'qwen3:8b' }), routing: { chatgpt: { defaultModel: 'luna' } } });
  t.after(() => cloud.cleanup());
  await cloud.mount();
  assert.match(cloud.q('#modelRolesSummary').textContent, /1 of these uses a cloud model: Helpers under ChatGPT chats\./);
});

test('a status-only change repaints the line and the control, and does not rebuild the row or close its select', async (t) => {
  const h = harness(withLocal({ reason: 'starting' }, { engine: 'ninfer', model: 'qwen3:8b' }));
  t.after(() => h.cleanup());
  await h.mount();
  const field = row(h, 'modelRoleLocalHelper');
  const select = h.select('modelRoleLocalHelper');
  h.state.features.localSubagentEngineStatus = { ...h.state.features.localSubagentEngineStatus, reason: '', ready: true, provider: 'ChatGPT' };
  h.emit();
  assert.equal(row(h, 'modelRoleLocalHelper'), field, 'same row element');
  assert.equal(h.select('modelRoleLocalHelper'), select, 'same select element');
  assert.equal(h.line('modelRoleLocalHelper').textContent, 'Ready on NInfer. Its results are sent to ChatGPT, the chat’s provider.');
  assert.equal(dotTone(h, 'modelRoleLocalHelper'), 'ready');
  h.state.features.localSubagentEngineStatus = { ...h.state.features.localSubagentEngineStatus, reason: 'hosted', ready: false };
  h.emit();
  assert.notEqual(row(h, 'modelRoleLocalHelper'), field, 'a new reason rebuilds the row');
  assert.equal(h.select('modelRoleLocalHelper').disabled, true);
  assert.match(h.q('#modelRoleLocalHelperHelp').textContent, /^Not available on a PC that hosts a team\./);
  assert.equal(h.select('modelRoleLocalHelper').value, 'ninfer|qwen3:8b');
});
