'use strict';

// Every project's files on a phone with Full control (row 277, Wave 4): the projects, each opening its folders.
const { el } = require('../remote-dom');
const { card, cardRow } = require('../remote-places');
const { createRunScreen, addNote, grey } = require('./run-parts');

// Why a project's folders do not open, or ''.
function closedReason(project, jt) {
  if (!project.path) return jt('remote.pwa.projects.noFolder', 'No folder');
  return project.folder_exists === false ? jt('remote.pwa.files.folderLost', 'Your PC cannot find its folder') : '';
}

function draw(doc, data, screen) {
  const { jt, nav } = screen;
  const projects = data.projects.filter((project) => !project.general);
  const rows = projects.map((project) => {
    const { project_id: id, name } = project;
    const row = cardRow(doc, { iconName: 'folder', label: name, data: { key: `project:${id}` } });
    const reason = closedReason(project, jt);
    if (reason) {
      addNote(doc, row, reason);
      grey(row, true);
    } else {
      row.addEventListener('click', () => nav.go('files', {
        project_id: id, name, tab: 'all', backTo: { route: 'project-files', params: {} },
      }));
    }
    return row;
  });
  const none = projects.every((project) => !project.path);
  return [
    rows.length ? card(doc, rows) : null,
    none ? el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.files.noProjects', 'No project has a folder yet. Add one under Settings, Projects.') }) : null,
  ];
}

const createProjectFilesView = createRunScreen({
  operation: 'projects.list', draw, headerOf: (_params, jt) => ({ title: jt('remote.pwa.files.title', 'Files') }),
});

module.exports = { createProjectFilesView };
