/**
 * renderer/inventory/help-overlay.js
 *
 * Modal dialog primitive for surfacing read-only help content (keyboard
 * shortcut catalog, about pane, etc.). Caller passes a title and a
 * pre-composed bodyHtml string. Optional extensions: headerHtml (trusted markup
 * between title and close), size:'wide', initialFocusSelector and onRender.
 * Further options: subtitle (escaped text under the title, the dialog's
 * description), inertTargets (made inert while open; the manager owns this when
 * it takes the overlay), fallbackFocusTo (where focus lands when the opener is
 * gone), initialFocus:'dialog' (focus lands on the dialog container instead of the
 * close button; it wins over initialFocusSelector) and beforeClose(reason) (return
 * false to keep the dialog open on Escape, 'escape', a click outside, 'outside', or
 * the close button, 'close'; a throw lets it close; close() and destroy() never ask).
 * A click outside is a primary-button press whose mousedown and mouseup both land on
 * the scrim itself, so a text-selection drag that ends there does not close it.
 * Every open() appends the host to the body again, so the last opened overlay is last.
 * Header switcher: `switcher: { label, options: [{ value, label }], value, onChange }` draws the
 * app's segmented control (compact) before the heading, hides the title visually (it stays the
 * dialog's name) and adds `inv-help-overlay-header--switcher`. Choosing another option calls
 * `onChange(value)` once and the shown selection goes back to `value` unless the caller closed or
 * reopened the overlay: the caller decides what the choice means. `initialFocus: 'switcher'`
 * focuses the selected option; `instant: true` opens without the entrance animation.
 * The close button draws an SVG mark (every dialog on the shell).
 * The primitive owns:
 *   - the scrim + dialog container
 *   - the close `<button>` (so this remains the inventory file holding the
 *     raw HTML primitive)
 *   - focus trap (Tab / Shift+Tab cycle inside the dialog)
 *   - Esc-to-close
 *   - focus restoration on close
 *
 * Designed so the chat-side wrapper (renderer-chat-help-overlay.js) can
 * compose the catalog content with no raw <button> of its own.
 *
 * An injected overlay manager or rendererOverlayManagerController owns stack
 * arbitration and focus restoration when available. Otherwise the primitive
 * handles Escape, Tab trapping, and focus restoration locally.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root, require('../../shared/string-utils'), function () { return require('./segmented-control'); });
    return;
  }
  root.inventoryHelpOverlay = factory(root, root.stringUtils, function () { return root.inventorySegmentedControl; });
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, stringUtils, loadSegmented) {
  'use strict';

  var escapeHtml = stringUtils && stringUtils.escapeHtml;
  if (typeof escapeHtml !== 'function') {
    throw new Error('inventoryHelpOverlay: renderer/shared/string-utils.js must load before this module');
  }

  function sanitizeToken(value, fallback) {
    var normalized = String(value || '').trim();
    return /^[A-Za-z0-9_-]+$/.test(normalized) ? normalized : fallback;
  }

  var FOCUSABLE_SELECTOR = [
    'button:not([disabled])',
    '[href]',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  var CLOSE_MARK = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"'
    + ' fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">'
    + '<path d="M3.5 3.5l9 9m0-9l-9 9"/></svg>';
  var SWITCHER_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];

  function createHelpOverlay(deps) {
    var options = deps || {};
    var doc = options.document || (typeof document !== 'undefined' ? document : null);
    var hostId = sanitizeToken(options.hostId, 'inv-help-overlay');
    var overlayManager = options.overlayManager || (root && root.rendererOverlayManagerController) || null;

    var hostEl = null;
    var dialogEl = null;
    var closeButtonEl = null;
    var savedFocusEl = null;
    var open = false;
    var currentOnClose = null;
    var usingManager = false;
    var currentBeforeClose = null;
    var currentFallbackFocusEl = null;
    var heldInert = [];
    var scrimPressed = false;
    var segmented = null;
    var switcherEl = null;
    var switcherState = null;
    var switcherReverting = false;
    var openSerial = 0;

    function ensureHost() {
      if (!doc || !doc.body) return null;
      if (hostEl && doc.body.contains(hostEl)) return hostEl;
      hostEl = doc.createElement('div');
      hostEl.id = hostId;
      hostEl.className = 'inv-help-overlay-host';
      hostEl.hidden = true;
      return hostEl;
    }

    function getFocusable() {
      if (!dialogEl) return [];
      return Array.from(dialogEl.querySelectorAll(FOCUSABLE_SELECTOR))
        .filter(function (el) {
          if (!el || el.getAttribute('tabindex') === '-1') return false; // the unselected switcher option is not a Tab stop
          return el.offsetParent !== null || el === closeButtonEl;
        });
    }

    // Escape, a click outside and the close button ask beforeClose first; its `false` keeps the dialog open.
    function requestClose(reason) {
      if (!open) return;
      if (currentBeforeClose && (reason === 'escape' || reason === 'outside' || reason === 'close')) {
        var allowed;
        try { allowed = currentBeforeClose(reason) !== false; } catch (_e) { allowed = true; }
        if (!allowed) return;
      }
      closeOverlay();
    }

    function holdInert(value) {
      var targets = value;
      if (typeof targets === 'function') {
        try { targets = targets(); } catch (_e) { targets = []; }
      }
      if (!Array.isArray(targets)) targets = targets ? [targets] : [];
      targets.forEach(function (target, index) {
        if (!target || typeof target.setAttribute !== 'function' || targets.indexOf(target) !== index) return;
        var hasProperty = 'inert' in target;
        heldInert.push({
          target: target,
          hasProperty: hasProperty,
          propertyValue: hasProperty ? Boolean(target.inert) : false,
          attributeValue: target.hasAttribute('inert') ? target.getAttribute('inert') : null,
        });
        if (hasProperty) target.inert = true;
        else target.setAttribute('inert', '');
      });
    }

    function releaseInert() {
      var held = heldInert;
      heldInert = [];
      held.forEach(function (entry) {
        if (entry.hasProperty) entry.target.inert = entry.propertyValue;
        if (entry.attributeValue !== null) entry.target.setAttribute('inert', entry.attributeValue);
        else entry.target.removeAttribute('inert');
      });
    }

    function handleKeydown(event) {
      if (!open) return;
      var key = String(event.key || '');
      if (key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        requestClose('escape');
        return;
      }
      if (key === 'Tab') {
        var focusable = getFocusable();
        if (!focusable.length) {
          event.preventDefault();
          if (closeButtonEl) {
            try { closeButtonEl.focus(); } catch (_e) { /* ignore */ }
          }
          return;
        }
        var first = focusable[0];
        var last = focusable[focusable.length - 1];
        var activeEl = doc.activeElement;
        if (event.shiftKey) {
          if (activeEl === first || activeEl === dialogEl || !dialogEl.contains(activeEl)) {
            event.preventDefault();
            try { last.focus(); } catch (_e) { /* ignore */ }
          }
        } else if (activeEl === last) {
          event.preventDefault();
          try { first.focus(); } catch (_e) { /* ignore */ }
        }
      }
    }

    // A press closes only when a primary-button mousedown and its mouseup both land on the host itself.
    function handleScrimDown(event) {
      scrimPressed = !!open && !!hostEl && event.button === 0 && event.target === hostEl;
      if (scrimPressed) event.preventDefault();
    }

    function handleScrimUp(event) {
      var pressed = scrimPressed;
      scrimPressed = false;
      if (!pressed || !open || !hostEl) return;
      if (event.button === 0 && event.target === hostEl) {
        event.preventDefault();
        requestClose('outside');
      }
    }

    function switcherGroup() {
      return switcherEl ? switcherEl.querySelector('.inv-segmented') : null;
    }

    // The helper's own click and arrow handling flips the selection; the caller decides what the choice means.
    function handleSwitcherChange(event) {
      event.stopPropagation();
      var state = switcherState;
      var group = switcherGroup();
      if (switcherReverting || !state || !group) return;
      var next = event.detail && event.detail.value != null ? String(event.detail.value) : '';
      if (!next || next === state.value) return;
      var serial = openSerial;
      if (typeof state.onChange === 'function') {
        try { state.onChange(next); } catch (_e) { /* the caller's problem; the old value stays shown */ }
      }
      if (!open || serial !== openSerial || switcherState !== state || !switcherGroup()) return;
      var hadFocus = switcherEl.contains(doc.activeElement);
      switcherReverting = true;
      try { segmented.select(group, state.value); } finally { switcherReverting = false; }
      var on = group.querySelector('[aria-checked="true"]');
      if (hadFocus && on) {
        try { on.focus(); } catch (_e) { /* ignore */ }
      }
    }

    // One click must be one choice too: the document's own segmented handler would flip a declined switch back.
    function stopHere(event) { event.stopPropagation(); }

    // One arrow press must be one choice: where the app also listens on the document, it stops here.
    function handleSwitcherKeydown(event) {
      if (SWITCHER_KEYS.indexOf(String(event.key || '')) !== -1) event.stopPropagation();
    }

    function mountSwitcher(spec) {
      if (!spec || typeof spec !== 'object') return '';
      segmented = (root && typeof root.inventorySegmentedControl === 'function' && root.inventorySegmentedControl)
        || (typeof loadSegmented === 'function' ? loadSegmented() : null);
      if (typeof segmented !== 'function') return '';
      var group = segmented({
        ariaLabel: spec.label,
        value: spec.value,
        options: Array.isArray(spec.options) ? spec.options : [],
        className: 'inv-segmented--compact',
      });
      if (!group) return '';
      switcherState = { value: String(spec.value == null ? '' : spec.value), onChange: spec.onChange };
      return '<div class="inv-help-overlay-switcher">' + group + '</div>';
    }

    function wireSwitcher() {
      switcherEl = dialogEl ? dialogEl.querySelector('.inv-help-overlay-switcher') : null;
      if (!switcherEl) {
        switcherState = null;
        return;
      }
      if (typeof segmented.initSegmentedHandlers === 'function') segmented.initSegmentedHandlers(switcherEl);
      switcherEl.addEventListener('keydown', handleSwitcherKeydown);
      switcherEl.addEventListener('inv-segmented-change', handleSwitcherChange);
      switcherEl.addEventListener('click', stopHere);
    }

    function unwireSwitcher() {
      if (switcherEl) {
        switcherEl.removeEventListener('keydown', handleSwitcherKeydown);
        switcherEl.removeEventListener('inv-segmented-change', handleSwitcherChange);
        switcherEl.removeEventListener('click', stopHere);
      }
      switcherEl = null;
      switcherState = null;
      switcherReverting = false;
    }

    function openOverlay(config) {
      if (!doc) return;
      // Idempotent reopen: tear down any prior instance first so we don't
      // stack duplicate close/scrim/keydown listeners on the same host.
      if (open) closeOverlay();
      var conf = config || {};
      var titleText = String(conf.title || 'Help').trim() || 'Help';
      var titleId = sanitizeToken(conf.titleId, hostId + '-title');
      var bodyHtml = typeof conf.bodyHtml === 'string' ? conf.bodyHtml : '';
      var closeLabel = String(conf.closeLabel || 'Close').trim() || 'Close';
      var headerHtml = typeof conf.headerHtml === 'string' ? conf.headerHtml : '';
      var wide = conf.size === 'wide';
      var initialFocusSelector = typeof conf.initialFocusSelector === 'string' ? conf.initialFocusSelector : '';
      var focusDialog = conf.initialFocus === 'dialog';
      var focusSwitcher = conf.initialFocus === 'switcher';
      var onRender = typeof conf.onRender === 'function' ? conf.onRender : null;
      var subtitleText = typeof conf.subtitle === 'string' ? conf.subtitle.trim() : '';
      var subtitleId = titleId + '-subtitle';
      currentOnClose = typeof conf.onClose === 'function' ? conf.onClose : null;
      currentBeforeClose = typeof conf.beforeClose === 'function' ? conf.beforeClose : null;
      currentFallbackFocusEl = conf.fallbackFocusTo || null;
      openSerial += 1;
      var switcherHtml = mountSwitcher(conf.switcher);

      var host = ensureHost();
      if (!host) return;
      host.classList.toggle('inv-help-overlay-host--instant', conf.instant === true);
      // Appended again on every open so the last opened overlay is last in DOM order.
      doc.body.appendChild(host);
      savedFocusEl = doc.activeElement;

      host.innerHTML = '<div'
        + (wide ? ' class="inv-help-overlay-dialog inv-help-overlay-dialog--wide"' : ' class="inv-help-overlay-dialog"')
        + ' role="dialog"'
        + ' aria-modal="true"'
        + ' aria-labelledby="' + escapeHtml(titleId) + '"'
        + (subtitleText ? ' aria-describedby="' + escapeHtml(subtitleId) + '"' : '')
        + ' tabindex="-1"'
        + '>'
        + (switcherHtml ? '<div class="inv-help-overlay-header inv-help-overlay-header--switcher">' : '<div class="inv-help-overlay-header">')
        + switcherHtml
        + (subtitleText ? '<div class="inv-help-overlay-heading">' : '')
        + (switcherHtml ? '<h2 class="inv-help-overlay-title sr-only" id="' : '<h2 class="inv-help-overlay-title" id="') + escapeHtml(titleId) + '">'
        + escapeHtml(titleText)
        + '</h2>'
        + (subtitleText
          ? '<p class="inv-help-overlay-subtitle" id="' + escapeHtml(subtitleId) + '">'
            + escapeHtml(subtitleText) + '</p></div>'
          : '')
        // headerHtml is trusted, caller-escaped markup (e.g. a search field).
        + (headerHtml ? '<div class="inv-help-overlay-header-extra">' + headerHtml + '</div>' : '')
        + '<button'
        + ' type="button"'
        + ' class="inv-help-overlay-close"'
        + ' data-help-overlay-close="true"'
        + ' title="' + escapeHtml(closeLabel) + '"'
        + ' aria-label="' + escapeHtml(closeLabel) + '"'
        + '>' + CLOSE_MARK + '</button>'
        + '</div>'
        + '<div class="inv-help-overlay-body">'
        + bodyHtml
        + '</div>'
        + '</div>';

      host.hidden = false;
      dialogEl = host.querySelector('.inv-help-overlay-dialog');
      closeButtonEl = host.querySelector('[data-help-overlay-close]');
      open = true;
      wireSwitcher();

      if (closeButtonEl) {
        closeButtonEl.addEventListener('click', handleCloseClick);
      }
      scrimPressed = false;
      host.addEventListener('mousedown', handleScrimDown);
      host.addEventListener('mouseup', handleScrimUp);

      // usingManager reflects whether the manager actually took ownership
      // (open()'s truthy RETURN, not merely its presence) -- open() reports
      // false with no stack entry pushed on a duplicate id / missing root,
      // and treating that as "managed" would both call manager.close() as a
      // no-op below and skip the local savedFocusEl restore, stranding focus.
      usingManager = !!(overlayManager && typeof overlayManager.open === 'function' && overlayManager.open({
        id: hostId,
        root: dialogEl,
        onRequestClose: requestClose,
        restoreFocusTo: savedFocusEl,
        fallbackFocusTo: conf.fallbackFocusTo,
        inertTargets: conf.inertTargets,
      }));
      if (!usingManager) {
        holdInert(conf.inertTargets);
        // Escape + Tab-trap + focus-restore all come from the shared stack
        // when usingManager is true; no local keydown listener in that case
        // (that would be a second Escape handler racing the manager's -- the
        // exact UIUX-019 defect). Otherwise fall back to the local path.
        doc.addEventListener('keydown', handleKeydown, true);
      }

      if (onRender) {
        try { onRender(dialogEl); } catch (_e) { /* swallow */ }
      }

      try {
        var initialTarget = null;
        if (focusDialog) {
          initialTarget = dialogEl;
        } else if (focusSwitcher && switcherEl) {
          initialTarget = switcherEl.querySelector('[role="radio"][aria-checked="true"]')
            || switcherEl.querySelector('[role="radio"][tabindex="0"]');
        } else if (initialFocusSelector && dialogEl) {
          try { initialTarget = dialogEl.querySelector(initialFocusSelector); } catch (_e) { initialTarget = null; }
        }
        var focusTarget = initialTarget || closeButtonEl;
        if (focusTarget) focusTarget.focus();
      } catch (_e) { /* ignore */ }
    }

    function handleCloseClick(event) {
      event.preventDefault();
      requestClose('close');
    }

    function closeOverlay() {
      if (!open) return;
      open = false;
      scrimPressed = false;
      unwireSwitcher();
      if (hostEl) {
        hostEl.removeEventListener('mousedown', handleScrimDown);
        hostEl.removeEventListener('mouseup', handleScrimUp);
        if (closeButtonEl) {
          closeButtonEl.removeEventListener('click', handleCloseClick);
        }
        hostEl.hidden = true;
        hostEl.replaceChildren();
      }
      currentBeforeClose = null;
      if (usingManager) {
        // The manager already validated it has an open()/close() pair when
        // usingManager was set; close() also performs the focus-restore
        // below (skipped locally in this branch).
        overlayManager.close(hostId);
      } else if (doc) {
        doc.removeEventListener('keydown', handleKeydown, true);
      }
      // Released before focus goes back: an inert opener cannot take it.
      releaseInert();
      dialogEl = null;
      closeButtonEl = null;

      var onClose = currentOnClose;
      currentOnClose = null;
      if (!usingManager && savedFocusEl) {
        // Mirror the overlay manager's re-render resilience: if the saved
        // node was detached while the overlay was open, re-resolve the same
        // logical control by id before giving up (GUI finding 2026-07-20).
        var restoreTarget = savedFocusEl;
        if (restoreTarget.isConnected === false) {
          restoreTarget = (restoreTarget.id && doc && doc.getElementById(restoreTarget.id)) || null;
        }
        if (!restoreTarget && currentFallbackFocusEl && currentFallbackFocusEl.isConnected !== false) {
          restoreTarget = currentFallbackFocusEl;
        }
        if (restoreTarget && typeof restoreTarget.focus === 'function') {
          try { restoreTarget.focus(); } catch (_e) { /* ignore */ }
        }
      }
      savedFocusEl = null;
      currentFallbackFocusEl = null;
      usingManager = false;
      if (onClose) {
        try { onClose(); } catch (_e) { /* swallow */ }
      }
    }

    function isOpen() {
      return open;
    }

    function destroy() {
      if (open) closeOverlay();
      if (hostEl && hostEl.parentNode) {
        hostEl.parentNode.removeChild(hostEl);
      }
      hostEl = null;
    }

    return {
      open: openOverlay,
      close: closeOverlay,
      isOpen: isOpen,
      destroy: destroy,
    };
  }

  return { createHelpOverlay: createHelpOverlay };
});
