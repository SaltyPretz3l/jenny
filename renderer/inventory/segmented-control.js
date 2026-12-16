/**
 * renderer/inventory/segmented-control.js
 *
 * Accessible segmented control primitive (UMD). A closed-enum picker
 * rendered as role="radiogroup" with role="radio" options and roving
 * tabindex keyboard navigation (the four arrow keys, Home and End).
 *
 * The selection is painted by ONE fill element (.inv-segmented-fill) that
 * slides and resizes between the measured option bounds. It is created and
 * placed by select()/sync() once the group has a layout; until then (first
 * paint, a hidden group) the selected option paints the same fill itself.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.inventorySegmentedControl = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Closed-enum size guard: a segmented control only reads well with a small,
  // fixed option set. Below MIN or above MAX we render an empty string rather
  // than a degenerate (single-option) or overcrowded (5+) control — callers
  // get an obvious "nothing rendered" signal instead of a silently-clamped
  // list that would hide missing/extra options upstream.
  var MIN_OPTIONS = 2;
  var MAX_OPTIONS = 4;
  // A caller with a longer fixed enum (the Home usage range: 1d..All) opts in
  // with opts.maxOptions, capped here so the control never becomes a menu.
  var MAX_OPTIONS_CEILING = 7; // the composer's Thinking row: Model default plus six efforts
  // A swatch control (the palette picker) is a row of colour dots, not text
  // segments, so it may hold a full palette list.
  var MAX_SWATCH_OPTIONS = 16;

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function sanitizeToken(value, fallback) {
    var normalized = String(value || '').trim();
    return /^[A-Za-z0-9_-]+$/.test(normalized) ? normalized : fallback;
  }

  function sanitizeClassName(value) {
    return String(value || '')
      .trim()
      .split(/\s+/)
      .filter(function (token) {
        return /^[A-Za-z0-9_-]+$/.test(token);
      })
      .join(' ');
  }

  // Only plain hex colours reach the style attribute; anything else drops the swatch.
  function swatchOf(opt) {
    var pair = opt && opt.swatch;
    if (!Array.isArray(pair) || pair.length < 2) return null;
    var bg = String(pair[0]).trim();
    var accent = String(pair[1]).trim();
    var hex = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
    return hex.test(bg) && hex.test(accent) ? { bg: bg, accent: accent } : null;
  }

  /**
   * Render a segmented control.
   * @param {Object} opts
   * @param {string} [opts.id] - Emitted as data-inv-segmented="<id>" (sanitized token)
   * @param {string} [opts.ariaLabel] - Accessible radiogroup label
   * @param {string} [opts.describedBy] - Id of the help text, written as aria-describedby on the group
   * @param {string} [opts.value] - Currently selected option value
   * @param {Array<{value:string,label:string,disabled?:boolean,tooltip?:string}>} opts.options - 2..4 options (up to opts.maxOptions)
   * @param {number} [opts.maxOptions] - raise the option ceiling above 4 (capped at 7)
   * An option may carry `iconHtml`: TRUSTED markup (the caller's own SVG constant, never user text), drawn
   * before the label and hidden from screen readers.
   * Options may also carry `swatch: [bgHex, accentHex]` (a colour dot instead of text; the label
   * becomes the accessible name and tooltip, and the ceiling rises to 16) and `groupStart: true`.
   * A text option may carry `count` (a whole number above 0, drawn after the label and hidden from
   * screen readers; the caller dresses `.inv-segmented-count`) and `ariaLabel` (its accessible name,
   * which should then say the count in words).
   * @param {boolean} [opts.disabled] - Disables the whole group
   * @param {string} [opts.className] - Extra class names
   * @param {Object<string,string>} [opts.dataset] - Extra data-* attrs (key must match /^[a-z][a-z0-9-]*$/)
   * @returns {string} HTML string (empty string when options.length is out of [2,4], or [2,maxOptions])
   */
  function segmentedControl(opts) {
    var o = opts || {};
    var options = Array.isArray(o.options) ? o.options : [];
    var hasSwatch = options.some(function (item) { return swatchOf(item) !== null; });
    var maxOptions = hasSwatch
      ? MAX_SWATCH_OPTIONS
      : Math.min(MAX_OPTIONS_CEILING, Math.max(MAX_OPTIONS, Math.trunc(Number(o.maxOptions)) || 0));
    if (options.length < MIN_OPTIONS || options.length > maxOptions) return '';

    var id = sanitizeToken(o.id, '');
    var disabled = Boolean(o.disabled);
    var current = String(o.value == null ? '' : o.value);
    var cls = 'inv-segmented';
    if (hasSwatch) cls += ' inv-segmented--swatch';
    if (disabled) cls += ' inv-segmented--disabled';
    var extraClassName = sanitizeClassName(o.className);
    if (extraClassName) cls += ' ' + extraClassName;

    var dataset = '';
    if (o.dataset && typeof o.dataset === 'object') {
      var keys = Object.keys(o.dataset);
      for (var i = 0; i < keys.length; i += 1) {
        var rawKey = keys[i];
        if (!/^[a-z][a-z0-9-]*$/.test(rawKey)) continue;
        dataset += ' data-' + rawKey + '="' + escapeHtml(o.dataset[rawKey]) + '"';
      }
    }

    // Selection (aria-checked/--on) tracks the value match only; the roving
    // tab stop is a separate concern — it sits on the selected option unless
    // that option is disabled/absent (a disabled button is unfocusable), in
    // which case the first enabled option takes it so the group stays
    // reachable via Tab without faking a selection the caller never made.
    var selectedIndex = -1;
    for (var s = 0; s < options.length; s += 1) {
      if (String(options[s] && options[s].value) === current) {
        selectedIndex = s;
        break;
      }
    }
    var tabStopIndex = selectedIndex;
    if (tabStopIndex === -1 || (options[tabStopIndex] && options[tabStopIndex].disabled)) {
      tabStopIndex = -1;
      for (var f = 0; f < options.length; f += 1) {
        if (!(options[f] && options[f].disabled)) {
          tabStopIndex = f;
          break;
        }
      }
    }

    var rendered = '';
    for (var j = 0; j < options.length; j += 1) {
      var opt = options[j] || {};
      var optValue = String(opt.value == null ? '' : opt.value);
      var optLabel = String(opt.label == null ? optValue : opt.label);
      var optTooltip = typeof opt.tooltip === 'string' ? opt.tooltip : null;
      var optDisabled = Boolean(opt.disabled);
      var isSelected = j === selectedIndex;
      var optCls = 'inv-segmented-option';
      if (isSelected) optCls += ' inv-segmented-option--on';
      var swatch = swatchOf(opt);
      var titleText = optTooltip != null ? optTooltip : (swatch ? optLabel : null);
      var optCount = !swatch && Number.isSafeInteger(opt.count) && opt.count > 0 ? opt.count : 0;
      var optAria = swatch ? optLabel : (typeof opt.ariaLabel === 'string' && opt.ariaLabel ? opt.ariaLabel : '');
      var labelHtml = swatch
        ? '<span class="inv-segmented-swatch" style="--inv-swatch-bg:' + swatch.bg + ';--inv-swatch-accent:' + swatch.accent + '" aria-hidden="true"></span>'
        : (typeof opt.iconHtml === 'string' && opt.iconHtml ? '<span class="inv-segmented-icon" aria-hidden="true">' + opt.iconHtml + '</span>' : '')
          + '<span class="inv-segmented-option-label">' + escapeHtml(optLabel) + '</span>'
          + (optCount ? '<span class="inv-segmented-count" aria-hidden="true">' + optCount + '</span>' : '');
      rendered += '<button'
        + ' type="button"'
        + ' role="radio"'
        + ' class="' + optCls + '"'
        + ' data-value="' + escapeHtml(optValue) + '"' + (swatch ? '' : ' data-label="' + escapeHtml(optCount ? optLabel + ' ' + optCount : optLabel) + '"')
        + (swatch && opt.groupStart === true ? ' data-group-start="true"' : '')
        + (optAria ? ' aria-label="' + escapeHtml(optAria) + '"' : '')
        + (titleText != null ? ' title="' + escapeHtml(titleText) + '"' : '')
        + ' aria-checked="' + (isSelected ? 'true' : 'false') + '"'
        + ' tabindex="' + (j === tabStopIndex ? '0' : '-1') + '"'
        + (optDisabled ? ' disabled aria-disabled="true"' : '')
        + '>'
        + labelHtml
        + '</button>';
    }

    return '<div'
      + ' class="' + cls + '"'
      + ' role="radiogroup"'
      + (o.ariaLabel ? ' aria-label="' + escapeHtml(o.ariaLabel) + '"' : '')
      + (o.describedBy ? ' aria-describedby="' + escapeHtml(String(o.describedBy)) + '"' : '')
      + (id ? ' data-inv-segmented="' + id + '"' : '')
      + (disabled ? ' aria-disabled="true"' : '')
      + dataset
      + '>'
      + rendered
      + '</div>';
  }

  function getOptionButtons(groupEl) {
    return Array.prototype.slice.call(groupEl.querySelectorAll('.inv-segmented-option'));
  }

  var SLIDE_MS = 220; // the fill's transition in inventory-segmented.css
  var observers = typeof WeakMap === 'function' ? new WeakMap() : null;

  function fillOf(groupEl) {
    var first = groupEl.firstElementChild;
    return first && first.classList.contains('inv-segmented-fill') ? first : null;
  }

  // The option's box from the group's padding edge (the fill is anchored at its inline-start and
  // block-start corner), or null while the group has no layout (hidden). RTL mirrors the x offset.
  function measure(groupEl, option) {
    if (!option || !option.offsetWidth || !groupEl.clientWidth) return null;
    var view = groupEl.ownerDocument && groupEl.ownerDocument.defaultView;
    var rtl = view && typeof view.getComputedStyle === 'function' && view.getComputedStyle(groupEl).direction === 'rtl';
    var start = rtl ? groupEl.clientWidth - option.offsetLeft - option.offsetWidth : option.offsetLeft;
    return { x: rtl ? -start : start, y: option.offsetTop, w: option.offsetWidth, h: option.offsetHeight };
  }

  function setFill(fill, box, animate) {
    var transform = 'translate(' + box.x + 'px, ' + box.y + 'px)';
    var from = animate ? inlineBox(fill) : null;
    if (fill.style.width === box.w + 'px' && fill.style.height === box.h + 'px' && fill.style.transform === transform) return; // already there (or sliding there)
    if (!animate) fill.style.transition = 'none';
    fill.style.width = box.w + 'px';
    fill.style.height = box.h + 'px';
    fill.style.transform = transform;
    if (!animate) {
      void fill.offsetWidth; // commit the position before the transition comes back
      fill.style.transition = '';
    } else {
      fill.__invSlide = { from: from, to: box, at: Date.now() };
    }
  }

  // Keep the fill under the selected option without a measuring loop: a ResizeObserver re-places it
  // (no animation) when the group is resized or first shown, and a MutationObserver follows a class
  // change made by code that toggles --on itself instead of calling select()/sync(). Both are started
  // with the group's first selection and dropped when the group leaves the document.
  function watch(groupEl) {
    var view = groupEl.ownerDocument && groupEl.ownerDocument.defaultView;
    if (!observers || observers.has(groupEl) || !view) return;
    var watchers = [];
    observers.set(groupEl, watchers);
    var drop = function () {
      watchers.forEach(function (watcher) { watcher.disconnect(); });
      observers.delete(groupEl);
    };
    if (typeof view.ResizeObserver === 'function') {
      var resize = new view.ResizeObserver(function () {
        if (groupEl.isConnected) placeFill(groupEl, null, false);
        else drop();
      });
      resize.observe(groupEl);
      watchers.push(resize);
    }
    if (typeof view.MutationObserver === 'function') {
      var mutate = new view.MutationObserver(function () { placeFill(groupEl, null, true); });
      mutate.observe(groupEl, { attributes: true, attributeFilter: ['class'], subtree: true });
      watchers.push(mutate);
    }
  }

  // Move the one fill under the selected option. `from` is the option the selection left (used to start
  // a brand-new fill where the selection was, never from zero).
  function placeFill(groupEl, from, animate, startBox) {
    if (groupEl.classList.contains('inv-segmented--swatch')) return;
    var fill = fillOf(groupEl);
    var target = groupEl.querySelector('.inv-segmented-option--on');
    if (!target) {
      if (fill) fill.hidden = true;
      if (groupEl.classList.contains('inv-segmented--fill')) groupEl.classList.remove('inv-segmented--fill');
      return;
    }
    var box = measure(groupEl, target);
    if (!box) return; // no layout yet: the option keeps painting its own selection
    // Watch only a group that has layout: a group never shown would never report a size, so its observers
    // could not notice it leave the document and would keep it alive.
    watch(groupEl);
    var visible = fill && !fill.hidden;
    if (!fill) {
      fill = groupEl.ownerDocument.createElement('span');
      fill.className = 'inv-segmented-fill';
      fill.setAttribute('aria-hidden', 'true');
      groupEl.insertBefore(fill, groupEl.firstChild);
    }
    var start = startBox || (!visible && from && from !== target ? measure(groupEl, from) : null);
    fill.hidden = false;
    if (start) setFill(fill, start, false);
    if (!groupEl.classList.contains('inv-segmented--fill')) groupEl.classList.add('inv-segmented--fill');
    setFill(fill, box, animate && (visible || Boolean(start)));
  }

  // The box a fill was placed at (its inline style), or null before its first placement.
  function inlineBox(fill) {
    var xy = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(fill.style.transform || '');
    var box = xy ? { x: Number(xy[1]), y: Number(xy[2]), w: parseFloat(fill.style.width), h: parseFloat(fill.style.height) } : null;
    return box && isFinite(box.w) && isFinite(box.h) ? box : null;
  }

  // Many hosts redraw a group from fresh markup in their change handler, which would drop the fill mid-slide.
  // For the slide's length after a pick, a rewritten group with the same id starts its fill where the old
  // one is by now and slides on. The watch runs only then, so an idle page pays nothing.
  function carryAcrossRedraw(groupEl) {
    var fill = fillOf(groupEl);
    var slide = fill && fill.__invSlide;
    var id = groupEl.getAttribute('data-inv-segmented');
    var doc = groupEl.ownerDocument;
    var view = doc && doc.defaultView;
    if (!slide || !slide.from || !id || !view || typeof view.MutationObserver !== 'function') return;
    var watcher = new view.MutationObserver(function () {
      if (groupEl.isConnected) return;
      stop();
      var next = doc.querySelector('.inv-segmented[data-inv-segmented="' + id + '"]');
      if (!next || fillOf(next)) return;
      var t = Math.min(1, (Date.now() - slide.at) / SLIDE_MS);
      var mix = function (key) { return slide.from[key] + (slide.to[key] - slide.from[key]) * t; };
      placeFill(next, null, true, { x: mix('x'), y: mix('y'), w: mix('w'), h: mix('h') });
    });
    var timer = view.setTimeout(function () { stop(); }, SLIDE_MS);
    function stop() { watcher.disconnect(); view.clearTimeout(timer); }
    watcher.observe(doc.documentElement || doc, { childList: true, subtree: true });
  }

  // Selection state shared by select() and sync(): aria-checked, the roving tab stop and the --on
  // modifier follow `selected` (null = none). A disabled or absent selection hands the tab stop to the
  // first enabled option, like the initial render.
  function applySelection(groupEl, buttons, selected) {
    var previous = groupEl.querySelector('.inv-segmented-option--on');
    var tabStop = selected && !selected.disabled ? selected : null;
    for (var f = 0; !tabStop && f < buttons.length; f += 1) {
      if (!buttons[f].disabled) tabStop = buttons[f];
    }
    for (var i = 0; i < buttons.length; i += 1) {
      var btn = buttons[i];
      btn.setAttribute('aria-checked', btn === selected ? 'true' : 'false');
      btn.setAttribute('tabindex', btn === tabStop ? '0' : '-1');
      btn.classList.toggle('inv-segmented-option--on', btn === selected);
    }
    // An unchanged value on a watched group needs no measuring: a caller that re-selects on every render (the
    // browser view does, per streamed update) must not force a layout; the observers keep the fill placed.
    if (previous === selected && observers && observers.has(groupEl)) return;
    placeFill(groupEl, previous, true);
  }

  function buttonFor(buttons, value) {
    for (var t = 0; t < buttons.length; t += 1) {
      if (buttons[t].getAttribute('data-value') === value) return buttons[t];
    }
    return null;
  }

  /**
   * Select an option within a rendered group: syncs aria-checked, the roving
   * tabindex, the --on modifier and the sliding fill, then dispatches a
   * bubbling `inv-segmented-change` custom event. The value commits here, in
   * the call; the slide is paint only.
   * @param {HTMLElement} groupEl - The [role="radiogroup"].inv-segmented element
   * @param {string} nextValue
   */
  function select(groupEl, nextValue) {
    if (!groupEl) return;
    var value = String(nextValue == null ? '' : nextValue);
    var buttons = getOptionButtons(groupEl);
    // Resolve the target before mutating: a no-match or disabled-target select
    // must be a strict no-op, never a state where every tab stop was cleared.
    var target = buttonFor(buttons, value);
    if (!target || target.disabled) return;
    applySelection(groupEl, buttons, target);
    carryAcrossRedraw(groupEl); // armed before the change event, whose handler may redraw the group
    var view = groupEl.ownerDocument && groupEl.ownerDocument.defaultView || null;
    var EventCtor = view && typeof view.CustomEvent === 'function' ? view.CustomEvent : typeof CustomEvent === 'function' ? CustomEvent : null;
    if (EventCtor) {
      groupEl.dispatchEvent(new EventCtor('inv-segmented-change', {
        bubbles: true,
        detail: { id: groupEl.getAttribute('data-inv-segmented'), value: value },
      }));
    }
  }

  /**
   * Mirror a value into a rendered group WITHOUT a change event (restoring saved state, a
   * programmatic update). A value that matches no option (a derived "custom" state) clears the
   * selection and keeps the group reachable by Tab.
   * @param {HTMLElement} groupEl
   * @param {string} nextValue
   */
  function sync(groupEl, nextValue) {
    if (!groupEl || typeof groupEl.querySelectorAll !== 'function') return;
    var buttons = getOptionButtons(groupEl);
    applySelection(groupEl, buttons, buttonFor(buttons, String(nextValue == null ? '' : nextValue)));
  }

  function isGroupDisabled(groupEl) {
    return groupEl.classList.contains('inv-segmented--disabled') || groupEl.getAttribute('aria-disabled') === 'true';
  }

  function nextEnabledIndex(buttons, fromIndex, direction) {
    var count = buttons.length;
    if (count === 0) return -1;
    var index = fromIndex;
    for (var step = 0; step < count; step += 1) {
      index = (index + direction + count) % count;
      if (!buttons[index].disabled) return index;
    }
    return -1;
  }

  /**
   * Install delegated click + keyboard handlers for segmented controls, once
   * per root (guarded like toggle-switch's initToggleHandlers).
   * @param {HTMLElement|Document} rootEl
   */
  function initSegmentedHandlers(rootEl) {
    var none = function () {};
    if (!rootEl || typeof rootEl.addEventListener !== 'function') return none;
    if (rootEl.__invSegmentedHandlersInstalled) return none;
    rootEl.__invSegmentedHandlersInstalled = true;

    rootEl.addEventListener('click', onClick);
    rootEl.addEventListener('keydown', onKeydown);
    // A host with a shorter life than the page (a split pane's picker) takes the handlers off again.
    return function uninstall() {
      rootEl.removeEventListener('click', onClick);
      rootEl.removeEventListener('keydown', onKeydown);
      rootEl.__invSegmentedHandlersInstalled = false;
    };

    function onClick(event) {
      var option = event.target.closest('.inv-segmented-option');
      if (!option || option.disabled) return;
      // Match the keyboard path: re-clicking the selected option is a no-op,
      // never a redundant inv-segmented-change.
      if (option.getAttribute('aria-checked') === 'true') return;
      var group = option.closest('.inv-segmented');
      if (!group || isGroupDisabled(group)) return;
      select(group, option.getAttribute('data-value'));
    }

    function onKeydown(event) {
      // A nested root (a popover host inside document) already moved this key.
      if (event.isComposing || event.defaultPrevented) return;
      var key = event.key;
      if (key === 'ArrowDown') key = 'ArrowRight';
      else if (key === 'ArrowUp') key = 'ArrowLeft';
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
      var option = event.target.closest && event.target.closest('.inv-segmented-option');
      if (!option || option.disabled) return;
      var group = option.closest('.inv-segmented');
      if (!group || isGroupDisabled(group)) return;
      var buttons = getOptionButtons(group);
      var currentIndex = buttons.indexOf(option);
      if (currentIndex === -1) return;

      var targetIndex = -1;
      if (key === 'ArrowRight') {
        targetIndex = nextEnabledIndex(buttons, currentIndex, 1);
      } else if (key === 'ArrowLeft') {
        targetIndex = nextEnabledIndex(buttons, currentIndex, -1);
      } else if (key === 'Home') {
        targetIndex = !buttons[0].disabled ? 0 : nextEnabledIndex(buttons, -1, 1);
      } else if (key === 'End') {
        var lastIndex = buttons.length - 1;
        targetIndex = !buttons[lastIndex].disabled ? lastIndex : nextEnabledIndex(buttons, lastIndex, -1);
      }
      if (targetIndex === -1 || targetIndex === currentIndex) return;

      event.preventDefault();
      // Focus first: a change listener may lock the group while it saves, and
      // a locked option cannot take focus afterwards.
      buttons[targetIndex].focus();
      select(group, buttons[targetIndex].getAttribute('data-value'));
    }
  }

  segmentedControl.select = select;
  segmentedControl.sync = sync;
  segmentedControl.initSegmentedHandlers = initSegmentedHandlers;
  segmentedControl.escapeHtml = escapeHtml;
  segmentedControl.sanitizeToken = sanitizeToken;
  segmentedControl.sanitizeClassName = sanitizeClassName;
  return segmentedControl;
});
