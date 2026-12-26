'use strict';

// new-test-file: row 226 C5 to C8 (a new surface: the channel message box's Tools chip, model pill, Ask Jenny, Ctrl+Enter and typed @Jenny,
// and the quiet settings lines). tests/renderer-team-composer.test.js (590 lines) and tests/renderer-team-channel-jenny.test.js (593 lines)
// are at their 600-line cap. Real composer, controls and timeline; the DOM comes from the harness window. The host side
// (`chatJennyPrefs`, `channel.jenny`, `channel.jenny_log`) is faked here.

const test = require('node:test');
const assert = require('node:assert/strict');
const jenny = require('../renderer/team/renderer-team-channel-jenny');
const channelControls = require('../renderer/team/renderer-team-channel-controls');
const { OTHER, CHAN, DOT, ME, flush, message, harness, openChat, memberTeam, type, key } = require('./helpers/team-settings-harness');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const strip = (text) => String(text).replace(/[⁨⁩]/g, '').replace(/\s+/g, ' ').trim();
const PEOPLE = { member_me: 'Olive', member_maya: 'Maya', member_dot: 'Dot' };
const project = (over = {}) => ({ id: 'project_site', name: 'Site', role: 'writer', files: true, ...over });
const ctxOf = (over = {}) => ({ me: 'member_me', canWrite: true, kind: 'team', project: null, direct: false, channelName: 'team', channelId: CHAN, teamId: OTHER,
  nameOf: (id) => PEOPLE[id] || 'Former member', knownName: (id) => (id === 'jenny' ? 'Jenny' : PEOPLE[id] || ''),
  author: (a) => (a && a.kind === 'jenny' ? { name: 'Jenny', initial: 'J', jenny: true } : { name: PEOPLE[a.member_id] || 'Former member', initial: '' }),
  conversationTitleOf: () => '', openConversation: async () => true, online: true, state: 'online', locked: false, archived: false, ownerName: '',
  channelTitle: '#team', othersOf: () => null, people: [{ member_id: 'member_me', display_name: 'Olive' }, { member_id: 'member_maya', display_name: 'Maya' }], ...over });
const inSite = (over = {}) => ctxOf({ kind: 'project', project: project(), channelName: 'site', channelId: 'chan_project_site', channelTitle: '#site', ...over });

const model = (name, thinking = true) => ({ name, thinking });
const node = (over = {}) => ({ node_id: 'node_AAAAAAAAAAAAAAAA', member_id: DOT, label: 'Tower', online: true, paused: false, busy_slots: 0, slots: 1, models: [model('qwen3:14b'), model('gemma4:12b', false)], ...over });
const POOL = { nodes: [node()], team_model: 'qwen3:14b', automatic_model: null };
const DOWN = { nodes: [node({ models: [model('gemma4:12b', false)] })], team_model: 'qwen3:14b', automatic_model: null }; // the team default is not offered
const JENNY = { model: null, reasoning_effort: null, read_files: true };

// A composer on a channel, as the tab frame wires it: the row and the GPU list come from getters the test moves.
function boxWith(t, h, { ctx = ctxOf(), row = {}, pool = POOL, answer = async () => ({ ok: true, rev: 2, jenny: JENNY }), threadRootId = null } = {}) {
  const root = h.window.document.createElement('div');
  h.window.document.body.append(root);
  const state = { row: { channel_id: ctx.channelId, kind: ctx.kind, jenny: JENNY, jenny_log: [], ...row }, pool };
  const posted = [];
  const calls = [];
  const writes = { call: async (method, payload) => { calls.push({ method, payload }); return method === 'chatJennyPrefs' ? answer(payload) : { ok: true, text: '' }; },
    post: async (...args) => { posted.push(args); return { ok: true, entry_id: 'out_1' }; } };
  const composer = require('../renderer/team/renderer-team-composer').createComposer({ root, chat: { typing: () => [], channel: () => state.row }, teamId: OTHER, channelId: ctx.channelId,
    ctx: () => ctx, writes, threadRootId, listen: () => () => {}, pool: () => state.pool });
  t.after(() => composer.dispose());
  const q = (selector) => root.querySelector(selector);
  const tools = () => q('[id$="teamConvToolsChip"]');
  const pill = () => q('[id$="teamConvModelPill"]');
  return { h, root, q, state, posted, calls, composer, tools, pill, input: () => q('.team-composer__input'), hint: () => q('.team-composer__hint').textContent,
    ask: () => q('[data-team-composer="ask"]'), send: () => q('[data-team-composer="send"]'), scope: () => q('.team-composer__scope'),
    above: () => q('[data-team-box="above"]'), prefs: () => calls.filter((c) => c.method === 'chatJennyPrefs').map((c) => c.payload),
    rows: () => [...root.querySelectorAll('.composer-tool-row')].map((el) => ({ label: strip(el.querySelector('.composer-tool-label').textContent),
      sub: strip(el.querySelector('.composer-tool-sub').textContent), on: el.querySelector('button[role="switch"]').getAttribute('aria-checked'),
      off: el.querySelector('button[role="switch"]').disabled, blocked: el.dataset.blocked })) };
}
function env(t) { const h = harness({ show: false }); t.after(h.restore); return h; }
const press = (h, el, over = {}) => el.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, ...over }));

// ------------------------------------------------------------------ asking

test('asksJenny: her token or the typed word at a word start and end, any case, for a member who may ask; never a member named Jenny', () => {
  const c = ctxOf();
  const yes = ['@Jenny hi', 'hi @jenny', 'hi @JENNY, summarize', '(@Jenny)', 'ok\n@Jenny', 'hello <@jenny>', '@Jenny', 'thanks @Jenny: go'];
  const no = ['', 'hi', '@Jennyfer', 'x@Jenny', 'mail a@jenny.com', 'hi @Jenny_ok', 'Jenny', '@Jenny (member) hi', '<@member_jenny>', 'hi @@Jenny'];
  for (const text of yes) assert.equal(jenny.asksJenny(text, new Map(), c), true, JSON.stringify(text));
  for (const text of no) assert.equal(jenny.asksJenny(text, new Map(), c), false, JSON.stringify(text));
  assert.equal(jenny.asksJenny('hi @Jenny', new Map(), ctxOf({ canWrite: false })), false, 'a read-only member asks nothing');
  assert.equal(jenny.asksJenny('hi @Jenny', new Map(), inSite({ project: project({ role: 'reader' }) })), false, 'nor does a project reader');
  assert.equal(jenny.asksJenny('hi @Jenny', new Map(), ctxOf({ direct: true, kind: 'dm' })), false, 'nor a direct conversation');
  assert.equal(jenny.asksJenny('hi @Jenny', new Map(), ctxOf({ kind: null })), false, 'nor a channel not known yet');
  assert.equal(jenny.asksJenny('hey @Jenny (member)', new Map([['@Jenny (member)', '<@member_x>']]), c), false, 'the picked member of that name');
});

// ------------------------------------------------------------------ the bar, the hint, asking

test('the bar in a channel: mention, link, code, attach, Tools, the model pill, Ask Jenny, Send, and the hint under the box; a direct conversation keeps today’s', (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  const order = [...b.root.querySelectorAll('.team-composer__bar [data-team-composer], .team-composer__bar .team-conv-ctl, .team-composer__hint')]
    .map((el) => el.dataset.teamComposer || (el.classList.contains('team-composer__hint') ? 'hint' : el.classList.contains('team-conv-ctl--tools') ? 'tools' : 'model'));
  assert.deepEqual(order, ['mention', 'refs', 'code', 'attach', 'tools', 'model', 'ask', 'send', 'hint']);
  assert.equal(b.q('.team-composer__bar .team-composer__hint'), null, 'the hint is not in the bar');
  const dm = boxWith(t, h, { ctx: ctxOf({ direct: true, kind: 'dm', channelId: 'dm_x', channelTitle: 'Maya', othersOf: () => ['member_maya'] }) });
  assert.deepEqual([...dm.root.querySelectorAll('.team-composer__bar [data-team-composer], .team-composer__bar .team-conv-ctl')].map((el) => el.dataset.teamComposer || 'ctl'), ['mention', 'refs', 'code', 'attach', 'send']);
  assert.equal(dm.ask(), null);
  assert.equal(dm.above(), null);
  assert.equal(dm.hint(), 'Markdown · Enter to send', 'the direct conversation says what it always did');
  assert.equal(dm.send().textContent.trim(), 'Send');
});

test('the three hints, in order: nothing offered to pick, the draft asks, the rule; offline and errors stay first', async (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  assert.equal(b.hint(), 'Enter sends · Ctrl+Enter asks Jenny');
  type(h, 'hello', b.input());
  assert.equal(b.hint(), 'Enter sends · Ctrl+Enter asks Jenny');
  type(h, 'hello @jenny', b.input());
  assert.equal(b.hint(), 'Enter asks Jenny');
  type(h, 'hello @Jennyfer', b.input());
  assert.equal(b.hint(), 'Enter sends · Ctrl+Enter asks Jenny', 'another word is no ask');
  const down = boxWith(t, h, { pool: DOWN });
  assert.equal(down.hint(), 'Pick a model to ask Jenny');
  type(h, 'hello @jenny', down.input());
  assert.equal(down.hint(), 'Pick a model to ask Jenny', 'the pick comes first while no model answers');
  const picked = boxWith(t, h, { pool: DOWN, row: { jenny: { ...JENNY, model: 'gemma4:12b' } } });
  assert.equal(picked.hint(), 'Enter sends · Ctrl+Enter asks Jenny', 'a pick that is offered needs none');
  const offline = boxWith(t, h, { ctx: ctxOf({ state: 'offline' }) });
  assert.equal(offline.hint(), 'Sends when the host is back');
});

test('Send reads Ask Jenny while the draft asks, and the separate button is gone; Ask Jenny is greyed on an empty draft with its reason', (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  assert.equal(b.ask().disabled, true);
  assert.equal(b.ask().title, 'Ask Jenny. Type a message first.');
  assert.equal(b.ask().getAttribute('aria-description'), 'Type a message first.');
  assert.deepEqual([b.send().textContent.trim(), b.send().title, b.send().disabled], ['Send', 'Send. Type a message first.', true]);
  type(h, 'summarize this', b.input());
  assert.deepEqual([b.ask().disabled, b.ask().title, b.ask().textContent.trim()], [false, 'Ask Jenny (Ctrl+Enter)', 'Ask Jenny']);
  assert.deepEqual([b.send().textContent.trim(), b.send().title], ['Send', 'Send (Enter)']);
  type(h, 'summarize this @Jenny', b.input());
  assert.equal(b.ask(), null, 'not drawn while the draft asks');
  assert.deepEqual([b.send().textContent.trim(), b.send().title, b.send().disabled], ['Ask Jenny', 'Ask Jenny (Enter)', false]);
  assert.equal(b.scope().hidden, false, 'the scope line shows');
  assert.equal(strip(b.scope().textContent), 'Jenny reads this message and up to 10 before it. Everyone in #team sees her reply.');
  type(h, '', b.input());
  assert.ok(b.ask(), 'back with an empty draft');
  assert.equal(b.ask().disabled, true);
});

test('a typed @Jenny is sent as her token in its place; @Jennyfer and a word inside another stay plain text', async (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  type(h, 'hi @jenny, summarize', b.input());
  key(h, b.input(), 'Enter');
  await flush();
  assert.equal(b.posted[0][1], 'hi <@jenny>, summarize');
  type(h, 'hi @Jennyfer and x@Jenny', b.input());
  key(h, b.input(), 'Enter');
  await flush();
  assert.equal(b.posted[1][1], 'hi @Jennyfer and x@Jenny');
  type(h, '@Jenny one and @Jenny two', b.input());
  key(h, b.input(), 'Enter');
  await flush();
  assert.equal(b.posted[2][1], '<@jenny> one and @Jenny two', 'the first one only');
  type(h, 'see @Jenny', b.input());
  press(h, b.send());
  await flush();
  assert.equal(b.posted[3][1], 'see <@jenny>', 'Send, which reads Ask Jenny, does the same');
});

test('Ctrl+Enter, Cmd+Enter and the Ask Jenny button send the draft as an ask with her token first; an empty draft sends nothing', async (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  key(h, b.input(), 'Enter', { ctrlKey: true });
  press(h, b.ask());
  await flush();
  assert.equal(b.posted.length, 0, 'nothing typed');
  type(h, 'summarize this', b.input());
  assert.equal(key(h, b.input(), 'Enter', { ctrlKey: true }).defaultPrevented, true);
  await flush();
  assert.equal(b.posted[0][1], '<@jenny> summarize this');
  type(h, 'and this', b.input());
  key(h, b.input(), 'Enter', { metaKey: true });
  await flush();
  assert.equal(b.posted[1][1], '<@jenny> and this');
  type(h, 'and that', b.input());
  press(h, b.ask());
  await flush();
  assert.equal(b.posted[2][1], '<@jenny> and that');
  type(h, 'plain words', b.input());
  key(h, b.input(), 'Enter');
  await flush();
  assert.equal(b.posted[3][1], 'plain words', 'Enter alone is still a message');
  type(h, '@Jenny already asks', b.input());
  key(h, b.input(), 'Enter', { ctrlKey: true });
  await flush();
  assert.equal(b.posted[4][1], '<@jenny> already asks', 'the typed word is her token, not a second one');
});

test('a draft that cannot ask: a project reader and a read-only member see Ask Jenny, the chip and the pill greyed with the reason, and the popovers open read-only', async (t) => {
  const h = env(t);
  const b = boxWith(t, h, { ctx: inSite({ project: project({ role: 'reader' }) }) });
  type(h, 'hello @Jenny please', b.input());
  const why = 'Only Site’s writers and admins can ask Jenny here.';
  assert.deepEqual([b.ask().disabled, strip(b.ask().title), strip(b.ask().getAttribute('aria-description'))], [true, 'Ask Jenny. ' + why, why]);
  assert.equal(b.send().textContent.trim(), 'Send', 'the typed word asks nothing for a reader');
  assert.equal(b.tools().getAttribute('aria-disabled'), 'true');
  assert.equal(b.pill().getAttribute('aria-disabled'), 'true');
  press(h, b.tools());
  assert.equal(strip(b.root.querySelector('.team-conv-ro').textContent), why);
  assert.equal(b.root.querySelector('button[role="switch"]:not([disabled])'), null, 'every switch is greyed');
  press(h, b.pill());
  assert.ok(b.root.querySelector('.team-conv-ro'));
  assert.equal(b.root.querySelector('[data-pref-model]:not([disabled])'), null);
  key(h, b.input(), 'Enter', { ctrlKey: true });
  await flush();
  assert.equal(b.posted.length, 0, 'Ctrl+Enter sends nothing a reader may not ask');
  assert.equal(strip(b.hint()), why, 'and says why');
  const readOnly = boxWith(t, h, { ctx: ctxOf({ kind: 'channel', channelName: 'design', canWrite: false }) });
  assert.equal(readOnly.root.querySelector('.team-composer__input'), null, 'a read-only member has the sentence, not the box');
});

// ------------------------------------------------------------------ the model pill

test('the pill: the pick, else the team default, else Automatic; its dot, title and picker (the groups, the thinking segments, the footer)', (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  assert.deepEqual([strip(b.pill().textContent), b.pill().title], ['qwen3:14b', 'The team default, set by the host in Settings › Team']);
  assert.ok(b.pill().querySelector('.status-dot--ok'), 'a ready PC offers it');
  const picked = boxWith(t, h, { row: { jenny: { ...JENNY, model: 'gemma4:12b' } } });
  assert.deepEqual([strip(picked.pill().textContent), picked.pill().title], ['gemma4:12b', 'Picked for #team']);
  const auto = boxWith(t, h, { pool: { nodes: [node({ models: [model('a:1'), model('b:2')] })], team_model: '', automatic_model: '' } });
  assert.equal(strip(auto.pill().textContent), 'Automatic');
  const down = boxWith(t, h, { pool: DOWN });
  assert.ok(down.pill().querySelector('.status-dot--error'), 'no ready PC offers the default');
  press(h, b.pill());
  const names = [...b.root.querySelectorAll('.composer-model-picker-option')].map((el) => strip(el.textContent));
  assert.deepEqual(names, ['Team default · qwen3:14b', 'qwen3:14b', 'gemma4:12b']);
  assert.equal(strip(b.root.querySelector('.composer-model-picker-group').textContent), 'On Dot’s PC');
  assert.ok(b.root.querySelector('.composer-model-picker-thinking'), 'the default thinks: the segments show');
  assert.equal(strip(b.root.querySelector('.inv-popover-footer').textContent),
    'Applies to #team, for everyone who asks Jenny or Catch me up here. The team default lives in Settings › Team.');
  press(h, b.pill());
  press(h, picked.pill());
  assert.equal(picked.root.querySelector('.composer-model-picker-thinking'), null, 'a model that does not think has none');
});

test('picking a model saves it for the channel: chatJennyPrefs with the model; back to the team default sends null; a refusal is said in the hint', async (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  press(h, b.pill());
  press(h, [...b.root.querySelectorAll('[data-pref-model]')].find((el) => el.dataset.prefModel === 'gemma4:12b'));
  await flush();
  assert.deepEqual(b.prefs(), [{ channel_id: CHAN, model: 'gemma4:12b', reasoning_effort: null }], 'a model that does not think puts the effort back');
  b.state.row = { ...b.state.row, jenny: { ...JENNY, model: 'gemma4:12b' } };
  b.composer.update();
  press(h, b.pill());
  press(h, [...b.root.querySelectorAll('[data-pref-model]')].find((el) => el.dataset.prefModel === ''));
  await flush();
  assert.deepEqual(b.prefs()[1], { channel_id: CHAN, model: null }, 'the default thinks: no effort to put back');
  const refused = boxWith(t, h, { answer: async () => ({ ok: false, error: { code: '', reason: 'conversation_model_not_offered' } }) });
  press(h, refused.pill());
  press(h, [...refused.root.querySelectorAll('[data-pref-model]')].find((el) => el.dataset.prefModel === 'gemma4:12b'));
  await flush();
  assert.equal(refused.hint(), 'That model isn’t loaded on any connected PC right now. Pick another.');
  const forbidden = boxWith(t, h, { answer: async () => ({ ok: false, error: { code: '', reason: 'team_jenny_forbidden' } }) });
  press(h, forbidden.pill());
  press(h, [...forbidden.root.querySelectorAll('[data-pref-model]')].find((el) => el.dataset.prefModel === 'gemma4:12b'));
  await flush();
  assert.equal(forbidden.hint(), 'Only this project’s writers and admins can ask Jenny here.');
});

test('thinking: a segment sends reasoning_effort for the channel', async (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  press(h, b.pill());
  press(h, b.root.querySelector('[data-inv-segmented="teamPrefEffort"] [data-value="high"]')); // row 250: the shared segmented control
  await flush();
  assert.deepEqual(b.prefs(), [{ channel_id: CHAN, reasoning_effort: 'high' }]);
});

test('no pick and the team default offered by no ready PC: the line above the box, Ask Jenny and Send-as-ask held with the sentence; a pick that went offline holds the same two', async (t) => {
  const h = env(t);
  const down = boxWith(t, h, { pool: DOWN });
  assert.equal(strip(down.above().textContent), 'The team default, qwen3:14b, is not available now. Pick another model.');
  type(h, 'summarize', down.input());
  const sentence = 'Ask Jenny. The team’s model is not available now: pick another.';
  assert.deepEqual([down.ask().disabled, down.ask().title, down.ask().getAttribute('aria-description')], [true, sentence, 'The team’s model is not available now: pick another.']);
  key(h, down.input(), 'Enter', { ctrlKey: true });
  await flush();
  assert.equal(down.posted.length, 0);
  type(h, 'summarize @Jenny', down.input());
  assert.deepEqual([down.send().textContent.trim(), down.send().disabled, down.send().title], ['Ask Jenny', true, sentence]);
  key(h, down.input(), 'Enter');
  await flush();
  assert.equal(down.posted.length, 0, 'the typed ask waits too');
  type(h, 'a plain message', down.input());
  key(h, down.input(), 'Enter');
  await flush();
  assert.equal(down.posted[0][1], 'a plain message', 'a message that asks nothing still goes');
  const gone = boxWith(t, h, { row: { jenny: { ...JENNY, model: 'old:7b' } } });
  assert.equal(strip(gone.above().textContent), 'old:7b is offline. Pick another model or use the team default.Use the team default');
  type(h, 'summarize', gone.input());
  assert.deepEqual([gone.ask().disabled, strip(gone.ask().title)], [true, 'Ask Jenny. old:7b is offline. Pick another model or use the team default.']);
  press(h, gone.above().querySelector('[data-project-action="pref-default"]'));
  await flush();
  assert.deepEqual(gone.prefs(), [{ channel_id: CHAN, model: null }]);
  const unread = boxWith(t, h, { pool: null });
  assert.equal(unread.above().innerHTML, '', 'an unread GPU list claims nothing');
  assert.equal(unread.ask().disabled, true);
  type(h, 'summarize', unread.input());
  assert.equal(unread.ask().disabled, false);
});

// ------------------------------------------------------------------ the Tools chip

test('the chip and its panel per channel kind: #team, a custom channel, a project’s channel with files, without files, with reading off', (t) => {
  const h = env(t);
  const title = (name) => 'What Jenny can do in #' + name;
  const team = boxWith(t, h);
  assert.deepEqual([team.tools().title, strip(team.tools().textContent)], [title('team'), 'Toolsguide only']);
  press(h, team.tools());
  const panel = () => team.root.querySelector('.composer-chat-panel');
  assert.equal(strip(panel().querySelector('.composer-chat-panel-title').textContent), title('team'));
  assert.equal(panel().querySelector('.composer-chat-panel-tally'), null, 'no tally where nothing counts');
  assert.equal(strip(panel().querySelector('.composer-chat-section-label').textContent), 'Project files');
  assert.deepEqual(team.rows(), [{ label: 'Read and search files', sub: 'Only in a project’s channel', on: 'false', off: true, blocked: 'true' },
    { label: 'Write and edit files', sub: 'Only in a Project Chat', on: 'false', off: true, blocked: 'true' }]);
  assert.equal(strip(panel().querySelector('.composer-chat-always-on').textContent), 'Always on: Jenny’s guide');
  assert.equal(strip(panel().querySelector('.composer-chat-panel-foot').textContent), 'For everyone who asks Jenny in #team');
  assert.equal(panel().querySelector('[data-pref-members]'), null, 'no tool lists: a channel reply is read-only');
  assert.equal(panel().querySelector('[data-pref-reset]'), null);

  const site = boxWith(t, h, { ctx: inSite() });
  assert.equal(strip(site.tools().textContent), 'Tools');
  press(h, site.tools());
  assert.equal(strip(site.root.querySelector('.composer-chat-panel-tally').textContent), '1 of 1 on');
  assert.equal(strip(site.root.querySelector('.composer-chat-section-label').textContent), 'In this project · Site');
  assert.deepEqual(site.rows(), [{ label: 'Read and search files', sub: 'Look through this project’s team files', on: 'true', off: false, blocked: 'false' },
    { label: 'Write and edit files', sub: 'Only in a Project Chat', on: 'false', off: true, blocked: 'true' }]);

  const noFiles = boxWith(t, h, { ctx: inSite({ project: project({ files: false }) }) });
  assert.equal(strip(noFiles.tools().textContent), 'Toolsoff on this host');
  press(h, noFiles.tools());
  assert.deepEqual([noFiles.rows()[0].sub, noFiles.rows()[0].off, noFiles.rows()[0].blocked], ['Off on this host: file access on this team host is not available yet', true, 'true']);

  const off = boxWith(t, h, { ctx: inSite(), row: { jenny: { ...JENNY, read_files: false } } });
  assert.equal(strip(off.tools().textContent), 'Tools1 off');
  press(h, off.tools());
  assert.equal(strip(off.root.querySelector('.composer-chat-panel-tally').textContent), '0 of 1 on');
  assert.equal(off.rows()[0].on, 'false');
});

test('the Read switch saves read_files for the channel; its popover closes with Escape and the listeners go with the composer', async (t) => {
  const h = env(t);
  const b = boxWith(t, h, { ctx: inSite() });
  press(h, b.tools());
  press(h, b.root.querySelector('button[role="switch"][id$="teamPrefSwitch-read"]'));
  await flush();
  assert.deepEqual(b.prefs(), [{ channel_id: 'chan_project_site', read_files: false }]);
  b.state.row = { ...b.state.row, jenny: { ...JENNY, read_files: false } };
  b.composer.update();
  assert.equal(b.rows()[0].on, 'false', 'the pushed row decides');
  assert.equal(strip(b.tools().textContent), 'Tools1 off');
  key(h, b.root.querySelector('.composer-chat-panel'), 'Escape');
  assert.equal(b.root.querySelector('.composer-chat-panel'), null);
  press(h, b.pill());
  assert.ok(b.root.querySelector('.composer-model-popover'));
  b.composer.dispose();
  const after = h.window.document.createElement('p');
  h.window.document.body.append(after);
  assert.doesNotThrow(() => after.click(), 'a click after dispose reaches no listener of the box');
});

test('the same controls in a thread’s box act on the same channel settings', async (t) => {
  const h = env(t);
  const b = boxWith(t, h, { threadRootId: 'msg_root' });
  assert.ok(b.tools() && b.pill() && b.ask());
  press(h, b.pill());
  press(h, [...b.root.querySelectorAll('[data-pref-model]')].find((el) => el.dataset.prefModel === 'qwen3:14b'));
  await flush();
  assert.deepEqual(b.prefs(), [{ channel_id: CHAN, model: 'qwen3:14b' }]);
});

// ------------------------------------------------------------------ the scope line, the quiet lines

test('the scope line drops its files clause while reading is off', (t) => {
  const h = env(t);
  const on = boxWith(t, h, { ctx: inSite() });
  type(h, '@Jenny', on.input());
  assert.match(strip(on.scope().textContent), /and can read Site’s files/);
  const off = boxWith(t, h, { ctx: inSite(), row: { jenny: { ...JENNY, read_files: false } } });
  type(h, '@Jenny', off.input());
  assert.equal(strip(off.scope().textContent), 'Jenny reads this message and up to 10 before it. Everyone in #site sees her reply.');
  assert.equal(strip(jenny.scopeText(inSite(), { readFiles: false })), 'Jenny reads this message and up to 10 before it. Everyone in #site sees her reply.');
  assert.equal(strip(jenny.scopeText(inSite(), { thread: true, readFiles: false })), 'Jenny reads this thread. Everyone in #site sees her reply.');
  assert.match(strip(jenny.scopeText(inSite())), /and can read Site’s files/, 'the default is unchanged');
});

const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString();
const NAMES = { member_dot: 'Dot', member_me: 'Olive' };
const helpers = (over = {}) => ({ nameOf: (id) => NAMES[id] || '', timeText: (v) => String(v).slice(11, 16), channelName: 'team', ...over });

test('the quiet lines from the channel’s log: a pick, back to the default, reading off and on, thinking; one line for a run by one member', () => {
  const lines = (log, stamps = []) => channelControls.notesOf({ log, stamps: stamps.map((m) => T0 + m * 60_000), ...helpers() }).map((n) => n.text);
  assert.deepEqual(lines([{ by: 'member_dot', at: at(1), model: 'qwen3:14b' }]), ['Dot set Jenny to qwen3:14b in #team · 10:01']);
  assert.deepEqual(lines([{ by: 'member_dot', at: at(1), model: 'qwen3:14b' }, { by: 'member_dot', at: at(2), model: null }, { by: 'member_dot', at: at(3), model: 'gemma4:12b' }]),
    ['Dot set Jenny to gemma4:12b in #team · 10:03']);
  assert.deepEqual(lines([{ by: 'member_dot', at: at(1), model: 'qwen3:14b' }, { by: 'member_me', at: at(2), model: null }]),
    ['Dot set Jenny to qwen3:14b in #team · 10:01', 'Olive set Jenny back to the team default in #team · 10:02']);
  assert.deepEqual(lines([{ by: 'member_dot', at: at(1), read_files: false }]), ['Dot turned off Read and search files in #team · 10:01']);
  assert.deepEqual(lines([{ by: 'member_dot', at: at(1), read_files: false }, { by: 'member_me', at: at(2), read_files: true }]),
    ['Dot turned off Read and search files in #team · 10:01', 'Olive turned on Read and search files in #team · 10:02']);
  assert.deepEqual(lines([{ by: 'member_dot', at: at(1), effort: 'high' }]), ['Dot set thinking to High in #team · 10:01']);
  assert.deepEqual(lines([{ by: 'member_dot', at: at(1), model: 'a' }, { by: 'member_dot', at: at(2), read_files: false }]), ['Dot set Jenny to a and turned off Read and search files in #team · 10:02']);
  assert.deepEqual(lines([{ by: 'member_dot', at: at(1), model: 'a' }, { by: 'member_dot', at: at(5), model: 'b' }], [3]), ['Dot set Jenny to a in #team · 10:01', 'Dot set Jenny to b in #team · 10:05'], 'a message between');
  assert.deepEqual(lines([{ by: 'member_dot', at: at(1), read_files: false }, { by: 'member_dot', at: at(2), read_files: true }]), [], 'off and on again nets nothing');
  assert.deepEqual(lines(undefined), []);
  assert.deepEqual(lines([null, 'x', { at: 'never' }]), []);
  const hostile = channelControls.notesOf({ log: [{ by: 'member_dot', at: at(1), model: '<img src=x onerror=1>' }], stamps: [], ...helpers({ channelName: '<b>x</b>' }) });
  assert.ok(hostile[0].inner.includes('&lt;img src=x onerror=1&gt;') && !hostile[0].inner.includes('<img') && !hostile[0].inner.includes('<b>x'), 'escaped');
});

test('the quiet lines stand in the channel timeline after the message they followed', async (t) => {
  const messages = [message(1, { created_at: at(-30) }), message(2, { created_at: at(-20) }), message(3, { created_at: at(30) })];
  const { h } = await openChat({ messages, channel: { jenny: JENNY, jenny_log: [{ by: DOT, at: at(-10), model: 'qwen3:14b' }, { by: ME, at: at(-9), read_files: false }] },
    teams: [memberTeam()], answers: { status: { ok: true, teams: [memberTeam()], pools: { [OTHER]: POOL } } } });
  t.after(h.restore);
  const kinds = h.view.qa('[data-team-region="timeline"] .team-msg, [data-team-region="timeline"] .team-chan-event').map((el) => (el.classList.contains('team-msg') ? 'msg' : strip(el.textContent).replace(/ · .*/, '')));
  assert.deepEqual(kinds, ['msg', 'msg', 'Dot set Jenny to qwen3:14b in #team', 'Olive Owner turned off Read and search files in #team', 'msg']);
});

test('through the tab: the box wired by the frame has the pill and Ask Jenny, the pool read from the team store, and Ctrl+Enter asks', async (t) => {
  const { h } = await openChat({ channel: { jenny: JENNY }, teams: [memberTeam()], answers: { status: { ok: true, teams: [memberTeam()], pools: { [OTHER]: POOL } } } });
  t.after(h.restore);
  const pill = h.view.q('[id$="teamConvModelPill"]');
  assert.equal(strip(pill.textContent), 'qwen3:14b');
  assert.equal(h.view.q('.team-composer__hint').textContent, 'Enter sends · Ctrl+Enter asks Jenny');
  type(h, 'summarize this');
  key(h, h.view.q('.team-composer__input'), 'Enter', { ctrlKey: true });
  await flush();
  assert.equal(h.sent('chatPost')[0].payload.text, '<@jenny> summarize this');
});

test('modelWhy: the sentence Catch me up and Ask Jenny share, for a default nobody offers and for a pick that went offline; none while the GPU list is unread', () => {
  const sentence = 'Ask Jenny. The team’s model is not available now: pick another.';
  assert.equal(channelControls.modelWhy({ row: { jenny: JENNY }, pool: DOWN }), sentence);
  assert.equal(channelControls.modelWhy({ row: {}, pool: DOWN }), sentence, 'a row with no settings reads as the defaults');
  assert.equal(channelControls.modelWhy({ row: { jenny: JENNY }, pool: POOL }), '');
  assert.equal(channelControls.modelWhy({ row: { jenny: JENNY }, pool: null }), '');
  assert.equal(channelControls.modelWhy({ row: { jenny: { ...JENNY, model: 'old:7b' } }, pool: POOL }), 'old:7b is offline. Pick another model or use the team default.');
  assert.equal(channelControls.modelWhy({ row: { jenny: { ...JENNY, model: 'gemma4:12b' } }, pool: DOWN }), '', 'a pick that is offered needs the default no more');
  assert.equal(channelControls.modelWhy({ row: { jenny: { ...JENNY, model: 'qwen3:14b' } }, pool: { ...POOL, nodes: [node({ paused: true })] } }), 'qwen3:14b is paused. Pick another model or use the team default.');
});

test('CSS: channel and thread composers wrap cleanly and let the model pill shrink; quiet system lines keep left padding under 720px', () => {
  const css = loadCascade();
  assertDeclares(css, '.team-composer', { container: 'teambar / inline-size' });
  assertDeclares(css, '.team-composer__bar .team-conv-ctl--model', { flex: '0 1 auto', 'min-inline-size': '0', 'margin-inline-start': 'auto' });
  // Gate run 2026-12-12: a wrapped row keeps Ask Jenny and Send at the end (the right group, styles/team-composer.css); the offline line's button never squeezes into a blob.
  assertDeclares(css, '.team-composer__right-group', { 'margin-inline-start': 'auto' });
  assertDeclares(css, '.team-drive .btn', { flex: 'none', 'white-space': 'nowrap' });
  assertDeclares(css, '.team-drive--above', { 'flex-wrap': 'wrap' });
  assertDeclares(css, '.team-chan-event', { 'padding-inline': '60px 18px' });
  assert.deepEqual(css.values('.team-chan-event', 'margin-inline'), [], 'margin-inline would be zeroed by the centered column rule');
  for (const selector of ['.team-chan-event', '.team-conv-note', '.team-pruned', '.team-timeline-error']) {
    const paddingRules = css.rulesFor(selector).filter((rule) => rule.declarations.some(([prop]) => prop === 'padding-inline'));
    assert.ok(paddingRules.length >= 2, `${selector} has base and narrow padding-inline rules`);
    const last = paddingRules.at(-1);
    assert.match(String(last.at), /@container teamview \(max-width: 720px\)/, `${selector} narrow override wins in cascade order`);
    assert.deepEqual(last.declarations.filter(([prop]) => prop === 'padding-inline'), [['padding-inline', '54px 12px', false]]);
  }
});

test('nobody shares a GPU: #team says it in a Project Chat’s words with the share button; no "Pick another model", even for a pick', (t) => {
  const h = env(t);
  const sentence = 'Nobody is sharing a GPU with Studio right now, so Jenny cannot answer here yet.';
  for (const over of [{ pool: { ...POOL, nodes: [] } }, { pool: { ...POOL, nodes: [node({ paused: true })] }, row: { jenny: { ...JENNY, model: 'old:7b' } } }]) {
    const b = boxWith(t, h, { ...over, ctx: ctxOf({ teamName: 'Studio' }) });
    assert.equal(strip(b.above().textContent), sentence + 'Share this PC’s GPU…');
    assert.equal(b.above().querySelector('button').dataset.teamTabAction, 'share-settings');
    type(h, 'summarize @Jenny', b.input());
    assert.deepEqual([b.send().disabled, b.send().title], [true, 'Ask Jenny. ' + sentence]);
    assert.notEqual(b.hint(), 'Pick a model to ask Jenny');
  }
});
