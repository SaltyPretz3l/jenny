'use strict';

const { summarizeToolPayload } = require('./backend-service-utils');
const { buildToolUseMessageId } = require('./tool-message-id');
const {
  resolveApprovalCallId, sanitizeApprovalReason, sanitizeApprovalPolicyPresentation,
  buildPersistedToolInputSnapshot, sanitizeToolSummary, buildScopedApprovalId,
  makeNoteTurnEvent, buildToolCallPayload, buildApprovalCanonicalEvent, approvalStateFromAbortSignal,
  approvalTerminalOutput,
  sessionMessageApprovalFields,
  browserApprovalFields,
  findToolMessageId,
  peekToolLookupMessages,
} = require('./chat-stream-tool-payload-utils');
const planDocuments = require('./plan-document-events');
const { computerApprovalFields } = require('./computer-use-chat-fields');
const { TOOL_APPROVAL_ADAPTERS } = require('./chat-stream-tool-approval-adapters');
const { appControlCardStep, hasCardStep } = require('./app-control-card-refusals');
const { actionRuleAsks, actionRuleDenial } = require('./action-rule-gate');
const { FULL_AUTO_SCOPE, fullAutoApproves } = require('./full-auto-gate');
const { TEAM_RULE_SCOPE, noteTeamRuleUse, teamRuleApproves } = require('./team-rule-gate');
const {
  ROUND_SCOPE, noteRoundAllowed, roundApprovalEventFields, roundGrantApproves, roundOfferFor,
} = require('./round-approval-gate');
const {
  CHAT_ALWAYS_ALLOW_SCOPE, CHAT_PYTHON_SCOPE, chatPythonGrantApproves, chatPythonGrantEligible, isPythonRequest,
} = require('./chat-python-grant-gate');
const {
  PARKED_GRANT_SCOPE, applicationTurnForStream, cardMayPark, guidedDenyTool, immediateParkTrigger, parkGraceMs, takeParkedGrant,
  visibleInputDigest,
} = require('./parked-approval-gate');
const { parkToolApproval } = require('./parked-approval-service');
const {
  HELPER_EDIT_SCOPE, helperCardNote, helperDenyGuidance, helperEditApproves, helperParksNow, noteHelperAllowed,
} = require('./helper-approval-gate');
const { RULE_DENIED_MESSAGE } = require('../primary-action-rules');
const { MID_TOOL_CONSENT_TOOLS } = require('../tools/mid-tool-consent');
const { NEVER_PERSIST_ALWAYS_ALLOW } = require('../tools/tool-permission-store');
const {
  EXACT_APPROVAL_FIELDS, buildExactApprovalPresentation, commandAlwaysAllowScope, exactInputStillShown,
} = require('./chat-stream-exact-approval');
const { buildSensitiveWriteMeta, hideSensitiveWriteInput } = require('../tools/sensitive-write-input');
const { getTrustedExecutionBinding } = require('./session-execution-authority');
const { turnView } = require('./turn-stack-slot');
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
const UNATTENDED_PAUSE_APPROVAL_TIMEOUT_MS = 4 * 60 * 60 * 1000;
// Python's own 600 s wait for this card starts before this side's timer, so a card that may wait is stored this
// long ahead of the window's end; at exactly 10 minutes Python had already ended the turn as timed out.
const PARK_AHEAD_OF_TIMEOUT_MS = 30 * 1000;
const _setTimeout = setTimeout;
const _clearTimeout = clearTimeout;
// Only a tool's own consent executes it. A plan decision token (`accepted`,
// `rejected`) consents to a plan, never to another tool; a message send is
// consented only by an explicit `approved` (so is a browser step and a computer grant); `exit_plan_mode` takes any plan
// decision (resolvePlanApprovalState already fails unknown tokens closed).
const EXECUTING_APPROVAL_STATES = new Set(['approved', 'approved_auto']);
function approvalExecutes(toolName, state) {
  if (toolName === 'session_message' || toolName === 'browser' || toolName === 'computer') return state === 'approved';
  if (toolName === 'exit_plan_mode') return state !== 'denied';
  return EXECUTING_APPROVAL_STATES.has(state);
}

// Row 87 D6 (Q2, owner pick C1): a primary-chat message card to one of its own linked chats offers the button
// "Always allow for chats Jenny started" while rules are on. Only the user's answer can take the offer (`remember`); the model never sets it.
function linkedChildrenOffer(service, sessionId, turnId, messageFields) {
  try {
    const controls = service?.primaryChatControls;
    const destinationId = messageFields.session_message_approval?.destination?.session_id;
    if (!destinationId || controls?.actionRulesEnabled?.() !== true || controls.isPrimary?.(sessionId) !== true) return '';
    const parent = service.sessionStore?.getSessionSummary?.(destinationId)?.spawned_from?.parent_session_id;
    if (parent !== sessionId) return '';
    // A deny or ask rule already covering this chat outranks a new allow, so the button would change nothing.
    const covering = service.primaryActionRules?.match?.({ action: 'message', sessionId, turnId, target: { session_id: destinationId } });
    return covering && covering.effect !== 'allow' ? '' : 'linked_children';
  } catch (_error) {
    return '';
  }
}

// Nobody was asked, so this is not the user's Deny: the sidecar gives `feedback` to the model as the
// call's result and the turn goes on. The row is already written; the call never runs.
// The stored row says the same as the sidecar's envelope (_app_refusal_outcome_fields, tool_call_settlement.py).
const APP_REFUSED_METADATA = Object.freeze({
  app_refused: true, effects: 'none', failure_class: 'precondition_unmet',
  remediation: 'The app refused this; nobody denied it. Act on the reason below, and call again '
    + 'only with a request that reason allows.',
});
const SWITCHED_OFF_MESSAGE = 'Not run: the user switched this tool off for this chat after the turn started. Carry on without it.';
const appRefused = (feedback) => ({ approved: false, decision: 'app_refused', feedback });
// Row 223 Phase 5: a team member's Deny with guidance (backend-chat-stream.js denyToolCall). The row records the Deny; the
// guidance, labelled by the host with who wrote it, is the call's result and the turn goes on, as for appRefused. A tool
// whose answer is its own consent (a message, a plan, a mid-tool consent) takes a plain Deny (guidedDenyTool, in the gate).
const GUIDED_DENY_SCOPE = 'guided';

// Precedence-ordered automatic approval/guided-deny resolvers (row 235 W3.3).
// The first resolver that returns a non-null decision wins and answers without showing a card.
const AUTO_ANSWER_RESOLVERS = Object.freeze([
  // Row 229 R5.3: stored Deny with guidance beats every automatic Allow below.
  (ctx) => (ctx.parkedGuidance ? { kind: 'guided_deny', guidance: ctx.parkedGuidance } : null),
  // Row 111: Full auto answers without a card using the same settlement as Allow once.
  (ctx) => (fullAutoApproves(ctx.service, {
    toolName: ctx.toolName,
    sessionId: ctx.sessionId,
    executionAuthority: ctx.executionAuthority,
  }) ? { kind: 'approve', scope: FULL_AUTO_SCOPE } : null),
  // Slice 3-12 (E66): on a team host, a project admin's rule answers write_file / edit_file.
  (ctx) => {
    const teamRule = teamRuleApproves(ctx.service, {
      toolName: ctx.toolName,
      sessionId: ctx.sessionId,
      input: ctx.rawToolInput,
      oneOffOnly: ctx.oneOffOnly,
      executionAuthority: ctx.executionAuthority,
    });
    return teamRule !== null ? { kind: 'approve', scope: TEAM_RULE_SCOPE, teamRule } : null;
  },
  // D10 (row 166): the next edit of a round the user allowed on its first card.
  (ctx) => (ctx.roundGranted ? { kind: 'approve', scope: ROUND_SCOPE } : null),
  // D1: a Python call in a chat whose person pressed "Always for this chat" on an earlier Python card.
  (ctx) => (ctx.chatGrantable && chatPythonGrantApproves(ctx.service, {
    toolName: ctx.toolName,
    input: ctx.input,
    sessionId: ctx.sessionId,
    executionAuthority: ctx.executionAuthority,
    oneOffOnly: ctx.oneOffOnly,
    controller: ctx.controller,
  }) ? { kind: 'approve', scope: CHAT_PYTHON_SCOPE } : null),
  // Row 257 Wave 4: a later file edit of a helper the owner already let edit.
  (ctx) => (helperEditApproves(ctx.service, ctx) ? { kind: 'approve', scope: HELPER_EDIT_SCOPE } : null),
  // Row 186: parked Allow grant is last in precedence.
  (ctx) => (ctx.parkedGrant ? { kind: 'approve', scope: PARKED_GRANT_SCOPE } : null),
]);

// Row 244: a card the owner's own hook asked for takes only the owner's stored answer to this exact call. Full auto,
// a rule and an earlier Allow would each skip the guard. The same for a call an "Ask before" rule covers (row 252), and for
// a message the owner's own rule asks about (row 87).
const OWNER_ANSWER_RESOLVERS = Object.freeze([AUTO_ANSWER_RESOLVERS[0], AUTO_ANSWER_RESOLVERS[AUTO_ANSWER_RESOLVERS.length - 1]]);

function resolveAutoAnswer(ctx) {
  const hookAsked = ctx.service?.projectHookEvents?.tools?.claimCard(ctx.sessionId, ctx.callId) === true;
  for (const resolver of hookAsked || ctx.freshAsk ? OWNER_ANSWER_RESOLVERS : AUTO_ANSWER_RESOLVERS) {
    const decision = resolver(ctx);
    if (decision !== null) return decision;
  }
  return null;
}

async function waitForApproval(service, streamId, sessionId, requestId, params, controller,
  turnEventCollector, executionAuthority, persistTerminalApprovalResult) {
  const toolName = String(params.tool_name || '').trim();
  const callId = resolveApprovalCallId(toolName, params.tool_call_id);
  const approvalId = buildScopedApprovalId({ sessionId, streamId, callId });
  // A second request for a live approval id never replaces the first waiter: the duplicate is denied and the
  // original keeps its resolve. Asked before anything is spent, so the original keeps its grants too (JB-689).
  const isDuplicate = () => {
    if (!service.pendingToolApprovals.has(approvalId)) return false;
    service?._emitServiceLog?.('WARN', 'chat.tool_approval_duplicate_denied', {
      approvalId, sessionId, streamId, callId, toolName,
    });
    return true;
  };
  if (isDuplicate()) return false;
  const policyDecisionId = String(
    params.policy_decision_id || params.policyDecisionId || ''
  ).trim();
  const askedReason = controller.unattendedPauseRequested === true
    ? 'Auto paused after keyboard or mouse inactivity. ' + sanitizeApprovalReason(params.reason)
    : sanitizeApprovalReason(params.reason);
  const adapter = Object.hasOwn(TOOL_APPROVAL_ADAPTERS, toolName) ? TOOL_APPROVAL_ADAPTERS[toolName] : null;
  const presentation = sanitizeApprovalPolicyPresentation(params);
  const policyScope = adapter?.policyScope || presentation.policyScope;
  const { policyConsequence } = presentation;
  const input = params.tool_input && typeof params.tool_input === 'object' ? params.tool_input : {};
  // Row 186: the owner's stored Allow for this exact call. Read once and spent here, before any refusal
  // below, so a request that is refused or answered another way leaves no grant behind. Row 229 R5.3: the stored
  // answer may instead be a Deny with guidance, which no automatic Allow below overrides.
  const parkedAnswer = takeParkedGrant(service, { streamId, sessionId, callId, toolName, input });
  const parkedGrant = parkedAnswer?.approved === true;
  const parkedGuidance = parkedAnswer && parkedAnswer.approved === false && guidedDenyTool(toolName) ? parkedAnswer.guidance : '';
  const commandScope = commandAlwaysAllowScope(toolName, input);
  // A tool whose Always the store refuses (rows 88 / 85 / 94) is approved once, and so is a chained command (row 103).
  // Row 252: nor is one an "Ask before" rule covers, since that rule outranks any Always.
  const freshAsk = service.sessionExecutionAuthority?.needsFreshApproval?.(executionAuthority, toolName, input) === true;
  const askedOnce = freshAsk || adapter?.oneOffOnly === true || hasCardStep(toolName) || NEVER_PERSIST_ALWAYS_ALLOW.has(toolName)
    || params.one_off_only === true || commandScope?.kind === 'none';
  // D1 (session review 2026-11-17): Python's Always is a grant for this chat. Where that grant cannot apply
  // (team host, paranoid mode), the card offers Allow once only: it never offers an Always nothing honours.
  const pythonCall = isPythonRequest(toolName, input);
  const chatGrantable = pythonCall && chatPythonGrantEligible(service, { toolName, input, oneOffOnly: askedOnce });
  const oneOffOnly = askedOnce || (pythonCall && !chatGrantable);
  const alwaysAllowScope = commandScope || (chatGrantable ? CHAT_ALWAYS_ALLOW_SCOPE : null);
  // Row 214 Q7: a write of a credential file (a link to one inside the project included) shows and stores no contents.
  const sensitiveOptions = { rootPath: getTrustedExecutionBinding(executionAuthority)?.authority?.root_path || null };
  const exactApproval = buildExactApprovalPresentation(toolName, input, sensitiveOptions);
  const sensitiveWrite = buildSensitiveWriteMeta(input, exactApproval, visibleInputDigest);
  const persistedInputSnapshot = buildPersistedToolInputSnapshot(exactApproval?.sensitive ? hideSensitiveWriteInput(input) : input, sensitiveOptions);
  const exactApprovalSha256 = exactApproval?.sha256 || '';
  // D10: read once for every request of the stream, so a request that is not the next call of an allowed round
  // ends that round. The answer is used only after every refusal below has had its say.
  const roundGranted = roundGrantApproves(service, controller, { toolName, callId, oneOffOnly, exactApprovalSha256 });
  // Live events only: the card and the Input panel read the exact arguments; nothing persisted does.
  const liveInput = exactApprovalSha256
    ? { ...persistedInputSnapshot.input, ...Object.fromEntries(exactApproval.fields.map(({ name }) => [name, input[name]])) }
    : persistedInputSnapshot.input;
  const exactApprovalFields = exactApproval ? { exact_approval: exactApproval } : {};
  const summary = sanitizeToolSummary(summarizeToolPayload(toolName, input));
  const toolUseMessageId = buildToolUseMessageId(streamId, callId);
  const noteTurnEvent = makeNoteTurnEvent(turnEventCollector, streamId);
  const planApproval = planDocuments.preparePlanApproval({ toolName, service, sessionId, streamId, callId, input, approvalId, turnEventCollector });
  // The sidecar's `tool_call_requested` may already have written this call's
  // tool_use row; the pending state updates that row instead of appending a twin.
  const existingToolUseId = findToolMessageId(peekToolLookupMessages(service, sessionId), {
    kind: 'tool_use', callId, streamId, fallbackId: toolUseMessageId,
  });
  const rowMessageId = existingToolUseId || toolUseMessageId;
  // A refusal before any card still names its call, or the sidecar's approval events project as orphans.
  const noteRefusedToolUse = () => noteTurnEvent('tool_use', () => ({
    primary_message_id: rowMessageId, source_message_ids: [rowMessageId], tool_call_id: callId, status: 'denied',
    payload: { tool_name: toolName, input: persistedInputSnapshot.input, summary, parent_stream_id: streamId },
  }));
  // Row 87: a user's deny rule refuses a Jenny-chat stop, settings change or scheduled-check change before any card.
  if (actionRuleDenial(service, { toolName, sessionId, turnId: turnEventCollector?.turnId || streamId, input })) {
    noteRefusedToolUse();
    persistTerminalApprovalResult({
      service, sessionId, streamId, callId, toolName, summary, model: turnView(service, streamId).currentModel, approvalState: 'denied',
      inputSnapshot: persistedInputSnapshot, policyDecisionId, turnEventCollector, output: RULE_DENIED_MESSAGE,
      metadata: { rule_denied: true }, turnContinues: true,
    });
    return appRefused(RULE_DENIED_MESSAGE);
  }
  // Row 94 P2 / P4: a project, export or terminal command its port refuses ends here with its reason, before any card.
  // So does a tool switched off mid-turn: Allow could not run it.
  const switchedOff = service.sessionExecutionAuthority?.isToolSwitchedOff?.(executionAuthority, toolName) === true;
  const cardStep = !switchedOff && hasCardStep(toolName) ? await appControlCardStep(service, toolName, sessionId, callId, input) : null;
  const projectRefusal = switchedOff ? SWITCHED_OFF_MESSAGE : adapter?.checkRefusal
    ? await adapter.checkRefusal(service, sessionId, callId, input)
    : cardStep?.refusal || null;
  // The export's file name or the terminal's folder joins the reason, so the card names where the result lands.
  const cardNote = cardStep?.cardNote || helperCardNote(service, { toolName, sessionId, executionAuthority });
  const reason = cardNote ? `${askedReason} ${sanitizeApprovalReason(cardNote)}`.trim() : askedReason;
  if (projectRefusal) {
    noteRefusedToolUse();
    persistTerminalApprovalResult({
      service, sessionId, streamId, callId, toolName, summary, model: turnView(service, streamId).currentModel, approvalState: 'denied',
      inputSnapshot: persistedInputSnapshot, policyDecisionId, turnEventCollector, output: projectRefusal,
      metadata: APP_REFUSED_METADATA, turnContinues: true,
    });
    return appRefused(projectRefusal);
  }
  const messageFields = { ...sessionMessageApprovalFields(params), ...browserApprovalFields(params), ...computerApprovalFields(params) };
  // Only adapters with prepareFields await here (every other approval registers synchronously); read
  // before the duplicate check below, which stays synchronous with the waiter's registration.
  const stopFields = adapter?.prepareFields ? await adapter.prepareFields(service, sessionId, callId, input) : {};
  // Missing exact-content presentation must fail closed; never ask over a clipped preview.
  if (adapter?.requiredMessageField && !messageFields[adapter.requiredMessageField]) {
    noteRefusedToolUse();
    persistTerminalApprovalResult({
      service, sessionId, streamId, callId, toolName, summary, model: turnView(service, streamId).currentModel, approvalState: 'denied',
      inputSnapshot: persistedInputSnapshot, policyDecisionId, turnEventCollector, output: approvalTerminalOutput(toolName, 'not_shown'),
    });
    return false;
  }
  const rememberOffer = toolName === 'session_message' ? linkedChildrenOffer(service, sessionId, turnEventCollector?.turnId || streamId, messageFields) : '';

  if (planDocuments.denyUnrenderablePlan(planApproval, persistTerminalApprovalResult, {
    service, sessionId, streamId, callId, toolName, summary, model: turnView(service, streamId).currentModel,
    inputSnapshot: persistedInputSnapshot, policyDecisionId, turnEventCollector,
  })) return false;
  if (isDuplicate()) return false; // one that came while this one waited above
  const autoAnswer = resolveAutoAnswer({
    service, toolName, sessionId, callId, input, rawToolInput: params.tool_input,
    oneOffOnly, executionAuthority, controller, roundGranted, chatGrantable, parkedGrant, parkedGuidance,
    streamId, sensitive: Boolean(sensitiveWrite),
    freshAsk: freshAsk || actionRuleAsks(service, { toolName, sessionId, turnId: turnEventCollector?.turnId || streamId, input }),
  });
  const teamRule = autoAnswer?.teamRule || null;
  const answeredByRound = autoAnswer?.scope === ROUND_SCOPE;
  const answeredWithoutCard = autoAnswer !== null;
  // What this card may offer with its own call: the round's later edits, each shown whole.
  const roundOffer = answeredWithoutCard ? []
    : roundOfferFor(service, { toolName, callId, params, oneOffOnly, exactApproval, sensitiveOptions });

  const pendingToolCall = buildToolCallPayload({
    callId,
    approvalId, policyDecisionId, reason, policyScope, policyConsequence, oneOffOnly,
    toolName,
    input,
    inputSnapshot: persistedInputSnapshot,
    summary,
    status: 'pending_approval',
    approvalState: 'pending',
    streamId,
    sensitiveWrite,
  });
  if (existingToolUseId) {
    service.sessionStore.updateMessage(sessionId, existingToolUseId, { tool_call: pendingToolCall });
  } else {
    service.sessionStore.appendMessage(sessionId, {
      turn_id: turnEventCollector?.turnId || streamId,
      id: toolUseMessageId,
      role: 'assistant',
      kind: 'tool_use',
      content: summary,
      tool_call: pendingToolCall,
      finalizedAt: new Date().toISOString(),
      timestamp: new Date().toISOString(),
      model_used: turnView(service, streamId).currentModel,
    }, { updatePreview: false });
  }

  if (!answeredWithoutCard) service.emit('chat-stream', {
    type: 'tool_use',
    streamId,
    turnId: turnEventCollector?.turnId || streamId,
    sessionId,
    model: turnView(service, streamId).currentModel,
    callId,
    approvalId,
    ...(policyDecisionId ? { policyDecisionId } : {}),
    ...(reason ? { reason } : {}),
    ...(policyScope ? { policyScope } : {}),
    ...(policyConsequence ? { policyConsequence } : {}),
    ...(oneOffOnly ? { oneOffOnly: true } : {}),
    toolName,
    input: liveInput,
    summary,
    status: 'pending_approval',
    ...exactApprovalFields,
  });
  noteTurnEvent('tool_use', () => ({
    primary_message_id: rowMessageId,
    source_message_ids: [rowMessageId],
    tool_call_id: callId,
    status: 'pending_approval',
    payload: {
      approval_id: approvalId,
      ...(policyDecisionId ? { policy_decision_id: policyDecisionId } : {}),
      ...(reason ? { reason } : {}),
      ...(policyScope ? { policy_scope: policyScope } : {}),
      ...(policyConsequence ? { policy_consequence: policyConsequence } : {}),
      ...(oneOffOnly ? { one_off_only: true } : {}),
      tool_name: toolName,
      input: persistedInputSnapshot.input,
      summary,
      parent_stream_id: streamId,
      ...messageFields,
      ...stopFields,
    },
  }));
  // The canonical request stays the ordinary sequenced event (runtime continuation proofs need
  // exactly one per call). The exact message body is not run through its 32 KiB cap/redactor:
  // the full presentation rides the tool_use projection above and the live event below; the
  // canonical event carries only its identity (operation, hash, destination).
  const { body: _body, ...messageIdentity } = messageFields.session_message_approval || {};
  const canonicalMessageFields = messageFields.session_message_approval ? { session_message_approval: messageIdentity } : {};
  noteTurnEvent(null, () => buildApprovalCanonicalEvent({
    streamId,
    sessionId,
    callId,
    type: 'tool_approval_requested',
    payload: {
      approval_id: approvalId,
      approval_state: 'pending',
      ...(policyDecisionId ? { policy_decision_id: policyDecisionId } : {}),
      ...(reason ? { reason } : {}),
      ...(policyScope ? { policy_scope: policyScope } : {}),
      ...(policyConsequence ? { policy_consequence: policyConsequence } : {}),
      ...(oneOffOnly ? { one_off_only: true } : {}),
      tool_name: toolName,
      summary,
      ...canonicalMessageFields,
      ...stopFields,
    },
  }));
  if (!answeredWithoutCard) service.emit('chat-stream', {
    type: 'tool_approval_needed',
    streamId,
    turnId: turnEventCollector?.turnId || streamId,
    sessionId,
    model: turnView(service, streamId).currentModel,
    callId,
    approvalId,
    ...(policyDecisionId ? { policyDecisionId } : {}),
    ...(reason ? { reason } : {}),
    ...(policyScope ? { policyScope } : {}),
    ...(policyConsequence ? { policyConsequence } : {}),
    ...(oneOffOnly ? { oneOffOnly: true } : {}),
    toolName,
    input: liveInput,
    summary,
    policy: 'ask',
    ...exactApprovalFields,
    ...roundApprovalEventFields(roundOffer),
    ...(alwaysAllowScope ? { alwaysAllowScope } : {}),
    ...(rememberOffer ? { rememberOffer } : {}),
    ...planApproval.messageFields,
    ...messageFields,
    ...stopFields,
  });

  // What a decision comes to. An unknown one, or one that is not this tool's own consent, resolves to
  // 'denied' and fails closed, and so does an Allow of an input that is not what was shown.
  const outcomeOf = (approved, approvalState) => {
    let resolvedState = planDocuments.resolvePlanApprovalState(Boolean(approved), approvalState);
    if (approved && !approvalExecutes(toolName, resolvedState)) resolvedState = 'denied';
    const exactInputDenied = Boolean(approved) && resolvedState !== 'denied' && Boolean(exactApproval)
      && !exactInputStillShown(toolName, params, exactApprovalSha256, sensitiveOptions);
    return { exactInputDenied, resolvedState: exactInputDenied ? 'denied' : resolvedState };
  };

  // The settled flag + abort handler ordering is safe because JavaScript is
  // single-threaded: finish() cannot be re-entered, and the abort listener
  // registration cannot race with the early-abort check.
  return new Promise((resolve) => {
    let settled = false;
    let timeoutId;
    let graceTimer;
    let detachDecision = null;
    const handleAbort = () => finish(false, approvalStateFromAbortSignal(controller));
    const finish = (approved, approvalState = 'denied', feedback = '', plan = null, scope = '', remember = '') => {
      if (settled) {
        return;
      }
      settled = true;
      service.approvalExplainService?.cancelForRequest(approvalId); // row 289: the reply needs the model
      detachDecision?.();
      _clearTimeout(timeoutId);
      _clearTimeout(graceTimer);
      controller.signal.removeEventListener('abort', handleAbort);
      if (service.pendingToolApprovals.get(approvalId)?.resolve === finish) {
        service.pendingToolApprovals.delete(approvalId);
      }
      // A human decision ends the guard-initiated pause: later waiters in
      // this turn go back to the normal timeout and reason text.
      if (!controller.signal.aborted && approvalState !== 'timeout' && approvalState !== 'cancelled') {
        controller.unattendedPauseRequested = false;
      }
      const { exactInputDenied, resolvedState } = outcomeOf(approved, approvalState);
      let normalizedApproved = Boolean(approved) && resolvedState !== 'denied';
      // Row 257 Wave 4: a Deny of a helper's card refuses that call only; the helper goes on.
      if (!approved && approvalState === 'denied' && !feedback && guidedDenyTool(toolName)) {
        feedback = helperDenyGuidance(service, sessionId);
        if (feedback) scope = GUIDED_DENY_SCOPE;
      }
      const guided = !normalizedApproved && resolvedState === 'denied' && scope === GUIDED_DENY_SCOPE
        && typeof feedback === 'string' && feedback !== '' && guidedDenyTool(toolName);
      const roundScoped = scope === ROUND_SCOPE && (answeredByRound || roundOffer.length > 0);
      const approvalScope = normalizedApproved && (scope === 'always' || scope === 'once'
        || scope === FULL_AUTO_SCOPE || scope === TEAM_RULE_SCOPE || scope === HELPER_EDIT_SCOPE || roundScoped
        || (scope === CHAT_PYTHON_SCOPE && pythonCall)) ? scope : '';
      const ruleFields = approvalScope === TEAM_RULE_SCOPE ? { teamRuleSeq: teamRule.rule_seq } : {};
      // The receipt names the saved command prefix (row 103); an exact grant quotes the command.
      const alwaysAllowPrefix = approvalScope === 'always' && alwaysAllowScope?.kind === 'prefix' ? alwaysAllowScope.prefix : '';
      let consentEventId = '';
      // Everything above is unconditional teardown, so the waiter can never
      // be re-entered. Everything below is fallible bookkeeping; a throw here
      // is logged and swallowed, and resolve() always runs in `finally`
      // with the decision already computed above (SP-13 containment).
      try {
        if (exactInputDenied) {
          service?._emitServiceLog?.('WARN', 'chat.tool_approval_exact_input_denied', {
            approvalId, sessionId, streamId, callId, toolName, tooLarge: exactApproval.too_large === true,
          });
        }
        service.sessionStore.updateMessage(sessionId, rowMessageId, {
          tool_call: buildToolCallPayload({
            callId, approvalId, policyDecisionId, reason, policyScope, policyConsequence, oneOffOnly, toolName, input,
            inputSnapshot: persistedInputSnapshot, summary,
            status: resolvedState, approvalState: resolvedState, streamId, sensitiveWrite,
          }),
        });
        service.emit('chat-stream', {
          type: 'tool_use', streamId, sessionId, model: turnView(service, streamId).currentModel,
          turnId: turnEventCollector?.turnId || streamId,
          callId, approvalId, ...(policyDecisionId ? { policyDecisionId } : {}),
          toolName, input: persistedInputSnapshot.input, summary, status: resolvedState,
          ...(approvalScope ? { approvalScope } : {}), ...(answeredWithoutCard ? { answeredWithoutCard: true } : {}),
          ...(alwaysAllowPrefix ? { alwaysAllowPrefix } : {}), ...ruleFields,
        });
        const resolutionEvent = buildApprovalCanonicalEvent({
          streamId, sessionId, callId, type: 'tool_approval_resolved',
          payload: {
            approval_id: approvalId, approval_state: resolvedState, approved: normalizedApproved,
            ...(approvalScope ? { approval_scope: approvalScope } : {}),
            ...(alwaysAllowPrefix ? { always_allow_prefix: alwaysAllowPrefix } : {}),
            ...(ruleFields.teamRuleSeq ? { team_rule_seq: ruleFields.teamRuleSeq } : {}),
            ...(policyDecisionId ? { policy_decision_id: policyDecisionId } : {}), tool_name: toolName,
          },
        });
        noteTurnEvent(null, () => resolutionEvent);
        if (ruleFields.teamRuleSeq) noteTeamRuleUse(service, { sessionId, ruleSeq: ruleFields.teamRuleSeq });
        consentEventId = resolutionEvent.event_id;
        if (normalizedApproved && approvalScope !== HELPER_EDIT_SCOPE) noteHelperAllowed(service, { toolName, sessionId });
        // D10: the user pressed "Allow all" on a card that showed these calls whole.
        if (approvalScope === ROUND_SCOPE && !answeredByRound) noteRoundAllowed(controller, toolName, roundOffer);
        // Hosted commands keep their explicit one-off approval, so a wait there asks again.
        if (normalizedApproved && service.hostMode !== 'server') service.approvedCallGrants?.noteApproved({ streamId, callId, toolName, input });
        if (!normalizedApproved && !MID_TOOL_CONSENT_TOOLS.has(toolName)) {
          planDocuments.abandonPlanApproval({ toolName, service, sessionId, streamId, callId, turnEventCollector });
          persistTerminalApprovalResult({
            service, sessionId, streamId, callId, toolName, summary,
            model: turnView(service, streamId).currentModel, approvalState: resolvedState,
            inputSnapshot: persistedInputSnapshot, policyDecisionId, turnEventCollector,
            output: guided ? feedback : approvalTerminalOutput(toolName, resolvedState, reason), turnContinues: guided,
          });
        }
        // Row 87 D6: the user pressed "Always allow for chats Jenny started" on an offered card. Best
        // effort: a failed rule write never changes this approval.
        if (normalizedApproved && rememberOffer && remember === rememberOffer) {
          try {
            service.primaryChatControls?.addActionRule?.({ action: 'message', target: { kind: 'linked_children' }, effect: 'allow' });
          } catch (_error) {
            service?._emitServiceLog?.('WARN', 'primary_action_rules.remember_failed', { approvalId, sessionId, callId });
          }
        }
      } catch (settlementError) {
        if (MID_TOOL_CONSENT_TOOLS.has(toolName)) normalizedApproved = false;
        service?._emitServiceLog?.('ERROR', 'chat.tool_approval_settlement_failed', {
          approvalId, sessionId, streamId, callId, toolName,
          approved: normalizedApproved, approvalState: resolvedState,
          message: String(settlementError?.message || settlementError || ''),
        });
      } finally {
        resolve(guided ? appRefused(feedback) : toolName === 'session_message' || toolName === 'computer'
          ? { approved: normalizedApproved, decision: resolvedState, // Computer Use tells no answer from a Deny (JB-554)
            ...(toolName === 'session_message' ? { consent_event_id: consentEventId } : {}) }
          : planDocuments.planApprovalWaiterResult({ toolName, approved: normalizedApproved, state: resolvedState, feedback, plan }));
      }
    };
    service.pendingToolApprovals.set(approvalId, {
      approvalId,
      streamId,
      sessionId,
      requestId,
      callId,
      toolName,
      toolInput: input,
      // The presentation itself, not just its hash: a chat reopened mid-wait rebuilds its card from
      // the active-turn snapshot (backend-active-turn-state.js), which reads it from here.
      ...(exactApproval ? { exactApproval, exactApprovalSha256 } : {}),
      messageId: rowMessageId,
      resolve: finish,
      // Asked before an Always is saved, so a call that will be refused leaves no grant (JB-683).
      wouldRun: (decision) => outcomeOf(true, decision).resolvedState !== 'denied',
      requireExactRef: Boolean(controller._runtimeDecisionControl && params.runtime_decision),
      policyDecisionId,
      ...(reason ? { reason } : {}),
      policyScope,
      policyConsequence,
      ...(oneOffOnly ? { oneOffOnly: true } : {}),
      // What the card says beyond the arguments (a site, a program, a setting before and after), for a paired phone.
      cardFields: { ...messageFields, ...stopFields },
      // A chat reopened mid-wait rebuilds the card's Always allow label from here.
      ...(alwaysAllowScope ? { alwaysAllowScope } : {}),
      // Row 87: so a reopened chat can rebuild the card's "Always allow for chats Jenny started" button.
      ...(rememberOffer ? { rememberOffer } : {}),
      // D10: the round this card offers, so a reopened chat rebuilds it and an answer can take it.
      ...(roundOffer.length ? { roundOffer } : {}),
      executionAuthority,
    });
    if (controller.signal.aborted) {
      finish(false, 'cancelled');
      return;
    }
    if (autoAnswer?.kind === 'guided_deny') {
      finish(false, 'denied', autoAnswer.guidance, null, GUIDED_DENY_SCOPE);
      return;
    }
    if (autoAnswer?.kind === 'approve') {
      finish(true, 'approved', '', null, autoAnswer.scope);
      return;
    }
    controller.signal.addEventListener('abort', handleAbort, { once: true });
    const approvalTimeoutMs = controller.unattendedPauseRequested === true
      ? UNATTENDED_PAUSE_APPROVAL_TIMEOUT_MS
      : APPROVAL_TIMEOUT_MS;
    let unattendedPauseTimeoutExtended = approvalTimeoutMs === UNATTENDED_PAUSE_APPROVAL_TIMEOUT_MS;
    // Row 186: a card that may wait is stored for the owner in place of the timeout (or at once when nobody
    // is there). A card that may not, or an attempt that fails, ends exactly as before.
    let parkAttempted = false;
    const parkOr = (trigger, otherwise) => {
      const waiter = service.pendingToolApprovals.get(approvalId);
      if (parkAttempted || settled || waiter?.resolve !== finish || !waiter.park) return otherwise();
      parkAttempted = true;
      const failed = () => { parkAttempted = trigger !== 'away'; otherwise(); };
      return void parkToolApproval(service, approvalId, { trigger }).then(result => { if (result?.ok !== true) failed(); }, failed);
    };
    const handleTimeout = () => parkOr(controller.unattendedPauseRequested === true ? 'away' : 'timeout', () => {
      if (!unattendedPauseTimeoutExtended && controller.unattendedPauseRequested === true) {
        unattendedPauseTimeoutExtended = true;
        armTimeout(UNATTENDED_PAUSE_APPROVAL_TIMEOUT_MS - APPROVAL_TIMEOUT_MS);
        return;
      }
      finish(false, 'timeout');
    });
    const armTimeout = (delayMs) => {
      const timer = _setTimeout(handleTimeout, delayMs);
      if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
      timeoutId = timer;
    };
    armTimeout(approvalTimeoutMs);
    if (params.runtime_decision && controller._runtimeDecisionControl) {
      try {
        if (params.runtime_decision.call_id !== callId || params.runtime_decision.kind !== 'approval'
          || params.runtime_decision.execution_started !== false) throw new Error('runtime_approval_decision_invalid');
        detachDecision = controller._runtimeDecisionControl.offer(params.runtime_decision, pause => {
          if (settled || controller.signal.aborted
            || service.pendingToolApprovals.get(approvalId)?.resolve !== finish) return false;
          settled = true;
          service.approvalExplainService?.cancelForRequest(approvalId);
          _clearTimeout(timeoutId);
          _clearTimeout(graceTimer);
          controller.signal.removeEventListener('abort', handleAbort);
          service.pendingToolApprovals.delete(approvalId);
          // Live-only notice: the persisted row stays pending for the
          // checkpoint, so nothing is journaled or stored here.
          try {
            service.emit('chat-stream', {
              type: 'tool_approval_withdrawn', streamId, turnId: turnEventCollector?.turnId || streamId,
              sessionId, callId, approvalId, toolName, reason: 'runtime_pause',
            });
          } catch (_error) { /* the suspension must still settle */ }
          resolve(pause);
          return true;
        });
        // Only a card whose pause is on offer may wait; the stored row must show the whole input.
        const waiter = service.pendingToolApprovals.get(approvalId);
        const ownCard = hasCardStep(toolName) || Object.keys(messageFields).length > 0 || Object.keys(stopFields).length > 0;
        if (waiter?.resolve === finish && cardMayPark(service, {
          sessionId, toolName, input, storedInput: persistedInputSnapshot.input, requireExactRef: waiter.requireExactRef,
          ownCard, sensitiveWrite: Boolean(sensitiveWrite) })) {
          waiter.park = { decisionId: String(params.runtime_decision.decision_id || ''),
            visibleInputSha256: visibleInputDigest(input), preview: summary };
          waiter.parkNow = trigger => parkOr(trigger, () => {});
          const trigger = immediateParkTrigger(service, controller, applicationTurnForStream(service, streamId))
            || (helperParksNow(service, { sessionId, streamId }) ? 'away' : '');
          // Row 223 Phase 5: a team host lets the card stay live for its grace, then parks it and lets the GPU go.
          // Otherwise the card parks at the end of its window, ahead of Python's own timeout.
          const graceMs = trigger ? 0 : (parkGraceMs(service) || Math.max(0, approvalTimeoutMs - PARK_AHEAD_OF_TIMEOUT_MS));
          if (trigger) waiter.parkNow(trigger);
          else if (graceMs) { graceTimer = _setTimeout(() => waiter.parkNow('timeout'), graceMs); graceTimer?.unref?.(); }
        }
      } catch (_error) {
        finish(false, 'cancelled');
      }
    }
  });
}

module.exports = { EXACT_APPROVAL_FIELDS, GUIDED_DENY_SCOPE, buildExactApprovalPresentation, guidedDenyTool, waitForApproval };
