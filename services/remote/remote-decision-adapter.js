'use strict';

// Live approvals, questions, plan decisions and parked approvals for Remote
// Control (row 229). A phone gives one-off answers: Allow once, Deny,
// Deny with guidance, an answer to a question, a plan decision that does not
// raise the chat to `auto`. Always allow, a plan built in Auto, and Allow on the
// card of a tool or chat that drives the PC need Full control and its check (row
// 277); the router or `authority.demand` has asked for them before anything settles.
//
// Every answer is bound to the card the phone was shown: the session, stream,
// approval id, call id, the hosted adapter's per-card revision and a digest of
// the exact input. If Desktop (or another phone) answered first, or the card
// changed, the answer is stale and nothing is settled. The hosted decision
// adapter (server/decision-adapter.js) owns the revision and the settle step,
// and the backend's approve/deny return false for a card already settled, so
// exactly one answer wins a race.
const { createDecisionAdapter } = require('../../server/decision-adapter');
const { guidedDenyTool } = require('../backend/chat-stream-tool-approval');
const { REMOTE_LIMITS } = require('./remote-limits');
const { remoteError } = require('./remote-errors');
const { isDesktopOnlyTool, usesDesktopOnlyFamily, activeTurnMayDrivePc, workMayDrivePc } = require('./remote-policy');
const { NO_AUTHORITY, PC_TOOLS, FULL_TOOL } = require('./remote-authority');
const { createApprovalText } = require('./remote-approval-text');
const {
  ZEROS, CARD_FIELDS_MAX, cutChars, sameDigest, safeInteger, liveDigest, parkedDigest, hiddenCounts, exactFacts, factsFrom, inputExact,
  shownWhole, fits, fileView, standingRule,
} = require('./remote-approval-cards');

const PLAN_TOOL = 'exit_plan_mode';
const SUMMARY_MAX = 300;
const PREVIEW_MAX = 240;
const REASON_MAX = 500;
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
  // Full control only: the plan tool itself moves the chat to Auto on this word.
  approve_auto: Object.freeze({ approved: true, planDecision: 'approved_auto' }),
});
const GUIDANCE_LABEL = 'The person denied this tool call from their phone and asked you to do this instead:\n';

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
  const texts = createApprovalText();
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

  // What a live card shows and how an answer to it is bound. A tool with no exact text of its own, and a plan, shows a
  // phone with Full control its arguments: the one-line summary often names only the tool.
  function readLive(pending, row, full) {
    const { toolName, summary } = row;
    const { digest, allowable } = liveDigest(pending);
    const { diff, exact } = fileView(toolName, diffFor(toolName, pending.toolInput, pending.exactApproval?.sensitive === true), exactFacts(toolName, pending.exactApproval));
    const textWhole = fits(pending.summary ?? summary, SUMMARY_MAX) && fits(summary, SUMMARY_MAX);
    if (full && !exact && !diff) {
      const source = inputExact(pending);
      const facts = factsFrom(source, CARD_FIELDS_MAX);
      return { digest, allowable, diff, exact: facts, whole: facts.complete, source };
    }
    return {
      digest, allowable, diff, exact, whole: shownWhole(toolName, exact, diff, textWhole),
      source: Array.isArray(pending.exactApproval?.fields) && pending.exactApproval.too_large !== true ? pending.exactApproval : null,
    };
  }

  // `deskOnly`: the chat has Computer Use or the browser switched on, so only a phone with Full control allows there.
  function liveApprovals(sessionId, deskOnly, full = false) {
    const map = pendingMap('pendingToolApprovals');
    if (!map) return [];
    const rows = [];
    for (const row of hosted.listApprovals(sessionId)) {
      const pending = map.get(row.approval_id);
      if (!pending || String(pending.callId || '') !== row.call_id) continue;
      const { digest, allowable, diff, exact, whole, source } = readLive(pending, { toolName: row.tool_name, summary: row.summary }, full);
      const open = allowable && (full || (!deskOnly && !isDesktopOnlyTool(row.tool_name)));
      const always = full && open && row.tool_name !== PLAN_TOOL ? standingRule(pending) : null;
      rows.push({
        approval_id: row.approval_id,
        decision_revision: row.decision_revision,
        stream_id: row.stream_id,
        call_id: row.call_id,
        tool_name: row.tool_name,
        summary: cutChars(row.summary, SUMMARY_MAX),
        input_digest: digest,
        is_plan: row.tool_name === PLAN_TOOL,
        can_allow: open && whole,
        ...(full && open && !whole && source ? { show_all: true } : {}),
        ...(always ? { always } : {}),
        ...(full && pending.reason ? { reason: cutChars(pending.reason, REASON_MAX) } : {}),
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

  function parkedView(row, deskOnly, full = false) {
    const sha = parkedDigest(row);
    const toolName = cutChars(row.tool_name, 128);
    const exact = exactFacts(toolName, row.exact_approval);
    const open = Boolean(sha) && (full || (!deskOnly && !isDesktopOnlyTool(toolName)));
    const whole = shownWhole(toolName, exact, null, fits(row.preview, PREVIEW_MAX));
    return {
      parked_id: String(row.parked_id),
      call_id: String(row.call_id || ''),
      tool_name: toolName,
      preview: cutChars(row.preview, PREVIEW_MAX),
      input_digest: sha || ZEROS,
      can_allow: open && whole,
      ...(full && open && !whole ? { show_all: true } : {}),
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

  // `full`: the phone that asks has Full control, so its cards say what it may answer.
  function listPending(sessionId, { full = false } = {}) {
    let summary;
    try {
      summary = sessionAccess.requireVisible(sessionId);
    } catch {
      return { approvals: [], questions: [], parked: [] };
    }
    const deskOnly = usesDesktopOnlyFamily(summary);
    const liveDeskOnly = deskOnly || activeTurnMayDrivePc(backendService, sessionId);
    return {
      approvals: liveApprovals(sessionId, liveDeskOnly, full),
      questions: liveQuestions(sessionId),
      parked: waitingParked({ session_id: sessionId })
        .filter((row) => row.session_id === sessionId).map((row) => parkedView(row, deskOnly || workMayDrivePc(backendService, row.work_id), full)),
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

  async function inboxList(_actor, _params, { authority = NO_AUTHORITY } = {}) {
    const full = authority.isFull();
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
      const liveDeskOnly = deskOnly.has(summary.id) || activeTurnMayDrivePc(backendService, summary.id);
      for (const row of liveApprovals(summary.id, liveDeskOnly, full)) items.push({ kind: 'approval', ...base, ...row });
      for (const row of liveQuestions(summary.id)) items.push({ kind: 'question', ...base, ...row });
    }
    const parked = waitingParked({})
      .filter((row) => titles.has(row.session_id))
      .map((row) => ({ kind: 'parked', session_id: row.session_id, session_title: titles.get(row.session_id), ...parkedView(row, deskOnly.has(row.session_id) || workMayDrivePc(backendService, row.work_id), full) }))
      .sort((a, b) => (b.parked_at || 0) - (a.parked_at || 0));
    let team;
    try {
      team = await getTeamInboxItems();
    } catch {
      team = [];
    }
    // A chat may have been locked down while the teams were asked.
    const personal = [...items, ...parked].filter((item) => sessionAccess.isVisible(item.session_id));
    return { items: [...personal, ...(Array.isArray(team) ? team : [])].slice(0, INBOX_MAX) };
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

  // An answer that moves a turn on in a chat whose turns may drive this PC, or that allows a tool which does: only with
  // Full control and its check. Any other phone hears what it heard before Full control existed.
  function demandFor(authority, summary, toolName, decision, { turnDrivesPc = false } = {}) {
    if (decision === 'deny') return;
    if (usesDesktopOnlyFamily(summary) || turnDrivesPc) authority.demand(PC_TOOLS, summary.id);
    if (decision !== 'deny_guided' && isDesktopOnlyTool(toolName)) authority.demand(FULL_TOOL);
  }

  // The live card these ids and this digest name, or a stale refusal.
  function requireLive(params) {
    const ids = {
      sessionId: params.session_id,
      streamId: params.stream_id,
      approvalId: params.approval_id,
      decisionRevision: params.decision_revision,
    };
    const peek = hosted.peekApproval(ids);
    const pending = peek ? pendingMap('pendingToolApprovals')?.get(params.approval_id) : null;
    if (!pending || peek.callId !== params.call_id || String(pending.callId || '') !== params.call_id
      || !sameDigest(liveDigest(pending).digest, params.input_digest)) throw remoteError('stale_approval');
    return { ids, pending, toolName: peek.toolName };
  }

  function readFor(params, live, authority) {
    const listed = hosted.listApprovals(params.session_id).find((row) => row.approval_id === params.approval_id);
    return readLive(live.pending, { toolName: live.toolName, summary: listed?.summary }, authority.isFull());
  }

  function assertShown(actor, card, shown, authority) {
    if (shown.whole || (authority.isFull() && texts.wasRead(actor, card, shown.digest))) return;
    throw remoteError('invalid_request', 'cannot_allow');
  }

  // Allow once, or with Desktop's own "Always allow" for the same card. Nothing awaits between the checks and the answer.
  function allowLive(actor, params, live, authority) {
    const shown = readFor(params, live, authority);
    if (!shown.allowable) throw remoteError('invalid_request', 'cannot_allow');
    assertShown(actor, params.approval_id, shown, authority);
    if (params.decision !== 'always_allow') return hosted.resolveApproval({ ...live.ids, approved: true });
    if (!standingRule(live.pending)) throw remoteError('invalid_request', 'cannot_always');
    return { ok: backendService.approveToolCall(params.approval_id, { decision: 'approved', alwaysAllow: true }) === true };
  }

  async function resolveApproval(actor, params, { authority = NO_AUTHORITY } = {}) {
    const summary = sessionAccess.requireVisible(params.session_id);
    const live = requireLive(params);
    if (live.toolName === PLAN_TOOL) throw remoteError('invalid_request', 'use_plan_decide');
    demandFor(authority, summary, live.toolName, params.decision, { turnDrivesPc: activeTurnMayDrivePc(backendService, summary.id) });
    let outcome;
    if (params.decision === 'approve_once' || (params.decision === 'always_allow' && authority.isFull())) {
      outcome = allowLive(actor, params, live, authority);
    } else if (params.decision === 'deny') {
      outcome = hosted.resolveApproval({ ...live.ids, approved: false });
    } else if (params.decision === 'deny_guided') {
      // A tool that does not take guidance (a message, a plan, a live page) gets a plain deny.
      const guidance = guidedDenyTool(live.toolName) ? guidanceText(params.guidance) : '';
      outcome = hosted.resolveApproval({ ...live.ids, approved: false, ...(guidance ? { guidance } : {}) });
    } else {
      throw remoteError('desktop_only', 'always_allow');
    }
    if (!outcome || outcome.ok !== true) throw staleOrInvalid(outcome?.reason);
    return { resolved: true, decision: params.decision };
  }

  // Show all: one part of a card's whole text. What was sent is noted, so Allow opens after the last part.
  async function approvalText(actor, params, { authority = NO_AUTHORITY } = {}) {
    sessionAccess.requireVisible(params.session_id);
    const live = requireLive(params);
    const { digest, allowable, source } = readFor(params, live, authority);
    if (!allowable || !source) throw remoteError('invalid_request', 'cannot_allow');
    return texts.read(actor, { card: params.approval_id, digest, exact: source, part: params.part });
  }

  async function parkedText(actor, params) {
    const row = await requireParked(params);
    // A request with no bound text, or one too long to bind, has nothing to show (JB-516).
    const digest = parkedDigest(row);
    if (!digest || !Array.isArray(row.exact_approval.fields) || row.exact_approval.too_large === true) throw remoteError('invalid_request', 'cannot_allow');
    return texts.read(actor, { card: row.parked_id, digest, exact: row.exact_approval, part: params.part });
  }

  async function decidePlan(actor, params, { authority = NO_AUTHORITY } = {}) {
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
    if (!mapped || (params.decision === 'approve_auto' && !authority.isFull())) throw remoteError('desktop_only', 'run_mode');
    // The hosted adapter serves other hosts, which never raise a chat to Auto, so this one answer goes to the backend itself.
    if (params.decision === 'approve_auto') {
      // As for any Allow: only the plan this phone was shown whole.
      const pending = pendingMap('pendingToolApprovals')?.get(params.approval_id);
      const shown = readLive(pending, { toolName: PLAN_TOOL, summary: '' }, true);
      if (!sameDigest(shown.digest, params.input_digest)) throw remoteError('stale_approval');
      assertShown(actor, params.approval_id, shown, authority);
      if (backendService.approveToolCall(params.approval_id, { decision: mapped.planDecision }) !== true) throw remoteError('stale_approval');
      return { resolved: true, decision: params.decision };
    }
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

  // The stored request these ids and this digest name, still waiting in a chat this phone may see.
  async function requireParked(params) {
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
    if (row.status !== 'parked' || row.call_id !== params.call_id || !sameDigest(parkedDigest(row) || ZEROS, params.input_digest)) {
      throw remoteError('stale_approval');
    }
    return row;
  }

  // As on Desktop, a stored request offers no Always allow.
  async function resolveParked(actor, params, { authority = NO_AUTHORITY } = {}) {
    const row = await requireParked(params);
    const hasRuntime = typeof backendService?.sessionRuntime?.store?.get === 'function';
    demandFor(authority, sessionAccess.requireVisible(row.session_id), row.tool_name, params.decision, {
      turnDrivesPc: workMayDrivePc(backendService, row.work_id, { failClosed: hasRuntime }),
    });
    let decision = 'deny';
    let guidance = '';
    if (params.decision === 'approve_once') {
      // Without the exact text the owner would approve something they were not shown.
      const whole = shownWhole(row.tool_name, exactFacts(row.tool_name, row.exact_approval), null, fits(row.preview, PREVIEW_MAX));
      const digest = parkedDigest(row);
      if (!digest) throw remoteError('invalid_request', 'cannot_allow');
      assertShown(actor, row.parked_id, { whole, digest }, authority);
      decision = 'approve';
    } else if (params.decision === 'deny_guided') {
      // Row 229 R5.3: the turn resumes and is told what to do instead. A tool that takes no guidance gets a plain deny.
      guidance = guidedDenyTool(row.tool_name) ? guidanceText(params.guidance) : '';
    } else if (params.decision !== 'deny') {
      // Desktop offers no standing rule on a stored request either.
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
    'approval.text': approvalText,
    'parked.text': parkedText,
    'plan.decide': decidePlan,
    'questions.answer': answerQuestions,
    'questions.decline': declineQuestions,
    'parked.resolve': resolveParked,
  });

  return Object.freeze({ listPending, countPending, handlers });
}

module.exports = { createRemoteDecisionAdapter };
