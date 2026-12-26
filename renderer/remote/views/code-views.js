'use strict';

// The screens for a project's files and code (row 277, Wave 4), and the way to them from the places of the page. Reading a
// chat's own files (`files`, `file`, `change`) is older and any paired phone has it; app.js names those.
const { createProjectFilesView } = require('./project-files-view');
const { createFileEditView } = require('./file-edit-view');
const { createGitView, createGitChangeView } = require('./git-view');
const { createGitLogView, createGitCommitView } = require('./git-log-view');
const { createTerminalView } = require('./terminal-view');
const { createMadeView, createMadeItemView } = require('./made-view');
const { createEditsView } = require('./edits-view');
const { filesOn, fullOn } = require('./files-parts');

const CODE_VIEWS = Object.freeze({
  'project-files': createProjectFilesView,
  'file-edit': createFileEditView,
  git: createGitView,
  'git-change': createGitChangeView,
  'git-log': createGitLogView,
  'git-commit': createGitCommitView,
  terminal: createTerminalView,
  made: createMadeView,
  'made-item': createMadeItemView,
  edits: createEditsView,
});

// Every project's files. Without Full control a phone opens files only from a chat, so the row is grey and says why.
function filesPlace(state, jt) {
  const full = fullOn(state);
  const on = full && filesOn(state);
  let value = '';
  if (!full) value = jt('remote.pwa.places.needsFull', 'Needs Full control');
  else if (!on) value = jt('remote.pwa.places.filesOff', 'Off on your PC');
  return { name: 'project-files', label: jt('remote.pwa.files.title', 'Files'), value, off: !on };
}

module.exports = { CODE_VIEWS, filesPlace };
