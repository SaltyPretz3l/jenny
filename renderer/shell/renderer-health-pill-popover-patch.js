/**
 * renderer/shell/renderer-health-pill-popover-patch.js
 *
 * Row 210 C4: the health popover's stable region shell and its in-place patcher (UMD, pure DOM).
 * The shell is one element holding one wrapper per region; patching morphs a region's children in place
 * (kept nodes keep focus, text selection, CSS transitions and a pressed control) instead of rebuilding.
 * No strings, no i18n, no snapshot knowledge: callers pass finished region markup.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'));
    return;
  }
  root.rendererHealthPillPopoverPatch = factory(root.stringUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils) {
  'use strict';

  const REGIONS = Object.freeze(['head', 'hint', 'actions', 'memory', 'facts', 'warning', 'errors', 'nav', 'pref', 'tech']);
  const DEFAULT_CLASS = 'workbench-health-popover';
  const REGION_SELECTOR = '[data-health-region]';
  const PRESS_SELECTOR = 'button, summary, a, [role="switch"]';
  const PRESS_HOLD_MAX_MS = 1500;

  const escapeHtml = stringUtils.escapeHtml;

  function shellAttrs(view) {
    const v = view || {};
    return {
      class: String(v.className || DEFAULT_CLASS),
      'data-health-tone': String(v.tone || 'muted'),
      'aria-label': String(v.ariaLabel || ''),
    };
  }

  function buildPopoverShell(view) {
    const v = view || {};
    const regions = v.regions || {};
    const attrs = shellAttrs(v);
    let html = '<div class="' + escapeHtml(attrs.class) + '" id="workbenchHealthPopover" role="dialog" tabindex="-1"'
      + ' aria-label="' + escapeHtml(attrs['aria-label']) + '" data-health-tone="' + escapeHtml(attrs['data-health-tone']) + '">';
    REGIONS.forEach(function (name) {
      html += '<div class="workbench-health-popover-region" data-health-region="' + name + '">' + String(regions[name] || '') + '</div>';
    });
    return html + '</div>';
  }

  // Only the changed middle of a text node is replaced, so a selection outside it (a label beside a live number) stays.
  function replaceChangedText(node, next) {
    const prev = node.nodeValue;
    let start = 0;
    while (start < prev.length && start < next.length && prev[start] === next[start]) start += 1;
    let end = 0;
    while (end < prev.length - start && end < next.length - start && prev[prev.length - 1 - end] === next[next.length - 1 - end]) end += 1;
    node.replaceData(start, prev.length - start - end, next.slice(start, next.length - end));
  }

  function morphNode(a, b) {
    if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) {
      a.replaceWith(a.ownerDocument.importNode(b, true));
      return;
    }
    if (a.nodeType === 3 || a.nodeType === 8) {
      if (a.nodeValue !== b.nodeValue) replaceChangedText(a, b.nodeValue);
      return;
    }
    if (a.nodeType !== 1) return;
    const keepOpen = a.nodeName === 'DETAILS';
    Array.from(a.attributes).forEach(function (attr) {
      if (!b.hasAttribute(attr.name) && !(keepOpen && attr.name === 'open')) a.removeAttribute(attr.name);
    });
    Array.from(b.attributes).forEach(function (attr) {
      if (keepOpen && attr.name === 'open') return;
      if (a.getAttribute(attr.name) !== attr.value) a.setAttribute(attr.name, attr.value);
    });
    if (a.localName === 'input' && a.checked !== b.checked) a.checked = b.checked;
    morphChildren(a, b);
  }

  function morphChildren(oldParent, newParent) {
    const doc = oldParent.ownerDocument;
    const fresh = Array.from(newParent.childNodes);
    const old = Array.from(oldParent.childNodes);
    fresh.forEach(function (next, i) {
      if (old[i]) morphNode(old[i], next);
      else oldParent.appendChild(doc.importNode(next, true));
    });
    for (let i = fresh.length; i < old.length; i += 1) old[i].remove();
  }

  function focusKey(el) {
    if (el.hasAttribute('data-health-pill-action')) return { attr: 'data-health-pill-action', value: el.getAttribute('data-health-pill-action') };
    if (el.hasAttribute('data-inv-toggle')) return { attr: 'data-inv-toggle', value: el.getAttribute('data-inv-toggle') };
    return el.localName === 'summary' ? { attr: 'summary', value: null } : null;
  }

  function findByKey(node, key) {
    if (!key) return null;
    if (key.attr === 'summary') return node.querySelector('summary');
    return Array.from(node.querySelectorAll('[' + key.attr + ']')).find(function (el) {
      return el.getAttribute(key.attr) === key.value;
    }) || null;
  }

  function createPopoverPatcher(options) {
    const opts = options || {};
    let node = null;
    let doc = null;
    let win = null;
    let last = {};
    let pending = null;
    let pressed = null;
    let upListening = false;
    let releaseTimer = null;

    function regionWrapper(name) {
      return Array.from(node.children).find(function (child) { return child.getAttribute('data-health-region') === name; }) || null;
    }

    function applyPending() {
      if (!node || !pending) return;
      const next = pending;
      pending = null;
      patch(node, next);
    }

    function stopUpListening() {
      if (releaseTimer !== null) { win.clearTimeout(releaseTimer); releaseTimer = null; }
      if (!upListening) return;
      upListening = false;
      doc.removeEventListener('pointerup', onPressEnd, true);
      doc.removeEventListener('pointercancel', onPressEnd, true);
    }

    function onPressEnd() {
      stopUpListening();
      const owner = node;
      // The click that follows a pointerup is dispatched in the same task, so it reaches the pressed control first.
      win.setTimeout(function () {
        if (node !== owner) return;
        pressed = null;
        applyPending();
      }, 0);
    }

    function onPointerDown(event) {
      if (event.button !== undefined && event.button !== 0) return; // a secondary press opens no control
      const target = event.target;
      const control = target && target.closest ? target.closest(PRESS_SELECTOR) : null;
      const wrapper = control && control.closest(REGION_SELECTOR);
      if (!wrapper || !node.contains(wrapper)) return;
      pressed = wrapper.getAttribute('data-health-region');
      stopUpListening();
      upListening = true;
      doc.addEventListener('pointerup', onPressEnd, true);
      doc.addEventListener('pointercancel', onPressEnd, true);
      releaseTimer = win.setTimeout(onPressEnd, PRESS_HOLD_MAX_MS); // a release the document never saw (alt-tab mid-press)
    }

    function detach() {
      if (!node) return;
      stopUpListening();
      node.removeEventListener('pointerdown', onPointerDown, true);
      node.removeEventListener('toggle', applyPending, true);
      node = null;
      last = {};
      pending = null;
      pressed = null;
    }

    function attach(target) {
      detach();
      node = target;
      doc = opts.document || target.ownerDocument;
      win = opts.window || doc.defaultView;
      node.addEventListener('pointerdown', onPointerDown, true);
      node.addEventListener('toggle', applyPending, true);
    }

    function mount(target, view) {
      if (!target) return;
      attach(target);
      const regions = (view && view.regions) || {};
      REGIONS.forEach(function (name) { last[name] = String(regions[name] || ''); });
    }

    // A closed fold keeps its old content until it opens (decided before the new markup is parsed).
    function isHeldFold(wrapper, html) {
      const current = wrapper.firstElementChild;
      return Boolean(current && current.localName === 'details' && !current.open && /^\s*<details[\s>]/i.test(html));
    }

    function restoreFocus(key, regionName) {
      if (node.contains(doc.activeElement)) return;
      const wrapper = regionName ? regionWrapper(regionName) : null;
      const target = (wrapper && findByKey(wrapper, key)) || findByKey(node, key)
        || (wrapper && wrapper.querySelector('button:not([disabled]), [role="switch"], summary'))
        || node;
      target.focus();
    }

    function patch(target, view) {
      if (target !== node) attach(target);
      pending = null;
      const v = view || {};
      const regions = v.regions || {};
      const active = doc.activeElement;
      const hadFocus = Boolean(active && active !== node && node.contains(active));
      const key = hadFocus ? focusKey(active) : null;
      const focusRegion = hadFocus && active.closest(REGION_SELECTOR) ? active.closest(REGION_SELECTOR).getAttribute('data-health-region') : null;

      const attrs = shellAttrs(v);
      Object.keys(attrs).forEach(function (name) {
        if (node.getAttribute(name) !== attrs[name]) node.setAttribute(name, attrs[name]);
      });

      const morphed = [];
      const held = [];
      REGIONS.forEach(function (name) {
        const html = String(regions[name] || '');
        if (html === last[name]) return;
        const wrapper = regionWrapper(name);
        if (!wrapper) return;
        if (pressed === name || isHeldFold(wrapper, html)) {
          held.push(name);
          pending = v;
          return;
        }
        const template = node.ownerDocument.createElement('template');
        template.innerHTML = html;
        morphChildren(wrapper, template.content);
        last[name] = html;
        morphed.push(name);
      });

      if (hadFocus) restoreFocus(key, focusRegion);
      return { morphed: morphed, held: held };
    }

    // The region is drawn again at the next patch even if its markup is unchanged (the DOM was changed outside the patch).
    function invalidate(name) { last[name] = null; }

    return { mount: mount, patch: patch, invalidate: invalidate, dispose: detach };
  }

  return { REGIONS: REGIONS, buildPopoverShell: buildPopoverShell, createPopoverPatcher: createPopoverPatcher, morphChildren: morphChildren };
});
