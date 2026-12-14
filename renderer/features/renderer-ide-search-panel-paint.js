/* renderer/features/renderer-ide-search-panel-paint.js - in-place DOM patching for the Workspace IDE
 * search panel: keeps the query/replace inputs, toolbar chips and result rows as the same nodes
 * across renders. Split from renderer-ide-search-panel.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeSearchPanelPaint = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function createIdeSearchPanelPaint(deps) {
    const { getPainted, getComposingEl, clearComposingEl } = deps;

    // Attribute/text morph for the small toolbar: the toggle chips and Replace
    // All keep their identity (and focus); an appearing/disappearing Undo is
    // appended/removed.
    function morphElement(oldEl, newEl) {
      if (oldEl.tagName !== newEl.tagName) {
        oldEl.replaceWith(newEl);
        return;
      }
      for (const attr of Array.from(oldEl.attributes)) if (!newEl.hasAttribute(attr.name)) oldEl.removeAttribute(attr.name);
      for (const attr of Array.from(newEl.attributes)) if (oldEl.getAttribute(attr.name) !== attr.value) oldEl.setAttribute(attr.name, attr.value);
      const oldKids = Array.from(oldEl.children);
      const newKids = Array.from(newEl.children);
      if (oldEl.childNodes.length !== oldKids.length || newEl.childNodes.length !== newKids.length || !newKids.length) {
        if (oldEl.innerHTML !== newEl.innerHTML) oldEl.innerHTML = newEl.innerHTML;
        return;
      }
      newKids.forEach((newKid, index) => {
        if (oldKids[index]) morphElement(oldKids[index], newKid);
        else oldEl.appendChild(newKid);
      });
      oldKids.slice(newKids.length).forEach((kid) => kid.remove());
    }

    // Still our panel in this host: the query/replace inputs stay the same
    // nodes (value written only on a programmatic change, e.g. Escape or a root
    // reset, and never mid-composition, so focus/caret/IME survive), the
    // toolbar is morphed, and the scope chip / status + results swap alone.
    function patchPainted(panel, parts) {
      const painted = getPainted();
      const composingEl = getComposingEl();
      const root = painted?.root?.parentNode === panel && panel.childElementCount === 1 ? painted.root : null;
      const queryEl = root?.querySelector(':scope > label > [data-ide-search-input]');
      const replaceEl = root?.querySelector(':scope > label > [data-ide-replace-input]');
      const toolbarEl = root?.querySelector(':scope > .ide-search-toolbar');
      if (!queryEl || !replaceEl || !toolbarEl) return false;
      [[queryEl, parts.search.query], [replaceEl, parts.search.replaceText]].forEach(([input, value]) => {
        if (input !== composingEl && input.value !== value) input.value = value;
      });
      if (queryEl.getAttribute('placeholder') !== parts.placeholder) queryEl.setAttribute('placeholder', parts.placeholder);
      if (painted.scope !== parts.scopeChip) {
        root.querySelector(':scope > .ide-search-scope-chip')?.remove();
        if (parts.scopeChip) queryEl.closest('label').insertAdjacentHTML('afterend', parts.scopeChip);
      }
      if (painted.toolbar !== parts.toolbar) {
        const probe = panel.ownerDocument.createElement('template');
        probe.innerHTML = parts.toolbar;
        if (probe.content.firstElementChild) morphElement(toolbarEl, probe.content.firstElementChild);
      }
      // The details region appears/disappears whole; its two inputs keep their nodes like the
      // query/replace inputs (value written only on a programmatic change, never mid-composition).
      let detailsEl = root.querySelector(':scope > .ide-search-details');
      if (Boolean(detailsEl) !== Boolean(parts.details)) {
        if (detailsEl) detailsEl.remove();
        if (parts.details) toolbarEl.insertAdjacentHTML('afterend', parts.details);
        detailsEl = parts.details ? toolbarEl.nextElementSibling : null;
        if (composingEl && !composingEl.isConnected) clearComposingEl();
      } else if (detailsEl) {
        [['[data-ide-search-include]', parts.search.includeText], ['[data-ide-search-exclude]', parts.search.excludeText]].forEach(([sel, value]) => {
          const input = detailsEl.querySelector(`label > ${sel}`);
          if (input && input !== composingEl && input.value !== value) input.value = value;
        });
      }
      const anchorEl = detailsEl || toolbarEl;
      const statusEl = anchorEl.nextElementSibling;
      if (painted.results === parts.results && statusEl?.classList.contains('ide-search-status')) {
        // Status-only change: the result rows keep their nodes.
        if (painted.status !== parts.status) {
          statusEl.insertAdjacentHTML('afterend', parts.status);
          statusEl.remove();
        }
      } else if (painted.status !== parts.status || painted.results !== parts.results) {
        while (anchorEl.nextSibling) anchorEl.nextSibling.remove();
        anchorEl.insertAdjacentHTML('afterend', parts.status + parts.results);
      }
      return true;
    }

    return { patchPainted };
  }

  return { createIdeSearchPanelPaint };
});
