'use strict';

// new-test-file: row 226 C12 to C14 (a new surface: the daily brief's setup form, its quiet line and the three quiet notes); the channel,
// channel-menu and Jenny test files keep their own surfaces. The form and the lines run for real over the harness window; the host's
// answers (`chatBriefGet`, `chatBriefSet`, `chatBriefRun`) are faked here.

const test = require('node:test');
const assert = require('node:assert/strict');
const brief = require('../renderer/team/renderer-team-channel-brief');
const rows = require('../renderer/team/renderer-team-message-row');
const { OTHER, ME, DOT, MAYA, flush, memberTeam, harness, layout, chatChannel, chatMember, message, overview, key, menu, channelRow } = require('./helpers/team-settings-harness');

const strip = (text) => String(text).replace(/[⁨⁩]/g, '').replace(/\s+/g, ' ').trim();
const NAMES = { [ME]: 'Olive', [DOT]: 'Dot', [MAYA]: 'Maya' };
const model = (name, thinking = true) => ({ name, thinking });
const POOL = { nodes: [
  { node_id: 'node_AAAAAAAAAAAAAAAA', member_id: DOT, label: 'Tower', online: true, paused: false, busy_slots: 0, slots: 1, models: [model('qwen3:14b'), model('gemma4:12b', false)] },
  { node_id: 'node_BBBBBBBBBBBBBBBB', member_id: MAYA, label: 'Laptop', online: false, paused: false, busy_slots: 0, slots: 1, models: [] },
], team_model: 'qwen3:14b', automatic_model: null };
const SITE = { id: 'project_site', name: 'Site', role: 'admin' };
const SAVED = { channel_id: 'chan_team', rev: 3, on: true, time: '10:30', days: 'every', covers: { channels: true, chats: null, decisions: false, projects: [] },
  model: null, runs_on: DOT, first_idle: true, set_by: ME, set_at: '2026-12-01T09:00:00.000Z', last_run_at: null, last_result: null, paused: false };
const OPTIONS = [
  { project_id: 'project_docs', name: 'Docs', channel_id: 'chan_project_docs', coverable: true, missing: 0, total: 5 },
  { project_id: 'project_site', name: 'Site', channel_id: 'chan_project_site', coverable: false, missing: 2, total: 5 },
];
const CHATS = [{ session_id: 'session_a', title: 'Palette' }, { session_id: 'session_b', title: 'Parser' }, { session_id: 'session_c', title: 'Release' }, { session_id: 'session_d', title: '' }];

function env(t) { const h = harness({ show: false }); t.after(h.restore); return h; }

// The form over a fresh root, with the host faked: `answers[method]` is a value or a function of the payload.
async function open(t, h, { kind = 'team', project = null, channelName = 'team', answers = {}, chats = [], names = [], pool = POOL, now } = {}) {
  const root = h.window.document.createElement('div');
  h.window.document.body.append(root);
  const calls = [];
  const closed = [];
  const said = [];
  const reply = { chatBriefGet: { ok: true, brief: null, projects: [] }, chatBriefSet: (p) => ({ ok: true, brief: { ...SAVED, ...p, rev: 4 } }), chatBriefRun: { ok: true }, ...answers };
  const call = async (method, payload) => { calls.push({ method, payload }); const a = reply[method]; return typeof a === 'function' ? a(payload) : a; };
  const form = brief.createForm({ root, teamId: OTHER, channelId: project ? 'chan_project_site' : 'chan_team', channelName, kind, project, call, pool: () => pool,
    nameOf: (id) => NAMES[id] || '', channelNames: () => names, chatsOf: () => chats, onClose: () => closed.push(1), say: (text) => said.push(text), ...(now ? { now } : {}) });
  t.after(() => form.dispose());
  await flush();
  const q = (selector) => root.querySelector(selector);
  const win = h.window;
  const change = (el, value) => { if (typeof value === 'boolean') el.checked = value; else el.value = value; el.dispatchEvent(new win.Event('change', { bubbles: true })); };
  const sent = (method) => calls.filter((c) => c.method === method).map((c) => c.payload);
  return { root, q, calls, closed, said, form, change, sent, text: (selector) => strip(q(selector).textContent),
    cover: (name, id) => q(`[data-brief-cover="${name}"]${id ? `[data-brief-id="${id}"]` : ''}`), act: (name) => q(`[data-brief-act="${name}"]`),
    click: (el) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })), note: () => strip(q('[data-brief-note]').textContent),
    hint: () => strip(q('#teamBriefHint').textContent), options: (id) => [...q('#' + id).options].map((o) => strip(o.textContent)) };
}

// ------------------------------------------------------------------ who may set it

test('manageWhy: the owner on #team and a custom channel, a project admin on a project channel and sub-channel; anyone else gets the reason', () => {
  assert.equal(brief.manageWhy({ kind: 'team', teamRole: 'owner' }), null);
  assert.equal(brief.manageWhy({ kind: 'channel', teamRole: 'owner' }), null);
  assert.equal(brief.manageWhy({ kind: 'channel', teamRole: 'member' }), 'Only the team’s owner can set a daily brief here.');
  assert.equal(brief.manageWhy({ kind: 'team', teamRole: 'read_only' }), 'Only the team’s owner can set a daily brief here.');
  for (const kind of ['project', 'project_sub']) {
    assert.equal(brief.manageWhy({ kind, teamRole: 'member', project: SITE }), null, 'a project admin');
    assert.equal(brief.manageWhy({ kind, teamRole: 'owner', project: { ...SITE, role: 'writer' } }), 'Only Site’s admins can set a daily brief here.', 'not the team owner by right');
    assert.equal(brief.manageWhy({ kind, teamRole: 'owner', project: null }), 'Only this project’s admins can set a daily brief here.');
  }
});

test('the host’s refusals in words', () => {
  const say = (reason) => brief.failText({ ok: false, error: { code: 'CMP-TEAM-0001', reason }, channelName: 'team' });
  assert.equal(say('team_brief_unavailable'), 'Daily briefs aren’t available on this host right now.');
  assert.equal(say('team_brief_forbidden'), 'You can’t set a daily brief here any more.');
  assert.equal(say('team_brief_stale'), 'Someone else changed this brief. Review it and save again.');
  assert.equal(say('team_brief_source_forbidden'), 'Not everyone in #team can open one of the things picked. Untick it and save again.');
  assert.equal(say('team_brief_pc_forbidden'), 'That PC’s owner can’t read #team. Pick another PC.');
  assert.equal(say('team_brief_limit'), 'This team already has 32 daily briefs.');
  assert.equal(say('team_brief_busy'), 'A brief is already being written here.');
  assert.equal(say('conversation_model_not_offered'), 'That model isn’t loaded on any connected PC right now. Pick another.');
  assert.equal(say('team_chat_archived'), 'This channel is archived.');
  assert.equal(say('team_jenny_not_in_dm'), 'Jenny can’t be asked in a direct message.');
  assert.ok(say('team_brief_invalid').length > 10);
});

// ------------------------------------------------------------------ the form

test('a new brief in #team: the spec’s defaults, the fields in order, Run now greyed until saved', async (t) => {
  const f = await open(t, env(t), { answers: { chatBriefGet: { ok: true, brief: null, projects: OPTIONS } }, names: ['random'] });
  assert.deepEqual(f.sent('chatBriefGet'), [{ channel_id: 'chan_team' }]);
  assert.equal(f.text('.team-brief__title'), 'Daily brief in #team');
  assert.equal(f.q('#teamBriefOn').getAttribute('aria-checked'), 'true');
  assert.match(f.text('.inv-toggle-description'), /^Jenny posts one summary here on a schedule\. Nobody has to ask\.$/);
  assert.equal(f.q('#teamBriefTime').value, '09:00');
  assert.equal(f.q('[data-inv-segmented="teamBriefDays"] [aria-checked="true"]').dataset.value, 'weekdays');
  assert.equal(f.text('legend'), 'Covers, since the last brief');
  assert.equal(f.cover('channels').checked, true);
  assert.equal(strip(f.cover('channels').closest('label').textContent), '#team and the channels everyone can read (#random)');
  assert.equal(f.q('[data-brief-cover="chats"]'), null, 'no Project Chats row outside a project');
  assert.deepEqual(f.options('teamBriefModel'), ['Team default · qwen3:14b', 'qwen3:14b', 'gemma4:12b']);
  assert.deepEqual(f.options('teamBriefPc'), ['Any PC that can read #team', 'Dot’s PC', 'Maya’s PC · offline']);
  assert.equal(f.hint(), 'Any PC whose member can read #team writes it. With the switch below on, only a PC that is running nothing.');
  assert.equal(f.q('#teamBriefIdle').getAttribute('aria-checked'), 'false');
  assert.match(strip(f.q('#teamBriefIdle').closest('label').textContent), /Use the first idle PC instead.*When the chosen PC is off or busy at brief time\. A PC counts as idle when it is sharing and running nothing\./);
  assert.equal(f.text('[data-brief-standing]'), 'Posts as Jenny in #team, so everyone on this team sees it. The host and the PC that writes it can read what it covers. The team’s owner sets this up; each change and each run is in the audit log.');
  assert.equal(f.act('save').disabled, false);
  assert.equal(f.act('run').disabled, true);
  assert.equal(f.act('run').title, 'Save first.');
  assert.equal(f.act('cancel').disabled, false);
});

test('a new brief in a project channel covers its channels, all its chats and its decisions; the standing note says who sees it', async (t) => {
  const f = await open(t, env(t), { kind: 'project', project: SITE, channelName: 'Site', chats: CHATS, names: ['palette-bugs', 'release'] });
  assert.equal(strip(f.cover('channels').closest('label').textContent), '#Site and its channels (#palette-bugs, #release)');
  assert.equal(f.cover('chats').checked, true);
  assert.equal(f.text('[data-brief-chats-sub]'), 'All 4 chats.');
  assert.equal(f.cover('decisions').checked, true);
  assert.equal(strip(f.cover('decisions').closest('label').textContent), 'Decisions and file changes');
  assert.equal(f.text('[data-brief-standing]'), 'Posts as Jenny in #Site, so everyone in Site sees it. The host and the PC that writes it can read what it covers. A project admin sets this up; each change and each run is in the audit log.');
  f.click(f.act('save'));
  await flush();
  assert.deepEqual(f.sent('chatBriefSet'), [{ channel_id: 'chan_project_site', expected_rev: 0, on: true, time: '09:00', days: 'weekdays', model: null, runs_on: null, first_idle: false,
    covers: { channels: true, chats: 'all', decisions: true, projects: [] } }]);
  assert.deepEqual(f.said, ['Daily brief saved.']);
  assert.equal(f.closed.length, 1, 'a saved brief closes the form');
  const bare = await open(t, env(t), { kind: 'project_sub', project: SITE, channelName: 'palette-bugs', chats: [] });
  assert.equal(strip(bare.cover('channels').closest('label').textContent), '#palette-bugs', 'with no other channels it names only itself');
});

test('a project some readers are not in is greyed with its sentence, never hidden, and never sent', async (t) => {
  const f = await open(t, env(t), { answers: { chatBriefGet: { ok: true, brief: { ...SAVED, covers: { channels: true, chats: null, decisions: false, projects: ['project_docs', 'project_site'] } }, projects: OPTIONS } } });
  const docs = f.cover('project', 'project_docs');
  const site = f.cover('project', 'project_site');
  assert.equal(strip(docs.closest('label').textContent), 'The Docs project');
  assert.equal(docs.disabled, false);
  assert.equal(docs.checked, true);
  assert.equal(f.text('[data-brief-project="project_docs"]'), 'Everyone in #team is in Docs.');
  assert.equal(strip(site.closest('label').textContent), 'The Site project');
  assert.equal(site.disabled, true);
  assert.equal(site.checked, false, 'unticked even though it was saved');
  assert.equal(f.text('[data-brief-project="project_site"]'), '2 of the 5 people in #team are not in Site. Set its brief up in #Site.');
  f.click(f.act('save'));
  await flush();
  assert.deepEqual(f.sent('chatBriefSet')[0].covers.projects, ['project_docs']);
  assert.equal(f.sent('chatBriefSet')[0].expected_rev, 3);
});

test('Save is greyed with its reason while nothing is covered or the time is not valid', async (t) => {
  const f = await open(t, env(t));
  f.change(f.cover('channels'), false);
  assert.equal(f.act('save').disabled, true);
  assert.equal(f.act('save').title, 'Pick at least one thing to cover.');
  assert.equal(f.note(), 'Pick at least one thing to cover.');
  f.click(f.act('save'));
  await flush();
  assert.deepEqual(f.sent('chatBriefSet'), []);
  f.change(f.cover('channels'), true);
  assert.equal(f.act('save').disabled, false);
  assert.equal(f.note(), '');
  f.change(f.q('#teamBriefTime'), '');
  assert.equal(f.act('save').disabled, true);
  assert.equal(f.note(), 'Enter a time, like 09:00.');
  f.change(f.q('#teamBriefTime'), '07:45');
  assert.equal(f.act('save').disabled, false);
});

test('Save sends every field with the revision the form holds, and the line under the PCs follows the choice', async (t) => {
  const f = await open(t, env(t), { answers: { chatBriefGet: { ok: true, brief: SAVED, projects: OPTIONS } } });
  assert.equal(f.q('#teamBriefTime').value, '10:30');
  assert.equal(f.q('[data-inv-segmented="teamBriefDays"] [aria-checked="true"]').dataset.value, 'every');
  assert.equal(f.q('#teamBriefPc').value, DOT);
  assert.equal(f.hint(), 'Tried first. Any idle PC whose member can read #team takes the brief when this one is off or busy.');
  f.click(f.q('#teamBriefIdle'));
  assert.equal(f.q('#teamBriefIdle').getAttribute('aria-checked'), 'false');
  assert.equal(f.hint(), `If it is off at ${brief.timeLabel('10:30')}, today’s brief is skipped and the channel says so.`);
  f.change(f.q('#teamBriefTime'), '08:15');
  assert.equal(f.hint(), `If it is off at ${brief.timeLabel('08:15')}, today’s brief is skipped and the channel says so.`);
  f.click(f.q('[data-inv-segmented="teamBriefDays"] [data-value="weekdays"]'));
  f.change(f.q('#teamBriefModel'), 'gemma4:12b');
  f.click(f.q('#teamBriefOn'));
  assert.equal(f.act('run').disabled, true, 'an unsaved change greys Run now');
  f.click(f.act('save'));
  await flush();
  assert.deepEqual(f.sent('chatBriefSet'), [{ channel_id: 'chan_team', expected_rev: 3, on: false, time: '08:15', days: 'weekdays', model: 'gemma4:12b', runs_on: DOT, first_idle: false,
    covers: { channels: true, chats: null, decisions: false, projects: [] } }]);
});

test('a saved model no longer offered stays listed, marked offline', async (t) => {
  const f = await open(t, env(t), { answers: { chatBriefGet: { ok: true, brief: { ...SAVED, model: 'llama3:8b', runs_on: MAYA }, projects: [] } } });
  assert.deepEqual(f.options('teamBriefModel'), ['Team default · qwen3:14b', 'qwen3:14b', 'gemma4:12b', 'llama3:8b · offline']);
  assert.equal(f.q('#teamBriefModel').value, 'llama3:8b');
  assert.equal(f.q('#teamBriefPc').value, MAYA);
});

test('a stale answer says so and reads the brief again; a refusal keeps the form and says why', async (t) => {
  let gets = 0;
  const f = await open(t, env(t), { answers: { chatBriefGet: () => { gets += 1; return { ok: true, brief: gets === 1 ? SAVED : { ...SAVED, rev: 7, time: '12:00' }, projects: [] }; },
    chatBriefSet: () => ({ ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_brief_stale' } }) } });
  f.click(f.act('save'));
  await flush();
  assert.equal(gets, 2);
  assert.equal(f.note(), 'Someone else changed this brief. Review it and save again.');
  assert.equal(f.q('#teamBriefTime').value, '12:00', 'the form shows what the host holds now');
  assert.equal(f.closed.length, 0);
  const g = await open(t, env(t), { answers: { chatBriefSet: { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_brief_limit' } } } });
  g.click(g.act('save'));
  await flush();
  assert.equal(g.note(), 'This team already has 32 daily briefs.');
  assert.equal(g.act('save').disabled, false, 'it can be tried again');
  const gone = await open(t, env(t), { answers: { chatBriefGet: { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_brief_unavailable' } } } });
  assert.equal(gone.note(), 'Daily briefs aren’t available on this host right now.');
  assert.equal(gone.act('save'), null);
  assert.equal(gone.act('cancel').disabled, false);
});

test('Run now works for a saved brief with no unsaved change: it runs, says so and closes; a refusal stays in the form', async (t) => {
  const f = await open(t, env(t), { answers: { chatBriefGet: { ok: true, brief: SAVED, projects: [] } } });
  assert.equal(f.act('run').disabled, false);
  f.change(f.q('#teamBriefModel'), 'gemma4:12b');
  assert.equal(f.act('run').title, 'Save first.');
  f.change(f.q('#teamBriefModel'), '');
  assert.equal(f.act('run').disabled, false, 'the same as saved again');
  f.click(f.act('run'));
  await flush();
  assert.deepEqual(f.sent('chatBriefRun'), [{ channel_id: 'chan_team' }]);
  assert.deepEqual(f.said, ['Writing today’s brief…']);
  assert.equal(f.closed.length, 1);
  const busy = await open(t, env(t), { answers: { chatBriefGet: { ok: true, brief: SAVED, projects: [] }, chatBriefRun: { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_brief_busy' } } } });
  busy.click(busy.act('run'));
  await flush();
  assert.equal(busy.note(), 'A brief is already being written here.');
  assert.equal(busy.closed.length, 0);
});

test('Choose chats… lists the project’s chats; picking some sends them, at most 20 can be ticked', async (t) => {
  const f = await open(t, env(t), { kind: 'project', project: SITE, channelName: 'Site', chats: CHATS });
  assert.equal(f.q('[data-brief-chats]').hidden, true);
  f.click(f.q('[data-brief-act="choose"]'));
  assert.equal(f.q('[data-brief-chats]').hidden, false);
  assert.equal(f.q('[data-brief-act="choose"]').getAttribute('aria-expanded'), 'true');
  assert.deepEqual([...f.root.querySelectorAll('[data-brief-cover="chat"]')].map((el) => strip(el.closest('label').textContent)), ['Palette', 'Parser', 'Release', 'Untitled chat']);
  f.change(f.cover('chats-all'), false);
  f.change(f.cover('chat', 'session_a'), false);
  f.change(f.cover('chat', 'session_d'), false);
  assert.equal(f.text('[data-brief-chats-sub]'), '2 of 4 chats.');
  f.click(f.act('save'));
  await flush();
  assert.deepEqual(f.sent('chatBriefSet')[0].covers.chats, ['session_b', 'session_c']);
  const many = Array.from({ length: 22 }, (_, i) => ({ session_id: 'session_' + i, title: 'Chat ' + i }));
  const g = await open(t, env(t), { kind: 'project', project: SITE, channelName: 'Site', chats: many });
  assert.equal(g.text('[data-brief-chats-sub]'), 'All 22 chats.');
  g.click(g.q('[data-brief-act="choose"]'));
  g.change(g.cover('chats-all'), false);
  for (let i = 0; i < 20; i += 1) g.change(g.cover('chat', 'session_' + i), true);
  assert.equal(g.cover('chat', 'session_20').disabled, true, 'a 21st cannot be ticked');
  assert.equal(g.cover('chat', 'session_3').disabled, false, 'a ticked one can be unticked');
  g.click(g.act('save'));
  await flush();
  assert.equal(g.sent('chatBriefSet')[0].covers.chats.length, 20);
});

test('Cancel and Esc close the form without a call; after dispose the form answers nothing', async (t) => {
  const h = env(t);
  const f = await open(t, h, { answers: { chatBriefGet: { ok: true, brief: SAVED, projects: [] } } });
  f.click(f.act('cancel'));
  assert.equal(f.closed.length, 1);
  const esc = key(h, f.q('#teamBriefTime'), 'Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(f.closed.length, 2);
  assert.deepEqual(f.sent('chatBriefSet'), []);
  f.form.dispose();
  f.click(f.act('save'));
  f.click(f.act('cancel'));
  key(h, f.q('#teamBriefTime'), 'Escape');
  await flush();
  assert.equal(f.closed.length, 2, 'no listener is left');
  assert.deepEqual(f.sent('chatBriefSet'), []);
});

// ------------------------------------------------------------------ in the channel

const ctxOf = (over = {}) => ({ me: ME, kind: 'team', teamRole: 'owner', project: null, archived: false, online: true, channelName: 'team',
  knownName: (id) => NAMES[id] || '', nameOf: (id) => NAMES[id] || 'Former member', author: (a) => ({ name: NAMES[a.member_id] || 'Former member' }), ...over });
const jennyRow = (note, over = {}) => ({ id: 'msg_1', author: { kind: 'jenny', member_id: ME }, served_by: DOT, scope_note: { brief: true, brief_chats: 0, brief_channels: 0, brief_decisions: 0, brief_projects: 0, brief_model: 'gemma4:12b', ...note }, ...over });
const lineOf = (html) => strip(html.replace(/<button[^>]*>.*?<\/button>/g, '').replace(/<[^>]+>/g, ''));

test('the brief’s quiet line names what it read, the model and the PC; counts of zero are left out', () => {
  const c = ctxOf();
  assert.equal(lineOf(brief.lineHtml(jennyRow({ brief_chats: 2, brief_channels: 1, brief_decisions: 1 }), c)), 'Daily brief · Read 2 Project Chats, #team, and 1 decision · gemma4:12b on Dot’s PC');
  assert.equal(lineOf(brief.lineHtml(jennyRow({ brief_chats: 1, brief_channels: 3, brief_projects: 2 }), c)), 'Daily brief · Read 1 Project Chat, 3 channels, and 2 projects · gemma4:12b on Dot’s PC');
  assert.equal(lineOf(brief.lineHtml(jennyRow({ brief_decisions: 4, brief_projects: 1 }), c)), 'Daily brief · Read 4 decisions and 1 project · gemma4:12b on Dot’s PC');
  assert.equal(lineOf(brief.lineHtml(jennyRow({ brief_channels: 1 }, { served_by: null }), c)), 'Daily brief · Read #team · gemma4:12b');
  assert.equal(lineOf(brief.lineHtml(jennyRow({ brief_channels: 1 }, { served_by: 'member_gone' }), c)), 'Daily brief · Read #team · gemma4:12b on a teammate’s PC');
  assert.equal(brief.lineHtml(jennyRow({ brief_channels: 1, brief_model: '' }), c), '', 'a reply with no brief model is an ordinary reply');
  assert.equal(brief.lineHtml({ id: 'm', author: { kind: 'jenny' }, scope_note: { messages: 3 } }, c), '', 'her ordinary reply is not a brief');
  assert.equal(brief.lineHtml({ id: 'm', author: { kind: 'jenny' }, scope_note: { messages: 3, brief: true, decisions: true } }, c), '', 'nor one that read the project’s brief');
  assert.equal(brief.isBrief({ brief: true, messages: 3 }), false);
  assert.equal(brief.isBrief({ brief: true, brief_chats: 0, brief_channels: 1, brief_decisions: 0, brief_projects: 0, brief_model: 'x' }), true);
  assert.equal(brief.lineHtml({ id: 'm', author: { kind: 'member' }, scope_note: { brief: true } }, c), '');
});

test('Brief settings follows the line for whoever may set the brief, and for nobody else', () => {
  const m = jennyRow({ brief_channels: 1 });
  const link = (html) => /data-team-tab-action="brief-open"[^>]*>Brief settings</.test(html);
  assert.equal(link(brief.lineHtml(m, ctxOf())), true, 'the owner on #team');
  assert.equal(link(brief.lineHtml(m, ctxOf({ teamRole: 'member' }))), false);
  assert.equal(link(brief.lineHtml(m, ctxOf({ archived: true }))), false, 'not in an archived channel');
  assert.equal(link(brief.lineHtml(m, ctxOf({ kind: 'project', teamRole: 'member', project: SITE }))), true, 'a project admin');
  assert.equal(link(brief.lineHtml(m, ctxOf({ kind: 'project', teamRole: 'owner', project: { ...SITE, role: 'writer' } }))), false);
});

const system = (note, over = {}) => ({ id: 'msg_2', author: { kind: 'system', member_id: ME }, created_at: '2026-12-08T09:00:00.000Z', text: 'x', brief_note: note, ...over });
const noteOf = (m, c = ctxOf()) => brief.noteItem(m, c, rows);

test('the missed line says whose PC was off or busy and when; other reasons use the pool’s sentence; Run now only for a manager', () => {
  const at = brief.timeLabel('09:00');
  const miss = (reason, over = {}) => noteOf(system({ kind: 'missed', reason, pc: DOT, time: '09:00', since: null }), ctxOf(over));
  const text = (item) => strip(item.html.replace(/<button.*?<\/button>/g, '').replace(/<time.*?<\/time>/g, '').replace(/<[^>]+>/g, ''));
  assert.equal(text(miss('pc_off')), `Today’s brief didn’t run: Dot’s PC was off at ${at}.`);
  assert.equal(text(miss('pc_busy')), `Today’s brief didn’t run: Dot’s PC was busy at ${at}.`);
  assert.equal(text(miss('host_off')), `Today’s brief didn’t run: the host was off at ${at}.`);
  assert.equal(text(miss('node_lost')), 'Today’s brief didn’t run: The PC that was answering went offline. Ask again.');
  assert.equal(text(miss('channel_model_offline')), 'Today’s brief didn’t run: The model picked for this channel isn’t loaded on any connected PC right now. Pick another model, or ask again when it is.');
  assert.equal(text(miss('team_jenny_failed')), 'Today’s brief didn’t run.');
  assert.equal(text(miss('something_new')), 'Today’s brief didn’t run.');
  const item = miss('pc_off');
  assert.deepEqual([item.kind, item.role, item.key], ['pulse', 'note', 'brief:msg_2'], 'a centred note, never a message row');
  assert.match(item.html, /data-team-tab-action="brief-run"[^>]*>Run now</);
  assert.doesNotMatch(item.html, /disabled/);
  assert.match(miss('pc_off', { online: false }).html, /<button[^>]*disabled[^>]*title="Available when the team is online\."[^>]*>Run now</);
  assert.match(miss('pc_off', { online: false }).html, /<span[^>]*>Available when the team is online\.<\/span>/, 'and says so in text');
  assert.doesNotMatch(miss('pc_off', { teamRole: 'member' }).html, /Run now/);
  assert.doesNotMatch(miss('pc_off', { kind: 'project', teamRole: 'owner', project: { ...SITE, role: 'writer' } }).html, /Run now/);
  assert.notEqual(miss('pc_off').sig, miss('pc_off', { online: false }).sig, 'the line is drawn again when the team goes offline');
});

test('the nothing-new and paused lines, and a system message with no brief note is left to the timeline', () => {
  const text = (item) => strip(item.html.replace(/<time.*?<\/time>/g, '').replace(/<[^>]+>/g, ''));
  assert.equal(text(noteOf(system({ kind: 'nothing', reason: null, pc: null, time: null, since: null }))), 'Nothing new. No brief today.');
  const since = noteOf(system({ kind: 'nothing', reason: null, pc: null, time: null, since: '2026-12-07T09:00:00.000Z' }));
  assert.equal(text(since), `Nothing new since ${rows.lastSeenText('2026-12-07T09:00:00.000Z')}. No brief today.`);
  assert.doesNotMatch(since.html, /Run now/);
  const paused = { kind: 'paused', reason: null, pc: null, time: null, since: null };
  assert.equal(text(noteOf(system(paused))), 'The daily brief is paused: Olive can no longer run it. The owner can set it up again.');
  assert.equal(text(noteOf(system(paused), ctxOf({ kind: 'project_sub', project: SITE }))), 'The daily brief is paused: Olive can no longer run it. An admin can set it up again.');
  const named = noteOf(system(paused, { author: { kind: 'system', member_id: 'member_x' } }), ctxOf({ author: () => ({ name: '<img src=x>' }) }));
  assert.ok(!named.html.includes('<img'), 'a name is text');
  assert.equal(noteOf({ id: 'm', author: { kind: 'system' }, text: 'x' }), null);
  assert.equal(noteOf(system({ kind: 'other' })), null);
  assert.equal(noteOf({ id: 'm', author: { kind: 'member' }, brief_note: { kind: 'paused' } }), null);
});

// ------------------------------------------------------------------ the channel options menu and the timeline

const PEOPLE = [chatMember(ME, 'Olive Owner', { role: 'owner' }), chatMember(DOT, 'Dot'), chatMember(MAYA, 'Maya')];
const CUSTOM = 'chan_c_aaaaaaaaaaaaaaaa';
const OLD = 'chan_c_cccccccccccccccc';
const custom = (id, name, over = {}) => chatChannel({ channel_id: id, kind: 'channel', name, topic: '', created_by: MAYA, archived: false, archived_by: null, changes: [], rev: 3, ...over });
const asOwner = () => memberTeam({ role: 'owner', member_id: ME, display_name: 'Olive Owner' });

async function tab(t, { team = asOwner(), channels = [chatChannel({ name: 'team', topic: '', created_by: null, archived: false, archived_by: null, changes: [] }), custom(CUSTOM, 'design'), custom(OLD, 'old', { archived: true })],
  messages = [], answers = {} } = {}) {
  const h = harness({ show: false, teams: [team], answers: { chatOverview: overview({ channels, members: PEOPLE }),
    chatHistory: (p) => ({ ok: true, messages: messages.map((m) => ({ ...m, channel_id: p.channel_id })), has_more: false }), ...answers } });
  t.after(h.restore);
  layout(h);
  h.cleanups.push(h.chat.use());
  h.showTab();
  await flush();
  return h;
}
const options = (h) => h.view.q('[data-team-tab-action="channel-menu"]');
const item = (h) => menu(h).querySelector('[data-value="brief"]');
async function openMenu(h) { options(h).click(); await flush(); }

test('Channel options › Daily brief…: open for the owner on #team, greyed with its reason for anyone else and in an archived channel, absent in a direct conversation', async (t) => {
  const h = await tab(t);
  await openMenu(h);
  assert.deepEqual([...menu(h).querySelectorAll('[role="menuitem"]')].map((el) => el.dataset.value), ['rename', 'topic', 'brief', 'archive', 'delete']);
  assert.equal(strip(item(h).textContent).startsWith('Daily brief…'), true);
  assert.equal(item(h).disabled, false);
  key(h, item(h), 'Escape');
  await flush();
  h.view.q('[data-team-channel="' + OLD + '"]') || h.view.q('.team-channels-fold');
  const member = await tab(t, { team: memberTeam() });
  await openMenu(member);
  assert.equal(item(member).disabled, true);
  assert.equal(strip(item(member).textContent).includes('Only the team’s owner can set a daily brief here.'), true);
  const dm = await tab(t, { channels: [chatChannel({ name: 'team' }), chatChannel({ channel_id: 'chan_dm_' + 'a'.repeat(64), kind: 'dm', participants: [ME, DOT] })] });
  dm.view.q('[data-team-channel^="chan_dm_"]').click();
  await flush();
  assert.equal(options(dm), null, 'a direct conversation has no channel options, so no brief item');
});

test('Daily brief… in an archived channel is greyed with the archived reason', async (t) => {
  const h = await tab(t);
  h.view.q('[data-team-tab-action="archived-fold"]').click();
  await flush();
  h.view.q('[data-team-channel="' + OLD + '"]').click();
  await flush();
  await openMenu(h);
  assert.equal(item(h).disabled, true);
  assert.equal(strip(item(h).textContent).includes('It is archived. Unarchive it to change it.'), true);
});

test('opening the form asks the host, shows it in place of the box, and Esc closes it and returns the focus to Channel options', async (t) => {
  const h = await tab(t, { answers: { chatBriefGet: { ok: true, brief: null, projects: [] } } });
  await openMenu(h);
  item(h).click();
  await flush();
  const main = h.view.q('.team-main');
  assert.deepEqual(h.sent('chatBriefGet').map((c) => c.payload), [{ team_id: OTHER, channel_id: 'chan_team' }]);
  assert.equal(main.dataset.brief, 'open', 'the timeline and the box are hidden while it is open');
  assert.equal(strip(main.querySelector('[data-team-region="brief"] .team-brief__title').textContent), 'Daily brief in #team');
  assert.ok(main.querySelector('[data-team-region="composer"]'), 'the box is hidden, not removed');
  key(h, main.querySelector('#teamBriefTime'), 'Escape');
  await flush();
  assert.equal(main.dataset.brief, undefined);
  assert.equal(main.querySelector('[data-team-region="brief"]'), null);
  assert.equal(h.window.document.activeElement, options(h));
  await openMenu(h);
  item(h).click();
  await flush();
  h.view.q('[data-brief-act="cancel"]').click();
  await flush();
  assert.equal(h.window.document.activeElement, options(h), 'Cancel returns it too');
  assert.equal(h.sent('chatBriefSet').length, 0);
});

test('Daily brief… on a project’s channels: open for a project admin, greyed with the project’s name for anyone else; the project’s own channel has that one item', async (t) => {
  const h = env(t);
  const doc = h.window.document;
  const channels = require('../renderer/team/renderer-team-channels');
  const SUB = 'chan_psub_project_site_aaaaaaaaaaaaaaaa';
  const rows = [chatChannel({ channel_id: 'chan_team', kind: 'team', name: 'team' }), chatChannel({ channel_id: 'chan_project_site', kind: 'project' }),
    chatChannel({ channel_id: SUB, kind: 'project_sub', name: 'palette', project_id: 'project_site', created_by: ME, archived: false })];
  const before = globalThis.rendererTeamProjectStore;
  t.after(() => { if (before === undefined) delete globalThis.rendererTeamProjectStore; else globalThis.rendererTeamProjectStore = before; });
  const ui = (role) => {
    globalThis.rendererTeamProjectStore = { getProjectStore: () => ({ project: () => ({ id: 'project_site', name: 'Site', role }), conversationsOf: () => CHATS }) };
    doc.body.innerHTML = '<div id="c"><button id="teamChannelMenuButton"></button><div class="team-main"><div data-team-region="timeline"></div><div data-team-region="composer"></div></div></div>';
    const team = { team_id: OTHER, member_id: ME, role: 'member' };
    return { team, ui: require('../renderer/team/renderer-team-channel-menu').createChannelUi({ container: () => doc.getElementById('c'), frame: () => null, live: () => ({ errors: {} }),
      chat: () => ({ channel: (_t, id) => rows.find((r) => r.channel_id === id) || null, team: () => ({ channels: rows }), member: () => null }), team: () => team, channels, show: () => {}, render: () => {},
      exportChannel: () => {}, syncHead: () => {} }) };
  };
  for (const [id, expected] of [[SUB, ['rename', 'topic', 'brief', 'archive', 'delete']], ['chan_project_site', ['brief']]]) {
    const a = ui('admin');
    channels.select(OTHER, id);
    a.ui.click('channel-menu', null, a.team);
    await flush();
    const list = [...menu(h).querySelectorAll('[role="menuitem"]')];
    assert.deepEqual(list.map((el) => el.dataset.value), expected);
    assert.equal(menu(h).querySelector('[data-value="brief"]').disabled, false, 'a project admin');
    key(h, menu(h).querySelector('[data-value="brief"]'), 'Escape');
    await flush();
    const w = ui('writer');
    channels.select(OTHER, id);
    w.ui.click('channel-menu', null, w.team);
    await flush();
    const grey = menu(h).querySelector('[data-value="brief"]');
    assert.equal(grey.disabled, true);
    assert.equal(strip(grey.textContent).includes('Only Site’s admins can set a daily brief here.'), true);
    key(h, grey, 'Escape');
    await flush();
  }
  const a = ui('admin');
  channels.select(OTHER, SUB);
  a.ui.click('channel-menu', null, a.team);
  await flush();
  menu(h).querySelector('[data-value="brief"]').click();
  await flush();
  assert.deepEqual(h.sent('chatBriefGet').map((c) => c.payload), [{ team_id: OTHER, channel_id: SUB }]);
  assert.equal(doc.querySelector('.team-main').dataset.brief, 'open');
  assert.ok(strip(doc.querySelector('.team-brief__title').textContent).startsWith('Daily brief in #'));
  a.ui.dispose();
  assert.equal(doc.querySelector('[data-team-region="brief"]'), null, 'closing the tab ends the form');
  assert.equal(doc.querySelector('.team-main').dataset.brief, undefined);
});

test('switching channel drops the open form', async (t) => {
  const h = await tab(t);
  await openMenu(h);
  item(h).click();
  await flush();
  h.view.q('[data-team-channel="' + CUSTOM + '"]').click();
  await flush();
  assert.equal(h.view.q('[data-team-region="brief"]'), null);
  assert.equal(h.view.q('.team-main').dataset.brief, undefined);
});

test('in the timeline: the brief is Jenny’s row with its quiet line and Brief settings; the notes are centred lines; Run now asks the host', async (t) => {
  const brief1 = message(1, { author: { kind: 'jenny', member_id: ME }, text: 'Since Monday', served_by: DOT,
    scope_note: { brief: true, brief_chats: 2, brief_channels: 1, brief_decisions: 1, brief_projects: 0, brief_model: 'gemma4:12b' } });
  const missed = message(2, { author: { kind: 'system', member_id: ME }, text: 'The brief did not run.', brief_note: { kind: 'missed', reason: 'pc_off', pc: DOT, time: '09:00', since: null } });
  const h = await tab(t, { messages: [brief1, missed], answers: { chatBriefRun: { ok: true }, chatBriefGet: { ok: true, brief: null, projects: [] } } });
  const row = channelRow(h, 1);
  assert.ok(row, 'her row is a message row');
  assert.equal(strip(row.querySelector('.team-brief-foot .team-turn-state').textContent), 'Daily brief · Read 2 Project Chats, #team, and 1 decision · gemma4:12b on Dot’s PC');
  assert.equal(channelRow(h, 2), null, 'the quiet line is never a message row');
  const line = h.view.q('[data-team-region="timeline"] .team-pulse');
  assert.equal(strip(line.querySelector('span').textContent), `Today’s brief didn’t run: Dot’s PC was off at ${brief.timeLabel('09:00')}.`);
  line.querySelector('[data-team-tab-action="brief-run"]').click();
  await flush();
  assert.deepEqual(h.sent('chatBriefRun').map((c) => c.payload), [{ team_id: OTHER, channel_id: 'chan_team' }]);
  row.querySelector('[data-team-tab-action="brief-open"]').click();
  await flush();
  assert.equal(h.sent('chatBriefGet').length, 1, 'Brief settings opens the form');
  assert.ok(h.view.q('[data-team-region="brief"]'));
});

test('in the timeline a member who may not set the brief sees the lines without the links', async (t) => {
  const brief1 = message(1, { author: { kind: 'jenny', member_id: ME }, text: 'Since Monday', served_by: DOT, scope_note: { brief: true, brief_channels: 1, brief_model: 'gemma4:12b' } });
  const missed = message(2, { author: { kind: 'system', member_id: ME }, text: 'x', brief_note: { kind: 'missed', reason: 'pc_off', pc: DOT, time: '09:00', since: null } });
  const h = await tab(t, { team: memberTeam(), messages: [brief1, missed] });
  assert.ok(channelRow(h, 1).querySelector('.team-brief-foot'));
  assert.ok(h.view.q('.team-pulse'));
  assert.equal(h.view.q('[data-team-tab-action="brief-open"]'), null);
  assert.equal(h.view.q('[data-team-tab-action="brief-run"]'), null);
});

test('a project whose name already ends in project does not repeat the word, and the days note names weekends explicitly', async (t) => {
  const projects = [
    ...OPTIONS,
    { project_id: 'project_q', name: 'Quarterly planning project', channel_id: 'chan_project_q', coverable: true, missing: 0, total: 5 },
  ];
  const weekday = await open(t, env(t), { answers: { chatBriefGet: { ok: true, brief: null, projects } }, now: () => new Date(2026, 11, 10) }); // Thursday
  assert.equal(strip(weekday.cover('project', 'project_docs').closest('label').textContent), 'The Docs project');
  assert.equal(strip(weekday.cover('project', 'project_q').closest('label').textContent), 'The Quarterly planning project');
  assert.equal(weekday.text('[data-brief-days-note]'), 'Runs Monday–Friday (skips Saturday and Sunday).');

  const weekend = await open(t, env(t), { answers: { chatBriefGet: { ok: true, brief: null, projects } }, now: () => new Date(2026, 11, 12) }); // Saturday
  assert.equal(weekend.text('[data-brief-days-note]'), 'Runs Monday–Friday (skips weekends, so it won’t run today). Pick Every day to include weekends.');
  weekend.click(weekend.q('[data-inv-segmented="teamBriefDays"] [data-value="every"]'));
  assert.equal(weekend.text('[data-brief-days-note]'), 'Runs every day, including weekends.');
});

// ------------------------------------------------------------------ audit R1: reasons beside the controls

test('Run now says why it is greyed in text beside it and is described by it; Save is described by the note under the form', async (t) => {
  const f = await open(t, env(t));
  const run = f.act('run');
  assert.equal(run.title, 'Save first.');
  assert.equal(f.text('[data-brief-run-why]'), 'Save first.');
  assert.equal(run.getAttribute('aria-describedby'), 'teamBriefRunWhy');
  assert.equal(run.hasAttribute('aria-description'), false);
  f.change(f.cover('channels'), false);
  assert.equal(f.act('save').getAttribute('aria-describedby'), 'teamBriefNote');
  assert.equal(f.q('#teamBriefNote').textContent, 'Pick at least one thing to cover.');
  f.change(f.cover('channels'), true);
  assert.equal(f.act('save').hasAttribute('aria-describedby'), false);
});

test('the missed line’s Run now, greyed offline, names its reason in text next to it', () => {
  const item = noteOf(system({ kind: 'missed', reason: 'pc_off', pc: DOT, time: '09:00', since: null }), ctxOf({ online: false }));
  const html = new (require('jsdom').JSDOM)('<body>' + item.html + '</body>').window.document;
  const run = html.querySelector('[data-team-tab-action="brief-run"]');
  assert.equal(run.disabled, true);
  const why = html.getElementById(run.getAttribute('aria-describedby'));
  assert.equal(why.textContent, 'Available when the team is online.');
  const online = noteOf(system({ kind: 'missed', reason: 'pc_off', pc: DOT, time: '09:00', since: null }), ctxOf());
  assert.doesNotMatch(online.html, /aria-describedby|Available when/);
});
