'use strict';

// new-test-file: row 172 (a new surface: the Tools chip, the model pill and the folded settings line); the conversation
// suites are at their line caps.
// The log folding is pure (renderer/team/renderer-team-conversation-controls.js `foldLog`); the controls are driven in the
// real conversation (tests/helpers/team-conversation-mount.js) over fake snapshots and a fake GPU list.

const test = require('node:test');
const assert = require('node:assert/strict');

const controls = require('../renderer/team/renderer-team-conversation-controls');
const { S1, OTHER, DOT, MAYA, LENA, message, snapshot, approval, flush } = require('./helpers/team-project-renderer-host');
const { mount, field, type } = require('./helpers/team-conversation-mount');

const T0 = Date.parse('2026-11-16T15:40:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString();
const values = (over = {}) => ({ model: null, effort: 'default', read: true, write: true, ...over });
const entry = (minutes, by, from, to) => ({ at: at(minutes), by, from: values(from), to: values(to) });
const NAMES = { member_sam: 'Sam', member_dot: 'Dot' };
const fold = (log, stamps = []) => controls.foldLog(log, stamps.map((m) => T0 + m * 60_000), { nameOf: (id) => NAMES[id] || '', timeText: (v) => String(v).slice(11, 16) });
const lines = (notes) => notes.map((n) => n.text);
const SAM = 'member_sam';

// ------------------------------------------------------------------ the folded log

test('foldLog: three changes by one member are one line with the net result, at the last change', () => {
  const log = [entry(1, SAM, {}, { model: 'gemma4-12b' }), entry(2, SAM, { model: 'gemma4-12b' }, { model: 'gemma4-12b', write: false }),
    entry(3, SAM, { model: 'gemma4-12b', write: false }, { model: 'gemma4-12b', write: false, effort: 'high' })];
  const notes = fold(log);
  assert.deepEqual(lines(notes), ['Sam set Jenny to gemma4-12b and set thinking to High and turned off Write and edit files · 15:43']);
  assert.equal(notes[0].at, T0 + 3 * 60_000);
  assert.match(notes[0].html, /^<div class="team-conv-note" role="note" dir="auto"><b>Sam<\/b> set Jenny to gemma4-12b/);
});

test('foldLog: a group that nets no change draws nothing; a change undone inside the group is not said', () => {
  assert.deepEqual(fold([entry(1, SAM, {}, { write: false }), entry(2, SAM, { write: false }, {})]), []);
  const net = fold([entry(1, SAM, {}, { model: 'a' }), entry(2, SAM, { model: 'a' }, { model: 'a', read: false }), entry(3, SAM, { model: 'a', read: false }, { read: false })]);
  assert.deepEqual(lines(net), ['Sam turned off Read and search files · 15:43']);
});

test('foldLog: a message or a turn between two changes makes two lines; two members alternating make separate lines', () => {
  const log = [entry(1, SAM, {}, { write: false }), entry(5, SAM, { write: false }, { write: false, effort: 'low' })];
  assert.deepEqual(lines(fold(log)), ['Sam set thinking to Low and turned off Write and edit files · 15:45']);
  assert.deepEqual(lines(fold(log, [3])), ['Sam turned off Write and edit files · 15:41', 'Sam set thinking to Low · 15:45']);
  assert.deepEqual(lines(fold(log, [0, 9])), ['Sam set thinking to Low and turned off Write and edit files · 15:45'], 'messages outside the group do not split it');
  const two = [entry(1, SAM, {}, { model: 'a' }), entry(2, 'member_dot', { model: 'a' }, { model: 'b' }), entry(3, SAM, { model: 'b' }, { model: 'c' })];
  assert.deepEqual(lines(fold(two)), ['Sam set Jenny to a · 15:41', 'Dot set Jenny to b · 15:42', 'Sam set Jenny to c · 15:43']);
});

test('foldLog review fix: changes older than the oldest held message stay apart', () => {
  const log = [entry(1, SAM, {}, { model: 'a' }), entry(2, SAM, { model: 'a' }, {}), entry(6, SAM, {}, { write: false }), entry(7, SAM, { write: false }, { write: false, read: false })];
  // A message at 15:45 is the oldest held: one may stand between 15:41 and 15:42 on a page not read, so those two stay apart.
  assert.deepEqual(lines(fold(log, [5])), ['Sam set Jenny to a · 15:41', 'Sam set Jenny back to the team default · 15:42',
    'Sam turned off Read and search files and turned off Write and edit files · 15:47']);
});

test('the channel reads a numeric message time (a host may send one) when it splits a group', async (t) => {
  const log = [entry(4, DOT, {}, { write: false }), entry(6, DOT, { write: false }, {})];
  const messages = [message('m_old', 'user', 'first', { timestamp: at(-5), author: { kind: 'member', member_id: MAYA } }),
    message('m_num', 'user', 'between', { timestamp: T0 + 5 * 60_000, author: { kind: 'member', member_id: MAYA } })];
  const m = mount(t, { open: opened({ preference_log: log }, { messages }), gpus: GPUS });
  await flush();
  // Without the numeric 15:45 the 15:44 and 15:46 changes would fold into one group that nets nothing and draws no line.
  assert.deepEqual([...m.root.querySelectorAll('.team-conv-note')].map((el) => text(el).replace(/ · .*/, '')),
    ['Dot turned off Write and edit files', 'Dot turned on Write and edit files']);
});

test('foldLog: a plan mode change is one quiet line; it folds with the other changes of one member and an older entry without it reads as off (row 175 item 7)', () => {
  const plan = (on) => ({ plan: on });
  assert.deepEqual(lines(fold([entry(1, SAM, plan(false), plan(true))])), ['Sam turned on plan mode: Jenny plans and changes nothing until a plan is accepted · 15:41']);
  assert.deepEqual(lines(fold([entry(1, SAM, plan(true), plan(false))])), ['Sam turned off plan mode · 15:41']);
  assert.deepEqual(lines(fold([entry(1, SAM, {}, plan(true)), entry(2, SAM, plan(true), { plan: true, write: false })])),
    ['Sam turned off Write and edit files and turned on plan mode: Jenny plans and changes nothing until a plan is accepted · 15:42']);
  assert.deepEqual(fold([entry(1, SAM, plan(true), plan(true))]), [], 'no change');
  assert.deepEqual(fold([entry(1, SAM, {}, plan(true)), entry(2, SAM, plan(true), {})]), [], 'turned on and off again nets nothing');
  assert.deepEqual(fold([{ at: at(1), by: SAM, from: { model: null, effort: 'default', read: true, write: true }, to: { model: null, effort: 'default', read: true, write: true } }]), [], 'an older host sends no plan');
});

test('foldLog: the words for the team default, thinking and a switch turned back on; an unknown member and hostile entries', () => {
  assert.deepEqual(lines(fold([entry(1, SAM, { model: 'a', effort: 'high', write: false }, { model: null, effort: 'default', write: true })])),
    ['Sam set Jenny back to the team default and set thinking to Default and turned on Write and edit files · 15:41']);
  assert.deepEqual(lines(fold([entry(1, null, {}, { model: 'a' }), entry(2, 'member_gone', { model: 'a' }, { model: 'b' })])), ['Someone set Jenny to a · 15:41', 'Someone set Jenny to b · 15:42']);
  const hostile = [null, 'x', { at: 'never' }, { at: at(1), by: SAM, from: 7, to: { model: '<img src=x onerror=1>' } }];
  const [line] = fold(hostile);
  assert.ok(line.html.includes('&lt;img src=x onerror=1&gt;') && !line.html.includes('<img'), 'escaped');
  assert.deepEqual(fold('nothing'), []);
});

// ------------------------------------------------------------------ the controls in the conversation

const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const key = (m, el, name, opts = {}) => el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...opts }));
const node = (member, label, models) => ({ node_id: 'node_' + member, member_id: member, label, online: true, paused: false, busy_slots: 0, slots: 1, models });
const GPUS = { team_model: 'qwen3.8-27b', nodes: [node(DOT, 'Dot PC', [{ name: 'qwen3.8-27b', thinking: true }]),
  node(MAYA, 'Maya PC', [{ name: 'gemma4-12b', thinking: false }, { name: 'qwen3.8-27b-board', thinking: true }])] };
const session = (over = {}) => ({ session_id: S1, title: 'Palette loader cleanup', revision: 'r1', plan_mode: false, file_tools: 'available', ...over });
const opened = (over = {}, rest = {}) => ({ ok: true, snapshot: snapshot({ session: session(over), ...rest }) });
const chip = (m) => m.q('[id$="teamConvToolsChip"]');
const pill = (m) => m.q('[id$="teamConvModelPill"]');
const sent = (m) => m.sent('conversationPreferences');
const ids = { team_id: OTHER, session_id: S1 };
const switchOf = (m, id) => m.q('[id$="teamPrefSwitch-' + id + '"]');
const option = (m, name) => [...m.root.querySelectorAll('[data-pref-model]')].find((el) => el.dataset.prefModel === name);
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
// What a reader hears: each piece of text on its own, so a row's label and its sub line are not run together.
const spoken = (el) => { const walk = el.ownerDocument.createTreeWalker(el, 4); const out = []; while (walk.nextNode()) out.push(walk.currentNode.nodeValue.trim()); return out.filter(Boolean).join(' '); };

test('the bar: code, @, attach and the mic, a divider, the Tools, Plan and Board chips; then the model pill and Send; the shipped classes; no "Jenny answers with"', async (t) => {
  const m = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  const parts = [...m.q('[data-conv-box="left"]').children].map((el) => (el.matches('.team-icon-btn') ? 'icon' : [...el.classList].find((c) => /^team-(conv-ctl--|composer__sep)/.test(c))));
  assert.deepEqual(parts, ['icon', 'icon', 'icon', 'icon', 'icon', 'team-composer__sep', 'team-conv-ctl--tools', 'team-conv-ctl--plan', 'team-conv-ctl--board']);
  assert.ok(m.q('[data-conv-box="bar"] .team-conv-ctl--model .composer-model-pill'), 'the model pill sits with Ask Jenny and Send');
  assert.ok(m.q('[data-conv-box="bar"] [data-project-action="send"]'));
  assert.deepEqual([chip(m).className, pill(m).className], ['inv-chip composer-tools-chip', 'inv-chip composer-model-pill']);
  assert.deepEqual([text(chip(m)), text(pill(m)), pill(m).title], ['Tools', 'qwen3.8-27b', 'The team default, set by the host in Settings › Team']);
  assert.equal(pill(m).querySelector('.composer-model-pill-dot').classList.contains('status-dot--ok'), true, 'the default is offered');
  assert.doesNotMatch(m.q('[data-conv-region="box"]').textContent, /Jenny answers with/);
  assert.equal(m.q('[data-conv-box="left"] [data-team-tab-action="share-settings"]'), null);
});

// The model menu's height limit is measured when it opens (the local composer's fitMenuRoom), not a fixed allowance for
// the composer below. The menu is written again with every redraw, so the view's root carries the measure.
test('the model menu takes its room from where it opens: set on the view while it is open, measured again on a resize, gone when it shuts', async (t) => {
  const m = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  const NAME = '--composer-model-popover-room';
  const room = () => m.root.style.getPropertyValue(NAME);
  let bottom = 640;
  const proto = m.window.Element.prototype;
  const real = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function rect() { return this.classList.contains('composer-model-popover') ? { bottom } : real.call(this); };
  t.after(() => { proto.getBoundingClientRect = real; });
  click(m, chip(m));
  assert.equal(room(), '', 'the Tools panel sets none');
  click(m, pill(m));
  assert.equal(room(), '632px', 'no top rail in this document: the window top, less the margin');
  bottom = 500;
  m.window.dispatchEvent(new m.window.Event('resize'));
  assert.equal(room(), '492px');
  click(m, option(m, 'gemma4-12b'));
  await flush();
  assert.deepEqual([m.q('.composer-model-popover'), room()], [null, ''], 'shut: the stylesheet\'s limit again');
  bottom = 300;
  m.window.dispatchEvent(new m.window.Event('resize'));
  assert.equal(room(), '', 'a resize with the menu shut measures nothing');
});

test('the Tools panel: title, tally, section, rows with their tool names, the always-on line; one popover at a time; Escape and an outside click close it', async (t) => {
  const m = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  click(m, chip(m));
  const panel = m.q('.composer-chat-panel');
  assert.equal(panel.getAttribute('role'), 'dialog');
  assert.deepEqual([chip(m).getAttribute('aria-expanded'), panel.contains(m.root.ownerDocument.activeElement)], ['true', true], 'the focus goes in');
  assert.equal(spoken(panel), 'Tools for this conversation 2 of 2 on In this project · jenny-site Read and search files Look through this project’s team files 4 tools read_file , list_dir , glob_files , grep_search '
    + 'Write and edit files Each change asks a writer first, unless a project rule allows it 3 tools write_file , edit_file , propose_change Always on: questions For everyone in this conversation');
  assert.equal(panel.querySelector('[data-pref-reset]'), null, 'nothing to reset');
  assert.equal(m.q('[id$="teamPrefMembers-read"]').hidden, true);
  click(m, panel.querySelector('[data-pref-members="read"]'));
  assert.equal(m.q('[id$="teamPrefMembers-read"]').hidden, false);
  click(m, pill(m));
  assert.deepEqual([m.q('.composer-chat-panel'), Boolean(m.q('.composer-model-popover'))], [null, true], 'one at a time');
  key(m, m.q('.composer-model-popover [data-pref-model=""]'), 'Escape');
  assert.deepEqual([m.q('.composer-model-popover'), m.root.ownerDocument.activeElement === pill(m)], [null, true], 'Escape closes and the pill gets the focus back');
  click(m, chip(m));
  m.root.ownerDocument.body.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true }));
  assert.equal(m.q('.composer-chat-panel'), null, 'a click outside closes it');
  assert.equal(sent(m).length, 0);
});

test('a switch asks the host, and the chip counts what the host accepted; Reset to defaults sends both on', async (t) => {
  const m = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  click(m, chip(m));
  click(m, switchOf(m, 'write'));
  assert.deepEqual(sent(m), [{ ...ids, team_tools: { write: false } }]);
  await flush();
  assert.deepEqual([text(chip(m)), chip(m).classList.contains('composer-tools-chip--off'), switchOf(m, 'write').getAttribute('aria-checked'), text(m.q('.composer-chat-panel-tally'))], ['Tools1 off', true, 'false', '1 of 2 on']);
  click(m, m.q('[data-pref-reset]'));
  assert.deepEqual(sent(m)[1], { ...ids, team_tools: { read: true, write: true } });
  await flush();
  assert.deepEqual([text(chip(m)), m.q('[data-pref-reset]')], ['Tools', null]);
});

test('a refused change says why in the box and draws the snapshot as it was', async (t) => {
  const m = mount(t, { open: opened(), gpus: GPUS, answers: { conversationPreferences: { ok: false, error: { reason: 'lease_required' } } } });
  await flush();
  click(m, chip(m));
  click(m, switchOf(m, 'read'));
  await flush();
  assert.equal(switchOf(m, 'read').getAttribute('aria-checked'), 'true');
  assert.equal(text(chip(m)), 'Tools');
  assert.ok(m.q('[data-conv-box="below"] .team-drive__note').textContent.length > 0, 'the note line names the refusal');
});

test('the model picker: Team default first, the models grouped by their PC\'s owner, a pick that cannot think resets the effort in the same call', async (t) => {
  const m = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  click(m, pill(m));
  const list = m.q('.composer-model-picker-list');
  assert.deepEqual([...list.children].map((el) => text(el)), ['Team default · qwen3.8-27b', 'On Dot’s PC', 'qwen3.8-27b', 'On Maya’s PC', 'gemma4-12b', 'qwen3.8-27b-board']);
  assert.equal(m.q('.composer-model-picker-option.is-active').dataset.prefModel, '', 'the default is the active option');
  assert.deepEqual([...m.root.querySelectorAll('.composer-model-picker-segments .inv-segmented-option')].map(text), ['Default', 'Low', 'Medium', 'High'], 'the default model thinks');
  assert.equal(text(m.q('.composer-model-popover .inv-popover-footer')), 'Applies to this conversation, for everyone in it. The team default lives in Settings › Team.');
  click(m, option(m, 'gemma4-12b'));
  assert.deepEqual(sent(m), [{ ...ids, preferred_model: 'gemma4-12b', reasoning_effort: 'default' }]);
  await flush();
  assert.deepEqual([m.q('.composer-model-popover'), text(pill(m)), pill(m).title], [null, 'gemma4-12b', 'Picked for this conversation']);
  click(m, pill(m));
  assert.equal(m.q('.composer-model-picker-thinking'), null, 'no segments for a model that cannot think');
  click(m, option(m, 'qwen3.8-27b-board'));
  assert.deepEqual(sent(m)[1], { ...ids, preferred_model: 'qwen3.8-27b-board' });
  await flush();
  click(m, pill(m));
  click(m, m.q('[data-inv-segmented="teamPrefEffort"] [data-value="high"]'));
  assert.deepEqual(sent(m)[2], { ...ids, reasoning_effort: 'high' });
  await flush();
  assert.equal(text(pill(m)), 'qwen3.8-27b-board · High');
  assert.ok(m.q('.composer-model-popover'), 'the effort segments leave the picker open');
  key(m, m.q('[data-inv-segmented="teamPrefEffort"] [data-value="high"]'), 'ArrowLeft');
  assert.deepEqual(sent(m)[3], { ...ids, reasoning_effort: 'medium' }, 'the arrows step the segments');
  await flush();
  click(m, option(m, ''));
  assert.deepEqual(sent(m)[4], { ...ids, preferred_model: null }, 'the team default thinks, so the effort stays');
});

test('the snapshot is the truth: the pill and the chip follow it, and a newer snapshot replaces what the host accepted', async (t) => {
  const m = mount(t, { open: opened({ preferred_model: 'gemma4-12b', reasoning_effort: 'low', team_tools: { read: true, write: false } }), gpus: GPUS });
  await flush();
  assert.deepEqual([text(pill(m)), text(chip(m))], ['gemma4-12b · Low', 'Tools1 off']);
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ session: session({ preferred_model: 'qwen3.8-27b-board', reasoning_effort: 'high' }) }) });
  assert.deepEqual([text(pill(m)), text(chip(m))], ['qwen3.8-27b-board · High', 'Tools']);
});

test('a host with no file access: both switches off and disabled with the reason, the chip says so', async (t) => {
  const m = mount(t, { open: opened({ file_tools: 'unavailable', team_tools: { read: true, write: true } }), gpus: GPUS });
  await flush();
  assert.equal(text(chip(m)), 'Toolsoff on this host');
  click(m, chip(m));
  assert.deepEqual(['read', 'write'].map((id) => [switchOf(m, id).disabled, switchOf(m, id).getAttribute('aria-checked')]), [[true, 'false'], [true, 'false']]);
  assert.equal(m.root.querySelectorAll('.composer-tool-warn').length, 1, 'the one shared reason (audit X4), not one per row');
  assert.equal(text(m.q('.composer-tool-common')), 'Off on this host: file access on this team host is not available yet');
  assert.equal(text(m.q('.composer-chat-panel-tally')), '0 of 2 on');
  click(m, switchOf(m, 'read'));
  assert.equal(sent(m).length, 0);
  const older = mount(t, { open: { ok: true, snapshot: snapshot() }, gpus: GPUS });
  await flush();
  assert.equal(text(chip(older)), 'Toolsoff on this host', 'an older host sends nothing: the same');
});

test('row 223: a control lease in the snapshot gates nothing: an old seat of another member leaves the controls live', async (t) => {
  const m = mount(t, { open: opened({}, { control: { member_id: MAYA, expires_at: 0 } }), gpus: GPUS });
  await flush();
  assert.deepEqual([chip(m).getAttribute('aria-disabled'), pill(m).getAttribute('aria-disabled')], [null, null]);
  click(m, chip(m));
  assert.equal(m.q('.composer-chat-panel .team-conv-ro'), null, 'no read-only line');
});

test('a reader gets the same disabled controls with their own reason', async (t) => {
  const m = mount(t, { role: 'reader', open: opened(), gpus: GPUS });
  await flush();
  click(m, chip(m));
  assert.equal(text(m.q('.composer-chat-panel .team-conv-ro')), 'Only writers and admins can change these.');
  assert.equal(chip(m).getAttribute('aria-disabled'), 'true');
});

test('while a turn runs both lock: "Changes apply from the next turn."', async (t) => {
  const m = mount(t, { open: opened({}, { active_turn: { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'm1', status: 'running' } }), gpus: GPUS });
  await flush();
  assert.deepEqual([chip(m).getAttribute('aria-disabled'), pill(m).getAttribute('aria-disabled')], ['true', 'true']);
  click(m, chip(m));
  assert.equal(text(m.q('.composer-chat-panel .team-conv-ro')), 'Changes apply from the next turn.');
  click(m, switchOf(m, 'write'));
  assert.equal(sent(m).length, 0);
  click(m, pill(m));
  assert.equal(text(m.q('.composer-model-popover .team-conv-ro')), 'Changes apply from the next turn.');
});

test('a picked model whose PC left: the error dot, the line above, Ask Jenny held (Send still posts), and the button goes back to the team default', async (t) => {
  const m = mount(t, { open: opened({ preferred_model: 'qwen3.8-27b-gone', reasoning_effort: 'high' }), gpus: GPUS });
  await flush();
  assert.equal(pill(m).querySelector('.composer-model-pill-dot').classList.contains('status-dot--error'), true);
  assert.equal(spoken(m.q('[data-conv-box="above"]')), 'qwen3.8-27b-gone is offline. Pick another model or use the team default. Use the team default');
  type(m, 'Hello');
  assert.equal(m.q('[data-conv-box="bar"] [data-project-action="ask"]').disabled, true, 'Ask Jenny is held by the model');
  assert.equal(m.q('[data-conv-box="bar"] [data-project-action="send"]').disabled, false, 'a post to people is not');
  key(m, field(m), 'Enter', { ctrlKey: true });
  assert.equal(m.sent('conversationSend').length, 0, 'Ctrl+Enter asks nothing');
  key(m, field(m), 'Enter');
  await flush();
  assert.equal(m.sent('conversationMessagePost').length, 1, 'Enter posts to the team');
  click(m, pill(m));
  const gone = option(m, 'qwen3.8-27b-gone');
  assert.deepEqual([gone.classList.contains('is-unavailable'), gone.disabled, text(gone.querySelector('.composer-model-picker-meta'))], [true, true, 'offline']);
  click(m, m.q('[data-project-action="pref-default"]'));
  assert.deepEqual(sent(m), [{ ...ids, preferred_model: null }]);
  await flush();
  assert.equal(m.q('[data-conv-box="above"] .team-drive'), null);
  type(m, 'Again');
  assert.equal(m.q('[data-conv-box="bar"] [data-project-action="ask"]').disabled, false);
});

test('review fixes: a model name the host would refuse is not offered; Team default with no listed model keeps the effort', async (t) => {
  const gpus = { team_model: '', nodes: [node(DOT, 'Dot PC', [{ name: 'qwen3.8-27b', thinking: true }, { name: 'modèle-é', thinking: true }])] };
  const m = mount(t, { open: opened({ reasoning_effort: 'high' }), gpus: { ...gpus, nodes: [...gpus.nodes, node(MAYA, 'Maya PC', [{ name: 'gemma4-12b', thinking: false }])] } });
  await flush();
  click(m, pill(m));
  assert.equal(option(m, 'modèle-é'), undefined, 'a non-ASCII name is not listed');
  assert.ok(m.q('.composer-model-picker-thinking'), 'Automatic: the segments show while an offered model thinks');
  click(m, option(m, 'gemma4-12b'));
  await flush();
  click(m, pill(m));
  click(m, option(m, ''));
  assert.deepEqual(sent(m)[1], { ...ids, preferred_model: null }, 'Automatic keeps the effort (the gateway drops it for a model that does not think)');
});

test('a team whose GPU list is not read yet claims nothing: no offline line, no dot', async (t) => {
  const m = mount(t, { open: opened({ preferred_model: 'anything' }) });
  await flush();
  assert.deepEqual([m.q('[data-conv-box="above"] .team-drive'), pill(m).querySelector('.composer-model-pill-dot'), text(pill(m))], [null, null, 'anything']);
});

test('the channel draws the folded lines between the rows in time order; a member message splits a group', async (t) => {
  const when = (sec) => new Date(Date.parse('2026-11-12T10:31:00.000Z') + sec * 1000).toISOString();
  const log = [{ at: when(30), by: DOT, from: values(), to: values({ write: false }) }, { at: when(100), by: DOT, from: values({ write: false }), to: values({ write: false, model: 'gemma4-12b' }) },
    { at: when(400), by: LENA, from: values({ write: false, model: 'gemma4-12b' }), to: values({ write: false }) }];
  const messages = [message('m1', 'user', 'First', { timestamp: when(0), author: { kind: 'member', member_id: MAYA } }), message('m2', 'assistant', 'Answer', { kind: undefined, timestamp: when(5) }),
    message('m3', 'user', 'Second', { timestamp: when(60), author: { kind: 'member', member_id: MAYA } })];
  const m = mount(t, { open: opened({ preference_log: log }, { messages }), gpus: GPUS });
  await flush();
  const order = [...m.root.querySelectorAll('[data-conv-region="log"] > *')].filter((el) => !el.matches('.team-day'))
    .map((el) => (el.matches('.team-conv-note') ? text(el).replace(/ · .*/, '') : el.dataset.messageId || 'jenny'));
  assert.deepEqual(order, ['m1', 'jenny', 'Dot turned off Write and edit files', 'm3', 'Dot set Jenny to gemma4-12b', 'Lena set Jenny back to the team default']);
});

// C15: an available file tools value means the host has project files on, which pauses the rules (server/team/team-project-rules.js
// `pausedReason`, server/team-conversation-preferences.js `fileToolsState`): the sentence drops its rule clause until a read says the rules are not paused.
test('C15: the write row says each change asks a writer first, and "unless a project rule allows it" only after a read says the rules are not paused', async (t) => {
  const sub = (m) => text(m.q('[id$="teamPrefSub-write"]'));
  const paused = mount(t, { open: opened({}, { pending_approvals: [approval()] }), gpus: GPUS, answers: { projectRules: { ok: true, rules: [], requests: [], paused: 'file_tools' } } });
  await flush();
  click(paused, chip(paused));
  assert.equal(sub(paused), 'Each change asks a writer first.');
  const open = mount(t, { open: opened({}, { pending_approvals: [approval()] }), gpus: GPUS, answers: { projectRules: { ok: true, rules: [], requests: [] } } });
  await flush();
  click(open, chip(open));
  assert.equal(sub(open), 'Each change asks a writer first, unless a project rule allows it');
  const off = mount(t, { open: opened({ file_tools: 'unavailable' }), gpus: GPUS });
  await flush();
  click(off, chip(off));
  assert.match(text(off.q('[id$="teamPrefCommon"]')), /^Off on this host/, 'file tools off: the host reason, not a rule sentence');
});

// ------------------------------------------------------------------ paused PCs in the picker (fix P)

const paused = (member, label, models, over = {}) => ({ ...node(member, label, models), paused: true, ...over });
const THINKS = [{ name: 'qwen3.8-27b', thinking: true }];

test('P1: a model offered only by a paused PC is a disabled option marked "paused" with no green dot; as the own pick it holds Send with the paused line', async (t) => {
  const gpus = { team_model: 'qwen3.8-27b', nodes: [node(DOT, 'Dot PC', THINKS), paused(MAYA, 'Maya PC', [{ name: 'gemma4-12b', thinking: false }])] };
  const m = mount(t, { open: opened({ preferred_model: 'gemma4-12b' }), gpus });
  await flush();
  click(m, pill(m));
  const gemma = option(m, 'gemma4-12b');
  assert.deepEqual([gemma.disabled, gemma.classList.contains('is-unavailable'), text(gemma.querySelector('.composer-model-picker-meta'))], [true, true, 'paused']);
  assert.equal(gemma.querySelector('[title="Available now"]'), null, 'no green dot');
  assert.ok(option(m, 'qwen3.8-27b').querySelector('[title="Available now"]'), 'a model a ready PC offers keeps it');
  assert.equal(pill(m).querySelector('.composer-model-pill-dot').classList.contains('status-dot--error'), true);
  assert.equal(spoken(m.q('[data-conv-box="above"]')), 'gemma4-12b is paused. Pick another model or use the team default. Use the team default');
  type(m, 'Hi');
  assert.equal(m.q('[data-conv-box="bar"] [data-project-action="ask"]').disabled, true);
});

test('P1: a model one ready PC offers stays available while another PC with it is paused; a paused model nobody picked blocks nothing', async (t) => {
  const both = { team_model: 'qwen3.8-27b', nodes: [paused(DOT, 'Dot PC', THINKS), node(MAYA, 'Maya PC', THINKS)] };
  const a = mount(t, { open: opened({ preferred_model: 'qwen3.8-27b' }), gpus: both });
  await flush();
  type(a, 'Hi');
  assert.deepEqual([a.q('[data-conv-box="above"] .team-drive'), a.q('[data-conv-box="bar"] [data-project-action="ask"]').disabled], [null, false]);
  const other = { team_model: 'qwen3.8-27b', nodes: [node(DOT, 'Dot PC', THINKS), paused(MAYA, 'Maya PC', [{ name: 'gemma4-12b', thinking: false }])] };
  const b = mount(t, { open: opened(), gpus: other });
  await flush();
  type(b, 'Hi');
  assert.deepEqual([b.q('[data-conv-box="above"] .team-drive'), b.q('[data-conv-box="bar"] [data-project-action="ask"]').disabled], [null, false]);
});

test('P3: the team default nobody ready offers draws the line and the error dot and holds Ask Jenny, not Send; a ready default draws neither', async (t) => {
  const gpus = { team_model: 'qwen3.8-27b', nodes: [paused(DOT, 'Dot PC', THINKS), node(MAYA, 'Maya PC', [{ name: 'gemma4-12b', thinking: false }])] };
  const m = mount(t, { open: opened(), gpus });
  await flush();
  assert.equal(spoken(m.q('[data-conv-box="above"]')), 'The team default, qwen3.8-27b, is not available now. Pick another model.');
  assert.equal(pill(m).querySelector('.composer-model-pill-dot').classList.contains('status-dot--error'), true);
  type(m, 'Hi');
  assert.equal(m.q('[data-conv-box="bar"] [data-project-action="send"]').disabled, false, 'Send is not held');
  assert.equal(m.q('[data-conv-box="bar"] [data-project-action="ask"]').disabled, true, 'Ask Jenny is (audit 4a: the default cannot answer)');
  const ok = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  assert.equal(ok.q('[data-conv-box="above"] .team-drive'), null);
});

test('unanswerable(): true when no ready PC offers the model this conversation would use (own pick, else the team default), including no GPUs at all; false while the pool is unknown', () => {
  const make = (pool, preferred) => controls.createControls({ root: { ownerDocument: {} }, pool: () => pool, session: () => ({ preferred_model: preferred }),
    mayWrite: () => true, role: () => 'writer', running: () => false, nameOf: (id) => id });
  const gpus = { team_model: 'qwen3.8-27b', nodes: [node(DOT, 'Dot PC', THINKS), paused(MAYA, 'Maya PC', [{ name: 'gemma4-12b', thinking: false }])] };
  assert.equal(make(gpus, null).unanswerable(), false, 'the default is offered by a ready PC');
  assert.equal(make(gpus, 'qwen3.8-27b').unanswerable(), false);
  assert.equal(make(gpus, 'gemma4-12b').unanswerable(), true, 'only a paused PC offers it');
  assert.equal(make(gpus, 'gone').unanswerable(), true, 'nobody offers it');
  assert.equal(make({ ...gpus, team_model: 'gemma4-12b' }, null).unanswerable(), true, 'the team default is on a paused PC');
  assert.equal(make({ team_model: 'qwen3.8-27b', nodes: [] }, null).unanswerable(), true, 'nobody shares a GPU');
  assert.equal(make({ team_model: '', nodes: [] }, null).unanswerable(), true, 'Automatic with nobody sharing');
  assert.equal(make({ team_model: '', nodes: [node(DOT, 'Dot PC', THINKS)] }, null).unanswerable(), false, 'Automatic with a ready PC');
  assert.equal(make(null, 'gemma4-12b').unanswerable(), false, 'the pool is not read yet');
  assert.equal(make({ nodes: [{ ...node(DOT, 'Dot PC', THINKS), online: false }] }, null).unanswerable(), true, 'an offline PC offers nothing');
});

test('C7: Tools chip marks data-chip-idle="true" when unavailable or all tools are off, and omits it when active', async (t) => {
  const active = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  assert.equal(active.q('.composer-tools-chip').hasAttribute('data-chip-idle'), false, 'active Tools chip is not idle');

  const allOff = mount(t, { open: opened({ team_tools: { read: false, write: false } }), gpus: GPUS });
  await flush();
  assert.equal(allOff.q('.composer-tools-chip').getAttribute('data-chip-idle'), 'true', 'all-off Tools chip is idle');

  const unavail = mount(t, { open: opened({ file_tools: 'unavailable' }), gpus: GPUS });
  await flush();
  assert.equal(unavail.q('.composer-tools-chip').getAttribute('data-chip-idle'), 'true', 'unavailable Tools chip is idle');
});

// ------------------------------------------------------------------ audit C1: the icons draw as strokes

const STROKES = { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
const strokesOf = (svg) => Object.fromEntries(Object.keys(STROKES).map((name) => [name, svg.getAttribute(name)]));

test('C1: the Tools chip and the panel rows draw their icons as unfilled 1.5px current-colour strokes with round ends', async (t) => {
  const m = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  assert.deepEqual(strokesOf(chip(m).querySelector('svg')), STROKES);
  click(m, chip(m));
  const icons = [...m.root.querySelectorAll('.composer-tool-icon svg')];
  assert.equal(icons.length, 2);
  for (const svg of icons) assert.deepEqual(strokesOf(svg), STROKES);
  for (const svg of Object.values(controls.ICONS)) assert.match(svg, /fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/);
});

// ------------------------------------------------------------------ audit X4: a blocked reason is never cut off

const HOST_REASON = 'Off on this host: file access on this team host is not available yet';

test('X4: when every blocked row has the same host reason it is said once above the rows, in full; the rows keep their labels, counts and switches', async (t) => {
  const m = mount(t, { open: opened({ file_tools: 'unavailable' }), gpus: GPUS });
  await flush();
  click(m, chip(m));
  const common = m.root.querySelectorAll('.composer-tool-common');
  assert.equal(common.length, 1);
  assert.equal(text(common[0]), HOST_REASON);
  assert.equal(m.root.querySelectorAll('.composer-tool-row .composer-tool-warn').length, 0, 'not repeated in each row');
  const rows = [...m.root.querySelectorAll('.composer-tool-row')];
  assert.deepEqual(rows.map((row) => text(row.querySelector('.composer-tool-label'))), ['Read and search files', 'Write and edit files']);
  assert.deepEqual(rows.map((row) => text(row.querySelector('.composer-tool-count'))), ['4 tools', '3 tools']);
  for (const id of ['read', 'write']) {
    assert.equal(switchOf(m, id).disabled, true);
    assert.equal(switchOf(m, id).getAttribute('aria-describedby'), common[0].id, 'the reason still describes each switch');
  }
  assert.equal(common[0].compareDocumentPosition(rows[0]) & m.window.Node.DOCUMENT_POSITION_FOLLOWING, m.window.Node.DOCUMENT_POSITION_FOLLOWING, 'above the rows');
});

test('X4: reasons that differ stay on their own rows, in full', () => {
  const doc = new (require('jsdom').JSDOM)('<!doctype html><body><div id="r"></div></body>').window.document;
  const root = doc.getElementById('r');
  const make = (rows) => {
    const ctl = controls.createControls({ root, idPrefix: 'x-', nameOf: (id) => id, projectName: () => 'p', role: () => 'writer', mayWrite: () => true, running: () => false, busy: () => false,
      session: () => ({ file_tools: 'available', team_tools: { read: true, write: true } }), pool: () => null, change: async () => ({ ok: true }), redraw: () => { root.innerHTML = ctl.box().tools; }, rows });
    return ctl;
  };
  const ctl = make((_v, defaults) => defaults.map((d, i) => ({ ...d, sub: '', warn: i ? 'Only in a Project Chat, where this host can run it' : 'Off on this host: file access is not available yet', blocked: true, disabled: true })));
  root.innerHTML = ctl.box().tools;
  ctl.click({ target: root.querySelector('.composer-tools-chip') });
  assert.equal(root.querySelectorAll('.composer-tool-common').length, 0);
  assert.deepEqual([...root.querySelectorAll('.composer-tool-row .composer-tool-warn')].map((el) => el.textContent),
    ['Off on this host: file access is not available yet', 'Only in a Project Chat, where this host can run it']);
});

// ------------------------------------------------------------------ audit X6: the model picker opens above the writing area

test('X6: the model picker rises above the whole box when there is room above it, and keeps its scope line, its selection and its Escape', async (t) => {
  const m = mount(t, { open: opened({ preferred_model: 'gemma4-12b' }), gpus: GPUS });
  await flush();
  const LIFT = '--team-model-lift';
  const lift = () => m.root.style.getPropertyValue(LIFT);
  const proto = m.window.Element.prototype;
  const real = proto.getBoundingClientRect;
  let boxTop = 480;
  proto.getBoundingClientRect = function rect() {
    if (this.classList.contains('team-composer')) return { top: boxTop, bottom: boxTop + 120, left: 0, right: 800, width: 800, height: 120 };
    if (this.classList.contains('team-conv-ctl--model')) return { top: 560, bottom: 590, left: 600, right: 760, width: 160, height: 30 };
    return real.call(this);
  };
  t.after(() => { proto.getBoundingClientRect = real; });
  click(m, pill(m));
  assert.equal(lift(), '80px', 'the picker rises by how far the pill sits below the box top');
  assert.ok(m.q('.composer-model-popover .inv-popover-footer'), 'the scope line is in the picker');
  assert.match(text(m.q('.composer-model-popover .inv-popover-footer')), /Applies to this conversation, for everyone in it/);
  key(m, m.q('.composer-model-popover .is-active'), 'Escape');
  assert.deepEqual([m.q('.composer-model-popover'), m.root.ownerDocument.activeElement === pill(m), lift()], [null, true, ''], 'Escape: closed, the pill has the focus, the lift is gone');
  assert.equal(sent(m).length, 0, 'the selection is untouched');
  assert.equal(text(pill(m)), 'gemma4-12b');
  boxTop = 90;
  click(m, pill(m));
  assert.equal(lift(), '', 'no room above the box: the picker stays where it was');
});

// ------------------------------------------------------------------ in-place popover patching & menu UX fixes

test('Tools popover patches in place without replacing the dialog node: row clicks toggle, expand keeps focus, Reset moves focus to first switch', async (t) => {
  const m = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  click(m, chip(m));
  const panel = m.q('.composer-chat-panel');
  const writeSwitch = switchOf(m, 'write');
  const readSwitch = switchOf(m, 'read');
  assert.equal(m.root.ownerDocument.activeElement, readSwitch, 'Tools opens focused on the first enabled switch');
  const countBtn = panel.querySelector('[data-pref-members="read"]');
  countBtn.focus();
  key(m, countBtn, 'ArrowDown');
  assert.equal(m.root.ownerDocument.activeElement, writeSwitch, 'ArrowDown from "4 tools" moves to the next switch');
  click(m, countBtn);
  assert.equal(m.q('.composer-chat-panel'), panel, 'expanding members keeps the exact same popover node');
  assert.equal(m.q('[id$="teamPrefMembers-read"]').hidden, false);
  // Clicking the row label (not just the switch track) toggles the switch without recreating the popover or switch.
  click(m, panel.querySelector('[id$="teamPrefLabel-write"]'));
  await flush();
  assert.equal(m.q('.composer-chat-panel'), panel, 'toggling a switch keeps the exact same popover node');
  assert.equal(switchOf(m, 'write'), writeSwitch, 'switch node survives in place so its thumb transition runs');
  assert.equal(writeSwitch.getAttribute('aria-checked'), 'false');
  const reset = m.q('[data-pref-reset]');
  reset.focus();
  click(m, reset);
  await flush();
  assert.equal(m.q('.composer-chat-panel'), panel, 'Reset keeps the exact same popover node');
  assert.equal(m.q('[data-pref-reset]'), null);
  assert.equal(m.root.ownerDocument.activeElement, readSwitch, 'Reset hands focus to the first enabled switch');
});

test('Model popover patches in place across Thinking switches and typing, syncs back on refusal, and closes when Plan or Board is clicked', async (t) => {
  const m = mount(t, { open: opened(), gpus: GPUS });
  await flush();
  click(m, pill(m));
  const pop = m.q('.composer-model-popover');
  const seg = pop.querySelector('[data-inv-segmented="teamPrefEffort"]');
  const list = pop.querySelector('.composer-model-picker-list');
  list.scrollTop = 42;
  const high = seg.querySelector('[data-value="high"]');
  high.focus();
  click(m, high);
  await flush();
  assert.equal(m.q('.composer-model-popover'), pop, 'Thinking click keeps the exact same popover node');
  assert.equal(pop.querySelector('[data-inv-segmented="teamPrefEffort"]'), seg, 'segmented control survives in place');
  assert.equal(m.root.ownerDocument.activeElement, high, 'focus stays on the selected Thinking option');
  assert.equal(list.scrollTop, 42, 'picker list scroll position is preserved');
  // Typing in the field updates Send/Ask Jenny in boxEls.bar without tearing down the open Model popover.
  type(m, 'hello');
  assert.equal(m.q('.composer-model-popover'), pop, 'typing does not recreate the open Model popover');
  // Clicking a sibling chip (Plan) closes the Model popover so menus never overlap.
  click(m, m.q('[data-plan-chip]'));
  assert.equal(m.q('.composer-model-popover'), null, 'clicking Plan closes the open Model popover');

  // Refused Thinking change reverts the segmented control to the host value instead of staying stuck.
  const denied = mount(t, { open: opened({ reasoning_effort: 'low' }), gpus: GPUS, answers: { conversationPreferences: { ok: false, error: { reason: 'lease_required' } } } });
  await flush();
  click(denied, pill(denied));
  const deniedSeg = denied.q('[data-inv-segmented="teamPrefEffort"]');
  click(denied, deniedSeg.querySelector('[data-value="high"]'));
  await flush();
  assert.equal(deniedSeg.querySelector('[data-value="low"]').getAttribute('aria-checked'), 'true', 'reverted to host effort on refusal');
  assert.equal(deniedSeg.querySelector('[data-value="high"]').getAttribute('aria-checked'), 'false');
});
