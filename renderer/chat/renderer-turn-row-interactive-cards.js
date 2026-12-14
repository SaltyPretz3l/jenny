(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTurnRowInteractiveCards = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Where a turn's card rows are drawn, read by renderer-turn-row-list-utils.js: the
  // handoff preparation row that the New session card stands in for, and the follow-up cards drawn last.
  // Both vocabularies: the wire's and the projector's (stopped, abandoned, timed out).
  const FAILED_TOOL_STATES = new Set(['error', 'failed', 'denied', 'cancelled', 'errored', 'timed_out', 'interrupted', 'abandoned']);
  const HIDDEN_HANDOFF_TOOL = 'complete_session_handoff';
  const DOCKED_CARD_TOOLS = new Set(['suggest_next_step', 'propose_session']);

  const text = (value) => String(value == null ? '' : value).trim();
  const payloadOf = (row) => (row && row.payload && typeof row.payload === 'object' ? row.payload : null);
  const isToolRow = (row) => {
    const kind = text(row && row.kind);
    return kind === 'tool_call' || kind === 'tool_step';
  };
  const isFailed = (payload) => Boolean(payload) && FAILED_TOOL_STATES.has(text(payload.state));

  // F3c (2026-10-27): the New session card in the same chat is the receipt for its handoff, so the
  // preparation turn's complete_session_handoff row is not drawn while it runs or once it succeeded.
  // A failed or refused handoff keeps its ordinary row: a failure is never hidden.
  function isHiddenHandoffRow(row, resultRow) {
    const payload = payloadOf(row) || {};
    if (!isToolRow(row) || text(payload.tool_name) !== HIDDEN_HANDOFF_TOOL) return false;
    const result = payloadOf(resultRow);
    if (isFailed(payload) || isFailed(result)) return false;
    const metadata = (result && result.metadata) || payload.metadata || null;
    if (metadata && typeof metadata === 'object') return metadata.result_kind === 'session_handoff';
    return !result; // still running: the card shows "Preparing the new chat…"
  }

  // Follow-up cards are the turn's "what next" (owner, 2026-12-14): drawn after the answer and outside
  // the steps heading wherever the model called them, so a reply written after the call still reads
  // above the card. Only a settled, successful call docks, by the rule the cards themselves draw by
  // (renderer-next-step-card.js isSuccessful): a running or failed call keeps its ordinary row where it ran.
  const isFollowUpCardRow = (row) => isToolRow(row) && DOCKED_CARD_TOOLS.has(text((payloadOf(row) || {}).tool_name));
  function isDockedCardRow(row, resultRow) {
    if (!isFollowUpCardRow(row)) return false;
    const payload = payloadOf(row);
    const result = payloadOf(resultRow) || {};
    if (result.is_error === true || result.result_is_error === true || payload.result_is_error === true) return false;
    return text(result.state || payload.state) === 'completed';
  }

  // Text before a follow-up card is the reply (renderer-turn-row-list-utils.js leadsIntoDecision), unless
  // the call is already known to have failed.
  function leadsIntoCard(row) {
    return isFollowUpCardRow(row) && !isFailed(payloadOf(row)) && payloadOf(row).result_is_error !== true;
  }

  // Splits a turn's row entries ({ row, markup, dividerMarkup, dividers, pairedToolResultRow }) into the
  // entries drawn in order and the docked cards drawn after them; `stamp` marks a docked card's markup.
  // A time-gap divider a docked card carried stays where it was: on the next entry drawn in order, or
  // before the docked cards when nothing follows.
  function splitDockedEntries(allEntries, stamp) {
    const entries = [];
    const docked = [];
    let held = { markup: '', dividers: [] };
    const withHeld = (entry) => (held.markup || held.dividers.length
      ? { ...entry, dividerMarkup: held.markup + entry.dividerMarkup, dividers: [...held.dividers, ...entry.dividers] }
      : entry);
    for (const entry of allEntries) {
      if (!isDockedCardRow(entry.row, entry.pairedToolResultRow)) {
        entries.push(withHeld(entry));
        held = { markup: '', dividers: [] };
        continue;
      }
      held = { markup: held.markup + entry.dividerMarkup, dividers: [...held.dividers, ...entry.dividers] };
      docked.push({ ...entry, markup: stamp(entry.markup), dividerMarkup: '', dividers: [] });
    }
    if (docked.length) docked[0] = withHeld(docked[0]);
    return { entries, docked };
  }

  // Tool rows that render as an interactive card instead of the generic tool row:
  // the ask_user question block and receipt, the session proposal cards
  // (propose_git_action, propose_command, propose_session; renderer-proposal-cards.js) and the
  // suggest_next_step card (renderer-next-step-card.js). Split out of
  // renderer-turn-row-render-utils.js, which sits at the file-size cap.
  function createInteractiveCards(deps) {
    const { escapeHtml, normalizeId, renderUserQuestionsBlock, renderUserQuestionsReceipt } = deps;

    // The live user_questions_requested event is not saved, so a settled or reloaded card falls back
    // to the questions the model asked: the tool_use input, then the saved call's input_json.
    function askedQuestions(payload, toolCall) {
      for (const input of [payload.input, toolCall.input]) {
        if (input && Array.isArray(input.questions) && input.questions.length) return input.questions;
      }
      for (const json of [payload.input_json, toolCall.input_json]) {
        if (typeof json !== 'string' || !json.includes('"questions"')) continue;
        try {
          const parsed = JSON.parse(json);
          if (parsed && Array.isArray(parsed.questions) && parsed.questions.length) return parsed.questions;
        } catch (_error) { /* not JSON: keep looking */ }
      }
      return undefined;
    }

    function buildUserQuestionsMarkup(toolCallMessage, row) {
      const toolCall = toolCallMessage && toolCallMessage.tool_call && typeof toolCallMessage.tool_call === 'object'
        ? toolCallMessage.tool_call : {};
      const payload = row && row.payload && typeof row.payload === 'object' ? row.payload : {};
      const status = normalizeId(payload.state || toolCall.status);
      const toolName = normalizeId(payload.tool_name || toolCall.tool_name);
      const questions = Array.isArray(payload.user_questions) ? payload.user_questions
        : (Array.isArray(toolCall.user_questions) ? toolCall.user_questions : askedQuestions(payload, toolCall));
      if (toolName !== 'ask_user') {
        return '';
      }
      // Stale demotion is client-side (dead waiter) — no tool_result event ever
      // lands, so the projector keeps deriving payload.state='pending_user_input'
      // from the unsettled event stream. The persisted stale mark must therefore
      // outrank the pending state, or a full row re-render (scroll recycle,
      // resize, later stream event) resurrects the interactive dead card.
      const staleKind = normalizeId(payload.user_questions_result_kind || toolCall.user_questions_result_kind);
      if (status === 'pending_user_input' && staleKind !== 'user_questions_stale') {
        return renderUserQuestionsBlock ? renderUserQuestionsBlock({
          toolCallId: normalizeId(payload.tool_call_id || toolCall.call_id),
          questionRef: normalizeId(payload.question_ref || toolCall.question_ref),
          questions: Array.isArray(questions) ? questions : [],
        }, { escapeHtml }) : '';
      }
      if (staleKind === 'user_questions_stale') {
        return renderUserQuestionsReceipt && Array.isArray(questions) ? renderUserQuestionsReceipt({
          toolCallId: normalizeId(payload.tool_call_id || toolCall.call_id),
          questions,
          stale: true,
        }, { escapeHtml }) : '';
      }
      const resultKind = normalizeId(payload.user_questions_result_kind);
      const answered = resultKind === 'user_questions_answered';
      // A reply typed in the composer settles as answered with no per-question answers.
      const reply = answered && typeof payload.user_questions_reply === 'string' ? payload.user_questions_reply : '';
      // A note typed in the composer beside the card's picks.
      const note = answered && typeof payload.user_questions_note === 'string' ? payload.user_questions_note.trim() : '';
      if (!renderUserQuestionsReceipt
        || !Array.isArray(questions)
        || (answered && !reply && !Array.isArray(payload.user_questions_answers))
        || (!answered && resultKind !== 'user_questions_declined')) {
        return '';
      }
      return renderUserQuestionsReceipt({
        toolCallId: normalizeId(payload.tool_call_id || toolCall.call_id),
        questions,
        resultKind,
        answers: Array.isArray(payload.user_questions_answers) ? payload.user_questions_answers : [],
        ...(reply ? { reply } : {}),
        ...(note ? { note } : {}),
      }, { escapeHtml });
    }

    // A paired propose_* result becomes the card; anything else (running, errored) keeps the tool row.
    function buildProposalMarkup(row, messages, renderOptions) {
      const cards = (typeof globalThis !== 'undefined' && globalThis.rendererProposalCards)
        || (typeof require === 'function' ? (() => { try { return require('./renderer-proposal-cards'); } catch (_error) { return null; } })() : null);
      // Row 76: the primary chat's offer card carries the Always-allow row; the predicate and flag travel with the markup deps.
      const flags = typeof deps.getFeatureFlags === 'function' ? deps.getFeatureFlags() || {} : {};
      return cards ? cards.buildProposalRowMarkup(row, messages, renderOptions, { escapeHtml, isPrimarySession: deps.isPrimarySession, launchPermissionEnabled: flags.primary_launch_permission !== false }) : '';
    }

    // A successful suggest_next_step result becomes the next-step card; anything else keeps the tool row.
    function buildNextStepMarkup(row, messages, renderOptions) {
      const card = (typeof globalThis !== 'undefined' && globalThis.rendererNextStepCard)
        || (typeof require === 'function' ? (() => { try { return require('./renderer-next-step-card'); } catch (_error) { return null; } })() : null);
      return card ? card.buildNextStepMarkup(row, messages, renderOptions, { escapeHtml }) : '';
    }

    function buildInteractiveCardMarkup(toolCallMessage, row, messages, renderOptions) {
      return buildUserQuestionsMarkup(toolCallMessage, row) || buildProposalMarkup(row, messages, renderOptions)
        || buildNextStepMarkup(row, messages, renderOptions);
    }

    return { buildUserQuestionsMarkup, buildProposalMarkup, buildNextStepMarkup, buildInteractiveCardMarkup };
  }

  return { createInteractiveCards, isHiddenHandoffRow, isDockedCardRow, leadsIntoCard, splitDockedEntries };
});
