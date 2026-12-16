'use strict';

// new-test-file: the Team tab's start page (row 168, slice S3) is a new surface with its own module
// (renderer/team/renderer-team-start.js), and renderer-team-tab.test.js is near its line cap.
//
// The Team tab with no team: the rail tab is there whenever the `team` flag is on, the start page hosts or joins a
// team, and with no team data on disk (E50) nothing loads or asks main anything until the person opens the tab, then
// presses Start the team or Join. Through the real top rail, shell, gate, stores and tab over a stubbed bridge.

const test = require('node:test');
const assert = require('node:assert/strict');
const { TEAM, flush, snapshot, memberTeam, hostState, NONE, harness, shell } = require('./helpers/team-settings-harness');

const manifest = () => require('../renderer/shell/renderer-settings-script-manifest');
const words = () => require('../renderer/shell/renderer-settings-team-strings');
const srcs = (...lists) => lists.flatMap((list) => list.map(([src]) => src));
const START_SRC = 'renderer/team/renderer-team-start.js';
const HEADING = 'Work with people you trust';
const INVITE = 'jteam2_' + 'A'.repeat(100); // a well-formed shape; the checksum is main's to judge

const startPage = (h) => h.view.q('.team-start');
const heading = (h) => h.view.q('.team-start h2')?.textContent;
const field = (h, id) => h.view.q('#' + id);
function type(h, id, value) {
  const input = field(h, id);
  input.value = value;
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
}
const button = (h, action) => h.view.q(`[data-team-tab-action="${action}"]`);
const note = (h, place) => h.view.q(`[data-team-start-note="${place}"]`)?.textContent || '';
const errorText = (h, key) => h.view.q(`[data-team-start-error="${key}"]`)?.textContent || '';
const active = (h) => h.window.document.activeElement;
function fillNames(h, name = 'Olive Owner', pc = 'Desk') { type(h, 'teamStartName', name); type(h, 'teamStartPc', pc); }

// The Team tab opened with Ctrl+6 over a shell with the flag on.
async function openTab(t, options = {}, shellOptions = {}) {
  const h = harness({ show: false, ...options });
  t.after(h.restore);
  const s = shell(h, shellOptions);
  await flush();
  s.press('6');
  await flush();
  return { h, s };
}

// ------------------------------------------------------------ availability

test('E50 no team data: nothing at startup; the tab is in the rail; opening it loads the tab and shows the start page with no bridge call', async (t) => {
  const h = harness({ show: false });
  t.after(h.restore);
  const s = shell(h, { teamData: false });
  await flush();
  assert.deepEqual(s.requested, [], 'no team script at startup');
  assert.deepEqual(h.calls, []);
  assert.equal(h.listeners.state, null);
  assert.equal(h.listeners.host, null);
  assert.ok(s.tabs().includes('team'), 'the Team tab is in the rail');
  assert.equal(s.press('6').defaultPrevented, true, 'Ctrl+6 opens it');
  await flush();
  assert.equal(s.state.ui.activeView, 'team');
  for (const src of srcs(manifest().teamGate, manifest().teamStore, manifest().teamTab)) assert.ok(s.requested.includes(src), src);
  assert.ok(srcs(manifest().teamTab).includes(START_SRC), 'the start page loads with the tab');
  assert.equal(heading(h), HEADING);
  assert.equal(h.view.q('.team-shell').dataset.column, 'none');
  assert.deepEqual(h.calls, [], 'still no bridge call');
  assert.equal(h.listeners.state, null);
  assert.equal(h.listeners.host, null);
  assert.equal(h.listeners.chat, null, 'no chat push listener before a first Start or Join');
});

test('team data but no team: the tab opens on the start page after the one hostStatus and status read', async (t) => {
  const { h, s } = await openTab(t);
  assert.equal(s.state.ui.activeView, 'team');
  assert.deepEqual(h.calls.slice(0, 2).map((call) => call.method).sort(), ['hostStatus', 'status']);
  assert.deepEqual(h.methodNames(), ['hostStatus', 'status']);
  assert.equal(heading(h), HEADING);
  assert.match(h.view.text(), /Host a team on this PC or join someone else’s/);
  for (const id of ['teamStartName', 'teamStartPc', 'teamStartTeam']) assert.equal(field(h, id).getAttribute('maxlength'), '40', id);
  assert.equal(field(h, 'teamStartInvite').getAttribute('maxlength'), '512');
  assert.equal(field(h, 'teamStartInvite').getAttribute('placeholder'), 'jteam2_…');
  assert.equal(button(h, 'start-host').textContent.trim(), 'Start the team');
  assert.equal(button(h, 'start-join').textContent.trim(), 'Join');
  button(h, 'open-settings').click();
  assert.deepEqual(h.opened, ['team'], 'Restore a team from a file opens Settings > Team');
});

test('the flag off: no tab, no script and no bridge call', async (t) => {
  const h = harness({ show: false });
  t.after(h.restore);
  const s = shell(h, { flag: false });
  await flush();
  assert.equal(s.tabs().includes('team'), false);
  assert.equal(s.press('6').defaultPrevented, false);
  await flush();
  assert.deepEqual(s.requested, []);
  assert.deepEqual(h.calls, []);
});

// ---------------------------------------------------------------- actions

test('Start the team sends exactly hostDeploy with the trimmed names, then shows the hosted team', async (t) => {
  let deployed = false;
  const { h } = await openTab(t, { answers: {
    hostDeploy: () => { deployed = true; return { ok: true, host: hostState() }; },
    hostStatus: () => ({ ok: true, host: deployed ? hostState() : NONE }),
    status: () => ({ ok: true, teams: deployed ? [snapshot()] : [] }),
  } });
  fillNames(h, '  Olive Owner ', ' Desk  ');
  type(h, 'teamStartTeam', '  Studio ');
  button(h, 'start-host').click();
  button(h, 'start-host').click();
  await flush();
  await flush();
  assert.equal(h.sent('hostDeploy').length, 1, 'one call');
  assert.deepEqual(h.sent('hostDeploy')[0].payload, { name: 'Studio', display_name: 'Olive Owner', label: 'Desk' });
  assert.equal(startPage(h), null, 'the start page is gone');
  assert.ok(h.view.q('nav.team-panel'), 'the hosted team\'s view');
  assert.match(h.view.text(), /Studio/);
  assert.ok(h.view.q('[data-team-region="overview"]'), 'the tab opens on Overview right after Start the team, though the roster is not alone');
});

test('Start the team with no team name, or no names, sends nothing and says why under its own column', async (t) => {
  const { h } = await openTab(t);
  fillNames(h);
  button(h, 'start-host').click();
  await flush();
  assert.equal(h.sent('hostDeploy').length, 0);
  assert.equal(errorText(h, 'teamName'), 'Team name: use 1 to 40 characters with no hidden characters.');
  assert.equal(errorText(h, 'invite'), '');
  type(h, 'teamStartTeam', 'Studio');
  type(h, 'teamStartName', '   ');
  button(h, 'start-host').click();
  await flush();
  assert.equal(h.sent('hostDeploy').length, 0);
  assert.equal(errorText(h, 'displayName'), 'Your name: use 1 to 40 characters with no hidden characters.');
  assert.equal(field(h, 'teamStartTeam').value, 'Studio', 'the typed team name survives the rewrite');
  assert.equal(field(h, 'teamStartPc').value, 'Desk');
});

test('Join sends exactly join with the code and names, then shows Waiting to be let in', async (t) => {
  let joined = false;
  const { h } = await openTab(t, { answers: {
    join: () => { joined = true; return { ok: true }; },
    status: () => ({ ok: true, teams: joined ? [memberTeam({ state: 'pending', member_state: 'pending' })] : [] }),
  } });
  fillNames(h);
  type(h, 'teamStartInvite', ` ${INVITE} `);
  button(h, 'start-join').click();
  await flush();
  await flush();
  assert.equal(h.sent('join').length, 1);
  assert.deepEqual(h.sent('join')[0].payload, { invite: INVITE, display_name: 'Olive Owner', label: 'Desk' });
  assert.equal(h.view.q('.team-state h2').textContent, 'Waiting to be let in');
});

test('a refused Join says its sentence under Join, gives the button back and keeps the typed code', async (t) => {
  const error = { code: 'CMP-TEAM-0003', reason: 'team_invite_malformed' };
  const { h } = await openTab(t, { answers: { join: { ok: false, error } } });
  fillNames(h);
  type(h, 'teamStartInvite', INVITE);
  button(h, 'start-join').click();
  assert.equal(button(h, 'start-join').disabled, true, 'busy while the call runs');
  await flush();
  assert.equal(note(h, 'join'), words().errorText(error));
  assert.equal(button(h, 'start-join').disabled, false);
  assert.equal(field(h, 'teamStartInvite').value, INVITE);
  assert.equal(heading(h), HEADING);
  type(h, 'teamStartInvite', '');
  button(h, 'start-join').click();
  await flush();
  assert.equal(h.sent('join').length, 1, 'an empty code sends nothing');
  assert.equal(errorText(h, 'invite'), 'Paste the invite code you were sent.');
});

test('typed text is still in its field after a store push redraws the view', async (t) => {
  const { h } = await openTab(t);
  fillNames(h, 'Olive', 'Desk');
  type(h, 'teamStartTeam', 'Studio');
  type(h, 'teamStartInvite', 'jteam2_HALF');
  const before = field(h, 'teamStartName');
  h.listeners.state({ teams: [] });
  h.listeners.host({ ...NONE, since: 2 });
  await flush();
  assert.equal(field(h, 'teamStartName'), before, 'the markup did not change, so it was not rewritten');
  assert.deepEqual(['teamStartName', 'teamStartPc', 'teamStartTeam', 'teamStartInvite'].map((id) => field(h, id).value), ['Olive', 'Desk', 'Studio', 'jteam2_HALF']);
});

test('drafts are cleared when the view is hidden', async (t) => {
  const { h, s } = await openTab(t);
  type(h, 'teamStartTeam', 'Studio');
  s.press('2');
  s.press('6');
  await flush();
  assert.equal(field(h, 'teamStartTeam').value, '');
});

test('Force local: both buttons are greyed with the state line, said once on the page, and nothing is sent', async (t) => {
  const { h } = await openTab(t, { answers: { status: { ok: true, teams: [], force_local: true } } });
  const line = words().forceLocalText();
  for (const action of ['start-host', 'start-join']) {
    assert.equal(button(h, action).disabled, true, action);
    assert.equal(button(h, action).getAttribute('title'), line, action);
  }
  assert.equal(h.view.text().split(line).length - 1, 1, 'the sentence once');
  fillNames(h);
  type(h, 'teamStartTeam', 'Studio');
  type(h, 'teamStartInvite', 'jteam2_X');
  button(h, 'start-host').click();
  button(h, 'start-join').click();
  await flush();
  assert.equal(h.sent('hostDeploy').length + h.sent('join').length, 0);
});

test('E50: the first Join on the start page ends the quiet state: the store follows the pushes and reads, and the gate learns of team data', async (t) => {
  let joined = false;
  const { h, s } = await openTab(t, { answers: {
    join: () => { joined = true; return { ok: true }; },
    status: () => ({ ok: true, teams: joined ? [memberTeam({ state: 'pending', member_state: 'pending' })] : [] }),
  } }, { teamData: false });
  assert.deepEqual(h.calls, []);
  fillNames(h);
  type(h, 'teamStartInvite', INVITE);
  button(h, 'start-join').click();
  await flush();
  await flush();
  assert.equal(h.calls[0].method, 'join');
  assert.ok(h.listeners.state && h.listeners.host, 'the store follows the pushes');
  assert.ok(h.sent('status').length >= 1 && h.sent('hostStatus').length >= 1);
  assert.equal(h.view.q('.team-state h2').textContent, 'Waiting to be let in');
  assert.equal(s.state.ui.activeView, 'team');
  assert.ok(s.tabs().includes('team'));
});

// ---------------------------------------------------------- stopped server

test('a stopped server with known names: Start sends hostDeploy with them; a failure says why in the state\'s note', async (t) => {
  // The team row of the hosted team, carrying the names saved with the membership, in a state the tab does not offer.
  const row = { team_id: TEAM, state: 'needs_repair', reason: 'team_client_file_unreadable', display_name: 'Olive Owner', label: 'Desk' };
  let refuse = true;
  const { h } = await openTab(t, { host: hostState({ state: 'stopped' }), teams: [row], answers: {
    hostDeploy: () => (refuse ? { ok: false, error: { code: 'CMP-TEAM-0006', reason: 'team_host_start_failed' } } : { ok: true, host: hostState() }),
  } });
  assert.equal(h.view.q('.team-srv h2').textContent, 'Studio');
  assert.deepEqual(h.view.qa('.team-srv__acts button').map((el) => el.textContent.trim()), ['Start']);
  button(h, 'start-server').click();
  assert.equal(button(h, 'start-server').disabled, true);
  await flush();
  assert.deepEqual(h.sent('hostDeploy').map((call) => call.payload), [{ name: 'Studio', display_name: 'Olive Owner', label: 'Desk' }]);
  assert.ok(h.view.q('.team-srv [data-team-server-note="start"]').textContent.length > 0,'one sentence in the state\'s note');
  assert.equal(button(h, 'start-server').disabled, false);
  refuse = false;
  button(h, 'start-server').click();
  await flush();
  assert.equal(h.sent('hostDeploy').length, 2);
});

test('a stopped server without the names: Start greyed with its reason, and Open Team settings', async (t) => {
  const { h } = await openTab(t, { host: hostState({ state: 'stopped' }), teams: [] });
  assert.equal(h.view.q('.team-srv h2').textContent, 'Studio');
  assert.equal(button(h, 'start-server').disabled, true, 'Start is there, greyed, with its reason');
  assert.deepEqual(h.view.qa('.team-srv__acts button').map((el) => el.textContent.trim()), ['Start', 'Open Team settings']);
  assert.ok(h.view.q('[data-team-server="why"]').textContent.length > 0);
});

test('a stopped server whose key is lost, or under Force local, has no working Start', async (t) => {
  const row = { team_id: TEAM, state: 'needs_repair', reason: 'team_client_file_unreadable', display_name: 'Olive Owner', label: 'Desk' };
  const lost = await openTab(t, { host: hostState({ state: 'stopped', key: 'missing' }), teams: [row] });
  assert.equal(button(lost.h, 'start-server').disabled, true, 'greyed, not hidden');
  const held = await openTab(t, { host: hostState({ state: 'stopped' }), teams: [row], answers: { status: { ok: true, teams: [row], force_local: true } } });
  const start = button(held.h, 'start-server');
  assert.ok(start === null || start.disabled === true, 'never pressable while Force local is on');
});

test('a throw while Join is being sent gives the button back: the next press sends again', async () => {
  const start = require('../renderer/team/renderer-team-start');
  start.reset();
  let calls = 0;
  let renders = 0;
  const store = { forceLocal: () => false, wake: () => false, call: async () => { calls += 1; return { ok: false, error: { reason: 'team_unavailable' } }; },
    seed() {}, snapshot: () => ({ host: null, teams: [] }), refreshAll: async () => {} };
  const ctx = { store, render() { renders += 1; if (renders === 1) throw new Error('redraw failed'); }, target: null };
  await assert.rejects(start.send('join', 'join', {}, ctx, () => {}), /redraw failed/);
  assert.equal(calls, 0, 'the first redraw threw before the call');
  for (const [id, value] of [['teamStartName', 'Olive'], ['teamStartPc', 'Desk'], ['teamStartInvite', INVITE]]) start.onInput({ target: { id, value } });
  assert.equal(start.action('start-join', ctx), true);
  await flush();
  assert.equal(calls, 1, 'Join is not left busy by the throw');
  start.reset();
});

// ------------------------------------------------- audit J1-J7: the first visit

// Records scrollIntoView on the harness window (JSDOM has none): [{ id, options }].
function trackScroll(h) {
  const scrolls = [];
  h.window.Element.prototype.scrollIntoView = function scrollIntoView(options) { scrolls.push({ id: this.id || this.dataset.teamStartNote || '', options }); };
  return scrolls;
}
const describedBy = (h, id) => (field(h, id).getAttribute('aria-describedby') || '').split(/\s+/).map((ref) => h.window.document.getElementById(ref)).filter(Boolean);

test('J1 J6: a missing display name or PC name is named on its own field, marked, focused and scrolled to; typing a valid value clears it', async (t) => {
  const { h } = await openTab(t);
  const scrolls = trackScroll(h);
  type(h, 'teamStartPc', 'Desk');
  type(h, 'teamStartInvite', INVITE);
  button(h, 'start-join').click();
  await flush();
  assert.equal(h.sent('join').length, 0);
  assert.equal(field(h, 'teamStartName').getAttribute('aria-invalid'), 'true');
  assert.equal(field(h, 'teamStartPc').getAttribute('aria-invalid'), null, 'the PC name is fine');
  assert.equal(errorText(h, 'displayName'), 'Your name: use 1 to 40 characters with no hidden characters.');
  assert.equal(errorText(h, 'label'), '');
  assert.ok(describedBy(h, 'teamStartName').some((el) => el.dataset.teamStartError === 'displayName'), 'the message is the field’s description');
  assert.equal(active(h), field(h, 'teamStartName'), 'focus is on the first field to correct');
  assert.deepEqual(scrolls.at(-1), { id: 'teamStartName', options: { block: 'center' } });
  assert.equal(field(h, 'teamStartInvite').value, INVITE, 'typed values are kept');
  type(h, 'teamStartName', 'Olive');
  assert.equal(field(h, 'teamStartName').getAttribute('aria-invalid'), null, 'cleared as soon as the value is valid');
  assert.equal(errorText(h, 'displayName'), '');
  type(h, 'teamStartPc', '');
  type(h, 'teamStartName', '');
  type(h, 'teamStartName', 'Olive');
  button(h, 'start-join').click();
  await flush();
  assert.equal(errorText(h, 'label'), 'This PC’s name: use 1 to 40 characters with no hidden characters.', 'its own sentence, not the display name’s');
  assert.equal(errorText(h, 'displayName'), '');
  assert.equal(active(h), field(h, 'teamStartPc'));
  type(h, 'teamStartPc', 'Desk');
  assert.equal(errorText(h, 'label'), '');
  assert.equal(field(h, 'teamStartPc').getAttribute('aria-invalid'), null);
});

test('J1: Join with an empty invite and a truncated one say different things, the field is focused and scrolled, and a second identical attempt does it again', async (t) => {
  const { h } = await openTab(t);
  const scrolls = trackScroll(h);
  fillNames(h);
  button(h, 'start-join').click();
  await flush();
  assert.equal(h.sent('join').length, 0);
  assert.equal(errorText(h, 'invite'), 'Paste the invite code you were sent.');
  assert.equal(field(h, 'teamStartInvite').getAttribute('aria-invalid'), 'true');
  assert.ok(describedBy(h, 'teamStartInvite').some((el) => el.dataset.teamStartError === 'invite'));
  assert.equal(active(h), field(h, 'teamStartInvite'));
  button(h, 'start-join').focus();
  scrolls.length = 0;
  button(h, 'start-join').click();
  await flush();
  assert.equal(active(h), field(h, 'teamStartInvite'), 'an unchanged page still moves the focus back to the invalid field');
  assert.equal(scrolls.at(-1).id, 'teamStartInvite');
  type(h, 'teamStartInvite', 'jteam2_AB');
  button(h, 'start-join').click();
  await flush();
  assert.equal(h.sent('join').length, 0, 'a truncated code is not sent');
  assert.equal(errorText(h, 'invite'), 'That code looks incomplete. Check the whole code was pasted.');
  assert.equal(field(h, 'teamStartInvite').value, 'jteam2_AB');
  type(h, 'teamStartInvite', INVITE);
  assert.equal(errorText(h, 'invite'), '');
  assert.equal(field(h, 'teamStartInvite').getAttribute('aria-invalid'), null);
});

test('J1: names are checked in page order before the invite, and Host checks its team name last', async (t) => {
  const { h } = await openTab(t);
  type(h, 'teamStartInvite', INVITE);
  button(h, 'start-join').click();
  await flush();
  assert.equal(active(h), field(h, 'teamStartName'));
  assert.equal(errorText(h, 'displayName') !== '' && errorText(h, 'label') !== '', true, 'both names are flagged');
  assert.equal(errorText(h, 'invite'), '');
  button(h, 'start-host').click();
  await flush();
  assert.equal(errorText(h, 'teamName'), 'Team name: use 1 to 40 characters with no hidden characters.');
  assert.equal(active(h), field(h, 'teamStartName'), 'the names still come first');
});

test('J1: a redraw after the error keeps the message, the marks and the typed text, and the page scroll', async (t) => {
  const { h } = await openTab(t);
  fillNames(h);
  button(h, 'start-join').click();
  await flush();
  startPage(h).scrollTop = 120;
  const before = startPage(h);
  h.listeners.state({ teams: [], force_local: true }); // the page's markup changes (the state line), so it is rewritten
  await flush();
  assert.notEqual(startPage(h), before, 'the page was rewritten');
  assert.equal(errorText(h, 'invite'), 'Paste the invite code you were sent.');
  assert.equal(field(h, 'teamStartInvite').getAttribute('aria-invalid'), 'true');
  assert.equal(describedBy(h, 'teamStartInvite').some((el) => el.dataset.teamStartError === 'invite'), true);
  assert.equal(field(h, 'teamStartName').value, 'Olive Owner');
  assert.equal(startPage(h).scrollTop, 120, 'the page is back where it was');
});

test('J1: a refused Join keeps its sentence by the button, scrolls it into view and focuses the invite field', async (t) => {
  const error = { code: 'CMP-TEAM-0003', reason: 'team_invite_malformed' };
  const { h } = await openTab(t, { answers: { join: { ok: false, error } } });
  const scrolls = trackScroll(h);
  fillNames(h);
  type(h, 'teamStartInvite', INVITE);
  button(h, 'start-join').click();
  await flush();
  assert.equal(note(h, 'join'), words().errorText(error));
  assert.ok(scrolls.some((entry) => entry.id === 'teamStartJoinNote' && entry.options.block === 'center'), 'the sentence is scrolled to');
  assert.equal(active(h), field(h, 'teamStartInvite'));
  assert.ok(describedBy(h, 'teamStartInvite').some((el) => el.dataset.teamStartNote === 'join'), 'and described by it');
});

test('J2: a narrow-screen jump line sits above the shared names; its link focuses the invite field and clears nothing', async (t) => {
  const { h } = await openTab(t);
  const scrolls = trackScroll(h);
  const jump = h.view.q('.team-start__jump');
  assert.equal(jump.textContent.replace(/\s+/g, ' ').trim(), 'Have an invite? Go to Join');
  assert.ok(jump.compareDocumentPosition(h.view.q('.team-start__you')) & h.window.Node.DOCUMENT_POSITION_FOLLOWING, 'above the names');
  fillNames(h);
  type(h, 'teamStartTeam', 'Studio');
  button(h, 'start-go-join').click();
  await flush();
  assert.equal(active(h), field(h, 'teamStartInvite'));
  assert.equal(scrolls.at(-1).id, 'teamStartInvite');
  assert.deepEqual(['teamStartName', 'teamStartPc', 'teamStartTeam'].map((id) => field(h, id).value), ['Olive Owner', 'Desk', 'Studio']);
});

test('J3 J7: Restore with empty fields goes straight to Team settings and asks Settings to land on the Restore button', async (t) => {
  const { h } = await openTab(t);
  delete globalThis.jennyTeamSettingsLanding;
  t.after(() => { delete globalThis.jennyTeamSettingsLanding; });
  h.view.q('[data-team-start-restore]').click();
  assert.deepEqual(h.opened, ['team']);
  assert.equal(globalThis.jennyTeamSettingsLanding.part, 'restore');
  assert.equal(h.view.q('[data-team-start-leave-ask]'), null, 'nothing asked');
});

test('J3 J7: Restore with typed text asks first; Stay keeps the text and returns focus to the link; Leave clears it and goes', async (t) => {
  const { h } = await openTab(t);
  delete globalThis.jennyTeamSettingsLanding;
  t.after(() => { delete globalThis.jennyTeamSettingsLanding; });
  fillNames(h);
  type(h, 'teamStartInvite', INVITE);
  h.view.q('[data-team-start-restore]').click();
  assert.deepEqual(h.opened, [], 'not yet');
  const ask = h.view.q('[data-team-start-leave-ask]');
  assert.match(ask.textContent, /Leave setup\? What you typed here is cleared\./);
  assert.deepEqual([...ask.querySelectorAll('button')].map((el) => el.textContent.trim()), ['Leave', 'Stay']);
  button(h, 'start-stay').click();
  assert.equal(h.view.q('[data-team-start-leave-ask]'), null);
  assert.equal(active(h), h.view.q('[data-team-start-restore]'), 'focus is back on the link');
  assert.equal(field(h, 'teamStartInvite').value, INVITE);
  assert.equal(field(h, 'teamStartName').value, 'Olive Owner');
  assert.deepEqual(h.opened, []);
  h.view.q('[data-team-start-restore]').click();
  h.view.q('[data-team-start-leave]').click();
  assert.deepEqual(h.opened, ['team']);
  assert.equal(globalThis.jennyTeamSettingsLanding.part, 'restore');
  assert.deepEqual(['teamStartName', 'teamStartPc', 'teamStartTeam', 'teamStartInvite'].map((id) => field(h, id).value), ['', '', '', ''], 'a deliberate exit clears the form');
});

test('J4: the start form says what each name is for, marks the required fields and tells whose job it is to let you in', async (t) => {
  const { h } = await openTab(t);
  const text = h.view.text();
  assert.match(text, /The team owner reviews your request\./);
  assert.doesNotMatch(text, /Their owner then lets you in/);
  assert.match(text, /1 to 40 characters\./);
  assert.match(text, /Helps you tell your devices apart\./);
  assert.match(text, /Up to eight people, you included\. It runs while Jenny is open\./);
  for (const id of ['teamStartName', 'teamStartPc', 'teamStartTeam', 'teamStartInvite']) {
    assert.equal(field(h, id).getAttribute('aria-required'), 'true', id);
    assert.ok(describedBy(h, id).some((el) => /Required/.test(el.textContent)), id + ' carries a visible Required in its description');
  }
});

test('J4: "Use a picture of an invite…" sits by the invite field, asks before losing typed text there, and lands Settings on its picture join', async (t) => {
  const { h } = await openTab(t);
  delete globalThis.jennyTeamSettingsLanding;
  t.after(() => { delete globalThis.jennyTeamSettingsLanding; });
  const picture = h.view.q('#teamStartPicture');
  assert.equal(picture.textContent.trim(), 'Use a picture of an invite…');
  assert.ok(picture.closest('section').querySelector('#teamStartInvite'), 'in the Join column');
  type(h, 'teamStartInvite', 'jteam2_');
  picture.click();
  assert.deepEqual(h.opened, []);
  const ask = h.view.q('[data-team-start-leave-ask]');
  assert.ok(ask.closest('section').querySelector('#teamStartInvite'), 'the question is by the link that asked');
  button(h, 'start-stay').click();
  assert.equal(active(h), h.view.q('#teamStartPicture'), 'Stay returns to the picture link');
  h.view.q('#teamStartPicture').click();
  h.view.q('[data-team-start-leave]').click();
  assert.deepEqual(h.opened, ['team']);
  assert.equal(globalThis.jennyTeamSettingsLanding.part, 'join-picture');
});
