(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererApprovalReceipts = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // Load-order guard: the shared text helpers must already be loaded.
  const textUtils = globalThis.rendererApprovalText
    || (typeof require === 'function' ? require('./renderer-approval-text') : null);
  if (!textUtils || typeof textUtils.boundedText !== 'function') {
    throw new Error('renderer-approval-text must load before renderer/chat/renderer-approval-receipts.js');
  }
  const { normalizeText, boundedText } = textUtils;

  // Paused work, and paused work being discarded: the runtime holds the turn.
  const HELD_STATUSES = new Set(['paused', 'withdrawing']);

  // A resolved approval keeps its row as one receipt line (HB-038 H2, owner
  // pick B 2026-10-05): the card's slot never vanishes and the chat keeps a
  // record of what was allowed or denied. The live reducer and the hydrated
  // projector both settle the row from the call's own record through these
  // two helpers, so a live receipt and a reopened one say the same thing.
  const RECEIPT_HARD_OUTCOMES = new Set(['denied', 'timed_out', 'cancelled']);
  // A call that ran, or is running, was allowed even when the record of the
  // answer itself is missing.
  const RECEIPT_RAN_STATES = new Set(['approved', 'running', 'completed', 'errored', 'interrupted']);
  // The receipt subject ellipsizes in CSS; this bound stays above what a
  // Wide chat width row shows.
  const RECEIPT_SUBJECT_MAX_CHARS = 500;

  // The plan card owns a plan approval's record.
  function approvalKeepsReceipt(toolName) {
    return normalizeText(toolName) !== 'exit_plan_mode';
  }

  function resolutionState(resolution) {
    return normalizeText(resolution && (resolution.approval_state || resolution.status)).toLowerCase();
  }

  // The answer that settled the call. One Allow is saved twice, by the approval waiter with its
  // scope and by the sidecar without one, so a bare approval reads the scope of the one before it.
  function settlingResolution(resolutions) {
    const last = resolutions[resolutions.length - 1];
    const previous = resolutions[resolutions.length - 2];
    // Two asks have two approval ids: the scope of an earlier ask is not this one's (JB-356).
    const asks = [last, previous].map((entry) => normalizeText(entry && entry.approval_id));
    if (resolutionState(last) === 'approved' && !normalizeText(last.approval_scope)
      && resolutionState(previous) === 'approved' && (asks.includes('') || asks[0] === asks[1])) return previous;
    return last && typeof last === 'object' ? last : {};
  }

  function deriveApprovalReceipt(callPayload) {
    const payload = callPayload && typeof callPayload === 'object' ? callPayload : {};
    if (!approvalKeepsReceipt(payload.tool_name)) return null;
    const state = normalizeText(payload.state).toLowerCase();
    // The reader's recorded answer wins: an allowed command that later timed
    // out or was stopped was still allowed. The call's own outcome only
    // speaks when no answer was recorded.
    const resolutions = Array.isArray(payload.approval_resolutions) ? payload.approval_resolutions : [];
    const last = settlingResolution(resolutions);
    const resolved = resolutionState(last);
    if (resolved === 'approved') {
      const scope = normalizeText(last.approval_scope).toLowerCase();
      // A command's Always allow saved a program + subcommand prefix (row 103).
      const prefix = scope === 'always' ? normalizeText(last.always_allow_prefix) : '';
      if (prefix) return { decision: 'allowed', scope, alwaysAllowPrefix: prefix };
      return scope === 'always' || scope === 'once' || scope === 'full_auto' || scope === 'round' || scope === 'chat_python' || scope === 'helper_edits'
        ? { decision: 'allowed', scope } : { decision: 'allowed' };
    }
    // Row 186: a request that waited and ran out, or whose subject changed after it was asked.
    const closedScope = normalizeText(last.approval_scope).toLowerCase();
    if ((resolved === 'timed_out' && closedScope === 'parked') || (resolved === 'cancelled' && closedScope === 'changed')) {
      return { decision: resolved, scope: closedScope };
    }
    if (RECEIPT_HARD_OUTCOMES.has(resolved)) return { decision: resolved };
    if (RECEIPT_HARD_OUTCOMES.has(state)) return { decision: state };
    if (state === 'awaiting_approval' || state === 'pending_approval') return null;
    return RECEIPT_RAN_STATES.has(state) ? { decision: 'allowed' } : { decision: 'closed' };
  }

  function applyApprovalReceipt(rowPayload, receipt) {
    if (!rowPayload || !receipt) return;
    rowPayload.state = 'resolved';
    rowPayload.status = 'resolved';
    rowPayload.decision = receipt.decision;
    if (receipt.scope) rowPayload.approval_scope = receipt.scope;
    else delete rowPayload.approval_scope;
    if (receipt.alwaysAllowPrefix) rowPayload.always_allow_prefix = receipt.alwaysAllowPrefix;
    else delete rowPayload.always_allow_prefix;
  }

  function receiptLabel(decision, scope) {
    switch (decision) {
      case 'allowed':
        if (scope === 'always') return jt('approval.receipt.alwaysAllowed', 'Always allowed');
        if (scope === 'full_auto') return jt('approval.receipt.fullAuto', 'Ran in Full auto');
        if (scope === 'round') return jt('approval.receipt.round', 'Allowed together'); // row 166 D10
        if (scope === 'chat_python') return jt('approval.receipt.chatPython', 'Allowed for this chat'); // session review 2026-11-17 D1
        if (scope === 'helper_edits') return jt('approval.receipt.helperEdits', 'Allowed for this helper'); // row 257 Wave 4
        return scope === 'once' ? jt('approval.receipt.allowedOnce', 'Allowed once') : jt('approval.receipt.allowed', 'Allowed');
      case 'denied': return jt('approval.receipt.denied', 'Denied');
      case 'timed_out':
        return scope === 'parked' ? jt('approval.receipt.unanswered', 'No answer in 7 days, so nothing ran')
          : jt('approval.receipt.timedOut', 'Not answered in time');
      case 'cancelled':
        return scope === 'changed' ? jt('approval.receipt.changedSinceAsked', 'Not run: this changed after it was asked')
          : jt('approval.receipt.cancelled', 'Approval cancelled');
      default: return jt('approval.receipt.closed', 'Approval closed');
    }
  }

  function receiptDecision(value) {
    const decision = normalizeText(value);
    return decision === 'allowed' || decision === 'closed' || RECEIPT_HARD_OUTCOMES.has(decision) ? decision : 'closed';
  }

  // The receipt names what was decided: the command's first line when there
  // is one, else the tool. A tool whose input shows as JSON has no such line, only its opening brace.
  // `subjectText` (a stop's "Stop <title>") replaces the command line as plain text.
  function receiptCommand(source, subjectText) {
    const firstLine = String(source.commandText == null ? '' : source.commandText).trim().split('\n')[0].replace(/^[{[]\s*$/, '');
    // An Always allowed command names what the saved rule covers (row 103).
    const savedPrefix = source.approvalScope === 'always' ? normalizeText(source.alwaysAllowPrefix) : '';
    return subjectText ? '' : (savedPrefix ? `${boundedText(savedPrefix, RECEIPT_SUBJECT_MAX_CHARS)} …`
      : boundedText(firstLine, RECEIPT_SUBJECT_MAX_CHARS));
  }

  function renderResolvedReceipt(source, displayToolName, escapeHtml, subjectText = '') {
    const decision = receiptDecision(source.decision);
    const mark = decision === 'allowed' ? '\u2713' : (decision === 'denied' ? '\u2715' : '');
    const command = receiptCommand(source, subjectText);
    const subject = command
      ? `<code class="tool-approval-receipt-subject">${escapeHtml(command)}</code>`
      : `<span class="tool-approval-receipt-subject">${escapeHtml(boundedText(subjectText, RECEIPT_SUBJECT_MAX_CHARS) || displayToolName)}</span>`;
    return `<p class="tool-approval-receipt tool-approval-receipt--resolved">`
      + (mark ? `<span class="tool-approval-receipt-mark" aria-hidden="true">${mark}</span>` : '')
      + `<span class="tool-approval-receipt-label">${escapeHtml(receiptLabel(decision, source.approvalScope))}</span>`
      + `<span class="tool-approval-receipt-sep" aria-hidden="true">\u00b7</span>${subject}</p>`;
  }

  // Row 192 D2 A: an answered inline approval row renders visually empty (the
  // step carries the answer); its live region still says the receipt once.
  function renderSpokenReceipt(source, displayToolName, escapeHtml, subjectText = '') {
    const decision = receiptDecision(source.decision);
    const subject = receiptCommand(source, subjectText) || boundedText(subjectText, RECEIPT_SUBJECT_MAX_CHARS) || displayToolName;
    return `<span class="sr-only">${escapeHtml(`${receiptLabel(decision, source.approvalScope)} \u00b7 ${subject}`)}</span>`;
  }

  // The answer on the step's own row, before its status and duration: the
  // receipt label, with the check mark when it was allowed. `words` (row 221,
  // a Team step: "Allowed by Dot · 2:07 PM") replaces the label as plain text.
  function renderApprovalNote(source, escapeHtml, words = '') {
    const decision = receiptDecision(source && source.decision);
    return `<span class="tool-call-meta tool-call-approval-note" data-approval-decision="${decision}">`
      + (decision === 'allowed' ? '<span aria-hidden="true">\u2713 </span>' : '')
      + `${escapeHtml(words || receiptLabel(decision, source && source.approvalScope))}</span>`;
  }

  // Row 186: a request that waited for the owner (code: parked). Its card says when it was asked,
  // by what and how long it is kept. All of it is plain text; `now` is injectable for tests.
  // Today: the local time. Another day: weekday and time.
  function formatParkedWhen(ms, now) {
    const at = new Date(Number(ms));
    if (!Number.isFinite(at.getTime())) return '';
    const base = { hour: 'numeric', minute: '2-digit', ...globalThis.jennyI18n?.timeOptions?.() };
    const today = new Date(Number.isFinite(now) ? now : Date.now());
    return new Intl.DateTimeFormat(globalThis.jennyI18n?.tag?.(), at.toDateString() === today.toDateString() ? base : { weekday: 'short', ...base }).format(at);
  }
  function formatParkedDate(ms) {
    const at = new Date(Number(ms));
    if (!Number.isFinite(at.getTime())) return '';
    return new Intl.DateTimeFormat(globalThis.jennyI18n?.tag?.(), { weekday: 'short', day: 'numeric', month: 'short' }).format(at);
  }
  function parkedOriginKind(origin) {
    const kind = normalizeText(origin && origin.applicationTurn);
    return kind === 'scheduled_check' || kind === 'wake' ? kind : '';
  }
  function parkedOriginName(kind) {
    return kind === 'wake' ? jt('chat.attentionInbox.origin.wake', 'wake')
      : jt('chat.attentionInbox.origin.scheduledCheck', 'scheduled check');
  }
  function parkedNoteText(parked, now) {
    const when = formatParkedWhen(parked && parked.askedAt, now);
    const date = formatParkedDate(parked && parked.expiresAt);
    if (!when || !date) return '';
    const kind = parkedOriginKind(parked.origin);
    const label = normalizeText(parked.origin && parked.origin.label);
    return kind && label
      ? jt('approval.block.waitingNote', 'Asked {when} by the {origin} "{label}". Kept until {date}; after that nothing runs.', { when, origin: parkedOriginName(kind), label, date })
      : jt('approval.block.waitingNotePlain', 'Asked {when}. Kept until {date}; after that nothing runs.', { when, date });
  }

  // Which card a pending approval row shows (A4, owner-approved 2026-09-22).
  // Live wins: Allow and Deny resolve by call id, so any approval the runtime
  // holds for the call is answerable. A paused reply for the turn offers its
  // Resume, unless the runtime says the pause cannot continue (a restart left
  // no checkpoint: the scheduler would refuse the Resume); then, like one
  // being discarded or a card whose answer was refused, it folds to a
  // receipt, as does a row the sealed fold marked interrupted (the turn is
  // over). Anything else keeps today's buttons: before the live approvals and
  // paused work load, a card must not claim it is dead. A live approval also
  // hands over its exact presentation, which only the live request (or the backend's waiter, on a
  // reopen) carries.
  const NO_VIEWS = Object.freeze([]);
  function parkedViews(state) {
    // Nothing kept (every render of a chat that never waited): no copy.
    return state && state.parkedToolApprovals && state.parkedToolApprovals.size > 0 && typeof state.parkedToolApprovals.values === 'function'
      ? [...state.parkedToolApprovals.values()].filter((view) => view && typeof view === 'object') : NO_VIEWS;
  }

  // Row 257 Wave 4: the waiting requests of the helpers that work for this chat.
  function helperParkedViews(state, parentSessionId) {
    const id = normalizeText(parentSessionId);
    return id ? parkedViews(state).filter((view) => normalizeText(view.helper && view.helper.parent_session_id) === id) : NO_VIEWS;
  }

  // Main's list into the held map; null when it already holds that list (an answer updates the map first).
  function acceptParkedList(state, listed) {
    const views = listed.filter((view) => view && typeof view === 'object'
      && normalizeText(view.parked_id) && normalizeText(view.session_id) && normalizeText(view.call_id));
    if (!(state.parkedToolApprovals instanceof Map)) state.parkedToolApprovals = new Map();
    if (JSON.stringify(views) === JSON.stringify([...state.parkedToolApprovals.values()])) return null;
    // A request that left the list unanswered (expired, pushed out, changed) is closed: its card folds, as on a
    // Deny. One the owner allowed leaves when its turn carries on, and the stream settles that card.
    const kept = new Set(views.map((view) => normalizeText(view.parked_id)));
    for (const [parkedId, view] of state.parkedToolApprovals) {
      if (!kept.has(parkedId) && normalizeText(view.status) !== 'approved') markClosed(state, view);
    }
    state.parkedToolApprovals.clear();
    for (const view of views) state.parkedToolApprovals.set(normalizeText(view.parked_id), view);
    return views;
  }

  // An answer just given: Allow keeps the view, answered, until its turn carries on; Deny drops it and folds the card.
  function applyParkedAnswer(state, { parkedId, callId }, decision) {
    const held = state.parkedToolApprovals instanceof Map ? state.parkedToolApprovals.get(parkedId) : null;
    if (decision !== 'deny') {
      if (held) state.parkedToolApprovals.set(parkedId, { ...held, status: 'approved' });
      return;
    }
    if (held) state.parkedToolApprovals.delete(parkedId);
    markInactive(state, callId);
    if (held) markClosed(state, held);
  }

  const closedKey = (turnId, callId) => `${normalizeText(turnId)} ${normalizeText(callId)}`;
  // A kept request that is over. Its turn may read as paused until the runtime has ended it, and offers no Resume meanwhile.
  function markClosed(state, view) {
    markInactive(state, normalizeText(view.call_id));
    if (!(state.closedParkedCalls instanceof Set)) state.closedParkedCalls = new Set();
    state.closedParkedCalls.add(closedKey(view.turn_id, view.call_id));
  }

  function markInactive(state, callId) {
    if (!callId) return;
    if (!(state.inactiveApprovalCallIds instanceof Set)) state.inactiveApprovalCallIds = new Set();
    state.inactiveApprovalCallIds.add(callId);
  }

  function resolveApprovalCardState(state, ref) {
    const callId = normalizeText(ref && ref.callId);
    if (!state || !callId) return { state: 'live' };
    const approvals = state.pendingToolApprovals && typeof state.pendingToolApprovals.values === 'function'
      ? [...state.pendingToolApprovals.values()] : [];
    const live = approvals.find((approval) => normalizeText(approval && approval.callId) === callId);
    if (live) {
      const card = live.exactApproval && typeof live.exactApproval === 'object'
        ? { state: 'live', exactApproval: live.exactApproval } : { state: 'live' };
      // What a command card's Always allow covers (row 103): only the live request carries it.
      if (live.alwaysAllowScope && typeof live.alwaysAllowScope === 'object') card.alwaysAllowScope = live.alwaysAllowScope;
      if (live.rememberOffer === 'linked_children') card.rememberOffer = 'linked_children'; // row 87 C1
      if (live.roundApproval && typeof live.roundApproval === 'object') card.roundApproval = live.roundApproval; // row 166 D10
      return card;
    }
    const sessionId = normalizeText(ref.sessionId);
    // Row 186: a request kept for the owner is not paused work; it has its own card.
    const parked = parkedViews(state).find((view) => normalizeText(view.session_id) === sessionId && normalizeText(view.call_id) === callId);
    if (parked) {
      const origin = parked.origin && typeof parked.origin === 'object' ? parked.origin : {};
      return {
        state: 'parked', parkedId: normalizeText(parked.parked_id), askedAt: parked.parked_at, expiresAt: parked.expires_at,
        origin: { applicationTurn: normalizeText(origin.application_turn), label: normalizeText(origin.label) },
        // Allowed already, and its turn has not picked the answer up yet: the buttons hold still.
        answered: normalizeText(parked.status) === 'approved',
        // The exact command or file text, rebuilt by the main process from the stored step. Absent for a
        // command or write, the card has no Allow, as on a live card.
        exactApproval: parked.exact_approval && typeof parked.exact_approval === 'object' ? parked.exact_approval : undefined,
      };
    }
    const turnId = normalizeText(ref.turnId);
    if (state.closedParkedCalls instanceof Set && state.closedParkedCalls.has(closedKey(turnId, callId))) return { state: 'inactive' };
    const rows = sessionId && turnId && typeof state.runtimeSendController?.listPending === 'function'
      ? state.runtimeSendController.listPending(sessionId) : [];
    const held = rows.find((row) => row.turnId === turnId && HELD_STATUSES.has(row.status));
    if (held) {
      return held.status === 'paused' && held.resumable !== false
        ? { state: 'paused', resumeKey: held.key } : { state: 'inactive' };
    }
    if (state.inactiveApprovalCallIds instanceof Set && state.inactiveApprovalCallIds.has(callId)) {
      return { state: 'inactive' };
    }
    if (normalizeText(ref.rowState) === 'interrupted') return { state: 'inactive' };
    return { state: 'live' };
  }

  // Every input resolveApprovalCardState reads, as one string: the transcript
  // forces a full render when it changes, because no message changed with it.
  function approvalCardStateKey(state, sessionId) {
    if (!state) return '';
    const live = state.pendingToolApprovals && typeof state.pendingToolApprovals.values === 'function'
      ? [...state.pendingToolApprovals.values()].map((approval) => normalizeText(approval && approval.callId)).sort()
      : [];
    const id = normalizeText(sessionId);
    const paused = id && typeof state.runtimeSendController?.listPending === 'function'
      ? state.runtimeSendController.listPending(id).filter((row) => HELD_STATUSES.has(row.status))
        .map((row) => `${row.turnId}=${row.status}${row.resumable === false ? '!' : ''}:${row.key}`).sort()
      : [];
    const inactive = state.inactiveApprovalCallIds instanceof Set ? [...state.inactiveApprovalCallIds].sort() : [];
    // Row 186: the waiting requests of this chat; with none the key is what it always was.
    const parked = id ? parkedViews(state).filter((view) => normalizeText(view.session_id) === id).concat(helperParkedViews(state, id))
      .map((view) => `${normalizeText(view.parked_id)}${normalizeText(view.status) === 'approved' ? '+' : ''}`
        + `${view.exact_approval && typeof view.exact_approval === 'object' ? '' : '-'}`).sort() : [];
    return live.length || paused.length || inactive.length || parked.length
      ? `${live.join(',')}/${paused.join(',')}/${inactive.join(',')}${parked.length ? `/${parked.join(',')}` : ''}` : '';
  }

  return {
    RECEIPT_SUBJECT_MAX_CHARS,
    acceptParkedList,
    applyParkedAnswer,
    applyApprovalReceipt,
    approvalCardStateKey,
    approvalKeepsReceipt,
    deriveApprovalReceipt,
    formatParkedWhen,
    helperParkedViews,
    parkedNoteText,
    receiptDecision,
    renderApprovalNote,
    renderResolvedReceipt,
    renderSpokenReceipt,
    resolveApprovalCardState,
  };
});
