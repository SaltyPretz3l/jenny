const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildAssistantErrorRecoveryMetadata,
  classifyAssistantError,
} = require('../services/backend/chat-error-recovery');
const { CLOUD_ERROR_CODES } = require('../services/backend/error-codes');

test('assistant error recovery metadata includes friendly provider next action copy', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({
    code: 'CMP-AI-0003',
    category: 'provider',
    message: 'rate limit reached',
    retryable: true,
  });

  assert.equal(classifyAssistantError({ code: 'CMP-AI-0003' }), 'provider');
  assert.equal(metadata.recovery_class, 'provider');
  assert.equal(metadata.next_action, 'retry_turn');
  assert.match(metadata.recovery_hint, /wait a moment/i);
  assert.equal(metadata.next_action_label, 'Retry turn');
});

// A run-mode flip mid-request (Plan toggled while the model loaded, 2026-09-15
// GUI gate) fails the turn by design. The card must name that cause and offer
// the retry alone, not the generic "Retry available" transport copy.
test('a run-mode change mid-request classifies as run_mode_changed with one retry action', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({
    code: 'run_mode_changed',
    category: 'runtime',
    message: 'The run mode changed while this request was running, so the reply stopped.',
    retryable: true,
  });

  assert.equal(classifyAssistantError({ error_code: 'run_mode_changed' }), 'run_mode_changed');
  assert.equal(metadata.recovery_class, 'run_mode_changed');
  assert.equal(metadata.next_action, 'retry_turn');
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), ['retry_turn']);
  assert.equal(metadata.recovery_title, 'Run mode changed');
  assert.match(metadata.recovery_hint, /retry to run it in the new mode/i);
});

test('assistant error recovery metadata includes sidecar restart guidance', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({
    code: 'CMP-SIDECAR-0003',
    category: 'process_exit',
    retryable: true,
  });

  assert.equal(metadata.recovery_class, 'sidecar_transport');
  assert.equal(metadata.next_action, 'retry_turn');
  assert.match(metadata.recovery_hint, /restart the local sidecar/i);
  assert.equal(metadata.next_action_label, 'Retry turn');
});

test('assistant error recovery routes CMP-CFG- config errors to the setup class', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({
    code: 'CMP-CFG-0001',
    message: 'A tools workspace root is not configured or set to null, but tools are enabled.',
    retryable: false,
  });

  // A missing-workspace config error must NOT borrow the context-window copy
  // ("Context limit reached" / "start a new session"); it routes to Settings.
  assert.equal(classifyAssistantError({ code: 'CMP-CFG-0001' }), 'setup');
  assert.equal(metadata.recovery_class, 'setup');
  assert.equal(metadata.recovery_title, 'Setup required');
  assert.equal(metadata.next_action, 'open_settings');
  assert.deepEqual(metadata.recovery_actions.map((a) => a.id), ['open_settings', 'open_diagnostics']);
  assert.match(metadata.recovery_hint, /workspace root/i);
});

test('context-budget exhaustion offers a new-session recovery path', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({
    code: 'CMP-CTX-0002',
    message: 'Context remained too large after compaction.',
    retryable: false,
  });

  assert.equal(classifyAssistantError({ code: 'CMP-CTX-0002' }), 'context');
  assert.equal(metadata.recovery_class, 'context');
  assert.equal(metadata.recovery_title, 'Context limit reached');
  assert.equal(metadata.next_action, 'start_new_session');
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), [
    'start_new_session',
    'open_diagnostics',
  ]);
});

test('turn working-time exhaustion is distinct from provider inactivity', () => {
  const timeout = {
    code: 'CMP-CHAT-0002',
    category: 'timeout',
    terminal_subcode: 'turn',
    retryable: true,
  };
  const metadata = buildAssistantErrorRecoveryMetadata(timeout);

  assert.equal(classifyAssistantError(timeout), 'turn_deadline');
  assert.equal(metadata.recovery_class, 'turn_deadline');
  assert.equal(metadata.recovery_title, 'Turn working-time limit reached');
  assert.equal(metadata.next_action, 'retry_turn');
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), [
    'retry_turn',
    'open_diagnostics',
  ]);
});

test('thinking-budget terminals get dedicated recovery copy and actions', () => {
  const error = {
    code: 'CMP-STREAM-INCOMPLETE',
    terminal_subcode: 'thinking_budget',
    retryable: true,
  };
  const metadata = buildAssistantErrorRecoveryMetadata(error);

  assert.equal(classifyAssistantError(error), 'thinking_budget');
  assert.equal(metadata.recovery_class, 'thinking_budget');
  assert.equal(metadata.recovery_title, 'Hit its thinking budget');
  assert.equal(
    metadata.recovery_hint,
    "The model kept reasoning past its budget without finishing. Retry, lower the reasoning effort, or raise this model's context in Settings."
  );
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), [
    'retry_turn',
    'open_settings',
    'open_diagnostics',
  ]);
});

test('generic stream-incomplete terminals keep retryable recovery', () => {
  const error = {
    code: 'CMP-STREAM-INCOMPLETE',
    terminal_subcode: 'stream_incomplete',
    retryable: true,
  };

  assert.equal(classifyAssistantError(error), 'retryable');
  assert.equal(buildAssistantErrorRecoveryMetadata(error).recovery_class, 'retryable');
});

// The same flip refused by the session runtime's inference admission reaches
// Electron as the sidecar's generic generation failure (CMP-LOOP-0003) with the
// refusal reason in error_message; it must classify like the Electron-side
// throw, not as "Model stopped responding" (2026-09-15 live gate, turn C).
test('an inference admission refused for a run-mode change classifies as run_mode_changed', () => {
  const payload = {
    code: 'CMP-LOOP-0003',
    category: 'runtime',
    message: 'model generation failed: run_mode_changed',
    retryable: false,
    error_type: 'InferenceAdmissionRefused',
    error_message: 'run_mode_changed',
  };
  const metadata = buildAssistantErrorRecoveryMetadata(payload);

  assert.equal(classifyAssistantError(payload), 'run_mode_changed');
  assert.equal(metadata.recovery_class, 'run_mode_changed');
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), ['retry_turn']);
  assert.equal(metadata.recovery_title, 'Run mode changed');
  assert.notEqual(classifyAssistantError({
    ...payload,
    message: 'model generation failed: inference_authority_stale',
    error_message: 'inference_authority_stale',
  }), 'run_mode_changed');
});

// The flip can also land on the continuation checkpoint (owner gate 2026-11-07): the same calm retry card.
test('a continuation checkpoint refused for a run-mode change classifies as run_mode_changed', () => {
  const payload = { code: 'CMP-TOOL-0008', category: 'rpc', retryable: false,
    message: 'Continuation checkpoint failed: run_mode_changed' };
  assert.equal(classifyAssistantError(payload), 'run_mode_changed');
  assert.deepEqual(buildAssistantErrorRecoveryMetadata(payload).recovery_actions.map((action) => action.id), ['retry_turn']);
  assert.notEqual(classifyAssistantError({ ...payload, message: 'Continuation checkpoint failed: runtime_continuation_request_invalid' }),
    'run_mode_changed');
});

// Dogfood TR-012: a turn interrupted because Jenny closed names that cause
// instead of reading like a user Stop; it stays in the calm cancelled class.
test('a turn cancelled by app shutdown gets its own copy in the cancelled class', () => {
  const shutdown = buildAssistantErrorRecoveryMetadata({
    code: 'CMP-SIDECAR-0002',
    category: 'cancelled',
    status: 'cancelled',
    terminal_subcode: 'app_shutdown',
  });
  assert.equal(shutdown.recovery_class, 'cancelled');
  assert.equal(shutdown.recovery_title, 'Stopped when Jenny closed');
  assert.match(shutdown.recovery_hint, /closed while this reply was running/);

  const user = buildAssistantErrorRecoveryMetadata({
    code: 'CMP-SIDECAR-0002',
    category: 'cancelled',
    status: 'cancelled',
    terminal_subcode: 'user_cancel',
  });
  assert.equal(user.recovery_title, 'Turn cancelled');
});

test('a New session preparation stopped by its deadline names the cause and points at the card', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({
    code: 'CMP-SIDECAR-0002', category: 'cancelled', status: 'cancelled', terminal_subcode: 'handoff_deadline',
  });
  assert.equal(metadata.recovery_class, 'cancelled');
  assert.equal(metadata.recovery_title, 'New chat took too long to prepare');
  assert.match(metadata.recovery_hint, /New session card/);
  assert.deepEqual(metadata.recovery_actions, []);
});

test('the app-shutdown copy also applies when the subcode arrives as an option', () => {
  const metadata = buildAssistantErrorRecoveryMetadata(
    { code: 'CMP-SIDECAR-0002', category: 'cancelled' },
    { terminalStatus: 'cancelled', terminalSubcode: 'app_shutdown' },
  );
  assert.equal(metadata.recovery_class, 'cancelled');
  assert.equal(metadata.recovery_title, 'Stopped when Jenny closed');
});

// 2026-10-14 gate: an image sent to a model without vision was titled "Model stopped
// responding / Usually clears on a retry" with a Retry button, though the sidecar marks
// the refusal not retryable and a retry fails the same way.
test('a non-retryable chat refusal names the cause and offers no retry', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({
    code: 'CMP-CHAT-0001',
    category: 'rpc',
    message: 'The active model does not support image attachments.',
    retryable: false,
  });

  assert.equal(metadata.recovery_class, 'refused');
  assert.equal(metadata.recovery_title, "This model can't read images");
  assert.match(metadata.recovery_hint, /pick a model that can read images/i);
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), ['open_diagnostics']);

  const other = buildAssistantErrorRecoveryMetadata({ code: 'CMP-CHAT-0001', message: 'interactive_response payload is invalid.', retryable: false });
  assert.equal(other.recovery_class, 'refused');
  assert.equal(other.recovery_title, 'Jenny could not run this turn');
  assert.equal(classifyAssistantError({ code: 'CMP-CHAT-0001', retryable: true }), 'runtime');
});

test('a model whose file or llama-server build is missing is not called a temporary failure', () => {
  const recovery = buildAssistantErrorRecoveryMetadata({ code: 'BACKEND_ERROR', retryable: true,
    message: 'Could not start llama-server for "m": llama_server_binary_not_found' });
  assert.equal(recovery.recovery_title, 'This model cannot start');
  assert.doesNotMatch(recovery.recovery_hint, /temporary/);
});

test('a model_busy failure keeps the provider buttons but says the model was switching', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({
    code: 'CMP-AI-0002',
    category: 'model_busy',
    message: 'Model initialization is already in progress for "qwen3.8-27b-nvfp4"; retry "ornith15:9b-q6-256k" after it completes.',
    retryable: true,
  });
  assert.equal(metadata.recovery_class, 'provider');
  assert.equal(metadata.next_action, 'retry_turn');
  assert.equal(metadata.recovery_title, 'Model was still switching');
});

test('a load refused for GPU memory is not called a model switch', () => {
  const { vramRefusalError } = require('../services/backend/vram-load-preflight');
  const { buildTerminalErrorPayload } = require('../services/backend/chat-stream-terminal-utils');
  const payload = buildTerminalErrorPayload(vramRefusalError({ message: 'needs 22 GB' }, { error_code: 'CMP-AI-0002' }));
  const metadata = buildAssistantErrorRecoveryMetadata(payload);
  assert.equal(metadata.next_action, 'retry_turn');
  assert.equal(metadata.recovery_title, 'Not enough free GPU memory');
});

// Row 186 audit F5: a resumed turn stops because its paused call no longer matches what was asked. Nothing
// ran and nothing failed, so it is not the red "Tool failed" card with a hint to retry a tool. Payload as
// the real sidecar sends it.
test('a paused step that changed while it waited classifies as input_changed with one retry action', () => {
  const payload = {
    code: 'CMP-TOOL-0008',
    category: 'rpc',
    message: 'Continuation resume requires attention: decision_frozen_input_changed',
    retryable: false,
  };
  const metadata = buildAssistantErrorRecoveryMetadata(payload);

  assert.equal(classifyAssistantError(payload), 'input_changed');
  assert.equal(metadata.recovery_class, 'input_changed');
  assert.equal(metadata.next_action, 'retry_turn');
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), ['retry_turn']);
  assert.equal(metadata.recovery_title, 'Changed while it waited');
  assert.match(metadata.recovery_hint, /did not run/);
  // Another reason on the same code is still a tool failure.
  assert.equal(classifyAssistantError({
    ...payload, message: 'Continuation resume requires attention: decision_approval_changed',
  }), 'tool');
});

// F2 (harness session review): an approved step the sidecar preempted for plan drift never ran, so the
// card offers Continue and diagnostics, never a Retry that would replay the tools that already ran.
test('a plan_drift preempted turn classifies as approval_preempted with Continue and diagnostics, no Retry', () => {
  const payload = { status: 'preempted', terminal_subcode: 'plan_drift', retryable: true };
  const metadata = buildAssistantErrorRecoveryMetadata(payload);

  assert.equal(classifyAssistantError(payload), 'approval_preempted');
  assert.equal(metadata.recovery_class, 'approval_preempted');
  assert.equal(metadata.next_action, 'continue_turn');
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), ['continue_turn', 'open_diagnostics']);
  assert.equal(metadata.recovery_actions[0].label, 'Continue');
  assert.equal(metadata.recovery_title, 'Approved step did not run');
  assert.match(metadata.recovery_hint, /session changed while it waited/);
  // The terminal options carry the same status and subcode when the payload does not.
  assert.equal(classifyAssistantError({ retryable: false }, {
    terminalStatus: 'preempted', terminalSubcode: 'plan_drift',
  }), 'approval_preempted');
  assert.deepEqual(buildAssistantErrorRecoveryMetadata({ ...payload, retryable: false })
    .recovery_actions.map((action) => action.id), ['continue_turn', 'open_diagnostics']);
});

// Row 270: nobody answered an approval in time, so Jenny stopped. The payload as saved in a real chat.
test('an approval nobody answered classifies as approval_expired and says so', () => {
  const payload = { category: 'chat', status: 'timeout', terminal_subcode: 'approval', retryable: true,
    message: 'Turn settled with terminal status timeout.' };
  const metadata = buildAssistantErrorRecoveryMetadata(payload);

  assert.equal(metadata.recovery_class, 'approval_expired');
  assert.equal(metadata.recovery_title, 'Nobody answered in time');
  assert.equal(metadata.recovery_hint, 'Jenny waited for your answer, then stopped. Retry runs the request again.');
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), ['retry_turn', 'open_diagnostics']);
  assert.equal(classifyAssistantError({ retryable: true }, { terminalStatus: 'timeout', terminalSubcode: 'approval' }), 'approval_expired');
  // Other timeouts keep their own words.
  assert.equal(classifyAssistantError({ ...payload, terminal_subcode: 'turn' }), 'turn_deadline');
  assert.equal(classifyAssistantError({ ...payload, terminal_subcode: '', category: 'timeout' }), 'timeout');
});

test('a preempted turn with another subcode keeps its existing classification', () => {
  assert.equal(classifyAssistantError({ status: 'preempted', terminal_subcode: 'other', retryable: true }), 'retryable');
  assert.equal(classifyAssistantError({ status: 'preempted', retryable: true }), 'retryable');
  assert.equal(classifyAssistantError({ status: 'failed', terminal_subcode: 'plan_drift', retryable: true }), 'retryable');
});

// Row 166 P2 (C5): Anthropic's billing_error is its own class, not "Provider issue" with Retry first.
test('CMP-CLOUD-1005 classifies as credit_balance_low with Open Console first and View in logs last', () => {
  assert.equal(CLOUD_ERROR_CODES.CREDIT_LOW, 'CMP-CLOUD-1005');
  const payload = {
    code: CLOUD_ERROR_CODES.CREDIT_LOW,
    category: 'provider',
    message: 'provider request failed: billing_error',
    retryable: false,
  };
  const metadata = buildAssistantErrorRecoveryMetadata(payload);

  assert.equal(classifyAssistantError(payload), 'credit_balance_low');
  assert.equal(metadata.recovery_class, 'credit_balance_low');
  assert.equal(metadata.recovery_title, 'Out of API credit');
  assert.equal(metadata.recovery_hint, "Add credit on the Console's billing page, then retry.");
  assert.equal(metadata.next_action, 'open_console');
  assert.equal(metadata.next_action_label, 'Open Console');
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), ['open_console', 'retry_turn']);
});

test('the out-of-credit title is fixed copy: no payload field names the provider', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({ code: CLOUD_ERROR_CODES.CREDIT_LOW, retryable: false });
  assert.equal(metadata.recovery_title, 'Out of API credit');
});

test('a generation failure that carries CMP-CLOUD-1005 as its provider_code is also out of credit', () => {
  const payload = {
    code: 'CMP-LOOP-0003',
    category: 'provider',
    provider_code: CLOUD_ERROR_CODES.CREDIT_LOW,
    classification: 'credit_balance_low',
    retryable: false,
  };
  assert.equal(classifyAssistantError(payload), 'credit_balance_low');
  assert.equal(classifyAssistantError({ ...payload, provider_code: '', classification: '' }), 'provider');
});

test('a turn that ran out of retries on a 429 names the rate limit, not the settings', () => {
  const payload = { code: 'CMP-LOOP-0003', category: 'provider', retryable: true, message: 'model generation failed: Example request failed with status 429' };
  const titleOf = (extra) => buildAssistantErrorRecoveryMetadata({ ...payload, ...extra }).recovery_title;
  assert.equal(titleOf({ provider_code: CLOUD_ERROR_CODES.RATE_LIMITED }), 'Provider rate limit');
  assert.equal(titleOf({ classification: 'rate_limit' }), 'Provider rate limit');
  assert.equal(titleOf({}), 'Provider issue');
});

test('other CMP-CLOUD codes keep the generic provider recovery, with no Open Console action', () => {
  const metadata = buildAssistantErrorRecoveryMetadata({
    code: CLOUD_ERROR_CODES.HTTP_ERROR,
    category: 'provider',
    message: 'provider request failed with status 500',
    retryable: true,
  });
  assert.equal(metadata.recovery_class, 'provider');
  assert.equal(metadata.recovery_title, 'Provider issue');
  assert.deepEqual(metadata.recovery_actions.map((action) => action.id), ['retry_turn', 'open_settings', 'open_diagnostics']);
});
