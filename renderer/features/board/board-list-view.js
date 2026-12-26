/* renderer/features/board/board-list-view.js - the Board's left column: the project's boards (UMD).
 *
 * Three-band flex layout inside [data-wb-view="boards"] (spec BOARD_SIDEBAR_PANEL_SPEC_2026-12-16):
 *   .board-list__top     sticky project heading (menu button when a project switcher or team is available)
 *   .board-list__scroll  boards sorted by updated_at desc (or loading/error/empty), then .board-list__deleted-slot
 *   .board-list__footer  pinned count line (or cap reason) and optional team privacy line directly below it
 *
 * New board (+) lives in the Boards workbench header and collapsed strip; Import board… lives at the top of
 * the Boards header More menu (and both appear inline in the empty state). Each row shows its name, a quiet
 * relative timestamp (via rendererChatsPanelTree.formatSessionTime), and one hover/focus "…" button (plus
 * right-click and F2) opening the row's context menu (Rename, Duplicate, Export submenu, optional Copy to a
 * team project…, Delete). Names go into the DOM through textContent only. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererBoardListView = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const NAME_MAX = 200;
  const CHEVRON = '<span class="board-list__chevron inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span>';
  const DOTS_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><circle cx="3.25" cy="8" r="1.25" fill="currentColor"/><circle cx="8" cy="8" r="1.25" fill="currentColor"/><circle cx="12.75" cy="8" r="1.25" fill="currentColor"/></svg>';

  function stampOf(board) {
    const raw = board && (board.updated_at || board.created_at);
    const ms = typeof raw === 'number' ? raw : Date.parse(raw || '');
    return Number.isFinite(ms) ? ms : 0;
  }

  function sortBoards(list) {
    return (Array.isArray(list) ? list : []).slice().sort((a, b) => stampOf(b) - stampOf(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  function uniqueName(base, taken) {
    if (!taken.has(base)) return base;
    for (let n = 2; n < 1000; n += 1) {
      const candidate = `${base} ${n}`;
      if (!taken.has(candidate)) return candidate;
    }
    return base;
  }

  function refusalText(result) {
    if (result && typeof result.message === 'string' && result.message) return result.message; // a team board's own sentence
    switch (result && result.reason) {
      case 'invalid': return jt('board.error.name', 'A board name is 1 to 200 characters on one line.');
      case 'not_found': return jt('board.error.gone', 'This board no longer exists.');
      case 'read_only': return jt('board.error.readOnly', 'This board cannot be changed.');
      case 'limit': return jt('board.error.limit', 'This project already has the most boards it can hold.');
      default: return jt('board.error.failed', 'That did not work. Try again.');
    }
  }

  function createBoardListView(deps) {
    const doc = deps.document;
    const win = doc.defaultView || globalThis;
    const actionButton = deps.actionButton;
    const handlers = deps.handlers || {};

    const resolveMenu = () => deps.contextMenu || (win && win.inventoryContextMenu) || globalThis.inventoryContextMenu
      || (typeof require === 'function' ? (() => { try { return require('../../inventory/context-menu'); } catch (_e) { return null; } })() : null);
    const resolveFormatTime = () => deps.formatTime
      || (win && win.rendererChatsPanelTree && win.rendererChatsPanelTree.formatSessionTime)
      || (globalThis.rendererChatsPanelTree && globalThis.rendererChatsPanelTree.formatSessionTime) || null;

    const element = doc.createElement('nav');
    element.className = 'board-list';
    element.setAttribute('aria-label', jt('board.list.label', 'Boards'));
    element.setAttribute('data-board-list', '');

    const top = doc.createElement('div');
    top.className = 'board-list__top';
    const heading = doc.createElement('h2');
    heading.className = 'board-list__project';
    heading.setAttribute('data-board-project', '');
    top.appendChild(heading);

    const scroll = doc.createElement('div');
    scroll.className = 'board-list__scroll';
    const rows = doc.createElement('ul');
    rows.className = 'group-items board-list__rows';
    rows.setAttribute('data-board-rows', '');
    const loadingEl = doc.createElement('p');
    loadingEl.className = 'inv-empty-note board-list__empty';
    loadingEl.setAttribute('role', 'status');
    loadingEl.setAttribute('data-board-list-loading', '');
    loadingEl.hidden = true;
    const errorEl = doc.createElement('div');
    errorEl.className = 'board-list__error';
    errorEl.setAttribute('data-board-list-error', '');
    errorEl.hidden = true;
    const emptyEl = doc.createElement('div');
    emptyEl.className = 'board-list__empty-wrap';
    emptyEl.setAttribute('data-board-list-empty', '');
    emptyEl.hidden = true;
    const deletedSlot = doc.createElement('div');
    deletedSlot.className = 'board-list__deleted-slot';
    scroll.append(rows, loadingEl, errorEl, emptyEl, deletedSlot);

    const footer = doc.createElement('footer');
    footer.className = 'board-list__footer';
    const foot = doc.createElement('p');
    foot.className = 'board-list__foot';
    foot.setAttribute('data-board-count', '');
    element.append(top, scroll, footer);

    let projectButton = null; // kept across redraws so open state and focus stay
    let projectName = null;
    let projectTeam = null;
    let teamFoot = null;

    let latest = { project: null, boards: [], openId: '', limit: 20, loading: false, error: '', unavailable: false, canSwitchProject: false, creating: false };
    let sorted = [];
    let editing = '';
    let openMenuBoardId = '';
    let stale = false;
    let disposed = false;

    const why = (name) => (typeof latest.whyNot === 'function' ? String(latest.whyNot(name) || '') : '');
    const rowOf = (id) => Array.from(rows.children).find((row) => row.getAttribute('data-board-id') === id) || null;
    const menuButtonOf = (id) => { const row = rowOf(id); return row ? row.querySelector('[data-board-action="menu"]') : null; };

    function formatBoardTime(board) {
      const raw = board && (board.updated_at || board.created_at || '');
      const fmt = resolveFormatTime();
      if (!raw || typeof fmt !== 'function') return '';
      try { return String(fmt(raw) || ''); } catch (_e) { return ''; }
    }

    function chromeState() {
      const { boards, limit, unavailable, creating } = latest;
      const atLimit = unavailable === true || boards.length >= limit;
      const whyCreate = why('create'); // a member who may only look is told that, not to delete a board
      const capReason = unavailable === true
        ? jt('board.list.unavailable', 'Boards are not available right now.')
        : jt('board.list.limitReason', 'This project already has {limit} boards, the most it can hold. Delete one to add another.', { limit });
      const importOff = atLimit || Boolean(latest.importReason);
      return {
        atLimit,
        capReason,
        canCreate: !atLimit && !whyCreate && creating !== true,
        createLabel: jt('board.list.new', 'New board'),
        limitTitle: atLimit && !whyCreate ? capReason : '',
        createTitle: whyCreate || (atLimit ? capReason : '') || jt('board.list.newTitle', 'Add a board to this project'),
        canImport: !importOff,
        importLabel: jt('board.list.import', 'Import board…'),
        importTitle: atLimit && !whyCreate ? capReason : latest.importReason || jt('board.list.importTitle', 'Add a board from a .jennyboard or .canvas file'),
        onCreate: () => { if (typeof handlers.onCreate === 'function') handlers.onCreate(); },
        onImport: () => { if (typeof handlers.onImport === 'function') handlers.onImport(); },
      };
    }

    function buildRow(board, open) {
      const row = doc.createElement('li');
      row.className = open ? 'session-row board-row active' : 'session-row board-row';
      row.setAttribute('data-board-id', board.id);
      row.setAttribute('data-board-name', board.name);
      row.insertAdjacentHTML('beforeend', actionButton({ plain: true, className: 'session-row__open', ariaLabel: jt('board.list.open', 'Open {name}', { name: board.name }), title: board.name, dataset: { 'board-action': 'open' }, trustedHtml: '' }));
      const openButton = row.firstElementChild;
      if (open) openButton.setAttribute('aria-current', 'page');
      const title = doc.createElement('span');
      title.className = 'session-row__title';
      const text = doc.createElement('span');
      text.className = 'session-row__title-text';
      text.textContent = board.name;
      title.appendChild(text);
      openButton.appendChild(title);

      const formatted = formatBoardTime(board);
      if (formatted) {
        const time = doc.createElement('time');
        time.className = 'board-row__time';
        time.setAttribute('datetime', String(board.updated_at || board.created_at || ''));
        time.textContent = formatted;
        row.appendChild(time);
      }

      const actions = doc.createElement('span');
      actions.className = 'board-row-actions';
      actions.insertAdjacentHTML('beforeend', actionButton({
        plain: true,
        className: 'board-row-action board-row-action--menu',
        ariaLabel: jt('board.list.rowMenu', 'More actions for {name}', { name: board.name }),
        title: jt('board.list.rowMenuTitle', 'More actions'),
        ariaHaspopup: 'menu',
        ariaExpanded: openMenuBoardId === board.id,
        dataset: { 'board-action': 'menu' },
        trustedHtml: DOTS_ICON,
      }));
      row.appendChild(actions);
      return row;
    }

    function drawHeading(project) {
      const name = project ? String(project.name || '') : '';
      const interactive = Boolean((latest.teamUi && latest.teamUi.menu === true) || latest.canSwitchProject === true);
      if (!interactive) {
        projectButton = null;
        projectName = null;
        projectTeam = null;
        heading.textContent = name;
        return;
      }
      if (!projectButton) {
        heading.textContent = '';
        heading.insertAdjacentHTML('beforeend', actionButton({
          plain: true, className: 'board-list__project-button', ariaHaspopup: 'menu', ariaExpanded: false,
          dataset: { 'board-action': 'project' }, title: jt('board.list.projectTitle', 'Choose a project'),
          trustedHtml: '<span class="board-list__project-name"></span><span class="board-list__project-team" hidden></span>' + CHEVRON,
        }));
        projectButton = heading.firstElementChild;
        projectName = projectButton.querySelector('.board-list__project-name');
        projectTeam = projectButton.querySelector('.board-list__project-team');
      }
      projectName.textContent = name;
      const team = project && project.team ? String(project.team.name || '') : '';
      projectTeam.textContent = team ? jt('board.team.teamLine', '{team} team', { team }) : '';
      projectTeam.hidden = !team;
    }

    function drawFooter(chrome) {
      const { boards, limit, loading, error, unavailable } = latest;
      const showCount = unavailable !== true && loading !== true && (!error || boards.length > 0);
      if (showCount) {
        // A team board's notes are one line each, the long sentence as the tooltip; this Jenny's own say it whole.
        const short = Boolean(latest.teamUi && latest.teamUi.foot);
        foot.textContent = chrome.atLimit && !short ? chrome.capReason : jt('board.list.count', '{count} of {limit} boards', { count: boards.length, limit });
        foot.title = short ? chrome.limitTitle : '';
        foot.classList.toggle('board-list__foot--short', short);
        if (foot.parentNode !== footer) footer.insertBefore(foot, teamFoot && teamFoot.parentNode === footer ? teamFoot : null);
      } else if (foot.parentNode === footer) {
        foot.remove();
      }
      const teamText = latest.teamUi && typeof latest.teamUi.foot === 'string' ? latest.teamUi.foot : '';
      if (!teamText) {
        if (teamFoot) { teamFoot.remove(); teamFoot = null; }
        return;
      }
      if (!teamFoot) {
        teamFoot = doc.createElement('p');
        teamFoot.className = 'board-list__foot board-list__foot--team board-list__foot--short';
        teamFoot.setAttribute('data-board-team-foot', '');
      }
      const shortText = latest.teamUi.footShort || teamText;
      if (teamFoot.textContent !== shortText) teamFoot.textContent = shortText;
      teamFoot.title = teamText;
      if (teamFoot.parentNode !== footer) footer.appendChild(teamFoot);
    }

    function draw() {
      const { project, openId, loading, error, unavailable } = latest;
      const chrome = chromeState();
      drawHeading(project);
      sorted = sortBoards(latest.boards);

      rows.textContent = '';
      if (!loading && !unavailable) {
        sorted.forEach((board) => rows.appendChild(buildRow(board, board.id === openId)));
      }

      loadingEl.hidden = loading !== true;
      if (loading === true) loadingEl.textContent = jt('board.list.loading', 'Loading boards…');

      const showError = loading !== true && unavailable !== true && Boolean(error);
      errorEl.hidden = !showError;
      errorEl.textContent = '';
      if (showError) {
        const msg = doc.createElement('p');
        msg.setAttribute('role', 'alert');
        msg.textContent = String(error);
        errorEl.appendChild(msg);
        errorEl.insertAdjacentHTML('beforeend', actionButton({ variant: 'ghost', size: 'sm', label: jt('board.list.retry', 'Try again'), dataset: { 'board-action': 'retry' } }));
      }

      const showEmpty = loading !== true && unavailable !== true && !error && sorted.length === 0;
      emptyEl.hidden = !showEmpty;
      emptyEl.textContent = '';
      if (showEmpty) {
        const note = doc.createElement('p');
        note.className = 'inv-empty-note';
        note.textContent = jt('board.list.empty', 'No boards in this project yet.');
        const acts = doc.createElement('div');
        acts.className = 'board-list__empty-actions';
        acts.insertAdjacentHTML('beforeend',
          actionButton({ size: 'sm', className: 'board-new-button', disabled: !chrome.canCreate, label: chrome.createLabel, title: chrome.createTitle, ariaBusy: latest.creating === true, dataset: { 'board-action': 'new' } })
          + actionButton({ variant: 'ghost', size: 'sm', className: 'board-import-button', disabled: !chrome.canImport, label: chrome.importLabel, title: chrome.importTitle, dataset: { 'board-action': 'import' } }));
        emptyEl.append(note, acts);
      }

      drawFooter(chrome);
    }

    function render(next) {
      if (disposed) return;
      latest = Object.assign({}, latest, next);
      if (editing) { stale = true; return; }
      stale = false;
      const focused = doc.activeElement && element.contains(doc.activeElement) ? doc.activeElement : null;
      const focusedRow = focused ? focused.closest('[data-board-id]') : null;
      const kept = focused ? { id: focusedRow ? focusedRow.getAttribute('data-board-id') : '', action: focused.getAttribute('data-board-action') || '' } : null;
      draw();
      if (kept && kept.action) {
        const scope = kept.id ? rowOf(kept.id) : kept.action === 'project' ? heading : kept.action === 'retry' ? errorEl : emptyEl;
        const again = scope ? Array.from(scope.querySelectorAll('[data-board-action]')).find((node) => node.getAttribute('data-board-action') === kept.action) : null;
        if (again) again.focus({ preventScroll: true });
      }
    }

    function updateTimestamp(id, updatedAt) {
      if (disposed || !id || !updatedAt) return;
      const target = latest.boards.find((b) => b.id === id);
      if (!target || target.updated_at === updatedAt || stampOf({ updated_at: updatedAt }) <= stampOf(target)) return;
      const beforeOrder = sorted.map((b) => b.id).join('\u0001');
      const beforeText = formatBoardTime(target);
      target.updated_at = updatedAt;
      const next = sortBoards(latest.boards);
      if (next.map((b) => b.id).join('\u0001') !== beforeOrder || formatBoardTime(target) !== beforeText) render({});
    }

    function clearError(row) {
      const old = row && row.querySelector('[data-board-rename-error]');
      if (old) old.remove();
    }

    function endEdit() {
      editing = '';
      if (stale) render({});
    }

    function beginRename(id, options) {
      const row = rowOf(id);
      // Do not enter inline edit while the sidebar is collapsed/hidden: Chromium ignores focus inside [hidden],
      // which would leave `editing` stuck and drop all subsequent render() calls.
      if (!row || (editing && editing !== id) || why('rename') || (element.closest && element.closest('[hidden]'))) return false;
      const opts = options || {};
      const text = row.querySelector('.session-row__title-text');
      clearError(row);
      editing = id;
      const editor = deps.startInlineTitleEdit({
        titleEl: text,
        initialValue: row.getAttribute('data-board-name'),
        ariaLabel: jt('board.list.nameField', 'Board name'),
        maxLength: NAME_MAX,
        onCommit: (name) => { settleRename(id, name); },
        onCancel: () => { endEdit(); },
      });
      if (!editor) { editing = ''; return false; }
      if (opts.value !== undefined) { editor.input.value = opts.value; editor.input.select(); }
      if (opts.error) {
        const message = doc.createElement('p');
        message.className = 'board-row-error';
        message.id = `boardRenameError-${id}`;
        message.setAttribute('role', 'alert');
        message.setAttribute('data-board-rename-error', '');
        message.textContent = opts.error;
        row.appendChild(message);
        editor.input.setAttribute('aria-invalid', 'true');
        editor.input.setAttribute('aria-describedby', message.id);
      }
      return true;
    }

    async function settleRename(id, name) {
      editing = id;
      const result = typeof handlers.onRename === 'function' ? await handlers.onRename(id, name) : { ok: true };
      if (disposed) return;
      if (result && result.ok === false) {
        editing = '';
        if (!beginRename(id, { value: name, error: result.message })) endEdit();
        return;
      }
      endEdit();
    }

    function openRowMenu(id, button, point) {
      const menu = resolveMenu();
      const board = latest.boards.find((entry) => entry.id === id);
      if (!menu || !board) return;
      if (!point && openMenuBoardId === id) { menu.hide(); return; }
      const whyRename = why('rename');
      const whyDup = why('duplicate');
      const whyDel = why('delete');
      const exportSub = typeof handlers.getExportItems === 'function' ? handlers.getExportItems(id) : null;
      const exportOff = Boolean(latest.exportReason) || !Array.isArray(exportSub) || exportSub.length === 0;
      const items = [
        { label: jt('board.list.menuRename', 'Rename'), value: 'rename', disabled: Boolean(whyRename), description: whyRename, action: () => { beginRename(id); } },
        { label: jt('board.list.menuDuplicate', 'Duplicate'), value: 'duplicate', disabled: Boolean(whyDup), description: whyDup, action: () => { if (typeof handlers.onDuplicate === 'function') handlers.onDuplicate(id); } },
        exportOff
          ? { label: jt('board.list.menuExport', 'Export'), value: 'export', disabled: true, description: String(latest.exportReason || '') }
          : { label: jt('board.list.menuExport', 'Export'), value: 'export', items: exportSub },
      ];
      if (latest.teamUi && latest.teamUi.copy === true) {
        items.push({ label: jt('board.team.copyTo', 'Copy to a team project…'), value: 'copy-team', action: () => { if (typeof handlers.onCopyToTeam === 'function') handlers.onCopyToTeam(id, menuButtonOf(id) || button); } });
      }
      items.push({ separator: true }, { label: jt('board.list.menuDelete', 'Delete'), value: 'delete', danger: true, disabled: Boolean(whyDel), description: whyDel, action: () => { if (typeof handlers.onDelete === 'function') handlers.onDelete(id); } });
      const where = point && (Number(point.x) > 0 || Number(point.y) > 0) ? { anchorX: point.x, anchorY: point.y } : { anchorEl: button };
      const rootEl = element.closest('[data-board-workbench]') || element;
      menu.show(Object.assign({
        rootEl,
        ariaLabel: jt('board.list.rowMenu', 'More actions for {name}', { name: board.name }),
        restoreFocusTo: button || undefined,
        onHide: () => {
          if (openMenuBoardId === id) openMenuBoardId = '';
          const liveBtn = menuButtonOf(id);
          if (liveBtn) liveBtn.setAttribute('aria-expanded', 'false');
          const at = doc.activeElement;
          if (!at || at === doc.body || at.isConnected === false) {
            const target = liveBtn || (rowOf(id) && rowOf(id).querySelector('[data-board-action="open"]'));
            if (target && !target.disabled) target.focus({ preventScroll: true });
          }
        },
        items,
      }, where));
      openMenuBoardId = id;
      const liveBtn = menuButtonOf(id);
      if (liveBtn) liveBtn.setAttribute('aria-expanded', 'true');
    }

    function focusAfterDelete(prevIndex, rootEl) {
      const list = Array.from(rows.querySelectorAll('[data-board-action="open"]'));
      const pick = list[prevIndex] || list[prevIndex - 1]
        || element.querySelector('[data-board-action="new"]:not(:disabled)')
        || (rootEl && rootEl.querySelector('[data-wb-action="view:new-board"]:not(:disabled)'))
        || element.querySelector('[data-board-action="project"]');
      if (pick && typeof pick.focus === 'function') pick.focus({ preventScroll: true });
    }

    function onClick(event) {
      const button = event.target && event.target.closest ? event.target.closest('[data-board-action]') : null;
      if (!button || !element.contains(button) || button.disabled) return;
      const row = button.closest('[data-board-id]');
      const id = row ? row.getAttribute('data-board-id') : '';
      switch (button.getAttribute('data-board-action')) {
        case 'project': if (typeof handlers.onProjectMenu === 'function') handlers.onProjectMenu(button); break;
        case 'new': if (typeof handlers.onCreate === 'function') handlers.onCreate(); break;
        case 'open': if (typeof handlers.onOpen === 'function') handlers.onOpen(id); break;
        case 'menu': openRowMenu(id, button); break;
        case 'import': if (typeof handlers.onImport === 'function') handlers.onImport(); break;
        case 'retry': if (typeof handlers.onRetry === 'function') handlers.onRetry(); break;
        default:
      }
    }

    // A row's tooltip is its title, so it shows only while the title is cut; otherwise it repeats it over the row above.
    // Runs on pointerover and focus, both of which come before the tooltip reads the attribute.
    function syncRowTooltip(event) {
      const row = event.target && event.target.closest ? event.target.closest('[data-board-id]') : null;
      const open = row ? row.querySelector('[data-board-action="open"]') : null;
      const text = open ? open.querySelector('.session-row__title-text') : null;
      if (!text) return;
      if (text.scrollWidth > text.clientWidth) { open.setAttribute('title', row.getAttribute('data-board-name')); return; }
      open.removeAttribute('title');
      open.removeAttribute('data-tooltip');
    }

    function onContextMenu(event) {
      if (event.defaultPrevented || (event.target && event.target.closest && event.target.closest('.inv-inline-title-editor'))) return;
      const row = event.target && event.target.closest ? event.target.closest('[data-board-id]') : null;
      if (!row || !rows.contains(row)) return;
      event.preventDefault();
      openRowMenu(row.getAttribute('data-board-id'), row.querySelector('[data-board-action="menu"]'), { x: event.clientX, y: event.clientY });
    }

    function onKeyDown(event) {
      if (event.defaultPrevented || !event.target || !event.target.closest) return;
      if (event.key === 'ArrowDown') {
        const projBtn = event.target.closest('[data-board-action="project"]');
        if (projBtn && (!latest.teamUi || latest.teamUi.menu !== true) && projBtn.getAttribute('aria-expanded') !== 'true') {
          event.preventDefault();
          if (typeof handlers.onProjectMenu === 'function') handlers.onProjectMenu(projBtn);
          return;
        }
      }
      if (event.target.closest('.inv-inline-title-editor')) return;
      const row = event.target.closest('[data-board-id]');
      if (!row || !rows.contains(row)) return;
      if (event.key === 'F2') {
        event.preventDefault();
        beginRename(row.getAttribute('data-board-id'));
        return;
      }
      const opens = Array.from(rows.querySelectorAll('[data-board-action="open"]'));
      const at = opens.indexOf(row.querySelector('[data-board-action="open"]'));
      if (at < 0) return;
      let next = -1;
      if (event.key === 'ArrowDown') next = Math.min(opens.length - 1, at + 1);
      else if (event.key === 'ArrowUp') next = Math.max(0, at - 1);
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = opens.length - 1;
      if (next >= 0) {
        event.preventDefault();
        opens[next].focus({ preventScroll: true });
      }
    }

    element.addEventListener('click', onClick);
    element.addEventListener('contextmenu', onContextMenu);
    element.addEventListener('keydown', onKeyDown);
    element.addEventListener('pointerover', syncRowTooltip);
    element.addEventListener('focus', syncRowTooltip, true);

    return {
      element,
      render,
      chromeState,
      updateTimestamp,
      beginRename,
      indexOf: (id) => sorted.findIndex((b) => b.id === id),
      firstOf: (list) => sortBoards(list)[0] || null,
      focusAfterDelete,
      isEditing: () => editing !== '',
      dispose() {
        if (disposed) return;
        disposed = true;
        if (openMenuBoardId) {
          openMenuBoardId = '';
          const menu = resolveMenu();
          if (menu && typeof menu.hide === 'function') menu.hide({ restoreFocus: false });
        }
        element.removeEventListener('click', onClick);
        element.removeEventListener('contextmenu', onContextMenu);
        element.removeEventListener('keydown', onKeyDown);
        element.removeEventListener('pointerover', syncRowTooltip);
        element.removeEventListener('focus', syncRowTooltip, true);
        element.remove();
      },
    };
  }

  return { createBoardListView, sortBoards, uniqueName, refusalText, NAME_MAX };
});
