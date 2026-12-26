'use strict';

// One project of the team (row 277, Wave 5): the ways into its tickets, boards, people and rules, its chats, and for an
// admin its name and deleting it. It reads the same list as the projects, so there is one answer for both.
const { el, button } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { card, cardRow, glyph, roundButton, subhead } = require('../remote-places');
const { watchHold } = require('../remote-hold');
const { createRunScreen, confirmSheet, actionRow, addNote, grey } = require('./run-parts');
const { openNameSheet } = require('./name-sheet');
const { createWriteAccess } = require('./team-room-access');
const { roleWords } = require('./team-people-view');
const { isAdmin, adminOnlyText } = require('./team-projects-view');
const { teamWords, readOnlyText } = require('./team-words');
const { projectRoomParams } = require('./team-view');

const untitled = (jt) => jt('remote.pwa.team.untitled', 'Team chat');

// Back from a chat comes back here, not to the Team list.
function openChat(screen, chat, here) {
  const { team_id: teamId } = screen.params();
  const canWrite = createWriteAccess(screen.state, teamId)();
  screen.nav.go('team-room', { ...projectRoomParams({ team_id: teamId, can_write: canWrite }, chat), backTo: here });
}

function chatSheet(screen, chat, canWrite) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const { team_id: teamId, project_id: projectId } = screen.params();
  const ids = { team_id: teamId, project_id: projectId, session_id: chat.session_id };
  const title = chat.title || untitled(jt);
  let sheet = null;
  const row = (key, iconName, label, onPick) => {
    const node = actionRow(doc, {
      iconName, label, key, onTap: () => { sheet.close(); onPick(); },
    });
    grey(node, !canWrite);
    return node;
  };
  const rename = jt('remote.pwa.manage.rename', 'Rename');
  sheet = openSheet(doc, screen.host(), {
    title,
    children: [
      card(doc, [
        row('rename-chat', 'pen', rename, () => openNameSheet(screen, {
          title: rename,
          label: jt('remote.pwa.approval.title', 'Title'),
          value: chat.title,
          send: (next, line) => screen.send('team.project.conversation.rename', { ...ids, title: next }, { line }),
        })),
        row('delete-chat', 'trash', jt('remote.pwa.manage.delete', 'Delete'), () => confirmSheet(screen, {
          title: jt('remote.pwa.manage.deleteTitle', 'Delete {title}?', { title }),
          note: jt('remote.pwa.teamwork.deleteChatNote', 'It is deleted for everyone.'),
          yes: jt('remote.pwa.manage.delete', 'Delete'),
          no: jt('remote.pwa.manage.keep', 'Keep it'),
          keys: ['confirm-delete', 'keep'],
          run: (line) => screen.send('team.project.conversation.delete', ids, { line }),
        })),
      ]),
      canWrite ? null : el(doc, 'p', { className: 'rp-hint', text: readOnlyText(jt) }),
    ].filter(Boolean),
  });
}

// Two controls on one line: the words open the chat, the other shows what can be done to it, as holding the words does.
function chatLine(doc, screen, chat, canWrite, here) {
  const { jt } = screen;
  const title = chat.title || untitled(jt);
  const open = button(doc, {
    plain: true,
    className: 'rp-sched__open rp-teamchat',
    dataset: { key: `chat:${chat.session_id}` },
    children: [glyph(doc, 'chat'), el(doc, 'span', { className: 'rp-set__t', text: title })],
  });
  const more = roundButton(doc, 'more', jt('remote.pwa.teamwork.chatMore', 'More for {title}', { title }), { key: `more:${chat.session_id}`, ariaHaspopup: 'dialog' });
  const wasHeld = watchHold(open, { onHold: () => chatSheet(screen, chat, canWrite) });
  open.addEventListener('click', () => { if (!wasHeld()) openChat(screen, chat, here); });
  more.addEventListener('click', () => chatSheet(screen, chat, canWrite));
  return el(doc, 'div', { className: 'rp-set' }, [open, more]);
}

function newChat(screen, here) {
  const { jt } = screen;
  const { team_id: teamId, project_id: projectId } = screen.params();
  let title = '';
  openNameSheet(screen, {
    title: jt('remote.pwa.chats.newChat', 'New chat'),
    label: jt('remote.pwa.approval.title', 'Title'),
    send: (next, line) => { title = next; return screen.send('team.project.conversation.create', { team_id: teamId, project_id: projectId, title }, { line }); },
    done: (answer) => openChat(screen, { project_id: projectId, session_id: answer.session_id, title }, here),
  });
}

function deleteProject(screen, name) {
  const { jt, nav } = screen;
  const { team_id: teamId, project_id: projectId } = screen.params();
  confirmSheet(screen, {
    title: jt('remote.pwa.manage.deleteTitle', 'Delete {title}?', { title: name }),
    note: jt('remote.pwa.teamwork.deleteProjectNote', 'Its chats, files, boards and tickets are deleted for everyone.'),
    yes: jt('remote.pwa.teamwork.deleteProject', 'Delete project'),
    no: jt('remote.pwa.manage.keep', 'Keep it'),
    keys: ['confirm-delete', 'keep'],
    run: (line) => screen.send('team.project.delete', { team_id: teamId, project_id: projectId }, { line }),
    done: () => nav.go('team-projects', { team_id: teamId }),
  });
}

function adminRows(doc, screen, name, admin) {
  const { jt } = screen;
  const { team_id: teamId, project_id: projectId } = screen.params();
  const rename = jt('remote.pwa.manage.rename', 'Rename');
  const rows = [
    actionRow(doc, {
      iconName: 'pen',
      label: rename,
      key: 'rename-project',
      onTap: () => openNameSheet(screen, {
        title: rename,
        value: name,
        send: (next, line) => screen.send('team.project.rename', { team_id: teamId, project_id: projectId, name: next }, { line }),
      }),
    }),
    actionRow(doc, {
      iconName: 'trash', label: jt('remote.pwa.teamwork.deleteProject', 'Delete project'), key: 'delete-project', onTap: () => deleteProject(screen, name),
    }),
  ];
  for (const row of rows) grey(row, !admin);
  return [card(doc, rows), admin ? null : el(doc, 'p', { className: 'rp-hint', text: adminOnlyText(jt) })];
}

function draw(doc, data, screen) {
  const { jt, nav } = screen;
  const params = screen.params();
  const { team_id: teamId, project_id: projectId } = params;
  const project = data.projects.find((row) => row.project_id === projectId);
  if (!project) return [el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.teamwork.projectGone', 'This project is not there any more.') })];
  const { name, role } = project;
  // The name and the role may have changed since the screen was opened.
  nav.setHeader({ title: name, sub: roleWords(role, jt) });
  const here = { route: 'team-project', params: { ...params, name, role } };
  const writer = createWriteAccess(screen.state, teamId)();
  const canWrite = writer && role !== 'reader';
  const ids = { team_id: teamId, project_id: projectId, name };
  const ways = [
    ['team-tickets', 'ticket', jt('remote.pwa.teamwork.tickets', 'Tickets'), { can_write: canWrite }],
    ['boards', 'board', jt('remote.pwa.places.boards', 'Boards'), { can_write: canWrite }],
    ['team-project-people', 'team', jt('remote.pwa.teamwork.people', 'People'), { role }],
    ['team-rules', 'shield', jt('remote.pwa.chat.mayDoTitle', 'What Jenny may do'), { role }],
  ].map(([route, iconName, label, more]) => {
    const row = cardRow(doc, { iconName, label, data: { key: route } });
    row.addEventListener('click', () => nav.go(route, { ...ids, ...more, backTo: here }));
    return row;
  });
  const chats = data.conversations.filter((chat) => chat.project_id === projectId);
  const add = actionRow(doc, {
    iconName: 'plus', label: jt('remote.pwa.chats.newChat', 'New chat'), key: 'new-chat', onTap: () => newChat(screen, here),
  });
  if (!canWrite) addNote(doc, add, readOnlyText(jt));
  grey(add, !canWrite);
  return [
    card(doc, ways),
    subhead(doc, jt('remote.pwa.settings.openChats', 'Chats')),
    chats.length ? null : el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.teamwork.noChats', 'No chats here yet.') }),
    card(doc, [...chats.map((chat) => chatLine(doc, screen, chat, canWrite, here)), add]),
    ...adminRows(doc, screen, name, isAdmin(role)),
  ];
}

const createTeamProjectView = createRunScreen({
  operation: 'team.projects.list',
  draw,
  wordsOf: teamWords,
  paramsOf: ({ team_id }) => ({ team_id }),
  headerOf: (params, jt) => ({ title: params.name, sub: roleWords(params.role, jt) }),
});

module.exports = { createTeamProjectView };
