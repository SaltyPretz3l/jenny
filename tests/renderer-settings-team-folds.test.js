'use strict';

// new-test-file: the Settings > Team section test is at the line cap; this covers a surface of its own (row 168):
// the connected owner's summary line and folded groups.

const test = require('node:test');
const assert = require('node:assert/strict');
const { OTHER, flush, snapshot, memberTeam, hostState, harness } = require('./helpers/team-settings-harness');

const FOLDED = ['GPU use', 'Activity', 'Join another team', 'Ownership and shutdown', 'Delete'];
const ownerPage = (t, over = {}) => { const h = harness({ host: hostState(over.host), teams: [snapshot()], answers: over.answers }); t.after(h.restore); return h; };
const foldTitles = (h) => h.qa('details.settings-fold > summary').map((s) => s.firstChild.textContent.trim());

test('the connected owner sees a summary line under the status and the rarely used groups folded', async (t) => {
  const h = ownerPage(t, { host: { key: 'ok', direct_port: 4567, internet: null } });
  await flush();
  const facts = h.qa('ul.team-set-summary > li').map((li) => [li.querySelector('a').dataset.teamJump, li.querySelector('span').textContent, li.querySelector('b').textContent]);
  assert.deepEqual(facts, [['people', 'People', '3 of 8 · 1 waiting'], ['network', 'Joining', 'This network only'],
    ['share', 'This PC’s GPU', 'Not shared'], ['devices', 'Your devices', '1 of 3']]);
  assert.ok(h.q('.team-set-status + ul.team-set-summary'), 'directly under the status line');
  assert.deepEqual(foldTitles(h), FOLDED);
  assert.deepEqual(h.qa('details.settings-fold').map((el) => el.dataset.teamFold), ['use', 'activity', 'join', 'ownership', 'delete']);
  assert.equal(h.q('details.settings-fold .settings-fold-count').textContent, 'last 7 days');
  for (const id of ['invite', 'people', 'devices', 'share']) assert.equal(h.q(`[data-team-group="${id}"]`).closest('details'), null, `${id} stays open`);
  assert.equal(h.q('details.settings-fold').open, false, 'folds start closed');
  assert.deepEqual(h.headings().filter((x) => FOLDED.includes(x)), FOLDED, 'headings stay in the DOM, in order');
});

test('summary facts that cannot be told are left out; the Joining fact names the internet when it is on', async (t) => {
  const h = ownerPage(t, { host: { key: 'ok', direct_port: 4567, internet: { relay_url: 'https://relay.example.net', has_token: false } }, answers: { deviceList: { ok: false, error: { code: 'x', reason: 'x' } } } });
  await flush();
  const value = (id) => h.q(`[data-team-jump="${id}"] b`)?.textContent;
  assert.equal(value('network'), 'Over the internet');
  assert.equal(value('people'), '3 of 8 · 1 waiting');
  const none = ownerPage(t);
  await flush();
  assert.equal(none.q('[data-team-jump="network"]'), null, 'no Network group, no Joining fact');
});

test('a fold the person opened stays open across a store push; Stop opens a modal without forcing the fold open', async (t) => {
  const h = ownerPage(t);
  await flush();
  const fold = h.q('details[data-team-fold="activity"]');
  fold.open = true;
  fold.dispatchEvent(new h.window.Event('toggle'));
  h.listeners.state({ teams: [snapshot({ team_name: 'Studio 2' })] });
  await flush();
  assert.equal(h.q('details[data-team-fold="activity"]').open, true);
  assert.equal(h.q('details[data-team-fold="delete"]').open, false);
  h.click('[data-team-group="ownership"] [data-team-action="stop"]');
  assert.equal(h.q('.team-set-confirm'), null);
  assert.match(h.modal('[role="dialog"]').textContent, /Everyone else in the team is disconnected now/);
  assert.equal(h.q('details[data-team-fold="ownership"]').open, false);
  h.modal('[data-step-modal-action="cancel"]').click();
  assert.equal(h.sent('hostStop').length, 0);
});

test('a member of a team hosted elsewhere, a stopped server and no team keep flat groups: no summary, no fold', async (t) => {
  const pages = [harness({ teams: [memberTeam()] }), harness({ host: hostState({ state: 'stopped' }), teams: [snapshot()] }), harness()];
  for (const h of pages) { t.after(h.restore); await flush(); assert.equal(h.q('.team-set-summary'), null); assert.equal(h.q('details.settings-fold'), null); }
});

test('a summary fact focuses its group heading; a group in a closed fold opens first', async (t) => {
  const h = ownerPage(t);
  await flush();
  h.click('[data-team-jump="devices"]');
  assert.equal(h.window.document.activeElement.id, 'teamGroup-devices');
  assert.equal(h.window.document.activeElement.getAttribute('tabindex'), '-1');
  const jump = h.window.document.createElement('a');
  jump.setAttribute('data-team-jump', 'activity');
  h.q('ul.team-set-summary').appendChild(jump);
  jump.click();
  assert.equal(h.q('details[data-team-fold="activity"]').open, true);
  assert.equal(h.window.document.activeElement.id, 'teamGroup-activity');
});

// Team polish (C9): a fold is forced open only where a note first shows, then follows the person's toggle.
test('a fold the person closes stays closed while its note is still shown, and opens again for a new one', async (t) => {
  const h = ownerPage(t);
  await flush();
  h.click('[data-team-group="join"] [data-team-action="join"]');
  const fold = () => h.q('details[data-team-fold="join"]');
  assert.equal(fold().open, true, 'forced open where the note first shows');
  fold().open = false;
  fold().dispatchEvent(new h.window.Event('toggle'));
  h.listeners.state({ teams: [snapshot({ team_name: 'Studio 2' })] });
  await flush();
  assert.ok(fold().querySelector('.team-set-note'), 'the note is still there');
  assert.equal(fold().open, false, 'the redraw does not open it again');
  h.section._live.errors.join = '';
  h.listeners.state({ teams: [snapshot({ team_name: 'Studio 3' })] });
  await flush();
  h.click('[data-team-group="join"] [data-team-action="join"]');
  assert.equal(fold().open, true, 'a new note opens it again');
});

test('Hand over ownership jumps to People', async (t) => {
  const h = ownerPage(t);
  await flush();
  const jump = h.q('[data-team-group="ownership"] [data-team-jump="people"]');
  assert.ok(jump, 'the row has a way to People');
  assert.equal(jump.textContent.trim(), 'Go to People');
  jump.click();
  assert.equal(h.window.document.activeElement.id, 'teamGroup-people');
});

// Team polish (C9): the stop-sharing question goes when nothing is serving.
test('the stop-sharing question is cleared when sharing is no longer serving', async (t) => {
  const sharing = (state) => ({ team_id: OTHER, state, serving_since: state === 'serving' ? Date.now() : null, models: ['m1'], engine: 'llama-server' });
  const h = harness({ teams: [memberTeam({ label: 'Tower' })] });
  t.after(h.restore);
  await flush();
  h.listeners.state({ teams: [memberTeam({ label: 'Tower' })], sharing: sharing('serving'), pools: {} });
  await flush();
  h.click('#teamShareGpu');
  await flush();
  assert.ok(h.modal('[data-step-modal-action="share-after"]'), 'the question is open while a request runs');
  h.listeners.state({ teams: [memberTeam({ label: 'Tower' })], sharing: sharing('idle'), pools: {} });
  await flush();
  assert.equal(h.modal(), null, 'the request ended: nothing to ask');
});

// A team project's page (renderer-team-project-page.js) draws its folds and its summary line with these two builders.
test('the fold and the summary line are one markup for this page and a project page', () => {
  const view = require('../renderer/shell/renderer-settings-team-view');
  assert.equal(view.foldMarkup('rules', { title: 'Always allowed', count: '2', body: '<section></section>', open: true, summaryId: 'teamProjectFold_rules' }),
    '<details class="settings-fold inv-disclosure" data-team-fold="rules" open><summary id="teamProjectFold_rules">Always allowed<span class="settings-fold-count">2</span></summary><section></section></details>');
  assert.equal(view.foldMarkup('use', { title: 'GPU use', body: '' }), '<details class="settings-fold inv-disclosure" data-team-fold="use"><summary>GPU use</summary></details>');
  const facts = [{ id: 'members', label: 'Members', value: '3 & you' }];
  assert.equal(view.summaryLine(facts), '<ul class="team-set-summary"><li><a href="#" data-team-jump="members"><span>Members</span><b>3 &amp; you</b></a></li></ul>');
  assert.match(view.summaryLine(facts, (id) => `data-project-action="summary-jump" data-jump="${id}"`), /<a href="#" data-project-action="summary-jump" data-jump="members">/);
  assert.equal(view.summaryLine([]), '');
});

// Ollama offers the models the sharer chose, loaded or not: the share line does not call them running. (Here because the
// sharing test file is at the line cap.)
test('the share line for Ollama says a model loads when a request needs it', async (t) => {
  const h = harness({ teams: [memberTeam({ label: 'Tower' })] });
  t.after(h.restore);
  await flush();
  h.listeners.state({ teams: [memberTeam({ label: 'Tower' })], sharing: { team_id: OTHER, state: 'idle', serving_since: null, models: ['m1', 'm2'], engine: 'Ollama' }, pools: {} });
  await flush();
  assert.equal(h.q('.team-share-offers').textContent.replace(/\s+/g, ' ').trim(), 'Offers m1 and m2 from Ollama on Tower. Ollama loads a model when a request needs it.');
  assert.equal(h.qa('.team-share-offers code').length, 2, 'each model in code');
});
