/* renderer/chat/renderer-session-rail-worktrees.js - lazy per-chat Git worktree
 * picker menu, switch orchestration, and Undo toast for the Session column (UMD).
 *
 * Row 237 Slice 3 (owner picks D1 A, D2 B, D3 A). Loaded lazily with the Chat
 * workbench (renderer-ide-script-manifest.js), adding zero startup script bytes.
 * Rides .composer-popover.project-menu.worktree-menu chrome; every row uses
 * inventoryActionButton (no raw button tags). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'));
    return;
  }
  root.rendererSessionRailWorktrees = factory(root.stringUtils, root.inventoryActionButton);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButtonRef) {
  'use strict';

  const SCHEMA_VERSION = 1;
  const LOADING_DELAY_MS = 80;
  const MENU_ID = 'sessionWorktreeMenu';
  const MENU_HEADING_ID = 'sessionWorktreeMenuHeading';
  const ROW_SELECTOR = '[data-worktree-menu-item]';
  const DELETE_SELECTOR = '[data-worktree-delete]';
  const CHECK_SVG = '<svg viewBox="0 0 14 14" focusable="false"><path d="M2.5 7.5l3 3 6-7"/></svg>';
  const BIN_SVG = '<svg viewBox="0 0 16 16" focusable="false"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5M7 7v3.5M9 7v3.5"/></svg>';
  const escapeHtml = stringUtils.escapeHtml;
  const resolveButton = () => actionButtonRef || globalThis.inventoryActionButton;

  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function rowLabel(row, jt) {
    const branch = text(row?.branch);
    if (branch) return branch;
    if (row?.detached === true) {
      const sha = text(row?.head).slice(0, 7);
      return sha
        ? jt('sessionRail.worktree.detachedHead', 'HEAD ({sha})', { sha })
        : jt('sessionRail.worktree.detached', 'Detached HEAD');
    }
    return text(row?.folder_name) || text(row?.select_id) || jt('sessionRail.worktree.unnamed', 'Worktree');
  }

  // What a helper left in its copy (`files` null: something, but no count).
  function copyContents({ files, ignored }, jt, jtn) {
    if (files === 0 && ignored) return jt('sessionRail.worktree.copyIgnored', 'only files Git ignores');
    if (files === null) return jt('sessionRail.worktree.copyChanged', 'has changes');
    return files ? jtn('sessionRail.worktree.copyFiles', files, {}, '{count} file changed', '{count} files changed') : jt('sessionRail.worktree.copyEmpty', 'no changes');
  }

  // Owner pick D3 A: short folder name and source, full path only on hover.
  function rowDetail(row, jt, jtn) {
    if (row?.helper_copy) return `${jt('sessionRail.worktree.leftByHelper', 'Left by a helper')} · ${copyContents(row.helper_copy, jt, jtn)}`;
    const folder = text(row?.folder_name) || text(row?.select_id);
    if (row?.selectable !== true) {
      if (text(row?.status) === 'missing') {
        return folder
          ? jt('sessionRail.worktree.rowMissingFolder', 'Folder missing · {folder}', { folder })
          : jt('sessionRail.worktree.rowMissing', 'Folder missing');
      }
      return folder
        ? jt('sessionRail.worktree.rowUnavailableFolder', 'Unavailable · {folder}', { folder })
        : jt('sessionRail.worktree.rowUnavailable', 'Unavailable');
    }
    if (row?.kind === 'main') return jt('sessionRail.worktree.mainFolder', 'Main folder');
    const source = text(row?.source) === 'jenny'
      ? jt('sessionRail.worktree.sourceJenny', 'Jenny')
      : jt('sessionRail.worktree.sourceExternal', 'External');
    return folder ? `${folder} · ${source}` : source;
  }

  function refusalMessage(reason, jt) {
    switch (text(reason)) {
      case 'session_busy':
        return jt('workspace.rootNudge.waitIdle', 'Wait for this chat to finish first.');
      case 'worktree_missing':
      case 'worktree_not_found':
      case 'worktree_stale':
        return jt('sessionRail.worktree.errorMissing', 'That worktree folder is no longer available.');
      case 'hosted_unsupported':
        return jt('sessionRail.hub.hostedOff', 'Not available on a hosted chat.');
      case 'sandbox_unsupported':
        return jt('sessionRail.worktree.sandboxOff', 'Not available in sandbox mode.');
      default:
        return jt('sessionRail.worktree.errorSwitch', "Couldn't switch this chat's worktree.");
    }
  }

  function deleteRefusal(reason, jt) {
    switch (text(reason)) {
      case 'copy_in_use': return jt('sessionRail.worktree.copyInUse', 'A chat still works in that copy, so it was not deleted.');
      case 'copy_changed': return jt('sessionRail.worktree.copyChangedSince', 'That copy changed just now, so it was not deleted. Open the menu again to see what is in it.');
      case 'copy_half_deleted': return jt('sessionRail.worktree.copyHalfDeleted', "Couldn't finish deleting that copy: a program may have its folder open. Its changes may be gone already.");
      default: return jt('sessionRail.worktree.copyNotRead', "Couldn't read that copy, so nothing was deleted.");
    }
  }

  function createWorktreeMenu({ win, doc, tray, bridge, jt, getSessionId, scheduleFetch, getShowToast }) {
    const jtn = win.jennyI18n?.tn || globalThis.jennyI18n?.tn || ((_key, count, params, one, other) => (
      String(count === 1 ? one : other).replace(/\{(\w+)\}/g, (match, name) => String({ count, ...params }[name] ?? match))));
    let open = null; // { el, anchor, rows, sessionId }
    let loadingAnchor = null;
    let requestSeq = 0;
    let loadingTimer = 0;
    let disposed = false;

    function clearTimer() {
      if (loadingTimer) {
        win.clearTimeout(loadingTimer);
        loadingTimer = 0;
      }
    }

    function menuRows() {
      return open?.el ? Array.from(open.el.querySelectorAll(`${ROW_SELECTOR}, ${DELETE_SELECTOR}`)) : [];
    }

    function isDisabled(el) {
      return Boolean(el) && (el.disabled === true || el.getAttribute('aria-disabled') === 'true');
    }

    function focusRow(index) {
      const list = menuRows();
      if (!list.length) return;
      list[((index % list.length) + list.length) % list.length].focus();
    }

    function position(el, anchor) {
      if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return;
      const rect = anchor.getBoundingClientRect();
      const vw = Number(win.innerWidth) || 0;
      const vh = Number(win.innerHeight) || 0;
      const mw = el.offsetWidth || 260;
      const mh = el.offsetHeight || 180;
      let left = vw ? Math.min(rect.right - mw, vw - mw - 12) : rect.left;
      left = Math.max(12, left);
      let top = rect.bottom + 4;
      if (vh && top + mh > vh - 12 && rect.top - mh - 4 >= 8) top = rect.top - mh - 4;
      el.style.left = `${Math.round(left)}px`;
      el.style.top = `${Math.round(Math.max(8, top))}px`;
    }

    function teardownPopover(options) {
      clearTimer();
      const current = open;
      if (!current) return false;
      open = null;
      doc.removeEventListener('pointerdown', onOutsidePointer, true);
      doc.removeEventListener('keydown', onDocKeydown, true);
      win.removeEventListener('resize', onWinDismiss);
      win.removeEventListener('blur', onWinDismiss);
      if (current.el?.parentNode) current.el.parentNode.removeChild(current.el);
      if (current.anchor?.setAttribute) current.anchor.setAttribute('aria-expanded', 'false');
      if (options?.restoreFocus !== false && current.anchor?.isConnected && typeof current.anchor.focus === 'function') {
        try { current.anchor.focus({ preventScroll: true }); } catch { try { current.anchor.focus(); } catch { /* noop */ } }
      }
      return true;
    }

    function close(options) {
      requestSeq += 1;
      loadingAnchor = null;
      return teardownPopover(options);
    }

    function onWinDismiss() { close({ restoreFocus: false }); }

    function onOutsidePointer(event) {
      if (!open) return;
      const target = event?.target;
      if (open.el?.contains(target) || open.anchor?.contains(target)) return;
      close({ restoreFocus: false });
    }

    function onDocKeydown(event) {
      if (open && event?.key === 'Escape') {
        event.preventDefault();
        close({ restoreFocus: true });
      }
    }

    function onMenuKeydown(event) {
      const list = menuRows();
      const idx = list.indexOf(doc.activeElement);
      if (event.key === 'ArrowDown') { event.preventDefault(); focusRow(idx + 1); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); focusRow(idx - 1); }
      else if (event.key === 'Home') { event.preventDefault(); focusRow(0); }
      else if (event.key === 'End') { event.preventDefault(); focusRow(list.length - 1); }
      else if (event.key === 'Tab') { close({ restoreFocus: true }); }
    }

    function onMenuClick(event) {
      const current = open;
      const bin = event?.target?.closest?.(DELETE_SELECTOR);
      if (current && bin) {
        event.preventDefault();
        close({ restoreFocus: true });
        void deleteCopy(current.sessionId, current.rows[Number(bin.getAttribute('data-worktree-delete'))], current.anchor);
        return;
      }
      const rowEl = event?.target?.closest?.(ROW_SELECTOR);
      if (!current || !rowEl) return;
      if (isDisabled(rowEl)) { event.preventDefault(); return; }
      event.preventDefault();
      const item = current.rows[Number(rowEl.getAttribute('data-worktree-menu-item'))];
      if (!item) return;
      if (item.kind === 'retry') {
        void openFor(current.anchor);
        return;
      }
      const sid = current.sessionId;
      close({ restoreFocus: true });
      void select(sid, item.select_id, { fromUndo: false });
    }

    function renderPopover({ anchor, sessionId, rows = [], note = '', empty = '', showFootnote = true }) {
      const makeBtn = resolveButton();
      if (!doc?.body || typeof makeBtn !== 'function') return;
      teardownPopover({ restoreFocus: false });
      const el = doc.createElement('div');
      el.id = MENU_ID;
      el.className = 'composer-popover project-menu worktree-menu';
      el.setAttribute('role', 'menu');
      el.setAttribute('aria-labelledby', MENU_HEADING_ID);
      el.tabIndex = -1;

      const heading = jt('sessionRail.worktree.menuHeading', "Switch this chat's worktree");
      const footnote = jt('sessionRail.worktree.menuFootnote', 'Applies to this chat only. Your Workspace folder stays unchanged.');
      const rowsHtml = rows.map((item, index) => {
        if (item.kind === 'retry') {
          return makeBtn({
            plain: true, className: 'project-menu-row project-menu-row--action',
            dataset: { 'worktree-menu-item': String(index) },
            trustedHtml: `<span class="project-menu-check" aria-hidden="true"></span><span class="project-menu-main"><span class="project-menu-name">${escapeHtml(item.label)}</span></span>`,
          });
        }
        const label = rowLabel(item, jt);
        const detail = rowDetail(item, jt, jtn);
        const selected = item.current === true;
        const danger = item.selectable !== true;
        const title = danger
          ? (text(item.status) === 'missing'
            ? jt('sessionRail.worktree.rowMissingTitle', 'This worktree folder is missing on disk.')
            : detail)
          : (text(item.display_path) || label);
        const row = makeBtn({
          plain: true,
          className: `project-menu-row${selected ? ' project-menu-row--here' : ''}`,
          title,
          dataset: { 'worktree-menu-item': String(index) },
          trustedHtml: `<span class="project-menu-check" aria-hidden="true">${selected ? CHECK_SVG : ''}</span>`
            + `<span class="project-menu-main"><span class="project-menu-name${danger ? ' project-menu-name--danger' : ''}">${escapeHtml(label)}</span>`
            + `<span class="project-menu-detail${danger ? ' project-menu-detail--danger' : ''}">${escapeHtml(detail)}</span></span>`,
        });
        if (!item.helper_copy || typeof bridge?.deleteHelperWorktree !== 'function') return row;
        const binLabel = jt('sessionRail.worktree.deleteCopy', 'Delete the copy {branch}', { branch: label });
        return `<div class="worktree-menu-line" role="none">${row}${makeBtn({ plain: true, className: 'icon-button', title: binLabel, ariaLabel: binLabel,
          dataset: { 'worktree-delete': String(index) }, trustedHtml: BIN_SVG })}</div>`;
      }).join('');

      el.innerHTML = `<div class="project-menu-heading" id="${MENU_HEADING_ID}">${escapeHtml(heading)}</div>`
        + (note ? `<div class="project-menu-note">${escapeHtml(note)}</div>` : '')
        + (rowsHtml ? `<div class="project-menu-list" role="group">${rowsHtml}</div>` : '')
        + (empty ? `<div class="worktree-menu-empty">${escapeHtml(empty)}</div>` : '')
        + (showFootnote ? `<div class="project-menu-footnote">${escapeHtml(footnote)}</div>` : '');

      Array.from(el.querySelectorAll(ROW_SELECTOR)).forEach((rowEl) => {
        const item = rows[Number(rowEl.getAttribute('data-worktree-menu-item'))];
        if (!item) return;
        if (item.kind === 'retry') {
          rowEl.setAttribute('role', 'menuitem');
          return;
        }
        const selected = item.current === true;
        rowEl.setAttribute('role', 'menuitemradio');
        rowEl.setAttribute('aria-checked', selected ? 'true' : 'false');
        if (item.selectable !== true || selected) rowEl.setAttribute('aria-disabled', 'true');
      });

      el.querySelectorAll(DELETE_SELECTOR).forEach((bin) => bin.setAttribute('role', 'menuitem'));
      el.addEventListener('keydown', onMenuKeydown);
      el.addEventListener('click', onMenuClick);
      doc.body.appendChild(el);
      open = { el, anchor, rows, sessionId };
      if (anchor?.setAttribute) anchor.setAttribute('aria-expanded', 'true');
      position(el, anchor);
      doc.addEventListener('pointerdown', onOutsidePointer, true);
      doc.addEventListener('keydown', onDocKeydown, true);
      win.addEventListener('resize', onWinDismiss);
      win.addEventListener('blur', onWinDismiss);

      const all = menuRows();
      const checked = all.findIndex((node) => node.getAttribute('aria-checked') === 'true');
      const firstEnabled = all.findIndex((node) => !isDisabled(node));
      if (all.length) focusRow(checked >= 0 ? checked : Math.max(0, firstEnabled));
      else el.focus();
    }

    let dialog = null;
    async function deleteCopy(sid, item, anchor) {
      if (!item?.helper_copy) return;
      const { files, ignored, digest } = item.helper_copy;
      const factory = win.rendererIdeConfirmDialog?.createIdeConfirmDialog;
      const overlay = win.inventoryHelpOverlay?.createHelpOverlay;
      if (!factory || !overlay) return;
      dialog = dialog || factory({ document: doc, actionButton: resolveButton(), helpOverlayFactory: overlay, hostId: 'deleteHelperCopyOverlay' });
      const choice = await dialog.choose({
        title: jt('sessionRail.worktree.deleteCopyTitle', 'Delete this copy?'),
        message: files === 0 && !ignored
          ? jt('sessionRail.worktree.deleteCopyEmpty', '{branch} is a copy of the project a helper worked in. It has no changes.', { branch: rowLabel(item, jt) })
          : jt('sessionRail.worktree.deleteCopyMessage', '{branch} is a copy of the project a helper worked in ({contents}). Its changes are not in your project, and deleting them cannot be undone.',
            { branch: rowLabel(item, jt), contents: copyContents(item.helper_copy, jt, jtn) })
            + (files !== 0 && ignored ? ' ' + jt('sessionRail.worktree.deleteCopyIgnored', 'Files in it that Git ignores go too.') : ''),
        choices: [{ action: 'delete', label: jt('sessionRail.worktree.deleteCopyAction', 'Delete copy'), variant: 'danger' }],
      });
      if (choice !== 'delete' || disposed) return;
      const res = await Promise.resolve()
        .then(() => bridge.deleteHelperWorktree({ schema_version: SCHEMA_VERSION, session_id: sid, worktree_id: item.select_id, digest }))
        .catch(() => null);
      const showToast = typeof getShowToast === 'function' ? getShowToast() : null;
      showToast?.(res?.ok === true ? jt('sessionRail.worktree.copyDeleted', 'Copy deleted.') : deleteRefusal(res?.reason, jt),
        { tone: res?.ok === true ? 'info' : 'warning', dedupeKey: `worktree-delete:${item.select_id}` });
      if (anchor?.isConnected) anchor.focus?.({ preventScroll: true });
    }

    async function select(sid, worktreeId, { fromUndo = false } = {}) {
      if (disposed || !sid || !worktreeId || typeof bridge?.selectWorktree !== 'function') return null;
      const showToast = typeof getShowToast === 'function' ? getShowToast() : null;
      let res;
      try {
        res = await bridge.selectWorktree({ schema_version: SCHEMA_VERSION, session_id: sid, worktree_id: worktreeId });
      } catch {
        res = null;
      }
      if (disposed) return null;
      if (res && res.ok === true) {
        if (sid === getSessionId()) scheduleFetch();
        if (res.unchanged !== true && typeof showToast === 'function') {
          const label = rowLabel(res, jt);
          const msg = res.kind === 'main'
            ? jt('sessionRail.worktree.toastMain', 'Returned this chat to main. Workspace folder unchanged.')
            : jt('sessionRail.worktree.toastSwitched', 'Switched this chat to {label}. Workspace folder unchanged.', { label });
          const canUndo = !fromUndo && typeof res.previous_select_id === 'string' && res.previous_select_id
            && res.previous_select_id !== res.active_select_id;
          let undone = false;
          showToast(msg, {
            tone: 'info',
            dedupeKey: `worktree-switch:${sid}`,
            ...(canUndo ? {
              actions: [{
                id: 'undo', label: jt('common.undo', 'Undo'), kind: 'primary',
                onClick: () => {
                  if (undone) return;
                  undone = true;
                  void select(sid, res.previous_select_id, { fromUndo: true });
                },
              }],
            } : {}),
          });
        }
        return res;
      }
      if (typeof showToast === 'function') {
        showToast(refusalMessage(res?.reason, jt), { tone: 'warning', dedupeKey: `worktree-switch-err:${sid}` });
      }
      return res;
    }

    async function openFor(anchor) {
      if (disposed || !anchor || typeof bridge?.listWorktrees !== 'function') return;
      const sid = getSessionId();
      if (!sid) return;
      const seq = ++requestSeq;
      loadingAnchor = anchor;
      clearTimer();
      loadingTimer = win.setTimeout(() => {
        loadingTimer = 0;
        if (disposed || seq !== requestSeq || sid !== getSessionId() || !anchor.isConnected) return;
        renderPopover({
          anchor, sessionId: sid, rows: [], showFootnote: false,
          note: jt('sessionRail.worktree.loading', 'Checking Git worktrees…'),
        });
      }, LOADING_DELAY_MS);

      let res;
      try {
        res = await bridge.listWorktrees({ schema_version: SCHEMA_VERSION, session_id: sid });
      } catch {
        res = null;
      }
      clearTimer();
      if (loadingAnchor === anchor && seq === requestSeq) loadingAnchor = null;
      if (disposed || seq !== requestSeq || sid !== getSessionId() || !anchor.isConnected) return;
      if (res && res.ok === true && Array.isArray(res.worktrees)) {
        const note = res.worktree_missing === true
          ? jt('sessionRail.worktree.missingMenuNote', "This chat's previous worktree folder was removed. Choose main or another live worktree.")
          : '';
        const empty = res.worktrees.length <= 1
          ? jt('sessionRail.worktree.onlyMain', 'No other Git worktrees in this project yet.')
          : '';
        renderPopover({ anchor, sessionId: sid, rows: res.worktrees, note, empty, showFootnote: true });
      } else {
        renderPopover({
          anchor, sessionId: sid, showFootnote: false,
          note: jt('sessionRail.worktree.loadFailed', "Couldn't read Git worktrees for this project."),
          rows: [{ kind: 'retry', label: jt('sessionRail.worktree.tryAgain', 'Try again') }],
        });
      }
    }

    return {
      toggle(anchor) {
        if ((open && open.anchor === anchor) || loadingAnchor === anchor) { close({ restoreFocus: true }); return; }
        void openFor(anchor);
      },
      close,
      dropStale() {
        if (open && (!open.anchor || !open.anchor.isConnected)) {
          close({ restoreFocus: false });
          tray?.querySelector?.('[data-rail-worktree]')?.focus?.();
        } else if (loadingAnchor && !loadingAnchor.isConnected) {
          close({ restoreFocus: false });
        }
      },
      isOpen: () => Boolean(open),
      dispose() {
        disposed = true;
        close({ restoreFocus: false });
      },
    };
  }

  return { createWorktreeMenu, rowLabel, rowDetail, refusalMessage };
});
