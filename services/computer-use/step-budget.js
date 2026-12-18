'use strict';

/* services/computer-use/step-budget.js: per-turn optional Computer Use step limit (row 258).
 *
 * Missing or null means unlimited. Valid limits are whole numbers 1..1000. Invalid/unreadable
 * config values fail closed to 60 rather than unlimited. The limit is snapshotted on the first
 * computer call of a turn; changes apply on the next turn. A restored turn whose prior step count
 * cannot be established stops before sending input when a limit is configured. */

const MIN_LIMIT = 1;
const MAX_LIMIT = 1000;
const FAIL_CLOSED_LIMIT = 60;

function resolveStepLimit({ getMaxStepsPerTurn = null, stepBudget = null } = {}) {
  let raw = stepBudget;
  if (typeof getMaxStepsPerTurn === 'function') {
    try { raw = getMaxStepsPerTurn(); } catch (_error) { return FAIL_CLOSED_LIMIT; }
  }
  if (raw === null || raw === undefined) return null;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= MIN_LIMIT && raw <= MAX_LIMIT
    ? raw
    : FAIL_CLOSED_LIMIT;
}

function initialStepsState() {
  return { turnId: null, count: 0, limit: null, exhausted: false, unknownRestored: false };
}

function consumeStep(chat, ctx, config) {
  const turnId = ctx.turnId;
  if (chat.steps.turnId !== turnId) {
    const limit = resolveStepLimit(config);
    if (ctx.restoredTurn === true && limit !== null) {
      const prior = ctx.priorComputerSteps;
      const unknown = !Number.isInteger(prior) || prior < 0;
      chat.steps = {
        turnId,
        count: unknown ? limit + 1 : prior,
        limit,
        exhausted: unknown || prior >= limit,
        unknownRestored: unknown,
      };
    } else {
      chat.steps = { turnId, count: 0, limit, exhausted: false, unknownRestored: false };
    }
  }
  if (chat.steps.exhausted) {
    return { ok: false, limit: chat.steps.limit, unknownRestored: chat.steps.unknownRestored };
  }
  chat.steps.count += 1;
  if (chat.steps.limit !== null && chat.steps.count > chat.steps.limit) {
    chat.steps.exhausted = true;
    return { ok: false, limit: chat.steps.limit, unknownRestored: false };
  }
  return { ok: true, limit: chat.steps.limit };
}

function formatBudgetMessage(budget) {
  const lead = budget.unknownRestored
    ? 'This restored turn cannot verify how many computer steps remain under the configured limit.'
    : `This turn reached the Computer step limit (${budget.limit} steps per turn in Settings > Tools > Computer).`;
  return `${lead} Stop computer actions for this turn, summarize what you verified on screen and what remains, and offer to continue when the owner replies Continue (taking a fresh screenshot before further input).`;
}

module.exports = {
  FAIL_CLOSED_LIMIT,
  MAX_LIMIT,
  MIN_LIMIT,
  consumeStep,
  formatBudgetMessage,
  initialStepsState,
  resolveStepLimit,
};
