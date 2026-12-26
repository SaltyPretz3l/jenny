/* Team tab: the Live tab's pane (row 271): the bar, the stage's
 * states, the footer and one read cycle at a time. What to show and its bytes: renderer-team-project-live-source.js; how it is
 * drawn: renderer-team-project-live-stage.js. Read only: it writes no file and answers no approval. Names and paths are
 * other members' data: they are only ever set as text. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-live-source'), require('./renderer-team-project-live-stage'), require('./renderer-team-project-live-point'));
    return;
  }
  root.rendererTeamProjectLive = factory(root.rendererTeamProjectLiveSource, root.rendererTeamProjectLiveStage, root.rendererTeamProjectLivePoint);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (source, stages, points) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  let nodeButton;
  const inv = () => globalThis.inventory || {};
  const actionButton = (o) => (inv().actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  function lazy(global, file) { if (globalThis[global]) return globalThis[global]; try { return require(file); } catch (_error) { return null; } }
  const segmentedApi = () => (typeof inv().segmentedControl === 'function' ? inv().segmentedControl : lazy('inventorySegmentedControl', '../inventory/segmented-control'));

  const GAP_MS = 400; // at least this long from one read cycle to the next: a turn writes many files
  const SKELETON_MS = 150;
  const PUSH_PATHS = 16; // the most a push names (services/team/project-answers.js): a full list may leave some out
  const RELOAD = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.75"/><path d="M13.3 2.4v2.9h-2.9"/></svg>';
  const WIDE = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 3H13v3.5M6.5 13H3V9.5M13 3 9 7M3 13l4-4"/></svg>';
  const RESET = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3"/><circle cx="8" cy="8" r="1.6"/></svg>';
  const FILE_HTML = '<span class="team-live__name" dir="auto"></span><span class="inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span>';
  let panes = 0;

  const kindWord = (kind) => (kind === 'page' ? jt('team.live.kindPage', 'Web page') : kind === 'image' ? jt('team.live.kindImage', 'Picture')
    : kind === 'model' ? jt('team.live.kindModel', '3D model') : '');

  // The stage's words when a file could not be drawn and there is no earlier version of it to keep.
  function failedWords(reason) {
    if (reason === 'no_bundle') return jt('team.live.viewerMissing', 'The 3D view could not be loaded.');
    if (reason === 'no_gpu') return jt('team.live.noGpu', 'This PC can’t open a 3D view.');
    if (reason === 'compressed') return jt('team.live.compressed', 'Jenny can’t open compressed models. Export it without compression.');
    if (reason === 'too_big') return jt('team.live.tooDetailed', 'This model is too detailed to show here.');
    if (reason === 'empty') return jt('team.live.modelEmpty', 'This model has nothing to draw.');
    return jt('team.live.notDrawn', 'This file could not be drawn.');
  }

  // `o`: { el, doc, frame (the conversation's grid), teamId, projectId, projectName(), call(method, payload),
  // listen(fn) -> unsubscribe, approvals(), online(), nameOf(id), timeText(iso), errorText(error), openFile(path), mayPoint(), onPoint(text) }.
  // Optional: frameUtils and gapMs (tests).
  function createLivePane(o) {
    const { el, teamId, projectId } = o;
    const doc = o.doc || el.ownerDocument;
    const win = doc.defaultView;
    const gap = Number.isFinite(o.gapMs) ? o.gapMs : GAP_MS;
    const segId = 'team-live-version-' + (panes += 1);
    const host = { call: o.call, teamId, projectId, cache: source.createCache() };
    const online = () => (typeof o.online === 'function' ? o.online() !== false : true);
    const approvals = () => (typeof o.approvals === 'function' ? o.approvals() : []) || [];
    const project = () => (typeof o.projectName === 'function' && o.projectName()) || jt('team.projects.unnamed', 'A project');
    const s = { visible: false, disposed: false, wide: false, online: true, menuOpen: false,
      pinned: '', shown: '', viewPath: '', deps: [], rows: [], rowsFresh: false, choose: true, moves: 0, pushes: 0,
      version: 'now', proposal: null, approvalsKey: '', targets: [],
      drawnSig: '', drawnDeps: [], notLoaded: [], failed: false, said: '', state: '', stateKey: '',
      token: 0, running: -1, dirty: false, timer: 0, skeleton: 0, lastStart: 0, segKey: '' };

    // ---------------------------------------------------------- the bar, the stage and the footer, built once

    function make(tag, className, text) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    }
    // The inventory's markup read into nodes (its values are escaped there).
    function fromMarkup(markup) {
      const parsed = new win.DOMParser().parseFromString(markup, 'text/html');
      return doc.importNode(parsed.body.firstElementChild, true);
    }
    const button = (action, options) => fromMarkup(actionButton({ variant: 'ghost', size: 'sm', dataset: { 'live-action': action }, ...options }));
    const iconButton = (action, label, glyph) => button(action, { className: 'btn--icon', ariaLabel: label, title: label, trustedHtml: glyph });

    const bar = make('div', 'team-live__bar');
    const fileButton = button('file', { className: 'team-live__file', ariaHaspopup: 'menu', trustedHtml: FILE_HTML });
    const nameEl = fileButton.querySelector('.team-live__name');
    const kindEl = make('span', 'team-live__kind');
    const dot = make('span'); // its class is `paintBar`'s
    dot.setAttribute('aria-hidden', 'true');
    const resetButton = iconButton('reset', jt('team.live.reset', 'Reset view'), RESET);
    const reloadButton = iconButton('reload', jt('team.live.reload', 'Reload'), RELOAD);
    const wideButton = iconButton('wide', jt('team.live.wider', 'Make wider'), WIDE);
    const pointButton = button('point', { label: jt('team.live.point', 'Point') });
    resetButton.hidden = true;
    fileButton.setAttribute('aria-expanded', 'false');
    wideButton.setAttribute('aria-pressed', 'false');
    bar.append(fileButton, kindEl, make('span', 'team-live__gap'), dot, resetButton, pointButton, reloadButton, wideButton);

    const stageEl = make('div', 'team-live__stage');
    const layers = make('div', 'team-live__layers');
    const stateEl = make('div', 'team-live__state');
    stateEl.hidden = true;
    stageEl.append(layers, stateEl);

    const foot = make('div', 'team-live__foot');
    const footText = make('span', 'team-live__text');
    const notLoadedEl = make('span', 'team-live__notloaded');
    const followButton = button('follow', { label: jt('team.live.follow', 'Follow newest') });
    const versionSlot = make('span', 'team-live__version');
    foot.append(footText, notLoadedEl, followButton, versionSlot);
    foot.hidden = true;
    const status = make('span', 'sr-only');
    status.setAttribute('role', 'status');
    el.replaceChildren(bar, stageEl, foot, status);

    const stage = stages.createStage({ host: layers, doc, frameUtils: o.frameUtils,
      onViewError: (reason) => dropDrawing(reason), onNavigatedAway: () => dropDrawing('unreadable') });

    const pointer = points.createPointer({ el, layers, button: pointButton, status, stage, may: () => (typeof o.mayPoint === 'function' ? o.mayPoint() === true : false),
      onPoint: (words) => { if (o.onPoint) o.onPoint(words); }, changed: () => paintChrome() });

    // ---------------------------------------------------------- drawing the pane's own parts

    function stateNodes(kind, arg) {
      if (kind === 'loading') return [0, 1].map(() => { const line = make('span', 'skeleton'); line.classList.add('skeleton--row'); return line; });
      const box = make('div', 'team-preview__state');
      const retry = () => button('retry', { variant: 'secondary', label: jt('team.chat.tryAgain', 'Try again') });
      if (kind === 'empty') box.append(make('b', '', jt('team.live.emptyTitle', 'Nothing to show yet')),
        doc.createTextNode(jt('team.live.emptyMore', 'When Jenny or a teammate changes a web page, picture or 3D model in this project, it shows here.')));
      else if (kind === 'gone') box.append(jt('team.live.gone', 'This file is no longer in the project.'));
      else if (kind === 'large') box.append(make('p', '', jt('team.live.tooLarge', 'This file is over 4 MB, too big to show here.')),
        button('open-file', { variant: 'secondary', label: jt('team.live.openInFiles', 'Open in Files') }));
      else if (kind === 'unsupported') box.append(arg ? jt('team.live.unsupported', 'Jenny can’t draw .{ext} files. Export it as .glb and it shows here.', { ext: arg })
        : jt('team.live.otherKind', 'Jenny can’t draw this kind of file.'));
      else if (kind === 'error') box.append(make('p', '', arg || failedWords('')), retry());
      else box.append(make('p', '', failedWords(arg)), retry());
      return [box];
    }
    // '' takes the state off the stage.
    function setState(kind, arg = '') {
      const key = kind + '\u0000' + arg;
      if (key === s.stateKey) return;
      s.stateKey = key;
      s.state = kind;
      stateEl.hidden = !kind;
      stateEl.toggleAttribute('aria-busy', kind === 'loading');
      stateEl.replaceChildren(...(kind ? stateNodes(kind, arg) : []));
    }

    const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };

    function updatedWords() {
      const row = stage.path() ? s.rows.find((r) => r && !r.reverted && source.samePath(r.path, s.viewPath)) : null;
      if (!row) return '';
      const time = o.timeText ? String(o.timeText(row.at) || '') : '';
      if (!time) return '';
      const who = source.authorOf(row, o.nameOf, jt('team.live.jenny', 'Jenny'));
      const updated = jt('team.live.updated', 'Updated {time}', { time });
      return who ? updated + ' · ' + who : updated;
    }
    function footWords() {
      if (pointer.on()) return pointer.hint();
      if (!s.online && !stage.path()) return jt('team.live.offlineEmpty', 'The team is offline.');
      if (!s.online) return jt('team.live.offline', 'The team is offline. This is the last version you had.');
      if (s.version === 'allowed' && s.proposal) return jt('team.live.notSaved', 'Not saved yet');
      if (s.failed) return jt('team.live.keptOld', 'The newest version could not be drawn. Showing the one before.');
      if (s.pinned) return [updatedWords(), jt('team.live.staying', 'Staying on this file')].filter(Boolean).join(' · ');
      return stage.path() ? [updatedWords(), jt('team.live.following', 'Showing the newest change')].filter(Boolean).join(' · ') : '';
    }

    function paintVersion() {
      const p = s.proposal;
      const key = p ? String(p.text === null) : '';
      const seg = segmentedApi();
      if (key === s.segKey) {
        if (p && seg) seg.sync(versionSlot.firstElementChild, s.version);
        return;
      }
      s.segKey = key;
      const markup = p && seg ? seg({ id: segId, className: 'inv-segmented--compact', value: s.version, ariaLabel: jt('team.live.versionLabel', 'Version'), options: [
        { value: 'now', label: jt('team.live.now', 'Now') },
        { value: 'allowed', label: jt('team.live.ifAllowed', 'If allowed'), disabled: p.text === null,
          tooltip: p.text === null ? jt('team.live.onlyOnceSaved', 'This change can only be shown once it is saved.') : undefined }] }) : '';
      versionSlot.replaceChildren(...(markup ? [fromMarkup(markup)] : []));
    }

    function paintFoot() {
      const words = footWords();
      text(footText, words);
      const off = stage.path() ? s.notLoaded : [];
      text(notLoadedEl, off.length ? jtn('team.live.notLoaded', off.length, {}, '1 linked file not loaded', '{count} linked files not loaded') : '');
      notLoadedEl.title = off.join('\n');
      followButton.hidden = !s.pinned;
      paintVersion();
      foot.hidden = !words && !off.length && !s.pinned && !s.proposal;
    }

    function paintBar() {
      const path = s.viewPath || s.shown;
      text(nameEl, path ? source.baseName(path) : jt('team.live.noFile', 'No file yet'));
      fileButton.title = path || jt('team.live.chooseFile', 'Choose a file');
      text(kindEl, kindWord(source.kindOf(path)));
      resetButton.hidden = stage.kind() !== 'model';
      const busy = s.running === s.token;
      dot.className = 'status-dot status-dot--' + (!s.online ? 'muted' : busy ? 'active' : stage.path() ? 'ok' : 'muted');
    }

    function paintChrome() {
      if (s.disposed) return;
      pointer.paint();
      paintBar();
      paintFoot();
    }

    function applyWide() {
      if (!o.frame) return;
      if (s.wide && s.visible && !s.disposed) o.frame.setAttribute('data-live-wide', 'true');
      else o.frame.removeAttribute('data-live-wide');
    }
    function toggleWide() {
      s.wide = !s.wide;
      const label = s.wide ? jt('team.live.narrower', 'Make narrower') : jt('team.live.wider', 'Make wider');
      wideButton.setAttribute('aria-pressed', String(s.wide));
      wideButton.setAttribute('aria-label', label);
      wideButton.title = label;
      applyWide();
    }

    function announce(path) {
      if (s.said && !source.samePath(s.said, path)) status.textContent = source.baseName(path);
      s.said = path;
    }

    function forgetDrawing() {
      s.drawnSig = '';
      s.drawnDeps = [];
      s.notLoaded = [];
      s.failed = false;
    }
    function clearStage() {
      stage.clear();
      forgetDrawing();
    }
    function dropDrawing(reason) {
      if (s.disposed) return;
      clearStage();
      setState('failed', reason);
      paintChrome();
    }

    // ---------------------------------------------------------- the read cycle

    // False when there is nothing more to do this cycle.
    async function chooseShown(excluded, stale) {
      s.choose = false;
      const mark = s.moves;
      const heard = s.pushes;
      const picked = await source.choose(host, excluded);
      if (stale()) { s.choose = true; return false; }
      if (picked.changes) Object.assign(s, { rows: picked.changes, rowsFresh: heard === s.pushes });
      if (picked.error) {
        s.choose = true;
        if (!stage.path()) setState('error', o.errorText ? String(o.errorText(picked.error)) : '');
        return false;
      }
      if (mark === s.moves) s.shown = picked.path; // a push that moved the view meanwhile is newer than this list
      return true;
    }

    // A read that gave no content. 'gone': the followed file is not there, so another is chosen.
    function notReadable(content, path, proposed) {
      if (content.reason === 'not_found' && !s.pinned && !proposed) return 'gone';
      if (content.reason === 'error') {
        if (stage.path() === path) s.failed = true;
        else { clearStage(); setState('error', o.errorText ? String(o.errorText(content.error)) : ''); }
        return '';
      }
      clearStage();
      if (content.reason === 'not_found') setState('gone');
      else if (content.reason === 'too_large') setState('large');
      else setState('unsupported', source.unsupportedExt(path));
      return '';
    }

    async function draw(content, stale) {
      if (content.sig === s.drawnSig && stage.path() === content.path && !stage.wantsRedraw()) { s.failed = false; setState(''); return; }
      // A model is swapped inside its view: until that load answers, what the view holds is not known.
      if (content.kind === 'model' && stage.path() === content.path) s.drawnSig = '';
      const result = await stage.draw(content);
      if (result.stale || stale()) return;
      if (!result.ok) {
        if (stage.path() === content.path) { s.failed = true; return; }
        clearStage();
        setState('failed', result.reason);
        return;
      }
      if (content.drawn) await content.drawn();
      if (stale()) return;
      Object.assign(s, { drawnSig: content.sig, drawnDeps: content.deps, notLoaded: content.notLoaded, failed: false });
      if (source.samePath(content.path, s.shown)) s.deps = content.deps;
      setState('');
      announce(content.path);
      if (s.rowsFresh) return;
      const heard = s.pushes;
      const rows = await source.readChanges(host);
      if (rows && !stale()) Object.assign(s, { rows, rowsFresh: heard === s.pushes });
    }

    async function drawShown(stale) {
      const shown = s.shown;
      const moved = () => stale() || shown !== s.shown;
      const reader = source.createReader(host);
      const approval = source.pickApproval(approvals(), { shown, deps: s.deps, following: !s.pinned });
      const proposal = await source.proposalFor(approval, reader);
      if (moved()) return '';
      s.proposal = proposal;
      if (!proposal || proposal.text === null) s.version = 'now';
      const over = s.version === 'allowed' ? proposal : null;
      if (over) reader.replace(over.path, over.text, over.sha);
      const usedByShown = over && [shown, ...s.deps].some((path) => path && source.samePath(path, over.path));
      const path = over && !usedByShown ? over.path : shown;
      s.viewPath = path;
      if (!path) { clearStage(); setState('empty'); return ''; }
      paintChrome(); // the choice an approval offers does not wait for the drawing
      const known = stage.path() === path ? s.drawnDeps : [];
      const content = await source.prepare({ reader, path, known, DOMParser: win.DOMParser });
      if (moved()) return '';
      if (!content.ok) return notReadable(content, path, over);
      await draw(content, stale);
      if (!over && !moved()) await offerFor(approval, reader, moved);
      return '';
    }

    // The files a page uses are only known once it is drawn: an approval of one of them is offered then.
    async function offerFor(before, reader, moved) {
      const approval = source.pickApproval(approvals(), { shown: s.shown, deps: s.deps, following: !s.pinned });
      if (approval === before) return;
      const proposal = await source.proposalFor(approval, reader);
      if (!moved()) s.proposal = proposal;
    }

    async function cycle(token) {
      const stale = () => s.disposed || !s.visible || token !== s.token;
      const excluded = [];
      for (;;) {
        if (!s.pinned && (s.choose || !s.shown) && !(await chooseShown(excluded, stale))) return;
        const outcome = await drawShown(stale);
        if (outcome !== 'gone') return;
        excluded.push(s.shown);
        s.shown = '';
        s.deps = [];
        if (excluded.length > 3) { clearStage(); setState('empty'); return; }
      }
    }

    function stopSkeleton() {
      win.clearTimeout(s.skeleton);
      s.skeleton = 0;
    }
    async function run() {
      s.timer = 0;
      if (s.disposed || !s.visible || !s.online) return;
      const token = s.token;
      Object.assign(s, { running: token, dirty: false, lastStart: Date.now() });
      stopSkeleton();
      if (!stage.path()) s.skeleton = win.setTimeout(() => { if (!stage.path() && (!s.state || s.state === 'empty')) setState('loading'); }, SKELETON_MS);
      paintChrome();
      try {
        await cycle(token);
      } catch (error) {
        if (token === s.token && !s.disposed) { if (stage.path()) s.failed = true; else setState('failed'); }
      }
      if (s.running !== token || s.disposed) return; // abandoned: the newer cycle owns the pane
      s.running = -1;
      if (token !== s.token) return;
      stopSkeleton();
      if (s.state === 'loading') setState('');
      paintChrome();
      if (s.dirty) schedule();
    }
    function schedule() {
      if (s.timer || s.running === s.token) return; // the running cycle schedules the one more when it ends
      s.timer = win.setTimeout(() => { void run(); }, Math.max(0, s.lastStart + gap - Date.now()));
    }
    function request() {
      if (s.disposed || !s.visible || !s.online) return;
      s.dirty = true;
      schedule();
    }
    // Whatever is being read or drawn no longer counts.
    function abandon() {
      s.token += 1;
      win.clearTimeout(s.timer);
      s.timer = 0;
      stopSkeleton();
      stage.cancel();
    }
    // A person's choice: it does not wait for the cycle running.
    function restart(change) {
      abandon();
      s.failed = false;
      change();
      if (s.state === 'loading') setState('');
      paintChrome();
      request();
    }

    // ---------------------------------------------------------- what the person chooses

    const follow = () => restart(() => Object.assign(s, { pinned: '', choose: true, version: 'now' }));
    function pin(path) {
      restart(() => {
        if (!source.samePath(path, s.shown)) s.deps = [];
        Object.assign(s, { pinned: path, shown: path, viewPath: path, choose: false, version: 'now', rowsFresh: false });
      });
    }
    const reload = () => restart(() => { host.cache.clear(); Object.assign(s, { drawnSig: '', rowsFresh: false, choose: s.choose || !s.shown }); });

    const menuApi = () => inv().contextMenu || lazy('inventoryContextMenu', '../inventory/context-menu');
    const setMenuOpen = (open) => { s.menuOpen = open; fileButton.setAttribute('aria-expanded', String(open)); };
    function hideMenu() {
      if (!s.menuOpen) return;
      setMenuOpen(false);
      const api = menuApi();
      if (api) api.hide({ restoreFocus: false });
    }
    async function openMenu() {
      const api = menuApi();
      if (!api) return;
      if (s.menuOpen) { setMenuOpen(false); api.hide(); return; }
      const token = s.token;
      setMenuOpen(true);
      const [changes, files] = await Promise.all([source.readChanges(host), source.readEntries(host)]);
      if (s.disposed || !s.visible || token !== s.token || !s.menuOpen) { if (!s.disposed) setMenuOpen(false); return; }
      const paths = source.menuPaths(changes, files.entries);
      const items = [{ label: jt('team.live.follow', 'Follow newest'), toggle: true, checked: !s.pinned, action: follow }, ...(paths.length ? [{ separator: true }] : []),
        ...paths.map((path) => ({ label: source.baseName(path), description: source.folderOf(path), action: () => pin(path) }))];
      api.show({ anchorEl: fileButton, rootEl: fileButton, restoreFocusTo: fileButton, placement: 'below', className: 'team-live-menu',
        ariaLabel: jt('team.live.chooseFile', 'Choose a file'), items, onHide: () => setMenuOpen(false) });
    }

    const ACTIONS = {
      file: () => { void openMenu(); },
      follow,
      reload,
      retry: reload,
      reset: () => stage.resetView(),
      point: pointer.toggle,
      wide: toggleWide,
      'open-file': () => { if (o.openFile) o.openFile(s.viewPath || s.shown); },
    };
    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-live-action]') : null;
      if (!target || target.disabled || !el.contains(target) || s.disposed) return;
      const action = ACTIONS[target.dataset.liveAction];
      if (action) action();
    }
    function onVersion(event) {
      const d = event.detail;
      if (!d || d.id !== segId || d.value === s.version) return;
      restart(() => { s.version = d.value === 'allowed' ? 'allowed' : 'now'; });
    }

    function onPush(event) {
      if (s.disposed || !event || event.type !== 'changes' || event.team_id !== teamId || event.project_id !== projectId) return;
      const paths = Array.isArray(event.paths) ? event.paths : [];
      s.rowsFresh = false;
      s.pushes += 1;
      const cut = paths.length >= PUSH_PATHS;
      if (paths.length && !cut) host.cache.drop(paths); else host.cache.clear();
      if (!paths.length) {
        if (!s.pinned) s.choose = true;
      } else {
        const next = source.pushAction(paths, { shown: s.shown, deps: s.deps, pinned: s.pinned });
        if (next.action === 'none' && !cut) return;
        if (next.action === 'switch' && !source.samePath(next.path, s.shown)) {
          Object.assign(s, { shown: next.path, deps: [], version: 'now' });
          s.moves += 1;
        }
      }
      request();
    }

    const seg = segmentedApi();
    const uninstallSeg = !doc.__invSegmentedHandlersInstalled && seg && typeof seg.initSegmentedHandlers === 'function' ? seg.initSegmentedHandlers(el) : null;
    el.addEventListener('click', onClick);
    el.addEventListener('inv-segmented-change', onVersion);
    const off = typeof o.listen === 'function' ? o.listen(onPush) : null;
    paintChrome();

    function hide() {
      s.visible = false;
      host.cache.clear();
      abandon();
      hideMenu();
      clearStage();
      pointer.stop();
      setState('');
      applyWide();
    }

    return {
      /** No argument: follow the newest change. `{ path }`: show that file and stay on it. */
      show(opts) {
        if (s.disposed) return;
        el.setAttribute('aria-label', jt('team.live.label', 'Live view of {project}', { project: project() }));
        const path = source.normalizePath(opts && opts.path);
        if (path) pin(path); else follow();
      },
      // Called on every draw of the conversation: it only acts on a change.
      paint(visible) {
        if (s.disposed) return;
        if (!visible) { if (s.visible) hide(); return; }
        const now = online();
        const key = source.approvalsKey(approvals());
        const appeared = !s.visible;
        const changed = appeared || now !== s.online || key !== s.approvalsKey;
        if (!changed) return;
        if (key !== s.approvalsKey) {
          const targets = approvals().map(source.targetOf).filter(Boolean);
          host.cache.drop([...s.targets, ...targets]); // an answered write is on disk
          s.targets = targets;
        }
        if (!s.online) host.cache.clear(); // pushes were missed
        if (now && !s.online && !s.pinned) s.choose = true; // pushes are not replayed after a disconnect
        Object.assign(s, { visible: true, online: now, approvalsKey: key });
        if (appeared) applyWide();
        if (!now) { abandon(); if (s.state === 'loading') setState(''); }
        paintChrome();
        request();
      },
      dispose() {
        if (s.disposed) return;
        hide();
        s.disposed = true;
        pointer.dispose();
        stage.dispose();
        el.removeEventListener('click', onClick);
        el.removeEventListener('inv-segmented-change', onVersion);
        if (typeof uninstallSeg === 'function') uninstallSeg();
        if (typeof off === 'function') off();
        el.replaceChildren();
      },
    };
  }

  return { createLivePane };
});
