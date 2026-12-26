'use strict';

// new-test-file: renderer-team-project-at-work.js is a new section of the left column, and the column's own file is at the line cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { S1, S3, openProjects: openHarness, flush } = require('./helpers/team-project-renderer-host');
const { entries, sectionHtml } = require('../renderer/team/renderer-team-project-at-work');
const prefs = require('../renderer/team/renderer-team-list-prefs');

const openProjects = async (options) => { prefs.reset(); return openHarness(options); };
const label = (el) => el.getAttribute('aria-label');

// Row 271 (X2): one list of what Jenny is doing now, above the GPUs; what waits for a person first; gone when nothing runs.
test('Jenny at work lists the chats where something runs or waits, opens one, folds, and goes when it is over', async (t) => {
  const { h, push } = await openProjects();
  t.after(h.restore);
  const section = () => h.view.q('[data-team-at-work]');
  const rows = () => [...section().querySelectorAll('[data-team-tab-action="conv-open"]')];
  assert.equal(section(), null, 'nothing runs: no section');
  push({ kind: 'activity', session_id: S1, approvals: 0, running: true });
  push({ kind: 'activity', session_id: S3, approvals: 2, running: true });
  await flush();
  assert.deepEqual(rows().map((el) => el.dataset.sessionId), [S3, S1], 'an approval that waits comes before a running turn');
  assert.deepEqual(rows().map(label), ['Contrast checker, palette-tools, 2 approvals waiting', 'Palette loader cleanup, jenny-site, Working']);
  assert.equal(section().parentElement.className, 'team-aside', 'below the projects, so a turn that starts moves no row above it');
  rows()[1].click();
  await flush();
  assert.equal(rows()[1].getAttribute('aria-current'), 'true', 'its chat is open');
  h.view.q('[data-team-section="at_work"] .team-label-fold').click();
  assert.deepEqual([section().dataset.folded, rows().length], ['true', 0]);
  push({ kind: 'activity', session_id: S1, approvals: 0, running: false });
  push({ kind: 'activity', session_id: S3, approvals: 0, running: false });
  await flush();
  assert.equal(section(), null);
});

test('a list not read yet, or that failed, has no entries', () => {
  for (const pv of [null, { loaded: false }, { loaded: true, error: 'no' }]) assert.deepEqual([entries(pv), sectionHtml(pv)], [[], '']);
});
