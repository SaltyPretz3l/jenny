'use strict';

// Row 215 (owner pick D3 A): a scheduled-check tool row opens to plain words in the Daybook's own
// wording, never the JSON the model reads. Anything that is not an ok result keeps the generic body.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

globalThis.jennyI18nFallback = (_key, fallback, values = {}) => String(fallback).replace(/\{(\w+)\}/g, (_m, name) => String(values[name] ?? ''));
const toolCallUtils = require('../renderer/chat/tool-call-utils');
const { createToolDetailBody, buildScheduleBodyMarkup } = require('../renderer/chat/renderer-tool-detail-body');

const escapeHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const NOW = new Date(2026, 11, 7, 9, 30); // Monday 7 Dec 2026
const CHECK = {
  reminder_id: 'rem_8f2c1a', label: 'What finished overnight', instruction: 'Tell me what finished overnight.', instruction_trust: 'user_approved',
  cadence: { type: 'daily_at', daily_at: '08:00', weekdays: [1, 2, 3, 4, 5] }, cadence_text: 'Weekdays at 08:00', enabled: true, last_fired_at: null,
};
const rows = (html) => [...new JSDOM(html).window.document.querySelectorAll('.tool-kv-row')]
  .map((row) => [row.querySelector('.tool-kv-label').textContent, row.querySelector('.tool-kv-value').textContent]);
const model = (toolName, result, extra = {}) => ({ toolName, toolKind: toolName, outputText: JSON.stringify(result), ...extra });

test('an added check reads as its name, when it runs, the next runs and what it asks', () => {
  const html = buildScheduleBodyMarkup(model('schedule_change', { ok: true, check: CHECK, next_fires: ['2026-12-08T08:00', '2026-12-09T08:00'] }), { escapeHtml, now: NOW });
  const got = rows(html);
  assert.deepEqual(got.map(([label]) => label), ['Name', 'Runs', 'Next', 'Asks Jenny']);
  assert.equal(got[0][1], 'What finished overnight');
  assert.match(got[1][1], /^Weekdays · /);
  assert.match(got[2][1], /^tomorrow .+, Wed /);
  assert.equal(got[3][1], 'Tell me what finished overnight.');
  assert.ok(!html.includes('rem_8f2c1a') && !html.includes('instruction_trust') && !html.includes('{'), 'no ids or JSON');
  assert.match(html, /class="tool-kv-grid tool-schedule-grid"/);
});

test('a list reads one line per check: schedule and next run, off or done', () => {
  const html = buildScheduleBodyMarkup(model('schedule_list', { ok: true, schema_version: 1, truncated: false, checks: [
    { ...CHECK, next_fires: ['2026-12-08T08:00'] },
    { ...CHECK, label: 'Inbox sweep', cadence: { type: 'interval_minutes', interval_minutes: 120 }, next_fires: ['2026-12-07T10:45'] },
    { ...CHECK, label: 'Weekly tidy-up', enabled: false, next_fires: [] },
    { ...CHECK, label: 'Q4 numbers', cadence: { type: 'once_at', once_at: '2026-12-05T15:00' }, next_fires: [] },
  ] }), { escapeHtml, now: NOW });
  const got = Object.fromEntries(rows(html));
  assert.match(got['What finished overnight'], /^Weekdays · .+ · next tomorrow /);
  assert.match(got['Inbox sweep'], /^Every 120 min · next today /);
  assert.match(got['Weekly tidy-up'], / · off$/);
  assert.match(got['Q4 numbers'], / · done$/);
  assert.match(buildScheduleBodyMarkup(model('schedule_list', { ok: true, checks: [] }), { escapeHtml, now: NOW }), /No scheduled checks\./);
});

test('text is escaped, and anything but an ok result falls back', () => {
  const hostile = buildScheduleBodyMarkup(model('schedule_change', { ok: true, check: { ...CHECK, label: '<img src=x onerror=alert(1)>' }, next_fires: [] }), { escapeHtml, now: NOW });
  assert.ok(!hostile.includes('<img') && hostile.includes('&lt;img'));
  for (const [name, m] of [
    ['refused', model('schedule_change', { ok: false, reason: 'denied' })],
    ['not JSON', { toolName: 'schedule_list', outputText: 'nope' }],
    ['error', model('schedule_change', { ok: true, check: CHECK }, { isError: true })],
    ['other tool', model('settings_get', { ok: true, check: CHECK })],
    ['no check', model('schedule_change', { ok: true })],
    ['bad daily time', model('schedule_list', { ok: true, checks: [{ label: 'x', cadence: { type: 'daily_at', daily_at: '' } }] })],
    ['empty check', model('schedule_change', { ok: true, check: {} })],
  ]) assert.equal(buildScheduleBodyMarkup(m, { escapeHtml, now: NOW }), '', name);
});

test('the detail body uses the plain words for an ok result and the generic body otherwise', () => {
  const builder = createToolDetailBody({ toolCallUtils, escapeHtml });
  const ok = builder.buildDetailBodyMarkup(model('schedule_change', { ok: true, check: CHECK, next_fires: [] }, { input: { action: 'create', label: 'x', purpose: 'p' } }));
  assert.match(ok, /tool-schedule-grid/);
  assert.ok(!ok.includes('Input') && !ok.includes('Output'), 'no Input or Output JSON sections');
  const refused = builder.buildDetailBodyMarkup(model('schedule_change', { ok: false, reason: 'denied' }));
  assert.ok(!refused.includes('tool-schedule-grid'));
  assert.match(refused, /Output/);
});
