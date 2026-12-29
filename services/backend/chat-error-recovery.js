const {
  AI_ERROR_CODES,
  CLOUD_ERROR_CODES,
  PROVIDER_CLASSIFICATIONS,
  SIDECAR_ERROR_CODES,
  SIDECAR_TERMINAL_SUBCODES,
} = require('./error-codes');

const RECOVERY_ACTIONS = Object.freeze({
  retry_turn: Object.freeze({
    id: 'retry_turn',
    kind: 'retry',
    label: 'Retry turn',
    priority: 10,
  }),
  restart_sidecar: Object.freeze({
    id: 'restart_sidecar',
    kind: 'restart',
    label: 'Restart sidecar',
    priority: 20,
  }),
  open_diagnostics: Object.freeze({
    id: 'open_diagnostics',
    kind: 'diagnostics',
    label: 'Open diagnostics',
    priority: 30,
  }),
  open_settings: Object.freeze({
    id: 'open_settings',
    kind: 'settings',
    label: 'Open settings',
    priority: 20,
  }),
  start_new_session: Object.freeze({
    id: 'start_new_session',
    kind: 'new_session',
    label: 'Start new session',
    priority: 20,
  }),
  // Resumes the runtime work a restart paused for this turn, never a copy.
  resume_paused_reply: Object.freeze({
    id: 'resume_paused_reply',
    kind: 'resume',
    label: 'Resume',
    priority: 10,
  }),
  // Discards the unresumable paused work, then reruns the turn: still one copy.
  rerun_interrupted_reply: Object.freeze({
    id: 'rerun_interrupted_reply',
    kind: 'retry',
    label: 'Run again',
    priority: 10,
  }),
  // Sends a continue message into the same session: the turn's earlier tools already ran, so no replay.
  continue_turn: Object.freeze({
    id: 'continue_turn',
    kind: 'continue',
    label: 'Continue',
    priority: 10,
  }),
  // Out of credit (CMP-CLOUD-1005): the fix is on the provider's Console billing page.
  open_console: Object.freeze({
    id: 'open_console',
    kind: 'external',
    label: 'Open Console',
    priority: 10,
  }),
});

const ASSISTANT_ERROR_RECOVERY_TOKEN_FIELDS = Object.freeze([
  'terminal_status',
  'recovery_class',
  'next_action',
]);

const ASSISTANT_ERROR_RECOVERY_TEXT_FIELDS = Object.freeze([
  'recovery_title',
  'recovery_hint',
  'next_action_label',
]);

const RECOVERY_COPY = Object.freeze({
  cancelled: Object.freeze({
    title: 'Turn cancelled',
    hint: 'This turn was cancelled before it completed.',
  }),
  app_shutdown: Object.freeze({
    title: 'Stopped when Jenny closed',
    hint: 'Jenny closed while this reply was running, so it stopped. Retry to run it again.',
  }),
  handoff_deadline: Object.freeze({
    title: 'New chat took too long to prepare',
    hint: 'Jenny did not finish the handoff in time, so it stopped. Use Retry on the New session card to try again.',
  }),
  app_restart: Object.freeze({
    title: 'Stopped when Jenny closed',
    hint: 'Resume continues this reply where it stopped.',
  }),
  app_restart_rerun: Object.freeze({
    title: 'Stopped when Jenny closed',
    hint: 'This reply stopped before it saved any progress, so it cannot continue. Run it again to start over.',
  }),
  denied: Object.freeze({
    title: 'Tool denied',
    hint: 'The requested tool did not run because approval was denied.',
  }),
  run_mode_changed: Object.freeze({
    title: 'Run mode changed',
    hint: 'The run mode changed while this reply was in progress, so it stopped. Retry to run it in the new mode.',
  }),
  input_changed: Object.freeze({
    title: 'Changed while it waited',
    hint: 'Something this step depended on changed after it asked, so it did not run. Retry to have Jenny look again.',
  }),
  approval_preempted: Object.freeze({
    title: 'Approved step did not run',
    hint: 'The approved step did not run: the session changed while it waited for you. Work done before it is kept.',
  }),
  approval_expired: Object.freeze({
    title: 'Nobody answered in time',
    hint: 'Jenny waited for your answer, then stopped. Retry runs the request again.',
  }),
  sidecar_transport: Object.freeze({
    title: 'Sidecar connection issue',
    hint: 'Restart the local sidecar if it does not reconnect, then retry this turn.',
  }),
  timeout: Object.freeze({
    title: 'Request timed out',
    hint: 'The local sidecar took too long to respond. Retry the turn or open diagnostics if it repeats.',
  }),
  turn_deadline: Object.freeze({
    title: 'Turn working-time limit reached',
    hint: 'Jenny reached the local working-time limit before finishing. Retry, or raise Turn working-time limit in Settings → Developer → Advanced.',
  }),
  thinking_budget: Object.freeze({
    title: 'Hit its thinking budget',
    hint: "The model kept reasoning past its budget without finishing. Retry, lower the reasoning effort, or raise this model's context in Settings.",
  }),
  transport: Object.freeze({
    title: 'Connection issue',
    hint: 'The request may succeed on retry. Open diagnostics if the connection keeps failing.',
  }),
  provider: Object.freeze({
    title: 'Provider issue',
    hint: 'Check the model or provider settings, then retry the turn.',
  }),
  model_busy: Object.freeze({
    title: 'Model was still switching',
    hint: 'Another model load was still running when this turn started. Retry the turn.',
  }),
  vram_in_use: Object.freeze({
    title: 'Not enough free GPU memory',
    hint: 'Close the programs that use the GPU, or choose a smaller model, then retry the turn.',
  }),
  model_files_missing: Object.freeze({
    title: 'This model cannot start',
    hint: 'Its file or its llama-server build was not found. Open Settings › Models to choose one, then retry.',
  }),
  model_bad_argument: Object.freeze({
    title: 'This model cannot start',
    hint: 'Its llama-server build does not know one of its extra arguments. Change them under Tune in Settings › Models, then retry.',
  }),
  provider_rate_limited: Object.freeze({
    title: 'Provider rate limit',
    hint: 'Rate limit reached. Wait a moment, then retry this turn.',
  }),
  // The title names the provider when the payload carries a label (recoveryCopyForClass).
  credit_balance_low: Object.freeze({
    title: 'Out of API credit',
    hint: "Add credit on the Console's billing page, then retry.",
  }),
  tool: Object.freeze({
    title: 'Tool failed',
    hint: 'Retry the tool or open diagnostics if the same tool keeps failing.',
  }),
  context: Object.freeze({
    title: 'Context limit reached',
    hint: 'Start a new session or simplify the request before trying again.',
  }),
  setup: Object.freeze({
    title: 'Setup required',
    hint: 'Open Settings to set a workspace root, then try again.',
  }),
  // A chat request the sidecar rejected as not retryable: the same turn fails the same way.
  refused: Object.freeze({
    title: 'Jenny could not run this turn',
    hint: 'Retrying it unchanged will not help. Change the request, then send it again.',
  }),
  model_cannot_read_images: Object.freeze({
    title: "This model can't read images",
    hint: 'Pick a model that can read images, or remove the image, then send again.',
  }),
  runtime: Object.freeze({
    title: 'Model stopped responding',
    hint: 'Usually clears on a retry — open diagnostics if it keeps happening.',
  }),
  retryable: Object.freeze({
    title: 'Retry available',
    hint: 'The failure looks temporary. Retry the turn.',
  }),
  unknown: Object.freeze({
    title: 'Turn failed',
    hint: 'Open diagnostics if this keeps happening.',
  }),
});

function cloneJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneJsonValue(entry));
  }
  if (value && typeof value === 'object') {
    const cloned = {};
    for (const [key, entry] of Object.entries(value)) {
      cloned[key] = cloneJsonValue(entry);
    }
    return cloned;
  }
  return value;
}

function normalizeToken(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeCode(value) {
  return String(value || '').trim().toUpperCase();
}

function cloneAction(actionId) {
  const action = RECOVERY_ACTIONS[actionId];
  return action ? { ...action } : null;
}

function isSidecarTransportCode(code) {
  return code === SIDECAR_ERROR_CODES.PROCESS_EXIT
    || code === SIDECAR_ERROR_CODES.TRANSPORT
    || code === SIDECAR_ERROR_CODES.TIMEOUT
    || code === SIDECAR_ERROR_CODES.ABORTED;
}

function isRateLimitPayload(errorPayload) {
  const payload = errorPayload && typeof errorPayload === 'object' && !Array.isArray(errorPayload)
    ? errorPayload
    : {};
  const code = normalizeCode(payload.error_code || payload.code);
  // A turn that ran out of retries carries the loop's code, with the provider's own beside it (as isCreditLowPayload reads).
  if (code === AI_ERROR_CODES.RATE_LIMIT || code === CLOUD_ERROR_CODES.RATE_LIMITED
    || normalizeCode(payload.provider_code) === CLOUD_ERROR_CODES.RATE_LIMITED
    || normalizeToken(payload.classification) === PROVIDER_CLASSIFICATIONS.RATE_LIMIT) {
    return true;
  }
  return /rate.?limit/i.test(String(
    payload.message || payload.detail || payload.error || ''
  ));
}

// llama-server's own start codes for a file that is not there: a plain retry fails the same way.
function isModelFilesMissing(errorPayload) {
  return /\bllama_server_(?:binary_not_found|runtime_missing|model_file_missing|bad_argument)\b/.test(String(errorPayload?.message || ''));
}

function recoveryCopyKey(recoveryClass, errorPayload, terminalSubcode = '') {
  if (recoveryClass === 'provider' && isRateLimitPayload(errorPayload)) {
    return 'provider_rate_limited';
  }
  if (recoveryClass === 'provider' && errorPayload?.category === 'model_busy') {
    return errorPayload.reason === 'vram_in_use' ? 'vram_in_use' : 'model_busy';
  }
  if (recoveryClass === 'provider' && isModelFilesMissing(errorPayload)) {
    return /\bllama_server_bad_argument\b/.test(String(errorPayload.message)) ? 'model_bad_argument' : 'model_files_missing';
  }
  if (recoveryClass === 'refused'
    && /does not support image attachments/i.test(String(errorPayload?.message || ''))) {
    return 'model_cannot_read_images';
  }
  // A turn the app's own shutdown cancelled stays in the calm cancelled class
  // but names its cause (dogfood TR-012).
  // The same holds for a New session preparation turn its deadline stopped.
  const payload = errorPayload && typeof errorPayload === 'object' ? errorPayload : {};
  const cancelReason = normalizeToken(payload.terminal_subcode || terminalSubcode || payload.cancel_reason);
  if (recoveryClass === 'cancelled' && (cancelReason === 'app_shutdown' || cancelReason === 'handoff_deadline')) {
    return cancelReason;
  }
  return recoveryClass;
}

function recoveryCopyForClass(recoveryClass, errorPayload, nextAction, terminalSubcode = '') {
  const key = recoveryCopyKey(recoveryClass, errorPayload, terminalSubcode);
  const copy = RECOVERY_COPY[key] || RECOVERY_COPY.unknown;
  return {
    recovery_title: copy.title,
    recovery_hint: copy.hint,
    next_action_label: RECOVERY_ACTIONS[nextAction]?.label || '',
  };
}

// The sidecar threads the cloud code and classification through a generation failure whose own code
// is the generic loop one (ToolExecutionFailure.error_details), so either spelling is out of credit.
function isCreditLowPayload(payload, code) {
  return code === CLOUD_ERROR_CODES.CREDIT_LOW
    || normalizeCode(payload.provider_code) === CLOUD_ERROR_CODES.CREDIT_LOW
    || normalizeToken(payload.classification) === PROVIDER_CLASSIFICATIONS.CREDIT_BALANCE_LOW;
}

function classifyAssistantError(errorPayload, {
  terminalStatus = '',
  terminalSubcode = '',
} = {}) {
  const payload = errorPayload && typeof errorPayload === 'object' && !Array.isArray(errorPayload)
    ? errorPayload
    : {};
  const code = normalizeCode(payload.error_code || payload.code);
  const category = normalizeToken(payload.category);
  const status = normalizeToken(payload.status || payload.terminal_status || terminalStatus);
  const subcode = normalizeToken(payload.terminal_subcode || terminalSubcode);

  if (status === 'cancelled' || category === 'cancelled') {
    return 'cancelled';
  }
  if (status === 'denied' || category === 'denied') {
    return 'denied';
  }
  // Electron's execution authority fails a request whose session run mode
  // changed under it (session-execution-authority.js requireCurrent): the
  // user's own action, so it reads like cancelled/denied, not a fault. The
  // same check refuses the sidecar's next generation through inference
  // admission, which the sidecar reports as its generic generation failure
  // with the refusal reason in error_message.
  if (code === 'RUN_MODE_CHANGED'
    || (String(payload.error_type || '') === 'InferenceAdmissionRefused'
      && String(payload.error_message || '').trim() === 'run_mode_changed')
    || String(payload.message || '').trim() === 'Continuation checkpoint failed: run_mode_changed') {
    return 'run_mode_changed';
  }
  // A resumed turn whose paused call no longer matches what was frozen when it asked
  // (sidecar/runtime/decision_restore.py): nothing ran and nothing failed, so it is not a tool fault.
  if (/: decision_frozen_input_changed$/u.test(String(payload.message || '').trim())) {
    return 'input_changed';
  }
  // An approved step the sidecar preempted because the session's plan changed while it waited: it did not
  // run, and earlier tools of the turn already did, so a Retry would replay them.
  if (status === 'preempted' && subcode === 'plan_drift') {
    return 'approval_preempted';
  }
  if (subcode === 'thinking_budget') {
    return 'thinking_budget';
  }
  if (subcode === SIDECAR_TERMINAL_SUBCODES.APP_RESTART) {
    return 'app_restart';
  }
  if (subcode === SIDECAR_TERMINAL_SUBCODES.APP_RESTART_UNRESUMABLE) {
    return 'app_restart_rerun';
  }
  if (
    (status === 'timeout' || category === 'timeout')
    && subcode === SIDECAR_TERMINAL_SUBCODES.TURN_TIMEOUT
  ) {
    return 'turn_deadline';
  }
  if (status === 'timeout' && subcode === SIDECAR_TERMINAL_SUBCODES.APPROVAL_TIMEOUT) {
    return 'approval_expired';
  }
  if (
    category === 'process_exit'
    || subcode === SIDECAR_TERMINAL_SUBCODES.CRASH
    || subcode === SIDECAR_TERMINAL_SUBCODES.RECONNECT_FAILED
    || subcode === SIDECAR_TERMINAL_SUBCODES.RECONNECT_IN_PROGRESS
    || isSidecarTransportCode(code)
  ) {
    return 'sidecar_transport';
  }
  if (category === 'timeout') {
    return 'timeout';
  }
  if (category === 'transport') {
    return 'transport';
  }
  if (isCreditLowPayload(payload, code)) {
    return 'credit_balance_low';
  }
  if (category === 'provider' || code.startsWith('CMP-AI-') || code.startsWith('CMP-CLOUD-') || isModelFilesMissing(payload)) {
    return 'provider';
  }
  if (
    category === 'tool'
    || code.startsWith('CMP-TOOL-')
    || code.startsWith('CMP-MCP-')
    || code.startsWith('CMP-WEB-')
    || code.startsWith('CMP-TSRCH-')
  ) {
    return 'tool';
  }
  if (category === 'setup' || code.startsWith('CMP-CFG-')) {
    return 'setup';
  }
  if (category === 'context' || code.startsWith('CMP-CTX-')) {
    return 'context';
  }
  if (code.startsWith('CMP-CHAT-') && payload.retryable === false) {
    return 'refused';
  }
  if (
    category === 'loop'
    || code.startsWith('CMP-LOOP-')
    || code.startsWith('CMP-INTERACTIVE-')
    || code.startsWith('CMP-CHAT-')
  ) {
    return 'runtime';
  }
  return payload.retryable === true ? 'retryable' : 'unknown';
}

function recoveryActionIdsForClass(recoveryClass, errorPayload) {
  const payload = errorPayload && typeof errorPayload === 'object' && !Array.isArray(errorPayload)
    ? errorPayload
    : {};
  const retryable = payload.retryable !== false;
  switch (recoveryClass) {
    case 'thinking_budget':
      return ['retry_turn', 'open_settings', 'open_diagnostics'];
    case 'sidecar_transport':
      return ['retry_turn', 'restart_sidecar', 'open_diagnostics'];
    case 'app_restart':
      return ['resume_paused_reply'];
    case 'app_restart_rerun':
      return ['rerun_interrupted_reply'];
    case 'approval_preempted':
      return ['continue_turn', 'open_diagnostics'];
    case 'run_mode_changed':
    case 'input_changed':
      return ['retry_turn'];
    case 'timeout':
    case 'turn_deadline':
    case 'approval_expired':
    case 'transport':
    case 'runtime':
    case 'retryable':
      return ['retry_turn', 'open_diagnostics'];
    case 'credit_balance_low':
      return ['open_console', 'retry_turn']; // the danger card adds its own View in logs
    case 'provider':
      return retryable
        ? ['retry_turn', 'open_settings', 'open_diagnostics']
        : ['open_settings', 'open_diagnostics'];
    case 'tool':
      return retryable
        ? ['retry_turn', 'open_diagnostics']
        : ['open_diagnostics'];
    case 'context':
      return ['start_new_session', 'open_diagnostics'];
    case 'refused':
      return ['open_diagnostics'];
    case 'setup':
      return ['open_settings', 'open_diagnostics'];
    default:
      return [];
  }
}

function buildAssistantErrorRecoveryMetadata(errorPayload, options = {}) {
  const recoveryClass = classifyAssistantError(errorPayload, options);
  const recoveryActions = recoveryActionIdsForClass(recoveryClass, errorPayload)
    .map(cloneAction)
    .filter(Boolean);
  const nextAction = recoveryActions[0]?.id || '';
  return {
    recovery_class: recoveryClass,
    next_action: nextAction,
    recovery_actions: recoveryActions,
    ...recoveryCopyForClass(recoveryClass, errorPayload, nextAction, options.terminalSubcode),
  };
}

function copyAssistantErrorRecoveryMetadata(target, source) {
  const output = target && typeof target === 'object' && !Array.isArray(target)
    ? target
    : {};
  const metadata = source && typeof source === 'object' && !Array.isArray(source)
    ? source
    : {};
  for (const key of ASSISTANT_ERROR_RECOVERY_TOKEN_FIELDS) {
    const value = normalizeToken(metadata[key]);
    if (!output[key] && value) {
      output[key] = value;
    }
  }
  for (const key of ASSISTANT_ERROR_RECOVERY_TEXT_FIELDS) {
    const value = String(metadata[key] || '').trim();
    if (!output[key] && value) {
      output[key] = value;
    }
  }
  if (
    !Array.isArray(output.recovery_actions)
    && Array.isArray(metadata.recovery_actions)
  ) {
    output.recovery_actions = cloneJsonValue(metadata.recovery_actions);
  }
  return output;
}

// A persisted assistant error row whose recovery copy is the model_busy one (F3b's child card reads it).
function isModelBusyRecoveryRow(row) {
  return Boolean(row) && row.recovery_title === RECOVERY_COPY.model_busy.title;
}

function buildAssistantErrorRecoveryFields(errorPayload, options = {}) {
  const fields = copyAssistantErrorRecoveryMetadata(
    {},
    buildAssistantErrorRecoveryMetadata(errorPayload, options)
  );
  if (Array.isArray(fields.recovery_actions) && fields.recovery_actions.length === 0) {
    delete fields.recovery_actions;
  }
  return fields;
}

module.exports = {
  buildAssistantErrorRecoveryFields,
  buildAssistantErrorRecoveryMetadata,
  classifyAssistantError,
  copyAssistantErrorRecoveryMetadata,
  isModelBusyRecoveryRow,
};
