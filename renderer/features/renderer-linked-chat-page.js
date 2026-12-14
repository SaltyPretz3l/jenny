/* renderer/features/renderer-linked-chat-page.js - a linked chat's page in Background tasks (row 206 wave 6, C33, UMD).

   Split out of renderer-background-tasks-panel.js, which keeps only the hooks. The page names the chat (its title, Stop,
   the status line with its model and effort, `Linked chat`), shows the first prompt as a Task section and the latest
   steps, and ends in a message box that sends through the durable path (sessionRuntime.submit). Everything but the
   status words comes from chatWorkspace.getLinkedChatDetail: read when the page opens and again every 1500 ms while the
   chat's turn runs (one read at a time, one more when it settles, slower after a refused read, up to 10 s), never while
   the pane or the document is hidden. A refused read keeps the last good detail on screen. Every re-read patches parts of the page in place (the owner's `swap`), and
   the message field is never rebuilt, so the draft, scroll and focus survive. Stop cancels a turn that runs
   (`stopSession`) and queued or paused work (sessionRuntime.cancel with the work's revision). All of the detail is
   another chat's text: it is drawn escaped, and the draft is only ever set by property. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('../inventory/text-field'));
    return;
  }
  root.rendererLinkedChatPage = factory(root.stringUtils, root.inventoryActionButton, root.inventoryTextField);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButton, textField) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const esc = stringUtils.escapeHtml;
  const POLL_MS = 1500;
  const MAX_POLL_MS = 10000;
  const CLAMP_CHARS = 240;
  const CLAMP_LINES = 3;
  const STOPPABLE_WORK = ['pending', 'paused'];
  const STEP_TONE = Object.freeze({ running: 'active', failed: 'error', error: 'error', errored: 'error' });
  const STEP_WORD = Object.freeze({
    active: () => jt('chat.subagentMonitor.callRunning', 'Running'), error: () => jt('chat.subagentMonitor.callFailed', 'Failed'),
    ok: () => jt('chat.subagentMonitor.callCompleted', 'Completed'),
  });

  function newKey(win) {
    const crypto = win.crypto || globalThis.crypto;
    const id = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
    return `linked_${id}`;
  }

  function createLinkedChatPage(deps) {
    const { rr, win, state, sid, rootEl, getTask, swap, mark, tick, setT, clearT, visible, stopSession, announce } = deps;
    const doc = win.document;
    let detail = null; // the last good read of the open chat, null until one answers
    let epoch = 0, active = false, disposed = false; // epoch changes when the page is left: older answers are dropped
    let timer = null, reading = false, again = false, wasWanting = false, misses = 0; // misses: refused reads in a row
    let expanded = false, stopNote = '', failed = false, sending = false;

    const api = () => win.jennyShell?.chatWorkspace || null;
    const runtime = () => win.jennyShell?.sessionRuntime || null;
    const field = () => rootEl()?.querySelector('[data-bgt-message-field]') || null;
    const work = () => detail?.work || null;
    const titleOf = (task) => String(detail?.title || task.text || '');
    const working = (task) => task.running === true || work()?.status === 'running';
    const canStop = (task) => task.running === true || STOPPABLE_WORK.includes(work()?.status);

    // ── Markup ──
    function titleRowHtml(task) {
      const note = stopNote ? `<span class="background-tasks-note" role="status">${esc(stopNote)}</span>` : '';
      return `<div class="subagent-detail-titlerow" data-bgt-titlerow><p class="subagent-detail-title" dir="auto">${esc(titleOf(task))}</p>`
        + `<span class="background-tasks-actions">${canStop(task) ? note + rr.stopHtml(task) : ''}</span></div>`;
    }

    function statusHtml(task) {
      const extras = [detail?.model, detail?.reasoning_effort ? jt('chat.subagentMonitor.effortValue', '{effort} effort', { effort: detail.reasoning_effort }) : ''];
      return rr.statusLineHtml(task, extras.filter((word) => typeof word === 'string' && word));
    }

    function taskHtml(task) {
      const text = typeof detail?.prompt?.text === 'string' ? detail.prompt.text : '';
      if (!text.trim() || [titleOf(task), task.text].includes(text.trim())) return '<div data-bgt-task-section></div>';
      const full = detail.prompt.truncated === true ? `${text}…` : text;
      const long = detail.prompt.truncated === true || full.length > CLAMP_CHARS || full.split('\n').length > CLAMP_LINES;
      const toggle = long ? actionButton({
        plain: true, className: 'background-tasks-link', ariaExpanded: expanded, dataset: { 'bgt-task-toggle': '' },
        label: expanded ? jt('chat.subagentMonitor.showLess', 'Show less') : jt('chat.subagentMonitor.showAll', 'Show all'),
      }) : '';
      return '<div class="subagent-detail-section" data-bgt-task-section>'
        + `<h3 class="subagent-section-heading">${esc(jt('chat.subagentMonitor.sectionTask', 'Task'))}</h3>`
        + `<p class="subagent-task-text${long && !expanded ? ' subagent-task-preview' : ''}">${esc(full)}</p>${toggle}</div>`;
    }

    function stepRow(step) {
      const tone = Object.hasOwn(STEP_TONE, step?.status) ? STEP_TONE[step.status] : 'ok'; // a stored status is never an object key
      const summary = typeof step?.summary === 'string' ? step.summary : '';
      return `<li class="subagent-step background-tasks-step"><span class="status-dot status-dot--${tone}" aria-hidden="true"></span>`
        + `<span class="sr-only">${esc(STEP_WORD[tone]())}</span><span class="subagent-step-copy"><span class="subagent-step-line">`
        + `<span class="subagent-step-name">${esc(step?.tool_name)}</span>`
        + (summary ? `<span class="subagent-step-target" title="${esc(summary)}">${esc(summary)}</span>` : '') + '</span></span></li>';
    }

    function stepsHtml() {
      const steps = Array.isArray(detail?.steps) ? detail.steps : [];
      if (!steps.length) return '<div data-bgt-steps-section></div>';
      const earlier = Math.max(0, Math.floor(Number(detail.step_count) || 0) - steps.length);
      return '<div class="subagent-detail-section" data-bgt-steps-section>'
        + `<h3 class="subagent-section-heading">${esc(jt('chat.subagentMonitor.sectionSteps', 'Steps'))}</h3>`
        + (earlier ? `<p class="background-tasks-earlier">${esc(jtn('backgroundTasks.earlierSteps', earlier, { count: earlier }, '{count} earlier step', '{count} earlier steps'))}</p>` : '')
        + `<ol class="subagent-step-list">${steps.map(stepRow).join('')}</ol></div>`;
    }

    // What the box says and whether it takes a message, from the chat's state now.
    function messageState(task) {
      const title = titleOf(task);
      if (state.features?.featureFlags?.session_runtime !== true || typeof runtime()?.submit !== 'function') {
        return { disabled: true, words: jt('backgroundTasks.messageUnavailable', 'This chat cannot take a message from here.') };
      }
      if (detail && detail.started === false) return { disabled: true, words: jt('backgroundTasks.messageNotStarted', 'This chat has not started yet.') };
      return { disabled: false, words: working(task) ? jt('backgroundTasks.messageNextTurn', '{title} is working. Your message starts its next turn.', { title })
        : jt('backgroundTasks.messageGoesTo', 'Goes to {title} as your message.', { title }) };
    }

    const messageLabel = (task) => jt('backgroundTasks.messageLabel', 'Message to {title}', { title: titleOf(task) });

    function messageHtml(task) {
      const message = messageState(task);
      const off = message.disabled || sending;
      return '<div class="background-tasks-message" data-bgt-message>'
        + textField({ id: 'bgt-linked-message', multiline: true, rows: 2, disabled: off, label: messageLabel(task), dataset: { 'bgt-message-field': '' } })
        + `<p class="background-tasks-message-error" role="alert" data-bgt-message-error${failed ? '' : ' hidden'}>${failed ? esc(jt('backgroundTasks.messageFailed', 'The message was not sent. Try again.')) : ''}</p>`
        + `<div class="background-tasks-message-row"><p class="background-tasks-message-note" data-bgt-message-note>${esc(message.words)}</p>`
        + `${actionButton({ variant: 'primary', size: 'sm', label: jt('backgroundTasks.send', 'Send'), disabled: off, dataset: { 'bgt-send': '' } })}</div></div>`;
    }

    // The parts a re-read replaces in place, as [selector, markup]; the message box is never one of them.
    function parts(task) {
      return [['[data-bgt-titlerow]', titleRowHtml(task)], ['[data-bgt-status]', statusHtml(task)], ['[data-bgt-task-section]', taskHtml(task)],
        ['[data-bgt-steps-section]', stepsHtml()], ['[data-bgt-foot]', rr.footHtml(task, null, true)]];
    }

    function html(task) {
      const [head, status, taskSection, steps, foot] = parts(task).map((part) => part[1]);
      return `<div class="background-tasks-detail" data-bgt-detail="${esc(task.id)}">${head}${status}`
        + `<p class="subagent-detail-access">${esc(jt('backgroundTasks.linkedChat', 'Linked chat'))}</p>${taskSection}${steps}${messageHtml(task)}${foot}`
        + '<span class="sr-only" role="status" aria-live="polite" data-bgt-announce></span></div>';
    }

    // ── The message box ──
    function syncMessage(task) {
      const box = rootEl()?.querySelector('[data-bgt-message]');
      const input = field();
      if (!box || !input) return;
      const message = messageState(task);
      const off = message.disabled || sending;
      const note = box.querySelector('[data-bgt-message-note]');
      const error = box.querySelector('[data-bgt-message-error]');
      const label = messageLabel(task);
      if (note.textContent !== message.words) note.textContent = message.words;
      if (input.disabled !== off) input.disabled = off;
      box.querySelector('[data-bgt-send]').disabled = off;
      if (input.getAttribute('aria-label') !== label) {
        input.setAttribute('aria-label', label);
        const caption = box.querySelector('.inv-text-field-label');
        if (caption) caption.textContent = label;
      }
      error.hidden = !failed;
      error.textContent = failed ? jt('backgroundTasks.messageFailed', 'The message was not sent. Try again.') : '';
    }

    async function send() {
      const task = getTask();
      const input = field();
      const submit = runtime()?.submit;
      if (!active || sending || !input || task?.kind !== 'chat' || task.sessionId === sid() || typeof submit !== 'function') return;
      const text = input.value;
      if (!text.trim() || messageState(task).disabled) return;
      const my = epoch;
      const refocus = Boolean(doc.activeElement?.closest?.('[data-bgt-message]')); // typed in the box or pressed Send
      const payload = { session_id: task.sessionId, idempotency_key: newKey(win), prompt: text, visible_prompt: text };
      [sending, failed] = [true, false];
      syncMessage(task);
      let result;
      try { result = await runtime().submit(payload); } catch (_error) {
        try { result = await runtime().submit(payload); } catch (_again) { result = null; } // a lost acknowledgement retries the same submission
      }
      if (my !== epoch || disposed) return;
      sending = false;
      failed = result?.ok !== true;
      if (!failed) { const now = field(); if (now) now.value = ''; announce(jt('backgroundTasks.messageSent', 'Sent.')); }
      syncMessage(getTask() || task);
      if (refocus) field()?.focus?.();
      if (!failed) void read();
    }

    // ── Stop ──
    function stop(button, task) {
      const my = epoch;
      const target = work();
      const fail = () => { if (button.isConnected) [button.disabled, button.title] = [false, jt('backgroundTasks.stopChatFailed', 'Could not stop this chat.')]; };
      button.parentElement?.querySelector('.background-tasks-note')?.remove();
      stopNote = '';
      button.disabled = true;
      if (task.running) return void Promise.resolve(stopSession(task.sessionId)).then((ok) => { if (!ok) fail(); }, fail);
      if (!target || !STOPPABLE_WORK.includes(target.status) || typeof runtime()?.cancel !== 'function') return fail();
      Promise.resolve().then(() => runtime().cancel({ work_id: target.work_id, expected_revision: target.revision })).then((result) => {
        if (my !== epoch || disposed) return;
        if (result?.ok === true) detail = { ...detail, work: null };
        else if ((result?.reason ?? result?.error?.reason) === 'revision_conflict') stopNote = jt('backgroundTasks.taskChanged', 'This task changed. Try again.');
        else return fail();
        apply(getTask() || task);
        void read();
      }, fail);
    }

    // ── Reading ──
    const stopTimer = () => { if (timer) clearT(timer); timer = null; };
    const wants = () => { const task = active && !disposed ? getTask() : null; return Boolean(task?.kind === 'chat' && visible() && working(task)); };

    function apply(task) {
      for (const [selector, markup] of parts(task)) swap(selector, markup);
      syncMessage(task);
      tick();
    }

    function schedule() {
      if (!wants()) return stopTimer();
      if (!timer && !reading) timer = setT(() => { timer = null; if (wants()) void read(); }, Math.min(POLL_MS * 2 ** misses, MAX_POLL_MS));
    }

    async function read() {
      const task = active && !disposed ? getTask() : null;
      if (task?.kind !== 'chat') return;
      if (reading) { again = true; return; }
      reading = true;
      const [my, owner, id] = [epoch, sid(), task.sessionId];
      let result;
      try { result = await api()?.getLinkedChatDetail?.({ schema_version: 1, session_id: owner, linked_session_id: id }); } catch (_error) { result = null; }
      if (my !== epoch || disposed) return;
      reading = false;
      const good = result?.ok === true && result.linked_session_id === id;
      if (good) detail = result; // a refused read keeps the last good one
      misses = good ? 0 : Math.min(misses + 1, 3);
      try { const now = getTask(); if (now) apply(now); } finally { // a throw while patching never ends the poll
        if (again) { again = false; void read(); } else schedule();
      }
    }

    // ── The owner's hooks ──
    function start(task) { // a fresh page was painted
      active = true;
      for (const [selector, markup] of parts(task)) mark(selector, markup);
      wasWanting = wants();
      void read();
    }

    function patch(task) { // the page is there; the task (its phase, clock) may have changed
      apply(task);
      sync();
    }

    function sync() { // a task or visibility change: start or stop the poll, and read once more when the chat settles
      const now = wants();
      if (!now && wasWanting && active && visible()) void read();
      wasWanting = now;
      schedule();
    }

    function leave() { // Back, close, a session switch: nothing of the page is kept
      epoch += 1;
      [active, reading, again, wasWanting, misses] = [false, false, false, false, 0];
      [detail, expanded, stopNote, failed, sending] = [null, false, '', false, false];
      stopTimer();
    }

    function click(event) {
      const task = active ? getTask() : null;
      if (!task) return false;
      const hit = (selector) => event.target?.closest?.(selector);
      let node;
      if (hit('[data-bgt-task-toggle]')) { expanded = !expanded; swap('[data-bgt-task-section]', taskHtml(task)); return true; }
      if (hit('[data-bgt-send]')) { void send(); return true; }
      if ((node = hit('[data-bgt-detail] [data-bgt-stop]'))) { stop(node, task); return true; }
      return false;
    }

    // Enter sends and Shift+Enter is a new line; a composition (IME) keeps its keys. Escape in a box with a draft does
    // nothing, so a habit or an IME never leaves the page and throws the draft away.
    function keydown(event) {
      const input = active && !event.isComposing ? event.target?.closest?.('[data-bgt-message-field]') : null;
      if (!input || !rootEl()?.contains(input)) return false;
      const keep = event.key === 'Escape' && Boolean(input.value);
      if (!keep && (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) return false;
      event.preventDefault();
      event.stopPropagation();
      if (!keep) void send();
      return true;
    }

    function dispose() {
      disposed = true;
      epoch += 1;
      stopTimer();
    }

    return { html, start, patch, sync, leave, click, keydown, dispose };
  }

  return { createLinkedChatPage, POLL_MS };
});
