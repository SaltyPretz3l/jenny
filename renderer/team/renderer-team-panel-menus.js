/* Shared right-click context menu helpers for secondary Team panels (row 259, C13):
 * Pins, Project Brain / Decisions, Project Activity, Search Results, Channel Attachments,
 * and Work Panel tool rows. Reusable clipboard + inventoryContextMenu wrappers that fail soft
 * when inventoryContextMenu is absent. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamPanelMenus = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t)
    || globalThis.jennyI18nFallback
    || function (k, d, p) {
      return p
        ? String(d).replace(/\{(\w+)\}/g, function (m, n) {
          return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m;
        })
        : d;
    };

  const EDITABLE = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';

  function menuApi() {
    return (globalThis.inventory && globalThis.inventory.contextMenu)
      || globalThis.inventoryContextMenu
      || null;
  }

  function docOf(doc, event) {
    if (doc) return doc;
    if (event && event.target && event.target.ownerDocument) return event.target.ownerDocument;
    return typeof document !== 'undefined' ? document : null;
  }

  function isEditable(target) {
    if (!target) return false;
    if (target.isContentEditable === true) return true;
    return Boolean(typeof target.closest === 'function' && target.closest(EDITABLE));
  }

  function selectedText(doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    const win = (d && d.defaultView) || (typeof window !== 'undefined' ? window : null);
    const sel = (d && typeof d.getSelection === 'function' && d.getSelection())
      || (win && typeof win.getSelection === 'function' && win.getSelection())
      || null;
    if (!sel || sel.isCollapsed === true) return '';
    return String(sel.toString ? sel.toString() : sel).trim();
  }

  async function copyText(text, doc) {
    const val = text == null ? '' : String(text);
    if (!val) return false;
    const d = doc || (typeof document !== 'undefined' ? document : null);
    const win = (d && d.defaultView) || (typeof window !== 'undefined' ? window : null);
    const shellClip = (win && win.jennyShell && win.jennyShell.clipboard)
      || (globalThis.jennyShell && globalThis.jennyShell.clipboard)
      || null;
    try {
      if (shellClip && typeof shellClip.writeText === 'function') {
        await shellClip.writeText(val);
        return true;
      }
      const navClip = (win && win.navigator && win.navigator.clipboard)
        || (typeof navigator !== 'undefined' && navigator.clipboard)
        || null;
      if (navClip && typeof navClip.writeText === 'function') {
        await navClip.writeText(val);
        return true;
      }
    } catch (_error) {
      return false;
    }
    return false;
  }

  function openMenu(event, items, opts = {}) {
    const api = opts.menuApi || menuApi();
    if (!api || typeof api.show !== 'function' || !Array.isArray(items) || !items.length) return false;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (opts.stopPropagation && event && typeof event.stopPropagation === 'function') event.stopPropagation();

    const doc = docOf(opts.doc, event);
    const target = event && event.target && event.target.nodeType === 1 ? event.target : null;
    let restoreFocusTo = null;
    if (Object.prototype.hasOwnProperty.call(opts, 'restoreFocusTo')) {
      restoreFocusTo = opts.restoreFocusTo;
    } else if (target && typeof target.focus === 'function') {
      restoreFocusTo = target;
    } else if (doc && doc.activeElement && doc.activeElement !== doc.body) {
      restoreFocusTo = doc.activeElement;
    }

    const fallbackAnchor = opts.fallbackAnchorEl || restoreFocusTo || target || null;
    let where;
    if (opts.anchorEl) {
      where = { anchorEl: opts.anchorEl };
    } else if (event && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
      && !(event.clientX === 0 && event.clientY === 0 && fallbackAnchor)) {
      where = { anchorX: event.clientX, anchorY: event.clientY };
    } else if (fallbackAnchor) {
      where = { anchorEl: fallbackAnchor };
    } else {
      where = { anchorX: 0, anchorY: 0 };
    }

    const showOpts = {
      ...where,
      rootEl: opts.rootEl || fallbackAnchor || undefined,
      restoreFocusTo,
      className: opts.className || 'team-panel-menu',
      ariaLabel: opts.ariaLabel || jt('team.panelMenu.label', 'Actions'),
      items,
    };
    if (opts.heading) showOpts.heading = opts.heading;
    if (typeof opts.onHide === 'function') showOpts.onHide = opts.onHide;
    api.show(showOpts);
    return true;
  }

  function toolHeaderText(rowEl) {
    if (!rowEl || typeof rowEl.querySelector !== 'function') return '';
    const head = rowEl.querySelector('.tool-call-row-header, .tool-call-header, .tool-call-summary, [data-tool-row-toggle]');
    const raw = head ? head.textContent : (rowEl.getAttribute && rowEl.getAttribute('data-tool-name')) || '';
    return String(raw || '').replace(/\s+/g, ' ').trim();
  }

  function toolOutputText(rowEl) {
    if (!rowEl || typeof rowEl.querySelector !== 'function') return '';
    const body = rowEl.querySelector('.tool-call-row-body, .tool-call-details, .tool-result-body')
      || rowEl.querySelector('pre, code');
    if (!body) return '';
    return String(body.textContent || '').replace(/\r\n/g, '\n').trim();
  }

  function openToolRowMenu(event, rowEl, opts = {}) {
    if (!rowEl) return false;
    const doc = docOf(opts.doc || rowEl.ownerDocument, event);
    const sel = selectedText(doc);
    const output = toolOutputText(rowEl);
    const header = toolHeaderText(rowEl);
    const items = [];
    if (sel) {
      items.push({
        value: 'copy-selection',
        label: jt('team.panelMenu.copySelection', 'Copy selection'),
        shortcutHint: 'Ctrl+C',
        action: () => copyText(sel, doc),
      });
    }
    if (output) {
      items.push({
        value: 'copy-output',
        label: jt('team.panelMenu.copyOutput', 'Copy output'),
        action: () => copyText(output, doc),
      });
    } else {
      items.push({
        value: 'copy-output',
        label: jt('team.panelMenu.copyOutput', 'Copy output'),
        disabled: true,
        description: jt('team.panelMenu.noOutput', 'No output to copy yet.'),
      });
    }
    if (header) {
      items.push({
        value: 'copy-header',
        label: jt('team.panelMenu.copyHeader', 'Copy header'),
        action: () => copyText(header, doc),
      });
    }
    return openMenu(event, items, {
      ariaLabel: jt('team.panelMenu.toolLabel', 'Tool row actions'),
      restoreFocusTo: rowEl,
      stopPropagation: true,
      ...opts,
    });
  }

  return {
    menuApi,
    isEditable,
    selectedText,
    copyText,
    openMenu,
    openToolRowMenu,
  };
});
