'use strict';

// The chat's two sheets (row 277, G9 and G11): how Jenny works in this chat, and its helpers and background jobs.
// new-test-file: two new sheets with their own fake transport; no earlier test file covers them.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { openChatHow } = require('../../renderer/remote/views/chat-how');
const { openChatWork } = require('../../renderer/remote/views/chat-work');

const settle = async () => { for (let i = 0; i < 3; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refuse = (reason, detail) => () => { throw Object.assign(new Error(reason), { reason, detail }); };

function rig(t, handlers) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // In view, as a phone in the hand is: a hidden page reads nothing.
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const calls = [];
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      return handlers[operation] ? handlers[operation](params) : {};
    },
  };
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const tap = async (selector) => { q(selector).click(); await settle(); };
  const tick = async () => { t.mock.timers.tick(3000); await settle(); };
  const sent = (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params);
  return { doc, host: doc.getElementById('host'), transport, q, all, tap, tick, sent };
}

const PREFS = { effort: 'default', efforts: ['default', 'low', 'high'], switches: { files: true, web: false, helpers: true } };

function how(t, { preferences = PREFS, handlers = {}, running = { now: false } } = {}) {
  const page = rig(t, handlers);
  const handed = [];
  const close = openChatHow(page.doc, page.host, {
    transport: page.transport, jt, sessionId: 's1', getPreferences: () => preferences, onPreferences: (next) => handed.push(next), busy: () => running.now,
  });
  return { ...page, handed, close, running };
}

test('thinking levels: the one in use is pressed, a pick is sent, handed on and drawn on the same rows', async (t) => {
  const next = { ...PREFS, effort: 'high' };
  const page = how(t, { handlers: { 'sessions.preferences': () => ({ preferences: next }) } });
  const rows = page.all('[data-effort]');
  assert.deepEqual(rows.map((row) => [row.textContent, row.getAttribute('aria-pressed')]), [['Automatic', 'true'], ['Low', 'false'], ['High', 'false']]);
  rows[2].focus();
  await page.tap('[data-effort="high"]');
  assert.deepEqual(page.sent('sessions.preferences'), [{ session_id: 's1', reasoning_effort: 'high' }]);
  assert.deepEqual(page.handed, [next]);
  assert.equal(page.q('[data-effort="high"]'), rows[2]);
  assert.equal(page.doc.activeElement, rows[2]);
  assert.equal(rows[2].getAttribute('aria-pressed'), 'true');
  assert.ok(page.q('[data-role="sheet"]'));
});

test('a model without thinking levels shows one greyed row with the reason', (t) => {
  const page = how(t, { preferences: { ...PREFS, efforts: ['default'] } });
  const rows = page.all('[data-effort]');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].disabled, true);
  assert.match(rows[0].textContent, /Automatic.*This model has no thinking levels\./);
});

test('a switch moves at once, stays on the PC’s answer, and goes back with one line on a refusal', async (t) => {
  let answer = () => ({ preferences: { ...PREFS, switches: { ...PREFS.switches, web: true } } });
  const page = how(t, { handlers: { 'sessions.preferences': (params) => answer(params) } });
  const web = () => page.q('[data-switch="web"] [role="switch"]');
  assert.deepEqual(page.all('[data-switch]').map((row) => row.getAttribute('data-switch')), ['files', 'web', 'helpers']);
  assert.equal(web().getAttribute('aria-checked'), 'false');
  await page.tap('[data-switch="web"] [role="switch"]');
  assert.deepEqual(page.sent('sessions.preferences'), [{ session_id: 's1', switches: { web: true } }]);
  assert.equal(web().getAttribute('aria-checked'), 'true');
  assert.equal(web().hasAttribute('aria-busy'), false);
  assert.equal(page.handed.length, 1);

  let fail;
  answer = () => new Promise((_resolve, reject) => { fail = reject; });
  await page.tap('[data-switch="files"] [role="switch"]');
  const files = page.q('[data-switch="files"] [role="switch"]');
  assert.deepEqual([files.getAttribute('aria-checked'), files.getAttribute('aria-busy')], ['false', 'true']);
  await page.tap('[data-switch="files"] [role="switch"]');
  assert.equal(page.sent('sessions.preferences').length, 2);
  fail(Object.assign(new Error('session_busy'), { reason: 'session_busy' }));
  await settle();
  assert.deepEqual([files.getAttribute('aria-checked'), files.hasAttribute('aria-busy')], ['true', false]);
  assert.match(page.q('[data-role="sheet"]').textContent, /Jenny is still working here\./);
});

test('a closed passkey check puts the switch back without a word', async (t) => {
  const page = how(t, { handlers: { 'sessions.preferences': refuse('check_needed') } });
  await page.tap('[data-switch="web"] [role="switch"]');
  assert.equal(page.q('[data-switch="web"] [role="switch"]').getAttribute('aria-checked'), 'false');
  assert.deepEqual(page.all('[role="status"]').map((line) => line.textContent), ['', '', '']);
});

test('summarizing is read every 3 seconds until done, only while the page is in view', async (t) => {
  let state = '';
  const page = how(t, { handlers: { 'chat.compact': () => ({ state: 'running' }), 'chat.work': () => ({ compact: { state, reason: '' } }) } });
  await settle();
  assert.equal(page.sent('chat.work').length, 1, 'asked once as it opens');
  await page.tick();
  assert.equal(page.sent('chat.work').length, 1);
  state = 'running';
  await page.tap('[data-action="how-summarize"]');
  assert.deepEqual(page.sent('chat.compact'), [{ session_id: 's1' }]);
  await page.tick();
  assert.equal(page.sent('chat.work').length, 2);
  Object.defineProperty(page.doc, 'hidden', { configurable: true, value: true });
  await page.tick();
  assert.equal(page.sent('chat.work').length, 2);
  delete page.doc.hidden;
  state = 'done';
  await page.tick();
  assert.match(page.q('[data-role="summary-notice"]').textContent, /Done\. She now works from the summary\./);
  await page.tick();
  assert.equal(page.sent('chat.work').length, 3);
});

test('a summary already on its way is shown as the sheet opens', async (t) => {
  const page = how(t, { handlers: { 'chat.work': () => ({ compact: { state: 'running', reason: '' } }) } });
  await settle();
  assert.equal(page.q('[data-role="summary-notice"]').textContent, 'Summarizing…');
  assert.equal(page.q('[data-action="how-summarize"]').getAttribute('aria-busy'), 'true');
});

test('summarizing that fails or is refused says so, and it is greyed while Jenny works', async (t) => {
  let reason = '';
  let compact = () => ({ state: 'running' });
  const page = how(t, { handlers: { 'chat.compact': () => compact(), 'chat.work': () => ({ compact: { state: 'failed', reason } }) } });
  const notice = () => page.q('[data-role="summary-notice"]').textContent;
  await page.tap('[data-action="how-summarize"]');
  await page.tick();
  assert.equal(notice(), 'It did not work. Try again later.');
  reason = 'session_busy';
  await page.tap('[data-action="how-summarize"]');
  await page.tick();
  assert.equal(notice(), 'Jenny is still working here.');
  compact = refuse('desktop_only');
  await page.tap('[data-action="how-summarize"]');
  assert.match(notice(), /Needs Full control/);

  const row = page.q('[data-action="how-summarize"]');
  page.running.now = true;
  await page.tick();
  assert.equal(row.disabled, true);
  assert.match(row.textContent, /Jenny is still working here\./);
  page.running.now = false;
  await page.tick();
  assert.equal(row.disabled, false);
  assert.match(row.textContent, /Nothing is deleted\./);
});

test('nothing is read after the sheet has closed', async (t) => {
  const page = how(t, { handlers: { 'chat.compact': () => ({ state: 'running' }), 'chat.work': () => ({ compact: { state: 'running' } }) } });
  await page.tap('[data-action="how-summarize"]');
  const before = page.sent('chat.work').length;
  page.close();
  await page.tick();
  assert.equal(page.sent('chat.work').length, before);
});

const HELPER = { helper_id: 'h1', title: '<img src=x onerror=1>', state: 'running', model: 'm', step: 'Reading <b>files</b>', started_at: 0, ended_at: null, can_stop: true };
const JOB = { job_id: 'j1', command: '<script>npm run dev</script>', state: 'completed', started_at: 1000, ended_at: 2000, exit_code: 0, address: 'http://localhost:3000', can_stop: false };
const work = (helpers = [], jobs = []) => ({ helpers, jobs, compact: { state: '', reason: '' } });

function jobsSheet(t, handlers) {
  const page = rig(t, handlers);
  const close = openChatWork(page.doc, page.host, { transport: page.transport, jt, sessionId: 's1' });
  return { ...page, close };
}

test('helpers and jobs: words for each state, hostile text stays text, and a row keeps its node over a refresh', async (t) => {
  let answer = work([HELPER], [JOB]);
  const page = jobsSheet(t, { 'chat.work': () => answer });
  assert.match(page.q('[data-role="sheet"]').textContent, /Loading helpers and jobs/);
  await settle();
  const helper = page.q('[data-id="h1"]');
  const main = helper.querySelector('.rp-row');
  assert.match(helper.textContent, /<img src=x onerror=1>.*Working · for \d+m \d\ds.*Reading <b>files<\/b>/);
  assert.ok(helper.querySelector('.rp-sprite'));
  assert.match(page.q('[data-id="j1"]').textContent, /<script>npm run dev<\/script>.*Done · ended .*http:\/\/localhost:3000/);
  assert.equal(page.q('[data-id="j1"] [data-action="work-stop"]'), null);
  assert.equal(page.doc.querySelector('[data-role="sheet"] :is(img, script, b, a)'), null);

  assert.equal(main.getAttribute('aria-expanded'), 'false');
  main.click();
  main.focus();
  answer = work([{ ...HELPER, state: 'promoted', can_stop: false, step: '' }, { ...HELPER, helper_id: 'h2', state: 'queued', started_at: null }], [{ ...JOB, state: 'killing' }]);
  await page.tick();
  assert.equal(page.q('[data-id="h1"]'), helper);
  assert.equal(page.doc.activeElement, main);
  assert.equal(main.getAttribute('aria-expanded'), 'true');
  assert.match(helper.textContent, /Opened as a chat/);
  assert.equal(helper.querySelector('.rp-sprite'), null);
  assert.match(page.q('[data-id="h2"]').textContent, /Waiting/);
  assert.match(page.q('[data-id="j1"]').textContent, /Stopping/);

  const words = { stopping: 'Stopping', waiting: 'Needs you', failed: 'Failed', cancelled: 'Stopped', killed: 'Stopped', unknown: 'Stopped' };
  for (const [state, word] of Object.entries(words)) {
    answer = work([{ ...HELPER, state }]);
    await page.tick();
    assert.ok(page.q('[data-id="h1"]').textContent.includes(word), state);
  }
  assert.equal(page.q('[data-section="jobs"]').hidden, true);
});

test('Stop is busy until the next read, and a refusal is one line', async (t) => {
  let answer = work([HELPER], [{ ...JOB, state: 'running', ended_at: null, can_stop: true }]);
  let stopJob = refuse('invalid_request', 'not_running');
  const page = jobsSheet(t, { 'chat.work': () => answer, 'chat.helper_stop': () => ({ stopping: true }), 'chat.job_stop': () => stopJob() });
  await settle();
  const stop = page.q('[data-id="h1"] [data-action="work-stop"]');
  await page.tap('[data-id="h1"] [data-action="work-stop"]');
  await page.tap('[data-id="h1"] [data-action="work-stop"]');
  assert.deepEqual(page.sent('chat.helper_stop'), [{ session_id: 's1', helper_id: 'h1' }]);
  assert.equal(stop.getAttribute('aria-busy'), 'true');
  await page.tick();
  assert.equal(stop.hasAttribute('aria-busy'), false);

  await page.tap('[data-id="j1"] [data-action="work-stop"]');
  assert.deepEqual(page.sent('chat.job_stop'), [{ session_id: 's1', job_id: 'j1' }]);
  assert.equal(page.q('[data-role="work-notice"]').textContent, 'It had already finished.');
  assert.equal(page.q('[data-id="j1"] [data-action="work-stop"]').hasAttribute('aria-busy'), false);
  stopJob = refuse('check_needed');
  await page.tap('[data-id="j1"] [data-action="work-stop"]');
  assert.equal(page.q('[data-role="work-notice"]').textContent, '');
});

test('empty, a failed first read with Try again, a later failure keeps what is shown; no read while hidden or closed', async (t) => {
  let answer = refuse('network');
  const page = jobsSheet(t, { 'chat.work': () => answer() });
  await settle();
  assert.match(page.q('[data-role="sheet"]').textContent, /Could not reach your PC\./);
  await page.tick();
  assert.equal(page.sent('chat.work').length, 1);
  answer = () => work();
  await page.tap('[data-action="retry-work"]');
  assert.match(page.q('[data-role="sheet"]').textContent, /No helpers or jobs in this chat\./);
  answer = () => work([HELPER]);
  await page.tick();
  answer = refuse('network');
  await page.tick();
  assert.ok(page.q('[data-id="h1"]'));
  const read = page.sent('chat.work').length;
  Object.defineProperty(page.doc, 'hidden', { configurable: true, value: true });
  await page.tick();
  assert.equal(page.sent('chat.work').length, read);
  delete page.doc.hidden;
  page.close();
  await page.tick();
  assert.equal(page.sent('chat.work').length, read);
});
