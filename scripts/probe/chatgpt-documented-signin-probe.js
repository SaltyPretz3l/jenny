#!/usr/bin/env node
'use strict';
// Owner-run probe for row 213 P0 (the documented ChatGPT sign-in plan, section 6). It tries
// OpenAI's documented "Sign in with ChatGPT" flow once and prints a report. Plain Node with no Electron and no
// dependency, so it cannot reach Jenny's profile or secure store; every token lives in memory only.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  API_ORIGIN,
  AUTH_ORIGIN,
  PRODUCTION_ORIGINS,
  ProbeError,
  checkAllowedUrl,
  createVault,
  token,
} = require('./chatgpt-documented-signin-probe-transport');
const {
  INFERENCE_STEPS,
  STEP_ORDER,
  discoveryStep,
  exchangeStep,
  idTokenStep,
  identityStep,
  record,
  registrationStep,
  scopesStep,
  signInStep,
  skipRemaining,
} = require('./chatgpt-documented-signin-probe-signin');
const {
  REVOKE_DEADLINE_MS,
  fieldSteps,
  modelsStep,
  planHeadersStep,
  refreshStep,
  revocationStep,
  turnSteps,
} = require('./chatgpt-documented-signin-probe-api');

const LISTEN_PORTS = Object.freeze([1455, 1457]);
const DEFAULT_SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const STOP_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']);

const HELP_TEXT = `Jenny probe: try OpenAI's documented "Sign in with ChatGPT" once (row 213, phase P0).

How to run it
  1. Open a terminal window in the Jenny folder.
  2. Run this one command:
       node scripts/probe/chatgpt-documented-signin-probe.js --out chatgpt-p0-report.txt
  3. The probe prints a sign-in link. Open it in your own browser (add --open to have it opened for you).
  4. Sign in to ChatGPT. When OpenAI asks whether Jenny may use your ChatGPT plan, allow it.
  5. The browser tab then says you can close it. The probe runs its checks and prints a report.
     If the tab shows an error page instead and its address starts with http://127.0.0.1, copy that
     whole address, paste it into the terminal and press Enter. Pasting works only when the probe runs
     in an interactive terminal window.

  It takes one to four minutes after you sign in: OpenAI may ask the probe to wait up to two minutes
  before it tries a token refresh. The sign-in link waits up to five minutes for you.
  It sends about 20 requests: 12 short model requests, which count against your ChatGPT plan, plus
  sign-in, model-list, refresh and revocation calls.
  It stores nothing: no sign-in is saved, Jenny's profile and settings are not touched, and the
  sign-in is revoked at the end. The only file it writes is the report you name with --out; it never
  overwrites an existing file. The report shows no token, no email and no account id. Paste it into
  section 10 of row 213's documented ChatGPT sign-in plan, then delete the report file.
  Jenny may stay listed under connected apps in your ChatGPT settings; you can remove it there.
  To stop early press Ctrl+C once. The probe then revokes the sign-in, which takes a few seconds;
  further presses are ignored until it has finished. Closing the terminal window is treated the same
  way, but Windows may end the probe before the revocation is done, so stop with Ctrl+C. If you did
  close the window, disconnect Jenny under connected apps in your ChatGPT settings.

Options
  --out <file>      Also save the report to this new file.
  --open            Open the sign-in link in your default browser.
  --model <name>    Use this model for the test requests instead of the first one listed.
  --timeout <sec>   How long to wait for the sign-in (default 300, 30 to 1800).
  --help            Show this text.`;

class UsageError extends Error {}

function openBrowser(url, stderr) {
  const [command, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => stderr('The browser could not be opened; open the link above yourself.\n'));
    child.unref();
  } catch {
    stderr('The browser could not be opened; open the link above yourself.\n');
  }
}

function createContext({ options = {}, io = {}, _test = {}, cancelSignal = null }) {
  const internal = _test || {};
  const authBase = internal.authBase ? new URL(internal.authBase).origin : AUTH_ORIGIN;
  const apiBase = internal.apiBase ? new URL(internal.apiBase).origin : API_ORIGIN;
  const cancel = new AbortController();
  if (cancelSignal?.aborted) cancel.abort();
  cancelSignal?.addEventListener('abort', () => cancel.abort(), { once: true });
  const vault = createVault();
  const stderr = io.stderr || ((text) => process.stderr.write(text));
  return {
    authBase,
    apiBase,
    origins: [authBase, apiBase],
    fetchImpl: internal.fetchImpl || globalThis.fetch,
    listenPorts: internal.listenPorts || LISTEN_PORTS,
    onAuthorizeUrl: internal.onAuthorizeUrl || ((url) => options.open && openBrowser(url, stderr)),
    afterStep: internal.afterStep || null,
    requestDeadlineMs: internal.requestDeadlineMs || 0,
    signInTimeoutMs: options.signInTimeoutMs || DEFAULT_SIGN_IN_TIMEOUT_MS,
    model: options.model || '',
    stdin: io.stdin || null,
    io: { stderr: (text) => stderr(vault.redact(text)) },
    vault,
    signal: cancel.signal,
    hooksLive: true,
    requestCount: 0,
    steps: [],
    outcome: '',
    discovery: null,
    tokens: { access: '', refresh: '', id: '' },
    tokenBody: {},
    tokenReceivedAt: 0,
    clientId: '',
    accountId: '',
    accepted: new Set(),
    okHeaders: null,
  };
}

async function runSteps(ctx) {
  if (!(await discoveryStep(ctx))) {
    ctx.outcome = 'not_evaluated';
    return;
  }
  const callback = await signInStep(ctx);
  if (!callback) {
    ctx.outcome = 'not_evaluated';
    return;
  }
  const registration = registrationStep(ctx, callback);
  if (!registration) return;
  if (!(await exchangeStep(ctx, callback, registration === 'fallback'))) return;
  if (!scopesStep(ctx, callback)) {
    skipRemaining(ctx, 'stop rule: plan permission not granted');
    return;
  }
  identityStep(ctx, idTokenStep(ctx, callback));
  await modelsStep(ctx);
  if (!ctx.model) {
    skipRemaining(ctx, 'no model to call (pass --model <name>)', INFERENCE_STEPS);
  } else if (await fieldSteps(ctx)) {
    await turnSteps(ctx);
    planHeadersStep(ctx);
  } else {
    skipRemaining(ctx, 'the minimal documented request was refused', INFERENCE_STEPS);
  }
  await refreshStep(ctx);
}

const OUTCOMES = new Set(['registration_refused', 'plan_permission_not_granted', 'exchange_refused', 'exchange_incomplete', 'not_evaluated']);

function stopRuleOf(ctx) {
  if (OUTCOMES.has(ctx.outcome)) return ctx.outcome;
  if (!ctx.steps.some((entry) => entry.name === 'scopes')) return 'not_evaluated';
  return ctx.steps.every((entry) => entry.result === 'PASS') ? 'all_passed' : 'steps_failed';
}

function stopRuleWords(ctx, rule) {
  const held = 'Stop here: row 213 is held with this report as its reason.';
  const words = {
    registration_refused: `Stop rule: registration refused. ${held}`,
    plan_permission_not_granted: `Stop rule: plan permission not granted. ${held}`,
    exchange_refused: 'Stop rule: not triggered: code exchange refused, registration accepted. The row is not held; bring this report back before P1.',
    exchange_incomplete: 'Stop rule: not triggered: the token response was incomplete (see token exchange). Bring this report back before P1.',
    all_passed: 'Stop rule: all steps passed. P1 and P2 may start.',
    not_evaluated: 'Stop rule: not evaluated. The probe stopped before the sign-in could be judged (see the first FAIL line); run it again.',
  };
  if (words[rule]) return words[rule];
  const open = ctx.steps.filter((entry) => entry.result !== 'PASS').map((entry) => entry.label);
  return `Stop rule: not triggered (registration accepted, plan permission not refused). ${open.length} step(s) did not pass: ${open.join('; ')}. Read them before P1 and P2.`;
}

function formatReport(ctx, rule) {
  const rows = [...ctx.steps].sort((a, b) => (STEP_ORDER.get(a.name) ?? 999) - (STEP_ORDER.get(b.name) ?? 999));
  const lines = [
    'Jenny row 213 P0 probe report (documented ChatGPT sign-in plan, section 6)',
    `Run (UTC): ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}`,
    `Hosts: ${ctx.origins.join(', ')}; requests sent: ${ctx.requestCount}`,
    `Model used for the requests: ${ctx.model || 'none'}`,
    'No token, email or account id is printed; a token appears only as its length and a SHA-256 prefix.',
    'Server error messages appear only as their length; codes and params are shown.',
    '',
    `${'RESULT'.padEnd(8)}${'STEP'.padEnd(42)}${'HTTP'.padEnd(6)}SUMMARY`,
  ];
  for (const entry of rows) {
    lines.push(`${entry.result.padEnd(8)}${entry.label.padEnd(42)}${String(entry.status).padEnd(6)}${entry.summary}`);
    for (const detail of entry.details) lines.push(`${' '.repeat(10)}${detail}`);
  }
  lines.push('', stopRuleWords(ctx, rule));
  return lines.join('\n');
}

async function runProbe({ options = {}, io = {}, _test = {}, cancelSignal = null } = {}) {
  const ctx = createContext({ options, io, _test, cancelSignal });
  try {
    await runSteps(ctx);
  } catch (error) {
    ctx.hooksLive = false;
    record(ctx, 'interrupted', 'FAIL', '-', error instanceof ProbeError ? error.message : `unexpected ${token(error?.name) || 'error'}`);
    skipRemaining(ctx, 'run interrupted');
    if (!ctx.outcome && !ctx.steps.some((entry) => entry.name === 'scopes' && entry.result !== 'FAIL')) ctx.outcome = 'not_evaluated';
  } finally {
    ctx.hooksLive = false;
    await revocationStep(ctx);
  }
  const stopRule = stopRuleOf(ctx);
  const report = ctx.vault.redact(formatReport(ctx, stopRule));
  ctx.tokens = { access: '', refresh: '', id: '' };
  return { report, exitCode: stopRule === 'all_passed' ? 0 : 1, steps: ctx.steps, stopRule };
}

function parseArgs(argv) {
  const parsed = { help: false, open: false, outPath: '', model: '', signInTimeoutMs: DEFAULT_SIGN_IN_TIMEOUT_MS };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = String(argv[index]);
    if (!raw.startsWith('-')) {
      // Not echoed: a pasted callback address would carry the authorization code.
      throw new UsageError('Unexpected argument (not shown, in case it is a sign-in address).');
    }
    const eq = raw.indexOf('=');
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const value = () => {
      if (eq > 0) return raw.slice(eq + 1);
      const next = argv[index + 1];
      if (next === undefined || String(next).startsWith('--')) throw new UsageError(`${flag} needs a value.`);
      index += 1;
      return String(next);
    };
    if (flag === '--help' || flag === '-h') parsed.help = true;
    else if (flag === '--open') parsed.open = true;
    else if (flag === '--out') parsed.outPath = path.resolve(value());
    else if (flag === '--model') {
      parsed.model = token(value(), 128);
      if (!parsed.model) throw new UsageError('--model needs a model name such as gpt-6.1-sol.');
    } else if (flag === '--timeout') {
      const seconds = Number(value());
      if (!Number.isInteger(seconds) || seconds < 30 || seconds > 1800) throw new UsageError('--timeout takes whole seconds from 30 to 1800.');
      parsed.signInTimeoutMs = seconds * 1000;
    } else if (flag.startsWith('--') && token(flag, 64)) {
      throw new UsageError(`Unknown option: ${flag}`);
    } else {
      throw new UsageError('Unexpected argument (not shown, in case it is a sign-in address).');
    }
  }
  return parsed;
}

// The second parameter is for tests only; the command line has no way to reach it.
async function main(argv, internal = {}) {
  const io = internal.io || { stdin: process.stdin.isTTY ? process.stdin : null };
  const stdout = io.stdout || ((text) => process.stdout.write(text));
  const stderr = io.stderr || ((text) => process.stderr.write(text));
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr(`${error.message}\nRun with --help to see the options.\n`);
    return 2;
  }
  if (args.help) {
    stdout(`${HELP_TEXT}\n`);
    return 0;
  }
  if (args.outPath && fs.existsSync(args.outPath)) {
    stderr(`The report file ${args.outPath} already exists. Choose another name or delete it first.\n`);
    return 2;
  }
  const cancel = new AbortController();
  let stopping = false;
  // Every stop signal is the same request: revoke, then exit. Later ones are ignored so a second Ctrl+C
  // cannot cut the revocation short; the wind-down is bounded by the request and revocation deadlines.
  const onSignal = () => {
    if (stopping) {
      stderr('Already stopping: the sign-in is being revoked; this takes a few seconds.\n');
      return;
    }
    stopping = true;
    stderr('\nStopping: the sign-in is revoked first; further stop signals are ignored until that is done.\n');
    cancel.abort();
  };
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  try {
    const result = await runProbe({ options: args, io: { ...io, stdout, stderr }, _test: internal._test, cancelSignal: cancel.signal });
    stdout(`${result.report}\n`);
    if (args.outPath) {
      try {
        fs.writeFileSync(args.outPath, `${result.report}\n`, { encoding: 'utf8', flag: 'wx' });
        stderr(`Report saved to ${args.outPath}\n`);
      } catch (error) {
        stderr(error?.code === 'EEXIST' ? `${args.outPath} appeared while the probe ran, so it was not overwritten; copy the report from above.\n`
          : `The report could not be saved (${token(error?.code) || 'error'}); copy it from above.\n`);
        return 1;
      }
    }
    return result.exitCode;
  } finally {
    for (const signal of STOP_SIGNALS) process.removeListener(signal, onSignal);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, () => {
    process.stderr.write('The probe stopped on an unexpected error.\n');
    process.exitCode = 1;
  });
}

module.exports = {
  HELP_TEXT,
  PRODUCTION_ORIGINS,
  REVOKE_DEADLINE_MS,
  checkAllowedUrl,
  main,
  parseArgs,
  runProbe,
};
