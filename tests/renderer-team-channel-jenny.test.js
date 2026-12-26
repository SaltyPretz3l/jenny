'use strict';

// new-test-file: a new surface (renderer/team/renderer-team-channel-jenny.js, row 223 Phase 3): @Jenny's mention option, scope
// line, live and reply lines, Continue in Project Chat, milestone rows and the follow of an ask. The composer, thread and
// timeline test files are at or near their line cap. Real modules; the DOM comes from the harness window.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const jenny = require('../renderer/team/renderer-team-channel-jenny');
const words = require('../renderer/shell/renderer-settings-team-strings');
const { OTHER, CHAN, DOT, ME, flush, message, msgId, harness, ROOT, reply, byRoot, openThreadChat, openThreadFrom, threadOf, channelRow, chatPush, pushMessages, type, key }
  = require('./helpers/team-settings-harness');

const strip = (text) => String(text).replace(/[⁨⁩]/g, '');
const dom = (html) => { const doc = new JSDOM('<body></body>').window.document; doc.body.innerHTML = html; return doc.body; };
const PEOPLE = { member_me: 'Olive', member_maya: 'Maya' };
const project = (over = {}) => ({ id: 'project_site', name: 'Site', role: 'writer', files: true, ...over });
const ctxOf = (over = {}) => ({ me: 'member_me', canWrite: true, kind: 'project', project: project(), direct: false, channelName: 'site', channelId: 'chan_project_site',
  nameOf: (id) => PEOPLE[id] || 'Former member', knownName: (id) => (id === 'jenny' ? 'Jenny' : PEOPLE[id] || ''),
  author: (a) => (a && a.kind === 'jenny' ? { name: 'Jenny', initial: 'J', jenny: true } : { name: PEOPLE[a.member_id] || 'Former member', initial: '', system: a.kind === 'system' }),
  conversationTitleOf: (id) => (id === 'sess_1' ? 'Parser <b>errors</b>' : ''), openConversation: async () => true, ...over });
// One harness window per test (its restore puts the globals back); each helper below draws into it.
function env(t) { const h = harness({ show: false }); t.after(h.restore); return h; }
const refusal = { ok: false, error: { code: '', reason: 'team_promote_root_invalid' } };

// ------------------------------------------------------------------ the mention option and the scope line

test('the @Jenny option: offered in channels, greyed with its reason for a reader or a read-only member, absent in a direct conversation', () => {
  const open = jenny.mentionOption(ctxOf({ kind: 'team', project: null, channelName: 'team' }));
  assert.deepEqual([open.id, open.name, open.shown, open.note, open.disabled], ['jenny', '@Jenny', '@Jenny', 'asks Jenny here', false]);
  for (const role of ['writer', 'admin']) assert.equal(jenny.mentionOption(ctxOf({ project: project({ role }) })).disabled, false, role);
  assert.equal(jenny.mentionOption(ctxOf({ kind: 'project_sub' })).disabled, false, 'a sub-channel of a project');
  assert.equal(jenny.mentionOption(ctxOf({ kind: 'channel', project: null })).disabled, false, 'a custom channel');
  const reader = jenny.mentionOption(ctxOf({ project: project({ role: 'reader' }) }));
  assert.equal(reader.disabled, true);
  assert.equal(strip(reader.note), 'Only Site’s writers and admins can ask Jenny here.');
  assert.equal(reader.why, reader.note, 'the tooltip says the same');
  const readOnly = jenny.mentionOption(ctxOf({ kind: 'channel', project: null, canWrite: false }));
  assert.deepEqual([readOnly.disabled, readOnly.note], [true, 'Read-only members can’t ask Jenny.']);
  assert.equal(jenny.mentionOption(ctxOf({ project: null, kind: 'project' })).disabled, true, 'a project channel whose project is not listed is not claimed');
  assert.equal(jenny.mentionOption(ctxOf({ direct: true, kind: 'dm', project: null })), null);
  assert.equal(jenny.mentionOption(ctxOf({ kind: 'dm', project: null })), null);
  assert.equal(jenny.mentionOption(ctxOf({ kind: null, project: null })), null, 'a channel with no known row is not offered');
});

test('the scope line is worded from where the box is: the main channel or a thread, with the project files only when it can read them', () => {
  const at = (over, thread, brain) => strip(jenny.scopeText(ctxOf(over), { thread, brain }));
  const BOTH = { brief: true, decisions: true };
  // A project's channel or sub-channel names the project's brief and decisions only when the host has them (row 223 L72); the files clause comes after.
  for (const kind of ['project', 'project_sub']) {
    assert.equal(at({ kind }, false, BOTH), 'Jenny reads this message and up to 10 before it, and Site’s brief and decisions, and can read Site’s files. Everyone in #site sees her reply.', kind);
    assert.equal(at({ kind }, true, BOTH), 'Jenny reads this thread and Site’s brief and decisions, and can read Site’s files. Everyone in #site sees her reply.', kind);
  }
  assert.equal(at({}, false, { brief: true, decisions: false }), 'Jenny reads this message and up to 10 before it, and Site’s brief, and can read Site’s files. Everyone in #site sees her reply.', 'a brief and no decisions');
  assert.equal(at({}, false, { brief: false, decisions: true }), 'Jenny reads this message and up to 10 before it, and Site’s decisions, and can read Site’s files. Everyone in #site sees her reply.', 'decisions and no brief');
  assert.equal(at({}, true, { brief: true, decisions: false }), 'Jenny reads this thread and Site’s brief, and can read Site’s files. Everyone in #site sees her reply.');
  assert.equal(at({}, true, { brief: false, decisions: true }), 'Jenny reads this thread and Site’s decisions, and can read Site’s files. Everyone in #site sees her reply.');
  for (const brain of [null, undefined, { brief: false, decisions: false }]) {
    assert.equal(at({}, false, brain), 'Jenny reads this message and up to 10 before it, and can read Site’s files. Everyone in #site sees her reply.', 'nothing to name (brain off, empty or not known yet): the plain sentence and the files clause');
    assert.equal(at({}, true, brain), 'Jenny reads this thread, and can read Site’s files. Everyone in #site sees her reply.');
    assert.doesNotMatch(at({}, false, brain), /if it has any/);
  }
  assert.equal(at({ project: project({ files: false }) }, false, BOTH), 'Jenny reads this message and up to 10 before it, and Site’s brief and decisions. Everyone in #site sees her reply.', 'a project with no folder drops the files clause');
  assert.equal(at({ project: project({ files: false }) }, true, BOTH), 'Jenny reads this thread and Site’s brief and decisions. Everyone in #site sees her reply.');
  assert.equal(at({ project: project({ files: false }) }, false, null), 'Jenny reads this message and up to 10 before it. Everyone in #site sees her reply.');
  assert.equal(at({ kind: 'team', project: null, channelName: 'team' }, false, BOTH), 'Jenny reads this message and up to 10 before it. Everyone in #team sees her reply.', 'a state given for a channel that is not a project\'s is not used');
  assert.equal(at({ project: null }, false), 'Jenny reads this message and up to 10 before it. Everyone in #site sees her reply.', 'a project channel whose project is not listed keeps the plain wording');
  assert.equal(at({ kind: 'team', project: null, channelName: 'team' }, false), 'Jenny reads this message and up to 10 before it. Everyone in #team sees her reply.');
  assert.equal(at({ kind: 'channel', project: null, channelName: 'design' }, true), 'Jenny reads this thread. Everyone in #design sees her reply.');
  assert.equal(jenny.mentionsJenny('hi <@jenny> there'), true);
  assert.equal(jenny.mentionsJenny('hi <@member_maya>'), false);
});

// ------------------------------------------------------------------ the composer over the real module

function composerWith(t, h, over = {}, { threadRootId = null, onAsked = null, post = async () => ({ ok: true, entry_id: 'out_1' }), call = async () => ({ ok: true, text: '' }), listen = null } = {}) {
  const root = h.window.document.createElement('div');
  h.window.document.body.append(root);
  const c = ctxOf({ online: true, state: 'online', locked: false, archived: false, ownerName: '', channelTitle: '#site', othersOf: () => null, teamId: OTHER,
    people: [{ member_id: 'member_me', display_name: 'Olive' }, { member_id: 'member_maya', display_name: 'Maya' }], ...over });
  const posted = [];
  const calls = [];
  const writes = { call: async (method, payload) => { calls.push({ method, payload }); return call(method, payload); }, post: async (...args) => { posted.push(args); return post(...args); } };
  const composer = require('../renderer/team/renderer-team-composer').createComposer({ root, chat: { typing: () => [] }, teamId: OTHER, channelId: 'chan_project_site',
    ctx: () => c, writes, threadRootId, onAsked, listen: listen || (() => () => {}) });
  t.after(() => composer.dispose());
  const q = (selector) => root.querySelector(selector);
  const options = () => [...root.querySelectorAll('.team-menu--mention [role="option"]')];
  return { h, root, q, options, posted, calls, input: () => q('.team-composer__input'), scope: () => q('.team-composer__scope') };
}

test('a project reader sees @Jenny greyed with the reason: it cannot be picked by click, Enter or Tab, and the arrows skip it', (t) => {
  const h = env(t);
  const { input, options, root } = composerWith(t, h, { project: project({ role: 'reader' }) });
  type(h, '@', input());
  const [first, second] = options();
  assert.equal(first.getAttribute('aria-disabled'), 'true');
  assert.equal(strip(first.title), 'Only Site’s writers and admins can ask Jenny here.');
  assert.equal(strip(first.querySelector('.team-row__note').textContent), strip(first.title));
  assert.deepEqual(options().map((el) => el.getAttribute('aria-selected')), ['false', 'true', 'false'], 'the first choice is the first one that can be picked');
  first.click();
  assert.equal(input().value, '@', 'a click on it picks nothing');
  assert.equal(root.querySelector('.team-menu--mention').hidden, false, 'and leaves the list open');
  key(h, input(), 'ArrowUp');
  assert.equal(input().getAttribute('aria-activedescendant'), options()[2].id, 'ArrowUp from Maya skips it for @channel');
  key(h, input(), 'ArrowDown');
  assert.equal(input().getAttribute('aria-activedescendant'), second.id, 'and ArrowDown wraps past it');
  key(h, input(), 'Tab');
  assert.equal(input().value, '@Maya ', 'Tab picks the person');
  type(h, '@j', input());
  key(h, input(), 'Enter');
  assert.equal(input().value, '@j', 'Enter on a list whose only entry is greyed picks nothing');
});

// The project's brain as the host answers it: a brief with words, decisions some of which are archived.
const BRIEF = (text) => ({ ok: true, brief: { text }, rev: 3, jenny_md_available: false });
const DECISIONS = (...archived) => ({ ok: true, decisions: archived.map((a, i) => ({ id: 'dec_' + i, title: 't' + i, archived: a })), rev: 3 });
const brainCalls = (answers) => async (method) => answers[method] || { ok: false, error: { code: '', reason: 'team_brain_off' } };
const ask = (c) => { type(c.h, '@j', c.input()); key(c.h, c.input(), 'Enter'); };
const scopeOf = (c) => strip(c.scope().textContent);

test('the scope line in a project channel names the brief and decisions as the host has them: the files clause only while the project has files, another sentence in a thread', async (t) => {
  const h = env(t);
  const both = brainCalls({ projectBriefGet: BRIEF('Ship the parser'), projectDecisionsList: DECISIONS(false, true) });
  const main = composerWith(t, h, {}, { call: both });
  ask(main);
  await flush();
  assert.equal(scopeOf(main), 'Jenny reads this message and up to 10 before it, and Site’s brief and decisions, and can read Site’s files. Everyone in #site sees her reply.');
  const bare = composerWith(t, h, { project: project({ files: false }) }, { call: both });
  ask(bare);
  await flush();
  assert.equal(scopeOf(bare), 'Jenny reads this message and up to 10 before it, and Site’s brief and decisions. Everyone in #site sees her reply.');
  const thread = composerWith(t, h, {}, { threadRootId: ROOT, call: both });
  ask(thread);
  await flush();
  assert.equal(scopeOf(thread), 'Jenny reads this thread and Site’s brief and decisions, and can read Site’s files. Everyone in #site sees her reply.');
  const team = composerWith(t, h, { kind: 'team', project: null, channelName: 'team' }, { call: both });
  ask(team);
  await flush();
  assert.equal(scopeOf(team), 'Jenny reads this message and up to 10 before it. Everyone in #team sees her reply.', '#team keeps today’s wording');
  assert.deepEqual(team.calls.filter((c) => /^project/.test(c.method)), [], '#team reads nothing of a project');
});

test('the scope line names only what the project holds: a brief with words, a decision that is not archived; the brain off, empty or unreadable says nothing of them', async (t) => {
  const h = env(t);
  const cases = [
    ['a brief only', { projectBriefGet: BRIEF('Ship it'), projectDecisionsList: DECISIONS() }, 'and Site’s brief, and can read'],
    ['a brief of blanks is no brief', { projectBriefGet: BRIEF('  \n '), projectDecisionsList: DECISIONS(false) }, 'and Site’s decisions, and can read'],
    ['archived decisions are no decisions', { projectBriefGet: BRIEF(''), projectDecisionsList: DECISIONS(true, true) }, 'and can read'],
    ['the brain off on the host', {}, 'and can read'],
    ['an old host', { projectBriefGet: { ok: false, error: { code: '', reason: 'unsupported_operation' } }, projectDecisionsList: { ok: false, error: { code: '', reason: 'unsupported_operation' } } }, 'and can read'],
    ['a malformed answer', { projectBriefGet: { ok: true, brief: null }, projectDecisionsList: { ok: true, decisions: 'many' } }, 'and can read'],
  ];
  for (const [name, answers, clause] of cases) {
    const c = composerWith(t, h, {}, { call: brainCalls(answers) });
    ask(c);
    await flush();
    assert.ok(scopeOf(c).includes('before it, ' + clause), name + ': ' + scopeOf(c));
    assert.doesNotMatch(scopeOf(c), /if it has any/, name);
  }
  const thrown = composerWith(t, h, {}, { call: async (method) => { if (/^project/.test(method)) throw new Error('offline'); return { ok: true, text: '' }; } });
  ask(thrown);
  await flush();
  assert.equal(scopeOf(thrown), 'Jenny reads this message and up to 10 before it, and can read Site’s files. Everyone in #site sees her reply.', 'a read that fails names nothing');
});

test('while the read is out the line is the plain sentence and it changes when the answer lands; one read per project however much is typed; a brain push reads again', async (t) => {
  const h = env(t);
  let listener = null;
  const gate = { release: null };
  let brief = BRIEF('First');
  const call = (method) => {
    if (method === 'projectBriefGet') return new Promise((resolve) => { gate.release = () => resolve(brief); });
    if (method === 'projectDecisionsList') return Promise.resolve(DECISIONS(false));
    return Promise.resolve({ ok: true, text: '' });
  };
  const c = composerWith(t, h, {}, { call, listen: (fn) => { listener = fn; return () => { listener = null; }; } });
  ask(c);
  assert.equal(scopeOf(c), 'Jenny reads this message and up to 10 before it, and can read Site’s files. Everyone in #site sees her reply.', 'the plain sentence while the read is out');
  type(c.h, c.input().value + 'why', c.input());
  type(c.h, c.input().value + ' twice?', c.input());
  gate.release();
  await flush();
  assert.equal(scopeOf(c), 'Jenny reads this message and up to 10 before it, and Site’s brief and decisions, and can read Site’s files. Everyone in #site sees her reply.', 'it updates when the answer lands');
  assert.deepEqual([c.calls.filter((x) => x.method === 'projectBriefGet').length, c.calls.filter((x) => x.method === 'projectDecisionsList').length], [1, 1], 'one read each');
  assert.deepEqual(c.calls.find((x) => x.method === 'projectBriefGet').payload, { team_id: OTHER, project_id: 'project_site' });
  brief = BRIEF('');
  listener({ type: 'brain', team_id: OTHER, project_id: 'project_other', rev: 4 });
  await flush();
  assert.equal(c.calls.filter((x) => x.method === 'projectBriefGet').length, 1, 'another project\'s push changes nothing here');
  listener({ type: 'brain', team_id: OTHER, project_id: 'project_site', rev: 4 });
  assert.match(scopeOf(c), /Site’s brief and decisions/, 'the old state stays until the new one lands');
  await flush();
  gate.release();
  await flush();
  assert.equal(c.calls.filter((x) => x.method === 'projectBriefGet').length, 2, 'the push made one more read');
  assert.equal(scopeOf(c), 'Jenny reads this message and up to 10 before it, and Site’s decisions, and can read Site’s files. Everyone in #site sees her reply.', 'now only the decisions');
});

test('a member named Jenny and the @Jenny option are two mentions: one message holds the member\'s id token and the <@jenny> token, in either order', async (t) => {
  const h = env(t);
  const people = [{ member_id: 'member_me', display_name: 'Olive' }, { member_id: 'member_jen', display_name: 'Jenny' }, { member_id: 'member_maya', display_name: 'Maya' }];
  const c = composerWith(t, h, { people, knownName: (id) => ({ member_me: 'Olive', member_jen: 'Jenny', member_maya: 'Maya' }[id] || (id === 'jenny' ? 'Jenny' : '')) });
  type(h, '@', c.input());
  assert.deepEqual(c.options().map((el) => el.querySelector('.team-row__name').textContent), ['@Jenny', 'Jenny', 'Maya', '@channel']);
  const member = c.options()[1];
  assert.equal(member.querySelector('.team-row__note').textContent, 'teammate with this name', 'the row says it is a person');
  c.options()[0].click();
  assert.equal(c.input().value, '@Jenny ', 'the option keeps its own name');
  type(h, c.input().value + 'and @', c.input());
  c.options()[1].click();
  assert.equal(c.input().value, '@Jenny and @Jenny (member) ', 'the member is shown with a form that tells them apart');
  type(h, c.input().value + 'hi', c.input());
  key(h, c.input(), 'Enter');
  await flush();
  assert.equal(c.posted[0][1], '<@jenny> and <@member_jen> hi');
  // The other way round, and the same person twice.
  type(h, '@', c.input());
  c.options()[1].click();
  type(h, c.input().value + '@', c.input());
  c.options()[0].click();
  type(h, c.input().value + '@', c.input());
  c.options()[1].click();
  key(h, c.input(), 'Enter');
  await flush();
  assert.equal(c.posted[1][1].trim(), '<@member_jen> <@jenny> <@member_jen>');
});

test('only a successful post from the main timeline that asks Jenny tells the frame; a refusal keeps the draft and says why', async (t) => {
  const asked = [];
  const h = env(t);
  const main = composerWith(t, h, {}, { onAsked: (post) => asked.push(post) });
  type(main.h, '@j', main.input());
  key(main.h, main.input(), 'Enter');
  type(main.h, main.input().value + 'why twice?', main.input());
  key(main.h, main.input(), 'Enter');
  await flush();
  assert.equal(main.posted[0][1], '<@jenny> why twice?');
  assert.deepEqual(asked, [{ entryId: 'out_1', messageId: null }]);
  type(main.h, 'no ask here', main.input());
  key(main.h, main.input(), 'Enter');
  await flush();
  assert.equal(asked.length, 1, 'a post that does not ask tells no one');
  const thread = composerWith(t, h, {}, { threadRootId: ROOT, onAsked: (post) => asked.push(post) });
  type(thread.h, '<@jenny> in a thread', thread.input());
  key(thread.h, thread.input(), 'Enter');
  await flush();
  assert.equal(asked.length, 1, 'a thread is already open: nothing to open');
  const refused = { ok: false, error: { code: '', reason: 'team_jenny_busy' } };
  const bad = composerWith(t, h, {}, { post: async () => refused, onAsked: (post) => asked.push(post) });
  type(bad.h, '<@jenny> now', bad.input());
  key(bad.h, bad.input(), 'Enter');
  await flush();
  assert.equal(bad.input().value, '<@jenny> now', 'the draft stays');
  assert.equal(bad.q('.team-composer__hint').textContent, words.errorText(refused.error), 'the refusal is said in the hint');
  assert.equal(asked.length, 1, 'a refused ask opens nothing');
});

// ------------------------------------------------------------------ her live line

test('the live line says where her answer is: waiting with a place in line, reading, writing her text as plain text, failed with the reason', () => {
  const frame = (state, over = {}) => ({ ask_id: 'ask_1', state, text: null, position: null, served_by: null, reason: null, message_id: null, ...over });
  const at = (f, c = ctxOf()) => dom(jenny.liveItem(f, c).html);
  const label = (f, c) => strip(at(f, c).querySelector('.team-live-line__label').textContent);
  assert.equal(label(frame('waiting')), 'Waiting for a shared GPU');
  for (const [n, text] of [[1, '1st'], [2, '2nd'], [3, '3rd'], [4, '4th'], [11, '11th'], [12, '12th'], [13, '13th'], [21, '21st'], [22, '22nd']]) {
    assert.equal(label(frame('waiting', { position: n })), 'Waiting for a shared GPU · ' + text + ' in line', String(n));
  }
  assert.equal(label(frame('reading')), 'Reading Site’s files');
  assert.equal(label(frame('reading'), ctxOf({ project: project({ files: false }) })), 'Reading the thread', 'no files, no claim');
  assert.equal(label(frame('reading'), ctxOf({ kind: 'team', project: null })), 'Reading the thread');
  const waiting = jenny.liveItem(frame('waiting'), ctxOf());
  assert.equal(waiting.kind, 'jenny');
  assert.equal(waiting.role, 'status');
  const line = dom(waiting.html).querySelector('.team-live-line');
  assert.equal(line.dataset.state, 'live');
  assert.equal(line.querySelector('[data-project-action="stop"]'), null, 'nothing to stop here');
  const writing = at(frame('writing', { text: '<img src=x onerror=boom()>\nsecond *line*' }));
  assert.equal(writing.querySelector('img'), null, 'her words are text');
  assert.equal(writing.querySelector('.team-jenny-live__text').textContent, '<img src=x onerror=boom()>\nsecond *line*', 'plain text: no markdown');
  assert.equal(writing.querySelector('.team-msg__author').textContent, 'Jenny');
  assert.equal(writing.querySelector('.team-live-line__label').textContent, 'Writing…');
  assert.equal(jenny.liveItem(frame('writing', { text: 'a' }), ctxOf()).sig === jenny.liveItem(frame('writing', { text: 'ab' }), ctxOf()).sig, false, 'each new text redraws');
  const failed = jenny.liveItem(frame('failed', { reason: 'team_jenny_failed' }), ctxOf());
  assert.equal(dom(failed.html).querySelector('.team-live-line').dataset.state, 'failed');
  assert.equal(dom(failed.html).querySelector('.team-live-line__label').textContent, words.errorText({ code: '', reason: 'team_jenny_failed' }));
  assert.equal(label(frame('failed', { reason: null })), words.errorText({ code: '', reason: 'team_jenny_failed' }), 'no reason is the general one');
  assert.match(label(frame('failed', { reason: 'team_model_not_offered' })), /^The team’s model isn’t loaded on any connected PC right now\./, 'the stored team model nobody shares is said');
  assert.match(label(frame('failed', { reason: 'no_eligible_node' })), /^No connected PC can run the team’s model right now\./);
  assert.match(label(frame('failed', { reason: 'node_lost' })), /went offline/);
  assert.equal(label(frame('failed', { reason: 'channel_no_audience_node' })), words.errorText({ code: '', reason: 'channel_no_audience_node' }), 'a reason the table knows keeps its sentence');
  assert.equal(label(frame('failed', { reason: 'some_new_reason' })), words.errorText({ code: '', reason: 'team_jenny_failed' }), 'a reason with no sentence is the general one, never "unknown"');
  assert.equal(jenny.liveItem(frame('done'), ctxOf()), null, 'done leaves the stored reply to speak');
  assert.equal(jenny.liveItem(null, ctxOf()), null);
});

// ------------------------------------------------------------------ her reply line

const note = (over = {}) => ({ source: 'thread', messages: 3, project_files: false, ...over });
const jmsg = (over = {}) => ({ id: 'msg_j', author: { kind: 'jenny', member_id: 'member_me' }, text: 'Yes.', served_by: null, scope_note: note(), thread_root_id: ROOT, ...over });
const foot = (m, c = ctxOf()) => dom(jenny.replyLineHtml(m, c)).querySelector('.team-turn-line.team-jenny-foot');
const footText = (m, c) => strip(foot(m, c).querySelector('.team-turn-state').textContent);

test('her reply line says what she read and whose PC ran it: thread or window, singular or plural, with files, you or a teammate or nobody', () => {
  assert.equal(footText(jmsg({ scope_note: note({ messages: 1 }) })), 'Read this thread (1 message)');
  assert.equal(footText(jmsg()), 'Read this thread (3 messages)');
  assert.equal(footText(jmsg({ scope_note: note({ project_files: true }) })), 'Read this thread (3 messages) and project files');
  assert.equal(footText(jmsg({ scope_note: note({ messages: 1, project_files: true }) })), 'Read this thread (1 message) and project files');
  assert.equal(footText(jmsg({ scope_note: note({ source: 'window', messages: 1 }) })), 'Read 1 message of #site');
  assert.equal(footText(jmsg({ scope_note: note({ source: 'window', messages: 41, project_files: true }) })), 'Read 41 messages of #site and project files');
  assert.equal(footText(jmsg({ scope_note: note({ source: 'window', messages: 5, project_files: true, brief: true, decisions: true }) })), 'Read 5 messages of #site, the brief and decisions, and project files');
  assert.equal(footText(jmsg({ scope_note: note({ source: 'window', messages: 5, brief: true, decisions: true }) })), 'Read 5 messages of #site and the brief and decisions');
  assert.equal(footText(jmsg({ scope_note: note({ messages: 1, brief: true }) })), 'Read this thread (1 message) and the brief');
  assert.equal(footText(jmsg({ scope_note: note({ decisions: true, project_files: true }) })), 'Read this thread (3 messages), the decisions, and project files');
  assert.equal(footText(jmsg({ scope_note: note({ brief: false, decisions: 'yes' }) })), 'Read this thread (3 messages)', 'only true says it');
  assert.equal(footText(jmsg({ served_by: 'member_me', scope_note: note({ brief: true }) })), 'Read this thread (3 messages) and the brief · Ran on your PC');
  assert.equal(footText(jmsg({ served_by: 'member_me' })), 'Read this thread (3 messages) · Ran on your PC');
  assert.equal(footText(jmsg({ served_by: 'member_maya', scope_note: note({ project_files: true }) })), 'Read this thread (3 messages) and project files · Ran on Maya’s PC');
  assert.equal(footText(jmsg({ served_by: 'member_gone' })), 'Read this thread (3 messages) · Ran on a teammate’s PC');
  assert.equal(footText(jmsg({ served_by: null })), 'Read this thread (3 messages)', 'a null server says nothing');
  assert.equal(foot(jmsg()).querySelector('.team-turn-state').getAttribute('dir'), 'auto');
  assert.equal(footText(jmsg({ scope_note: note({ source: 'window' }) }), ctxOf({ channelName: '<b>x</b>' })), 'Read 3 messages of #<b>x</b>', 'a channel name is text');
  assert.equal(dom(jenny.replyLineHtml(jmsg({ scope_note: note({ source: 'window' }) }), ctxOf({ channelName: '<b>x</b>' }))).querySelector('b'), null);
  assert.equal(jenny.replyLineHtml(jmsg({ scope_note: undefined }), ctxOf()), '', 'no scope note, no line');
  assert.equal(jenny.replyLineHtml(jmsg({ author: { kind: 'member', member_id: 'member_maya' } }), ctxOf()), '', 'only Jenny’s own');
  assert.equal(jenny.replyLineHtml(jmsg({ scope_note: note({ messages: 0 }) }), ctxOf()), '', 'a note that counts nothing says nothing');
  const after = jenny.afterFor(jmsg(), ctxOf(), { frame: null });
  assert.equal(after.html, jenny.replyLineHtml(jmsg(), ctxOf()));
  assert.equal(jenny.afterFor(message(2), ctxOf(), { frame: null }).html, '', 'an ordinary message has none');
});

test('a root with a live frame shows "Jenny is replying…" as a link that opens its thread, and not once the frame is over', (t) => {
  env(t);
  const root = { ...message(2), thread_root_id: null };
  const live = jenny.afterFor(root, ctxOf(), { frame: { state: 'reading' } });
  const link = dom(live.html).querySelector('button.team-thread-link');
  assert.equal(link.textContent, 'Jenny is replying…');
  assert.equal(link.dataset.teamMsgAction, 'thread', 'the row’s own action opens the thread');
  assert.notEqual(live.sig, jenny.afterFor(root, ctxOf(), { frame: null }).sig);
  const failed = dom(jenny.afterFor(root, ctxOf(), { frame: { state: 'failed' } }).html).querySelector('button.team-thread-link');
  assert.equal(failed.textContent, 'Jenny couldn’t finish this reply', 'the channel says so once the thread is closed');
  assert.equal(failed.dataset.teamMsgAction, 'thread');
  assert.equal(jenny.afterFor({ ...root, thread_root_id: 'msg_root' }, ctxOf(), { frame: { state: 'failed' } }).html, '');
  assert.equal(jenny.afterFor(root, ctxOf(), { frame: null }).html, '');
});

// ------------------------------------------------------------------ Continue in Project Chat

function promoteSetup(h, { c = ctxOf(), answer = { ok: true, session_id: 'sess_new', message_id: 'm', reply_id: 'r' }, rootText = '  <@jenny> why does it load twice?\nsecond line', messages = [jmsg()] } = {}) {
  const scroll = h.window.document.createElement('div');
  h.window.document.body.append(scroll);
  const calls = [];
  const opened = [];
  const ctx = () => ({ ...c, openConversation: async (id, options) => { opened.push(id); if (options) opened.push(options.projectId); return true; } });
  const writes = { call: (method, payload) => { calls.push({ method, payload }); return Promise.resolve(typeof answer === 'function' ? answer(payload) : answer); } };
  let box = null;
  const draw = () => { scroll.innerHTML = messages.map((m) => '<div class="team-msg" data-message-id="' + m.id + '">' + box.after(m, ctx()).html + '</div>').join(''); };
  box = jenny.createThreadJenny({ scroll, chat: { jennyFrame: () => null }, teamId: OTHER, channelId: 'chan_project_site', rootId: ROOT, ctx, writes, rootText: () => rootText, redraw: draw });
  draw();
  const q = (selector) => scroll.querySelector(selector);
  const modal = (selector) => h.modal(selector);
  if (Array.isArray(h.cleanups)) h.cleanups.push(() => box.dispose());
  return { h, scroll, calls, opened, box, draw, q, modal, field: () => modal('[data-jenny-field="title"]'), create: () => modal('[data-step-modal-action="create"]'), more: () => q('.team-steps__more') };
}

test('Continue in Project Chat is on a reply for a project writer or admin only', (t) => {
  const h = env(t);
  for (const role of ['writer', 'admin']) {
    const s = promoteSetup(h, { c: ctxOf({ project: project({ role }) }) });
    assert.equal(s.more().textContent, 'Continue in Project Chat →', role);
    assert.equal(s.q('.team-jenny-foot').contains(s.more()), true, 'after the quiet line, in it');
  }
  assert.equal(promoteSetup(h, { c: ctxOf({ project: project({ role: 'reader' }) }) }).more(), null, 'a reader has none');
  assert.equal(promoteSetup(h, { c: ctxOf({ kind: 'team', project: null }) }).more(), null, '#team has no project');
  assert.ok(promoteSetup(h, { c: ctxOf({ kind: 'team', project: null }) }).q('.team-jenny-foot'), 'the quiet line stays');
});

test('pressing Continue opens one modal while keeping the link mounted; Create sends the exact call and opens the new Project Chat', async (t) => {
  const h = env(t);
  const s = promoteSetup(h);
  s.more().click();
  const dialog = s.modal('[role="dialog"][aria-modal="true"]');
  assert.equal(dialog.querySelector('.inv-step-modal-title').textContent, 'Continue in Project Chat');
  assert.ok(s.more() && s.q('[data-jenny-promote]') === null, 'the button stays visible in the row behind the modal');
  assert.equal(strip(dialog.querySelector('.inv-text-field-label').textContent), 'New Project Chat in Site');
  assert.equal(s.field().value, '@Jenny why does it load twice?', 'the thread root’s first line, its mention shown by name');
  assert.equal(s.field().getAttribute('maxlength'), '200');
  assert.equal(dialog.querySelector('.inv-text-field-hint').textContent, 'The thread goes in with names. Jenny starts only when someone asks her there.');
  assert.deepEqual([...dialog.querySelectorAll('.inv-step-modal-actions button')].map((b) => b.textContent), ['Cancel', 'Create']);
  assert.ok(s.create().classList.contains('btn--primary'));
  assert.equal(s.h.window.document.activeElement, s.field(), 'the field has the focus');
  s.field().value = 'Palette loads twice';
  s.field().dispatchEvent(new s.h.window.Event('input', { bubbles: true }));
  s.create().click();
  await flush();
  assert.deepEqual(s.calls, [{ method: 'chatPromote', payload: { channel_id: 'chan_project_site', root_id: ROOT, project_id: 'project_site', title: 'Palette loads twice',
    note: 'Continued in Project Chat: Palette loads twice' } }]);
  assert.deepEqual(s.opened, ['sess_new', 'project_site'], 'opened with the project, for a list that does not hold it yet');
  assert.equal(s.modal(), null, 'the modal is gone');
  assert.ok(s.more(), 'and Continue is still there');
});

test('Create is busy while the call is out and sends once; a refusal keeps the modal, the text and says why under the field', async (t) => {
  let release = null;
  const h = env(t);
  const s = promoteSetup(h, { answer: () => new Promise((resolve) => { release = resolve; }) });
  s.more().click();
  s.field().value = 'x'.repeat(300);
  s.field().dispatchEvent(new s.h.window.Event('input', { bubbles: true }));
  s.create().click();
  s.create()?.click();
  assert.equal(s.create().disabled, true, 'Create is greyed while the call is out');
  assert.equal(s.calls.length, 1, 'a second press sends nothing');
  assert.equal(s.calls[0].payload.title.length, 200, 'a title is at most 200 characters');
  release(refusal);
  await flush();
  assert.ok(s.modal(), 'the modal stays');
  assert.equal(s.field().value.length, 200, 'with its text');
  assert.equal(s.modal('.team-promote__error').textContent, words.errorText(refusal.error));
  assert.equal(s.create().disabled, false);
  assert.deepEqual(s.opened, []);
});

test('Enter in the field creates, Escape cancels and stays inside the modal; one dialog is open at a time', async (t) => {
  const two = [jmsg(), jmsg({ id: 'msg_k' })];
  const h = env(t);
  const s = promoteSetup(h, { messages: two });
  const buttons = () => [...s.scroll.querySelectorAll('.team-steps__more')];
  buttons()[0].click();
  assert.equal(h.window.document.querySelectorAll('[role="dialog"]').length, 1);
  buttons()[1].click();
  assert.equal(h.window.document.querySelectorAll('[role="dialog"]').length, 1, 'opening another replaces the first');
  assert.equal(buttons().length, 2, 'both Continue links stay mounted behind the modal');
  const esc = key(s.h, s.field(), 'Escape');
  assert.equal(esc.defaultPrevented, true, 'the thread column does not close for it');
  assert.equal(s.modal(), null);
  assert.equal(h.window.document.activeElement, buttons()[1], 'focus returns to the trigger');
  buttons()[1].click();
  key(s.h, s.field(), 'Enter');
  await flush();
  assert.equal(s.calls.length, 1, 'Enter submits');
  assert.equal(s.calls[0].payload.title, '@Jenny why does it load twice?');
});

// ------------------------------------------------------------------ milestone rows

const pulseMsg = (pulse, over = {}) => ({ id: 'msg_p', seq: 9, author: { kind: 'system', member_id: 'member_maya' }, created_at: '2026-12-07T16:12:00Z', pulse,
  refs: [{ kind: 'conversation', session_id: 'sess_1' }], text: '', thread_root_id: null, ...over });
const rowsStub = { timeText: () => '4:12 PM' };
const pulseOf = (m, c = ctxOf()) => { const item = jenny.pulseItem(m, c, rowsStub); return item && Object.assign(dom(item.html), { item }); };

test('a milestone row says what happened in the day divider’s voice: the four events, the counts, the linked or unlinked chat, then the time', () => {
  const plan = pulseOf(pulseMsg({ event: 'plan', count: null }));
  assert.equal(plan.item.kind, 'pulse');
  assert.equal(plan.item.key, 'pulse:msg_p');
  assert.equal(plan.item.role, 'note');
  assert.equal(plan.textContent, 'Maya accepted a plan in Parser <b>errors</b>4:12 PM');
  assert.equal(plan.querySelector('strong').textContent, 'Maya');
  const link = plan.querySelector('a');
  assert.deepEqual([link.getAttribute('href'), link.dataset.teamPulseSession, link.textContent], ['#', 'sess_1', 'Parser <b>errors</b>']);
  assert.equal(plan.querySelector('b'), null, 'a title is text');
  assert.equal(plan.querySelector('time').textContent, '4:12 PM');
  assert.equal(plan.querySelector('[data-message-id], [data-team-msg-action], .team-avatar, .team-acts'), null, 'no avatar, no actions, nothing to reply to');
  const text = (m) => pulseOf(m).textContent.replace('4:12 PM', '');
  const none = { refs: [] };
  assert.equal(text(pulseMsg({ event: 'upload', count: 3 }, none)), 'Maya uploaded 3 files');
  assert.equal(text(pulseMsg({ event: 'upload', count: 1 }, none)), 'Maya uploaded 1 file');
  assert.equal(text(pulseMsg({ event: 'upload', count: null }, none)), 'Maya uploaded files');
  assert.equal(text(pulseMsg({ event: 'conversation', count: null })), 'Maya started Parser <b>errors</b>');
  assert.equal(text(pulseMsg({ event: 'approval', count: null })), 'Jenny is waiting for an approval in Parser <b>errors</b>');
  assert.equal(pulseOf(pulseMsg({ event: 'approval', count: null })).querySelector('strong'), null, 'no name in front of Jenny');
  const gone = pulseOf(pulseMsg({ event: 'plan', count: null }, { refs: [{ kind: 'conversation', session_id: 'sess_gone' }] }));
  assert.equal(gone.textContent, 'Maya accepted a plan in a Project Chat4:12 PM', 'a chat that no longer resolves keeps its words, unlinked');
  assert.equal(gone.querySelector('a'), null);
  assert.equal(pulseOf(pulseMsg({ event: 'plan', count: null }, { author: { kind: 'system', member_id: 'member_gone' } })).querySelector('strong').textContent, 'Former member');
  assert.equal(pulseOf(pulseMsg({ event: 'plan', count: null })).item.sig === pulseOf(pulseMsg({ event: 'plan', count: null }), ctxOf({ conversationTitleOf: () => 'Renamed' })).item.sig, false, 'a rename redraws the row');
});

test('a system record without a milestone, or a member record with one, is not a milestone row; a press on the chat link opens it', () => {
  assert.equal(jenny.pulseItem(pulseMsg(undefined), ctxOf(), rowsStub), null);
  assert.equal(jenny.pulseItem(pulseMsg({ event: 'bogus', count: null }), ctxOf(), rowsStub), null);
  assert.equal(jenny.pulseItem(pulseMsg({ event: 'plan', count: null }, { author: { kind: 'member', member_id: 'member_maya' } }), ctxOf(), rowsStub), null);
  const opened = [];
  const c = ctxOf({ openConversation: (id) => { opened.push(id); return Promise.resolve(true); } });
  const link = pulseOf(pulseMsg({ event: 'plan', count: null })).querySelector('a');
  let prevented = false;
  assert.equal(jenny.pulseClick({ target: link, preventDefault: () => { prevented = true; } }, c), true);
  assert.deepEqual([opened, prevented], [['sess_1'], true]);
  assert.equal(jenny.pulseClick({ target: dom('<p>x</p>').firstChild, preventDefault() { throw new Error('not ours'); } }, c), false);
});

// ------------------------------------------------------------------ following an ask

test('after an ask posts, its message id opens the thread once the post settles; a failed or other post does not', () => {
  let listener = null;
  const chat = { pending: () => [], subscribe: (fn) => { listener = fn; return () => { listener = null; }; } };
  const opened = [];
  jenny.followAsk({ chat, teamId: OTHER, entryId: 'out_1', open: (id) => opened.push(id) });
  listener({ team_id: OTHER, type: 'typing' });
  listener({ team_id: OTHER, type: 'outbox', settled: [{ entry_id: 'out_x', ok: true, message_id: 'msg_x' }] });
  listener({ team_id: 'team_other', type: 'outbox', settled: [{ entry_id: 'out_1', ok: true, message_id: 'msg_wrong' }] });
  assert.deepEqual(opened, [], 'not another post, not another team');
  listener({ team_id: OTHER, type: 'outbox', settled: [{ entry_id: 'out_1', ok: true, message_id: 'msg_asked' }] });
  assert.deepEqual(opened, ['msg_asked']);
  assert.equal(listener, null, 'and it stops listening');
  jenny.followAsk({ chat, teamId: OTHER, entryId: 'out_2', open: (id) => opened.push(id) });
  listener({ team_id: OTHER, type: 'outbox', settled: [{ entry_id: 'out_2', ok: false, error: { reason: 'team_jenny_busy' } }] });
  assert.deepEqual(opened, ['msg_asked'], 'a failed post opens nothing');
  assert.equal(listener, null);
  const landed = { pending: () => [{ entry_id: 'out_3', message_id: 'msg_landed' }], subscribe: () => () => {} };
  jenny.followAsk({ chat: landed, teamId: OTHER, entryId: 'out_3', open: (id) => opened.push(id) });
  assert.deepEqual(opened, ['msg_asked', 'msg_landed'], 'a post that settled before the answer came is found at once');
  jenny.followAsk({ chat, teamId: OTHER, entryId: 'out_4', open: (id) => opened.push(id), messageId: 'msg_direct' });
  assert.deepEqual(opened.at(-1), 'msg_direct', 'an answer that carries the id needs no wait');
});

// ------------------------------------------------------------------ in the real thread and channel

const STREAM = { type: 'jenny_stream', channel_id: CHAN, root_id: ROOT, ask_id: 'ask_1', state: 'waiting', text: null, position: null, served_by: null, reason: null, message_id: null };
const liveIn = (h) => threadOf(h).querySelector('.team-jenny-live');
const replying = (h) => [...channelRow(h, 2).querySelectorAll('.team-thread-link')].filter((el) => el.textContent === 'Jenny is replying…');

test('the open thread follows the stream: her place in line, reading, her words as plain text, the failure; the channel root says she is replying', async (t) => {
  const { h } = await openThreadChat();
  t.after(h.restore);
  assert.equal(replying(h).length, 0);
  await openThreadFrom(h);
  assert.equal(liveIn(h), null, 'nothing before a frame');
  chatPush(h, { ...STREAM, position: 2 });
  await flush();
  assert.equal(liveIn(h).querySelector('.team-live-line__label').textContent, 'Waiting for a shared GPU · 2nd in line');
  assert.equal(liveIn(h).getAttribute('role'), 'status');
  assert.equal(replying(h).length, 1, 'the root in the channel says so');
  assert.equal(replying(h)[0].dataset.teamMsgAction, 'thread');
  chatPush(h, { ...STREAM, state: 'reading' });
  assert.equal(liveIn(h).querySelector('.team-live-line__label').textContent, 'Reading the thread');
  chatPush(h, { ...STREAM, state: 'writing', text: '<img src=x onerror=boom()> **bold** `app.js`' });
  assert.equal(liveIn(h).querySelector('.team-jenny-live__text').classList.contains('chat-bubble-markdown'), true);
  assert.equal(liveIn(h).querySelector('.team-jenny-live__text strong').textContent, 'bold');
  assert.equal(liveIn(h).querySelector('.team-jenny-live__text code').textContent, 'app.js');
  assert.equal(liveIn(h).querySelector('.team-jenny-live__text').textContent, '<img src=x onerror=boom()> bold app.js');
  assert.equal(threadOf(h).querySelector('img'), null);
  assert.equal(liveIn(h).querySelector('.team-live-line__label').textContent, 'Writing…');
  chatPush(h, { ...STREAM, state: 'failed', reason: 'team_jenny_failed' });
  assert.equal(liveIn(h).querySelector('.team-live-line').dataset.state, 'failed');
  assert.equal(liveIn(h).querySelector('.team-live-line__label').textContent, words.errorText({ code: '', reason: 'team_jenny_failed' }));
  assert.equal(replying(h).length, 0, 'a failed ask is not replying');
  chatPush(h, { ...STREAM, ask_id: 'ask_2' });
  assert.equal(liveIn(h).querySelector('.team-live-line').dataset.state, 'live', 'a new ask starts over');
  assert.equal(replying(h).length, 1);
  chatPush(h, { ...STREAM, ask_id: 'ask_2', state: 'done', message_id: 'msg_reply' });
  assert.equal(liveIn(h), null, 'done: the stored reply takes its place');
  assert.equal(replying(h).length, 0);
});

test('her stored reply in a thread carries the quiet line, with no Continue in #team', async (t) => {
  const asked = reply(4, { author: { kind: 'jenny', member_id: DOT }, text: 'It runs twice.', scope_note: note({ messages: 2 }), served_by: ME });
  const { h } = await openThreadChat({ answers: { chatThread: byRoot({ replies: [reply(3), asked] }) } });
  t.after(h.restore);
  await openThreadFrom(h);
  const row = threadOf(h).querySelector('.team-msg[data-message-id="' + asked.id + '"]');
  assert.equal(row.querySelector('.team-jenny-foot .team-turn-state').textContent.replace(/[⁨⁩]/g, ''), 'Read this thread (2 messages) · Ran on Olive Owner’s PC');
  assert.equal(row.querySelector('.team-steps__more'), null, 'team channels have no project to continue in');
  assert.equal(threadOf(h).querySelectorAll('.team-jenny-foot').length, 1, 'a member’s reply has none');
});

test('a milestone record in the channel is a quiet centred note, not a message row', async (t) => {
  const { h } = await openThreadChat();
  t.after(h.restore);
  const before = h.view.qa('[data-team-region="timeline"] .team-msg').length;
  pushMessages(h, [message(3, { author: { kind: 'system', member_id: DOT }, pulse: { event: 'upload', count: 3 }, refs: [], text: '' })]);
  await flush();
  const note = h.view.q('[data-team-region="timeline"] .team-pulse');
  assert.ok(note, 'the pulse row is drawn');
  assert.equal(note.getAttribute('role'), 'note');
  assert.equal(note.textContent.replace(/\s+/g, ' ').replace(/\d{1,2}:\d{2}.*$/, '').trim(), 'Dot uploaded 3 files');
  assert.equal(h.view.qa('[data-team-region="timeline"] .team-msg').length, before, 'it adds no message row');
  assert.equal(note.querySelector('[data-message-id]'), null);
});

test('asking @Jenny in the main channel opens the thread under your message once the post settles, on your screen only', async (t) => {
  const { h } = await openThreadChat();
  t.after(h.restore);
  const box = h.view.q('[data-team-region="composer"] .team-composer__input');
  type(h, '<@jenny> why twice?', box);
  key(h, box, 'Enter');
  await flush();
  assert.equal(h.sent('chatPost')[0].payload.text, '<@jenny> why twice?');
  assert.equal(threadOf(h), null, 'nothing opens before the post settles');
  chatPush(h, { type: 'outbox', outbox: [], settled: [{ entry_id: 'out_new', ok: true, message_id: ROOT }] });
  await flush();
  assert.ok(threadOf(h), 'the thread opens');
  assert.equal(h.sent('chatThread')[0].payload.root_id, ROOT);
  type(h, 'a plain note', box);
  key(h, box, 'Enter');
  await flush();
  chatPush(h, { type: 'outbox', outbox: [], settled: [{ entry_id: 'out_new', ok: true, message_id: msgId(9) }] });
  assert.equal(h.sent('chatThread').length, 1, 'a post that did not ask opens nothing');
});
