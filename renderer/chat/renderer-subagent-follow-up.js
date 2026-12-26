/* renderer/chat/renderer-subagent-follow-up.js -- "Follow up" on a finished helper in the helper detail (row 257 3D, UMD).

   Where a running helper has its message box, a finished one has this composer: a text field, Follow up and Start fresh. Each
   follow-up starts a NEW helper session (an attempt) chained to the first; Electron decides and checks everything
   (`subagentControl.previewResume`, `subagentControl.resumeHelper`), this module only asks and says what it answered:
     - the preview (once per helper and end time; a list refresh marks it stale, the old answer stays until the new one is in)
       enables or disables the two buttons, each disabled one with its reason (aria-disabled, never hidden);
     - Follow up sends mode `auto`; the answer `settings_changed` asks the owner to continue with the new settings (mode `changed`
       with the digest), `fresh_only` asks to start fresh (mode `fresh`); Start fresh asks first, then sends `fresh`;
     - a started attempt clears the composer, opens the new helper and says so in the detail's live region; a refusal is one line
       there and keeps the text.
   The controller (renderer-subagent-monitor-controller.js) builds one instance per pane over its own `api` and routes the clicks
   and inputs; the view paints `composer()`. Everything that comes from the backend (model ids) is escaped by the primitives or
   used as plain text. Loaded lazily with the monitor. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/action-button'), require('../inventory/text-field'), require('./renderer-subagent-monitor-model'));
    return;
  }
  root.rendererSubagentFollowUp = factory(root.inventoryActionButton, root.inventoryTextField, root.rendererSubagentMonitorModel);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (actionButton, textField, modelUtils) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = textField.escapeHtml;

  const MAX_BYTES = 16000;
  const MAX_PREVIEWS = 32;
  const MAX_DRAFTS = 32;
  const REJECTED = Symbol('rejected');
  const FIELD = 'textarea[data-subagent-follow-up-text]';
  const dialogs = new WeakMap(); // document -> its confirm dialog
  const inFlight = new Set(); // helper sessions with a request out: a second click waits for the first

  // ---- Copy ---------------------------------------------------------------------------------------------------------
  function freshReasonCopy(reason) {
    switch (reason) {
      case 'pruned': return jt('chat.subagentMonitor.followUp.fresh.pruned', 'Its conversation was cleared to save space.');
      case 'not_committed': return jt('chat.subagentMonitor.followUp.fresh.notCommitted', "It didn't finish.");
      case 'interrupted': return jt('chat.subagentMonitor.followUp.fresh.interrupted', 'It stopped before finishing.');
      case 'authority_changed': return jt('chat.subagentMonitor.followUp.fresh.authorityChanged', "This project's folder or permissions changed since it ran.");
      case 'too_large': return jt('chat.subagentMonitor.followUp.fresh.tooLarge', 'Its conversation is too large to continue.');
      case 'worktree_gone': return jt('chat.subagentMonitor.followUp.fresh.worktreeGone', 'Its copy of the project is gone, or its edits were already dealt with.');
      case 'unreadable': return jt('chat.subagentMonitor.followUp.fresh.unreadable', "Its conversation can't be read.");
      case 'specialist_gone': return jt('settings.specialists.freshGone', 'Its specialist is no longer approved or was removed. You can start a new helper with the same task.');
      default: return jt('chat.subagentMonitor.followUp.fresh.other', "It can't continue where it left off.");
    }
  }

  function refusalCopy(reason) {
    switch (reason) {
      case 'busy': return jt('chat.subagentMonitor.followUp.refusal.busy', 'This helper is already following up.');
      case 'not_latest': return jt('chat.subagentMonitor.followUp.refusal.notLatest', 'Follow up from its latest attempt.');
      case 'too_many_attempts': return jt('chat.subagentMonitor.followUp.refusal.tooManyAttempts', 'This helper has reached its follow-up limit. Start a new helper instead.');
      case 'not_found': return jt('chat.subagentMonitor.followUp.refusal.notFound', 'This helper is no longer available.');
      case 'stale': return jt('chat.subagentMonitor.followUp.refusal.stale', 'Its settings changed again. Try again.');
      case 'storage_low': return jt('chat.subagentMonitor.followUp.refusal.storageLow', 'Not enough disk space to follow up. Free some space and try again.');
      case 'changed_blocked': return jt('chat.subagentMonitor.followUp.refusal.changedBlocked', "This chat's settings changed, and Force local or this chat's lockdown keeps the new ones from being used. Use Start fresh instead.");
      case 'disabled': return jt('chat.subagentMonitor.followUp.refusal.disabled', 'Following up on helpers is turned off.');
      case 'route_unavailable': return jt('chat.subagentMonitor.followUp.refusal.routeUnavailable', "This chat's model isn't available right now.");
      default: return modelUtils.writeRefusalCopy(reason) || jt('chat.subagentMonitor.followUp.refusal.failed', "This helper couldn't continue.");
    }
  }

  // One other changed setting, old and new. The backend names a closed set; a key this build does not know is still said.
  function settingCopy(row) {
    const known = {
      include_memory: () => jt('settings.fieldCopy.contextIncludeMemoryToggle.useInChatLabel', 'Use memory in this chat'),
      memory_opt_out: () => jt('settings.fieldCopy.contextMemoryOptOutToggle.label', "Don't remember this chat"),
      include_personality: () => jt('chat.instructions.kindPersonality', 'Personality'),
      include_git_context: () => jt('chat.subagentMonitor.followUp.setting.git', 'Git context'),
      include_codebase_context: () => jt('chat.subagentMonitor.followUp.setting.codebase', 'Codebase context'),
      include_active_file_context: () => jt('chat.subagentMonitor.followUp.setting.activeFile', 'Active file context'),
      engine: () => jt('chat.subagentMonitor.followUp.setting.engine', 'Engine'),
    };
    const key = row && row.key;
    if (key === 'connection') return jt('chat.subagentMonitor.followUp.setting.connection', "The model's connection settings changed.");
    if (!Object.prototype.hasOwnProperty.call(known, key)) return jt('chat.subagentMonitor.followUp.setting.other', 'Another setting changed.');
    const value = (v) => (typeof v === 'boolean' ? (v ? jt('chat.subagentMonitor.followUp.setting.on', 'on') : jt('chat.subagentMonitor.followUp.setting.off', 'off')) : String(v || '').slice(0, 64));
    return jt('chat.subagentMonitor.followUp.setting.changed', '{name}: {from}, now {to}.', { name: known[key](), from: value(row.from), to: value(row.to) });
  }

  // The words for a settings change: the model and effort it ran on and the ones it would run on now (the provider too when it differs).
  function changedMessage(change) {
    const from = change && change.from && typeof change.from === 'object' ? change.from : {};
    const to = change && change.to && typeof change.to === 'object' ? change.to : {};
    const startOver = jt('chat.subagentMonitor.followUp.changedStartOver', 'To start over without its conversation, use Start fresh.');
    const word = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 138) : jt('chat.subagentMonitor.followUp.default', 'default'));
    const showProvider = Boolean(from.provider && to.provider && from.provider !== to.provider);
    const named = (side) => (showProvider ? `${word(side.model)} (${word(side.provider)})` : word(side.model));
    const same = word(from.model) === word(to.model) && word(from.effort) === word(to.effort) && !showProvider;
    const lead = same
      ? jt('chat.subagentMonitor.followUp.changedPlain', "This chat's settings changed since this helper ran.")
      : jt('chat.subagentMonitor.followUp.changedMessage', 'This helper ran on {fromModel} at {fromEffort} effort. Continuing now uses {toModel} at {toEffort} effort.',
        { fromModel: named(from), fromEffort: word(from.effort), toModel: named(to), toEffort: word(to.effort) });
    const settings = Array.isArray(change && change.settings) ? change.settings.slice(0, 12).map(settingCopy) : [];
    return [lead, ...settings, startOver].join(' ');
  }

  // ---- Helpers ------------------------------------------------------------------------------------------------------
  // UTF-8 length (the count the backend limits): a lone surrogate encodes as U+FFFD, three bytes.
  const utf8Bytes = (text) => new TextEncoder().encode(String(text == null ? '' : text)).length;

  function newResumeId() {
    const uuid = globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function' ? globalThis.crypto.randomUUID() : '';
    if (uuid) return uuid;
    let out = '';
    while (out.length < 24) out += Math.random().toString(36).slice(2);
    return out.slice(0, 32);
  }

  function bounded(map, max) {
    while (map.size > max) map.delete(map.keys().next().value);
  }

  // The shared confirm dialog (rendererIdeConfirmDialog), one per document. No dialog: never go ahead without asking.
  function confirmWith(windowRef, documentRef) {
    let dialog = dialogs.get(documentRef);
    const factory = windowRef.rendererIdeConfirmDialog && windowRef.rendererIdeConfirmDialog.createIdeConfirmDialog;
    const overlay = windowRef.inventoryHelpOverlay && windowRef.inventoryHelpOverlay.createHelpOverlay;
    if (!dialog && typeof factory === 'function' && typeof overlay === 'function') {
      dialog = factory({ document: documentRef, actionButton: windowRef.inventoryActionButton || actionButton, helpOverlayFactory: overlay, hostId: 'subagentFollowUpConfirmOverlay' });
      dialogs.set(documentRef, dialog);
    }
    return (spec) => (dialog ? dialog.confirm(spec) : Promise.resolve(false));
  }

  // What the two buttons say for one preview answer (undefined answer: nothing yet, both off with no message).
  function stateOf(answer) {
    if (!answer) return { follow: false, fresh: false, reason: '' };
    if (answer.ok === true && answer.state === 'available') return { follow: true, fresh: true, reason: '' };
    if (answer.ok === true && answer.state === 'fresh_only') return { follow: false, fresh: true, reason: freshReasonCopy(answer.reason) };
    return { follow: false, fresh: false, reason: refusalCopy(answer.reason) };
  }

  // `c` is the controller's view of itself (`api` in renderer-subagent-monitor-controller.js): windowRef, documentRef, idSuffix,
  // announce, render, root, sessionId, model, session, source, origin, openSession, isDisposed, and an optional confirm.
  function createFollowUp(c) {
    const windowRef = c.windowRef || globalThis;
    const documentRef = c.documentRef || windowRef.document;
    const bridge = () => (windowRef.jennyShell && windowRef.jennyShell.subagentControl) || null;
    const previews = new Map(); // key -> { id, answer, pending, stale, chain }
    const drafts = new Map(); // helper session -> the text typed
    const owners = new WeakMap(); // a text field -> the helper session whose draft it shows
    const retryIds = new Map(); // an identical request whose call was rejected -> its resume id
    let disposed = false;

    const confirm = (spec) => (typeof c.confirm === 'function' ? c.confirm(spec) : confirmWith(windowRef, documentRef)(spec));
    const rootEl = () => (typeof c.root === 'function' ? c.root() : null);
    const q = (selector) => { const root = rootEl(); return root && root.querySelector ? root.querySelector(selector) : null; };
    const sid = () => (typeof c.sessionId === 'function' ? c.sessionId() : '');
    let lastRows = null; // the chat's helper list as the last refresh gave it
    const stopped = () => disposed || (typeof c.isDisposed === 'function' && c.isDisposed());

    // The helper this child is: a settled one with a helper session (its own, or the one the chat's list gives for its work id).
    function target(child) {
      if (!child || child.terminal !== true || child.terminalReason === 'needs_attention' || child.sessionState === 'promoted') return null;
      const source = typeof c.session === 'function' ? c.session() : null;
      const helpers = source && typeof source.helpers === 'function' ? source.helpers() : [];
      const detail = windowRef.rendererSubagentSessionDetail;
      const id = (typeof child.helperSessionId === 'string' && child.helperSessionId)
        || (detail && typeof detail.resolveHelperSession === 'function' ? detail.resolveHelperSession(child, null, helpers) : '');
      if (!id) return null;
      const row = helpers.find((entry) => entry && entry.helperSessionId === id);
      if (row && row.state === 'promoted') return null;
      return { id, endedAt: Number(child.endedAt || (row && row.endedAt) || child.updatedAt) || 0 };
    }
    const keyOf = (t) => `${sid()}|${t.id}|${t.endedAt}`;
    // The attempts of a helper's chain as the list shows them: a new attempt, or another state or end time, changes it.
    function chainOf(rows, id) {
      const row = rows.find((entry) => entry && entry.helperSessionId === id);
      if (!row) return '';
      const chain = row.helperId || id;
      return rows.filter((entry) => entry && (entry.helperId || entry.helperSessionId) === chain)
        .map((entry) => `${entry.helperSessionId}:${entry.state}:${entry.endedAt || ''}`).join('|');
    }

    // ---- Markup -----------------------------------------------------------------------------------------------------
    function composer(child, idSuffix = '') {
      const t = target(child);
      if (!t) return '';
      const entry = previews.get(keyOf(t));
      const state = stateOf(entry && entry.answer);
      const suffix = String(idSuffix || c.idSuffix || '');
      const noteId = `subagent-follow-up-note${suffix}`;
      const button = (kind, on, label, variant) => actionButton({
        id: `subagent-follow-up-${kind === 'auto' ? 'send' : 'fresh'}${suffix}`, variant, size: 'sm', className: 'subagent-follow-up-button', label,
        title: on ? '' : state.reason, ariaDescription: on ? '' : state.reason, attrs: { 'aria-disabled': !on }, dataset: { 'subagent-follow-up': kind },
      });
      return '<div class="subagent-monitor-message subagent-monitor-message--active subagent-follow-up">'
        + textField({
          id: `subagent-follow-up${suffix}`, multiline: true, rows: 2, maxLength: MAX_BYTES, value: drafts.get(t.id) || '', className: 'subagent-message-field',
          ariaLabel: jt('chat.subagentMonitor.followUp.label', 'Follow up on this helper'),
          placeholder: jt('chat.subagentMonitor.followUp.placeholder', 'Ask a follow-up question'),
          describedBy: state.reason ? noteId : '', dataset: { 'subagent-follow-up-text': t.id },
        })
        + '<div class="subagent-follow-up-actions">'
        + button('auto', state.follow, jt('chat.subagentMonitor.followUp.button', 'Follow up'), 'primary')
        + button('fresh', state.fresh, jt('chat.subagentMonitor.followUp.fresh', 'Start fresh'), 'secondary')
        + '</div>'
        + (state.reason ? `<p class="subagent-follow-up-note" id="${escapeHtml(noteId)}">${escapeHtml(state.reason)}</p>` : '')
        + '</div>';
    }

    // ---- Preview ----------------------------------------------------------------------------------------------------
    // After a paint: show this helper's draft in its field and ask for the preview when there is none (or only a stale one).
    function sync(model) {
      const field = q(FIELD);
      if (field) {
        const owner = field.getAttribute('data-subagent-follow-up-text') || '';
        if (owners.get(field) !== owner) {
          owners.set(field, owner);
          const draft = drafts.get(owner) || '';
          if (field.value !== draft) field.value = draft;
        }
      }
      const shown = model === undefined && typeof c.model === 'function' ? c.model() : model;
      const t = target(shown && shown.selected);
      const api = bridge();
      if (!t || stopped() || typeof (api && api.previewResume) !== 'function') return;
      const key = keyOf(t);
      const entry = previews.get(key);
      if (entry && (entry.pending || !entry.stale)) return;
      const chain = lastRows ? chainOf(lastRows, t.id) : null;
      const next = { id: t.id, answer: entry && entry.answer, pending: true, stale: false, chain };
      previews.set(key, next);
      bounded(previews, MAX_PREVIEWS);
      void Promise.resolve().then(() => api.previewResume({ sessionId: sid(), helperSessionId: t.id })).catch(() => null).then((answer) => {
        const reply = answer && typeof answer === 'object' ? answer : { ok: false, reason: 'unavailable' };
        const same = JSON.stringify(reply) === JSON.stringify(next.answer);
        if (previews.get(key) === next) previews.set(key, { id: t.id, answer: reply, pending: false, stale: false, chain });
        if (!same && !stopped() && typeof c.render === 'function') c.render({ force: true });
      });
    }

    // A list refresh (`rows`, the chat's helpers): an answer is read again (the shown helper's on the next paint) only
    // when its helper's chain changed; without rows, every one is. The old answer stays up meanwhile.
    function invalidate(rows) {
      lastRows = Array.isArray(rows) ? rows : null;
      for (const entry of previews.values()) {
        const chain = lastRows ? chainOf(lastRows, entry.id) : null;
        if (chain === null || chain !== entry.chain) { entry.stale = true; entry.chain = chain; }
      }
    }

    // ---- Clicks -----------------------------------------------------------------------------------------------------
    const fieldEl = () => q(FIELD);
    function refocus(trigger, kind) {
      const button = trigger && trigger.isConnected ? trigger : q(`[data-subagent-follow-up="${kind}"]`);
      if (button && typeof button.focus === 'function') button.focus();
    }
    // One confirmation: true only for an explicit yes (no dialog, a throw or Cancel is a no).
    const ask = (title, message, confirmLabel) => Promise.resolve()
      .then(() => confirm({ title, message, confirmLabel, cancelLabel: jt('common.cancel', 'Cancel'), variant: 'primary' }))
      .then((answer) => answer === true, () => false);

    function textProblem(text) {
      if (!text) return jt('chat.subagentMonitor.followUp.empty', 'Write a follow-up first.');
      if (utf8Bytes(text) > MAX_BYTES) return jt('chat.subagentMonitor.followUp.tooLong', 'Your follow-up is too long. Shorten it and try again.');
      return '';
    }

    // One call. A call that is rejected keeps its resume id for an identical retry; any answer, or a new choice, gets a new one.
    async function call(api, sessionId, helperSessionId, text, mode, digest) {
      const key = `${helperSessionId}|${mode}|${digest || ''}|${text}`;
      const resumeId = retryIds.get(key) || newResumeId();
      const request = { sessionId, helperSessionId, resumeId, text, mode, ...(mode === 'changed' ? { confirmDigest: digest } : {}) };
      const res = await Promise.resolve().then(() => api.resumeHelper(request)).catch(() => REJECTED);
      if (res === REJECTED) { retryIds.set(key, resumeId); bounded(retryIds, MAX_DRAFTS); return null; }
      retryIds.delete(key);
      return res;
    }

    async function started(res, t) {
      drafts.delete(t.id);
      // JB-331: another helper may be on screen by now, with its own draft in the field.
      const shown = typeof c.model === 'function' && c.model() ? target(c.model().selected) : null;
      const field = shown && shown.id === t.id ? fieldEl() : null;
      if (field) field.value = '';
      const words = Number.isSafeInteger(res.attempt) && res.attempt > 0
        ? jt('chat.subagentMonitor.followUp.started', 'Following up as attempt {n}.', { n: res.attempt }) : jt('chat.subagentMonitor.followUp.startedPlain', 'Following up.');
      const opened = typeof res.helperSessionId === 'string' && res.helperSessionId && typeof c.openSession === 'function'
        ? await Promise.resolve().then(() => c.openSession(res.helperSessionId, { origin: typeof c.source === 'function' ? c.source() : undefined, opener: typeof c.origin === 'function' ? c.origin() : null, keepFocus: false })).catch(() => false)
        : false;
      if (stopped()) return;
      if (opened !== true) { invalidate(); if (typeof c.render === 'function') c.render({ force: true }); } // the view stays: the new attempt is there once the list says so
      c.announce(words); // after the repaint, which would clear the region
    }

    async function run(trigger, kind) {
      const api = bridge();
      const sessionId = sid();
      const child = typeof c.model === 'function' && c.model() ? c.model().selected : null;
      const t = target(child);
      if (!t || !sessionId || typeof (api && api.resumeHelper) !== 'function' || inFlight.has(t.id)) return;
      inFlight.add(t.id);
      try {
        const field = fieldEl();
        const text = String(field ? field.value : drafts.get(t.id) || '').trim();
        const problem = textProblem(text);
        if (problem) { c.announce(problem); if (field) field.focus(); return; }
        let mode = kind === 'fresh' ? 'fresh' : 'auto';
        let digest = '';
        if (kind === 'fresh') {
          const go = await ask(jt('chat.subagentMonitor.followUp.freshTitle', 'Start fresh?'),
            jt('chat.subagentMonitor.followUp.freshConfirmMessage', "A new helper starts with this helper's first task and your follow-up. It won't see the earlier conversation."),
            jt('chat.subagentMonitor.followUp.fresh', 'Start fresh'));
          if (!go) { refocus(trigger, kind); return; }
        }
        for (let step = 0; step < 3; step += 1) {
          const res = await call(api, sessionId, t.id, text, mode, digest);
          if (stopped()) return;
          if (res && res.ok === true) { await started(res, t); return; }
          const reason = res && res.reason;
          if (reason === 'settings_changed' && mode === 'auto') {
            if (res.blocked === true) { c.announce(refusalCopy('changed_blocked')); refocus(trigger, kind); return; }
            const go = await ask(jt('chat.subagentMonitor.followUp.changedTitle', 'Continue with the new settings?'),
              changedMessage(res.change), jt('chat.subagentMonitor.followUp.changedConfirm', 'Continue'));
            if (!go) { refocus(trigger, kind); return; }
            if (typeof res.confirmDigest !== 'string' || !res.confirmDigest) { c.announce(refusalCopy('stale')); refocus(trigger, kind); return; }
            mode = 'changed'; digest = res.confirmDigest;
            continue;
          }
          if (reason === 'fresh_only' && mode !== 'fresh') {
            const go = await ask(jt('chat.subagentMonitor.followUp.freshTitle', 'Start fresh?'),
              jt('chat.subagentMonitor.followUp.freshMessage', "{why} A new helper starts with this helper's first task and your follow-up. It won't see the earlier conversation.", { why: freshReasonCopy(res.why) }),
              jt('chat.subagentMonitor.followUp.fresh', 'Start fresh'));
            if (!go) { refocus(trigger, kind); return; }
            mode = 'fresh'; digest = '';
            continue;
          }
          c.announce(refusalCopy(reason));
          refocus(trigger, kind);
          return;
        }
        c.announce(refusalCopy('stale'));
        refocus(trigger, kind);
      } finally {
        inFlight.delete(t.id);
      }
    }

    // A click in the monitor -> true when it was one of the two buttons'. A disabled one only says its reason.
    function handleClick(event) {
      const trigger = event && event.target && event.target.closest ? event.target.closest('[data-subagent-follow-up]') : null;
      if (!trigger) return false;
      event.preventDefault();
      if (trigger.getAttribute('aria-disabled') === 'true') { c.announce(trigger.getAttribute('title') || ''); return true; }
      void run(trigger, trigger.getAttribute('data-subagent-follow-up') === 'fresh' ? 'fresh' : 'auto');
      return true;
    }

    // Typing keeps the text with its helper, so another helper's detail and the repaints never take it.
    function handleInput(event) {
      const field = event && event.target && event.target.closest ? event.target.closest(FIELD) : null;
      if (!field) return false;
      const owner = field.getAttribute('data-subagent-follow-up-text') || '';
      if (!owner) return false;
      owners.set(field, owner);
      if (field.value) { drafts.delete(owner); drafts.set(owner, field.value); bounded(drafts, MAX_DRAFTS); } else drafts.delete(owner);
      return true;
    }

    function dispose() {
      disposed = true;
      previews.clear(); drafts.clear(); retryIds.clear(); lastRows = null;
    }

    return { composer, sync, invalidate, handleClick, handleInput, dispose };
  }

  return { MAX_BYTES, createFollowUp, freshReasonCopy, refusalCopy, utf8Bytes };
});
