/* renderer/chat/renderer-steady-line-motion.js -- the steady line's small motions (row 206, thinking row pace).
 * crossfadeText: one thinking sentence dissolves into the next (out 120 ms, in 200 ms), latest call wins,
 * and no motion at all under prefers-reduced-motion. patchParagraphs: the open thinking window grows its
 * paragraphs in place (a tail appended to the last <p>), so the reader's position and selection hold. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSteadyLineMotion = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const FADE_OUT_MS = 120;
  const FADE_IN_MS = 200;
  const MAX_TEXT_NODES = 64;
  const WINDOW_ANCHOR_CHARS = 64;

  // The fade in flight on each node: { target, anims: [animation], onWritten }.
  const fades = new WeakMap();
  // Raw source text last applied to each <p> in .now-window (preserves nodes & selection).
  const paragraphSources = new WeakMap();
  // Cached extracted text for finalized hidden reasoning stream units (F7).
  const unitTextCache = new WeakMap();

  const defaultEscape = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const hasInlineMarkers = (text) => text.includes('`') || text.includes('**');

  function formatCodeSpans(text, esc) {
    if (!text.includes('`')) return esc(text);
    let out = '';
    let pos = 0;
    const re = /`([^`\r\n]+)`/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match.index > pos) out += esc(text.slice(pos, match.index));
      out += `<code>${esc(match[1])}</code>`;
      pos = match.index + match[0].length;
    }
    if (pos < text.length) out += esc(text.slice(pos));
    return out;
  }

  /**
   * Formats balanced inline `code` and **bold** safely for `.now-window` paragraphs (D4 A).
   * Escapes all raw HTML first; ignores unclosed or multi-line markers while streaming.
   */
  function formatThoughtInlineHtml(text, escapeHtml) {
    const esc = typeof escapeHtml === 'function' ? escapeHtml : defaultEscape;
    const raw = String(text == null ? '' : text);
    if (!hasInlineMarkers(raw)) return esc(raw);
    let out = '';
    let pos = 0;
    const tokenRe = /`([^`\r\n]+)`|\*\*([^*\r\n]+)\*\*/g;
    let match;
    while ((match = tokenRe.exec(raw)) !== null) {
      if (match.index > pos) out += esc(raw.slice(pos, match.index));
      if (match[1] !== undefined) out += `<code>${esc(match[1])}</code>`;
      else out += `<strong>${formatCodeSpans(match[2], esc)}</strong>`;
      pos = match.index + match[0].length;
    }
    if (pos < raw.length) out += esc(raw.slice(pos));
    return out;
  }

  const prefersReducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;

  /** Ends a fade in flight; the node keeps the text it has, at full opacity. */
  function cancelFade(node) {
    const fade = node && fades.get(node);
    if (!fade) return;
    fades.delete(node);
    fade.anims.forEach((anim) => { anim.onfinish = null; anim.cancel(); });
  }

  /** Writes `text` into `node` with a short dissolve; the newest call wins and the node never ends stale or faded. */
  // `reduceMotion` is a boolean or a function read only when a fade would start.
  function crossfadeText(node, text, { reduceMotion = false, onWritten } = {}) {
    if (!node) return;
    const fade = fades.get(node);
    if (fade && fade.target === text) { fade.onWritten = onWritten; return; }
    cancelFade(node);
    if (node.textContent === text) return;
    if ((typeof reduceMotion === 'function' ? reduceMotion() : reduceMotion) === true || typeof node.animate !== 'function') {
      node.textContent = text;
      if (typeof onWritten === 'function') onWritten();
      return;
    }
    const state = { target: text, from: node.textContent, anims: [], onWritten };
    fades.set(node, state);
    const out = node.animate(
      [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-3px)' }],
      { duration: FADE_OUT_MS, easing: 'ease-in', fill: 'forwards' },
    );
    state.anims = [out];
    out.onfinish = () => {
      // A full render rewrote the label mid-fade (a wait card, a step): its words win, the old sentence is not written over them.
      if (node.textContent !== state.from) { cancelFade(node); return; }
      node.textContent = text;
      const incoming = node.animate(
        [{ opacity: 0, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }],
        { duration: FADE_IN_MS, easing: 'ease-out' },
      );
      incoming.onfinish = () => { if (fades.get(node) === state) fades.delete(node); };
      state.anims = [incoming];
      out.onfinish = null;
      out.cancel();
      if (typeof state.onWritten === 'function') state.onWritten();
    };
  }

  /** Writes a label: a dissolve when `fade`, else plainly (and any dissolve in flight ends). */
  function writeLabel(node, text, { fade = false, onWritten } = {}) {
    if (fade) { crossfadeText(node, text, { reduceMotion: prefersReducedMotion, onWritten }); return; }
    cancelFade(node);
    if (node && node.textContent !== text) node.textContent = text;
  }

  /** How long the words on the line stay: reading pace for a thinking sentence after a thinking sentence, else `shortMs`. */
  function holdFor(clockModule, shown, next, shortMs) {
    const reading = next.kind === 'thinking' && shown && shown.kind === 'thinking' && shown.label && typeof clockModule.readingHoldMs === 'function';
    return reading ? clockModule.readingHoldMs(shown.label) : shortMs;
  }

  // Merging text nodes would drop a reader's selection inside the paragraph; it waits until there is none.
  function selectionInside(node) {
    const selection = node.ownerDocument?.getSelection?.();
    return Boolean(selection && !selection.isCollapsed && node.contains(selection.anchorNode));
  }

  /** Makes `win`'s children the paragraphs, touching as little as it can: unchanged paragraphs keep identity/selection, plain growth appends a text node, and inline code/bold formats cleanly. */
  function patchParagraphs(win, paragraphs, className, options = {}) {
    const list = Array.isArray(paragraphs) ? paragraphs : [];
    const esc = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscape;
    list.forEach((paragraph, index) => {
      const existing = win.children[index];
      const formatted = hasInlineMarkers(paragraph);
      if (!existing) {
        const created = win.ownerDocument.createElement('p');
        created.className = className;
        if (formatted) created.innerHTML = formatThoughtInlineHtml(paragraph, esc);
        else created.textContent = paragraph;
        paragraphSources.set(created, paragraph);
        win.appendChild(created);
        return;
      }
      const prevSource = paragraphSources.get(existing);
      if (prevSource === paragraph) return;
      const isPlainNode = existing.children.length === 0;
      const currentPlain = prevSource !== undefined ? prevSource : (isPlainNode ? existing.textContent : null);
      if (!formatted && isPlainNode && currentPlain && !hasInlineMarkers(currentPlain) && paragraph.startsWith(currentPlain)) {
        if (paragraph.length > currentPlain.length) {
          existing.appendChild(win.ownerDocument.createTextNode(paragraph.slice(currentPlain.length)));
          if (existing.childNodes.length > MAX_TEXT_NODES && !selectionInside(existing)) existing.normalize();
        }
        paragraphSources.set(existing, paragraph);
        return;
      }
      if (selectionInside(existing)) return;
      if (formatted) {
        const nextHtml = formatThoughtInlineHtml(paragraph, esc);
        if (existing.innerHTML !== nextHtml) existing.innerHTML = nextHtml;
      } else if (!isPlainNode || existing.textContent !== paragraph) {
        existing.textContent = paragraph;
      }
      paragraphSources.set(existing, paragraph);
    });
    while (win.children.length > list.length) win.lastElementChild.remove();
  }

  /** Collects plain text from a rendered markdown unit, skipping interactive UI controls (Copy buttons, toolbars). */
  function plainUnitText(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType === 1) {
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'BUTTON' || node.classList?.contains('inv-codeblock-toolbar')) return '';
    }
    if (!node.childNodes || !node.childNodes.length) return node.textContent || '';
    let out = '';
    for (let i = 0; i < node.childNodes.length; i += 1) out += plainUnitText(node.childNodes[i]);
    return out;
  }

  /** Extracts text from a rendered markdown unit while preserving inline `code` and **bold** for live/settled parity (D4 A). */
  function unitTextWithInline(node, insidePre = false) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType === 1) {
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'BUTTON' || node.classList?.contains('inv-codeblock-toolbar')) return '';
      if (tag === 'PRE') return plainUnitText(node);
      if (tag === 'CODE' && !insidePre) {
        const text = plainUnitText(node);
        return text && !/[\r\n`]/.test(text) ? `\`${text}\`` : text;
      }
      if (tag === 'STRONG' || tag === 'B') {
        let inner = '';
        for (let i = 0; i < node.childNodes.length; i += 1) inner += unitTextWithInline(node.childNodes[i], insidePre);
        return inner && !/[\r\n*]/.test(inner) ? `**${inner}**` : inner;
      }
    }
    if (!node.childNodes || !node.childNodes.length) return node.textContent || '';
    let out = '';
    for (let i = 0; i < node.childNodes.length; i += 1) out += unitTextWithInline(node.childNodes[i], insidePre);
    return out;
  }

  /**
   * Picks the slice of a thought shown in the thinking window. While the reader is paused (hovering
   * or scrolled away) or the smooth follow is still catching up, the front floor stays frozen so
   * existing paragraphs never shift under the reader's eyes; the tail stays bounded to 4x maxChars.
   * When following at the end, the floor advances on a paragraph break when available.
   */
  function sliceWindowText(thought, maxChars, { paused = false, atBottom = true } = {}) {
    const text = !thought ? '' : (!thought.live && thought.entriesText) || thought.text || thought.entriesText || '';
    if (!thought || !text) return '';
    const limit = Math.max(1, Number(maxChars) || 8000);
    const detachedLimit = limit * 4;
    let floor = Number.isFinite(thought.windowFloor) ? Math.max(0, Math.min(thought.windowFloor, text.length)) : 0;
    if (thought.windowAnchor && !text.startsWith(thought.windowAnchor, floor)) {
      const found = text.indexOf(thought.windowAnchor);
      floor = found >= 0 ? found : Math.max(0, text.length - limit);
    }
    if (!paused && text.length - floor > limit) {
      const caughtUp = typeof atBottom === 'function' ? atBottom() === true : atBottom === true;
      if (caughtUp || text.length - floor > detachedLimit) {
        let next = text.length - limit;
        const gap = text.indexOf('\n\n', next);
        if (gap >= next && text.length - (gap + 2) >= limit / 2) next = gap + 2;
        floor = next;
      }
    }
    thought.windowFloor = floor;
    thought.windowAnchor = text.slice(floor, floor + WINDOW_ANCHOR_CHARS);
    return paused ? text.slice(floor, floor + detachedLimit) : text.slice(floor);
  }

  // The live thought's text as drawn in the (hidden) reasoning row of a list, preserving inline code/bold.
  // Earlier finalized units are cached per element (F7) so each streaming token only walks the trailing unit.
  function readDrawnThought(list, known) {
    const blocks = list ? list.querySelectorAll('.reasoning-row-block[data-reasoning-live-tail="true"]') : [];
    const block = blocks[blocks.length - 1];
    if (!block) return null;
    const body = block.querySelector('.reasoning-row-panel-body');
    const units = body ? Array.from(body.children) : [];
    const key = block.closest('[data-row-id]')?.getAttribute('data-row-id') || '';
    const lastIdx = units.length - 1;
    const mark = `${key}|${units.length}|${units.length ? units[lastIdx].textContent.length : 0}`;
    if (mark === known) return null;
    const parts = [];
    for (let i = 0; i < units.length; i += 1) {
      const unit = units[i];
      const fp = unit.getAttribute('data-su-fp') || '';
      if (fp === 'elided-note') continue;
      const len = (unit.textContent || '').length;
      const cached = i < lastIdx ? unitTextCache.get(unit) : null;
      let text;
      if (cached && cached.fp === fp && cached.len === len) {
        text = cached.text;
      } else {
        text = unitTextWithInline(unit).trim();
        unitTextCache.set(unit, { fp, len, text });
      }
      if (text) parts.push(text);
    }
    return { key, text: parts.join('\n\n'), mark };
  }

  const hasThought = (thought) => Boolean(thought && (thought.live || thought.text || thought.entriesText));
  const setFlagAttr = (node, name, on) => {
    if (on) { if (node.getAttribute(name) !== 'true') node.setAttribute(name, 'true'); }
    else if (node.hasAttribute(name)) node.removeAttribute(name);
  };
  const setOptAttr = (node, name, value) => {
    if (value != null && value !== '') { if (node.getAttribute(name) !== value) node.setAttribute(name, value); }
    else if (node.hasAttribute(name)) node.removeAttribute(name);
  };

  /** Keeps data-steady-held="true" on at most the single settled reasoning row currently shown in
   *  .now-thought-shell, and only while no visible sibling sits between it and the shell (hiding/unhiding
   *  a row above visible steps shifts every row between them). */
  function syncHeldThoughtRow(row, heldRowId) {
    const list = row?.closest?.('.turn-row-list');
    if (!list || !list.children) return;
    const targetId = String(heldRowId || '').trim();
    const children = Array.from(list.children);
    const anchorRow = children.find((node) => node.getAttribute?.('data-row-kind') === 'now_line'
      && String(node.getAttribute?.('data-row-id') || '').endsWith(':now_line:thought')) || row;
    const rowIdx = children.indexOf(anchorRow);
    const hiddenRow = (node) => (node.hasAttribute?.('data-ledger-member') && node.getAttribute?.('data-ledger-show') !== 'true')
      || node.getAttribute?.('data-row-visually-empty') === 'true'
      || node.getAttribute?.('data-row-kind') === 'now_line';
    for (let i = 0; i < children.length; i += 1) {
      const node = children[i];
      if (node.getAttribute?.('data-row-kind') !== 'reasoning') continue;
      let hold = Boolean(targetId && node.getAttribute('data-row-id') === targetId);
      if (hold && rowIdx > i) {
        for (let j = i + 1; j < rowIdx; j += 1) if (!hiddenRow(children[j])) { hold = false; break; }
      }
      setFlagAttr(node, 'data-steady-held', hold);
    }
  }

  /**
   * Synchronizes the thinking shell, header toggle, live line role/ARIA attributes, and DOM order
   * idempotently (D1 A, F1, F4, F5). Keeps tool/wait rows as pure `role="status"` lines and places
   * settled thinking in its own `.now-thought-shell` above `.now-line`.
   */
  function syncThoughtAttrs(line, win, thought, open, titleOf, options = {}) {
    const has = hasThought(thought);
    const kind = options.kind !== undefined ? String(options.kind || '') : String(line?.getAttribute('data-now-kind') || '');
    const isThinkingLine = kind === 'thinking';
    const settled = !(thought && thought.live);
    const expanded = Boolean(open && has);
    const row = options.row || line?.closest?.('[data-row-kind="now_line"]') || null;
    const shell = options.shell || win?.closest?.('.now-thought-shell') || row?.querySelector?.('.now-thought-shell') || null;
    const header = options.header || shell?.querySelector?.('.now-thought-header') || null;
    const settledAbove = Boolean(has && !isThinkingLine);

    if (line) {
      const lineIsToggle = Boolean(has && isThinkingLine);
      setFlagAttr(line, 'data-has-thought', lineIsToggle);
      setOptAttr(line, 'role', lineIsToggle ? 'button' : 'status');
      setOptAttr(line, 'tabindex', lineIsToggle ? '0' : null);
      setOptAttr(line, 'aria-expanded', lineIsToggle ? (expanded ? 'true' : 'false') : null);
      if (typeof titleOf === 'function') setOptAttr(line, 'title', lineIsToggle ? titleOf(expanded) : null);
    }
    if (shell) {
      setFlagAttr(shell, 'data-thought-live', Boolean(has && isThinkingLine));
      setFlagAttr(shell, 'data-thought-settled', settledAbove);
      const shellHidden = !has || (isThinkingLine && !expanded);
      if (shell.hidden !== shellHidden) shell.hidden = shellHidden;
      if (row && line && shell.parentNode === row) {
        const shouldMoveBefore = settledAbove && shell.nextElementSibling !== line;
        const shouldMoveAfter = !settledAbove && shell.nextElementSibling === line;
        if (shouldMoveBefore || shouldMoveAfter) {
          const prevTop = win && !win.hidden ? Number(win.scrollTop) || 0 : 0;
          if (shouldMoveBefore) row.insertBefore(shell, line);
          else line.after(shell);
          if (win && !win.hidden && prevTop > 0 && win.scrollTop !== prevTop) win.scrollTop = prevTop;
        }
      }
    }
    if (header) {
      const showHeader = settledAbove;
      if (header.hidden !== !showHeader) header.hidden = !showHeader;
      setOptAttr(header, 'aria-expanded', showHeader ? (expanded ? 'true' : 'false') : null);
      if (typeof titleOf === 'function') setOptAttr(header, 'title', showHeader ? titleOf(expanded) : null);
      if (showHeader && options.previewText !== undefined) {
        const preview = header.querySelector('.now-thought-header-preview');
        if (preview && preview.textContent !== options.previewText) preview.textContent = options.previewText;
      }
    }
    if (win) {
      setFlagAttr(win, 'data-empty', !has);
      setFlagAttr(win, 'data-settled', settled);
      if (options.windowLabel !== undefined) setOptAttr(win, 'aria-label', options.windowLabel);
      if (open !== undefined && win.hidden !== !expanded) win.hidden = !expanded;
    }
    if (row) syncHeldThoughtRow(row, has && settled ? (thought && thought.key) : '');
    return { has, settled, expanded, settledAbove };
  }

  /** Builds the steady line + thinking shell markup (D1 A, F1, F4, F5). */
  function buildSteadyLineMarkup({
    rowId, rowKind, words, hasThought, open, settled, tail, tone, pausedNote, lastThoughtLabel,
    windowLabel, lineTitleText, previewText, scrolled, paragraphs, escapeHtml, formatElapsedText,
    part = 'both', // 'line': the row without its thought shell; 'thought': the shell alone (it sits above a pending plan)
  }) {
    const esc = typeof escapeHtml === 'function' ? escapeHtml : defaultEscape;
    const isThinking = words.kind === 'thinking';
    const lineIsToggle = Boolean(hasThought && isThinking);
    const settledAbove = Boolean(hasThought && !isThinking);
    const bodyHtml = open && Array.isArray(paragraphs)
      ? paragraphs.map((p) => `<p class="now-window-para">${formatThoughtInlineHtml(p, esc)}</p>`).join('')
      : '';
    const lineHtml = `<div class="turn-activity-row now-line" data-steady-line="true" role="${lineIsToggle ? 'button' : 'status'}"`
      + `${lineIsToggle ? ` tabindex="0" aria-expanded="${open ? 'true' : 'false'}" title="${esc(lineTitleText)}" data-has-thought="true"` : ''}`
      + ` data-now-tone="${tone}" data-now-kind="${esc(words.kind || '')}"${tail ? ` data-turn-activity-row="${esc(tail)}"` : ''}>`
      + `<span class="status-dot status-dot--${tone} turn-activity-dot" aria-hidden="true"></span>`
      + `<span class="turn-activity-name"${words.name ? '' : ' hidden'}>${esc(words.name)}</span>`
      + `<span class="turn-activity-label">${esc(words.label)}</span>`
      + '<span class="tool-call-status-cluster">'
      + `<span class="turn-activity-elapsed" data-turn-elapsed="true" data-elapsed-started-at="${esc(String(words.anchorMs))}">${esc(formatElapsedText)}</span>`
      + '<span class="tool-call-disclosure inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span></span></div>';
    const shellHtml = `<div class="now-thought-shell" data-paused-note="${esc(pausedNote)}"`
      + `${lineIsToggle ? ' data-thought-live="true"' : ''}${settledAbove ? ' data-thought-settled="true"' : ''}${!hasThought || (isThinking && !open) ? ' hidden' : ''}>`
      + `<div class="now-thought-header" role="button" tabindex="0" data-thought-toggle="true"`
      + `${settledAbove ? ` aria-expanded="${open ? 'true' : 'false'}" title="${esc(lineTitleText)}"` : ' hidden'}>`
      + `<span class="now-thought-header-name">${esc(lastThoughtLabel)}</span>`
      + `<span class="now-thought-header-preview">${esc(settledAbove ? previewText : '')}</span>`
      + '<span class="tool-call-disclosure inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span></div>'
      + `<div class="now-window" data-now-window="true" tabindex="0" aria-label="${esc(windowLabel)}"`
      + `${settled ? ' data-settled="true"' : ''}${hasThought ? '' : ' data-empty="true"'}${scrolled ? ' data-scrolled="true"' : ''}${open ? '' : ' hidden'}>${bodyHtml}</div></div>`;
    const inner = part === 'thought' ? shellHtml : part === 'line' ? lineHtml : (settledAbove ? shellHtml + lineHtml : lineHtml + shellHtml);
    return `<div class="chat-row" data-row-id="${esc(rowId)}" data-row-kind="${esc(rowKind)}"${words.yields && part !== 'thought' ? ' data-now-yields="true"' : ''}>`
      + `${inner}</div>`;
  }

  const markScrolled = (win) => {
    if (!win) return;
    setFlagAttr(win, 'data-scrolled', (Number(win.scrollTop) || 0) > 0);
  };
  function isWindowPaused(win, liveBoxFollow) {
    if (!win) return false;
    if (typeof liveBoxFollow?.isBodyPaused === 'function') return liveBoxFollow.isBodyPaused(win) === true;
    try { return typeof win.matches === 'function' && win.matches(':hover'); } catch (_error) { return false; }
  }

  return {
    crossfadeText, writeLabel, holdFor, formatThoughtInlineHtml, patchParagraphs, buildSteadyLineMarkup,
    plainUnitText, unitTextWithInline, readDrawnThought, sliceWindowText, hasThought, syncHeldThoughtRow,
    syncThoughtAttrs, markScrolled, isWindowPaused,
  };
});
