'use strict';

// The Files screen of a chat or a project (row 229). A chat has two tabs, what changed and the folders; a project has
// only the folders (files-tree.js). With Full control (row 277, Wave 4) files can be added and changed, and what changed
// is marked. Nothing is kept once it closes.
const segmentedControl = require('../../inventory/segmented-control');
const {
  el, clear, button, fromHtml,
} = require('../remote-dom');
const { icon } = require('../remote-icons');
const { card } = require('../remote-places');
const { enter } = require('../remote-motion');
const { skeleton } = require('../remote-skeleton');
const { oneAtATime } = require('../remote-state');
const { fileRow } = require('./diff-view');
const {
  fullOn, filesOn, targetOf, turnedOff, baseName, offText, note, problemParts,
} = require('./files-parts');
const { actionRow, grey } = require('./run-parts');
const { createFilesTree } = require('./files-tree');
const { openItemActions, openAddSheet } = require('./files-actions');

const CHANGES_SHOWN = 200;
const NEW_CHANGES = new Set(['added', 'untracked']);

// By path, what the mark at the end of a row says.
const marksOf = (rows, stateOf) => new Map(rows.map((row) => [row.path, NEW_CHANGES.has(stateOf(row)) ? 'new' : 'changed']));

function createFilesView({
  state, transport, nav, jt, env = {},
}) {
  const setTimer = env.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = env.clearTimer || ((id) => clearTimeout(id));
  let doc = null;
  let host = null;
  let alive = false;
  let adding = null;
  let params = {};
  let target = {};
  let project = false;
  let full = false;
  let own = [];
  let off = false;
  let tab = 'changes';
  // The PC's answer about changes, and why there is none.
  let changes = null;
  let changesProblem = null;
  let marks = new Map();
  let tabs = null;
  let offNote = null;
  let addButton = null;
  let body = null;
  let tree = null;
  // Where the page was scrolled to when it was left, until what was there is drawn again.
  let wasAt = 0;
  let uninstall = null;

  function here() {
    const { top: _top, mode: _mode, ...rest } = params;
    return {
      route: 'files',
      params: {
        ...rest,
        tab,
        path: tree.folder(),
        query: tree.query(),
        ...(tree.mode() === 'inside' ? { mode: 'inside' } : {}),
        ...(body.scrollTop > 0 ? { top: body.scrollTop } : {}),
      },
    };
  }

  function restore() {
    if (wasAt) body.scrollTop = wasAt;
    wasAt = 0;
  }

  function setMarks(next) {
    marks = next;
    tree.setMarks(marks);
  }

  // ---- changes ----

  // With the switch off, only what this chat itself edited is left, as the chat already had it.
  const ownRows = () => own.map((item) => ({
    path: item.path_label, added: item.added, removed: item.removed, change: 'modified', in_chat: true,
  }));

  const inChanges = (path) => Boolean(changes && changes.files.some((row) => row.path === path));

  function changeRow(row) {
    const node = fileRow(doc, {
      path: row.path,
      added: Number.isFinite(row.added) ? row.added : undefined,
      removed: Number.isFinite(row.removed) ? row.removed : undefined,
      note: NEW_CHANGES.has(row.change) ? jt('remote.pwa.files.new', 'New') : '',
      data: { 'change-path': row.path, key: `change:${row.path}` },
    });
    node.addEventListener('click', () => nav.go('change', {
      session_id: params.session_id, path: row.path, own, backTo: here(),
    }));
    return el(doc, 'li', {}, [node]);
  }

  function changeGroup(role, heading, rows) {
    if (!rows.length) return [];
    return [el(doc, 'h2', { className: 'rp-heading', text: heading }), el(doc, 'ul', { className: 'rp-list', data: { role } }, rows.map(changeRow))];
  }

  // Undoing is for a phone with Full control; another is told where to do it.
  function undoPart() {
    if (!full) return note(doc, jt('remote.pwa.files.undo', 'To undo a change, use your PC.'), 'files-undo', 'rp-note--block');
    const row = actionRow(doc, {
      key: 'undo-edits',
      iconName: 'undo',
      label: jt('remote.pwa.files.undoEdits', 'Undo Jenny\'s edits'),
      onTap: () => nav.go('edits', { session_id: params.session_id, name: params.name, backTo: here() }),
    });
    // The line above the tabs says why.
    grey(row, off);
    return card(doc, [row]);
  }

  function changeParts() {
    if (!off && !changes) {
      if (!changesProblem) return [skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…'))];
      return problemParts(doc, changesProblem, jt, () => {
        changesProblem = null;
        draw();
        void readChanges();
      });
    }
    const all = off ? ownRows() : changes.files;
    if (!all.length) return [note(doc, jt('remote.pwa.files.nothing', 'Nothing has changed.'), 'no-changes')];
    const rows = all.slice(0, CHANGES_SHOWN);
    const parts = [
      ...changeGroup('changes-list', jt('remote.pwa.changes.title', 'Edited in this chat'), rows.filter((row) => row.in_chat)),
      ...changeGroup('outside-list', jt('remote.pwa.files.alsoChanged', 'Also changed in the project'), rows.filter((row) => !row.in_chat)),
    ];
    if (all.length > CHANGES_SHOWN || (!off && changes.truncated)) {
      parts.push(note(doc, jt('remote.pwa.files.first', 'Showing the first {count}.', { count: rows.length }), 'files-capped', 'rp-note--block'));
    }
    parts.push(undoPart());
    return parts;
  }

  // Reading again after a turn keeps what is on screen until the answer differs.
  const readChanges = oneAtATime(async () => {
    let answer = null;
    try {
      const data = await transport.command('files.changes', { session_id: params.session_id });
      answer = { files: Array.isArray(data && data.files) ? data.files : [], truncated: Boolean(data && data.truncated) };
    } catch (error) {
      if (!alive) return;
      if (turnedOff(error)) { switchOff(); return; }
      if (changes) return;
      changesProblem = error;
    }
    if (!alive || off) return;
    if (answer) {
      if (changes && JSON.stringify(changes) === JSON.stringify(answer)) return;
      changes = answer;
      changesProblem = null;
      if (full) setMarks(marksOf(changes.files, (row) => row.change));
    }
    syncTabs();
    if (tab !== 'changes') return;
    const top = body.scrollTop;
    draw();
    body.scrollTop = top;
  }, () => alive && !off);

  // What Git says, for its row and, in a project, for the marks. The folders never wait for it.
  const readGit = oneAtATime(async () => {
    let data;
    try {
      data = await transport.command('git.status', target);
    } catch (error) {
      // The Git screen says why; here the row only has no value.
      if (alive && turnedOff(error)) switchOff();
      return;
    }
    if (!alive || off) return;
    tree.setGit(data);
    if (project) setMarks(marksOf(data.files || [], (row) => row.state));
  }, () => alive && !off);

  // ---- files ----

  function openFile(path, line) {
    let changed = changes ? inChanges(path) : null;
    // A project has no list of a chat's changes to ask for, so what Git said is all there is.
    if (project) changed = marks.has(path);
    nav.go('file', {
      ...target, path, name: params.name, own, changed, ...(line ? { line } : {}), backTo: here(),
    });
  }

  // After a change made from here: what is on screen is read again, in place.
  function changedHere() {
    if (!alive || off) return;
    if (tab === 'all') void tree.read({ quiet: true });
    if (!project) void readChanges();
    void readGit();
  }

  function openItem(path, kind) {
    openItemActions({
      state, transport, nav, jt,
    }, {
      host, params, path, kind, onMoved: changedHere, onDeleted: changedHere,
    });
  }

  // A new file opens to be written in; a new folder is shown.
  function made(path, kind) {
    if (!alive) return;
    if (kind === 'file') {
      nav.go('file-edit', { ...target, path, name: params.name, backTo: here() });
      return;
    }
    tree.open(path);
    if (tab === 'all') { void tree.read(); return; }
    segmentedControl.sync(tabs.querySelector('.inv-segmented'), 'all');
    show('all');
  }

  function addControl() {
    const add = button(doc, {
      id: 'add-file',
      plain: true,
      className: 'rp-roundbtn',
      ariaLabel: jt('remote.pwa.files.add', 'Add'),
      dataset: { key: 'add-file' },
      children: [icon(doc, 'plus')],
    });
    add.addEventListener('click', () => {
      adding = openAddSheet({ transport, jt }, {
        host, params, folder: tree.folder(), onMade: made, onSent: changedHere,
      });
    });
    return add;
  }

  // ---- the screen ----

  function draw() {
    clear(body);
    if (project && off) return;
    if (tab !== 'changes') { tree.mount(body); return; }
    body.append(...changeParts());
    if (changes || off) restore();
  }

  function syncTabs() {
    offNote.hidden = !off;
    if (addButton) {
      addButton.disabled = off;
      if (off) addButton.setAttribute('aria-description', offText(jt));
    }
    if (!tabs) return;
    const option = tabs.querySelector('[data-value="changes"]');
    let count = null;
    if (off) count = own.length;
    else if (changes) count = changes.truncated ? `${changes.files.length}+` : changes.files.length;
    const label = count === null ? jt('remote.pwa.files.tabChanges', 'Changes') : jt('remote.pwa.files.tabChangesCount', 'Changes {count}', { count });
    option.querySelector('.inv-segmented-option-label').textContent = label;
    option.setAttribute('data-label', label);
    const all = tabs.querySelector('[data-value="all"]');
    all.disabled = off;
    if (off) {
      all.setAttribute('aria-disabled', 'true');
      all.setAttribute('aria-description', offText(jt));
    }
  }

  function show(next) {
    if (next === tab) return;
    tree.stop();
    tab = next;
    draw();
    enter(body, 'fade', { duration: 'fast', ease: 'standard' });
  }

  function switchOff() {
    off = true;
    tree.stop();
    if (tabs) {
      tab = 'changes';
      segmentedControl.sync(tabs.querySelector('.inv-segmented'), tab);
    }
    syncTabs();
    draw();
  }

  function tabBar() {
    return el(doc, 'div', { className: 'rp-filetabs' }, [fromHtml(doc, segmentedControl({
      id: 'rp-files',
      ariaLabel: jt('remote.pwa.files.tabsLabel', 'What to show'),
      value: tab,
      options: [{ value: 'changes', label: jt('remote.pwa.files.tabChanges', 'Changes') }, { value: 'all', label: jt('remote.pwa.files.tabAll', 'All files') }],
    }))]);
  }

  function mount(container, given = {}) {
    host = container;
    doc = host.ownerDocument;
    params = given;
    target = targetOf(given);
    project = Boolean(given.project_id);
    full = fullOn(state);
    own = Array.isArray(given.own) ? given.own : [];
    off = !filesOn(state);
    tab = project || (given.tab === 'all' && !off) ? 'all' : 'changes';
    wasAt = Number(given.top) || 0;
    changes = null;
    changesProblem = null;
    marks = new Map();
    alive = true;
    tree = createFilesTree({
      doc, transport, jt, setTimer, clearTimer, params: given, target, full,
      onOpenFile: openFile,
      onItem: openItem,
      onGo: (route) => nav.go(route, { ...target, name: params.name, backTo: here() }),
      onOff: switchOff,
      onDrawn: restore,
    });
    addButton = full ? addControl() : null;
    nav.setHeader({
      title: given.name || jt('remote.pwa.files.title', 'Files'),
      sub: full ? jt('remote.pwa.files.subFull', 'Files on your PC') : jt('remote.pwa.files.sub', 'Files on your PC, read only'),
      ...(addButton ? { trailing: addButton } : {}),
    });
    tabs = project ? null : tabBar();
    offNote = note(doc, offText(jt), 'files-off', 'rp-note--block');
    body = el(doc, 'div', { className: 'rp-body rp-body--flush' });
    host.append(...[tabs, offNote, body].filter(Boolean));
    uninstall = segmentedControl.initSegmentedHandlers(host);
    host.addEventListener('inv-segmented-change', (event) => show(event.detail.value));
    syncTabs();
    draw();
    if (!project) void readChanges();
    if (full && !off) void readGit();
  }

  function unmount() {
    alive = false;
    adding?.close();
    tree.stop();
    if (uninstall) uninstall();
    uninstall = null;
  }

  function onEvent(event) {
    if (!alive || off || project || event.type !== 'turn_finished' || event.session_id !== params.session_id) return;
    void readChanges();
    if (full) void readGit();
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = { createFilesView };
