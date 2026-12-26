'use strict';

// Running a team from the phone with Full control (row 277, Wave 5, G22 and G23): the Team list's card and New message,
// the team's people, its projects, one project, who is in it and what Jenny may do there.
// new-test-file: five new screens with their own fake transport; remote-pwa-team.test.js is past 600 lines with them.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createRemoteState } = require('../../renderer/remote/remote-state');
const { createTeamView } = require('../../renderer/remote/views/team-view');
const { createTeamPeopleView } = require('../../renderer/remote/views/team-people-view');
const { createTeamProjectsView } = require('../../renderer/remote/views/team-projects-view');
const { createTeamProjectView } = require('../../renderer/remote/views/team-project-view');
const { createTeamProjectPeopleView } = require('../../renderer/remote/views/team-project-people-view');
const { createTeamRulesView } = require('../../renderer/remote/views/team-rules-view');

const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refusal = (reason, detail) => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };
const copy = (value) => JSON.parse(JSON.stringify(value));

const TEAM = 'team_crew';
const PROJECT = 'project_p1';
const IN_TEAM = { team_id: TEAM };
const IN_PROJECT = { team_id: TEAM, project_id: PROJECT };
const TEAM_ROW = { team_id: TEAM, name: 'Crew', state: 'online', role: 'owner', can_write: true, member_id: 'member_me' };
const READ_ROW = { ...TEAM_ROW, role: 'read_only', can_write: false };
const person = (member_id, name, over = {}) => ({ member_id, name, role: 'member', state: 'active', me: false, ...over });

const CHANNELS = {
  channels: [], dms: [],
  members: [['member_me', 'Me'], ['member_ana', 'Ana'], ['member_bo', '<b>Bo</b>']].map(([member_id, display_name]) => ({ member_id, display_name })),
};
const PROJECTS = {
  projects: [{ project_id: PROJECT, name: 'Apollo', role: 'admin' }, { project_id: 'project_p2', name: '<img src=x>', role: 'reader' }],
  conversations: [
    { session_id: 'sess_one', project_id: PROJECT, title: 'Plan the launch' },
    { session_id: 'sess_two', project_id: PROJECT, title: '<i>Idle</i>' },
  ],
};

// Mounts a real view in a page of its own. `answers` are the fake PC's reads; `handlers` take over one operation.
async function open(t, createView, params, { team = TEAM_ROW, full = 'on', answers = {}, handlers = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ teams: [team], full: full ? { state: full } : null });
  const listed = copy({ 'team.channels.list': CHANNELS, 'team.projects.list': PROJECTS, ...answers });
  const calls = [];
  const transport = {
    async command(operation, sent) {
      calls.push({ operation, params: sent });
      if (handlers[operation]) return handlers[operation](sent, listed);
      return listed[operation] ? copy(listed[operation]) : { done: true };
    },
  };
  const gone = [];
  let header = {};
  const nav = { go: (route, given) => gone.push([route, given]), back: () => gone.push(['back']), setHeader: (next) => { header = next; } };
  const view = createView({ state, transport, nav, jt });
  view.mount(doc.getElementById('host'), params);
  t.after(() => view.unmount());
  await settle();
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => all('[data-key]').find((node) => node.getAttribute('data-key') === name);
  const tap = async (name) => {
    const node = key(name);
    assert.ok(node, `a control ${name}`);
    node.click();
    await settle();
  };
  const sheet = () => q('[data-role="sheet"]');
  const close = () => q('[data-action="sheet-close"]').click();
  // Every command that is not one of the screen's reads.
  const writes = () => calls.filter((call) => !/(\.list|\.members)$/.test(call.operation)).map((call) => [call.operation, call.params]);
  const reads = (operation) => calls.filter((call) => call.operation === operation).length;
  const type = (value) => {
    const input = sheet().querySelector('.inv-text-field-control');
    input.value = value;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return input;
  };
  const status = () => sheet().querySelector('[role="status"]').textContent;
  const texts = (selector) => all(selector).map((node) => node.textContent);
  return { doc, dom, state, view, q, all, key, tap, sheet, close, writes, reads, type, status, texts, gone, listed, header: () => header };
}

// ---- the Team list ----

test('without Full control the Team list has no card and no New message; turning it on brings both', async (t) => {
  const page = await open(t, createTeamView, {}, { full: 'off' });
  assert.equal(page.key('team-tickets'), undefined);
  assert.equal(page.key('new-message'), undefined);
  assert.deepEqual(page.texts('.rp-heading'), ['Project chats']);
  page.state.set({ full: { state: 'on' } });
  await settle();
  assert.deepEqual(page.texts('.rp-heading'), ['Project chats', 'Direct messages']);
  assert.ok(page.key('new-message'));
  assert.deepEqual(page.writes(), []);
});

test('with Full control the card opens tickets, projects and people, with no way back of its own', async (t) => {
  const page = await open(t, createTeamView, {});
  for (const name of ['team-tickets', 'team-projects', 'team-people']) await page.tap(name);
  assert.deepEqual(page.gone, [['team-tickets', IN_TEAM], ['team-projects', IN_TEAM], ['team-people', IN_TEAM]]);
  assert.deepEqual([...page.key('team-tickets').parentElement.querySelectorAll('.rp-set__t')].map((node) => node.textContent), ['Tickets', 'Projects', 'People']);
});

test('New message: the others only, at most seven, a refusal keeps the picks, one Start, then the room', async (t) => {
  let answer = refuse('not_reachable', 'team_error');
  const members = [...CHANNELS.members, ...Array.from({ length: 6 }, (_, i) => ({ member_id: `member_x${i}`, display_name: `X${i}` }))];
  const page = await open(t, createTeamView, {}, { answers: { 'team.channels.list': { ...CHANNELS, members } }, handlers: { 'team.dm.open': () => answer() } });
  await page.tap('new-message');
  const rows = () => page.all('[data-role="sheet"] .rp-opt');
  assert.equal(rows().length, 8);
  assert.equal(page.key('pick:member_me'), undefined);
  assert.equal(page.sheet().querySelector('b'), null);
  assert.equal(page.key('start-message').disabled, true);
  for (const id of ['member_ana', 'member_bo', 'member_x0', 'member_x1', 'member_x2', 'member_x3', 'member_x4']) await page.tap(`pick:${id}`);
  assert.equal(page.key('pick:member_x5').disabled, true);
  assert.match(page.sheet().textContent, /Pick up to seven people\./);
  for (const id of ['member_x0', 'member_x1', 'member_x2', 'member_x3', 'member_x4']) await page.tap(`pick:${id}`);
  assert.equal(page.key('pick:member_x5').disabled, false);
  await page.tap('start-message');
  assert.equal(page.status(), 'Your PC could not do that. Try again.');
  assert.equal(page.key('pick:member_ana').getAttribute('aria-pressed'), 'true');

  let done;
  answer = () => new Promise((resolve) => { done = resolve; });
  const start = page.key('start-message');
  start.click();
  start.click();
  await settle();
  const sent = { team_id: TEAM, member_ids: ['member_ana', 'member_bo'] };
  assert.deepEqual(page.writes(), [['team.dm.open', sent], ['team.dm.open', sent]]);
  done({ channel_id: 'chan_dm_1' });
  await settle();
  assert.equal(page.sheet(), null);
  assert.deepEqual(page.gone, [['team-room', { team_id: TEAM, can_write: true, kind: 'dm', channel_id: 'chan_dm_1', name: 'Ana, <b>Bo</b>' }]]);
});

test('New message is greyed for a read-only member, and a closed sheet opens no room', async (t) => {
  const read = await open(t, createTeamView, {}, { team: READ_ROW });
  assert.equal(read.key('new-message').disabled, true);
  assert.match(read.key('new-message').textContent, /You can read here, not write\./);

  let done;
  const page = await open(t, createTeamView, {}, { handlers: { 'team.dm.open': () => new Promise((resolve) => { done = resolve; }) } });
  await page.tap('new-message');
  await page.tap('pick:member_ana');
  await page.tap('start-message');
  page.close();
  done({ channel_id: 'chan_dm_1' });
  await settle();
  assert.deepEqual(page.gone, []);
});

// ---- people ----

const MEMBERS = {
  can_manage: true,
  members: [
    person('member_me', 'Me', { role: 'owner', me: true }),
    person('member_ana', 'Ana'),
    person('member_new', '<b>New</b>', { state: 'pending' }),
  ],
  invites: [{ invite_id: 'invite_1', role: 'read_only', created_at: 1, expires_at: Date.UTC(2026, 10, 3, 12) }],
};
const people = (t, more = {}) => open(t, createTeamPeopleView, IN_TEAM, { answers: { 'team.members.list': MEMBERS }, ...more });
const lineWords = (row) => [row.querySelector('.rp-set__t').childNodes[0].textContent, row.querySelector('.rp-set__v')?.textContent || ''];

test('people: waiting first, roles in words, the owner and yourself open nothing, invites and no invite from here', async (t) => {
  const page = await people(t);
  assert.equal(page.header().title, 'People');
  assert.deepEqual(page.texts('.rp-subhead'), ['Waiting to join', 'Everyone', 'Invites']);
  assert.deepEqual(page.all('.rp-card:not(:last-of-type) .rp-set').slice(0, 3).map(lineWords), [['<b>New</b>', 'Can write'], ['Me · You', 'Owner'], ['Ana', 'Can write']]);
  assert.equal(page.q('.rp-set b'), null);
  assert.equal(page.key('person:member_me'), undefined);
  assert.equal(page.key('person:member_ana').tagName, 'BUTTON');
  assert.match(page.doc.body.textContent, /Can read.*Works until .*3.*Invite someone.*An invite is a key, so you make it on your PC\./);
  assert.equal(page.key('invite-someone').disabled, true);
});

test('people: Let in takes the answered list without reading again; Turn away is asked once', async (t) => {
  let answer = refuse('invalid_request', 'member_limit');
  const page = await people(t, { handlers: { 'team.member.admit': (sent, listed) => answer(listed), 'team.member.remove': (sent, listed) => listed['team.members.list'] } });
  await page.tap('person:member_new');
  await page.tap('admit');
  assert.equal(page.status(), 'The team is full.');
  let done;
  answer = () => new Promise((resolve) => { done = resolve; });
  const admit = page.key('admit');
  admit.click();
  admit.click();
  await settle();
  const sent = { team_id: TEAM, member_id: 'member_new' };
  assert.deepEqual(page.writes(), [['team.member.admit', sent], ['team.member.admit', sent]]);
  done({ ...MEMBERS, members: [...MEMBERS.members.slice(0, 2), person('member_new', 'Newt')] });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(page.reads('team.members.list'), 1);
  assert.match(page.doc.body.textContent, /Newt/);
  assert.doesNotMatch(page.doc.body.textContent, /Waiting to join/);

  const other = await people(t);
  await other.tap('person:member_new');
  await other.tap('turn-away');
  assert.equal(other.sheet().querySelector('h2').textContent, 'Turn <b>New</b> away?');
  assert.deepEqual(other.writes(), []);
  await other.tap('confirm-remove');
  assert.deepEqual(other.writes(), [['team.member.remove', sent]]);
});

test('people: a role is one tap, the one in use sends nothing, Remove says it is at once', async (t) => {
  let answer = refuse('desktop_only', 'full_off');
  const page = await people(t, { handlers: { 'team.member.set_role': () => answer() } });
  await page.tap('person:member_ana');
  assert.deepEqual(page.all('[data-role="sheet"] .rp-opt').map((row) => [row.textContent, row.getAttribute('aria-pressed')]), [['Can write', 'true'], ['Can read', 'false']]);
  await page.tap('role:member');
  assert.equal(page.sheet(), null);
  assert.deepEqual(page.writes(), []);
  await page.tap('person:member_ana');
  await page.tap('role:read_only');
  assert.equal(page.status(), 'Needs Full control, which you turn on at your PC.');
  answer = () => MEMBERS;
  await page.tap('role:read_only');
  assert.equal(page.sheet(), null);
  await page.tap('person:member_ana');
  await page.tap('remove');
  assert.equal(page.sheet().querySelector('h2').textContent, 'Remove Ana?');
  assert.match(page.sheet().textContent, /They lose access to the team at once\./);
  await page.tap('keep');
  await page.tap('person:member_ana');
  await page.tap('remove');
  await page.tap('confirm-remove');
  const sent = { team_id: TEAM, member_id: 'member_ana', role: 'read_only' };
  assert.deepEqual(page.writes(), [['team.member.set_role', sent], ['team.member.set_role', sent], ['team.member.remove', { team_id: TEAM, member_id: 'member_ana' }]]);
});

test('people: an invite is cancelled after asking, and without the right there are names and one hint', async (t) => {
  const page = await people(t, { handlers: { 'team.invite.cancel': () => ({ ...MEMBERS, invites: [] }) } });
  await page.tap('cancel:invite_1');
  assert.deepEqual(page.writes(), []);
  await page.tap('confirm-cancel');
  assert.deepEqual(page.writes(), [['team.invite.cancel', { team_id: TEAM, invite_id: 'invite_1' }]]);
  assert.match(page.doc.body.textContent, /No open invites\./);

  const plain = await people(t, { answers: { 'team.members.list': { ...MEMBERS, can_manage: false, invites: [] } } });
  assert.deepEqual(plain.all('button.rp-set'), []);
  assert.deepEqual(plain.all('.rp-set__v'), []);
  assert.deepEqual(plain.texts('.rp-hint'), ['Only the team’s owner can change this.']);
  assert.doesNotMatch(plain.doc.body.textContent, /Invite/);
});

// ---- projects ----

test('projects: each with the number of its chats, and a new one opens as its admin', async (t) => {
  let answer = refuse('invalid_request', 'project_exists');
  const page = await open(t, createTeamProjectsView, IN_TEAM, { handlers: { 'team.project.create': () => answer() } });
  assert.deepEqual(page.all('.rp-set').map(lineWords), [['Apollo', '2'], ['<img src=x>', '0']]);
  assert.equal(page.q('.rp-set img'), null);
  await page.tap(`project:${PROJECT}`);
  const back = { route: 'team-projects', params: IN_TEAM };
  assert.deepEqual(page.gone, [['team-project', { ...IN_PROJECT, name: 'Apollo', role: 'admin', backTo: back }]]);
  const plus = page.header().trailing;
  assert.equal(plus.getAttribute('aria-label'), 'New project');
  plus.click();
  const input = page.type(' Hermes ');
  assert.equal(input.getAttribute('maxlength'), '80');
  await page.tap('save');
  assert.equal(page.status(), 'There is already a project with that name.');
  assert.equal(input.value, ' Hermes ');
  let done;
  answer = () => new Promise((resolve) => { done = resolve; });
  page.key('save').click();
  page.key('save').click();
  await settle();
  assert.deepEqual(page.writes(), Array(2).fill(['team.project.create', { team_id: TEAM, name: 'Hermes' }]));
  done({ project_id: 'project_p9' });
  await settle();
  assert.equal(page.sheet(), null);
  assert.deepEqual(page.gone[1], ['team-project', { team_id: TEAM, project_id: 'project_p9', name: 'Hermes', role: 'admin', backTo: back }]);
});

test('projects: a read-only member’s New project is greyed with the reason, and none is one quiet line', async (t) => {
  const page = await open(t, createTeamProjectsView, IN_TEAM, { team: READ_ROW, answers: { 'team.projects.list': { projects: [], conversations: [] } } });
  assert.equal(page.header().trailing.disabled, true);
  assert.match(page.doc.body.textContent, /The team has no projects yet\..*You can read here, not write\./);
});

// ---- one project ----

const BACK = { route: 'team-projects', params: IN_TEAM };
const PARAMS = { ...IN_PROJECT, name: 'Apollo', role: 'admin', backTo: BACK };
const HERE = { route: 'team-project', params: PARAMS };
const room = (session_id, name, can_write = true) => ({ team_id: TEAM, can_write, kind: 'project', project_id: PROJECT, session_id, name, backTo: HERE });

test('a project: the card, its chats and New chat, with the params each screen needs', async (t) => {
  let answer = refuse('invalid_request', 'conversation_limit');
  const page = await open(t, createTeamProjectView, PARAMS, { handlers: { 'team.project.conversation.create': () => answer() } });
  assert.deepEqual([page.header().title, page.header().sub], ['Apollo', 'Admin']);
  for (const name of ['team-tickets', 'boards', 'team-project-people', 'team-rules', 'chat:sess_one']) await page.tap(name);
  assert.deepEqual(page.gone, [
    ['team-tickets', { ...IN_PROJECT, name: 'Apollo', can_write: true, backTo: HERE }],
    ['boards', { ...IN_PROJECT, name: 'Apollo', can_write: true, backTo: HERE }],
    ['team-project-people', { ...IN_PROJECT, name: 'Apollo', role: 'admin', backTo: HERE }],
    ['team-rules', { ...IN_PROJECT, name: 'Apollo', role: 'admin', backTo: HERE }],
    ['team-room', room('sess_one', 'Plan the launch')],
  ]);
  assert.equal(page.key('chat:sess_two').textContent, '<i>Idle</i>');
  assert.equal(page.q('.rp-set i'), null);
  await page.tap('new-chat');
  page.type('Retro');
  await page.tap('save');
  assert.equal(page.status(), 'This project cannot hold more chats.');
  answer = () => ({ session_id: 'sess_new' });
  await page.tap('save');
  assert.equal(page.sheet(), null);
  assert.deepEqual(page.writes(), Array(2).fill(['team.project.conversation.create', { ...IN_PROJECT, title: 'Retro' }]));
  assert.deepEqual(page.gone.at(-1), ['team-room', room('sess_new', 'Retro')]);
});

test('a project: a held chat or its More button renames and deletes it, asked once', async (t) => {
  const page = await open(t, createTeamProjectView, PARAMS);
  page.key('chat:sess_one').dispatchEvent(new page.dom.window.Event('contextmenu', { bubbles: true, cancelable: true }));
  await settle();
  assert.equal(page.sheet().querySelector('h2').textContent, 'Plan the launch');
  page.key('chat:sess_one').click();
  assert.deepEqual(page.gone, [], 'the tap that ends a hold opens nothing');
  await page.tap('rename-chat');
  page.type('Launch plan');
  await page.tap('save');
  await page.tap('more:sess_two');
  await page.tap('delete-chat');
  assert.match(page.sheet().textContent, /It is deleted for everyone\./);
  await page.tap('confirm-delete');
  assert.deepEqual(page.writes(), [
    ['team.project.conversation.rename', { ...IN_PROJECT, session_id: 'sess_one', title: 'Launch plan' }],
    ['team.project.conversation.delete', { ...IN_PROJECT, session_id: 'sess_two' }],
  ]);
});

test('a project: an admin renames it and deletes it, naming what goes, then is back at the projects', async (t) => {
  const page = await open(t, createTeamProjectView, PARAMS, { handlers: {
    'team.project.rename': (sent, listed) => { listed['team.projects.list'].projects[0].name = sent.name; return { done: true }; },
  } });
  await page.tap('rename-project');
  page.type('Artemis');
  await page.tap('save');
  assert.equal(page.header().title, 'Artemis');
  await page.tap('delete-project');
  assert.match(page.sheet().textContent, /Its chats, files, boards and tickets are deleted for everyone\./);
  await page.tap('confirm-delete');
  assert.deepEqual(page.writes(), [['team.project.rename', { ...IN_PROJECT, name: 'Artemis' }], ['team.project.delete', IN_PROJECT]]);
  assert.deepEqual(page.gone, [['team-projects', IN_TEAM]]);
});

test('a project: a reader and a read-only member change nothing and are told why', async (t) => {
  const answers = { 'team.projects.list': { ...PROJECTS, projects: [{ project_id: PROJECT, name: 'Apollo', role: 'reader' }] } };
  const page = await open(t, createTeamProjectView, { ...PARAMS, role: 'reader' }, { answers });
  assert.equal(page.header().sub, 'Can read');
  assert.deepEqual(['new-chat', 'rename-project', 'delete-project'].map((name) => page.key(name).disabled), [true, true, true]);
  assert.match(page.doc.body.textContent, /Only an admin of the project can change this\./);
  await page.tap('more:sess_one');
  assert.deepEqual([page.key('rename-chat').disabled, page.key('delete-chat').disabled], [true, true]);
  assert.match(page.sheet().textContent, /You can read here, not write\./);
  page.close();
  await page.tap('boards');
  assert.equal(page.gone[0][1].can_write, false);

  const read = await open(t, createTeamProjectView, PARAMS, { team: READ_ROW });
  await read.tap('team-tickets');
  await read.tap('chat:sess_one');
  assert.deepEqual([read.gone[0][1].can_write, read.gone[1][1].can_write], [false, false]);
  assert.equal(read.key('new-chat').disabled, true);
});

// ---- who is in a project ----

const inProject = (member_id, name, role, over = {}) => ({ member_id, name, role, me: false, read_only: false, ...over });
const IN = { members: [inProject('member_out', 'Out', 'none'), inProject('member_me', 'Me', 'admin', { me: true }), inProject('member_ro', '<b>Ro</b>', 'reader', { read_only: true })] };
const projectPeople = (t, params = PARAMS, more = {}) => open(t, createTeamProjectPeopleView, params, { answers: { 'team.project.members': IN }, ...more });

test('project people: those in it first; a choice sends once; leaving is asked once', async (t) => {
  let answer = refuse('invalid_request', 'project_last_admin');
  const page = await projectPeople(t, PARAMS, { handlers: { 'team.project.member_set': () => answer() } });
  assert.deepEqual([page.header().title, page.header().sub], ['People', 'Apollo']);
  assert.deepEqual(page.all('button.rp-set').map(lineWords), [['Me · You', 'Admin'], ['<b>Ro</b>', 'Can read'], ['Out', '']]);
  assert.deepEqual(page.texts('.rp-subhead'), ['Not in this project']);
  await page.tap('person:member_ro');
  assert.deepEqual(page.all('[data-role="sheet"] .rp-opt').map((row) => [row.querySelector('.rp-opt__t').childNodes[0].textContent, row.disabled]), [
    ['Admin', true], ['Can write', true], ['Can read', false], ['Not in this project', false],
  ]);
  assert.match(page.sheet().textContent, /Can only read in this team\./);
  await page.tap('set:none');
  assert.equal(page.sheet().querySelector('h2').textContent, 'Take <b>Ro</b> out of this project?');
  assert.deepEqual(page.writes(), []);
  await page.tap('confirm-out');
  assert.equal(page.status(), 'The project needs at least one admin.');
  page.close();

  await page.tap('person:member_out');
  answer = () => ({ members: [inProject('member_out', 'Out', 'writer')] });
  const write = page.key('set:writer');
  write.click();
  write.click();
  await settle();
  assert.deepEqual(page.writes(), [
    ['team.project.member_set', { ...IN_PROJECT, member_id: 'member_ro', role: 'none' }],
    ['team.project.member_set', { ...IN_PROJECT, member_id: 'member_out', role: 'writer' }],
  ]);
  assert.equal(page.sheet(), null);
  assert.equal(page.reads('team.project.members'), 1);
  assert.deepEqual(page.all('button.rp-set').map(lineWords), [['Out', 'Can write']]);
});

test('project people: for anyone but an admin the rows open nothing and say why', async (t) => {
  const page = await projectPeople(t, { ...PARAMS, role: 'writer' });
  assert.ok(page.all('button.rp-set').every((row) => row.disabled));
  assert.deepEqual(page.texts('.rp-hint'), ['Only an admin of the project can change this.']);

  const stepped = await projectPeople(t, PARAMS, { handlers: {
    'team.project.member_set': () => ({ members: [inProject('member_me', 'Me', 'writer', { me: true })] }),
  } });
  await stepped.tap('person:member_me');
  await stepped.tap('set:writer');
  assert.equal(stepped.key('person:member_me').disabled, true);
});

// ---- what Jenny may do ----

const RULES = {
  paused: '',
  rules: [
    { rule: 1, tool: 'edit_file', folder: '', set_by: 'Ana', uses: 3, last_used_at: 5, waiting: false },
    { rule: 2, tool: 'write_file', folder: '<b>docs</b>', set_by: '', uses: 0, last_used_at: 0, waiting: true },
  ],
  requests: [{ request: 7, tool: 'write_file', asked_by: 'Bo', asked_at: 5 }],
};
const rules = (t, params = PARAMS, more = {}) => open(t, createTeamRulesView, params, { answers: { 'team.project.rules.list': RULES }, ...more });

test('rules: the hint, what was asked for and each rule in words', async (t) => {
  const page = await rules(t);
  assert.deepEqual([page.header().title, page.header().sub], ['What Jenny may do', 'Apollo']);
  assert.equal(page.texts('.rp-hint')[0], 'She does these without asking. Everything else still asks.');
  assert.deepEqual(page.texts('.rp-subhead'), ['Asked for', 'Allowed']);
  assert.deepEqual(page.all('.rp-set__note').map((node) => node.textContent), [
    'Anywhere in the project · set by Ana · used 3 times', '<b>docs</b> · not used yet · Waits for an admin on the PC',
  ]);
  assert.equal(page.q('.rp-set b'), null);

  const paused = await rules(t, PARAMS, { answers: { 'team.project.rules.list': { ...RULES, rules: [], paused: 'second_eyes' } } });
  assert.match(paused.doc.body.textContent, /Paused while Second Eyes is on.*Nothing is allowed without asking yet\./);
  assert.doesNotMatch(paused.doc.body.textContent, /She does these without asking/);
  assert.equal(paused.q('[data-key="add-rule"]').disabled, true);
  paused.q('[data-key="request:7"]').click();
  assert.equal(paused.q('[data-key="allow"]').disabled, true);
});

test('rules: Allow, or Decline only with a reason that survives a refusal', async (t) => {
  let answer = refuse('invalid_request', 'rules_full');
  const page = await rules(t, PARAMS, { handlers: { 'team.project.rules.answer': () => answer() } });
  await page.tap('request:7');
  assert.match(page.sheet().textContent, /Bo asked for: Make new files/);
  assert.equal(page.key('decline').disabled, true);
  const input = page.type('  ');
  assert.equal(page.key('decline').disabled, true);
  assert.equal(input.getAttribute('maxlength'), '200');
  page.type(' Too wide ');
  await page.tap('decline');
  assert.equal(page.status(), 'This project cannot hold more of these.');
  assert.equal(input.value, ' Too wide ');
  answer = () => ({ ...RULES, requests: [] });
  const allow = page.key('allow');
  allow.click();
  allow.click();
  await settle();
  assert.deepEqual(page.writes(), [
    ['team.project.rules.answer', { ...IN_PROJECT, request: 7, allow: false, reason: 'Too wide' }],
    ['team.project.rules.answer', { ...IN_PROJECT, request: 7, allow: true }],
  ]);
  assert.equal(page.sheet(), null);
  assert.equal(page.key('request:7'), undefined);
});

test('rules: Remove is asked once; Add sends a folder with forward slashes, or null for the whole project', async (t) => {
  let answer = () => RULES;
  const page = await rules(t, PARAMS, { handlers: { 'team.project.rules.add': () => answer(), 'team.project.rules.remove': () => RULES } });
  await page.tap('remove:1');
  assert.deepEqual(page.writes(), []);
  await page.tap('confirm-remove');
  await page.tap('add-rule');
  assert.equal(page.key('add').disabled, true);
  await page.tap('tool:write_file');
  await page.tap('add');
  await page.tap('add-rule');
  await page.tap('tool:edit_file');
  page.type(' src\\app ');
  answer = refuse('invalid_request', 'rule_folder_invalid');
  await page.tap('add');
  assert.equal(page.status(), 'That is not a folder of the project.');
  assert.equal(page.sheet().querySelector('.inv-text-field-control').value, ' src\\app ');
  assert.deepEqual(page.writes(), [
    ['team.project.rules.remove', { ...IN_PROJECT, rule: 1 }],
    ['team.project.rules.add', { ...IN_PROJECT, tool: 'write_file', folder: null }],
    ['team.project.rules.add', { ...IN_PROJECT, tool: 'edit_file', folder: 'src/app' }],
  ]);
  assert.equal(page.reads('team.project.rules.list'), 1);
});

test('rules: for anyone but an admin everything is there and every change is greyed', async (t) => {
  const page = await rules(t, { ...PARAMS, role: 'writer' });
  assert.deepEqual(['request:7', 'remove:1', 'remove:2', 'add-rule'].map((name) => page.key(name).disabled), [true, true, true, true]);
  assert.match(page.doc.body.textContent, /Only an admin of the project can change this\./);
  assert.match(page.doc.body.textContent, /set by Ana/);
});
