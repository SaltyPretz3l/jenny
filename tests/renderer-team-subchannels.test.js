'use strict';

// Row 223 Phase 3 (renderer): a project's sub-channels in the Team tab: the rail rows under their project (order,
// archived after, badges, rolled-up counts), the "New channel" row, the New channel form in project mode, the header menu
// and the rail row menu for a sub-channel, the project channel's audience line, and a sub-channel's name wherever a
// channel is named. Through the real tab, column, channels module, form and menu over the harness bridge.
// new-test-file: a new surface (project sub-channels); the channel tests keep to #team and custom channels.

const assert = require('node:assert/strict');
const test = require('node:test');

const channelMenu = require('../renderer/team/renderer-team-channel-menu');
const { P1, P2, project, listAnswer, openProjects: openHarness, flush, memberTeam, ME, DOT, MAYA, OTHER, CHAT_PEOPLE } = require('./helpers/team-project-renderer-host');
const { chatChannel, overview, type, key, menu } = require('./helpers/team-settings-harness');
const prefs = require('../renderer/team/renderer-team-list-prefs');

const subId = (project_id, c) => `chan_psub_${project_id}_${c.repeat(16)}`;
const SUB_BUGS = subId(P1, 'b');
const SUB_RELEASE = subId(P1, 'c');
const SUB_OLD = subId(P1, 'd');
const SUB_NEW = subId(P1, 'e');
const SUB_P2 = subId(P2, 'f');
const SUB_P2_OLD = subId(P2, 'g');
const DESIGN = 'chan_c_aaaaaaaaaaaaaaaa';
const AUDIENCE = [ME, DOT, MAYA];
const teamRow = () => chatChannel({ name: 'team', topic: '', created_by: null, archived: false, archived_by: null, changes: [] });
const projectRow = (id, over = {}) => chatChannel({ channel_id: 'chan_' + id, kind: 'project', audience: AUDIENCE, ...over });
const sub = (id, projectId, name, over = {}) => chatChannel({ channel_id: id, kind: 'project_sub', project_id: projectId, name, topic: '', created_by: MAYA, archived: false,
  archived_by: null, changes: [], audience: AUDIENCE, rev: 2, ...over });
const custom = (id, name) => chatChannel({ channel_id: id, kind: 'channel', name, topic: '', created_by: MAYA, archived: false, archived_by: null, changes: [], rev: 3 });
const ROWS = [teamRow(), custom(DESIGN, 'design'), projectRow(P1), projectRow(P2),
  sub(SUB_RELEASE, P1, 'release', { created_by: DOT }), sub(SUB_BUGS, P1, 'palette-bugs', { unread: 3, mention: true, last_seq: 5 }),
  sub(SUB_OLD, P1, 'old', { archived: true, archived_by: MAYA }),
  sub(SUB_P2, P2, 'infra', { created_by: MAYA }), sub(SUB_P2_OLD, P2, 'sunset', { archived: true, archived_by: MAYA })];
const FAILURE = (reason) => ({ ok: false, error: { code: 'CMP-HOST-0001', reason } });

async function open({ channels = ROWS, answers = {}, list = listAnswer(), team = memberTeam() } = {}) {
  prefs.reset();
  const { h } = await openHarness({ team, list, answers: { chatOverview: overview({ channels, members: CHAT_PEOPLE }),
    chatHistory: (p) => ({ ok: true, messages: [], has_more: false, channel_id: p.channel_id }),
    chatPsubCreate: { ok: true, channel_id: SUB_NEW, rev: 1 }, chatChannelUpdate: { ok: true, rev: 4 }, chatChannelArchive: { ok: true, rev: 4 }, ...answers } });
  globalThis.inventory.stepModal = require('../renderer/inventory/step-modal');
  return h;
}
const rowFor = (h, id) => h.view.q(`[data-team-channel="${id}"]`);
const block = (h, id) => h.view.q(`[data-team-project="${id}"]`);
const nameOf = (el) => el.querySelector('.team-row__name').textContent;
const head = (h) => h.view.q('[data-team-region="head"]');
const sublineOf = (h) => head(h).querySelector('.team-head__sub').textContent;
const sentOf = (h, method) => h.sent(method).map((call) => call.payload);
const field = (h, which) => h.view.q(`[data-chan-field="${which}"]`);
const help = (h) => field(h, 'name').closest('label').querySelector('.inv-text-field-hint');
const create = (h) => h.view.q('[data-chan-form="create"]');
const newRow = (h, id) => block(h, id).querySelector('[data-team-tab-action="psub-new"]');
const show = async (h, id) => { rowFor(h, id).click(); await flush(); };
const item = (h, value) => menu(h).querySelector(`[data-value="${value}"]`);
const reasonOf = (h, value) => (item(h, value).querySelector('.inv-context-menu-description') || { textContent: '' }).textContent;
const asDot = () => memberTeam();

test('sub-channels sit under their project: name order, archived after, badges, absent from Channels', async (t) => {
  const h = await open();
  t.after(h.restore);
  const rows = [...block(h, P1).querySelectorAll('[data-team-channel]')];
  assert.deepEqual(rows.map(nameOf), ['general', 'palette-bugs', 'release', 'old'], 'the default channel as general, live sub-channels in name order, then archived');
  assert.equal(rows[0].getAttribute('title'), '#general in jenny-site');
  assert.deepEqual(rows.slice(1).map((el) => el.dataset.teamChannel), [SUB_BUGS, SUB_RELEASE, SUB_OLD]);
  assert.ok(rows.slice(1).every((el) => el.classList.contains('team-row--sub')), 'indented one step by a class');
  assert.deepEqual(rows.map((el) => el.classList.contains('team-row--archived')), [false, false, false, true]);
  assert.equal(rows[1].getAttribute('aria-label'), '#palette-bugs, 3 unread, mentions you');
  assert.equal(rows[1].querySelector('.team-count').textContent, '3');
  assert.equal(rows[1].querySelector('.team-count').dataset.mention, 'true');
  assert.equal(rows[2].getAttribute('title'), '#release');
  assert.equal(rows[3].getAttribute('title'), '#old, archived');
  assert.equal(rows[1].querySelector('.team-row__glyph').textContent, '#');
  assert.ok(!h.view.q('.team-channels').querySelector(`[data-team-channel="${SUB_BUGS}"]`), 'not in the Channels list');
  assert.deepEqual(h.view.qa('.team-channels [data-team-channel]').map(nameOf), ['team', 'design'], 'and not in its Archived fold either');
  assert.deepEqual([...block(h, P2).querySelectorAll('[data-team-channel]')].map(nameOf), ['general', 'infra', 'sunset'], 'each project has its own');
});

test('a folded project shows its sub-channels’ unread and mention in its own row and in the Projects heading', async (t) => {
  const h = await open();
  t.after(h.restore);
  h.view.q(`[data-team-tab-action="project-fold"][data-project-id="${P1}"]`).click();
  await flush();
  const open1 = h.view.q(`[data-team-tab-action="project-open"][data-project-id="${P1}"]`);
  assert.equal(open1.querySelector('.team-count').textContent, '3');
  assert.equal(open1.querySelector('.team-count').dataset.mention, 'true');
  assert.match(open1.getAttribute('aria-label'), /3 unread/);
  h.view.q('[data-team-tab-action="section-fold"][data-section="projects"]').click();
  await flush();
  assert.equal(h.view.q('[data-team-section="projects"] .team-count').textContent, '3', 'the folded Projects heading adds them up');
});

test('C8: New channel + button sits in the project header (not nested in fold, does not fold on click) while New conversation stays in kids', async (t) => {
  const h = await open();
  t.after(h.restore);
  const p1 = block(h, P1);
  const headEl = p1.querySelector('.team-proj__head');
  const kidsEl = p1.querySelector('.team-proj__kids');
  const addBtn = newRow(h, P1);
  const foldBtn = headEl.querySelector('[data-team-tab-action="project-fold"]');
  assert.ok(addBtn, 'a writer sees the + button');
  assert.ok(headEl.contains(addBtn), '+ lives in the project header');
  assert.ok(addBtn.classList.contains('team-proj__add'), 'styled as compact header +');
  assert.equal(kidsEl.querySelector('[data-team-tab-action="psub-new"]'), null, 'no bottom New channel row in kids');
  assert.equal(foldBtn.contains(addBtn), false, '+ is not nested in the fold button');
  const headButtons = [...headEl.querySelectorAll('button')];
  assert.ok(headButtons.indexOf(foldBtn) < headButtons.indexOf(addBtn), 'Tab order puts fold before +');
  assert.equal(addBtn.disabled, false);
  assert.equal(addBtn.getAttribute('title'), 'New channel in jenny-site');
  assert.equal(addBtn.getAttribute('aria-label'), 'New channel in jenny-site');
  assert.equal(addBtn.dataset.projectId, P1);
  assert.ok(kidsEl.querySelector('[data-team-tab-action="conv-new"]'), 'New conversation remains in kids');
  assert.ok(newRow(h, P2), 'an admin too');
  addBtn.click();
  await flush();
  assert.equal(block(h, P1).dataset.open, 'true', 'clicking + does not fold the project');
});

test('C8: a sub-channel named general coexists cleanly below the default # general channel', async (t) => {
  const subGen = subId(P1, 'z');
  const h = await open({ channels: [...ROWS, sub(subGen, P1, 'general')] });
  t.after(h.restore);
  const rows = [...block(h, P1).querySelectorAll('[data-team-channel]')];
  assert.equal(rows[0].dataset.teamChannel, 'chan_' + P1);
  assert.equal(nameOf(rows[0]), 'general');
  assert.equal(rows[0].getAttribute('title'), '#general in jenny-site');
  const subRow = rows.find((el) => el.dataset.teamChannel === subGen);
  assert.ok(subRow);
  assert.equal(nameOf(subRow), 'general');
  assert.equal(subRow.getAttribute('title'), '#general');
});

test('a reader gets no New conversation, and header + is there disabled with the reason', async (t) => {
  const h = await open({ list: listAnswer({ projects: [project(P1, 'jenny-site', 'reader')] }) });
  t.after(h.restore);
  const btn = newRow(h, P1);
  assert.ok(btn, 'a reader sees the disabled + button');
  assert.equal(btn.tagName, 'BUTTON');
  assert.equal(btn.disabled, true);
  assert.equal(btn.getAttribute('aria-disabled'), 'true');
  assert.match(btn.getAttribute('title'), /New channel/);
  assert.match(btn.getAttribute('title'), /Only jenny-site’s writers and admins can add channels\./);
  assert.match(btn.getAttribute('aria-label'), /New channel/);
  assert.match(btn.getAttribute('aria-label'), /writers and admins can add channels/);
  assert.equal(block(h, P1).querySelector('[data-team-tab-action="conv-new"]'), null, 'New conversation stays for writers');
  btn.click();
  await flush();
  assert.equal(create(h), null, 'a click opens no form');
});

const LIVES = Array.from({ length: 16 }, (_, i) => sub(subId(P1, 'abcdefghijklmnop'[i]), P1, 'room ' + String.fromCharCode(97 + i)));

test('New channel is greyed with its reason at 16 live channels', async (t) => {
  const h = await open({ channels: [teamRow(), projectRow(P1), ...LIVES, sub(subId(P1, 'q'), P1, 'old', { archived: true })] });
  t.after(h.restore);
  assert.equal(newRow(h, P1).disabled, true, 'at the cap');
  assert.equal(newRow(h, P1).getAttribute('title'), 'This project has 16 channels, the most it can have.');
});

test('archived sub-channels do not count toward the cap', async (t) => {
  const h = await open({ channels: [teamRow(), projectRow(P1), ...LIVES.slice(0, 15), sub(subId(P1, 'q'), P1, 'old', { archived: true })] });
  t.after(h.restore);
  assert.equal(newRow(h, P1).disabled, false);
});

test('New channel opens the form in project mode: its note, hint and header name the project; names are unique within it', async (t) => {
  const h = await open({ channels: [...ROWS, sub(subId(P2, 'h'), P2, 'palette-bugs')] });
  t.after(h.restore);
  await show(h, 'chan_team');
  newRow(h, P1).click();
  await flush();
  assert.equal(head(h).querySelector('.team-head__name').textContent, 'New channel in jenny-site');
  assert.equal(h.view.q('.team-newchan__who').textContent, 'Everyone in jenny-site can read it, people added to the project later included. Its readers can read but not post. You or a project admin can rename or archive it; only an admin deletes it.');
  assert.equal(help(h).textContent, 'Up to 40 characters. Unique within jenny-site.');
  const say = (text) => { type(h, text, field(h, 'name')); return help(h); };
  assert.equal(say('Release').textContent, 'There is already a #release.', 'case ignored, within this project');
  assert.equal(create(h).disabled, true);
  assert.equal(say('OLD').textContent, 'An archived channel is named #old. Unarchive it, or pick another name.');
  assert.equal(say('design').dataset.error, undefined, 'a custom channel’s name is another namespace');
  assert.equal(say('infra').dataset.error, undefined, 'and so is another project’s');
  assert.equal(create(h).disabled, false);
});

test('Create sends chatPsubCreate with the project and shows the new sub-channel as a custom channel is shown', async (t) => {
  const h = await open();
  t.after(h.restore);
  newRow(h, P1).click();
  await flush();
  type(h, '  standup  ', field(h, 'name'));
  type(h, ' every day ', field(h, 'topic'));
  create(h).click();
  await flush();
  assert.deepEqual(sentOf(h, 'chatPsubCreate'), [{ team_id: OTHER, project_id: P1, name: 'standup', topic: 'every day' }]);
  assert.deepEqual(h.sent('chatChannelCreate'), [], 'not a team channel');
  assert.equal(head(h).querySelector('.team-head__name').textContent, '#standup', 'shown at once, by the name it was made with');
  h.listeners.chat({ team_id: OTHER, type: 'channels', partial: true, channels: [sub(SUB_NEW, P1, 'standup', { created_by: DOT, topic: 'every day' })] });
  await flush();
  assert.equal(rowFor(h, SUB_NEW).getAttribute('aria-current'), 'true');
  assert.equal(rowFor(h, SUB_NEW).closest('[data-team-project]').dataset.teamProject, P1);
  assert.equal(sublineOf(h), 'every day · Everyone in jenny-site · 3 people', 'a sub-channel header shows its topic like a custom channel’s');
  assert.ok(h.sent('chatHistory').some((c) => c.payload.channel_id === SUB_NEW), 'the timeline opened it');
});

test('a refused Create keeps the form and says why; the team-level New channel form is still the team’s', async (t) => {
  const h = await open({ answers: { chatPsubCreate: FAILURE('team_chat_channel_name_taken') } });
  t.after(h.restore);
  newRow(h, P1).click();
  await flush();
  type(h, 'standup', field(h, 'name'));
  create(h).click();
  await flush();
  assert.equal(help(h).textContent, 'There is already a channel with that name.');
  assert.equal(help(h).dataset.error, 'true');
  assert.equal(head(h).querySelector('.team-head__name').textContent, 'New channel in jenny-site');
  assert.equal(field(h, 'name').value, 'standup');
  key(h, field(h, 'name'), 'Escape');
  await flush();
  assert.equal(h.window.document.activeElement, newRow(h, P1), 'the focus is back on the project’s New channel row');
  h.view.q('.team-channels [data-team-tab-action="channel-new"]').click();
  await flush();
  assert.equal(head(h).querySelector('.team-head__name').textContent, 'New channel');
  assert.match(h.view.q('.team-newchan__who').textContent, /^Everyone on the team can read this channel, including future members\./);
  type(h, 'lunch', field(h, 'name'));
  create(h).click();
  await flush();
  assert.equal(sentOf(h, 'chatChannelCreate').length, 1, 'the team form still makes a team channel');
});

test('asking for a project’s New channel while the form is open switches it to that project', async (t) => {
  const h = await open();
  t.after(h.restore);
  newRow(h, P1).click();
  await flush();
  newRow(h, P2).click();
  await flush();
  assert.equal(head(h).querySelector('.team-head__name').textContent, 'New channel in palette-tools');
  assert.equal(help(h).textContent, 'Up to 40 characters. Unique within palette-tools.');
  type(h, 'x', field(h, 'name'));
  create(h).click();
  await flush();
  assert.equal(sentOf(h, 'chatPsubCreate')[0].project_id, P2);
});

test('channelActions for a sub-channel: the maker or a project admin changes it; unarchive and delete are the admin’s', () => {
  const team = { team_id: OTHER, member_id: DOT, role: 'member' };
  const names = (id) => ({ [MAYA]: 'Maya', [DOT]: 'Dot' })[id] || '';
  const live = sub(SUB_BUGS, P1, 'palette-bugs');
  const mine = sub(SUB_BUGS, P1, 'palette-bugs', { created_by: DOT });
  const gone = sub(SUB_OLD, P1, 'old', { archived: true, created_by: DOT });
  const as = (role) => ({ id: P1, name: 'jenny-site', role });
  const rules = (row, role, who = team) => channelMenu.channelActions(row, who, names, as(role));
  assert.deepEqual(rules(mine, 'writer'), { create: null, rename: null, topic: null, archive: null, unarchive: 'It is not archived.', delete: 'Only jenny-site’s admins can do that.' }, 'the maker, a writer');
  assert.deepEqual(rules(live, 'admin'), { create: null, rename: null, topic: null, archive: null, unarchive: 'It is not archived.', delete: 'Archive it first. A live channel cannot be deleted in one step.' });
  const other = rules(live, 'writer');
  assert.equal(other.rename, 'Only Maya or a project admin can change #palette-bugs.', 'another writer');
  assert.equal(other.topic, other.rename);
  assert.equal(other.archive, other.rename);
  assert.equal(rules(live, 'reader').rename, other.rename, 'a reader');
  assert.equal(rules(mine, 'reader').rename, 'Only Dot or a project admin can change #palette-bugs.', 'the maker, now a reader (the host refuses it)');
  assert.equal(rules(live, 'owner').rename, other.rename, 'only an effective admin role counts as admin');
  const archived = rules(gone, 'admin');
  assert.equal(archived.unarchive, null);
  assert.equal(archived.delete, null);
  assert.equal(archived.rename, 'It is archived. Unarchive it to change it.');
  assert.equal(rules(gone, 'writer').unarchive, 'Only jenny-site’s admins can do that.', 'even the maker cannot unarchive');
  assert.equal(rules(gone, 'writer').delete, 'Only jenny-site’s admins can do that.');
  assert.equal(rules(live, null).rename, other.rename, 'a project this member does not hold');
  assert.equal(channelMenu.channelActions(sub(SUB_BUGS, P1, 'x'), { ...team, role: 'read_only' }, names, as('writer')).rename, 'Read-only members can read channels but not change them.');
  assert.equal(channelMenu.channelActions({ channel_id: 'chan_' + P1, kind: 'project' }, team, names, as('admin')).rename, 'This channel cannot be changed here.', 'a project channel keeps today’s rules');
});

test('the header menu for a sub-channel: rename and archive greyed with the reason for another writer; open for the maker', async (t) => {
  const h = await open();
  t.after(h.restore);
  await show(h, SUB_BUGS);
  const dots = () => head(h).querySelector('[data-team-tab-action="channel-menu"]');
  assert.ok(dots(), 'a sub-channel has the options menu');
  dots().click();
  await flush();
  assert.equal(reasonOf(h, 'rename'), 'Only Maya or a project admin can change #palette-bugs.');
  assert.equal(item(h, 'rename').disabled, true);
  assert.equal(item(h, 'archive').disabled, true);
  dots().click();
  await flush();
  await show(h, SUB_RELEASE);
  dots().click();
  await flush();
  assert.equal(reasonOf(h, 'rename'), '', 'the maker may rename');
  item(h, 'archive').click();
  await flush();
  assert.deepEqual(sentOf(h, 'chatChannelArchive'), [{ team_id: OTHER, channel_id: SUB_RELEASE, on: true }]);
});

test('a project admin unarchives and deletes an archived sub-channel; a writer sees both greyed', async (t) => {
  const h = await open();
  t.after(h.restore);
  await show(h, SUB_P2_OLD);
  head(h).querySelector('[data-team-tab-action="channel-menu"]').click();
  await flush();
  assert.equal(reasonOf(h, 'delete'), 'Removes every message and file for everyone.', 'the admin’s delete is offered');
  item(h, 'unarchive').click();
  await flush();
  assert.deepEqual(sentOf(h, 'chatChannelArchive'), [{ team_id: OTHER, channel_id: SUB_P2_OLD, on: false }]);

  const w = await open();
  t.after(w.restore);
  await show(w, SUB_OLD);
  head(w).querySelector('[data-team-tab-action="channel-menu"]').click();
  await flush();
  assert.equal(reasonOf(w, 'unarchive'), 'Only jenny-site’s admins can do that.');
  assert.equal(reasonOf(w, 'delete'), 'Only jenny-site’s admins can do that.');
});

test('the rail row’s own menu works for a sub-channel with the same rules', async (t) => {
  const h = await open();
  t.after(h.restore);
  const context = (el) => el.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 12, clientY: 14 }));
  context(rowFor(h, SUB_BUGS));
  await flush();
  assert.equal(menu(h).querySelector('.inv-context-menu-heading').textContent, '#palette-bugs');
  assert.equal(reasonOf(h, 'rename'), 'Only Maya or a project admin can change #palette-bugs.');
  assert.equal(reasonOf(h, 'archive'), 'Only Maya or a project admin can change #palette-bugs.');
});

test('the header line says who can read a project channel or sub-channel; team and custom channels keep theirs', async (t) => {
  const h = await open();
  t.after(h.restore);
  await show(h, 'chan_' + P1);
  assert.equal(sublineOf(h), 'Everyone in jenny-site · 3 people');
  await show(h, SUB_RELEASE);
  assert.equal(sublineOf(h), 'Everyone in jenny-site · 3 people');
  assert.equal(head(h).querySelector('.team-head__name').textContent, '#release', 'the sub-channel’s name, not the project’s');
  await show(h, 'chan_team');
  assert.equal(sublineOf(h), 'Everyone on this team · 4 people');
  await show(h, DESIGN);
  assert.equal(sublineOf(h), 'Everyone on this team · 4 people');

  const one = await open({ channels: [teamRow(), projectRow(P1, { audience: [DOT] })] });
  t.after(one.restore);
  await show(one, 'chan_' + P1);
  assert.equal(sublineOf(one), 'Everyone in jenny-site · 1 person');
  const none = await open({ channels: [teamRow(), chatChannel({ channel_id: 'chan_' + P1, kind: 'project' })] });
  t.after(none.restore);
  await show(none, 'chan_' + P1);
  assert.equal(sublineOf(none), 'Everyone on this team · 4 people', 'no audience: today’s line');
});

test('a sub-channel id is named by its own row, listed for links and showable', async (t) => {
  const h = await open();
  t.after(h.restore);
  const channels = require('../renderer/team/renderer-team-channels');
  assert.equal(channels.channelName(SUB_BUGS, OTHER), 'palette-bugs', 'never the project’s name');
  assert.equal(channels.isShowable(ROWS.find((r) => r.channel_id === SUB_BUGS)), true);
  assert.equal(channels.isSub(ROWS.find((r) => r.channel_id === SUB_BUGS)), true);
  assert.equal(channels.isCustom(ROWS.find((r) => r.channel_id === SUB_BUGS)), false);
  await show(h, SUB_BUGS);
  const ctx = channels.frameContext({ team: { team_id: OTHER, member_id: DOT, role: 'member', state: 'online' }, teamId: OTHER, loaded: true, people: [], channelId: SUB_BUGS,
    rows: ROWS, projectOf: () => ({ id: P1, name: 'jenny-site', role: 'writer', files: true }) });
  assert.equal(ctx.listed(SUB_BUGS), true);
  assert.equal(ctx.channelNameOf(SUB_BUGS), 'palette-bugs');
  assert.equal(ctx.channelTitleOf(SUB_BUGS), '#palette-bugs');
  assert.equal(ctx.kind, 'project_sub');
  assert.match(h.view.q('.team-composer__input').getAttribute('placeholder'), /#palette-bugs/, 'the composer’s placeholder names the sub-channel');
});
