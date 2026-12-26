'use strict';

// The folders of the Files screen (row 229), with find by name, and with Full control (row 277, Wave 4) search inside
// files, the way to Git and Terminal, and marks on what changed. Choosing a folder stays on this screen.
const segmentedControl = require('../../inventory/segmented-control');
const {
  el, clear, button, field, fromHtml, rowButton, setText,
} = require('../remote-dom');
const { icon } = require('../remote-icons');
const { card, cardRow } = require('../remote-places');
const { enter } = require('../remote-motion');
const { skeleton } = require('../remote-skeleton');
const { watchHold } = require('../remote-hold');
const {
  turnedOff, baseName, folderOf, privateText, note, problemParts,
} = require('./files-parts');

const WAIT_MS = 300;
const BUSY_WAIT_MS = 800;
// The PC gives one search at most 8 seconds.
const BUSY_TRIES = 12;
const INSIDE_MIN = 2;

// `params` is the route's; `target` what every command is sent for. `onGo(route)` opens Git or Terminal, `onItem(path,
// kind)` one item's actions, `onOff()` follows the PC turning files off, `onDrawn()` what has been filled in.
function createFilesTree({
  doc, transport, jt, setTimer, clearTimer, params, target, full, onOpenFile, onItem, onGo, onOff, onDrawn,
}) {
  let folder = typeof params.path === 'string' ? params.path : '';
  let query = typeof params.query === 'string' ? params.query : '';
  let mode = full && params.mode === 'inside' ? 'inside' : 'names';
  let marks = new Map();
  // The part under the find field.
  let tree = null;
  let timer = null;
  let asked = 0;

  const gitRow = full ? cardRow(doc, { iconName: 'branch', label: jt('remote.pwa.files.git', 'Git'), data: { key: 'git' } }) : null;
  let places = null;
  if (full) {
    const terminal = cardRow(doc, { iconName: 'terminal', label: jt('remote.pwa.files.terminal', 'Terminal'), data: { key: 'terminal' } });
    gitRow.addEventListener('click', () => onGo('git'));
    terminal.addEventListener('click', () => onGo('terminal'));
    places = card(doc, [gitRow, terminal]);
  }

  // A newer folder, find or tab: what is still on its way is dropped.
  function stop() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    asked += 1;
  }

  const join = (name) => (folder ? `${folder}/${name}` : name);

  // ---- marks ----

  function markOf(path) {
    if (marks.has(path)) return marks.get(path);
    return [...marks.keys()].some((changed) => changed.startsWith(`${path}/`)) ? 'holds' : '';
  }

  function markNode(state) {
    if (state === 'holds') {
      return el(doc, 'span', {
        className: 'rp-mark-dot', data: { mark: state }, attrs: { role: 'img' }, aria: { label: jt('remote.pwa.files.holdsChanges', 'Has changed files') },
      });
    }
    const text = state === 'new' ? jt('remote.pwa.files.new', 'New') : jt('remote.pwa.files.changed', 'Changed');
    return el(doc, 'span', { className: 'rp-mark', text, data: { mark: state } });
  }

  // Added to the rows that are there, so none moves from under a finger.
  function applyMarks() {
    if (!tree) return;
    for (const row of tree.querySelectorAll('[data-file-path]')) {
      const state = markOf(row.getAttribute('data-file-path'));
      const shown = row.querySelector('[data-mark]');
      if ((shown?.getAttribute('data-mark') || '') === state) continue;
      shown?.remove();
      if (state) row.querySelector('.rp-row__text').after(markNode(state));
    }
  }

  // ---- rows ----

  function moreButton(path, name, kind) {
    const more = button(doc, {
      id: 'more-item',
      plain: true,
      className: 'rp-roundbtn',
      ariaLabel: jt('remote.pwa.files.moreFor', 'More for {name}', { name }),
      dataset: { key: `more:${path}` },
      children: [icon(doc, 'more')],
    });
    more.addEventListener('click', () => onItem(path, kind));
    return more;
  }

  // A row of the folder list. One that does not open stays, greyed out, with the reason under the name.
  function entryRow({
    name, mark, fact, reason, onOpen, path, kind,
  }) {
    const row = rowButton(doc, {
      title: name, fact: reason || fact || '', trailing: reason ? null : icon(doc, 'chevRight'), data: { 'file-path': path, key: `path:${path}` },
    });
    row.prepend(icon(doc, mark, 'rp-ico--sm'));
    const actions = full && !reason;
    if (reason) row.setAttribute('aria-disabled', 'true');
    else {
      const wasHeld = actions ? watchHold(row, { onHold: () => onItem(path, kind), setTimer, clearTimer }) : () => false;
      row.addEventListener('click', () => { if (!wasHeld()) onOpen(); });
    }
    // A button cannot sit inside a button, so More stands beside the row.
    return el(doc, 'li', actions ? { className: 'rp-itemrow' } : {}, [row, actions ? moreButton(path, name, kind) : null]);
  }

  function folderEntry(entry) {
    const path = join(entry.name);
    if (entry.private) return entryRow({ name: entry.name, mark: 'lock', reason: privateText(jt), path });
    if (entry.kind === 'link') {
      return entryRow({ name: entry.name, mark: 'link', reason: jt('remote.pwa.files.link', 'A link. Opens only on your PC.'), path });
    }
    if (entry.kind === 'dir') return entryRow({ name: entry.name, mark: 'folder', path, kind: 'dir', onOpen: () => goTo(path) });
    return entryRow({ name: entry.name, mark: 'file', path, kind: 'file', onOpen: () => onOpenFile(path) });
  }

  function crumbs() {
    const steps = folder ? folder.split('/') : [];
    const names = [params.name || jt('remote.pwa.files.title', 'Files'), ...steps];
    const parts = [];
    names.forEach((name, index) => {
      if (index) parts.push(el(doc, 'span', { className: 'rp-crumbs__sep', text: '/', aria: { hidden: 'true' } }));
      const to = steps.slice(0, index).join('/');
      const step = button(doc, { id: 'crumb', plain: true, className: 'rp-crumb', label: name, dataset: { key: `crumb:${to}` } });
      // A label is trimmed on the way in; a folder's own spaces are part of its name.
      step.textContent = name;
      if (index === names.length - 1) step.setAttribute('aria-current', 'true');
      else step.addEventListener('click', () => goTo(to));
      parts.push(step);
    });
    return el(doc, 'nav', { className: 'rp-crumbs', aria: { label: jt('remote.pwa.files.folders', 'Folders') } }, parts);
  }

  const cappedNote = (count) => note(doc, jt('remote.pwa.files.first', 'Showing the first {count}.', { count }), 'files-capped', 'rp-note--block');

  function listed(rows, { truncated, empty }) {
    if (!rows.length) return [note(doc, empty, 'no-files')];
    const parts = [el(doc, 'ul', { className: 'rp-list', data: { role: 'tree' } }, rows)];
    if (truncated) parts.push(cappedNote(rows.length));
    return parts;
  }

  // ---- search inside files ----

  // One line of a hit: its number, and the line without its leading space, with the words marked.
  function hitRow(hit, index) {
    const raw = String(hit.text || '');
    const text = raw.replace(/^\s+/u, '');
    const cut = raw.length - text.length;
    const at = Math.min(text.length, Math.max(0, (Number(hit.at) || 0) - cut));
    const end = Math.min(text.length, Math.max(at, (Number(hit.end) || 0) - cut));
    const row = button(doc, {
      plain: true,
      className: 'rp-row rp-hitline',
      dataset: { key: `hit:${hit.path}:${hit.line}:${index}` },
      children: [
        el(doc, 'span', { className: 'rp-hitline__n', text: hit.line }),
        el(doc, 'code', { className: 'rp-hitline__t' }, [text.slice(0, at), el(doc, 'mark', { text: text.slice(at, end) }), text.slice(end)]),
      ],
    });
    row.addEventListener('click', () => onOpenFile(hit.path, hit.line));
    return el(doc, 'li', {}, [row]);
  }

  function hitParts(data, wanted) {
    const hits = Array.isArray(data.hits) ? data.hits : [];
    if (!hits.length) return [note(doc, jt('remote.pwa.files.noLine', 'No line holds “{query}”.', { query: wanted }), 'no-files')];
    const byFile = new Map();
    for (const hit of hits) byFile.set(hit.path, [...(byFile.get(hit.path) || []), hit]);
    const parts = [...byFile].flatMap(([path, lines]) => [
      el(doc, 'h2', { className: 'rp-subhead' }, [baseName(path), el(doc, 'span', { className: 'rp-hitdir', text: folderOf(path) })]),
      el(doc, 'ul', { className: 'rp-list' }, lines.map(hitRow)),
    ]);
    if (data.truncated) parts.push(cappedNote(hits.length));
    return parts;
  }

  // While the PC is busy with an earlier search it is asked again every moment. Null once it is no longer wanted.
  async function search(wanted, mine) {
    for (let tries = 1; mine === asked; tries += 1) {
      try {
        return await transport.command('files.search', { ...target, query: wanted });
      } catch (error) {
        if (error?.detail !== 'search_busy' || tries === BUSY_TRIES) throw error;
        await new Promise((resolve) => { setTimer(resolve, BUSY_WAIT_MS); });
      }
    }
    return null;
  }

  // ---- what is shown ----

  async function partsFor(wanted, mine) {
    if (wanted && mode === 'inside') {
      if (wanted.length < INSIDE_MIN) return [note(doc, jt('remote.pwa.files.findShort', 'Type at least 2 characters.'), 'find-short')];
      const data = await search(wanted, mine);
      return data && hitParts(data, wanted);
    }
    if (wanted) {
      const data = await transport.command('files.find', { ...target, query: wanted });
      const rows = (Array.isArray(data.results) ? data.results : []).map((hit) => entryRow({
        name: baseName(hit.path), mark: 'file', fact: folderOf(hit.path), path: hit.path, kind: 'file', onOpen: () => onOpenFile(hit.path),
      }));
      return listed(rows, { truncated: data.truncated, empty: jt('remote.pwa.files.noMatch', 'No file called “{query}”.', { query: wanted }) });
    }
    const data = await transport.command('files.list', { ...target, ...(folder ? { path: folder } : {}) });
    const rows = (Array.isArray(data.entries) ? data.entries : []).map(folderEntry);
    return listed(rows, { truncated: data.truncated, empty: jt('remote.pwa.files.empty', 'This folder is empty.') });
  }

  // Asks for what shows now. `quiet` keeps what is on screen until the answer is here, so the page does not jump.
  async function read({ quiet = false } = {}) {
    if (!tree) return;
    stop();
    const mine = asked;
    const wanted = query.trim();
    // A long trail is cut at its start, so the folder on screen is always named.
    const fill = (rest) => {
      const trail = wanted ? null : crumbs();
      clear(tree);
      tree.append(...[trail, !wanted && !folder ? places : null].filter(Boolean), ...rest);
      if (trail) trail.scrollLeft = trail.scrollWidth;
    };
    if (!quiet) fill([skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…'))]);
    let parts;
    try {
      parts = await partsFor(wanted, mine);
      if (mine !== asked || !parts) return;
    } catch (error) {
      if (mine !== asked) return;
      if (turnedOff(error)) { onOff(); return; }
      parts = problemParts(doc, error, jt, () => { void read(); });
      parts[1].setAttribute('data-key', 'retry-files');
    }
    fill(parts);
    applyMarks();
    if (!quiet) enter(tree, 'fade', { duration: 'fast', ease: 'standard' });
    onDrawn();
  }

  function goTo(path) {
    folder = path;
    void read();
  }

  // The choice between names and contents, there while something is typed.
  function modeBar() {
    const bar = el(doc, 'div', { className: 'rp-filetabs rp-findmode' }, [fromHtml(doc, segmentedControl({
      id: 'rp-findmode',
      ariaLabel: jt('remote.pwa.files.findMode', 'Where to look'),
      value: mode,
      options: [
        { value: 'names', label: jt('remote.pwa.files.findNames', 'Names') },
        { value: 'inside', label: jt('remote.pwa.files.findInside', 'Inside files') },
      ],
    }))]);
    bar.addEventListener('inv-segmented-change', (event) => {
      event.stopPropagation();
      mode = event.detail.value;
      void read();
    });
    bar.hidden = !query.trim();
    return bar;
  }

  // Puts the find field and the folders into `body`, and reads.
  function mount(body) {
    const label = jt('remote.pwa.files.find', 'Find a file');
    const { root, control } = field(doc, { placeholder: label, ariaLabel: label, value: query, dataset: { key: 'find' } });
    control.setAttribute('enterkeyhint', 'search');
    control.setAttribute('autocomplete', 'off');
    control.setAttribute('autocapitalize', 'off');
    control.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) control.blur(); });
    const bar = full ? modeBar() : null;
    control.addEventListener('input', () => {
      query = control.value;
      stop();
      if (bar) bar.hidden = !query.trim();
      if (!query.trim()) { void read(); return; }
      timer = setTimer(() => { timer = null; void read(); }, WAIT_MS);
    });
    const find = el(doc, 'div', { className: 'rp-search' }, [el(doc, 'div', { className: 'rp-search__field' }, [icon(doc, 'search', 'rp-ico--sm'), root])]);
    tree = el(doc, 'div', { data: { role: 'folders' } });
    body.append(...[find, bar, tree].filter(Boolean));
    void read();
  }

  function setMarks(next) {
    marks = next;
    applyMarks();
  }

  // What `git.status` answered, written into the row that is there.
  function setGit(data) {
    if (!gitRow) return;
    const repo = data.available !== false;
    const count = data.files?.length || 0;
    const branch = data.branch || jt('remote.pwa.files.noBranch', 'No branch');
    let value = data.reason === 'feature_disabled'
      ? jt('remote.pwa.files.gitOff', 'Turned off on your PC') : jt('remote.pwa.files.noGit', 'Not a Git folder');
    if (repo) value = count ? jt('remote.pwa.files.gitChanged', '{branch}, {count} changed', { branch, count: data.truncated ? `${count}+` : count }) : branch;
    setText(gitRow.querySelector('.rp-set__v'), value);
    gitRow.disabled = !repo;
  }

  // Shows a folder, leaving any find behind; `mount` or `read` draws it.
  function open(path) {
    folder = path;
    query = '';
    const control = tree?.parentNode?.querySelector('.rp-search .inv-text-field-control');
    if (control) control.value = '';
    const bar = tree?.parentNode?.querySelector('.rp-findmode');
    if (bar) bar.hidden = true;
  }

  return Object.freeze({
    mount, read, stop, open, setMarks, setGit, folder: () => folder, query: () => query, mode: () => mode,
  });
}

module.exports = { createFilesTree };
