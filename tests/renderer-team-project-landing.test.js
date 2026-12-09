'use strict';

// new-test-file: renderer-team-project-landing.js is a new module (row 223 Phase 7, C13): landing on a message of a
// Project Chat (load earlier pages, scroll to the middle, focus, tint, "Looking for that message…" with Stop), and the
// project, files and board intents the Team tab runs next to the conversation intent. The pure core runs over fake ports;
// the conversation over its mount helper; the intents through the real Team tab harness.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, P2, S1, OTHER, DOT, MAYA, message, snapshot, flush, openProjects } = require('./helpers/team-project-renderer-host');
const { mount } = require('./helpers/team-conversation-mount');
const { createLanding, MAX_PAGES, TINT_MS } = require('../renderer/team/renderer-team-project-landing');

const LOOKING = 'Looking for that message…';
const GONE = 'That message is no longer in this chat.';

// ------------------------------------------------------------ the pure core

// Ports over a chat of `pages` older pages (page i holds the ids in pages[i]); `held` is what the timeline holds now.
function fake({ held = [], pages = [], rowFor = () => true, ready = true, hold = null } = {}) {
  const state = { held: new Set(held), reads: 0, notes: [], revealed: [] };
  const ports = {
    ready: async () => ready,
    has: (id) => state.held.has(id),
    loadEarlier: async () => {
      state.reads += 1;
      if (hold) await hold;
      const page = pages[state.reads - 1];
      if (!page) return { ok: true, more: false };
      for (const id of page) state.held.add(id);
      return { ok: true, more: state.reads < pages.length };
    },
    reveal: (id) => { state.revealed.push(id); return rowFor(id); },
    note: (text, opts = {}) => state.notes.push([text, Boolean(opts.stop)]),
  };
  return { state, ports };
}
const lastNote = (state) => state.notes[state.notes.length - 1];

test('a message already held is revealed at once, with no read and no line', async () => {
  const { state, ports } = fake({ held: ['m1'] });
  assert.equal(await createLanding(ports).land('m1'), 'revealed');
  assert.deepEqual([state.reads, state.revealed], [0, ['m1']]);
  assert.deepEqual(lastNote(state), ['', false], 'the line is clear');
});

test('it loads earlier pages until the message is held, shows "Looking for that message…" with Stop meanwhile, then reveals', async () => {
  const { state, ports } = fake({ pages: [['a'], ['b'], ['target', 'c']] });
  assert.equal(await createLanding(ports).land('target'), 'revealed');
  assert.equal(state.reads, 3);
  assert.deepEqual(state.notes.filter(([text]) => text === LOOKING).every(([, stop]) => stop === true), true, 'Stop is offered while it looks');
  assert.ok(state.notes.some(([text]) => text === LOOKING));
  assert.deepEqual([state.revealed, lastNote(state)], [['target'], ['', false]]);
});

test('the start of the chat without the message says it is no longer in the chat, with no Stop', async () => {
  const { state, ports } = fake({ pages: [['a'], ['b']] });
  assert.equal(await createLanding(ports).land('nowhere'), 'missing');
  assert.equal(state.reads, 2, 'the last page says there is no more');
  assert.deepEqual([state.revealed, lastNote(state)], [[], [GONE, false]]);
});

test('the search is bounded: at most 40 pages, then the same sentence', async () => {
  assert.equal(MAX_PAGES, 40);
  const { state, ports } = fake({ pages: Array.from({ length: 100 }, (_, i) => ['p' + i]) });
  assert.equal(await createLanding(ports).land('never'), 'missing');
  assert.equal(state.reads, 40);
  assert.deepEqual(lastNote(state), [GONE, false]);
});

test('Stop ends the search and leaves the chat where it is: no further read, no reveal, a clear line', async () => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const { state, ports } = fake({ pages: [['a'], ['target']], hold });
  const landing = createLanding(ports);
  const done = landing.land('target');
  await flush();
  assert.deepEqual(lastNote(state), [LOOKING, true]);
  landing.stop();
  assert.deepEqual(lastNote(state), ['', false]);
  release();
  assert.equal(await done, 'stopped');
  assert.deepEqual([state.reads, state.revealed, lastNote(state)], [1, [], ['', false]]);
});

test('a second landing request replaces the first: the first never reveals or speaks again', async () => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const { state, ports } = fake({ held: ['second'], pages: [['first']], hold });
  const landing = createLanding(ports);
  const one = landing.land('first');
  await flush();
  assert.equal(await landing.land('second'), 'revealed');
  release();
  assert.equal(await one, 'replaced');
  assert.deepEqual(state.revealed, ['second']);
});

test('a read that fails ends it quietly (the chat says why itself); a held message with no row says it is not in the chat', async () => {
  const failing = fake({});
  failing.ports.loadEarlier = async () => ({ ok: false, more: true });
  assert.equal(await createLanding(failing.ports).land('x'), 'failed');
  assert.deepEqual(lastNote(failing.state), ['', false]);
  const norow = fake({ held: ['x'], rowFor: () => false });
  assert.equal(await createLanding(norow.ports).land('x'), 'missing');
  assert.deepEqual(lastNote(norow.state), [GONE, false]);
});

test('nothing starts while the chat did not open or for an id of the wrong shape; the not-found line is cleared by the next landing', async () => {
  const closed = fake({ ready: false, held: ['m1'] });
  assert.equal(await createLanding(closed.ports).land('m1'), 'failed');
  assert.deepEqual([closed.state.reads, closed.state.revealed], [0, []]);
  const { state, ports } = fake({ held: ['ok'] });
  const landing = createLanding(ports);
  for (const bad of ['', 'a b', '<b>', 'x'.repeat(129), 5, null, undefined]) assert.equal(await landing.land(bad), 'ignored');
  assert.deepEqual([state.reads, state.revealed, state.notes], [0, [], []]);
  const gone = fake({});
  const again = createLanding(gone.ports);
  await again.land('nope');
  assert.deepEqual(lastNote(gone.state), [GONE, false]);
  gone.state.held.add('here');
  await again.land('here');
  assert.deepEqual(lastNote(gone.state), ['', false], 'the next navigation clears it');
});

// ------------------------------------------------------------ the conversation

const T = '2026-11-12T10:30:00.000Z';
const teamMsg = (id, content = 'text ' + id, by = MAYA) => message(id, 'user', content, { kind: 'team_message', author: { kind: 'member', member_id: by }, timestamp: T });
const page = (ids, over = {}) => ({ ok: true, snapshot: snapshot({ messages: ids.map((id) => teamMsg(id)), ...over }) });
// The chat: n1 n2 (newest), then o3 o4, then o1 o2 (the start).
const CHAT = { '': page(['n1', 'n2'], { has_more: true, next_before_message_id: 'n1' }),
  n1: page(['o3', 'o4'], { has_more: true, next_before_message_id: 'o3' }),
  o3: page(['o1', 'o2'], { has_more: false }) };
const answerOf = (payload) => CHAT[payload.before_message_id || ''];
const rowOf = (m, id) => [...m.root.querySelectorAll('[data-conv-region="log"] .team-msg')].find((el) => el.dataset.messageId === id || el.dataset.turnId === id);
const lineOf = (m) => m.q('[data-landing="line"]');
const lineText = (m) => (lineOf(m) && !lineOf(m).hidden ? lineOf(m).textContent.replace(/\s+/g, ' ').trim() : '');
const reads = (m) => m.sent('conversationOpen').map((p) => p.before_message_id || null);

test('landing on an old message loads earlier pages, scrolls it to the middle, focuses it and tints it for 2.4 s with data-jumped', async (t) => {
  const m = mount(t, { open: answerOf });
  await flush();
  assert.equal(TINT_MS, 2400);
  m.conv.land({ messageId: 'o2' });
  await flush();
  assert.deepEqual(reads(m), [null, 'n1', 'o3'], 'one page at a time, back to the message');
  const row = rowOf(m, 'o2');
  assert.equal(row.dataset.jumped, 'true');
  assert.equal(m.window.document.activeElement, row, 'focused');
  assert.equal(lineText(m), '', 'the line is clear once it landed');
  m.advance(TINT_MS - 1);
  assert.equal(row.dataset.jumped, 'true');
  m.advance(1);
  assert.equal(row.dataset.jumped, undefined, 'the tint ends');
});

test('a message in the newest page lands without reading earlier; Jenny\'s message id lands on its turn row', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [teamMsg('t1'), message('u1', 'user', 'Check it', { turn_id: 'turn_1', author: { kind: 'member', member_id: DOT }, timestamp: T }),
    message('a1', 'assistant', 'Done.', { kind: undefined, turn_id: 'turn_1', timestamp: T })] }) } });
  await flush();
  m.conv.land({ messageId: 't1' });
  assert.equal(rowOf(m, 't1') === undefined, false);
  await flush();
  assert.equal(rowOf(m, 't1').dataset.jumped, 'true');
  m.conv.land({ messageId: 'a1' });
  await flush();
  assert.equal(rowOf(m, 'turn_1').dataset.jumped, 'true', 'the turn that holds her message');
  assert.equal(rowOf(m, 't1').dataset.jumped, undefined, 'one tint at a time');
  assert.deepEqual(reads(m), [null], 'no earlier read');
});

test('while it looks the line over the box reads "Looking for that message…" with Stop; Stop leaves the chat where it is', async (t) => {
  let release;
  const slow = new Promise((resolve) => { release = () => resolve(CHAT.n1); });
  const m = mount(t, { open: (payload) => (payload.before_message_id === 'n1' ? slow : answerOf(payload)) });
  await flush();
  m.conv.land({ messageId: 'o2' });
  await flush();
  assert.equal(lineOf(m).querySelector('.team-landing__text').textContent, LOOKING);
  const stop = lineOf(m).querySelector('[data-landing-action="stop"]');
  assert.equal(stop.textContent.trim(), 'Stop');
  assert.ok(stop.getAttribute('title'), 'a title');
  assert.ok(m.q('[data-conv-region="box"]').contains(lineOf(m)), 'over the message box');
  stop.click();
  assert.equal(lineText(m), '');
  release();
  await flush();
  assert.deepEqual(reads(m), [null, 'n1'], 'no read after Stop');
  assert.equal(m.root.querySelector('[data-jumped]'), null);
});

test('a message not in the chat says so in the same line, cleared by the next landing', async (t) => {
  const m = mount(t, { open: answerOf });
  await flush();
  m.conv.land({ messageId: 'missing' });
  await flush();
  assert.equal(lineText(m), GONE);
  assert.equal(lineOf(m).querySelector('[data-landing-action="stop"]'), null, 'no Stop on the answer');
  m.conv.land({ messageId: 'n2' });
  await flush();
  assert.equal(lineText(m), '');
  assert.equal(rowOf(m, 'n2').dataset.jumped, 'true');
});

test('closing the chat stops a landing in flight: no read after dispose', async (t) => {
  let release;
  const slow = new Promise((resolve) => { release = () => resolve(CHAT.n1); });
  const m = mount(t, { open: (payload) => (payload.before_message_id === 'n1' ? slow : answerOf(payload)) });
  await flush();
  m.conv.land({ messageId: 'o2' });
  await flush();
  m.conv.dispose();
  release();
  await flush();
  assert.deepEqual(reads(m), [null, 'n1']);
});

// ------------------------------------------------------------ the intents, through the Team tab

const BOARD = 'board_' + '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12);
const NO_FILES = { ok: true, entries: [], next_cursor: null, total: 0, capped: false };
const headNote = (h) => (h.view.q('[data-team-head-note]') || { textContent: '' }).textContent;
const switchOn = (h) => (h.view.q('[data-team-region="project"] .team-page-switch [aria-checked="true"]') || { textContent: '' }).textContent;
const notifyOf = () => require('../renderer/team/renderer-team-notify');

test('E: a decision source (a conversation intent with a message id) lands on the message: older pages read, the row tinted and focused', async (t) => {
  const { h } = await openProjects({ answers: { conversationOpen: answerOf } });
  t.after(h.restore);
  const notify = notifyOf();
  notify.request({ kind: 'conversation', teamId: OTHER, projectId: P1, sessionId: S1, messageId: 'o4' });
  await flush();
  assert.equal(notify.shownFrame().channelId, 'conv:' + S1);
  const row = h.view.q('[data-conv-region="log"] .team-msg[data-message-id="o4"]');
  assert.equal(row.dataset.jumped, 'true');
  assert.equal(h.window.document.activeElement, row);
  assert.deepEqual(h.sent('conversationOpen').map((c) => c.payload.before_message_id || null), [null, 'n1']);
});

test('a conversation intent with a wrong-shaped message id opens the chat at the bottom and starts no search', async (t) => {
  const { h } = await openProjects({ answers: { conversationOpen: answerOf } });
  t.after(h.restore);
  notifyOf().request({ kind: 'conversation', teamId: OTHER, projectId: P1, sessionId: S1, messageId: '<img onerror=x>' });
  await flush();
  assert.equal(h.view.q('[data-jumped]'), null);
  assert.deepEqual(h.sent('conversationOpen').map((c) => c.payload.before_message_id || null), [null]);
});

test('Project Home\'s "All changes" intent (panel changes, scope project) opens the chat\'s Changes tab on the project scope', async (t) => {
  const { h } = await openProjects({ answers: { conversationOpen: answerOf, projectChangesList: { ok: true, changes: [], more: false }, projectFiles: NO_FILES } });
  t.after(h.restore);
  notifyOf().request({ kind: 'conversation', teamId: OTHER, sessionId: S1, panel: 'changes', scope: 'project' });
  await flush();
  assert.equal(h.view.q('[data-col-pane="changes"]').hidden, false, 'the Changes tab is shown');
  assert.equal(h.view.q('[data-col-pane="changes"] .inv-segmented-option[aria-checked="true"]').dataset.value, 'project');
  assert.ok(h.sent('projectChangesList').every((c) => c.payload.scope === 'project'));
  assert.ok(h.sent('projectChangesList').length >= 1);
});

test('a project intent shows the project page on Home or Settings; one no longer listed says so; a wrong-shaped id does nothing', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  const notify = notifyOf();
  notify.request({ kind: 'project', teamId: OTHER, projectId: P2, view: 'settings' });
  await flush();
  assert.equal(notify.shownFrame().channelId, 'proj:' + P2);
  assert.equal(switchOn(h), 'Settings');
  notify.request({ kind: 'project', teamId: OTHER, projectId: P1, view: 'home' });
  await flush();
  assert.deepEqual([notify.shownFrame().channelId, switchOn(h)], ['proj:' + P1, 'Home']);
  notify.request({ kind: 'project', teamId: OTHER, projectId: 'project_zzzzzzzzzzzz', view: 'settings' });
  await flush();
  assert.equal(headNote(h), 'That project is no longer here.');
  assert.equal(notify.shownFrame().channelId, 'proj:' + P1, 'what was shown stays');
  notify.request({ kind: 'project', teamId: OTHER, projectId: '../x', view: 'settings' });
  notify.request({ kind: 'project', teamId: OTHER, projectId: P2, view: 'settings', decisionId: 'not an id' });
  await flush();
  assert.equal(notify.shownFrame().channelId, 'proj:' + P1);
});

test('a project intent with a decision or a section opens Settings first', async (t) => {
  const { h } = await openProjects({ answers: { projectBriefGet: { ok: true, brief: { text: 'Brief', revision: 1 } }, projectDecisionsList: { ok: true, decisions: [], more: false } } });
  t.after(h.restore);
  const notify = notifyOf();
  notify.request({ kind: 'project', teamId: OTHER, projectId: P2, view: 'settings', section: 'brain' });
  await flush();
  assert.equal(switchOn(h), 'Settings');
  notify.request({ kind: 'project', teamId: OTHER, projectId: P1, view: 'home' });
  await flush();
  notify.request({ kind: 'project', teamId: OTHER, projectId: P1, decisionId: 'dec_' + '0'.repeat(26) });
  await flush();
  assert.equal(switchOn(h), 'Settings');
});

test('a files intent shows the project page and asks the Team tab to open the Files explorer at that path', async (t) => {
  const { h } = await openProjects({ answers: { projectFiles: NO_FILES } });
  t.after(h.restore);
  const details = [];
  h.window.document.addEventListener('team:file-preview', (event) => details.push(event.detail));
  const notify = notifyOf();
  notify.request({ kind: 'files', teamId: OTHER, projectId: P1, path: 'src/app.js', line: 14 });
  await flush();
  assert.equal(notify.shownFrame().channelId, 'proj:' + P1);
  assert.deepEqual(details.map((d) => [d.kind, d.teamId, d.projectId, d.path, d.projectName]), [['project-files', OTHER, P1, 'src/app.js', 'jenny-site']]);
  notify.request({ kind: 'files', teamId: OTHER, projectId: P1, path: '../../etc/passwd' });
  notify.request({ kind: 'files', teamId: OTHER, projectId: 'nope', path: 'a.js' });
  await flush();
  assert.equal(details.length, 1, 'a path or an id of the wrong shape asks for nothing');
  notify.request({ kind: 'files', teamId: OTHER, projectId: 'project_zzzzzzzzzzzz', path: 'a.js' });
  await flush();
  assert.equal(headNote(h), 'That project is no longer here.');
});

test('a board intent opens that board the way Project Home\'s board row does; ids of the wrong shape do nothing', async (t) => {
  const { h } = await openProjects();
  const saved = ['rendererBoardTeam', 'rendererTopNavShellController'].map((k) => [k, globalThis[k]]);
  const asked = [];
  globalThis.rendererBoardTeam = { requestOpen: (request) => { asked.push(request); return true; } };
  globalThis.rendererTopNavShellController = { openBoardView: () => true, openTeamView: () => true };
  t.after(() => { h.restore(); for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
  const notify = notifyOf();
  notify.request({ kind: 'board', teamId: OTHER, projectId: P1, boardId: BOARD, cardId: 'card_1' });
  await flush();
  assert.deepEqual(asked, [{ teamId: OTHER, projectId: P1, boardId: BOARD }]);
  notify.request({ kind: 'board', teamId: OTHER, projectId: P1, boardId: 'board_nope' });
  notify.request({ kind: 'board', teamId: OTHER, projectId: 'x', boardId: BOARD });
  await flush();
  assert.equal(asked.length, 1);
});

test('every intent re-checks that the team is still offered', async (t) => {
  const { h } = await openProjects();
  const saved = ['rendererBoardTeam'].map((k) => [k, globalThis[k]]);
  const asked = [];
  globalThis.rendererBoardTeam = { requestOpen: (request) => { asked.push(request); return true; } };
  t.after(() => { h.restore(); for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
  const notify = notifyOf();
  notify.request({ kind: 'project', teamId: OTHER, projectId: P1, view: 'home' });
  await flush();
  const gone = 'team_GONEGONEGONEGONEGONEGO';
  for (const intent of [{ kind: 'project', projectId: P2, view: 'home' }, { kind: 'files', projectId: P2, path: 'a.js' }, { kind: 'board', projectId: P2, boardId: BOARD }, { kind: 'conversation', sessionId: S1, messageId: 'n1' }]) {
    notify.request({ ...intent, teamId: gone });
    await flush();
    assert.equal(headNote(h), 'You are no longer in that team.', intent.kind);
    assert.equal(notify.shownFrame().channelId, 'proj:' + P1, 'nothing opened');
  }
  assert.deepEqual(asked, []);
});

// ------------------------------------------------------------ the link

test('a conversation link carries its message id into the intent, for the shown team and for another team; one without it opens at the bottom', async (t) => {
  const link = require('../renderer/team/renderer-team-link');
  const saved = globalThis.rendererTeamNotify;
  const asked = [];
  globalThis.rendererTeamNotify = { request: (intent) => { asked.push(intent); return true; } };
  t.after(() => { if (saved === undefined) delete globalThis.rendererTeamNotify; else globalThis.rendererTeamNotify = saved; });
  const jumper = link.createJumper({ chat: {}, teamId: OTHER, channelId: 'chan_team', call: async () => ({ ok: true }), timeline: () => null, openThread: () => null, showScreen() {}, holdEdit: () => false, rowOf: () => null });
  jumper.jump({ session_id: S1, message_id: 'n2' });
  jumper.jump({ session_id: S1 });
  jumper.jump({ team_id: 'team_other', session_id: S1, message_id: 'n3' });
  jumper.jump({ session_id: S1, message_id: '<bad id>' });
  assert.deepEqual(asked, [{ kind: 'conversation', teamId: OTHER, sessionId: S1, messageId: 'n2' }, { kind: 'conversation', teamId: OTHER, sessionId: S1 },
    { kind: 'conversation', teamId: 'team_other', sessionId: S1, messageId: 'n3' }, { kind: 'conversation', teamId: OTHER, sessionId: S1 }]);
  assert.deepEqual(link.chipTarget({ dataset: { linkSession: S1, linkMessage: 'n2' } }), { session_id: S1, message_id: 'n2' });
});
