'use strict';

// Live approvals, questions, plan decisions and parked approvals for Remote
// Control (row 229). A phone may give one-off answers only: Allow once, Deny,
// Deny with guidance, an answer to a question, a plan decision that does not
// raise the chat to `auto`. It never creates a standing grant, and it never
// answers Allow on the card of a desktop-only tool (it may still deny one).
//
// Every answer is bound to the card the phone was shown: the session, stream,
// approval id, call id, the hosted adapter's per-card revision and a digest of
// the exact input. If Desktop (or another phone) answered first, or the card
// changed, the answer is stale and nothing is settled. The hosted decision
// adapter (server/decision-adapter.js) owns the revision and the settle step,
// and the backend's approve/deny return false for a card already settled, so
// exactly one answer wins a race.
const crypto = require('node:crypto');
const { createDecisionAdapter } = require('../../server/decision-adapter');
const { visibleInputDigest } = require('../backend/parked-approval-gate');
const { guidedDenyTool } = require('../backend/chat-stream-tool-approval');
const { REMOTE_LIMITS } = require('./remote-limits');
const { CONTENT_FIELDS } = require('../tools/sensitive-write-input');
const { remoteError } = require('./remote-errors');
const {
  isDesktopOnlyTool, assertToolAnswerable, usesDesktopOnlyFamily, assertNoDesktopOnlyFamily, COMMAND_TOOLS: COMMAND_TOOL_NAMES, FILE_TOOLS: FILE_TOOL_NAMES,
} = require('./remote-policy');

const ZEROS = '0'.repeat(64);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const PLAN_TOOL = 'exit_plan_mode';
const SUMMARY_MAX = 300;
const PREVIEW_MAX = 240;
const TITLE_MAX = 200;
const INBOX_MAX = 100;
const COUNT_CAP = 99;
// The hosted adapter refuses a plan feedback longer than this; the backend keeps the same 800.
const PLAN_FEEDBACK_MAX_CHARS = 800;
const PLAN_DECISIONS = Object.freeze({
  approve: Object.freeze({ approved: true, planDecision: 'approved' }),
  hold: Object.freeze({ approved: true, planDecision: 'accepted' }),
  // The hosted adapter takes a revise as approved:true with the `rejected` plan decision, exactly as
  // Desktop's "Keep planning" button sends it; the plan tool reads it as "not approved, keep planning".
  revise: Object.freeze({ approved: true, planDecision: 'rejected' }),
});
const GUIDANCE_LABEL = 'The person denied this tool call from their phone and asked you to do this instead:\n';

function cutChars(value, max) {
  const chars = Array.from(String(value == null ? '' : value));
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
}

function cutBytes(value, maxBytes) {
  let out = '';
  let bytes = 0;
  for (const char of String(value)) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

function sameDigest(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !SHA256_HEX.test(left) || !SHA256_HEX.test(right)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function safeInteger(value) {
  return Number.isSafeInteger(value) ? value : null;
}

// What the phone binds its answer to: the exact-approval hash the card was built
// from when the tool has one, else a digest of the visible input. A card whose
// exact text was too large to show is force-denied by the backend on approve,
// so it offers no Allow here either.
function liveDigest(pending) {
  const exact = pending?.exactApprovalSha256;
  if (typeof exact === 'string' && SHA256_HEX.test(exact)) return { digest: exact, allowable: true };
  try {
    const digest = visibleInputDigest(pending?.toolInput);
    if (!SHA256_HEX.test(digest)) return { digest: ZEROS, allowable: false };
    return { digest, allowable: !(pending?.exactApproval && pending.exactApproval.too_large === true) };
  } catch {
    return { digest: ZEROS, allowable: false };
  }
}

// A command or file card carries the exact text its digest binds, so the phone never allows over a
// cut summary or a short preview. `complete` is false when any field was cut or the text was too
// large to bind; then Allow is refused here and on the page, and the person answers on the PC.
const COMMAND_TOOLS = new Set(COMMAND_TOOL_NAMES);
const FILE_TOOLS = new Set(FILE_TOOL_NAMES);
const EXACT_FIELD_MAX = 8 * 1024;
const EXACT_FIELDS_MAX = 8;

// The counts a hidden change carries: bounded integers by name, nothing else.
function hiddenCounts(hidden) {
  const source = hidden && typeof hidden === 'object' ? hidden : {};
  const counts = { kind: source.kind === 'edit' ? 'edit' : 'write' };
  for (const name of ['lines', 'edits', 'removed_lines', 'added_lines']) {
    if (safeInteger(source[name]) !== null) counts[name] = source[name];
  }
  return counts;
}

function exactFacts(toolName, exact) {
  if (!COMMAND_TOOLS.has(toolName) && !FILE_TOOLS.has(toolName)) return null;
  if (!exact || exact.too_large === true || !Array.isArray(exact.fields)) return { fields: [], complete: false };
  // Nothing shown is never whole.
  let complete = exact.fields.length > 0 && exact.fields.length <= EXACT_FIELDS_MAX;
  // Row 214 Q7: a credential file's contents are hidden on the card, so they are not sent to a phone either.
  const sensitive = exact.sensitive === true;
  const fields = exact.fields.filter((field) => !sensitive || !CONTENT_FIELDS.includes(field?.name))
    .slice(0, EXACT_FIELDS_MAX).map((field) => {
      const text = String(field?.text ?? '');
      const cut = cutChars(text, EXACT_FIELD_MAX);
      if (cut.length !== text.length) complete = false;
      return { name: cutChars(String(field?.name || ''), 64), text: cut };
    });
  if (!fields.length) complete = false;
  return { fields, complete, ...(sensitive ? { sensitive: true, hidden: hiddenCounts(exact.hidden) } : {}) };
}

// R5.2 (security review): what a phone may allow is what it was shown whole. A command needs its
// whole exact text; a file change needs its whole diff or, without one, its whole exact text; any
// other tool needs a summary (or parked preview) that was not cut for the phone.
function shownWhole(toolName, exact, diff, textWhole = true) {
  if (COMMAND_TOOLS.has(toolName)) return Boolean(exact && exact.complete);
  if (FILE_TOOLS.has(toolName)) return Boolean((diff && !diff.truncated) || (exact && exact.complete));
  return textWhole === true;
}

function fits(value, max) {
  return Array.from(String(value == null ? '' : value)).length <= max;
}

// A file card shows one of the two: its diff when whole, else its exact text when whole, else the cut diff.
function fileView(toolName, diff, exact) {
  if (!FILE_TOOLS.has(toolName)) return { diff, exact };
  if (diff && !diff.truncated) return { diff, exact: null };
  if (exact && exact.complete) return { diff: null, exact };
  return { diff, exact };
}

function parkedDigest(row) {
  const sha = row?.exact_approval?.sha256;
  return typeof sha === 'string' && SHA256_HEX.test(sha) ? sha : null;
}

function createRemoteDecisionAdapter({
  backendService,
  sessionAccess,
  projectToolDiff = () => null,
  hostedDecisions,
  // Team conversations that wait for an answer (R4.1), appended after the personal items.
  getTeamInboxItems = async () => [],
} = {}) {
  if (!backendService) throw new TypeError('remote decisions need the backend service');
  if (!sessionAccess) throw new TypeError('remote decisions need session access');
  const hosted = hostedDecisions || createDecisionAdapter({ backend: backendService, exactApprovals: true });

  function pendingMap(name) {
    return backendService[name] instanceof Map ? backendService[name] : null;
  }

  // Only the named diff fields leave; the raw tool input never does.
  function diffFor(toolName, toolInput, sensitive = false) {
    let diff;
    try {
      diff = projectToolDiff(toolName, toolInput, { sensitive });
    } catch {
      return null;
    }
    if (!diff || typeof diff !== 'object') return null;
    return {
      path_label: cutChars(diff.path_label, 200),
      unified: typeof diff.unified === 'string' ? diff.unified : '',
      added: safeInteger(diff.added) ?? 0,
      removed: safeInteger(diff.removed) ?? 0,
      truncated: diff.truncated === true,
      ...(diff.sensitive === true ? { sensitive: true, hidden: hiddenCounts(diff.hidden) } : {}),
    };
  }

  // `deskOnly`: the chat has Computer Use or the browser switched on, so nothing is allowed from a phone.
  function liveApprovals(sessionId, deskOnly) {
    const map = pendingMap('pendingToolApprovals');
    if (!map) return [];
    const rows = [];
    for (const row of hosted.listApprovals(sessionId)) {
      const pending = map.get(row.approval_id);
      if (!pending || String(pending.callId || '') !== row.call_id) continue;
      const { digest, allowable } = liveDigest(pending);
      const { diff, exact } = fileView(row.tool_name, diffFor(row.tool_name, pending.toolInput, pending.exactApproval?.sensitive === true), exactFacts(row.tool_name, pending.exactApproval));
      rows.push({
        approval_id: row.approval_id,
        decision_revision: row.decision_revision,
        stream_id: row.stream_id,
        call_id: row.call_id,
        tool_name: row.tool_name,
        summary: cutChars(row.summary, SUMMARY_MAX),
        input_digest: digest,
        is_plan: row.tool_name === PLAN_TOOL,
        can_allow: allowable && !deskOnly && !isDesktopOnlyTool(row.tool_name)
          && shownWhole(row.tool_name, exact, diff, fits(pending.summary ?? row.summary, SUMMARY_MAX) && fits(row.summary, SUMMARY_MAX)),
        diff,
        ...(exact ? { exact } : {}),
      });
    }
    return rows;
  }

  function liveQuestions(sessionId) {
    return hosted.listQuestions(sessionId).map((row) => ({
      question_ref: row.question_ref,
      stream_id: row.stream_id,
      call_id: row.call_id,
      questions: row.questions,
    }));
  }

  function parkedView(row, deskOnly) {
    const sha = parkedDigest(row);
    const toolName = cutChars(row.tool_name, 128);
    const exact = exactFacts(toolName, row.exact_approval);
    return {
      parked_id: String(row.parked_id),
      call_id: String(row.call_id || ''),
      tool_name: toolName,
      preview: cutChars(row.preview, PREVIEW_MAX),
      input_digest: sha || ZEROS,
      can_allow: Boolean(sha) && !deskOnly && !isDesktopOnlyTool(toolName) && shownWhole(toolName, exact, null, fits(row.preview, PREVIEW_MAX)),
      parked_at: safeInteger(row.parked_at),
      expires_at: safeInteger(row.expires_at),
      trigger: typeof row.trigger === 'string' ? cutChars(row.trigger, 16) : null,
      ...(exact ? { exact } : {}),
    };
  }

  // Parked rows that still wait for an answer. A failed read shows none rather than breaking a list.
  function waitingParked(filter) {
    let listed;
    try {
      listed = typeof backendService.listParkedApprovals === 'function' ? backendService.listParkedApprovals(filter) : null;
    } catch {
      listed = null;
    }
    if (!listed || listed.ok !== true || !Array.isArray(listed.parked)) return [];
    return listed.parked.filter((row) => row && row.status === 'parked' && typeof row.parked_id === 'string');
  }

  function listPending(sessionId) {
    let summary;
    try {
      summary = sessionAccess.requireVisible(sessionId);
    } catch {
      return { approvals: [], questions: [], parked: [] };
    }
    const deskOnly = usesDesktopOnlyFamily(summary);
    return {
      approvals: liveApprovals(sessionId, deskOnly),
      questions: liveQuestions(sessionId),
      parked: waitingParked({ session_id: sessionId })
        .filter((row) => row.session_id === sessionId).map((row) => parkedView(row, deskOnly)),
    };
  }

  // Session ids that have at least one live card or question, so a long chat list is not walked per card.
  function sessionsWithLiveCards() {
    const ids = new Set();
    for (const name of ['pendingToolApprovals', 'pendingUserQuestions']) {
      for (const pending of pendingMap(name)?.values() || []) {
        if (typeof pending?.sessionId === 'string') ids.add(pending.sessionId);
      }
    }
    return ids;
  }

  // How many items wait, each capped at COUNT_CAP: over every visible chat, or (R5.2) over one chat
  // when `sessionId` is given. Counts only: no card, diff, exact text or stored step is built.
  function countPending(sessionId) {
    const only = typeof sessionId === 'string' && sessionId ? sessionId : '';
    const counts = { approvals: 0, questions: 0, parked: 0 };
    let visible;
    if (only) {
      if (!sessionAccess.isVisible(only)) return counts;
      visible = new Set([only]);
    } else {
      visible = new Set(sessionAccess.listVisible().map((summary) => summary.id));
    }
    const tally = (key, name, refField) => {
      for (const [ref, pending] of pendingMap(name)?.entries() || []) {
        if (counts[key] >= COUNT_CAP) return;
        if (visible.has(pending?.sessionId) && pending?.[refField] === ref) counts[key] += 1;
      }
    };
    tally('approvals', 'pendingToolApprovals', 'approvalId');
    tally('questions', 'pendingUserQuestions', 'questionRef');
    for (const row of waitingParked(only ? { session_id: only, exact: false } : { exact: false })) {
      if (counts.parked >= COUNT_CAP) break;
      if (visible.has(row.session_id)) counts.parked += 1;
    }
    return counts;
  }

  async function inboxList() {
    const visible = sessionAccess.listVisible();
    const titles = new Map(visible.map((summary) => [summary.id, cutChars(summary.title, TITLE_MAX)]));
    const deskOnly = new Set(visible.filter(usesDesktopOnlyFamily).map((summary) => summary.id));
    const live = sessionsWithLiveCards();
    const items = [];
    // Live cards are waiting now; visible chats come newest first.
    for (const summary of visible) {
      if (items.length >= INBOX_MAX) break;
      if (!live.has(summary.id)) continue;
      const base = { session_id: summary.id, session_title: titles.get(summary.id) };
      for (const row of liveApprovals(summary.id, deskOnly.has(summary.id))) items.push({ kind: 'approval', ...base, ...row });
      for (const row of liveQuestions(summary.id)) items.push({ kind: 'question', ...base, ...row });
    }
    const parked = waitingParked({})
      .filter((row) => titles.has(row.session_id))
      .map((row) => ({ kind: 'parked', session_id: row.session_id, session_title: titles.get(row.session_id), ...parkedView(row, deskOnly.has(row.session_id)) }))
      .sort((a, b) => (b.parked_at || 0) - (a.parked_at || 0));
    let team;
    try {
      team = await getTeamInboxItems();
    } catch {
      team = [];
    }
    return { items: [...items, ...parked, ...(Array.isArray(team) ? team : [])].slice(0, INBOX_MAX) };
  }

  function staleOrInvalid(reason) {
    if (reason === 'plan_decision_invalid') return remoteError('invalid_request', 'bad_plan_decision');
    return remoteError('stale_approval');
  }

  function guidanceText(value) {
    const cleaned = String(value || '').replace(/[^\P{Cc}\n\t]/gu, '').trim();
    const bounded = cutBytes(cleaned, REMOTE_LIMITS.GUIDANCE_MAX_BYTES).trim();
    return bounded ? `${GUIDANCE_LABEL}${bounded}` : '';
  }

  async function resolveApproval(actor, params) {
    const summary = sessionAccess.requireVisible(params.session_id);
    if (params.decision === 'approve_once' || params.decision === 'deny_guided') assertNoDesktopOnlyFamily(summary);
    const ids = {
      sessionId: params.session_id,
      streamId: params.stream_id,
      approvalId: params.approval_id,
      decisionRevision: params.decision_revision,
    };
    const peek = hosted.peekApproval(ids);
    if (!peek) throw remoteError('stale_approval');
    const pending = pendingMap('pendingToolApprovals')?.get(params.approval_id);
    if (!pending || peek.callId !== params.call_id || String(pending.callId || '') !== params.call_id) {
      throw remoteError('stale_approval');
    }
    const { digest, allowable } = liveDigest(pending);
    if (!sameDigest(digest, params.input_digest)) throw remoteError('stale_approval');
    const toolName = peek.toolName;
    if (toolName === PLAN_TOOL) throw remoteError('invalid_request', 'use_plan_decide');
    let outcome;
    if (params.decision === 'approve_once') {
      assertToolAnswerable(toolName);
      if (!allowable) throw remoteError('invalid_request', 'cannot_allow');
      const shown = fileView(toolName, diffFor(toolName, pending.toolInput, pending.exactApproval?.sensitive === true), exactFacts(toolName, pending.exactApproval));
      const listed = hosted.listApprovals(params.session_id).find((row) => row.approval_id === params.approval_id);
      const textWhole = fits(pending.summary ?? listed?.summary, SUMMARY_MAX) && fits(listed?.summary, SUMMARY_MAX);
      if (!shownWhole(toolName, shown.exact, shown.diff, textWhole)) throw remoteError('invalid_request', 'cannot_allow');
      outcome = hosted.resolveApproval({ ...ids, approved: true });
    } else if (params.decision === 'deny') {
      outcome = hosted.resolveApproval({ ...ids, approved: false });
    } else if (params.decision === 'deny_guided') {
      // A tool that does not take guidance (a message, a plan, a live page) gets a plain deny.
      const guidance = guidedDenyTool(toolName) ? guidanceText(params.guidance) : '';
      outcome = hosted.resolveApproval({ ...ids, approved: false, ...(guidance ? { guidance } : {}) });
    } else {
      throw remoteError('desktop_only', 'always_allow');
    }
    if (!outcome || outcome.ok !== true) throw staleOrInvalid(outcome?.reason);
    return { resolved: true, decision: params.decision };
  }

  async function decidePlan(actor, params) {
    sessionAccess.requireVisible(params.session_id);
    const ids = {
      sessionId: params.session_id,
      streamId: params.stream_id,
      approvalId: params.approval_id,
      decisionRevision: params.decision_revision,
    };
    const peek = hosted.peekApproval(ids);
    if (!peek) throw remoteError('stale_approval');
    if (peek.toolName !== PLAN_TOOL) throw remoteError('invalid_request', 'not_a_plan');
    const mapped = Object.prototype.hasOwnProperty.call(PLAN_DECISIONS, params.decision) ? PLAN_DECISIONS[params.decision] : null;
    if (!mapped) throw remoteError('desktop_only', 'run_mode');
    const feedback = params.decision === 'revise' ? cutChars(String(params.feedback || '').trim(), PLAN_FEEDBACK_MAX_CHARS) : '';
    const decision = { approved: mapped.approved, planDecision: mapped.planDecision, ...(feedback ? { feedback } : {}) };
    if (!hosted.planDecisionValid(peek.toolName, decision)) throw remoteError('invalid_request', 'bad_plan_decision');
    const outcome = hosted.resolveApproval({ ...ids, ...decision });
    if (!outcome || outcome.ok !== true) throw staleOrInvalid(outcome?.reason);
    return { resolved: true, decision: params.decision };
  }

  function questionRefusal(reason) {
    if (reason === 'question_answer_invalid') return remoteError('invalid_request', 'bad_answer');
    return remoteError('stale_approval');
  }

  async function answerQuestions(actor, params) {
    sessionAccess.requireVisible(params.session_id);
    const answers = params.answers.map((row) => ({
      question_id: row.question_id,
      answer: Array.isArray(row.answer) ? [...row.answer] : row.answer,
      ...(typeof row.other === 'string' ? { other: row.other } : {}),
    }));
    const outcome = hosted.answerQuestions({
      sessionId: params.session_id, streamId: params.stream_id, questionRef: params.question_ref, answers,
    });
    if (!outcome || outcome.ok !== true) throw questionRefusal(outcome?.reason);
    return { answered: true };
  }

  async function declineQuestions(actor, params) {
    sessionAccess.requireVisible(params.session_id);
    const outcome = hosted.declineQuestions({
      sessionId: params.session_id, streamId: params.stream_id, questionRef: params.question_ref,
    });
    if (!outcome || outcome.ok !== true) throw questionRefusal(outcome?.reason);
    return { declined: true };
  }

  function parkedRefusal(reason) {
    if (reason === 'not_found' || reason === 'stale') return remoteError('stale_approval');
    if (reason === 'invalid_request') return remoteError('invalid_request');
    return remoteError('not_reachable', 'parked_unavailable');
  }

  async function resolveParked(actor, params) {
    if (typeof backendService.listParkedApprovals !== 'function' || typeof backendService.answerParkedApproval !== 'function') {
      throw remoteError('not_reachable', 'parked_unavailable');
    }
    let listed;
    try {
      listed = await backendService.listParkedApprovals({});
    } catch {
      listed = null;
    }
    if (!listed || listed.ok !== true || !Array.isArray(listed.parked)) throw remoteError('not_reachable', 'parked_unavailable');
    const row = listed.parked.find((entry) => entry && entry.parked_id === params.parked_id);
    if (!row || !sessionAccess.isVisible(row.session_id)) throw remoteError('not_found');
    if (params.decision === 'approve_once' || params.decision === 'deny_guided') {
      assertNoDesktopOnlyFamily(sessionAccess.requireVisible(row.session_id));
    }
    if (row.status !== 'parked' || row.call_id !== params.call_id) throw remoteError('stale_approval');
    const sha = parkedDigest(row);
    if (!sameDigest(sha || ZEROS, params.input_digest)) throw remoteError('stale_approval');
    let decision;
    let guidance = '';
    if (params.decision === 'approve_once') {
      assertToolAnswerable(row.tool_name);
      // Without the exact text the owner would approve something they were not shown.
      if (!sha || !shownWhole(row.tool_name, exactFacts(row.tool_name, row.exact_approval), null, fits(row.preview, PREVIEW_MAX))) {
        throw remoteError('invalid_request', 'cannot_allow');
      }
      decision = 'approve';
    } else if (params.decision === 'deny') {
      decision = 'deny';
    } else if (params.decision === 'deny_guided') {
      // Row 229 R5.3: the turn resumes and is told what to do instead. A tool that takes no guidance gets a plain deny.
      decision = 'deny';
      guidance = guidedDenyTool(row.tool_name) ? guidanceText(params.guidance) : '';
    } else {
      throw remoteError('desktop_only', 'always_allow');
    }
    let answer;
    try {
      answer = await backendService.answerParkedApproval({ parked_id: row.parked_id, decision, ...(guidance ? { guidance } : {}) });
    } catch {
      throw remoteError('not_reachable', 'parked_unavailable');
    }
    if (!answer || answer.ok !== true) throw parkedRefusal(answer?.reason);
    return { resolved: true, decision: params.decision };
  }

  const handlers = Object.freeze({
    'inbox.list': inboxList,
    'approval.resolve': resolveApproval,
    'plan.decide': decidePlan,
    'questions.answer': answerQuestions,
    'questions.decline': declineQuestions,
    'parked.resolve': resolveParked,
  });

  return Object.freeze({ listPending, countPending, handlers });
}

module.exports = { createRemoteDecisionAdapter };
