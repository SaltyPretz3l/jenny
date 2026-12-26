'use strict';

// Projects on a phone with Full control (row 277, G12): the list, what can be done to one, and a new one. The PC
// decides each change; the page shows what it answered.
const { el } = require('../remote-dom');
const { card, cardRow, optionRow, glyph } = require('../remote-places');
const { showToast } = require('../remote-toast');
const { createRunScreen, confirmSheet, sheetOn } = require('./run-parts');
const { openNameSheet } = require('./name-sheet');
const { openFolderPicker } = require('./folder-picker');

const openOnPcText = (jt) => jt('remote.pwa.projects.openOnPc', 'Your PC has this project open. Change it there.');
const noProjectText = (jt) => jt('remote.pwa.projects.none', 'No project');
const folderNote = (jt) => jt('remote.pwa.projects.folderNote', 'Jenny can read and change the files in it, and your phones can read them.');

const wordsOf = (jt) => ({
  folder_not_allowed: () => jt('remote.pwa.projects.folderNotAllowed', 'Jenny cannot use that folder.'),
  folder_is_link: () => jt('remote.pwa.projects.folderIsLink', 'That is a shortcut to another place.'),
  folder_unavailable: () => jt('remote.pwa.projects.folderUnavailable', 'That folder cannot be opened right now.'),
  folder_taken: () => jt('remote.pwa.projects.folderTaken', 'Another project already has that folder.'),
  project_busy: () => jt('remote.pwa.projects.busy', 'Jenny is working in one of its chats.'),
  project_open_on_pc: () => openOnPcText(jt),
  general_project: () => jt('remote.pwa.projects.general', 'That cannot be done to No project.'),
  too_many_projects: () => jt('remote.pwa.projects.tooMany', 'There are too many projects. Delete one first.'),
  invalid_name: () => jt('remote.pwa.projects.badName', 'That name cannot be used.'),
});

function folderValue({ path, folder_exists: exists }, jt) {
  if (!path) return jt('remote.pwa.projects.noFolder', 'No folder');
  if (exists === false) return jt('remote.pwa.projects.folderMissing', 'Folder is missing');
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

// The folder chooser. `use` makes the change with the chosen folder, and the chooser closes once it has.
function pickFolder(screen, title, use, done = () => {}) {
  const { jt, transport, words } = screen;
  const host = screen.host();
  const picker = openFolderPicker(host.ownerDocument, host, {
    transport,
    jt,
    words,
    title,
    useLabel: jt('remote.pwa.projects.useFolder', 'Use this folder'),
    note: folderNote(jt),
    onUse: async (path, line) => {
      const answer = await use(path, line);
      if (!answer) return;
      picker.close();
      done(answer);
    },
  });
}

function changeFolder(screen, project, title) {
  const { project_id: id } = project;
  pickFolder(screen, title, async (path, line) => {
    // The revision of the newest read, so another try after "it changed" is checked against what is there now.
    const newest = screen.data().projects.find((other) => other.project_id === id) || project;
    const answer = await screen.send('projects.set_folder', { project_id: id, path, expected_root_revision: newest.root_revision }, { line });
    if (!answer) void screen.reload();
    return answer;
  });
}

function deleteSheet(screen, { project_id: id, name }) {
  const { jt } = screen;
  confirmSheet(screen, {
    title: jt('remote.pwa.manage.deleteTitle', 'Delete {title}?', { title: name }),
    note: jt('remote.pwa.projects.deleteNote', 'Its chats move to No project. The folder and its files stay on your PC.'),
    yes: jt('remote.pwa.manage.delete', 'Delete'),
    no: jt('remote.pwa.manage.keep', 'Keep it'),
    keys: ['confirm-delete', 'keep'],
    run: (line) => screen.send('projects.delete', { project_id: id }, { line }),
  });
}

function projectSheet(screen, project) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const { project_id: id, name, path } = project;
  const openOnPc = project.open_on_pc === true;
  let sheet = null;
  const row = (key, iconName, label, onPick, disabled = false) => {
    const node = cardRow(doc, { iconName, label, data: { key } });
    node.disabled = disabled;
    node.addEventListener('click', () => { sheet.close(); onPick(); });
    return node;
  };
  const rename = jt('remote.pwa.manage.rename', 'Rename');
  const folder = path ? jt('remote.pwa.projects.changeFolder', 'Change folder') : jt('remote.pwa.projects.chooseFolder', 'Choose a folder');
  sheet = sheetOn(screen, name, [
    path ? el(doc, 'p', { className: 'rp-path', text: path }) : null,
    card(doc, [
      row('rename', 'pen', rename, () => openNameSheet(screen, {
        title: rename,
        value: name,
        send: (next, line) => screen.send('projects.rename', { project_id: id, name: next }, { line }),
      })),
      row('folder', 'folder', folder, () => changeFolder(screen, project, folder), openOnPc),
      row('delete', 'trash', jt('remote.pwa.manage.delete', 'Delete'), () => deleteSheet(screen, project), openOnPc),
    ]),
    openOnPc ? el(doc, 'p', { className: 'rp-hint', text: openOnPcText(jt) }) : null,
  ]);
}

function newSheet(screen) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const title = jt('remote.pwa.projects.new', 'New project');
  // Said once the sheet is gone, so a screen reader can reach it.
  const ready = ({ project, created }) => showToast(doc, created
    ? jt('remote.pwa.projects.ready', 'Project {name} is ready.', { name: project.name })
    : jt('remote.pwa.projects.already', 'That folder already has the project {name}.', { name: project.name }));
  let sheet = null;
  const choice = (key, label, note, onPick) => optionRow(doc, {
    label, note, data: { key }, onPick: () => { sheet.close(); onPick(); },
  });
  sheet = sheetOn(screen, title, [card(doc, [
    choice('new-folder', jt('remote.pwa.projects.fromFolder', 'Use a folder on your PC'), folderNote(jt), () => pickFolder(
      screen,
      jt('remote.pwa.projects.chooseFolder', 'Choose a folder'),
      (path, line) => screen.send('projects.create', { path }, { line }),
      ready,
    )),
    choice('new-name', jt('remote.pwa.projects.withoutFolder', 'Without a folder'), '', () => openNameSheet(screen, {
      title,
      send: (name, line) => screen.send('projects.create', { name }, { line }),
      done: ready,
    })),
  ])]);
}

function draw(doc, data, screen) {
  const { jt } = screen;
  const readOnly = data.read_only === true;
  const rows = data.projects.map((project) => {
    // The general project is where chats without one are: there is nothing to open.
    if (project.general) {
      return el(doc, 'div', { className: 'rp-set' }, [glyph(doc, 'folder'), el(doc, 'span', { className: 'rp-set__t', text: noProjectText(jt) })]);
    }
    const node = cardRow(doc, {
      iconName: 'folder', label: project.name, value: folderValue(project, jt), data: { key: `project:${project.project_id}` },
    });
    node.disabled = readOnly;
    node.addEventListener('click', () => projectSheet(screen, project));
    return node;
  });
  const add = cardRow(doc, { iconName: 'plus', label: jt('remote.pwa.projects.new', 'New project'), data: { key: 'new-project' } });
  add.disabled = readOnly;
  add.addEventListener('click', () => newSheet(screen));
  return [
    card(doc, rows),
    card(doc, [add]),
    readOnly ? el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.projects.readOnly', 'Projects cannot be changed right now.') }) : null,
  ];
}

const createProjectsView = createRunScreen({ operation: 'projects.list', draw, wordsOf });

module.exports = { createProjectsView };
