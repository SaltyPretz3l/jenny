'use strict';
// new-test-file: a new surface (row 223 Phase 7, C8 and C9: renderer/team/renderer-team-project-home.js, the page's Home and Settings views and
// the one read of settings, brief and decisions); the Files and Boards cases moved here from tests/renderer-team-projects-page.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, P2, S1, S2, OTHER, DOT, MAYA, project, listAnswer, conversation, openProjects, projectRow, pageSection, region, flush, memberTeam, CHAT_PEOPLE } = require('./helpers/team-project-renderer-host');
const { chatChannel, overview } = require('./helpers/team-settings-harness');
const words = require('../renderer/shell/renderer-settings-team-strings');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const MB = 1024 * 1024;
const text = (el) => { const walk = el.ownerDocument.createTreeWalker(el, 4); const out = []; while (walk.nextNode()) out.push(walk.currentNode.nodeValue); return out.join(' ').replace(/\s+/g, ' ').trim(); };
const act = (h, action, extra = '') => region(h).querySelector(`[data-project-action="${action}"]${extra}`);
const modalAct = (h, id) => h.modal(`[data-step-modal-action="${id}"]`);
const sections = (h) => [...region(h).querySelectorAll('[data-team-project-section]')].map((el) => el.dataset.teamProjectSection);
const parts = (h) => [...region(h).querySelectorAll('[data-page-part]')].map((el) => el.dataset.pagePart);
const doc = (h) => h.window.document;
const menuItems = (h) => [...doc(h).querySelectorAll('.inv-context-menu-item')];
const menuLabel = (el) => (el.querySelector('.inv-context-menu-text > span:first-child') || el.querySelector('span')).textContent;
const SA = 'sess_' + 'd'.repeat(32);
const SB = 'sess_' + 'e'.repeat(32);
const SC = 'sess_' + 'f'.repeat(32);
const SUB = 'chan_sub_design_aaaaaaaa';
const intents = [];

const brief = (over = {}) => ({ ok: true, rev: 7, brief: { text: 'jenny-site is **Jenny’s** public website.', updated_by: MAYA, updated_at: '2026-12-05T10:00:00.000Z', rev: 3, include_jenny_md: false, ...over }, jenny_md_available: true });
const dec = (id, title, day, over = {}) => ({ id, title, body: '', created_by: MAYA, created_at: day + 'T09:00:00.000Z', updated_at: day + 'T09:00:00.000Z', source_ref: null, archived: false, ...over });
const decisions = () => ({ ok: true, rev: 7, decisions: [dec('dec_a', 'Colours live in tokens.css only', '2026-12-06'), dec('dec_b', 'Node 22 is the floor', '2026-12-03'), dec('dec_c', 'One change per pull request', '2026-12-02'),
  dec('dec_d', 'Ship on Fridays', '2026-11-20'), dec('dec_old', 'Webpack', '2026-11-01', { archived: true })] });
const settings = () => ({ ok: true, settings: { project_id: P1, rev: 2, pulse: { enabled: false, events: [] }, review_mode: 'any_writer', protected_paths: [], approval_ttl_ms: 604800000, default_model: null, updated_by: MAYA, updated_at: 1 } });
const BRAIN = { projectBriefGet: brief(), projectDecisionsList: decisions(), projectSettingsGet: settings() };
const CHATS = [conversation(S1, P1, 'Palette loader cleanup', { updated_at: '2026-12-01T10:00:00.000Z' }),
  conversation(S2, P1, 'Blog post draft', { updated_at: '2026-11-30T09:00:00.000Z', team_pinned: true, team_status: 'needs_review' }),
  conversation(SA, P1, 'Token audit', { updated_at: '2026-12-02T12:00:00.000Z', team_status: 'needs_review' }),
  conversation(SB, P1, 'Footer links', { updated_at: '2026-12-03T08:00:00.000Z', waiting: { approvals: 1, questions: 0 } }),
  conversation(SC, P1, 'Old palette clean-up', { updated_at: '2026-12-04T08:00:00.000Z', team_status: 'resolved' })];

async function openPage(id, options = {}) {
  const opened = await openProjects({ ...options, answers: { ...BRAIN, ...(options.answers || {}) } });
  globalThis.rendererTeamNotify = { request: (intent) => intents.push(intent) };
  intents.length = 0;
  projectRow(opened.h, id).click();
  await flush();
  return opened;
}
const settingsView = async (h) => { region(h).querySelector('.team-page-switch [data-value="settings"]').click(); await flush(); };
function type(h, el, value) { el.value = value; el.dispatchEvent(new h.window.Event('input', { bubbles: true })); }
const channelsOf = (extra = []) => overview({ channels: [chatChannel(), chatChannel({ channel_id: 'chan_' + P1, kind: 'project' }), ...extra], members: CHAT_PEOPLE });
const subDesign = () => chatChannel({ channel_id: SUB, kind: 'project_sub', project_id: P1, name: 'design', unread: 3, archived: false });
const boardsOn = (t, flag = true) => {
  globalThis.rendererTopNavShellController = { openBoardView: () => flag };
  globalThis.rendererBoardTeam = { requestOpen: (request) => { intents.push({ board: request }); return true; } };
  t.after(() => { delete globalThis.rendererTopNavShellController; delete globalThis.rendererBoardTeam; delete globalThis.rendererTeamNotify; });
};

test('the header switch Home | Tickets | Settings draws before Rename; Home is the default and the choice is kept for each project', async (t) => {
  const { h } = await openPage(P2);
  t.after(h.restore);
  const group = region(h).querySelector('.team-head__actions .team-page-switch');
  assert.equal(group.getAttribute('role'), 'radiogroup');
  assert.deepEqual([...group.querySelectorAll('[role="radio"]')].map((el) => [el.textContent, el.getAttribute('aria-checked')]), [['Home', 'true'], ['Tickets', 'false'], ['Settings', 'false']]);
  assert.ok(group.compareDocumentPosition(act(h, 'rename')) & 4, 'the switch comes before Rename (an admin)');
  assert.deepEqual(parts(h), ['header', 'notes', 'lede', 'asks', 'home', 'head-knows', 'row-brief', 'row-decisions', 'row-notes', 'head-may', 'row-review', 'row-rules', 'row-paths',
    'head-commands', 'row-commands', 'row-deps', 'head-people', 'row-members', 'head-project', 'row-model', 'row-pulse', 'row-files', 'row-activity', 'row-leave', 'join']);
  assert.deepEqual(sections(h), ['home-actions', 'home-chats', 'home-brief', 'home-places']);
  await settingsView(h);
  assert.equal(region(h).querySelector('.team-page-switch [aria-checked="true"]').textContent, 'Settings');
  assert.equal(sections(h).includes('home-chats'), false, 'Settings has no Home section');
  projectRow(h, P1).click();
  await flush();
  assert.equal(region(h).querySelector('.team-page-switch [aria-checked="true"]').textContent, 'Home', 'another project opens on Home');
  projectRow(h, P2).click();
  await flush();
  assert.equal(region(h).querySelector('.team-page-switch [aria-checked="true"]').textContent, 'Settings', 'this project is on Settings again');
  region(h).querySelector('.team-page-switch [data-value="home"]').click();
  assert.equal(sections(h)[0], 'home-actions');
});

test('Home: Actions, then Project Chats pinned first and newest first, with the notes and no resolved chat', async (t) => {
  const { h, push } = await openPage(P1, { list: listAnswer({ conversations: [...CHATS, conversation(S1 + 'x', P2, 'Elsewhere')] }), answers: { chatOverview: channelsOf() } });
  t.after(h.restore);
  assert.deepEqual(sections(h).slice(0, 2), ['home-actions', 'home-chats']);
  assert.deepEqual([...pageSection(h, 'home-actions').querySelectorAll('button')].map((b) => b.textContent.trim()), ['New Project Chat', 'Upload files', 'Open #general in jenny-site']);
  assert.equal(act(h, 'conv-new').classList.contains('btn--primary'), true);
  assert.deepEqual([act(h, 'conv-new').getAttribute('aria-label'), act(h, 'conv-new').title], ['New Project Chat in jenny-site', 'New Project Chat in jenny-site'], 'P2: one noun, named with its project');
  const heading = pageSection(h, 'home-chats').querySelector('h3');
  assert.equal(text(heading), 'Project Chats 4 open');
  const rows = () => [...pageSection(h, 'home-chats').querySelectorAll('.team-home__row')].map((el) => [el.querySelector('.team-row__name').textContent, el.querySelector('.team-row__note').textContent, Boolean(el.querySelector('time'))]);
  assert.deepEqual(rows(), [['Blog post draft', 'Pinned · Needs review', true], ['Footer links', 'Jenny is waiting for an approval', true], ['Token audit', 'Needs review', true], ['Palette loader cleanup', '', true]]);
  push({ kind: 'activity', session_id: S1, running: true, approvals: 2 });
  await flush();
  assert.equal(rows()[3][1], 'Jenny is waiting for an approval', 'a waiting approval the store knows of');
  assert.equal(pageSection(h, 'home-chats').textContent.includes('Here now'), false, 'no source for who is viewing: the line is left out');
  pageSection(h, 'home-chats').querySelector(`[data-session-id="${SA}"]`).click();
  assert.deepEqual(intents, [{ kind: 'conversation', teamId: OTHER, sessionId: SA }]);
  intents.length = 0;
  act(h, 'channel-open').click();
  assert.deepEqual(intents, [{ kind: 'open', teamId: OTHER, channelId: 'chan_' + P1 }]);
});

test('Home: no chats says so; New Project Chat asks the tab; a reader has it greyed with the reason', async (t) => {
  const { h } = await openPage(P1, { list: listAnswer({ conversations: [] }), answers: { conversationCreate: { ok: true, session: { session_id: S1, title: 'New' } } } });
  t.after(h.restore);
  assert.equal(text(pageSection(h, 'home-chats')), 'Project Chats 0 open No open chats. Start one with New Project Chat. Your team talks there, and Jenny replies only when someone asks her.', 'P2: the first-use hint tells a human chat from asking Jenny');
  assert.equal(act(h, 'conv-new').disabled, false);
  act(h, 'conv-new').click();
  await flush();
  assert.deepEqual(h.sent('conversationCreate').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  const reader = await openPage(P1, { list: listAnswer({ projects: [project(P1, 'jenny-site', 'reader'), project(P2, 'palette-tools', 'admin')] }) });
  t.after(reader.h.restore);
  const make = act(reader.h, 'conv-new');
  assert.deepEqual([make.disabled, make.title], [true, 'Only writers can start a Project Chat in jenny-site.']);
  make.dispatchEvent(new reader.h.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(reader.h.sent('conversationCreate').length, 0);
});

test('Home: the brief as text, the three newest active decisions and the link to Settings; empty states', async (t) => {
  const { h } = await openPage(P1);
  t.after(h.restore);
  const section = pageSection(h, 'home-brief');
  assert.equal(text(section.querySelector('h3')), 'Brief and decisions');
  assert.equal(section.querySelector('.team-brief__text strong').textContent, 'Jenny’s');
  assert.deepEqual([...section.querySelectorAll('.team-home__row')].map((el) => [el.querySelector('.team-row__name').textContent, el.querySelector('.team-row__note').textContent]),
    [['Colours live in tokens.css only', 'Decision · Maya'], ['Node 22 is the floor', 'Decision · Maya'], ['One change per pull request', 'Decision · Maya']]);
  assert.equal(section.querySelector('.team-home__more a').textContent, 'Edit the brief and all 4 decisions', 'the archived one is not counted');
  assert.equal(h.sent('projectBriefGet').length, 1);
  const none = await openPage(P2, { answers: { projectBriefGet: brief({ text: '', updated_by: null, updated_at: null }), projectDecisionsList: { ok: true, rev: 1, decisions: [] } } });
  t.after(none.h.restore);
  assert.equal(text(pageSection(none.h, 'home-brief')), 'Brief and decisions No brief yet. Jenny reads the brief in every Project Chat here. Write the brief');
  const off = await openPage(P2, { answers: { projectBriefGet: { ok: false, error: { reason: 'team_brain_off' } }, projectDecisionsList: { ok: false, error: { reason: 'team_brain_off' } } } });
  t.after(off.h.restore);
  assert.equal(pageSection(off.h, 'home-brief'), null, 'a host with the brief turned off has no such section');
});

test('Home: a decision row and the brief link open Settings; the decision gets the focus and the jump tint', async (t) => {
  const { h } = await openPage(P1);
  t.after(h.restore);
  pageSection(h, 'home-brief').querySelector('.team-home__more a').click();
  await flush();
  assert.equal(region(h).querySelector('.team-page-switch [aria-checked="true"]').textContent, 'Settings');
  assert.equal(doc(h).activeElement, region(h).querySelector('#teamRow-brief'), 'the brief’s line is open and its button has the focus');
  assert.equal(doc(h).activeElement.getAttribute('aria-expanded'), 'true');
  region(h).querySelector('.team-page-switch [data-value="home"]').click();
  pageSection(h, 'home-brief').querySelector('[data-decision-id="dec_b"]').click();
  await flush();
  const row = region(h).querySelector('li[data-decision-id="dec_b"]');
  assert.ok(row, 'Settings is shown');
  assert.equal(doc(h).activeElement, row, 'the decision’s row has the focus');
  assert.equal(row.getAttribute('data-jumped'), 'true');
});

test('Home: Channels and boards list the channel, each live sub-channel with its unread and each board; an unread change redraws it', async (t) => {
  boardsOn(t);
  const { h, push } = await openPage(P1, { answers: { chatOverview: channelsOf([subDesign()]), boardList: { ok: true, boards: [{ id: 'board_1', name: 'Launch <b>', rev: 1 }] } } });
  t.after(h.restore);
  const rows = () => [...pageSection(h, 'home-places').querySelectorAll('.team-home__row')].map((el) => [el.querySelector('.team-row__name').textContent, el.querySelector('.team-row__note').textContent]);
  assert.deepEqual(rows(), [['#general', 'The project’s channel'], ['#design', 'Channel · 3 unread'], ['Launch <b>', 'Board']]);
  pageSection(h, 'home-places').querySelector(`[data-channel-id="${SUB}"]`).click();
  assert.deepEqual(intents.pop(), { kind: 'open', teamId: OTHER, channelId: SUB });
  pageSection(h, 'home-places').querySelector('[data-board-id="board_1"]').click();
  await flush();
  assert.deepEqual(intents.pop(), { board: { teamId: OTHER, projectId: P1, boardId: 'board_1' } });
  h.listeners.chat({ team_id: OTHER, type: 'channels', partial: true, channels: [{ ...subDesign(), unread: 7, rev: 2 }] });
  assert.equal(rows()[1][1], 'Channel · 7 unread', 'the chat store’s unread change redraws the section');
  globalThis.rendererTopNavShellController = { openBoardView: () => false };
  push({ kind: 'projects', ...listAnswer({ projects: [project(P1, 'jenny-site', 'writer'), project(P2, 'renamed', 'admin')] }) });
  await flush();
  assert.equal(pageSection(h, 'home-places').querySelector('[data-board-id]'), null, 'the Board tab is off: no board row');
});

test('Home: Recent changes shows the three newest with the Changes tab’s by-line; the link opens a chat’s Changes; left out on a refusal or with none', async (t) => {
  const change = (n, over = {}) => ({ snapshot_id: 'snap_' + n, path: 'src/styles/file' + n + '.css', at: Date.UTC(2026, 11, 6, 15, n), status: 'edited', source: 'tool', prompter_member_id: MAYA, approver_member_id: DOT, session_id: S1, revert: null, ...over });
  const { h, push } = await openPage(P1, { list: listAnswer({ conversations: CHATS }), answers: { projectChangesList: { ok: true, changes: [change(4), change(3, { status: 'created' }), change(2), change(1)], more: false } } });
  t.after(h.restore);
  assert.deepEqual(h.sent('projectChangesList').map((c) => c.payload), [{ team_id: OTHER, project_id: P1, scope: 'project' }]);
  const rows = [...pageSection(h, 'home-changes').querySelectorAll('.team-home__row')].map((el) => [el.querySelector('.team-row__name').textContent, el.querySelector('.team-row__note').textContent]);
  assert.deepEqual(rows.map((r) => r[0]), ['file4.css', 'file3.css', 'file2.css']);
  assert.equal(rows[0][1], 'Edited · Maya asked · you allowed');
  assert.match(rows[1][1], /^Created/);
  assert.equal(pageSection(h, 'home-changes').querySelector('.team-home__more a').textContent, 'All changes in jenny-site');
  const firstRow = pageSection(h, 'home-changes').querySelector('.team-home__row');
  assert.equal(firstRow.tagName, 'BUTTON', 'Recent changes rows are clickable buttons');
  firstRow.click();
  assert.deepEqual(intents.pop(), { kind: 'conversation', teamId: OTHER, sessionId: S1, panel: 'changes', scope: 'project', snapshotId: 'snap_4', path: 'src/styles/file4.css' });
  pageSection(h, 'home-changes').querySelector('.team-home__more a').click();
  assert.deepEqual(intents.pop(), { kind: 'conversation', teamId: OTHER, sessionId: SB, panel: 'changes', scope: 'project' });
  push({ kind: 'changes_changed', project_id: P1, session_id: S1 });
  await flush();
  assert.equal(h.sent('projectChangesList').length, 2, 'a change of this project reads the list again');
  const refused = await openPage(P1, { answers: { projectChangesList: { ok: false, error: { reason: 'unsupported_operation' } } } });
  t.after(refused.h.restore);
  assert.equal(pageSection(refused.h, 'home-changes'), null);
  assert.equal(sections(refused.h).length >= 4, true, 'the rest of Home is there');
  const none = await openPage(P1, { answers: { projectChangesList: { ok: true, changes: [], more: false } } });
  t.after(none.h.restore);
  assert.equal(pageSection(none.h, 'home-changes'), null, 'nothing yet: the section is left out');
});

test('Settings: every setting on one page, in the order of its groups; no Files buttons and no Boards list; the new lede', async (t) => {
  const { h } = await openPage(P2);
  t.after(h.restore);
  await settingsView(h);
  assert.deepEqual(sections(h), ['brief', 'decisions', 'notes', 'review', 'rules', 'paths', 'commands', 'deps', 'members', 'model', 'pulse', 'activity', 'leave', 'delete']);
  assert.match(text(region(h).querySelector('.team-page__lede')), /^What Jenny knows here, who works in palette-tools, and what Jenny may do here without asking\./);
  for (const action of ['browse-files', 'upload', 'download', 'upload-menu', 'board-open']) assert.equal(act(h, action), null, action);
  const commands = pageSection(h, 'commands');
  assert.deepEqual([text(commands.querySelector('h4')), commands.querySelector('h4').classList.contains('team-sec-quiet')], ['Commands', true]);
  assert.equal(text(commands).includes('Not in this version yet'), false, 'the retired placeholder is gone');
  assert.equal(commands.querySelector('[role="switch"]'), null, 'no switch: the three-way control and the Dependencies button (tests/renderer-team-project-commands.test.js)');
  assert.ok(commands.querySelector('[data-commands-mode]') && pageSection(h, 'deps').querySelector('[data-project-action="commands-prepare"]'));
  const writer = await openPage(P1);
  t.after(writer.h.restore);
  await settingsView(writer.h);
  assert.ok(pageSection(writer.h, 'commands').querySelector('[data-commands-mode]'), 'shown to everyone');
});

test('one read per project: a page makes one settings read and one brief and decisions read; their pushes make the next read fresh', async (t) => {
  const { h, push } = await openPage(P2);
  t.after(h.restore);
  const reads = () => ['projectSettingsGet', 'projectBriefGet', 'projectDecisionsList'].map((m) => h.sent(m).length);
  assert.deepEqual(reads(), [1, 1, 1], 'the pulse, Review, Jenny’s model, the brief, the decisions and Home read once');
  await settingsView(h);
  assert.deepEqual(reads(), [1, 1, 1], 'Settings reads nothing more');
  push({ kind: 'settings_changed', project_id: P2, rev: 3 });
  await flush();
  assert.deepEqual(reads(), [2, 1, 1]);
  push({ kind: 'brain_changed', project_id: P2, rev: 9 });
  await flush();
  assert.deepEqual(reads(), [2, 2, 2]);
});

test('Upload files: a writer’s menu holds Upload and Download; a reader can still open Files to Download a copy while upload items stay disabled with reason; a host with no files disables it', async (t) => {
  const { h } = await openPage(P1, { answers: { uploadFolder: { ok: true }, downloadProject: { ok: true } } });
  t.after(h.restore);
  act(h, 'upload-menu').click();
  assert.deepEqual(menuItems(h).map((el) => [menuLabel(el), el.disabled]), [['Upload a file', false], ['Upload a folder', false], ['Import a folder…', false], ['Download a copy', false]]);
  menuItems(h)[1].click();
  await flush();
  assert.deepEqual(h.sent('uploadFolder').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  act(h, 'upload-menu').click();
  menuItems(h)[3].click();
  await flush();
  assert.deepEqual(h.sent('downloadProject').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  const reader = await openPage(P1, { list: listAnswer({ projects: [project(P1, 'jenny-site', 'reader'), project(P2, 'palette-tools', 'admin')] }), answers: { downloadProject: { ok: true } } });
  t.after(reader.h.restore);
  const upload = act(reader.h, 'upload-menu');
  assert.deepEqual([upload.disabled, upload.textContent.trim(), upload.title], [false, 'Files', 'Download a copy of jenny-site']);
  upload.click();
  assert.deepEqual(menuItems(reader.h).map((el) => [menuLabel(el), el.disabled]), [['Upload a file', true], ['Upload a folder', true], ['Import a folder…', true], ['Download a copy', false]]);
  assert.equal(menuItems(reader.h)[0].querySelector('.inv-context-menu-description').textContent, 'Only writers can add files to jenny-site.');
  menuItems(reader.h)[3].click();
  await flush();
  assert.deepEqual(reader.h.sent('downloadProject').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  const none = await openPage(P2, { list: listAnswer({ files_supported: false }) });
  t.after(none.h.restore);
  assert.deepEqual([act(none.h, 'upload-menu').disabled, act(none.h, 'upload-menu').title.slice(0, 40)], [true, 'This team’s host cannot give Jenny confi']);
});

test('upload: progress from the push, Cancel names the team only, a refusal’s sentence, a failure, done; one transfer at a time', async (t) => {
  const { h, push } = await openPage(P1, { answers: { uploadFolder: { ok: false, error: { reason: 'team_upload_size_limit' } } } });
  t.after(h.restore);
  const home = () => pageSection(h, 'home-actions');
  const start = async () => { act(h, 'upload-menu').click(); menuItems(h)[1].click(); await flush(); };
  await start();
  assert.match(text(home()), /One upload can be at most 512 MB/);
  push({ kind: 'transfer', direction: 'upload', project_id: P1, state: 'running', folder: 'brand-assets', files_total: 1032, files_done: 1031, bytes_total: 120 * MB, bytes_done: 119 * MB });
  assert.equal(home().querySelector('.inv-progress--warning, .inv-progress--danger'), null, 'neutral near the end');
  assert.ok(home().querySelector('[role="progressbar"]'));
  push({ kind: 'transfer', direction: 'upload', project_id: P1, state: 'running', folder: 'brand-assets', files_total: 1032, files_done: 214, bytes_total: 120 * MB, bytes_done: 38 * MB });
  assert.match(text(home()), /Uploading brand-assets · 214 of 1,032 files · 38 of 120 MB/);
  assert.match(text(home()), /It arrives as a new folder, brand-assets, once every file has been checked\./);
  act(h, 'upload-menu').click();
  assert.deepEqual(menuItems(h).slice(1).map((el) => el.disabled), [true, true, true], 'one transfer at a time');
  globalThis.inventoryContextMenu.hide();
  act(h, 'upload-cancel').click();
  await flush();
  assert.deepEqual(h.sent('uploadCancel').map((c) => c.payload), [{ team_id: OTHER }]);
  push({ kind: 'transfer', direction: 'upload', project_id: P1, state: 'failed', reason: 'team_upload_hash_mismatch', folder: 'brand-assets' });
  assert.match(text(home()), /A file arrived different from what was sent/);
  push({ kind: 'transfer', direction: 'upload', project_id: P1, state: 'running', folder: 'brand-assets', files_total: 1032, files_done: 1032, bytes_total: 118 * MB, bytes_done: 118 * MB });
  push({ kind: 'transfer', direction: 'upload', project_id: P1, state: 'done', files: 1032, bytes: 118 * MB }); // the real `done` push names no folder
  assert.match(text(home()), /Uploaded brand-assets \(1,032 files, 118 MB\)\.$/);
  // Owner, 2026-12-08: sensitive folders are left out and named (the running pushes and the done push carry them).
  push({ kind: 'transfer', direction: 'upload', project_id: P1, state: 'running', folder: 'site', files_total: 2, files_done: 1, bytes_total: 2 * MB, bytes_done: MB, left_out: ['.env', '.git'] });
  assert.match(text(home()), /Your own folder is not changed\. Left out: \.env, \.git\. These are never copied to a team\./);
  push({ kind: 'transfer', direction: 'upload', project_id: P1, state: 'done', files: 2, bytes: 2 * MB, left_out: ['.env', '.git'] });
  assert.match(text(home()), /Uploaded site \(2 files, 2 MB\)\. Left out: \.env, \.git\. These are never copied to a team\./);
  // A picked folder that is itself on the list is the one refusal left, and it is named.
  const named = await openPage(P1, { answers: { uploadFolder: { ok: false, error: { code: 'invalid_request', reason: 'team_project_path_invalid', name: '.vscode' } } } });
  t.after(named.h.restore);
  act(named.h, 'upload-menu').click(); menuItems(named.h)[1].click(); await flush();
  assert.match(text(pageSection(named.h, 'home-actions')), /A team never copies a folder named \.vscode\./);
});

test('download done with skipped links; a transfer of another project greys the menu’s folder and download items and says why', async (t) => {
  const { h, push } = await openPage(P1);
  t.after(h.restore);
  push({ kind: 'transfer', direction: 'download', project_id: P2, state: 'running', files_total: 3, files_done: 1, bytes_total: 10, bytes_done: 2 });
  act(h, 'upload-menu').click();
  assert.deepEqual(menuItems(h).slice(1).map((el) => el.querySelector('.inv-context-menu-description').textContent), Array(3).fill('Another upload or download for this team is still running.'));
  push({ kind: 'transfer', direction: 'download', project_id: P1, state: 'done', files: 1032, bytes: 118 * MB, skipped: 3, path: 'D:\\Copies\\jenny-site' });
  assert.match(text(pageSection(h, 'home-actions')), /Saved a copy of jenny-site to D:\\Copies\\jenny-site \(1,032 files, 118 MB\)\. 3 links were skipped\./);
});

test('every upload refusal shows its own sentence', async (t) => {
  const REASONS = ['team_upload_empty', 'team_upload_changed', 'team_upload_file_limit', 'team_upload_size_limit', 'team_upload_manifest_invalid', 'team_upload_unreadable',
    'team_upload_stale', 'team_upload_limit', 'team_upload_hash_mismatch', 'team_upload_staging_failed', 'team_upload_target_exists', 'team_transfer_busy', 'team_transfer_failed'];
  let reason = '';
  const { h } = await openPage(P1, { answers: { uploadFolder: () => ({ ok: false, error: { reason } }) } });
  t.after(h.restore);
  for (reason of REASONS) {
    act(h, 'upload-menu').click();
    menuItems(h)[1].click();
    await flush();
    assert.ok(text(pageSection(h, 'home-actions')).includes(words.errorText({ reason })), reason);
  }
  assert.equal(new Set(REASONS.map((r) => words.errorText({ reason: r }))).size, REASONS.length, 'each reason its own sentence');
});

test('ten transfer pushes write Home’s Actions part only and keep the scroll', async (t) => {
  const { h, push } = await openPage(P2);
  t.after(h.restore);
  const scroller = region(h).querySelector('.team-page');
  let top = 0;
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: (value) => { top = Number(value) || 0; } });
  scroller.scrollTop = 420;
  const written = new Set();
  const observer = new h.window.MutationObserver((list) => { for (const m of list) written.add((m.target.closest ? m.target : m.target.parentElement).closest('[data-page-part]')?.dataset.pagePart || 'frame'); });
  observer.observe(region(h), { childList: true, subtree: true, characterData: true });
  for (let i = 1; i <= 10; i += 1) push({ kind: 'transfer', direction: 'upload', project_id: P2, state: 'running', folder: 'art', files_total: 10, files_done: i, bytes_total: 10 * MB, bytes_done: i * MB });
  for (let i = 0; i < 4; i += 1) await flush();
  observer.disconnect();
  assert.equal(scroller.scrollTop, 420);
  assert.deepEqual([...written], ['home']);
});

test('boards: nothing without boards or with the Board tab off; past 20 only 20; a refused open says so; offline they are greyed with the reason', async (t) => {
  boardsOn(t);
  const rows = (n) => Array.from({ length: n }, (_x, i) => ({ id: `board_${i}`, name: `Board ${i}`, rev: 1 }));
  const none = await openPage(P1, { answers: { boardList: { ok: true, boards: [] } } });
  t.after(none.h.restore);
  assert.equal(pageSection(none.h, 'home-places').querySelector('[data-board-id]'), null);
  const many = await openPage(P1, { answers: { boardList: { ok: true, boards: rows(30) } } });
  t.after(many.h.restore);
  assert.equal(pageSection(many.h, 'home-places').querySelectorAll('[data-board-id]').length, 20);
  const refused = await openPage(P1, { answers: { boardList: { ok: true, boards: rows(2) } } });
  t.after(refused.h.restore);
  globalThis.rendererBoardTeam = { requestOpen: () => false };
  pageSection(refused.h, 'home-places').querySelector('[data-board-id="board_0"]').click();
  await flush();
  assert.match(text(pageSection(refused.h, 'home-places')), /The Board tab could not be opened\. Try again\./);
  const offline = await openPage(P1, { answers: { boardList: { ok: true, boards: rows(2) } } });
  t.after(offline.h.restore);
  offline.h.store.seed({ teams: [memberTeam({ state: 'offline' })] });
  offline.push({ kind: 'projects', ...listAnswer() });
  await flush();
  const open = pageSection(offline.h, 'home-places').querySelector('[data-board-id="board_0"]');
  assert.deepEqual([open.disabled, open.title], [true, 'Boards open when the team is online.']);
  assert.match(text(pageSection(offline.h, 'home-places')), /Boards open when the team is online\./);
});

// Row 225: Import a folder… shows a preview first (owner pick P1); nothing is sent until Import.
test('import: the preview lists each top folder with a tick, the button says how much goes, too much greys it with its reason, Copy sends the token and what was unticked', async (t) => {
  const TOKEN = 'a'.repeat(32);
  const MB = 1024 * 1024;
  const plan = { ok: true, started: false, token: TOKEN, folder: 'jenny', git: true, on: { files: 9412, bytes: 640 * MB, ok: true, more: null,
    parts: [{ name: 'docs', files: 400, bytes: 40 * MB }, { name: 'src', files: 9000, bytes: 599 * MB }, { name: '', files: 12, bytes: MB }] },
    off: { files: 41877, bytes: 3 * 1024 * MB, ok: false, reason: 'team_import_file_limit', more: null,
      parts: [{ name: 'docs', files: 400, bytes: 40 * MB }, { name: 'node_modules', files: 32000, bytes: 2000 * MB }, { name: 'src', files: 9465, bytes: 1031 * MB }, { name: '', files: 12, bytes: MB }] }, left_out: ['.git'], links_skipped: 0, unreadable: 0 };
  const { h, push } = await openPage(P1, { answers: { importPlan: plan, importStart: { ok: true, started: true, folder: 'jenny', files: 9412, bytes: 1, left_out: ['.git'] } } });
  t.after(h.restore);
  const home = () => pageSection(h, 'home-actions');
  const dialog = () => h.modal('[role="dialog"][aria-modal="true"].inv-step-modal--wide');
  const block = () => h.modal('.team-import');
  const lines = () => [...block().querySelectorAll('.team-import__parts li')].map((li) => [li.querySelector('input').checked, li.querySelector('.inv-checkbox__label').textContent, li.querySelector('.team-import__size').textContent]);
  const copy = () => modalAct(h, 'import-start');
  act(h, 'upload-menu').click();
  menuItems(h)[2].click(); await flush();
  assert.deepEqual(h.sent('importPlan').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  assert.deepEqual([dialog()?.parentElement.parentElement, home().querySelector('.team-import'), dialog().querySelector('.inv-step-modal-title').textContent],
    [doc(h).body, null, 'Import a folder'], 'import preview opens in a wide modal on document.body');
  assert.match(dialog().querySelector('.inv-step-modal-summary').textContent, /^A copy of jenny goes into jenny-site\. Everyone in jenny-site can open it \(\d+ (person|people)\)\. The folder on your PC stays as it is\.$/);
  assert.deepEqual([...dialog().querySelectorAll('[data-step-modal-action]')].map((b) => b.dataset.stepModalAction), ['cancel', 'import-start']);
  assert.deepEqual(lines(), [[true, 'docs', '400 files · 40 MB'], [true, 'src', '9,000 files · 599 MB'], [true, '12 files at the top', '1 MB']]);
  assert.deepEqual([copy().textContent, copy().disabled], ['Copy 9,412 files · 640 MB', false]);
  assert.equal(h.sent('importStart').length, 0, 'nothing is sent by the preview');

  // What is left out: one sentence, and behind Show them the names and the tick that copies the ignored files too.
  const left = () => block().querySelector('.team-import__left');
  assert.equal(left().querySelector('span').textContent, 'Left out for you: private files (.git) and 32,465 files your project ignores, such as builds and downloads.');
  assert.equal(left().querySelector('ul'), null);
  const show = left().querySelector('button');
  show.focus(); show.click(); await flush();
  assert.deepEqual([left().querySelector('button').textContent, left().querySelector('button').getAttribute('aria-expanded'), doc(h).activeElement === left().querySelector('button')], ['Hide them', 'true', true]);
  assert.deepEqual([...left().querySelectorAll('li')].map((li) => li.textContent), ['node_modules: 32,000 files', 'src: 465 files']);
  const ignored = () => block().querySelector('#teamImportLeaveOut');
  assert.equal(ignored().checked, false);
  ignored().focus(); ignored().click(); await flush();
  assert.deepEqual([ignored().checked, doc(h).activeElement === ignored()], [true, true], 'the focus stays on the tick');
  assert.equal(lines().length, 4, 'the ignored folders are in the list now');
  assert.match(block().textContent, /That is 41,877 files, and a project on this team holds 10,000\. Untick a folder, or ask the team’s owner to raise Project storage in Settings > Team\./);
  assert.equal(copy().disabled, true);
  block().querySelector('#teamImportPart-1').click(); await flush();
  assert.deepEqual([copy().textContent, copy().disabled], ['Copy 9,877 files · 1 GB', false], 'without node_modules it fits');
  ignored().click(); await flush();

  for (const id of [0, 1, 2]) { block().querySelector('#teamImportPart-' + id).click(); await flush(); }
  assert.match(block().textContent, /Tick at least one folder to copy\./);
  assert.deepEqual([copy().textContent, copy().disabled], ['Copy', true]);
  block().querySelector('#teamImportPart-1').click(); await flush();
  assert.equal(copy().textContent, 'Copy 9,000 files · 599 MB');
  copy().click(); await flush();
  assert.deepEqual(h.sent('importStart').map((c) => c.payload), [{ team_id: OTHER, project_id: P1, token: TOKEN, leave_out: true, skip: ['node_modules', 'docs', ''] }]);
  assert.equal(h.modal(), null, 'the preview closes when the import starts');
  assert.equal(doc(h).activeElement, act(h, 'upload-menu'), 'focus returns to Upload files');
  const base = { kind: 'transfer', direction: 'upload', project_id: P1, imported: true, folder: 'jenny', files_total: 9412, bytes_total: 640 * 1024 * 1024, parts: 5, left_out: ['.git'] };
  push({ ...base, state: 'running', part: 2, files_done: 3480, bytes_done: 212 * 1024 * 1024 });
  await flush();
  assert.match(home().textContent, /Importing jenny · 3,480 of 9,412 files · 212 of 640 MB/);
  assert.match(home().textContent, /in 5 parts\. If you stop, what has arrived stays on the team\./);
  push({ ...base, state: 'done', files: 9412, bytes: 640 * 1024 * 1024 });
  await flush();
  assert.match(home().textContent, /Imported jenny \(9,412 files, 640 MB\)\. Left out: \.git, and 32,465 files your \.gitignore names\. These are never copied to a team\./); // the preview's count
  push({ kind: 'transfer', direction: 'upload', project_id: P1, imported: true, folder: 'jenny', state: 'cancelled' });
  await flush();
  assert.match(home().textContent, /The import was stopped\. What had already arrived stays on the team\./);
  push({ ...base, state: 'cancelled', arrived: false });  await flush(); assert.match(home().textContent, /The import was stopped\. Nothing had arrived\./);

  // Cancel closes the preview and sends nothing.
  act(h, 'upload-menu').click();
  menuItems(h)[2].click(); await flush();
  modalAct(h, 'cancel').click(); await flush();
  assert.deepEqual([h.modal(), h.sent('importStart').length], [null, 1]);
  assert.equal(doc(h).activeElement, act(h, 'upload-menu'));
});

// Row 225 wave 2 (owner picks P2 to P4): the linked line, and the update preview's five counts.
test('linked folder: Home shows the line; Update previews five counts and the protected count, sends the token; Unlink forgets it', async (t) => {
  const TOKEN = 'b'.repeat(32);
  const link = { ok: true, linked: true, path: 'D:/Work/jenny', folder: 'jenny', leave_out: true, updated_at: Date.now() - 60_000 };
  const plan = { ok: true, started: false, token: TOKEN, folder: 'jenny', path: 'D:/Work/jenny', add: 14, replace: 37, later: 0, team_changed: 5, conflict: 3, gone: 2, same: 9000, protected_files: 2, bytes: 1 };
  let linked = true;
  const { h, push } = await openPage(P1, { answers: { projectLink: () => (linked ? link : { ok: true, linked: false }), updatePlan: plan,
    updateStart: { ok: true, started: true, folder: 'jenny', files: 51 }, projectUnlink: () => { linked = false; return { ok: true, linked: false }; } } });
  t.after(h.restore);
  await flush();
  const home = () => pageSection(h, 'home-actions');
  const line = () => home().querySelector('.team-link-line');
  assert.deepEqual([...line().querySelectorAll('.team-link-line__info > span')].map((el) => el.textContent), ['Linked to', 'jenny']);
  assert.match(line().querySelector('.team-link-line__state .team-link-line__when').textContent, /^on this PC · updated /);
  assert.equal(act(h, 'link-update').disabled, false);
  act(h, 'link-update').click();
  await flush();
  const block = () => h.modal('.team-import');
  assert.deepEqual([Boolean(h.modal('[role="dialog"][aria-modal="true"].inv-step-modal--wide')), home().querySelector('.team-import')], [true, null]);
  assert.deepEqual([...block().querySelectorAll('dt')].map((dt) => dt.textContent + ' ' + dt.nextElementSibling.textContent), ['14 new on this PC: added',
    '37 changed on this PC: replaced (the old version is kept in Changes)', '5 changed on the team only: left alone', '3 changed on both sides: left alone', '2 deleted on this PC: kept on the team']);
  assert.match(h.modal('.inv-step-modal-summary').textContent, /Nothing on this PC is changed, and nothing on the team is deleted\./);
  assert.match(block().textContent, /2 of the changed files are in a protected path\. They are replaced like the rest\./);
  assert.equal(modalAct(h, 'update-start').textContent, 'Update 51 files');
  assert.equal(h.sent('updateStart').length, 0);
  modalAct(h, 'update-start').click();
  await flush();
  assert.deepEqual(h.sent('updateStart').map((c) => c.payload), [{ team_id: OTHER, project_id: P1, token: TOKEN }]);
  assert.equal(h.modal(), null);
  const before = h.sent('projectLink').length;
  push({ kind: 'transfer', direction: 'upload', project_id: P1, updated: true, folder: 'jenny', state: 'done', files: 51, bytes: 9, added: 14, replaced: 36, refused: 1 });
  await flush();
  assert.match(home().textContent, /Updated jenny-site from jenny: 14 added, 36 replaced\. 1 file changed on the team meanwhile and was left alone\./);
  assert.equal(h.sent('projectLink').length, before + 1, 'the link is read again once the update ends');

  act(h, 'link-unlink').click();
  await flush();
  assert.equal(line(), null);
  assert.match(home().textContent, /Unlinked\. The files on the team and the folder on this PC are both as they were\./);
});

test('linked folder: the line is one recessed card, and the card, its path and its previews keep their places', async (t) => {
  const RAW = 'D:/Work/<b>jenny</b> & "more"';
  const link = { ok: true, linked: true, path: RAW, folder: 'jenny', leave_out: true };
  const { h } = await openPage(P1, { answers: { projectLink: link } });
  t.after(h.restore);
  await flush();
  const home = () => pageSection(h, 'home-actions');
  const cards = () => home().querySelectorAll('.inv-recessed-card');
  const line = () => home().querySelector('.team-link-line');
  // One card on the linked line, carrying the class beside the layout class.
  assert.equal(cards().length, 1, 'exactly one card on the linked line');
  assert.equal(cards()[0], line(), 'the card is the linked line itself, not a new wrapper');
  assert.equal(line().classList.contains('team-link-line'), true);
  assert.equal(line().classList.contains('inv-recessed-card'), true);
  // The path is literal text, not markup: the markup characters survive as characters in the text and the title.
  const path = line().querySelector('.team-link-line__path');
  assert.equal(path.textContent, 'jenny', 'the line names the folder; the long path with markup characters is its tooltip');
  assert.equal(path.getAttribute('title'), RAW, 'the tooltip keeps the same literal text');
  assert.equal(path.getAttribute('dir'), 'auto');
  assert.equal(path.querySelector('b'), null, 'no element is created from the path');
  const head = line().querySelector('.team-link-line__head');
  assert.deepEqual([...head.children].map((el) => el.className), ['team-link-line__info', 'team-link-line__actions']);
  assert.deepEqual([...head.querySelector('.team-link-line__info').children].map((el) => el.textContent), ['Linked to', 'jenny']);
  assert.equal(line().querySelector('.team-link-line__state .team-link-line__when').textContent, 'on this PC', 'timestamp sits on row 2 with no update time and no leading middot');
  const pair = act(h, 'link-update').parentElement;
  assert.deepEqual([...pair.querySelectorAll('button')].map((b) => b.dataset.projectAction), ['link-update', 'link-unlink', 'link-menu']);
  assert.equal(act(h, 'link-menu').querySelector('svg').getAttribute('fill'), 'currentColor');
  const css = loadCascade();
  assertDeclares(css, '.team-link-line__head', { 'flex-wrap': 'nowrap', 'align-items': 'center', 'justify-content': 'space-between' }, { at: null });
  assertDeclares(css, '.team-link-line__actions', { display: 'inline-flex', 'flex-wrap': 'nowrap', 'align-items': 'center', 'margin-inline-start': 'auto' }, { at: null });
  assertDeclares(css, '.team-link-line__actions .btn', { 'white-space': 'nowrap' });
  assertDeclares(css, '.team-link-line__actions .btn--icon svg', { fill: 'currentColor', display: 'block' });
  for (const at of ['@container teamview (max-width: 520px)', '@media (max-width: 520px)']) {
    assertDeclares(css, '.team-link-line__head', { 'flex-wrap': 'wrap' }, { at });
    assertDeclares(css, '.team-link-line__actions', { 'margin-inline-start': '0' }, { at });
  }
  assertDeclares(css, '.team-link-line', { margin: /^var\(--space-6\) 0 0$/ }, { sheet: 'styles/team-projects-transfer.css' });
  // The card's own fill, edge, radius and padding come from the primitive; the page sheet overrides none of them.
  assertDeclares(css, '.inv-recessed-card', { 'padding-block': 'var(--space-5)', 'padding-inline': 'var(--space-6)', border: '1px solid var(--border-strong)', 'border-radius': 'var(--radius-base)' });
  assert.deepEqual(css.rulesFor('.team-link-line').flatMap((rule) => rule.declarations.filter(([prop]) => ['padding', 'padding-block', 'padding-inline', 'border', 'border-radius', 'background'].includes(prop))), [], 'the page sheet leaves the card\u2019s fill, edge, radius and padding to the primitive');
  // A redraw keeps one card: the page is re-rendered while the link stays.
  projectRow(h, P1).click();
  await flush();
  assert.equal(cards().length, 1, 'no duplication after a redraw');
  assert.equal(line().querySelector('.team-link-line__path').getAttribute('title'), RAW);
  // Unlink leaves no card and no empty shell.
  act(h, 'link-unlink').click();
  await flush();
  assert.equal(line(), null);
  assert.equal(cards().length, 0, 'no card and no empty shell once unlinked');
});

test('linked folder: the update preview opens in a wide modal, expands disclosures, and closes on cancel, switch, and unlink', async (t) => {
  const link = { ok: true, linked: true, path: 'D:/Work/jenny', folder: 'jenny', leave_out: true, updated_at: Date.now() - 60_000 };
  const plan = { ok: true, started: false, token: 'c'.repeat(32), folder: 'jenny', path: 'D:/Work/jenny', add: 1, replace: 0, later: 0, team_changed: 0, conflict: 0, gone: 0, same: 90, protected_files: 0, bytes: 1, add_paths: ['src/a.js'] };
  const { h } = await openPage(P1, { answers: { projectLink: (p) => (p.project_id === P1 ? link : { ok: true, linked: false }), updatePlan: plan } });
  t.after(h.restore);
  await flush();
  const home = () => pageSection(h, 'home-actions');
  const line = () => home().querySelector('.team-link-line');
  const before = line().textContent;
  const openUpdate = async () => { act(h, 'link-update').click(); await flush(); };
  await openUpdate();
  const dialog = h.modal('[role="dialog"][aria-modal="true"].inv-step-modal--wide');
  assert.deepEqual([dialog?.parentElement.parentElement, home().querySelector('.team-import'), home().querySelectorAll('.inv-recessed-card').length], [doc(h).body, null, 1]);
  const details = dialog.querySelector('details.inv-disclosure');
  details.querySelector('summary').click();
  assert.deepEqual([details.open, details.querySelector('li').textContent], [true, 'src/a.js']);
  modalAct(h, 'cancel').click();
  await flush();
  assert.deepEqual([h.modal(), line().textContent, doc(h).activeElement], [null, before, act(h, 'link-update')]);
  await openUpdate();
  projectRow(h, P2).click();
  await flush();
  assert.equal(h.modal(), null, 'switching project disposes Home and closes the modal');
  projectRow(h, P1).click();
  await flush();
  await openUpdate();
  act(h, 'link-unlink').click();
  await flush();
  assert.deepEqual([h.modal(), line()], [null, null], 'unlinking closes the preview and removes the card');
});

// Gate 2026-12-12 (row 225): the done line said what is never copied but not the files .gitignore left out, which the preview counted.
test('import: the done line counts the files .gitignore left out, as the preview did; nothing when they are copied too or Git is absent', async (t) => {
  const TOKEN = 'c'.repeat(32);
  let plan;
  const side = (files, bytes) => ({ files, bytes, ok: true, more: null, parts: [{ name: 'src', files, bytes }] });
  const make = (extra) => ({ ok: true, started: false, token: TOKEN, folder: 'jenny', git: true, on: side(100, 1024), off: side(112, 2048), left_out: ['.git'], links_skipped: 0, unreadable: 0, ...extra });
  const { h, push } = await openPage(P1, { answers: { importPlan: () => plan, importStart: { ok: true, started: true, folder: 'jenny', files: 100, bytes: 1, left_out: ['.git'] } } });
  t.after(h.restore);
  const home = () => pageSection(h, 'home-actions');
  const done = async (files, left_out = ['.git']) => {
    push({ kind: 'transfer', direction: 'upload', project_id: P1, imported: true, folder: 'jenny', state: 'done', files, bytes: 1024, left_out });
    await flush();
    return text(home());
  };
  const start = async (switchOff) => {
    act(h, 'upload-menu').click();
    menuItems(h)[2].click();
    await flush();
    if (switchOff) for (const selector of ['.team-import__left button', '#teamImportLeaveOut']) { h.modal(selector).click(); await flush(); }
    modalAct(h, 'import-start').click();
    await flush();
  };
  plan = make({});
  await start(false);
  assert.match(await done(100), /Imported jenny \(100 files, 1 KB\)\. Left out: \.git, and 12 files your \.gitignore names\. These are never copied to a team\./);
  plan = make({ off: side(101, 2048) });
  await start(false);
  assert.match(await done(100), /Left out: \.git, and 1 file your \.gitignore names\./);
  plan = make({});
  await start(true);
  assert.doesNotMatch(await done(112), /gitignore/);
  plan = make({ git: false });
  await start(false);
  assert.doesNotMatch(await done(100), /gitignore/);
  plan = make({ left_out: [] });
  await start(false);
  assert.match(await done(100, []), /Left out: 12 files your \.gitignore names\./);
});
