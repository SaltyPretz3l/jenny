'use strict';

// The team's projects (row 277, Wave 5) and a new one, with what the screens of one project share: who may change it.
const { el } = require('../remote-dom');
const { card, cardRow, roundButton } = require('../remote-places');
const { createRunScreen } = require('./run-parts');
const { openNameSheet } = require('./name-sheet');
const { createWriteAccess } = require('./team-room-access');
const { teamWords, readOnlyText } = require('./team-words');

const isAdmin = (role) => role === 'admin' || role === 'owner';
const adminOnlyText = (jt) => jt('remote.pwa.teamwork.adminOnly', 'Only an admin of the project can change this.');

function newProject(screen) {
  const { jt, nav } = screen;
  const { team_id: teamId } = screen.params();
  let name = '';
  openNameSheet(screen, {
    title: jt('remote.pwa.projects.new', 'New project'),
    send: (next, line) => { name = next; return screen.send('team.project.create', { team_id: teamId, name }, { line }); },
    // Whoever makes a project is its admin.
    done: (answer) => nav.go('team-project', {
      team_id: teamId, project_id: answer.project_id, name, role: 'admin', backTo: { route: 'team-projects', params: { team_id: teamId } },
    }),
  });
}

function draw(doc, data, screen) {
  const { jt, nav } = screen;
  const { team_id: teamId } = screen.params();
  const canWrite = createWriteAccess(screen.state, teamId)();
  const add = roundButton(doc, 'plus', jt('remote.pwa.projects.new', 'New project'), {
    key: 'new-project', disabled: !canWrite, ariaDescription: canWrite ? '' : readOnlyText(jt),
  });
  add.addEventListener('click', () => newProject(screen));
  nav.setHeader({ title: jt('remote.pwa.run.projects', 'Projects'), trailing: add });
  const rows = data.projects.map((project) => {
    const chats = data.conversations.filter((chat) => chat.project_id === project.project_id).length;
    const row = cardRow(doc, {
      iconName: 'folder', label: project.name, value: String(chats), data: { key: `project:${project.project_id}` },
    });
    row.addEventListener('click', () => nav.go('team-project', {
      team_id: teamId, project_id: project.project_id, name: project.name, role: project.role, backTo: { route: 'team-projects', params: { team_id: teamId } },
    }));
    return row;
  });
  return [
    rows.length ? card(doc, rows) : el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.teamwork.noProjects', 'The team has no projects yet.') }),
    canWrite ? null : el(doc, 'p', { className: 'rp-hint', text: readOnlyText(jt) }),
  ];
}

const createTeamProjectsView = createRunScreen({
  operation: 'team.projects.list',
  draw,
  wordsOf: teamWords,
  paramsOf: ({ team_id }) => ({ team_id }),
  headerOf: (_params, jt) => ({ title: jt('remote.pwa.run.projects', 'Projects') }),
});

module.exports = { createTeamProjectsView, isAdmin, adminOnlyText };
