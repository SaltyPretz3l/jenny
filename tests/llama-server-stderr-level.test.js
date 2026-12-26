'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveLlamaServerOutputLevel } = require('../services/backend/llama-server-stderr-level');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const {
  FakeChildProcess,
  closeServer,
  makeUserDataDir,
  startReadyFakeServer,
} = require('./helpers/llama-server-lifecycle-fixtures');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

const level = (line, stream = 'stderr') => resolveLlamaServerOutputLevel({ line, stream, defaultLevel: 'WARN' });

test('llama.cpp level letters map to log levels, with or without the timestamp', () => {
  assert.equal(level('0.00.047.868 I cmn  common_param: common_params_print_info: verbosity = 3'), 'INFO');
  assert.equal(level('0.34.838.467 I srv  update_chat_: model loaded'), 'INFO');
  assert.equal(level('0.00.101.002 W srv  load_model: unauthorized: Invalid API Key'), 'WARN');
  assert.equal(level('0.00.101.002 E llama_model_load: error loading model'), 'ERROR');
  assert.equal(level('0.00.101.002 D ggml_backend: probing'), 'DEBUG');
  assert.equal(level('I srv  main: server is listening'), 'INFO');
});

test('per-slot progress ticks are dropped from logs but not from the output feed', () => {
  assert.equal(level('239.35.353.848 I slot print_timing: id  1 | task 543478 | n_gen = 274, tg = 45.29 t/s'), null);
  assert.equal(level('slot print_timing: id  1 | task 5 | n_gen = 10'), null);
  assert.equal(level('0.00.101.002 W slot print_timing: id 0 | task 1 | something odd'), 'WARN');
  assert.equal(level('1.02.000.001 I slot      release: id  0 | task 12 | stop processing: n_past = 4096, truncated = 1'), 'INFO');
  assert.equal(level('prompt eval time =     120.51 ms /    42 tokens'), 'DEBUG');
});

test('routine per-request decode chatter is DEBUG so it stays off disk', () => {
  assert.equal(level('0.34.838.467 I slot get_availabl: id  3 | task -1 | selected slot by LRU'), 'DEBUG');
  assert.equal(level('1.02.000.001 I slot print_timing: id  0 | task 12 |'), null);
  assert.equal(level('1.02.000.001 I srv  log_server_r: request: POST /completion 127.0.0.1 200'), 'DEBUG');
  assert.equal(level('I srv  update_slots: all slots are idle'), 'DEBUG');
  assert.equal(level('prompt eval time =     120.51 ms /    42 tokens'), 'DEBUG');
  assert.equal(level('slot launch_slot_: id  0 | task 7 | processing task'), 'DEBUG');
  assert.equal(level('0.00.101.002 W slot update_slots: context shift disabled'), 'WARN', 'an unlisted warning is never demoted');
  assert.equal(level('1.02.000.001 I slot      release: id  0 | task 12 | stop processing: n_past = 4096, truncated = 1'), 'INFO', 'a context-exhausted stop stays on disk');
  assert.equal(level('1.02.000.001 I slot      release: id  0 | task 12 | stop processing: n_past = 812, truncated = 0'), 'DEBUG');
  assert.equal(level('I srv  main: server is listening'), 'INFO');
});

test('the W and E lines of a healthy start are INFO; any other wording keeps its level', () => {
  for (const line of [
    '0.00.187.046 W srv  server_setup: --no-chat-input-special is experimental and not a security feature, do not rely on it to prevent prompt injection',
    "0.01.746.356 W load: setting token '<|message|>' (200023) attribute to USER_DEFINED (16), old attributes: 8",
    '0.06.073.467 W load_hparams: image max tokens is capped to 1024 by default, the model supports up to 4096',
    '0.06.073.472 W load_hparams: use --image-max-tokens to raise it, this needs more memory',
    '0.10.260.004 W srv          init: chat template supports preserving reasoning, it is enabled by default (may use more tokens, disable via --no-reasoning-preserve)',
    '0.01.338.751 W operator(): failed to measure the memory of the extra model, fitting without it: failed to create llama_context from model',
    '0.01.233.768 E llama_init_from_model: failed to initialize the context: dflash requires ctx_other to be set (this warning is normal during memory fitting)',
  ]) assert.equal(level(line), 'INFO', line);
  assert.equal(level('24.51.956.257 W slot create_check: id  0 | task 36055 | erasing old context checkpoint (pos_min = 144184, pos_max = 146387, n_tokens = 146388, size = 81.485 MiB)'), 'DEBUG');
  assert.equal(level('0.01.233.768 E llama_init_from_model: failed to initialize the context: failed to allocate compute buffers'), 'ERROR');
  assert.equal(level('0.01.338.751 W operator(): failed to measure the memory of the extra model, fitting without it: out of memory'), 'WARN');
  assert.equal(level('0.01.746.356 W load: missing pre-tokenizer type'), 'WARN');
});

test('unlettered stderr falls back to the embedded llama.cpp classifier', () => {
  assert.equal(level('srv  load_model: loading model'), 'INFO');
  assert.equal(level('cudaMalloc failed: out of memory'), 'ERROR');
  assert.equal(level('something unexpected failed to parse'), 'WARN');
  assert.equal(level('plain stdout line', 'stdout'), 'WARN', 'non-stderr keeps the caller default');
});

test('an exit Jenny requested logs INFO; an unrequested exit stays WARN', async () => {
  const requestedLogs = [];
  const requestedChild = new FakeChildProcess(41101);
  requestedChild.kill = () => { setImmediate(() => requestedChild.emit('exit', null, 'SIGTERM')); };
  const requested = await startReadyFakeServer({
    userDataPath: makeUserDataDir('jenny-llama-exit-requested-'), child: requestedChild, logs: requestedLogs,
  });
  try {
    await requested.handle.stop({ timeoutMs: 1000 });
  } finally {
    await closeServer(requested.server);
  }
  const requestedExit = requestedLogs.find((entry) => entry.event === 'llama.server.exited');
  assert.equal(requestedExit.level, 'INFO');
  assert.equal(requestedExit.details.requested, true);

  const crashLogs = [];
  const crashChild = new FakeChildProcess(41102);
  const crashed = await startReadyFakeServer({
    userDataPath: makeUserDataDir('jenny-llama-exit-crash-'), child: crashChild, logs: crashLogs,
  });
  try {
    crashChild.emit('exit', 3221225477, null);
  } finally {
    await closeServer(crashed.server);
  }
  const crashExit = crashLogs.find((entry) => entry.event === 'llama.server.exited');
  assert.equal(crashExit.level, 'WARN');
  assert.equal(crashExit.details.requested, false);
});
