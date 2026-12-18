'use strict';

// new-test-file: new module renderer-settings-changed-section.js

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createChangedSettingsPage } = require('../renderer/shell/renderer-settings-changed-section.js');
const actionButton = require('../renderer/inventory/action-button.js');
const statusRow = require('../renderer/inventory/status-row.js');

const PAGE_LABELS = { general: 'General', chat: 'Chat', advanced: 'Limits' };

function makeEntry(spec) {
  return Object.assign({
    id: spec.id,
    descriptor: { id: spec.id, restartRequired: false },
    page: 'general',
    pageLabel: PAGE_LABELS[spec.page || 'general'] || 'General',
    label: spec.id.toUpperCase(),
    value: false,
    liveDefault: undefined,
    defaultText: 'On',
    valueText: 'Off',
    reason: '',
    restart: false,
    typed: false,
  }, spec);
}

function makeModel(entries) {
  const groups = [];
  entries.forEach((entry) => {
    let group = groups[groups.length - 1];
    if (!group || group.page !== entry.page) {
      group = { page: entry.page, label: entry.pageLabel, entries: [] };
      groups.push(group);
    }
    group.entries.push(entry);
  });
  return {
    entries,
    groups,
    count: entries.length,
    resettable: entries.filter((entry) => !entry.reason).length,
  };
}

function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
  return d;
}

async function settle() {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function build(specs, options) {
  const opts = options || {};
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="wrap"><section id="host" class="settings-card" data-settings-section="changes"></section></div></body></html>',
    { pretendToBeVisual: true, url: 'http://localhost/' }
  );
  const doc = dom.window.document;
  const host = doc.getElementById('host');
  const state = { entries: specs.map(makeEntry), limits: opts.limits || 'ok', copyText: 'COPY TEXT' };
  const calls = { reveal: [], revert: [], copy: [], retry: 0, changed: 0 };
  const timers = [];
  const cleared = [];
  const page = createChangedSettingsPage({
    host,
    getModel: () => makeModel(state.entries),
    getLimitsStatus: () => state.limits,
    revertHtml: (entry) => actionButton({
      plain: true,
      className: 'settings-field-reset',
      dataset: { 'setting-revert': entry.id },
      disabled: Boolean(entry.reason),
      label: 'back',
    }),
    revert: opts.revert || ((entry) => { calls.revert.push(entry.id); return Promise.resolve(); }),
    reveal: (id) => calls.reveal.push(id),
    copy: opts.copy || ((text) => { calls.copy.push(text); return Promise.resolve(); }),
    copyText: () => state.copyText,
    retryLimits: () => { calls.retry += 1; },
    onChanged: () => { calls.changed += 1; },
    inventory: { actionButton, statusRow },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: (id) => cleared.push(id),
  });
  page.render();
  const body = host.querySelector('[data-changed-body]');
  const q = (selector) => host.querySelector(selector);
  const action = (id) => host.querySelector('[data-action="' + id + '"]');
  return { dom, doc, host, body, page, state, calls, timers, cleared, q, action };
}

test('empty: only the sentence and the foot line, no copy and no reset', () => {
  const t = build([]);
  assert.match(t.q('.settings-changed-empty').textContent, /Nothing is changed\. Every setting on these pages is the way Jenny ships it\./);
  assert.ok(t.q('.settings-changed-foot'));
  assert.equal(t.action('changed-copy'), null);
  assert.equal(t.action('changed-reset'), null);
  assert.equal(t.q('.settings-changed-group'), null);
  assert.equal(t.q('.settings-changed-summary'), null);
  assert.equal(t.q('[data-changed-heading]').textContent, 'Changed settings');
});

test('groups per page with counts, and the summary heading in singular and plural', () => {
  const t = build([{ id: 'a' }, { id: 'b' }, { id: 'c', page: 'chat' }]);
  const groups = Array.from(t.host.querySelectorAll('.settings-changed-group'));
  assert.deepEqual(groups.map((g) => g.getAttribute('data-changed-page')), ['general', 'chat']);
  assert.equal(groups[0].querySelector('.settings-group-heading').firstChild.textContent, 'General');
  assert.equal(groups[0].querySelector('.settings-changed-count').textContent, '2');
  assert.equal(groups[1].querySelector('.settings-changed-count').textContent, '1');
  assert.equal(t.q('#changedSummaryHeading').textContent, '3 settings differ from their defaults');
  const row = t.q('[data-changed-id="a"]');
  assert.equal(row.querySelector('.settings-changed-default').textContent, 'On');
  assert.equal(row.querySelector('.settings-changed-now').textContent, 'Off');
  assert.equal(row.querySelector('.settings-changed-values').getAttribute('title'), 'Default: On. Now: Off.');

  t.state.entries = [makeEntry({ id: 'a' })];
  t.page.render();
  assert.equal(t.q('#changedSummaryHeading').textContent, '1 setting differs from its default');
});

test('restart tag and a greyed row with its reason', () => {
  const t = build([
    { id: 'lang', restart: true },
    { id: 'team', reason: 'Available once this Jenny has joined or hosts a team.' },
  ]);
  const lang = t.q('[data-changed-id="lang"]');
  assert.equal(lang.querySelector('.settings-field-tag[data-tone="restart"]').textContent, 'Restart to apply');
  assert.equal(lang.hasAttribute('data-unavailable'), false);
  const team = t.q('[data-changed-id="team"]');
  assert.equal(team.getAttribute('data-unavailable'), 'true');
  assert.equal(team.querySelector('.settings-field-reason').textContent, 'Available once this Jenny has joined or hosts a team.');
  assert.equal(team.querySelector('[data-setting-revert]').disabled, true);
  assert.ok(team.querySelector('[data-changed-jump="team"]'), 'the name stays a link');
});

test('limits pending: so far, copy and reset disabled, pending line; error: warning line and one retry', () => {
  const t = build([{ id: 'a' }, { id: 'b' }], { limits: 'pending' });
  assert.equal(t.q('#changedSummaryHeading').textContent, '2 settings differ from their defaults so far');
  assert.equal(t.action('changed-copy').disabled, true);
  assert.equal(t.action('changed-reset').disabled, true);
  assert.equal(t.action('changed-reset').getAttribute('title'), 'Wait until the Limits page has been checked.');
  const pending = t.q('.settings-changed-pending');
  assert.match(pending.textContent, /Checking the Limits page/);
  assert.ok(pending.querySelector('.inv-status-row--with-spinner'));

  t.state.limits = 'error';
  t.page.render();
  const warn = t.q('.settings-changed-pending');
  assert.ok(warn.querySelector('.inv-status-row--warning'));
  assert.match(warn.textContent, /Couldn't check the Limits page, so its settings are not in this list\./);
  assert.equal(t.q('#changedSummaryHeading').textContent, '2 settings differ from their defaults');
  assert.equal(t.action('changed-copy').disabled, false);
  assert.equal(t.action('changed-reset').disabled, false);
  t.action('changed-retry').click();
  assert.equal(t.calls.retry, 1);
});

test('an unchanged render keeps the DOM nodes; a changed model rewrites them', () => {
  const t = build([{ id: 'a' }, { id: 'b' }]);
  const first = t.body.firstChild;
  t.page.render();
  assert.equal(t.body.firstChild, first);
  t.state.entries = [makeEntry({ id: 'a' })];
  t.page.render();
  assert.notEqual(t.body.firstChild, first);
});

test('a name click reveals that setting', () => {
  const t = build([{ id: 'a' }, { id: 'b' }]);
  t.q('[data-changed-jump="b"]').click();
  assert.deepEqual(t.calls.reveal, ['b']);
});

test('the arrow puts one back, stays off the ancestors, and focus moves to the next name', async () => {
  const gate = deferred();
  const t = build([{ id: 'a' }, { id: 'b' }, { id: 'c' }], {
    revert: (entry) => { t.calls.revert.push(entry.id); return gate.promise; },
  });
  let bubbled = 0;
  t.host.parentNode.addEventListener('click', () => { bubbled += 1; });
  t.host.querySelector('[data-setting-revert="b"]').click();
  assert.deepEqual(t.calls.revert, ['b']);
  assert.equal(bubbled, 0);
  // a second arrow while one runs is ignored
  t.host.querySelector('[data-setting-revert="c"]').click();
  assert.deepEqual(t.calls.revert, ['b']);

  t.state.entries = [makeEntry({ id: 'a' }), makeEntry({ id: 'c' })];
  gate.resolve();
  await settle();
  assert.equal(t.calls.changed, 1);
  assert.equal(t.q('[data-changed-id="b"]'), null);
  assert.equal(t.doc.activeElement.getAttribute('data-changed-jump'), 'c');
});

test('the arrow on the last row focuses the previous name; the only row focuses the heading', async () => {
  const t = build([{ id: 'a' }, { id: 'b' }]);
  t.host.querySelector('[data-setting-revert="b"]').click();
  t.state.entries = [makeEntry({ id: 'a' })];
  await settle();
  assert.equal(t.doc.activeElement.getAttribute('data-changed-jump'), 'a');
  t.host.querySelector('[data-setting-revert="a"]').click();
  t.state.entries = [];
  await settle();
  assert.equal(t.doc.activeElement, t.q('[data-changed-heading]'));
});

test('a refused arrow shows the store reason in the summary', async () => {
  const t = build([{ id: 'a', label: 'Alpha' }], {
    revert: () => Promise.reject(new Error('the store said no')),
  });
  t.host.querySelector('[data-setting-revert="a"]').click();
  await settle();
  const status = t.q('.settings-changed-summary .inv-status-row--danger');
  assert.equal(status.textContent.trim(), "Couldn't put back Alpha: the store said no");
  assert.equal(t.calls.changed, 0);
});

test('reset label: all, and some when one is greyed; the strip names the stuck one', () => {
  const all = build([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  assert.equal(all.action('changed-reset').textContent, 'Reset all 3 settings');

  const t = build([{ id: 'a' }, { id: 'b' }, { id: 'stuck', label: 'Stuck one', reason: 'Not now.' }]);
  assert.equal(t.action('changed-reset').textContent, 'Reset 2 settings');
  t.action('changed-reset').click();
  const strip = t.q('.projects-confirm');
  assert.equal(strip.getAttribute('aria-label'), 'Put 2 settings back to their defaults?');
  assert.match(strip.textContent, /This cannot be undone/);
  assert.match(strip.textContent, /1 setting stays as it is, because it cannot be changed right now: Stuck one\./);
  assert.equal(strip.querySelector('[data-action="changed-reset-confirm"]').textContent, 'Reset 2 settings');
  assert.equal(t.doc.activeElement, strip.querySelector('[data-action="changed-reset-cancel"]'));
});

test('the strip mentions a restart only for a resettable restart setting', () => {
  const t = build([{ id: 'lang', label: 'Language', restart: true, descriptor: { restartRequired: true } }, { id: 'b' }]);
  t.action('changed-reset').click();
  assert.match(t.q('.projects-confirm').textContent, /Language changes back after a restart\./);
  assert.doesNotMatch(t.q('.projects-confirm').textContent, /stays? as/);
});

test('Escape and Cancel close the strip and focus the reset button', () => {
  const t = build([{ id: 'a' }, { id: 'b' }]);
  let escaped = 0;
  t.host.parentNode.addEventListener('keydown', () => { escaped += 1; });
  t.action('changed-reset').click();
  const cancel = t.action('changed-reset-cancel');
  cancel.dispatchEvent(new t.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(t.q('.projects-confirm'), null);
  assert.equal(t.doc.activeElement, t.action('changed-reset'));
  assert.equal(escaped, 0);

  t.action('changed-reset').click();
  t.action('changed-reset-cancel').click();
  assert.equal(t.q('.projects-confirm'), null);
  assert.equal(t.doc.activeElement, t.action('changed-reset'));
});

test('confirm puts back one at a time, in order, then focuses the heading', async () => {
  const gates = [deferred(), deferred()];
  const t = build([{ id: 'a' }, { id: 'skip', reason: 'Not now.' }, { id: 'b' }], {
    revert: (entry) => { t.calls.revert.push(entry.id); return gates[t.calls.revert.length - 1].promise; },
  });
  t.action('changed-reset').click();
  t.action('changed-reset-confirm').click();
  await settle();
  assert.deepEqual(t.calls.revert, ['a']);
  assert.equal(t.action('changed-reset').disabled, true);
  assert.equal(t.action('changed-reset-confirm').disabled, true);
  assert.equal(t.action('changed-reset-cancel').disabled, true);

  gates[0].resolve();
  await settle();
  assert.deepEqual(t.calls.revert, ['a', 'b']);

  t.state.entries = [makeEntry({ id: 'skip', reason: 'Not now.' })];
  gates[1].resolve();
  await settle();
  assert.equal(t.q('.projects-confirm'), null);
  assert.equal(t.calls.changed, 1);
  assert.equal(t.doc.activeElement, t.q('[data-changed-heading]'));
  assert.equal(t.q('.settings-changed-reset .inv-status-row'), null);
});

test('a refusal stops the reset and says how many went back', async () => {
  let n = 0;
  const t = build([{ id: 'a' }, { id: 'b', label: 'Bravo' }, { id: 'c' }], {
    revert: (entry) => {
      t.calls.revert.push(entry.id);
      n += 1;
      return n === 2 ? Promise.reject(new Error('store said no')) : Promise.resolve();
    },
  });
  t.action('changed-reset').click();
  t.action('changed-reset-confirm').click();
  await settle();
  assert.deepEqual(t.calls.revert, ['a', 'b']);
  assert.equal(t.q('.projects-confirm'), null);
  const status = t.q('.settings-changed-reset .inv-status-row--danger');
  assert.equal(status.textContent.trim(), 'Put back 1 of 3. Bravo could not be changed: store said no');
  assert.equal(t.calls.changed, 1);
});

test('the strip closes by itself when nothing is left to reset', () => {
  const t = build([{ id: 'a' }, { id: 'b' }]);
  t.action('changed-reset').click();
  assert.ok(t.q('.projects-confirm'));
  t.state.entries = [makeEntry({ id: 'x', reason: 'Not now.' })];
  t.page.render();
  assert.equal(t.q('.projects-confirm'), null);
  assert.equal(t.action('changed-reset').disabled, true);
});

test('copy: Copied for two seconds, then back; a refusal shows the failure line', async () => {
  const t = build([{ id: 'a' }]);
  t.action('changed-copy').click();
  await settle();
  assert.deepEqual(t.calls.copy, ['COPY TEXT']);
  assert.equal(t.action('changed-copy').textContent, 'Copied');
  assert.equal(t.doc.activeElement, t.action('changed-copy'));
  assert.equal(t.timers.length, 1);
  assert.equal(t.timers[0].ms, 2000);
  t.timers[0].fn();
  assert.equal(t.action('changed-copy').textContent, 'Copy as text');

  const f = build([{ id: 'a' }], { copy: () => Promise.reject(new Error('denied')) });
  f.action('changed-copy').click();
  await settle();
  assert.equal(f.q('.settings-changed-summary .inv-status-row--danger').textContent.trim(),
    "Couldn't copy. Select the list and copy it by hand.");
  assert.equal(f.action('changed-copy').textContent, 'Copy as text');
  assert.equal(f.doc.activeElement, f.action('changed-copy'));
});

test('dispose removes both listeners and clears the timer', async () => {
  const t = build([{ id: 'a' }]);
  t.action('changed-copy').click();
  await settle();
  const name = t.q('[data-changed-jump="a"]');
  t.page.dispose();
  assert.equal(t.cleared.length, 1);
  name.click();
  t.host.querySelector('[data-setting-revert="a"]').click();
  t.action('changed-reset').click();
  assert.deepEqual(t.calls.reveal, []);
  assert.deepEqual(t.calls.revert, []);
  assert.equal(t.q('.projects-confirm'), null);
});

test('row 202 S2: two-way switch toggles to Recent changes, renders Put back and Clear confirm strip', async (t) => {
  const segmentedControl = require('../renderer/inventory/segmented-control.js');
  const dom = new JSDOM(
    '<!doctype html><html><body><section id="host" class="settings-card" data-settings-section="changes"></section></body></html>',
    { pretendToBeVisual: true, url: 'http://localhost/' }
  );
  const doc = dom.window.document;
  const host = doc.getElementById('host');
  const recentState = {
    status: 'ok',
    entries: [
      { id: 'r1', dayKey: '2026-12-17', dayLabel: 'Today', timeLabel: '14:02', settingId: 'defaultRunModeSelect', pageLabel: 'Permissions', label: 'Default run mode', before: 'ask', after: 'auto', beforeText: 'Ask', afterText: 'Auto', who: 'you', canPutBack: true },
      { id: 'r2', dayKey: '2026-12-17', dayLabel: 'Today', timeLabel: '13:40', settingId: 'use24HourTime', pageLabel: 'General', label: '24-hour time', before: false, after: true, beforeText: 'Off', afterText: 'On', who: 'jenny', canPutBack: false },
    ],
  };
  const calls = { putBack: [], cleared: 0, views: [], reveal: [] };
  const page = createChangedSettingsPage({
    host,
    getModel: () => makeModel([]),
    getRecentModel: () => ({
      entries: recentState.entries,
      days: recentState.entries.length ? [{ dayKey: '2026-12-17', dayLabel: 'Today', entries: recentState.entries }] : [],
      count: recentState.entries.length,
    }),
    getLimitsStatus: () => 'ok',
    getLogStatus: () => recentState.status,
    revertHtml: () => '',
    revert: () => Promise.resolve(),
    putBack: (entry) => { calls.putBack.push(entry.id); return Promise.resolve(); },
    clearLog: () => { calls.cleared += 1; recentState.entries = []; return Promise.resolve(); },
    onViewChange: (view) => calls.views.push(view),
    reveal: (id) => calls.reveal.push(id),
    copy: () => Promise.resolve(),
    copyText: () => '',
    retryLimits: () => {},
    inventory: { actionButton, statusRow, segmentedControl },
  });
  t.after(() => page.dispose());
  page.render();

  const recentBtn = host.querySelector('[data-inv-segmented="changesViewSwitch"] [data-value="recent"]');
  assert.ok(recentBtn, 'two-way switch is rendered');
  recentBtn.click();
  assert.deepEqual(calls.views, ['recent']);
  assert.equal(page.getView(), 'recent');
  assert.equal(host.querySelector('.settings-changed-day').textContent, 'Today');
  const rows = host.querySelectorAll('.settings-changed-row--log');
  assert.equal(rows.length, 2);
  assert.match(rows[0].querySelector('.settings-changed-where').textContent, /Permissions · changed by you/);
  assert.match(rows[1].querySelector('.settings-changed-where').textContent, /General · changed by Jenny/);
  assert.ok(rows[0].querySelector('[data-changed-putback="r1"]'));
  assert.equal(rows[1].querySelector('[data-changed-putback]'), null);

  rows[0].querySelector('[data-changed-putback="r1"]').click();
  await settle();
  assert.deepEqual(calls.putBack, ['r1']);

  host.querySelector('[data-action="changed-log-clear"]').click();
  const cancel = host.querySelector('[data-action="changed-log-clear-cancel"]');
  assert.ok(cancel);
  assert.equal(doc.activeElement, cancel, 'Clear confirm opens with Cancel in focus');
  cancel.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(host.querySelector('.projects-confirm'), null);
  assert.equal(doc.activeElement, host.querySelector('[data-action="changed-log-clear"]'));

  host.querySelector('[data-action="changed-log-clear"]').click();
  host.querySelector('[data-action="changed-log-clear-confirm"]').click();
  await settle();
  assert.equal(calls.cleared, 1);
  assert.match(host.querySelector('.settings-changed-empty-log').textContent, /No changes recorded yet\./);
  page.dispose();
});
