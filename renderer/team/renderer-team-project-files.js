/* A team project's files as a tree (row 175 round 2 D13; row 259 C12).
 * Reads `projectFiles` a page at a time (500 rows), folds into folders-first tree with filename filter, Collapse all,
 * keyboard navigation, and inventory context menus for files, folders, and empty tree area. Host text is escaped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shell/renderer-settings-team-strings'), require('./renderer-team-files'));
    return;
  }
  root.rendererTeamProjectFiles = factory(root.rendererSettingsTeamStrings, root.rendererTeamFiles);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, attachments) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const EVENT = 'team:file-preview';
  const KIND = 'project-files';
  const PAGE = 500;
  const PROJECT_ID = /^project_[A-Za-z0-9_-]{1,128}$/;
  const PATH_MAX = 1024;
  // eslint-disable-next-line no-control-regex -- a control character never names a project file.
  const CONTROL = /[\u0000-\u001f\u007f]/;
  const COPIED_MS = 1800; // the least a toast stays
  const TOAST_CHAR_MS = 60; // read-time allowance for each character past a short word or two
  const TOAST_SHORT_CHARS = 24;
  const TOAST_MAX_MS = 8000;
  const INLINE_EDIT_MAX = 524_288;
  const NON_TEXT_EXT = /\.(?:png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|tar|7z|rar|woff2?|ttf|otf|mp3|mp4|wav|webm|mov|exe|dll|so|dylib|bin|wasm)$/iu;
  const IMAGE_TYPES = { 'image/png': ['png', () => jt('team.files.filterPng', 'PNG image')], 'image/jpeg': ['jpg', () => jt('team.files.filterJpeg', 'JPEG image')], 'image/gif': ['gif', () => jt('team.files.filterGif', 'GIF image')], 'image/webp': ['webp', () => jt('team.files.filterWebp', 'WebP image')] };
  const CHEV = '<svg class="team-ftree__chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';

  let nodeTextField;
  function inv() { return globalThis.inventory || {}; }
  function menuApi() { return (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null; }
  function textFieldFn() {
    if (typeof globalThis.inventoryTextField === 'function') return globalThis.inventoryTextField;
    if (typeof inv().textField === 'function') return inv().textField;
    if (!nodeTextField && typeof require === 'function') { try { nodeTextField = require('../inventory/text-field'); } catch (_error) { nodeTextField = null; } }
    return typeof nodeTextField === 'function' ? nodeTextField : null;
  }
  const tag = () => (globalThis.jennyI18n && typeof globalThis.jennyI18n.tag === 'function' ? globalThis.jennyI18n.tag() : undefined) || undefined;
  const number = (n) => Number(n || 0).toLocaleString(tag());
  const nameOf = (path) => String(path).split('/').pop();
  const parentOf = (path) => { const i = String(path).lastIndexOf('/'); return i < 0 ? '' : path.slice(0, i); };
  const byName = (a, b) => (a.name === b.name ? 0 : (a.name < b.name ? -1 : 1));
  const withAttrs = (html, attrs) => html.replace(/^(<[a-z]+)/, '$1' + Object.entries(attrs).map(([k, v]) => ' ' + k + '="' + escapeHtml(String(v)) + '"').join(''));
  const isMenuKey = (event) => event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);

  /** A relative project path as the host could list it: 1 to 1,024 characters, no control character, no `..` segment. */
  function isPath(value) {
    return typeof value === 'string' && value.length >= 1 && value.length <= PATH_MAX && !CONTROL.test(value)
      && !value.startsWith('/') && !value.split('/').some((part) => part === '' || part === '.' || part === '..');
  }

  /** The rows read so far as a tree: `{ top, nodes }`, each folder `{ path, name, dirs: Map, files, count }` (files below). */
  function foldTree(entries) {
    const top = { path: '', name: '', dirs: new Map(), files: [], count: 0 };
    const nodes = new Map([['', top]]);
    function node(path) {
      if (nodes.has(path)) return nodes.get(path);
      const parent = node(parentOf(path));
      const made = { path, name: nameOf(path), dirs: new Map(), files: [], count: 0 };
      parent.dirs.set(made.name, made);
      nodes.set(path, made);
      return made;
    }
    for (const entry of entries) {
      if (entry.kind === 'dir') { node(entry.path); continue; }
      const home = node(parentOf(entry.path));
      home.files.push({ path: entry.path, name: nameOf(entry.path), size: entry.size });
      for (let at = home; at; at = at.path === '' ? null : nodes.get(parentOf(at.path))) at.count += 1;
    }
    return { top, nodes };
  }

  /** True while a later page (every row after `last` in path order) could still add a file under `folder`. */
  function soFar(folder, last, complete) {
    if (complete || !last) return false;
    return last.startsWith(folder + '/') || folder + '/' > last;
  }

  function visibleRows(tree, expanded, filter = '') {
    const q = String(filter || '').trim().toLowerCase();
    const out = [];
    const hit = (item) => !q || item.name.toLowerCase().includes(q) || item.path.toLowerCase().includes(q);
    const keepDir = (node) => !q || hit(node) || node.files.some(hit) || [...node.dirs.values()].some(keepDir);
    const walk = (node, depth) => {
      for (const dir of [...node.dirs.values()].sort(byName)) {
        if (!keepDir(dir)) continue;
        const open = q ? (dir.files.some(hit) || [...dir.dirs.values()].some(keepDir) || expanded.has(dir.path)) : expanded.has(dir.path);
        out.push({ kind: 'dir', path: dir.path, name: dir.name, depth, count: dir.count, open });
        if (open) walk(dir, depth + 1);
      }
      for (const file of [...node.files].sort(byName)) {
        if (hit(file)) out.push({ kind: 'file', path: file.path, name: file.name, depth, size: file.size });
      }
    };
    walk(tree.top, 0);
    return out;
  }

  // ------------------------------------------------------------ copy and the toast

  const toasts = new WeakMap(); // host element -> { el, timer, over, focus }

  /** How long a toast with this text stays: the minimum, plus a reading allowance past a short word or two, capped. */
  const toastMs = (text) => Math.min(TOAST_MAX_MS, COPIED_MS + TOAST_CHAR_MS * Math.max(0, String(text).length - TOAST_SHORT_CHARS));

  /** One quiet toast in `host` (the Team view's own `.team-copied` toast), replacing the one there. It stays while the pointer is
   *  over it or it has the focus, and leaves the minimum time after both are gone. */
  function say(host, text) {
    if (!host || !host.ownerDocument) return;
    const held = toasts.get(host);
    if (held) { clearTimeout(held.timer); held.el.remove(); }
    const el = host.ownerDocument.createElement('div');
    el.className = 'team-copied';
    el.innerHTML = '<div class="inv-toast" role="status" aria-live="polite"><div class="inv-toast__body"><div class="inv-toast__message">' + escapeHtml(text) + '</div></div></div>';
    host.appendChild(el);
    const mine = { el, timer: null, over: false, focus: false };
    const arm = (ms) => { clearTimeout(mine.timer); mine.timer = setTimeout(() => { el.remove(); if (toasts.get(host) === mine) toasts.delete(host); }, ms); };
    const hold = (key, on) => { mine[key] = on; if (on) clearTimeout(mine.timer); else if (!mine.over && !mine.focus) arm(COPIED_MS); };
    el.addEventListener('mouseenter', () => hold('over', true));
    el.addEventListener('mouseleave', () => hold('over', false));
    el.addEventListener('focusin', () => hold('focus', true));
    el.addEventListener('focusout', () => hold('focus', false));
    arm(toastMs(text));
    toasts.set(host, mine);
  }

  /** Puts `text` on the clipboard through main, then says `done` (or that it could not) in `host`. */
  async function copyText(host, text, done) {
    const view = host && host.ownerDocument && host.ownerDocument.defaultView;
    const clipboard = view && view.jennyShell && view.jennyShell.clipboard;
    let ok;
    try { ok = Boolean(clipboard && typeof clipboard.writeText === 'function') && (await clipboard.writeText(String(text)), true); } catch (_error) { ok = false; }
    say(host, ok ? done : jt('team.projectFiles.copyFailed', 'Could not copy'));
    return ok;
  }

  function saveDialogOf(host) {
    const d = (host?.ownerDocument?.defaultView?.jennyShell || globalThis.window?.jennyShell)?.dialog;
    return d && typeof d.saveFile === 'function' ? d.saveFile.bind(d) : null;
  }

  async function saveFileAnswer(host, path, answer) {
    const saveFile = saveDialogOf(host);
    const fail = () => { say(host, jt('team.files.saveFailed', 'Could not download this file.')); return { ok: false }; };
    if (!saveFile || !answer || answer.ok !== true) return fail();
    const name = nameOf(path);
    const isImg = answer.image && typeof answer.image.data_base64 === 'string';
    if (!isImg && typeof answer.text !== 'string') return fail();
    const [ext, filterLabel] = isImg ? (IMAGE_TYPES[answer.image.mime] || IMAGE_TYPES['image/png']) : [];
    const filterName = isImg ? filterLabel() : '';
    const payload = isImg
      ? { defaultName: name, title: jt('team.files.saveImageTitle', 'Save picture'), format: 'plain', filters: [{ name: filterName, extensions: [ext] }], content: answer.image.data_base64, encoding: 'base64' }
      : { defaultName: name, title: jt('team.preview.download', 'Download'), format: 'plain', content: answer.text };
    try {
      const res = await saveFile(payload);
      return !res || res.canceled ? { ok: true, canceled: true } : { ok: true, path: String(res.path || '') };
    } catch (_error) { return fail(); }
  }

  function findScopedComposer(doc, el, { teamId = '', projectId = '' } = {}) {
    const dmSel = '[data-channel-kind="dm"], [data-channel-id^="chan_dm_"], [data-team-dm="true"], .team-conv--dm';
    const shell = doc && el && el.closest?.('.team-shell, .team-view');
    if (!shell || el.closest(dmSel)) return null;
    const { teamId: team, channelId, channelKind } = shell.dataset;
    if (teamId && team && team !== teamId) return null;
    const conversation = channelId?.startsWith('conv:');
    const root = conversation ? shell.querySelector('.team-project-root') : shell;
    if (!root || channelKind === 'team' || channelKind === 'custom') return null;
    const sub = /^chan_psub_(project_[A-Za-z0-9_-]+)_[a-z2-7]{16}$/u.exec(channelId)?.[1];
    const matches = conversation || !channelId ? root.dataset.projectId === projectId
      : channelId === `chan_${projectId}` || channelId === `proj:${projectId}` || sub === projectId;
    if (projectId && !matches) return null;
    return (projectId ? ['textarea[data-project-input="prompt"]', 'textarea.team-composer__input'] : ['textarea.team-composer__input']).flatMap((s) => [...root.querySelectorAll(s)]).find((n) => !n.disabled && !n.readOnly && !n.closest('[hidden]') && !n.closest(dmSel)) || null;
  }
  function insertIntoComposer(doc, el, { text = '', path = '', teamId = '', projectId = '', onAskJenny = null } = {}) {
    const value = String(text || '');
    if (!value) return false;
    if (typeof onAskJenny === 'function' && onAskJenny({ text: value, path, teamId, projectId }) !== false) return true;
    const win = doc && doc.defaultView;
    if (el && win && typeof win.CustomEvent === 'function' && el.dispatchEvent(new win.CustomEvent('team:ask-jenny', { bubbles: true, cancelable: true, detail: { text: value, path, teamId, projectId } })) === false) return true;
    const input = findScopedComposer(doc, el, { teamId, projectId });
    if (!input) return false;
    input.focus({ preventScroll: true });
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const sep = value.includes('\n') ? (!before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n') : (before && !/\s$/u.test(before) ? ' ' : '');
    const insertion = sep + value;
    let inserted;
    try { inserted = Boolean(doc && typeof doc.execCommand === 'function') && doc.execCommand('insertText', false, insertion) === true; } catch (_error) { inserted = false; }
    if (!inserted) {
      if (typeof input.setRangeText === 'function') input.setRangeText(insertion, start, end, 'end');
      else input.value = before + insertion + input.value.slice(end);
      if (win && typeof win.Event === 'function') input.dispatchEvent(new win.Event('input', { bubbles: true }));
    }
    return true;
  }

  // ------------------------------------------------------------ the explorer

  // `call(method, payload)`: the team store's call. `onOpen(path)`: a file was activated. `onChange()`: what is drawn
  // changed (the pane redraws its head). `toastHost()`: where Copy path / Copy name say so. `seed`: another explorer's
  // `snapshot()`.
  function createExplorer({ teamId, projectId, projectName = '', call, onOpen = () => {}, onChange = () => {}, toastHost = () => null, seed = null,
    writer = null, onEdit = null, onDownload = null, canDownload = null, onAskFile = null, onRefresh = null,
    onNewFile = null, onUpload = null, writeReason = null, uploading = null, onViewChanges = null }) {
    const s = { status: 'loading', entries: [], next: 0, total: 0, capped: false, error: null, moreError: '', busy: false,
      expanded: new Set(), selected: '', focus: '', filter: '', token: 0, disposed: false, again: false };
    let tree = null;
    let host = null;
    if (seed && Array.isArray(seed.entries)) {
      Object.assign(s, { status: seed.status, entries: seed.entries.slice(), next: seed.next, total: seed.total, capped: seed.capped === true,
        error: seed.error || null, expanded: new Set(seed.expanded || []), selected: seed.selected || '', focus: seed.selected || '', filter: seed.filter || '' });
    }
    const ids = { team_id: teamId, project_id: projectId };
    const folded = () => { if (!tree) tree = foldTree(s.entries); return tree; };

    // ------------------------------------------------------------ reading

    // A refused page: under the list for a later page, in the list's place for the first.
    function refused(answer, append) {
      const error = (answer && answer.error) || { reason: '' };
      if (append) { s.moreError = words.errorText(error); return; }
      s.status = error.reason === 'team_project_files_unavailable' ? 'unavailable' : 'failed';
      s.error = error;
    }

    function take(answer, append) {
      if (!answer || answer.ok !== true || !Array.isArray(answer.entries)) { refused(answer, append); return; }
      // A later page may come from a new walk (the host keeps one for 30 s): a path already loaded is not added twice.
      const loaded = append ? new Set(s.entries.map((entry) => entry && entry.path)) : null;
      s.entries = append ? s.entries.concat(answer.entries.filter((entry) => !loaded.has(entry && entry.path))) : answer.entries.slice();
      s.next = Number.isSafeInteger(answer.next_cursor) ? answer.next_cursor : null;
      s.total = Number(answer.total) || 0;
      s.capped = answer.capped === true;
      s.status = s.entries.length ? 'ready' : 'empty';
      s.moreError = '';
      tree = null;
    }

    // `quiet`: the rows stay drawn while the first page is read again (Refresh); a read already out is repeated after it.
    async function read(append, quiet = false) {
      if (s.disposed) return;
      if (s.busy) { if (quiet) s.again = true; return; }
      const mine = ++s.token;
      s.busy = true;
      if (!append && !quiet) { s.status = 'loading'; s.entries = []; tree = null; }
      paint();
      let answer;
      try { answer = await call('projectFiles', append ? { ...ids, cursor: s.next } : ids); } catch (_error) { answer = null; }
      if (s.disposed || mine !== s.token) return;
      s.busy = false;
      const refused = quiet && s.status === 'ready' && !(answer && answer.ok === true); // a refused Refresh keeps the rows shown
      if (!refused) take(answer, append);
      paint();
      if (append && answer && answer.ok && !s.refilling) focusMore();
      if (s.again) { s.again = false; void read(false, true); }
    }
    const load = () => read(false);
    const more = () => (s.next === null ? Promise.resolve() : read(true));

    // ------------------------------------------------------------ drawing

    function stateHtml(heading, copy, extra = '', status = false) {
      return '<div class="team-ftree__state"' + (status ? ' role="status"' : '') + '>' + (heading ? '<b>' + escapeHtml(heading) + '</b>' : '')
        + escapeHtml(copy) + extra + '</div>';
    }
    function actionBtn(action, label, { disabled = false, title = label } = {}) {
      return inv().actionButton({ variant: 'secondary', size: 'sm', label, title, disabled, dataset: { 'ftree-action': action } });
    }

    function rowHtml(row, last, complete) {
      const dir = row.kind === 'dir';
      const meta = dir ? (soFar(row.path, last, complete)
        ? jt('team.projectFiles.countSoFar', '{count} files so far', { count: number(row.count) })
        : (row.count === 1 ? jt('team.projectFiles.countOne', '1 file') : jt('team.projectFiles.count', '{count} files', { count: number(row.count) })))
        : attachments.sizeText(row.size);
      const html = inv().actionButton({ plain: true, className: 'team-row team-row--link team-ftree__row', role: 'treeitem', tabIndex: row.path === s.focus ? 0 : -1,
        ariaExpanded: dir ? row.open : undefined, title: row.path, style: '--depth:' + row.depth, dataset: { 'ftree-path': row.path, 'ftree-kind': row.kind },
        trustedHtml: (dir ? CHEV : '<span class="team-ftree__gap" aria-hidden="true"></span>') + '<span class="team-row__name" dir="auto">' + escapeHtml(row.name)
          + '</span><span class="team-row__meta">' + escapeHtml(meta) + '</span>' });
      return withAttrs(html, dir ? { 'aria-level': row.depth + 1 } : { 'aria-level': row.depth + 1, 'aria-current': String(row.path === s.selected) });
    }

    function footHtml() {
      const loaded = s.entries.length;
      if (s.next !== null) {
        const count = Math.min(PAGE, Math.max(0, s.total - loaded)) || PAGE;
        return '<div class="team-ftree__foot"><p>' + escapeHtml(jt('team.projectFiles.partial', 'Showing the first {loaded} of {total} entries, in path order.',
          { loaded: number(loaded), total: number(s.total) })) + '</p>' + actionBtn('more', jt('team.projectFiles.more', 'Show {count} more', { count: number(count) }), { disabled: s.busy })
          + (s.moreError ? '<p role="status">' + escapeHtml(s.moreError) + '</p>' : '') + '</div>';
      }
      if (!s.capped) return '';
      return '<div class="team-ftree__foot"><p>' + escapeHtml(jt('team.projectFiles.capped', 'The team’s host lists the first 10,000 files. Download a copy of the project to see them all.')) + '</p></div>';
    }

    function barHtml() {
      const tf = textFieldFn();
      const filter = tf ? tf({ className: 'team-ftree__filter', ariaLabel: jt('team.projectFiles.filterLabel', 'Filter files'),
        placeholder: jt('team.projectFiles.filterPlaceholder', 'Filter files…'), spellcheck: false, value: s.filter, dataset: { 'ftree-filter': 'true' } }) : '';
      const collapse = inv().actionButton({ variant: 'ghost', size: 'sm', className: 'team-ftree__collapse',
        label: jt('team.projectFiles.collapseAll', 'Collapse all'), title: jt('team.projectFiles.collapseAllTitle', 'Collapse all folders'),
        disabled: s.expanded.size === 0, dataset: { 'ftree-action': 'collapse-all' } });
      return '<div class="team-ftree__bar" data-ftree-bar="true" style="display:flex;align-items:center;gap:6px;margin-bottom:6px">' + filter + collapse + '</div>';
    }

    function treeHtml() {
      const rows = visibleRows(folded(), s.expanded, s.filter);
      if (!rows.some((row) => row.path === s.focus)) s.focus = rows.length ? rows[0].path : '';
      if (!rows.length && s.filter.trim()) return stateHtml('', jt('team.projectFiles.noMatches', 'No matching files.'), '', true);
      const last = s.entries.length ? s.entries[s.entries.length - 1].path : '';
      const complete = s.next === null;
      const label = jt('team.projectFiles.treeLabel', 'Files in {project}', { project: projectName || jt('team.projects.unnamed', 'A project') });
      return '<div class="team-ftree" role="tree" aria-label="' + escapeHtml(label) + '">' + rows.map((row) => rowHtml(row, last, complete)).join('') + '</div>' + footHtml();
    }

    function html() {
      switch (s.status) {
        case 'loading': return stateHtml(jt('team.projectFiles.loading', 'Reading the list of files…'), '', '', true);
        case 'empty': return stateHtml(jt('team.projectFiles.empty', 'No files yet.'), jt('team.projectFiles.emptyMore', 'Files appear here when someone uploads a folder or Jenny writes one.'));
        case 'unavailable': return stateHtml('', jt('team.projects.filesUnsupported',
          'This team’s host cannot give Jenny confined access to files yet, so Jenny can talk in this project but cannot read, change, upload or download its files. Conversations and the channel work.'));
        case 'failed': return stateHtml(words.errorText(s.error), '', '<br>' + actionBtn('retry', jt('team.chat.tryAgain', 'Try again')));
        default: return barHtml() + '<div class="team-ftree__list" data-ftree-list="true">' + treeHtml() + '</div>';
      }
    }

    const rowEls = () => (host ? [...host.querySelectorAll('.team-ftree__row')] : []);
    const rowByPath = (path) => rowEls().find((el) => el.dataset.ftreePath === path) || null;

    function focusRow(path) {
      const el = rowByPath(path);
      if (!el) return false;
      for (const other of rowEls()) other.tabIndex = other === el ? 0 : -1;
      s.focus = path;
      el.focus({ preventScroll: false });
      return true;
    }
    function focusMore() {
      if (!host || !host.contains(host.ownerDocument.activeElement)) return;
      const button = host.querySelector('[data-ftree-action="more"]');
      if (button) button.focus();
    }

    function paint() {
      if (!host || s.disposed) return;
      const doc = host.ownerDocument;
      const filterEl = host.querySelector('[data-ftree-filter="true"]');
      const listEl = host.querySelector('[data-ftree-list="true"]');
      const inFilter = Boolean(filterEl && doc.activeElement === filterEl);
      if (s.status === 'ready' && listEl) {
        const hadRow = listEl.contains(doc.activeElement);
        listEl.innerHTML = treeHtml();
        const collapseBtn = host.querySelector('[data-ftree-action="collapse-all"]');
        if (collapseBtn) collapseBtn.disabled = s.expanded.size === 0;
        if (hadRow && !inFilter && !focusRow(s.focus)) { const first = listEl.querySelector('button:not([disabled])'); if (first) first.focus(); }
      } else {
        const had = host.contains(doc.activeElement) && doc.activeElement !== host;
        host.innerHTML = html();
        if (had && !focusRow(s.focus)) { const first = host.querySelector('button:not([disabled])'); if (first) first.focus(); }
      }
      onChange();
    }

    // ------------------------------------------------------------ actions

    function toggle(path, force) {
      const open = force === undefined ? !s.expanded.has(path) : force;
      if (open) s.expanded.add(path); else s.expanded.delete(path);
      s.focus = path;
      paint();
      focusRow(path);
      return true;
    }

    /** Marks `path` as the shown file and opens every folder on its way. */
    function select(path) {
      s.selected = path;
      for (let dir = parentOf(path); dir; dir = parentOf(dir)) s.expanded.add(dir);
      if (rowByPath(path) || !host) s.focus = path;
      paint();
    }

    function activate(el) {
      const path = el.dataset.ftreePath;
      if (el.dataset.ftreeKind === 'dir') { toggle(path); return; }
      s.focus = path;
      onOpen(path);
    }

    function move(el) {
      if (el) focusRow(el.dataset.ftreePath);
      return true;
    }

    // Right on a folder: open it, or step to its first child (the row after it, when that row is inside it).
    function stepIn(row, next) {
      const path = row.dataset.ftreePath;
      if (!s.expanded.has(path)) return toggle(path, true);
      return move(next && parentOf(next.dataset.ftreePath) === path ? next : null);
    }

    // Left on an open folder folds it; anywhere else it steps to the folder the row is in.
    function navigate(key, row) {
      const rows = rowEls();
      const i = rows.indexOf(row);
      const path = row.dataset.ftreePath;
      const open = row.dataset.ftreeKind === 'dir' && s.expanded.has(path);
      switch (key) {
        case 'ArrowDown': return move(rows[i + 1]);
        case 'ArrowUp': return move(rows[i - 1]);
        case 'Home': return move(rows[0]);
        case 'End': return move(rows[rows.length - 1]);
        case 'ArrowRight': return row.dataset.ftreeKind === 'dir' ? stepIn(row, rows[i + 1]) : false;
        case 'ArrowLeft': return open ? toggle(path, false) : move(rowByPath(parentOf(path)));
        default: return false;
      }
    }

    function collapseAll() {
      if (s.expanded.size === 0) return false;
      s.expanded.clear();
      paint();
      return true;
    }

    const triggerRefresh = () => (typeof onRefresh === 'function' ? onRefresh() : api.refresh());
    const isEditable = (path) => {
      const entry = s.entries.find((e) => e && e.kind === 'file' && e.path === path);
      return Boolean(entry && Number(entry.size || 0) <= INLINE_EDIT_MAX && !NON_TEXT_EXT.test(path));
    };
    const hasDownload = () => (typeof onDownload === 'function' ? (typeof canDownload === 'function' ? Boolean(canDownload()) : true) : Boolean(saveDialogOf(host)));

    async function downloadDirect(path) {
      const where = toastHost() || host;
      let answer;
      try { answer = await call('projectFileRead', { ...ids, path }); } catch (_error) { answer = null; }
      if (!s.disposed) await saveFileAnswer(where, path, answer);
    }

    function askAboutFile(path) {
      const where = toastHost() || host;
      if (typeof onAskFile === 'function' && onAskFile(path) !== false) return;
      const doc = host && host.ownerDocument;
      if (insertIntoComposer(doc, host, { text: '@' + path + ' ', path, teamId, projectId })) return;
      void copyText(where, '@' + path, jt('team.projectFiles.mentionCopied', 'File reference copied'));
    }

    const projectLabel = () => projectName || jt('team.projects.unnamed', 'A project');
    const unavailableWhy = () => (s.status === 'unavailable' ? jt('team.projectFiles.unavailable', 'Project files are not available on this team’s host.') : '');
    const writeWhy = () => unavailableWhy() || (typeof writeReason === 'function' ? String(writeReason() || '') : (typeof writer === 'function' && !writer() ? jt('team.projectFiles.editReader', 'Only writers can edit files in {project}.', { project: projectLabel() }) : ''));
    const uploadWhy = () => writeWhy() || (typeof uploading === 'function' && uploading() ? jt('team.projectFiles.uploadBusyShort', 'Wait for the current upload to finish.') : '');
    const editWhy = (path) => writeWhy() || (!isEditable(path) ? jt('team.projectFiles.editLimit', 'Only text files up to 512 KB can be edited here.') : '');
    const off = (why) => (why ? { disabled: true, description: why } : {});

    function writeItems(dir = '') {
      const out = [];
      if (typeof onNewFile === 'function') out.push({ value: 'new-file', label: jt('team.projectFiles.newFileMenu', 'New file…'), ...off(writeWhy()), action: () => onNewFile(dir) });
      if (typeof onUpload === 'function') out.push({ value: 'upload', label: jt('team.projectFiles.uploadMenu', 'Upload…'), ...off(uploadWhy()), action: () => onUpload(dir) });
      return out;
    }
    const treeMenuItems = (dir = '', withWrite = true) => {
      const w = withWrite ? writeItems(dir) : [];
      return [...w, ...(w.length ? [{ separator: true }] : []),
        { value: 'refresh', label: jt('team.projectFiles.refresh', 'Refresh'), action: () => { void triggerRefresh(); } },
        { value: 'collapse-all', label: jt('team.projectFiles.collapseAll', 'Collapse all'), disabled: s.expanded.size === 0, action: () => { collapseAll(); } }];
    };
    function menu(row, point) {
      const m = menuApi();
      if (!m || typeof m.show !== 'function') return;
      const path = row.dataset.ftreePath, where = toastHost() || host;
      const copyItems = [
        { value: 'copy-path', label: jt('team.projectFiles.copyPath', 'Copy path'), action: () => { void copyText(where, path, jt('team.projectFiles.pathCopied', 'Path copied')); } },
        { value: 'copy-name', label: jt('team.projectFiles.copyName', 'Copy name'), action: () => { void copyText(where, nameOf(path), jt('team.projectFiles.nameCopied', 'Name copied')); } },
      ];
      let items;
      if (row.dataset.ftreeKind === 'dir') {
        const openNow = s.expanded.has(path), w = writeItems(path);
        items = [{ value: 'toggle', label: openNow ? jt('team.projectFiles.collapse', 'Collapse') : jt('team.projectFiles.expand', 'Expand'), action: () => toggle(path, !openNow) },
          ...(w.length ? [{ separator: true }, ...w] : []), { separator: true }, ...copyItems, { separator: true }, ...treeMenuItems(path, false)];
      } else {
        items = [{ value: 'open', label: jt('team.projectFiles.openPreview', 'Open preview'), action: () => onOpen(path) },
          ...(typeof onEdit === 'function' ? [{ value: 'edit', label: jt('team.projectFiles.edit', 'Edit'), ...off(editWhy(path)), action: () => onEdit(path) }] : []),
          ...(hasDownload() ? [{ value: 'download', label: jt('team.preview.download', 'Download'), ...off(unavailableWhy()), action: () => { void (typeof onDownload === 'function' ? onDownload(path) : downloadDirect(path)); } }] : []),
          ...(typeof onViewChanges === 'function' ? [{ value: 'view-changes', label: jt('team.projectFiles.viewInChanges', 'View in Changes'), ...off(unavailableWhy()), action: () => onViewChanges(path) }] : []),
          ...copyItems, { value: 'ask-jenny', label: jt('team.projectFiles.askAboutFile', 'Ask Jenny about this file'), action: () => askAboutFile(path) }];
      }
      m.show({ anchorEl: point ? null : row, anchorX: point ? point.x : 0, anchorY: point ? point.y : 0, rootEl: host, restoreFocusTo: row,
        ariaLabel: jt('team.projectFiles.menuLabel', 'Actions for {name}', { name: nameOf(path) }), items });
    }

    function emptyMenu(point) {
      const m = menuApi();
      if (!m || typeof m.show !== 'function') return;
      m.show({ anchorX: point.x, anchorY: point.y, rootEl: host, restoreFocusTo: host,
        ariaLabel: jt('team.projectFiles.treeMenuLabel', 'File list actions'), items: treeMenuItems('', true) });
    }

    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-ftree-path], [data-ftree-action]') : null;
      if (!target || !host || !host.contains(target) || target.disabled) return;
      if (target.dataset.ftreeAction === 'more') { void more(); return; }
      if (target.dataset.ftreeAction === 'retry') { void load(); return; }
      if (target.dataset.ftreeAction === 'collapse-all') { collapseAll(); return; }
      if (target.dataset.ftreePath) activate(target);
    }
    function onInput(event) {
      const target = event.target;
      if (!target || !target.dataset || target.dataset.ftreeFilter !== 'true' || !host || !host.contains(target)) return;
      s.filter = String(target.value || '');
      paint();
    }
    function onKeydown(event) {
      if (event.target && event.target.dataset && event.target.dataset.ftreeFilter === 'true') {
        if (event.key === 'Escape' && s.filter) { event.preventDefault(); event.stopPropagation(); s.filter = ''; event.target.value = ''; paint(); }
        else if (event.key === 'ArrowDown') { const first = rowEls()[0]; if (first) { event.preventDefault(); focusRow(first.dataset.ftreePath); } }
        return;
      }
      const row = event.target && event.target.closest ? event.target.closest('.team-ftree__row') : null;
      if (!row || !host.contains(row)) return;
      if (isMenuKey(event)) {
        event.preventDefault();
        menu(row, null);
        return;
      }
      if (navigate(event.key, row)) event.preventDefault();
    }
    function onContextMenu(event) {
      if (!host || !host.contains(event.target)) return;
      if (event.target.closest && event.target.closest('input, textarea')) return;
      const row = event.target.closest ? event.target.closest('.team-ftree__row') : null;
      if (row && host.contains(row)) {
        event.preventDefault();
        menu(row, { x: event.clientX, y: event.clientY });
        return;
      }
      event.preventDefault();
      emptyMenu({ x: event.clientX, y: event.clientY });
    }
    const listeners = [['click', onClick], ['input', onInput], ['keydown', onKeydown], ['contextmenu', onContextMenu]];

    function unmount() {
      if (!host) return;
      for (const [type, fn] of listeners) host.removeEventListener(type, fn);
      host = null;
    }

    const api = {
      /** Draws into `container` (its listeners move with it); reads the first page when nothing was read yet. */
      mount(container) {
        unmount();
        if (s.disposed || !container) return;
        host = container;
        for (const [type, fn] of listeners) host.addEventListener(type, fn);
        if (s.status === 'loading' && !s.busy) void load(); else paint();
      },
      unmount, load,
      // Reads the first page again, then as many more as were loaded before, so loaded pages do not fall away.
      async refresh() {
        const had = s.entries.length;
        await read(false, true);
        s.refilling = true;
        for (let before = -1; !s.disposed && s.status === 'ready' && s.next !== null && s.entries.length < had && s.entries.length !== before && !s.moreError;) { before = s.entries.length; await read(true); }
        s.refilling = false;
      },
      more, select, collapseAll, focusRow,
      focusSelected: () => focusRow(s.selected) || focusRow(s.focus),
      /** Whether a loaded entry (file or folder) has this path, compared without case. */
      has(path) { const low = String(path).toLowerCase(); return s.entries.some((entry) => entry && String(entry.path).toLowerCase() === low); },
      counts: () => ({ status: s.status, loaded: s.entries.length, total: s.total, complete: s.next === null }),
      snapshot: () => ({ status: s.status, entries: s.entries.slice(), next: s.next, total: s.total, capped: s.capped, error: s.error,
        expanded: [...s.expanded], selected: s.selected, filter: s.filter }),
      dispose() { if (s.disposed) return; s.disposed = true; s.token += 1; unmount(); },
    };
    return api;
  }

  // ------------------------------------------------------------ the open entry

  /** The `team:file-preview` detail for a project's files (null when the ids or the path are not well formed). */
  function detailFor({ teamId, projectId, path = '', projectName = '', line = null } = {}) {
    if (typeof teamId !== 'string' || !teamId || !PROJECT_ID.test(String(projectId)) || (path !== '' && !isPath(path))) return null;
    return { kind: KIND, teamId, projectId, path, projectName: String(projectName || '').slice(0, 200), ...(path && Number.isSafeInteger(line) && line >= 1 ? { line } : {}) }; // `line`: open the file there
  }

  /** Asks the Team view to show a project's files (and `path` in them) in its preview column; false when nothing was sent. */
  function open({ from, ...where } = {}) {
    const detail = detailFor(where);
    const view = from && from.ownerDocument && from.ownerDocument.defaultView;
    if (!detail || !view || typeof from.dispatchEvent !== 'function') return false;
    from.dispatchEvent(new view.CustomEvent(EVENT, { bubbles: true, detail }));
    return true;
  }

  // PAGE and PATH_MAX are the host's list page (VIEW_LIMITS.pageSize) and path length; exported for the parity test.
  return { KIND, PAGE, PATH_MAX, createExplorer, detailFor, open, foldTree, soFar, visibleRows, isPath, nameOf, parentOf, copyText, say, toastMs, saveDialogOf, saveFileAnswer, insertIntoComposer };
});
