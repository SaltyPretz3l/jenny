/* renderer/chat/renderer-helper-approval-card.js -- the approval card of a writing helper (row 257 Wave 4, UMD).

   A helper's own chat is never on screen, so its card is stored for the owner (row 186) and shown where the owner looks: in the
   permission dock of the chat it works for, and at the top of its own detail. The one card builder (renderer-approval-block.js)
   writes it; this module only says which waiting requests belong to a chat or a helper, names the helper and where it writes, and
   sends the answer from the detail. Every string in a view is untrusted and goes through the builder's own escaping. Loaded at
   boot with the dock. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererHelperApprovalCard = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const canRequire = typeof require === 'function';
  const receipts = () => globalThis.rendererApprovalReceipts || (canRequire ? require('./renderer-approval-receipts') : null);
  const block = () => globalThis.rendererApprovalBlock || (canRequire ? require('./renderer-approval-block') : null);
  const toolNameOf = (name) => (globalThis.toolCallUtils || (canRequire ? require('./tool-call-utils') : null))?.getToolDisplayName?.(name) || name;
  const text = (value) => String(value == null ? '' : value).trim();
  const answering = new Set(); // waiting requests with an answer out: a second click waits

  // The helper's waiting requests in a chat: those not answered yet, oldest first.
  function cardsOf(state, parentSessionId) {
    const views = receipts()?.helperParkedViews?.(state, parentSessionId) || [];
    return views.filter((view) => text(view.status) !== 'approved').sort((a, b) => (Number(a.parked_at) || 0) - (Number(b.parked_at) || 0));
  }
  const cardOf = (state, parentSessionId, helperSessionId) => cardsOf(state, parentSessionId)
    .find((view) => text(view.session_id) === text(helperSessionId)) || null;

  // Where this helper's edits land, in words ('' for a helper that only reads).
  function whereText(helper) {
    if (helper && helper.write === 'worktree') return jt('approval.block.helper.worktree', 'Works on its own copy');
    if (helper && helper.write === 'shared') return jt('approval.block.helper.shared', 'Edits the project folder');
    return '';
  }

  function cardMarkup(view, explainable) {
    const helper = view.helper || {};
    const origin = view.origin && typeof view.origin === 'object' ? view.origin : {};
    const where = whereText(helper);
    return block()?.renderApprovalBlock?.({
      mode: 'inline', cardState: 'parked', explainable: explainable === true, toolCallId: text(view.call_id), toolName: text(view.tool_name), displayToolName: toolNameOf(text(view.tool_name)),
      reason: helper.reason, commandText: text(view.preview) === text(view.tool_name) ? '' : view.preview,
      exactApproval: view.exact_approval && typeof view.exact_approval === 'object' ? view.exact_approval : undefined,
      facts: where ? [{ kind: 'helper', label: where }] : [],
      helperName: text(helper.title) || jt('chat.subagentMonitor.background.untitled', 'Untitled helper'),
      parkedId: text(view.parked_id), parkedAskedAt: view.parked_at, parkedExpiresAt: view.expires_at,
      parkedOrigin: { applicationTurn: text(origin.application_turn), label: text(origin.label) },
    }) || '';
  }

  /** What the dock of a chat adds after the chat's own cards: `{ callId, markup }` per waiting helper request. */
  // Row 289: the dock's cards offer "Explain this" under the flag and the bridge; the helper's detail does not.
  const dockCards = (state, parentSessionId) => {
    const explainable = state?.features?.featureFlags?.approval_explain !== false && typeof globalThis.jennyShell?.tools?.explainApproval === 'function';
    return cardsOf(state, parentSessionId).map((view) => ({ callId: text(view.call_id), markup: cardMarkup(view, explainable) }));
  };

  /** Allow or Deny clicked on a card outside a chat pane (the helper's detail). True when the click was one.
      ctx: { windowRef, state, announce, log }. */
  function handleClick(event, ctx) {
    const button = event && event.target && event.target.closest ? event.target.closest('[data-action="approve-parked"], [data-action="deny-parked"]') : null;
    if (!button) return false;
    event.preventDefault();
    const parkedId = text(button.dataset.parkedId);
    const tools = ctx.windowRef && ctx.windowRef.jennyShell && ctx.windowRef.jennyShell.tools;
    if (button.disabled || !parkedId || answering.has(parkedId) || typeof (tools && tools.answerParked) !== 'function') return true;
    const decision = button.getAttribute('data-action') === 'deny-parked' ? 'deny' : 'approve';
    const view = ctx.state.parkedToolApprovals && ctx.state.parkedToolApprovals.get(parkedId);
    const inbox = ctx.state.attentionInboxController;
    answering.add(parkedId);
    void Promise.resolve().then(() => tools.answerParked({ parked_id: parkedId, decision })).catch(() => null).then((result) => {
      answering.delete(parkedId);
      if (result && result.ok === true) {
        if (inbox && inbox.dropParked) inbox.dropParked({ parkedId, callId: text(view && view.call_id) }, decision);
        ctx.announce(decision === 'deny' ? jt('approval.block.helper.denied', 'Denied. The helper goes on without it.') : jt('approval.block.helper.allowed', 'Allowed. The helper goes on.'));
        return;
      }
      if (typeof ctx.log === 'function') ctx.log('WARN', 'tool.parked_answer_refused', { parkedId, decision, reason: text(result && result.reason) });
      ctx.announce(jt('approval.block.helper.gone', 'This request was already answered or is no longer active.'));
      if (inbox && inbox.refreshParkedApprovals) inbox.refreshParkedApprovals();
    });
    return true;
  }

  return { cardMarkup, cardOf, cardsOf, dockCards, handleClick };
});
