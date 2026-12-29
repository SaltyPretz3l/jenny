'use strict';

// The merge card's part of a proposal record (row 286 slice C): Jenny asks the owner to merge a writing helper's
// edits. Pure. The record keeps the digest of the review she proposed on and counts, never a path or a file's contents.
// What became of the edits is the helper's to say (`helper_write_state`): `mergeState` reads the card from that first,
// so the Helpers panel and the card never disagree. A settled card copies the outcome into `execution.status`, which
// survives the helper's session.

const R = require('./chat-proposal-records');
const { HELPER_WRITE_OUTCOMES } = require('./session-type');

const { checkKeys, fail, isHex64, isInt, isNonEmptyString, isPlainObject, nullOr, validCommonBinding, validText, wellFormed } = R.primitives;

const MERGE_KIND = 'helper_merge';
const TITLE_CHARS = 120;
// `gone`: the helper is no longer in Helpers (deleted, or opened as a full chat), whatever became of its copy.
const isOutcome = (value) => value === 'gone' || HELPER_WRITE_OUTCOMES.has(value);
const BINDING_KEYS = Object.freeze(['digest', 'files', 'additions', 'deletions', 'title', 'branch']);
const HELPER_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

function normalizeHelperMergeInput(args) {
  const bad = checkKeys(args, ['schema_version', 'helper_session_id', 'summary']);
  if (bad) return bad;
  if (typeof args.helper_session_id !== 'string' || !HELPER_SESSION_RE.test(args.helper_session_id)) return fail('field_helper_session_id');
  if (!validText(args.summary, R.PROPOSAL_LIMITS.summary_chars)) return fail('field_summary');
  return { ok: true, value: { schema_version: 1, helper_session_id: args.helper_session_id, summary: args.summary } };
}

function validMergeBinding(binding) {
  const merge = binding?.helper_merge;
  return validCommonBinding(binding) && binding.git === null && binding.command === null && isPlainObject(merge)
    && Object.keys(merge).length === BINDING_KEYS.length && BINDING_KEYS.every((key) => Object.hasOwn(merge, key))
    && isHex64(merge.digest) && isInt(merge.files, 1) && isInt(merge.additions, 0) && isInt(merge.deletions, 0)
    && typeof merge.title === 'string' && wellFormed(merge.title) && merge.title.length <= TITLE_CHARS * 2
    && nullOr(merge.branch, (value) => isNonEmptyString(value, 256));
}

const execution = (status) => ({ status, exit_code: null, cleanup: null });

/** pending -> accepted/succeeded, once the edits are in the project. */
function acceptMerge(record, { decisionId, now }) {
  if (record?.kind !== MERGE_KIND || record.decision_state !== 'pending' || !R.isUuid(decisionId)) return null;
  return R.nextRevision(record, {
    decision_state: 'accepted', action_state: 'succeeded', execution: execution('merged'),
    decision: R.decisionFor(record, { decisionId, choice: 'merge', now }),
  });
}

/** The edits were settled elsewhere (the Helpers panel, a follow-up): the card keeps how. null when it already does. */
function settleMerge(record, outcome) {
  if (record?.kind !== MERGE_KIND || record.execution || record.decision_state === 'accepted' || !isOutcome(outcome)) return null;
  return R.nextRevision(record, { execution: execution(outcome), ...(record.decision_state === 'pending' ? { decision_state: 'withdrawn' } : {}) });
}

/** A new merge card replaces the pending ones for the same helper. */
function withdrawSupersededMerge(records, created) {
  if (created.kind !== MERGE_KIND) return records;
  const helper = created.normalized_input?.helper_session_id;
  return records.map((entry) => (entry.kind === MERGE_KIND && entry.decision_state === 'pending'
    && entry.normalized_input.helper_session_id === helper ? R.nextRevision(entry, { decision_state: 'withdrawn' }) : entry));
}

/**
 * The one word the card is drawn from: an outcome, `running` (a follow-up works on the edits again), or the record's
 * own state while they wait. `helper` is the live view, `{ gone, outcome, running }`, or null when it cannot be read.
 */
function mergeState(record, state, helper) {
  const outcome = (helper && !helper.gone && helper.outcome) || record.execution?.status || (helper?.gone ? 'gone' : '');
  if (helper?.running && (!outcome || outcome === 'taken_over')) return 'running';
  return outcome || state;
}

module.exports = { MERGE_KIND, TITLE_CHARS, acceptMerge, mergeState, normalizeHelperMergeInput, settleMerge, validMergeBinding,
  withdrawSupersededMerge };
