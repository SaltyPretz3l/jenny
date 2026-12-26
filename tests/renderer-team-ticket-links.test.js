'use strict';
// new-test-file: a new surface (row 272 slices S3 and S4: a ticket in the conversations it belongs to; renderer-team-ticket-links.js and
// renderer-team-ticket-suggest.js, with their place in the channel's rows, a Project Chat's rows and head, the link token and the ticket page).

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, P2, S1, OTHER, DOT, MAYA, listAnswer, project, openProjects, projectRow, region, flush, memberTeam, message: turnRow, snapshot } = require('./helpers/team-project-renderer-host');
const { CHAN, CHAT_PEOPLE, elapse, micro, menu, message, msgId, overview, chatChannel } = require('./helpers/team-settings-harness');
const suggest = require('../renderer/team/renderer-team-ticket-suggest');
const { readTicketsBlock } = require('../server/team/tickets/ticket-block');

const AT = '2026-12-01T10:00:00.000Z';
const DM = 'chan_dm_' + 'c'.repeat(64);
const PCHAN = 'chan_' + P1;
const SUG = (n) => 'sug_' + String(n).repeat(26);
const found = (number, over = {}) => ({ project_id: P1, number, title: 'Ticket number ' + number, state: 'todo', message_id: msgId(1), ...over });
const draft = (n, over = {}) => ({ id: SUG(n), project_id: P1, message_id: msgId(2), title: 'Draft ' + n, text: '', looks_like: null, at: AT, ...over });
const sources = (over = {}) => ({ ok: true, tickets: [], ticket: null, drafts: [], read: [], ...over });
const refuse = (reason) => ({ ok: false, error: { code: 'CMP-TEAM-0001', reason } });
const jenny = (seq, text, over = {}) => message(seq, { author: { kind: 'jenny' }, text, scope_note: { messages: 3, source: 'channel', brief: false, decisions: false, project_files: false }, ...over });
const intents = [];

async function openChannel(t, id, { answers = {}, messages, tickets = true, role = 'writer', team = memberTeam() } = {}) {
  const channels = [chatChannel({}), chatChannel({ channel_id: PCHAN, kind: 'project', audience: [DOT, MAYA] }), chatChannel({ channel_id: DM, kind: 'dm', participants: [DOT, MAYA].sort() })];
  const { h, push } = await openProjects({ team, list: listAnswer({ ...(tickets === null ? {} : { tickets }), projects: [project(P1, 'jenny-site', role), project(P2, 'palette-tools', 'reader')] }), answers: {
    chatOverview: overview({ channels, members: CHAT_PEOPLE }), ticketSources: sources(), projectMembers: { ok: true, members: [{ member_id: DOT, role: 'writer' }, { member_id: MAYA, role: 'reader' }] },
    chatHistory: (p) => ({ ok: true, has_more: false, channel_id: p.channel_id, messages: (messages || [message(1, { text: 'The clock is an hour off\nI checked in Lisbon.' }), message(2, { text: 'ok' })]).map((m) => ({ ...m, channel_id: p.channel_id })) }), ...answers } });
  globalThis.DOMPurify = require('dompurify')(h.window);
  globalThis.DOMPurify.addHook('afterSanitizeAttributes', require('../shared/safe-markdown').hardenAttributes); // as on the app's page
  globalThis.rendererTeamNotify = { request: (intent) => { intents.push(intent); return true; } };
  intents.length = 0;
  t.after(() => { h.restore(); delete globalThis.DOMPurify; delete globalThis.rendererTeamNotify; });
  h.view.q('[data-team-channel="' + id + '"]').click();
  await flush();
  h.pushProject = push;
  return h;
}
const reads = (h, id = PCHAN) => h.sent('ticketSources').filter((c) => c.payload.channel_id === id).length;
const row = (h, seq = 1) => h.view.q('[data-team-region="timeline"] .team-msg[data-message-id="' + msgId(seq) + '"]');
const makeItem = (h, seq = 1) => { row(h, seq).querySelector('[data-team-msg-action="more"]').click(); return menu(h).querySelector('[data-value="make-ticket"]'); };
const reason = (item) => (item.querySelector('.inv-context-menu-description') || {}).textContent || '';
const modal = (h, selector) => h.window.document.querySelector('[data-step-modal] ' + selector);
const save = (h) => elapse(1000, async () => { modal(h, '[data-step-modal-action="save"]').click(); await micro(); }); // with the wait before the next read

test('Make a ticket fills the form in from the message, sends its source, and the message then shows the ticket to everyone', async (t) => {
  let made = [];
  const h = await openChannel(t, PCHAN, { answers: { ticketSources: () => sources({ tickets: made }),
    ticketCreate: (p) => { made = [found(15, { title: p.title })]; return { ok: true, ticket: { ...found(15), title: p.title }, source_kept: true }; } } });
  assert.equal(reads(h), 1, 'read once when the channel is shown');
  makeItem(h).click();
  await flush();
  assert.equal(modal(h, '#teamTicketTitle').value, 'The clock is an hour off');
  assert.equal(modal(h, '#teamTicketText').value, 'The clock is an hour off\nI checked in Lisbon.');
  assert.equal(modal(h, '#teamTicketProject'), null, 'a project’s own channel asks for no project');
  assert.match(modal(h, '.tk-why').textContent, /with a link to this message/);
  await save(h);
  assert.deepEqual(h.sent('ticketCreate').map((c) => c.payload), [{ team_id: OTHER, project_id: P1, title: 'The clock is an hour off', text: 'The clock is an hour off\nI checked in Lisbon.',
    source: { kind: 'message', channel_id: PCHAN, message_id: msgId(1) } }]);
  const chip = row(h).querySelector('.team-ref');
  assert.equal(chip.textContent, 'Ticket #15The clock is an hour off');
  chip.click();
  assert.deepEqual(intents, [{ kind: 'ticket', teamId: OTHER, projectId: P1, number: 15 }]);
});

test('outside a project only projects this member writes in are offered; a direct conversation is never read, sends no source and says so', async (t) => {
  const team = await openChannel(t, CHAN);
  makeItem(team).click();
  await flush();
  assert.equal(modal(team, '#teamTicketProject'), null, 'one writable project: nothing to pick, and the reader’s project is not offered');
  assert.match(modal(team, '.tk-why').textContent, /jenny-site/);
  const dm = await openChannel(t, DM, { answers: { ticketCreate: { ok: true, ticket: found(3), source_kept: false } } });
  assert.deepEqual(dm.sent('ticketSources').filter((c) => c.payload.channel_id === DM), []);
  makeItem(dm).click();
  await flush();
  assert.match(modal(dm, '.tk-why').textContent, /no link back, because this conversation is private/);
  await save(dm);
  assert.equal('source' in dm.sent('ticketCreate')[0].payload, false);
});

test('the menu entry stays and says why: a reader, no project to write in, an older host, tickets off', async (t) => {
  const why = async (id, options) => { const h = await openChannel(t, id, options); const item = makeItem(h); assert.equal(item.disabled || item.getAttribute('aria-disabled') === 'true', true); return reason(item); };
  assert.match(await why(PCHAN, { role: 'reader' }), /Only writers in the project/);
  assert.match(await why(CHAN, { role: 'reader' }), /need a project you can write in/);
  assert.match(await why(CHAN, { tickets: null }), /newer Jenny/);
  assert.match(await why(CHAN, { tickets: false }), /turned off/);
});

test('a host without tickets is never asked', async (t) => {
  const old = await openChannel(t, PCHAN, { tickets: false });
  assert.equal(reads(old), 0);
});

test('a comment or an assignment asks for nothing again; two pushes that matter are one read', async (t) => {
  const h = await openChannel(t, PCHAN);
  const push = (change) => h.pushProject({ kind: 'tickets_changed', project_id: P1, number: 4, rev: 2, change });
  await elapse(1000, () => { push('commented'); push('assigned'); });
  assert.equal(reads(h), 1);
  await elapse(1000, () => { push('moved'); push('updated'); });
  assert.equal(reads(h), 2, 'two pushes, one read');
});

test('Jenny’s reply: her block is one line, not code; drafts wait under it; Add opens the form and accepts; No thanks refuses the rest', async (t) => {
  let waiting = [draft(1, { text: 'More', looks_like: 11 }), draft(2, { title: 'Draft <img src=x onerror=1>' })];
  const text = 'Two things to do.\n\n```tickets\nnew: Draft 1\nnew: Draft 2\n```';
  const h = await openChannel(t, PCHAN, { messages: [message(1), jenny(2, text)], answers: { ticketSources: () => sources({ drafts: waiting, read: [msgId(2)] }),
    ticketSuggestion: (p) => { waiting = waiting.filter((d) => d.id !== p.id); return { ok: true, ticket: p.decision === 'accept' ? found(12, { title: p.title }) : null }; } } });
  const reply = row(h, 2);
  assert.equal(reply.querySelector('pre'), null);
  assert.equal(reply.querySelector('.team-msg__text').textContent.trim(), 'Two things to do.');
  assert.match(reply.querySelector('.team-jenny-foot').textContent, /the tickets/, 'the line about what was sent names them');
  assert.equal(reply.querySelectorAll('.tk-draft__title').length, 2);
  assert.equal(reply.querySelector('.tk-drafts img'), null, 'her words are text');
  assert.equal(reply.querySelector('[data-tkl-act="drafts-all"]').textContent, 'Add both');
  reply.querySelector('.tk-link').click();
  assert.deepEqual(intents.pop(), { kind: 'ticket', teamId: OTHER, projectId: P1, number: 11 });
  reply.querySelector('[data-tkl-act="draft"]').click();
  await flush();
  const title = modal(h, '#teamTicketTitle');
  assert.equal(title.value, 'Draft 1');
  title.value = 'Better words';
  title.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  await save(h);
  assert.deepEqual(h.sent('ticketSuggestion')[0].payload, { team_id: OTHER, project_id: P1, id: SUG(1), decision: 'accept', title: 'Better words', text: 'More' });
  assert.equal(h.sent('ticketCreate').length, 0, 'an accepted draft is made by the host, once');
  assert.equal(row(h, 2).querySelectorAll('.tk-draft__title').length, 1);
  row(h, 2).querySelector('[data-tkl-act="drafts-none"]').click();
  await flush();
  assert.deepEqual(h.sent('ticketSuggestion')[1].payload, { team_id: OTHER, project_id: P1, id: SUG(2), decision: 'dismiss' });
});

test('Add all stops at the first refusal and says why under the drafts; a reader’s buttons are greyed with the reason', async (t) => {
  const h = await openChannel(t, PCHAN, { messages: [message(1), jenny(2, 'ok')], answers: { ticketSources: () => sources({ drafts: [draft(1), draft(2), draft(3)] }), ticketSuggestion: refuse('team_ticket_limit') } });
  row(h, 2).querySelector('[data-tkl-act="drafts-all"]').click();
  await flush();
  assert.equal(h.sent('ticketSuggestion').length, 1);
  assert.match(row(h, 2).querySelector('.tk-drafts [role="status"]').textContent, /2,000 open tickets/);
  const reader = await openChannel(t, PCHAN, { role: 'reader', messages: [message(1), jenny(2, 'ok')], answers: { ticketSources: () => sources({ drafts: [draft(1)] }) } });
  const add = row(reader, 2).querySelector('[data-tkl-act="draft"]');
  assert.deepEqual([add.disabled, add.title], [true, 'Only writers in the project can make a ticket.']);
});

test('a ticket link is a chip in the shown team for a project this member has, and plain text otherwise', async (t) => {
  const token = (team, projectId, n) => `jenny-team:${team}/ticket/${projectId}/${n}`;
  const h = await openChannel(t, CHAN, { messages: [message(1, { text: 'See ' + token(OTHER, P1, 14) }), message(2, { text: token(OTHER, 'project_unknown', 14) + ' ' + token('team_elsewhere', P1, 14) + ' ' + token(OTHER, P1, '014') })],
    answers: { ticketSources: () => sources({ tickets: [found(14, { title: 'The clock', message_id: 'msg_none' })] }) } });
  const chip = row(h).querySelector('.team-msglink');
  assert.match(chip.textContent, /^Ticket #14(jenny-site|The clock)$/);
  chip.click();
  assert.deepEqual(intents, [{ kind: 'ticket', teamId: OTHER, projectId: P1, number: 14 }]);
  assert.equal(row(h, 2).querySelector('.team-msglink'), null);
});

test('a Project Chat about a ticket shows it in the head, draws the link in "Working on this", and a move of Jenny’s as one line', async (t) => {
  const messages = [turnRow('m1', 'user', 'Working on this. jenny-team:' + OTHER + '/ticket/' + P1 + '/14', { kind: 'team_message', author: { kind: 'member', member_id: DOT } }),
    turnRow('m2', 'user', 'Do it', { author: { kind: 'member', member_id: DOT } }), turnRow('m3', 'assistant', 'Done.\n\n```tickets\nstate: review\nbecause: The fins are bigger.\n```')];
  const { h } = await openProjects({ list: listAnswer({ tickets: true }), answers: { conversationOpen: { ok: true, snapshot: snapshot({ messages }) },
    ticketSources: (p) => (p.session_id ? sources({ ticket: { project_id: P1, number: 14, title: 'The clock', state: 'doing' }, tickets: [found(20, { message_id: 'm2' })] }) : sources()) } });
  globalThis.DOMPurify = require('dompurify')(h.window);
  globalThis.DOMPurify.addHook('afterSanitizeAttributes', require('../shared/safe-markdown').hardenAttributes); // as on the app's page
  globalThis.rendererTeamNotify = { request: (intent) => intents.push(intent) };
  intents.length = 0;
  t.after(() => { h.restore(); delete globalThis.DOMPurify; delete globalThis.rendererTeamNotify; });
  projectRow(h, P1).click();
  await flush();
  h.view.q(`[data-conv-row="${S1}"] [data-team-tab-action="conv-open"]`).click();
  await flush();
  const head = region(h).querySelector('.tk-headlink');
  assert.equal(head.textContent, '#14 · Doing');
  head.click();
  assert.deepEqual(intents, [{ kind: 'ticket', teamId: OTHER, projectId: P1, number: 14 }]);
  const text = region(h).querySelector('[data-conv-region="log"]');
  assert.match(text.querySelector('[data-message-id="m1"] .team-msglink').textContent, /^Ticket #14The clock$/, 'the title, once this window has read it');
  assert.equal(text.querySelector('[data-message-id="m2"] .team-ref').textContent, 'Ticket #20Ticket number 20');
  assert.equal(text.querySelector('pre'), null);
  assert.equal(text.querySelector('.tk-block-line').textContent, 'Suggested moving the ticket to In review · Ticket #14');
});

test('the block is read as the host reads it: a closed fence with a known state or a new line, anything else stays as written', () => {
  const fence = (body) => 'Hi\n```tickets\n' + body + '\n```';
  assert.deepEqual(suggest.blockOf(fence('state: review\nbecause: x')), { state: 'review', count: 0 });
  assert.deepEqual(suggest.blockOf(fence('new: a\nmore: b\nnew: c')), { state: '', count: 2 });
  for (const text of ['Hi', fence('state: nowhere'), fence('hello'), 'Hi\n```tickets\nnew: a', '```js\nnew: a\n```']) assert.equal(suggest.hideBlock(text), text);
  assert.equal(suggest.hideBlock(fence('new: a')), 'Hi');
  // Never "Drafted 1 ticket" for a block the host refused.
  for (const body of ['state: review', 'STATE : Review\r\nbecause: x', 'new: a\nmore: b', 'new: a\n- a stray line', 'because: x\nnew: a', 'new:', 'new: a\nmore: b\nmore: c', 'state: done\nmore: x', 'new: a\nbecause: x',
    'state: review\nstate: done', 'state: soon\nnew: a', 'new: 1\nnew: 2\nnew: 3\nnew: 4\nnew: 5\nnew: 6', 'new: \u200b']) {
    const asked = readTicketsBlock(fence(body));
    assert.deepEqual(suggest.blockOf(fence(body)), asked && { state: asked.state ? asked.state.to : '', count: asked.drafts.length }, JSON.stringify(body));
  }
});
