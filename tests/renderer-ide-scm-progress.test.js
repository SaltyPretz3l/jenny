'use strict';
// renderer-ide-scm-progress.js (row 269): the block a long Git step shows - a clock, a bar
// that fills only from a real number, the quiet hint, live output and Cancel.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createScmProgress, formatClock } = require('../renderer/features/renderer-ide-scm-progress');
const actionButton = require('../renderer/inventory/action-button');

function setup(t, { kind = 'commit', begin = { title: 'Running commit checks' }, cancelled = true, client } = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const { document } = new JSDOM('<body><div id="host"></div></body>').window;
  const host = document.getElementById('host');
  const cancels = [];
  const listeners = new Set();
  const progress = createScmProgress({
    kind, actionButton, getHost: () => host,
    client: client === undefined ? {
      onOperationProgress: (handler) => { listeners.add(handler); return () => listeners.delete(handler); },
      cancelOperation: async (payload) => { cancels.push(payload.operationId); return { ok: true, cancelled }; },
    } : client,
  });
  const operationId = progress.begin(begin);
  host.innerHTML = progress.mountMarkup();
  progress.paint();
  const q = (selector) => host.querySelector(selector);
  return {
    document, host, progress, operationId, cancels, listeners, q,
    emit: (event) => { for (const fn of listeners) fn({ operationId, phase: 'running', ...event }); },
    line: () => q('.ide-scm-progress-line').textContent,
    seconds: (n) => t.mock.timers.tick(n * 1000),
    click: (action) => progress.handleAction(action),
  };
}
const moving = (s) => s.q('.ide-scm-progress-bar').classList.contains('ide-scm-progress-bar--moving');

test('the clock counts and the bar claims nothing until there is a real count', (t) => {
  const s = setup(t);
  assert.match(s.operationId, /^[A-Za-z0-9-]{8,64}$/);
  assert.equal(s.q('.ide-scm-progress-title').textContent, 'Running commit checks');
  assert.equal(moving(s), true);
  assert.equal(s.q('[role="progressbar"]').hasAttribute('aria-valuenow'), false);
  s.seconds(34);
  assert.equal(s.q('.ide-scm-progress-time').textContent, '34 s');
  s.emit({ line: 'RUN [7/50] check_no_utf8_bom.py', step: 7, total: 50, label: 'no utf8 bom' });
  assert.equal(moving(s), false);
  assert.equal(s.line(), '7 of 50 · no utf8 bom');
  assert.equal(s.q('.ide-scm-progress-bar').style.getPropertyValue('--progress'), '14%');
  assert.equal(formatClock(154_000), '2 min 34 s');
});

test('a full bar never turns into the danger tone', (t) => {
  const s = setup(t);
  s.emit({ line: 'x', step: 50, total: 50 });
  assert.doesNotMatch(s.q('.ide-scm-progress-bar').className, /--(danger|warning)/);
});

test('60 quiet seconds turn it amber and name the step; new output clears it', (t) => {
  const s = setup(t);
  s.emit({ line: 'a', step: 7, total: 50, label: 'no utf8 bom' });
  s.seconds(59);
  assert.equal(s.q('.ide-scm-dot--warn'), null);
  s.seconds(9);
  assert.equal(s.line(), 'Nothing new for 1 min 8 s. It may be stuck on “no utf8 bom”.');
  assert.ok(s.q('.ide-scm-dot--warn') && s.q('.ide-scm-progress-bar--quiet'));
  const said = s.q('.sr-only').textContent;
  assert.match(said, /may be stuck/);
  s.seconds(5);
  assert.equal(s.q('.sr-only').textContent, said, 'announced once, not every second');
  s.emit({ line: 'b', step: 8, total: 50, label: 'no mojibake' });
  assert.equal(s.q('.ide-scm-dot--warn'), null);
  assert.equal(s.line(), '8 of 50 · no mojibake');
});

test('a network step that says nothing for 5 seconds is waiting for Git\'s sign-in, never "stuck"', (t) => {
  const s = setup(t, { kind: 'net', begin: { title: 'Pushing to origin…' } });
  s.seconds(4);
  assert.equal(s.line(), '');
  s.seconds(120);
  assert.match(s.line(), /Waiting for Git’s sign-in/);
  assert.equal(s.q('.ide-scm-dot--warn'), null);
  s.emit({ line: 'Writing objects: 45% (14/31)', percent: 45 });
  assert.equal(s.line(), 'Writing objects: 45% (14/31)');
  assert.equal(s.q('.ide-scm-progress-bar').style.getPropertyValue('--progress'), '45%');
  s.seconds(61);
  assert.match(s.line(), /stuck on the last step/);
});

test('output opens on demand, keeps the last 40 lines and is patched in place', (t) => {
  const s = setup(t);
  const block = s.q('.ide-scm-progress');
  s.emit({ line: 'l49', lines: Array.from({ length: 50 }, (_, i) => `l${i}`) });
  assert.equal(s.q('.ide-scm-progress-log').hidden, true);
  s.click('commit-output');
  assert.equal(s.q('.ide-scm-progress-log').textContent.split('\n').length, 40);
  assert.equal(s.q('[data-ide-scm-action="commit-output"]').textContent, 'Hide output');
  // A panel re-render writes a fresh mount: the same element moves into it.
  s.host.innerHTML = s.progress.mountMarkup();
  s.progress.paint();
  assert.equal(s.q('.ide-scm-progress'), block);
});

test('Cancel stops exactly this step once; a miss lets the owner try again', async (t) => {
  const s = setup(t);
  assert.equal(s.click('commit-cancel'), true);
  s.click('commit-cancel');
  assert.deepEqual(s.cancels, [s.operationId]);
  assert.equal(s.q('[data-ide-scm-action="commit-cancel"]').disabled, true);
  assert.equal(s.click('net-cancel'), false, 'another block\'s action');

  t.mock.timers.reset();
  const missed = setup(t, { cancelled: false });
  missed.click('commit-cancel');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(missed.q('[data-ide-scm-action="commit-cancel"]').disabled, false);
});

test('once files start to change there is no Cancel', (t) => {
  const s = setup(t, { kind: 'net', begin: { title: 'Pulling from origin…' } });
  s.emit({ phase: 'network' });
  assert.ok(s.q('[data-ide-scm-action="net-cancel"]'));
  s.emit({ phase: 'applying' });
  assert.equal(s.q('[data-ide-scm-action="net-cancel"]'), null);
  assert.equal(s.line(), 'Updating your files');
});

test('events of another step are ignored, and ending releases the listener and the timer', (t) => {
  const s = setup(t);
  for (const fn of s.listeners) fn({ operationId: 'someone-else', line: 'no', step: 1, total: 2 });
  assert.equal(s.line(), '');
  s.progress.end();
  assert.equal(s.listeners.size, 0);
  assert.equal(s.progress.mountMarkup(), '');
  s.seconds(5);
  assert.equal(s.q('.ide-scm-progress-time').textContent, '0 s');
});

test('without a bridge it still shows the clock, and offers no Cancel', (t) => {
  const s = setup(t, { client: null });
  assert.equal(s.operationId, undefined);
  s.seconds(3);
  assert.equal(s.q('.ide-scm-progress-time').textContent, '3 s');
  assert.equal(s.q('[data-ide-scm-action="commit-cancel"]'), null);
});
