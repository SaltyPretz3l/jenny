/* Enhance prompt (row 247): the button beside the mic rewrites the draft in place with the loaded model.
 *
 * A rewrite belongs to one composer, one chat and one exact draft. sync() runs with every composer
 * render and input event; when any of the three has changed, the rewrite is cancelled and its answer
 * dropped, so typing, sending and switching chats need no handling of their own. The new text is one
 * native edit: Ctrl+Z takes it back and the input event saves the draft. Nothing is ever sent. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererPromptEnhance = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const MAX_DRAFT_CHARS = 4000; // services/backend/prompt-enhance.js
  const NOTE_MS = 8000;
  const BUTTON = '.composer-enhance-button';
  const COMMAND = /^\/[\w-]+(?:\s|$)/;
  // The @file menu opens on a mention at the caret; an accepted mention ends with a space (acceptPath).
  const ENDS_WITH_MENTION = /(?:^|[\s([{])@[^\s@]+$/;
  const ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h7M2.5 7.5h4.5M2.5 11h3"/><path d="M12.9 6.1a1.2 1.2 0 0 1 1.7 1.7L9.7 12.7 7.5 13.3l.6-2.2z"/></svg>';
  const { setSanitizedHtml } = globalThis.stringUtils || require('../../shared/string-utils');

  // Why the button cannot run on this draft, or ''.
  function blockedReason(draft, streaming) {
    const text = draft.trim();
    if (!text) return jt('composer.enhance.blocked.empty', 'Write something first');
    if (COMMAND.test(text)) return jt('composer.enhance.blocked.command', 'Commands are used as they are');
    if (text.length > MAX_DRAFT_CHARS) return jt('composer.enhance.blocked.long', 'This draft is too long to rewrite');
    return streaming ? jt('composer.enhance.blocked.streaming', 'Jenny is answering. Try again when she is done.') : '';
  }

  // One sentence per refusal, and whether trying again can help.
  function problem(result) {
    switch (result.reason) {
      case 'busy': return [jt('composer.enhance.problem.busy', 'The model is busy. Try again in a moment.'), true];
      case 'not_ready': return [jt('composer.enhance.problem.notReady', 'Jenny is still starting.'), true];
      case 'no_model': return [jt('composer.enhance.problem.noModel', 'No model is loaded.'), false];
      case 'team_model': return [jt('composer.enhance.problem.teamModel', 'This does not work with a team’s model.'), false];
      case 'offline_chat': return [jt('composer.enhance.problem.offlineChat', 'This chat is offline only, and the loaded model is in the cloud.'), false];
      case 'other_model': return [jt('composer.enhance.problem.otherModel', 'This chat’s own model is not loaded yet.'), false];
      case 'lost_item': return [jt('composer.enhance.problem.lostItem', 'The rewrite left out {item}.', { item: result.item }), true];
      case 'unusable': return [jt('composer.enhance.problem.unusable', 'The rewrite could not be used.'), true];
      default: return [jt('composer.enhance.problem.failed', 'The model did not answer.'), true];
    }
  }

  function createPromptEnhanceController(deps) {
    const {
      windowRef, documentRef = windowRef.document, state, appendClientLog = () => {},
      getPrimaryComposerInput = () => null, getPaneComposition = () => null, isStreaming = () => false,
    } = deps;
    const api = () => windowRef.jennyShell?.prompt || null;
    const jobs = new Map(); // textarea -> { phase, sessionId, original, expected, requestId, line, timer }
    const cleanups = [];
    let requests = 0;

    const isEnabled = () => state?.features?.featureFlags?.prompt_enhance !== false && Boolean(api());

    // Each composer on screen with the chat it shows.
    function bindings() {
      const primary = getPrimaryComposerInput();
      const panes = getPaneComposition();
      const count = panes?.getPaneCount?.() || 0;
      if (!count) return [{ input: primary, sessionId: state?.currentSessionId || '' }];
      return Array.from({ length: count }, (_, id) => ({
        input: panes.getPane?.(id)?.dom?.chatInput || (id === 0 ? primary : null), sessionId: panes.getPaneSessionId(id) || '',
      }));
    }
    const sessionOf = (input) => bindings().find((entry) => entry.input === input)?.sessionId || '';
    // The composer's button, put beside the mic (or Stop) the first time.
    function buttonOf(input) {
      const toolbar = input.closest('.composer')?.querySelector('.composer-toolbar-right');
      const found = toolbar?.querySelector(BUTTON);
      const before = found || toolbar?.querySelector('.composer-dictate-button, .composer-stop-button');
      if (!before || found) return found || null;
      const holder = documentRef.createElement('span');
      setSanitizedHtml(holder, windowRef.inventoryActionButton({
        plain: true, className: 'composer-icon-button composer-enhance-button',
        ariaLabel: jt('composer.enhance.button', 'Enhance prompt'), trustedHtml: ICON,
      }));
      const button = holder.firstElementChild;
      if (button) before.before(button);
      return button;
    }
    const isCurrent = (input, job) => input.isConnected && input.value === job.expected && sessionOf(input) === job.sessionId;

    function clear(input) {
      const job = jobs.get(input);
      if (!job) return;
      jobs.delete(input);
      windowRef.clearTimeout(job.timer);
      job.line?.remove();
      delete input.dataset.enhancing;
      if (job.phase === 'working') Promise.resolve(api()?.cancelEnhance(job.requestId)).catch(() => {});
    }

    function setAttr(node, name, value) { if (node.getAttribute(name) !== value) node.setAttribute(name, value); }

    // Called with every composer render: reads first, writes only a change.
    function sync(input) {
      if (!input) return;
      for (const other of [...jobs.keys()]) if (!other.isConnected) clear(other); // its pane closed
      const job = jobs.get(input);
      if (job && !isCurrent(input, job)) clear(input);
      const button = buttonOf(input);
      if (!button) return;
      const enabled = isEnabled();
      button.classList.toggle('hidden', !enabled); // the class: the toolbar fit watches it, and it beats display: grid
      if (!enabled) { clear(input); return; }
      const reason = blockedReason(input.value, isStreaming(sessionOf(input)));
      setAttr(button, 'aria-disabled', reason || input.disabled || jobs.get(input)?.phase === 'working' ? 'true' : 'false');
      setAttr(button, 'title', reason || jt('composer.enhance.buttonTitle', 'Enhance prompt: rewrite this draft more clearly'));
    }
    function syncAll() { bindings().forEach(({ input }) => sync(input)); }

    function el(tag, className, text) {
      const node = documentRef.createElement(tag);
      node.className = className;
      node.textContent = text;
      return node;
    }
    function action(label, run) {
      const button = el('button', 'composer-dictation-action', label);
      button.type = 'button';
      button.addEventListener('click', run);
      return button;
    }
    function paint(input, job, parts, actions = []) {
      if (!job.line) {
        job.line = documentRef.createElement('div');
        job.line.className = 'composer-dictation-line composer-enhance-line';
        job.line.setAttribute('role', 'status');
        const row = input.closest('.composer-entry-row');
        row.parentElement.insertBefore(job.line, row);
      }
      const end = el('span', 'composer-enhance-actions', '');
      end.append(...actions);
      job.line.replaceChildren(...parts, ...(actions.length ? [end] : []));
    }
    function note(input, job, parts, actions) {
      job.phase = 'note';
      paint(input, job, parts, actions);
      if (!actions?.length) job.timer = windowRef.setTimeout(() => clear(input), NOTE_MS);
    }

    // A native edit, so Ctrl+Z works. execCommand types into whatever has the focus, and a person who
    // went elsewhere keeps it: then the text is set directly and the line's Undo is the way back.
    function write(input, text) {
      const active = documentRef.activeElement;
      if (!active || active === documentRef.body || input.closest('.composer').contains(active)) input.focus({ preventScroll: true });
      if (documentRef.activeElement === input) {
        input.setSelectionRange(0, input.value.length);
        try { if (documentRef.execCommand('insertText', false, text) === true) return; } catch (_error) { /* set it below */ }
      }
      input.value = text;
      input.dispatchEvent(new windowRef.Event('input', { bubbles: true }));
    }

    // Undo and Try again both start from the draft the person wrote, and only while its rewrite is in the box.
    function choices(input, job, retry) {
      const whenCurrent = (run) => () => { if (isCurrent(input, job)) run(); else clear(input); };
      const buttons = [];
      if (job.original !== input.value) {
        buttons.push(action(jt('composer.enhance.undo', 'Undo'), whenCurrent(() => { clear(input); write(input, job.original); sync(input); })));
      }
      if (retry) buttons.push(action(jt('composer.enhance.again', 'Try again'), whenCurrent(() => void start(input, job.original))));
      return buttons;
    }
    function noteRewritten(input, job) {
      note(input, job, [
        el('b', 'composer-dictation-label', jt('composer.enhance.done', 'Rewritten')),
        el('span', 'composer-enhance-text', jt('composer.enhance.notSent', 'Not sent yet')),
      ], choices(input, job, true));
    }
    // Stops a rewrite. A stopped "Try again" goes back to the rewrite that is still in the box.
    function stop(input) {
      const job = jobs.get(input);
      clear(input);
      if (job.original !== input.value && isCurrent(input, job)) {
        jobs.set(input, job);
        job.line = null;
        noteRewritten(input, job);
      }
      sync(input);
    }

    function finish(input, job, result) {
      delete input.dataset.enhancing;
      if (!result.ok) {
        const [sentence, retry] = problem(result);
        const kept = job.original === input.value ? jt('composer.enhance.kept', 'Your draft is unchanged.')
          : jt('composer.enhance.keptRewrite', 'The last rewrite is still here.');
        note(input, job, [el('span', 'composer-enhance-text', `${kept} ${sentence}`)], choices(input, job, retry));
        return;
      }
      if (result.unchanged) {
        if (job.original !== input.value) { job.expected = job.original; write(input, job.original); }
        note(input, job, [el('span', 'composer-enhance-text', jt('composer.enhance.alreadyClear', 'Already clear. Nothing changed.'))]);
        return;
      }
      const text = String(result.text).replace(/\r\n?/g, '\n');
      job.expected = ENDS_WITH_MENTION.test(text) ? `${text} ` : text;
      write(input, job.expected);
      noteRewritten(input, job);
    }

    // `original` is the draft to rewrite: the text in the box, or the one behind a rewrite (Try again).
    async function start(input, original = input.value) {
      clear(input);
      const job = { phase: 'working', sessionId: sessionOf(input), original, expected: input.value,
        requestId: `enhance-${windowRef.Date.now()}-${++requests}`, line: null, timer: 0 };
      jobs.set(input, job);
      input.dataset.enhancing = 'true';
      const label = el('b', 'composer-dictation-label', jt('composer.enhance.working', 'Rewriting your draft'));
      label.classList.add('composer-dictation-label--working');
      paint(input, job, [
        label,
        el('span', 'composer-dictation-hint', jt('composer.enhance.stopHint', 'Esc to stop')),
      ]);
      input.focus({ preventScroll: true });
      sync(input);
      let result;
      try {
        result = await api().enhance({ requestId: job.requestId, sessionId: job.sessionId, draft: original });
      } catch (error) {
        appendClientLog('WARN', 'composer.enhance_failed', { message: String(error?.message || error).slice(0, 200) });
        result = { ok: false, reason: 'failed' };
      }
      if (jobs.get(input) !== job) return;
      // A disabled box is a send already on its way.
      if (!isCurrent(input, job) || input.disabled) clear(input);
      else if (result?.reason === 'cancelled') { stop(input); return; }
      else finish(input, job, result || { ok: false });
      sync(input);
    }

    function inputOf(node) { return node.closest('.composer')?.querySelector('textarea.composer-input') || null; }

    function onClick(event) {
      const send = event.target?.closest?.('.composer-send');
      if (send) { clearWorking(inputOf(send)); return; }
      const button = event.target?.closest?.(BUTTON);
      const input = button && inputOf(button);
      if (!input || !isEnabled()) return;
      sync(input);
      if (button.getAttribute('aria-disabled') !== 'true') void start(input);
    }
    // Sending sends what the person wrote: the rewrite stops first.
    function clearWorking(input) {
      if (jobs.get(input)?.phase !== 'working') return;
      clear(input);
      sync(input);
    }
    function onKeyDown(event) {
      if (!jobs.size || event.isComposing) return;
      if (event.key === 'Enter' && !event.shiftKey) { clearWorking(event.target); return; }
      if (event.key !== 'Escape') return;
      const input = event.target?.closest?.('.composer') ? inputOf(event.target) : null;
      if (jobs.get(input)?.phase !== 'working') return;
      stop(input);
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    function onInput(event) { if (event.target?.matches?.('textarea.composer-input')) sync(event.target); }

    function listen(type, handler) {
      documentRef.addEventListener(type, handler, true);
      cleanups.push(() => documentRef.removeEventListener(type, handler, true));
    }
    function bind() {
      listen('click', onClick);
      listen('keydown', onKeyDown);
      listen('input', onInput);
      syncAll();
    }
    function dispose() {
      [...jobs.keys()].forEach(clear);
      cleanups.splice(0).forEach((fn) => fn());
    }

    return { bind, dispose, sync, syncAll };
  }

  // The live controller of the page this script runs in; returns its teardown.
  function mount({ multiStreamController, ...deps }) {
    const live = createPromptEnhanceController({
      ...deps,
      getPaneComposition: () => globalThis.rendererAppPaneComposition?.getPaneComposition?.() || null,
      isStreaming: (sessionId) => multiStreamController?.isSessionStreaming(sessionId) === true,
    });
    live.bind();
    globalThis.rendererPromptEnhanceLive = live; // both panes' composer renders and Settings call sync
    return () => { live.dispose(); if (globalThis.rendererPromptEnhanceLive === live) globalThis.rendererPromptEnhanceLive = null; };
  }

  return { createPromptEnhanceController, mount, MAX_DRAFT_CHARS };
});
