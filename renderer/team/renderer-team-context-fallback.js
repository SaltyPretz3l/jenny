/* Team right-click fallback helper (row 259, C1 / D2 A): shared Jenny star icon, text selection / link / code-block
 * detection, selection-first menu builder with optional 1-level `Message actions` submenu, and a Team-scoped bubble
 * `contextmenu` listener for highlighted text, links, and code blocks outside rows that already handled right-click. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamContextFallback = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // Jenny's 4-point star logo SVG (matching renderer/team/renderer-team-composer-bar.js).
  const SPARK_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z"/></svg>';

  const EDITABLE = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';
  const CODE_BLOCK = 'pre, .markdown-code-block';

  function docOf(doc, event) {
    if (doc) return doc;
    if (event && event.target && event.target.ownerDocument) return event.target.ownerDocument;
    return typeof document !== 'undefined' ? document : null;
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

  function codeTextOf(block) {
    if (!block) return '';
    const code = typeof block.querySelector === 'function' ? block.querySelector('code') : null;
    return String((code || block).textContent || '').replace(/\r\n/g, '\n');
  }

  function linkOf(target) {
    const link = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
    if (!link) return null;
    const raw = typeof link.getAttribute === 'function' ? String(link.getAttribute('href') || '').trim() : '';
    const href = raw || String(link.href || '').trim();
    return href ? { el: link, href } : null;
  }

  async function writeClipboard(doc, text) {
    if (!text) return false;
    const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
    const shellClip = win && win.jennyShell && win.jennyShell.clipboard;
    try {
      if (shellClip && typeof shellClip.writeText === 'function') {
        await shellClip.writeText(text);
        return true;
      }
      if (win && win.navigator && win.navigator.clipboard && typeof win.navigator.clipboard.writeText === 'function') {
        await win.navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_error) {
      return false;
    }
    return false;
  }

  // D2 A: builds a selection/link/code-first menu list, or returns null when none applies so the caller opens its normal row menu.
  function buildSelectionOrTargetItems({ event, doc, copyText, copyWithSource, pinSelection, openLink, rowItems, rowMenuLabel } = {}) {
    const docRef = docOf(doc, event);
    const target = event && event.target && typeof event.target.closest === 'function' ? event.target : null;
    const selection = selectedText(docRef);
    const link = linkOf(target);
    const block = target ? target.closest(CODE_BLOCK) : null;
    const codeText = block ? codeTextOf(block) : '';
    const hasCode = codeText.trim().length > 0;
    if (!selection && !link && !hasCode) return null;

    const doCopy = typeof copyText === 'function'
      ? (text) => copyText(text)
      : (text) => writeClipboard(docRef, text);

    const items = [];
    if (selection) {
      items.push({
        value: 'copy',
        label: jt('team.context.copy', 'Copy'),
        shortcutHint: 'Ctrl+C',
        action: () => doCopy(selection),
      });
      if (typeof copyWithSource === 'function') {
        items.push({
          value: 'copy-with-source',
          label: jt('team.context.copyWithSource', 'Copy with source'),
          action: () => copyWithSource(selection),
        });
      }
      if (typeof pinSelection === 'function') {
        items.push({
          value: 'pin-selection',
          label: jt('team.context.pinSelection', 'Pin selection to board…'),
          action: () => pinSelection(selection),
        });
      }
    }
    if (link) {
      items.push({
        value: 'copy-link',
        label: jt('team.context.copyLink', 'Copy link'),
        action: () => doCopy(link.href),
      });
      items.push({
        value: 'open-link',
        label: jt('team.context.openLink', 'Open link'),
        action: () => {
          if (typeof openLink === 'function') {
            openLink(link.href, link.el);
            return;
          }
          if (!/^\s*javascript:/i.test(link.href) && typeof link.el.click === 'function') link.el.click();
        },
      });
    }
    if (hasCode && !selection) {
      items.push({
        value: 'copy-code',
        label: jt('team.context.copyCode', 'Copy code'),
        action: () => doCopy(codeText),
      });
    }
    if (Array.isArray(rowItems) && rowItems.length) {
      items.push({ separator: true });
      items.push({
        value: 'row-actions',
        label: rowMenuLabel || jt('team.acts.label', 'Message actions'),
        items: rowItems,
      });
    }
    return items;
  }

  // Bubble-phase Team container fallback: catches unhandled right-clicks on selected text, links, or code blocks.
  function bindTeamFallbackMenu(rootEl, opts = {}) {
    if (!rootEl || typeof rootEl.addEventListener !== 'function') return () => {};
    const resolveMenu = () => {
      if (typeof opts.menuApi === 'function') return opts.menuApi();
      if (opts.menuApi) return opts.menuApi;
      return (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null;
    };

    function onContextMenu(event) {
      if (!event || event.defaultPrevented) return;
      const target = event.target;
      if (!target || typeof target.closest !== 'function' || !rootEl.contains(target)) return;
      if (target.closest(EDITABLE) || target.isContentEditable === true) return;
      const doc = rootEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
      const rowItems = typeof opts.rowItems === 'function' ? opts.rowItems(event) : opts.rowItems;
      const items = buildSelectionOrTargetItems({
        event,
        doc,
        copyText: opts.copyText,
        copyWithSource: opts.copyWithSource,
        pinSelection: opts.pinSelection,
        openLink: opts.openLink,
        rowItems,
        rowMenuLabel: opts.rowMenuLabel,
      });
      if (!items || !items.length) return;
      const menu = resolveMenu();
      if (!menu || typeof menu.show !== 'function') return;
      event.preventDefault();
      const active = doc && doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null;
      menu.show({
        anchorX: event.clientX,
        anchorY: event.clientY,
        rootEl: target,
        restoreFocusTo: active,
        className: opts.className || 'team-context-fallback-menu',
        ariaLabel: opts.ariaLabel || jt('team.context.label', 'Selection actions'),
        items,
      });
    }

    rootEl.addEventListener('contextmenu', onContextMenu);
    return function dispose() {
      rootEl.removeEventListener('contextmenu', onContextMenu);
    };
  }

  return {
    SPARK_ICON,
    selectedText,
    buildSelectionOrTargetItems,
    buildSelectionMenuItems: buildSelectionOrTargetItems,
    bindTeamFallbackMenu,
  };
});
