'use strict';

// The phone screens for Jenny's settings and saved permissions (row 277, G14 and G17).
// new-test-file: two new screens with their own fake transport; no earlier test file covers them.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createJennySettingsView } = require('../../renderer/remote/views/jenny-settings-view');
const { createRulesView } = require('../../renderer/remote/views/rules-view');

const settle = async () => { for (let i = 0; i < 3; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refusal = (reason, detail) => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };
// An answer the test gives when it chooses to.
function held() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function mount(t, createView, handlers, prepare = () => {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  prepare(dom.window);
  const doc = dom.window.document;
  const calls = [];
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      return handlers[operation](params);
    },
  };
  const view = createView({ transport, nav: {}, jt, state: {} });
  view.mount(doc.getElementById('host'));
  t.after(() => view.unmount());
  await settle();
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const texts = (selector) => all(selector).map((node) => node.textContent);
  const tap = async (selector) => { q(selector).click(); await settle(); };
  const sent = (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params);
  return { doc, q, all, texts, tap, sent };
}

const setting = (key, kind, value, options = null, more = {}) => ({
  key, group: 'g', label: `PC ${key}`, kind, available: true, value, options, ...more,
});
const opts = (...pairs) => pairs.map(([value, label]) => ({ value, label }));
const MODES = opts(['ask', 'Ask'], ['plan', 'Plan'], ['propose', 'Propose']);
const SETTINGS = () => [
  setting('time_format_24h', 'boolean', false),
  setting('ui_language', 'enum', 'fr', opts(['en', 'English'], ['fr', 'French'])),
  setting('default_run_mode', 'enum', 'propose', MODES),
  setting('transcript_view_default', 'enum', 'answers', opts(['answers', 'Answers'], ['thinking', 'Thinking'], ['everything', 'Everything'])),
  setting('app_zoom_percent', 'integer', 100, opts([90, '90%'], [100, '100%'], [110, '110%'])),
  setting('palette', 'enum', null, null, { available: false }),
  setting('typography', 'enum', 'a', opts(['a', '<img src=x onerror=1>'])),
  setting('notifications_enabled', 'boolean', true),
  setting('notifications_sound', 'boolean', true),
  setting('memory_take_notes', 'boolean', true),
  setting('editor_auto_save', 'enum', 'onFocusChange', opts(['off', 'Off'], ['onFocusChange', 'When the editor loses focus'])),
  setting('something_new', 'boolean', false, null, { label: '<b>Brand new</b>' }),
];

const row = (key) => `[data-key="setting:${key}"]`;
const track = (key) => `${row(key)} [role="switch"]`;
const SHEET = '[data-role="sheet"]';
const SHEET_LINE = `${SHEET} [data-role="notice"]`;

function settingsPage(t, { rows = SETTINGS(), change = null, prepare } = {}) {
  const handlers = {
    'settings.list': () => ({ settings: rows.map((entry) => ({ ...entry })) }),
    'settings.change': change || (({ key, value }) => {
      const found = rows.find((entry) => entry.key === key);
      found.value = value;
      return { setting: { ...found } };
    }),
  };
  return mount(t, createJennySettingsView, handlers, prepare);
}

test('settings are sections of rows in the phone’s words, with an unknown key last and hostile text left as text', async (t) => {
  const page = await settingsPage(t);
  assert.deepEqual(page.texts('.rp-subhead'), ['Look', 'Chats', 'Alerts on your PC', 'Memory', 'Code editor', 'More']);
  assert.deepEqual(page.all('[data-key^="setting:"]').map((node) => node.getAttribute('data-key').slice(8)), [
    'palette', 'typography', 'app_zoom_percent', 'default_run_mode', 'transcript_view_default', 'time_format_24h', 'ui_language',
    'notifications_enabled', 'notifications_sound', 'memory_take_notes', 'editor_auto_save', 'something_new',
  ]);
  const words = (key) => [page.q(`${row(key)} .rp-set__t`).textContent, page.q(`${row(key)} .rp-set__v`).textContent];
  assert.deepEqual(words('default_run_mode'), ['New chats start in', 'Plan Plus']);
  assert.deepEqual(words('transcript_view_default'), ['Show in chats', 'Answers']);
  assert.deepEqual(words('app_zoom_percent'), ['App size', '100%']);
  assert.deepEqual(words('editor_auto_save'), ['Auto save', 'When you leave the file']);
  assert.deepEqual(words('ui_language'), ['LanguageChanges after Jenny restarts.', 'French']);
  assert.deepEqual(words('typography'), ['Font', '<img src=x onerror=1>']);
  assert.match(page.q(row('time_format_24h')).textContent, /24-hour time/);
  assert.equal(page.q(track('time_format_24h')).getAttribute('aria-checked'), 'false');
  assert.match(page.q(row('something_new')).textContent, /<b>Brand new<\/b>/);
  assert.equal(page.doc.querySelector('img, b'), null);
});

test('a setting the PC can not read is a grey row with the reason and opens nothing', async (t) => {
  const page = await settingsPage(t);
  const palette = page.q(row('palette'));
  assert.equal(palette.disabled, true);
  assert.equal(palette.textContent, 'PaletteOpen Jenny\'s window on your PC to change this.');
  palette.click();
  assert.equal(page.q(SHEET), null);
});

test('the notification rows are greyed with one reason while Notifications is off', async (t) => {
  const reason = /Turn on Notifications to change these\./g;
  const on = await settingsPage(t);
  assert.equal(on.q(track('notifications_sound')).disabled, false);
  assert.equal(on.q('#host').textContent.match(reason), null);
  const rows = SETTINGS();
  rows.find((entry) => entry.key === 'notifications_enabled').value = false;
  const off = await settingsPage(t, { rows });
  assert.equal(off.q(track('notifications_enabled')).disabled, false);
  assert.equal(off.q(track('notifications_sound')).disabled, true);
  assert.equal(off.q(track('notifications_sound')).getAttribute('aria-checked'), 'true');
  assert.equal(off.q('#host').textContent.match(reason).length, 1);
});

test('a switch sends once, moves only after the PC has answered and keeps focus', async (t) => {
  const rows = SETTINGS();
  const answer = held();
  const page = await settingsPage(t, { rows, change: () => answer.promise });
  page.q(track('time_format_24h')).focus();
  await page.tap(track('time_format_24h'));
  await page.tap(track('time_format_24h'));
  assert.deepEqual(page.sent('settings.change'), [{ key: 'time_format_24h', value: true }]);
  assert.equal(page.q(track('time_format_24h')).getAttribute('aria-checked'), 'false');
  assert.equal(page.q(track('time_format_24h')).getAttribute('aria-busy'), 'true');
  rows[0].value = true;
  answer.resolve({ setting: rows[0] });
  await settle();
  assert.equal(page.q(track('time_format_24h')).getAttribute('aria-checked'), 'true');
  assert.equal(page.q(track('time_format_24h')).hasAttribute('aria-busy'), false);
  assert.equal(page.doc.activeElement, page.q(track('time_format_24h')));
});

test('a refused switch stays where it was, says why and can be tried again', async (t) => {
  let error = refuse('invalid_request', 'setting_not_saved');
  const page = await settingsPage(t, { change: () => error() });
  const said = () => page.q('[data-role="notice"]').textContent;
  await page.tap(track('memory_take_notes'));
  assert.deepEqual(page.sent('settings.change'), [{ key: 'memory_take_notes', value: false }]);
  assert.equal(page.q(track('memory_take_notes')).getAttribute('aria-checked'), 'true');
  assert.equal(page.q(track('memory_take_notes')).hasAttribute('aria-busy'), false);
  assert.equal(said(), 'Your PC could not save it.');
  const words = {
    needs_window: 'Open Jenny\'s window on your PC to change this.',
    setting_not_allowed: 'This one can only be changed on your PC.',
    bad_setting: 'Your PC did not accept that value.',
  };
  for (const [detail, sentence] of Object.entries(words)) {
    error = refuse('invalid_request', detail);
    await page.tap(track('memory_take_notes'));
    assert.equal(said(), sentence, detail);
  }
  assert.equal(page.sent('settings.change').length, 4);
});

test('a choice opens a sheet with the present one pressed; a refusal keeps it open and success closes it', async (t) => {
  const rows = SETTINGS();
  let answer = held();
  const page = await settingsPage(t, { rows, change: () => answer.promise });
  page.q(row('default_run_mode')).focus();
  await page.tap(row('default_run_mode'));
  assert.equal(page.q(`${SHEET} h2`).textContent, 'New chats start in');
  assert.deepEqual(page.all(`${SHEET} [data-pick]`).map((node) => [node.textContent, node.getAttribute('aria-pressed')]), [
    ['Ask', 'false'], ['Plan', 'false'], ['Plan Plus', 'true'],
  ]);
  await page.tap('[data-pick="plan"]');
  await page.tap('[data-pick="plan"]');
  await page.tap('[data-pick="ask"]');
  assert.deepEqual(page.sent('settings.change'), [{ key: 'default_run_mode', value: 'plan' }]);
  answer.reject(refusal('invalid_request', 'setting_not_saved'));
  await settle();
  assert.equal(page.q(SHEET_LINE).textContent, 'Your PC could not save it.');
  assert.equal(page.q('[data-pick="plan"]').hasAttribute('aria-busy'), false);

  answer = held();
  await page.tap('[data-pick="plan"]');
  assert.equal(page.q(SHEET_LINE).textContent, '');
  rows[2].value = 'plan';
  answer.resolve({ setting: rows[2] });
  await settle();
  assert.equal(page.q(SHEET), null);
  assert.equal(page.q(`${row('default_run_mode')} .rp-set__v`).textContent, 'Plan');
  assert.equal(page.doc.activeElement, page.q(row('default_run_mode')));
});

test('a number is sent as a number, and picking the present one only closes the sheet', async (t) => {
  const page = await settingsPage(t);
  await page.tap(row('app_zoom_percent'));
  await page.tap('[data-pick="100"]');
  assert.equal(page.q(SHEET), null);
  assert.deepEqual(page.sent('settings.change'), []);
  await page.tap(row('app_zoom_percent'));
  await page.tap('[data-pick="110"]');
  assert.deepEqual(page.sent('settings.change'), [{ key: 'app_zoom_percent', value: 110 }]);
});

test('a long list starts at the present choice', async (t) => {
  // jsdom lays nothing out: the present row is said to stand far down the sheet.
  const page = await settingsPage(t, {
    prepare: (window) => {
      window.Element.prototype.getBoundingClientRect = function rect() {
        return { top: this.getAttribute('aria-pressed') === 'true' ? 900 : 100, height: 0 };
      };
    },
  });
  await page.tap(row('ui_language'));
  assert.equal(page.q(SHEET).scrollTop, 800);
});

const rule = (id, more = {}) => ({
  kind: 'rule', id, project_id: '', project: '', effect: 'allow', subject: id, tool: 'run_command',
  any_ending: false, state: 'ok', loosens: false, ...more,
});
const RULES = () => [
  rule('r1', { subject: 'npm <script>test</script>', any_ending: true }),
  rule('r2', { kind: 'project_tool', effect: 'ask', loosens: true, project_id: 'p1', project: '<i>Jenny</i>', state: 'stale' }),
  rule('x1', { kind: 'file_exclusion', effect: 'deny', loosens: true, project_id: 'p1', project: 'Jenny', tool: 'file' }),
  rule('j1', { kind: 'jenny_rule', effect: 'deny', loosens: true, subject: 'send_message', tool: '' }),
  rule('j2', { kind: 'jenny_rule', effect: 'ask', loosens: true, subject: 'stop_turn', tool: '', reach: 'one_chat' }),
];
const ruleRow = (id) => `[data-key^="rule:"][data-key$=":${id}"]`;
const remove = `${SHEET} [data-action="rule-remove"]`;

function rulesPage(t, { rules = RULES(), truncated = false, drop = null } = {}) {
  let left = rules;
  return mount(t, createRulesView, {
    'rules.list': () => ({ rules: left, truncated }),
    'rules.remove': drop || (({ id }) => {
      left = left.filter((entry) => entry.id !== id);
      return { removed: true };
    }),
  });
}

test('saved permissions are three sections of rows with their facts, hostile text left as text', async (t) => {
  const page = await rulesPage(t);
  assert.deepEqual(page.texts('.rp-subhead'), ['Jenny does these without asking', 'Jenny asks every time', 'Jenny never does these']);
  assert.match(page.q('#host').textContent, /New rules are made on your PC, or with Always allow on a request\./);
  assert.doesNotMatch(page.q('#host').textContent, /Only the first rules|Nothing is saved/);
  const facts = (id) => [page.q(`${ruleRow(id)} .rp-rule__subject`).textContent, ...page.texts(`${ruleRow(id)} .rp-set__note`)];
  assert.deepEqual(facts('r1'), ['npm <script>test</script>', 'run_command · Every project · and anything after it']);
  assert.deepEqual(facts('r2'), ['r2', 'run_command · <i>Jenny</i>', 'Does not apply now: its folder or server changed.']);
  assert.deepEqual(facts('x1'), ['x1', 'file · Jenny']);
  assert.deepEqual(facts('j1'), ['Send message', 'Every project']);
  // About one chat this phone may not see: said without its name, and not as if it covered everything.
  assert.deepEqual(facts('j2'), ['Stop turn', 'One chat']);
  assert.equal(page.doc.querySelector('script, i'), null);
});

test('nothing saved, and a list cut short, each say so', async (t) => {
  const none = await rulesPage(t, { rules: [] });
  assert.match(none.q('#host').textContent, /Nothing is saved\./);
  assert.equal(none.q('.rp-subhead'), null);
  const cut = await rulesPage(t, { truncated: true });
  assert.match(cut.q('#host').textContent, /Only the first rules are shown\. The rest are on your PC\./);
});

test('Remove is sent once with the ids the row has; a refusal keeps the sheet and success takes the row away', async (t) => {
  let answer = held();
  const page = await rulesPage(t, { drop: () => answer.promise });
  await page.tap(ruleRow('r2'));
  assert.equal(page.q(`${SHEET} .rp-rule__subject`).textContent, 'r2');
  assert.match(page.q(SHEET).textContent, /Without it, Jenny may do this after asking you, or on her own where something else allows it\./);
  assert.match(page.q(SHEET).textContent, /run_command · <i>Jenny<\/i>.*Does not apply now/);
  await page.tap(remove);
  await page.tap(remove);
  assert.deepEqual(page.sent('rules.remove'), [{ kind: 'project_tool', id: 'r2', project_id: 'p1' }]);
  answer.reject(refusal('invalid_request', 'rule_not_removed'));
  await settle();
  assert.equal(page.q(SHEET_LINE).textContent, 'Your PC could not remove it.');
  assert.equal(page.q(remove).hasAttribute('aria-busy'), false);
  answer = held();
  await page.tap(remove);
  assert.equal(page.sent('rules.remove').length, 2);
});

test('removing an always-allow says Jenny asks next time, sends no project and closes the sheet', async (t) => {
  const page = await rulesPage(t);
  await page.tap(ruleRow('r1'));
  assert.match(page.q(SHEET).textContent, /Jenny asks you the next time\./);
  await page.tap(remove);
  assert.deepEqual(page.sent('rules.remove'), [{ kind: 'rule', id: 'r1' }]);
  assert.equal(page.q(SHEET), null);
  assert.equal(page.q(ruleRow('r1')), null);
  assert.ok(page.q(ruleRow('r2')));
});

test('something left out of a folder is only removed on the PC: Remove is greyed with the reason', async (t) => {
  const page = await rulesPage(t);
  await page.tap(ruleRow('x1'));
  const button = page.q(remove);
  assert.equal(button.disabled, true);
  assert.match(button.textContent, /Change this on your PC, under Settings, Permissions\./);
  assert.doesNotMatch(page.q(SHEET).textContent, /Without it|next time/);
  await page.tap(remove);
  assert.deepEqual(page.sent('rules.remove'), []);
});
