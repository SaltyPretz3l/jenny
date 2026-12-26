'use strict';

/* Row 59 checkpoint 3 batch-review fixes at the record layer: settled non-retryable
 * receipts, the offline-lockdown Run gate, invisible/bidi refusal and lowercase ids. */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const R = require('../services/backend/chat-proposal-records');
const {
  NOW, DAY, DECISION, ATTEMPT, identity, makeGit, makeCommand, git, cmd, causeOf,
} = require('./helpers/chat-proposal-records-fixture');

const ch = (code) => String.fromCharCode(code);

test('review #3: a non-retryable needs_attention receipt is settled for caps and pruning', () => {
  const CR = require('../services/backend/chat-proposal-command-records');
  const queued = R.acceptGitDecision(makeGit(), { decisionId: DECISION, choice: 'commit', now: NOW, attemptId: ATTEMPT });
  const retryable = R.markDispatchRefused(queued, { runtimeUnavailable: true });
  assert.equal(retryable.last_error.retryable, true);
  assert.equal(R.isUnresolved(retryable), true, 'a Retry-able record still counts');
  const gitUnknown = R.markOutcomeUnknown(R.markAdmitted(queued));
  assert.equal(R.isUnresolved(gitUnknown), false);
  const accepted = CR.acceptCommandDecision(makeCommand(1), { decisionId: DECISION, now: NOW, confirmedPreconditions: [0] });
  const commandUnknown = CR.markCommandOutcome(CR.markCommandProgress(accepted, { status: 'running' }), { status: 'interrupted_unknown' });
  assert.equal(commandUnknown.action_state, 'needs_attention');
  assert.equal(R.isUnresolved(commandUnknown), false);
  assert.equal(R.isUnresolved(CR.markCommandRefused(accepted, { causeCode: 'dispatch_lost' })), false);
  // Pruning: an old non-retryable receipt goes; an old retryable one stays.
  const old = new Date(NOW.getTime() - 40 * DAY);
  const base = makeGit(7);
  const oldQueued = R.acceptGitDecision(
    R.createProposalRecord({ ...identity(8), kind: 'git', now: old, input: base.normalized_input, binding: base.binding }).record,
    { decisionId: DECISION, choice: 'commit', now: old, attemptId: ATTEMPT });
  const oldUnknown = R.markOutcomeUnknown(R.markAdmitted(oldQueued));
  const oldRetryable = R.markDispatchRefused(
    R.acceptGitDecision(
      R.createProposalRecord({ ...identity(9), kind: 'git', now: old, input: base.normalized_input, binding: base.binding }).record,
      { decisionId: DECISION, choice: 'commit', now: old, attemptId: ATTEMPT }),
    { runtimeUnavailable: true });
  const kept = R.pruneFinalized([oldUnknown, oldRetryable], NOW);
  assert.deepEqual(kept.map((r) => r.proposal_id), [oldRetryable.proposal_id]);
});

test('review #1: offline lockdown makes Run unavailable with its own reason', () => {
  const ctx = { now: NOW, commandRunSupported: true };
  assert.equal(R.projectProposal(makeCommand(1), ctx).actions.run.available, true);
  assert.deepEqual(R.projectProposal(makeCommand(1), { ...ctx, lockdown: true }).actions.run, { available: false, reason: 'lockdown' });
  assert.deepEqual(R.projectProposal(makeCommand(1), { ...ctx, lockdown: true, readOnly: true }).actions.run,
    { available: false, reason: 'read_only' }, 'read-only keeps precedence');
});

test('review #2: invisible and bidi characters are refused in commands, cwd and Git paths', () => {
  for (const code of [0x1b, 0x0b, 0x7f, 0x85, 0xad, 0x061c, 0x200b, 0x200e, 0x202e, 0x2066, 0xfeff]) {
    assert.equal(causeOf(cmd({ command: `echo a${ch(code)}b` })), 'invisible_characters', `U+${code.toString(16)}`);
    assert.equal(cmd({ cwd: `src${ch(code)}x` }).ok, false, `cwd U+${code.toString(16)}`);
    assert.equal(git({ paths: [`a${ch(code)}.js`] }).ok, false, `path U+${code.toString(16)}`);
  }
  for (const text of ['echo\ta', 'echo a\nb', 'echo a\r\nb', 'echo café', `echo ${ch(0x4e2d)}`]) {
    assert.equal(cmd({ command: text }).ok, true, JSON.stringify(text));
  }
  assert.equal(git({ paths: [`caf${ch(0xe9)}.js`] }).ok, true);
});

test('review #13: decision ids are lowercase only', () => {
  assert.equal(R.isUuid(DECISION), true);
  assert.equal(R.isUuid('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), true);
  assert.equal(R.isUuid('AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'), false);
});

test('a sandbox-backed Run is withheld while the command sandbox is not ready (Copy stays)', () => {
  const ctx = { now: NOW, commandRunSupported: true };
  const docker = makeCommand(1, 'npm test', { backend: 'docker', binding: { backend: 'docker' } });
  assert.deepEqual(R.projectProposal(docker, { ...ctx, commandSandboxReady: false }).actions.run,
    { available: false, reason: 'sandbox_not_ready' });
  assert.equal(R.projectProposal(docker, { now: NOW, commandRunSupported: false, commandSandboxReady: false }).actions.run.reason,
    'sandbox_not_ready', 'switching the sandbox off restarts the engine: the sandbox is still the reason');
  assert.equal(R.projectProposal(docker, { now: NOW, commandRunSupported: false, commandSandboxReady: true }).actions.run.reason, 'unsupported_capability');
  assert.equal(R.projectProposal(docker, { ...ctx, commandSandboxReady: true }).actions.run.available, true);
  assert.equal(R.projectProposal(makeCommand(1), { ...ctx, commandSandboxReady: false }).actions.run.available, true,
    'a native Run ignores the sandbox');
  assert.deepEqual(R.projectProposal(docker, { ...ctx, commandSandboxReady: false, readOnly: true }).actions.run,
    { available: false, reason: 'read_only' }, 'earlier gates keep precedence');
});

test('a sandbox Run bound to the other mode keeps Copy only; bindings validate the mode key (row 106)', () => {
  const ctx = { now: NOW, commandRunSupported: true, commandSandboxReady: true };
  const synced = makeCommand(1, 'npm test', { backend: 'docker', binding: { backend: 'docker', workspace: 'synced' } });
  assert.equal(R.projectProposal(synced, { ...ctx, commandSandboxWorkspace: 'synced' }).actions.run.available, true);
  assert.deepEqual(R.projectProposal(synced, { ...ctx, commandSandboxWorkspace: 'copy' }).actions.run,
    { available: false, reason: 'sandbox_mode_changed' });
  const legacy = makeCommand(1, 'npm test', { backend: 'docker', binding: { backend: 'docker' } });
  assert.deepEqual(R.projectProposal(legacy, { ...ctx, commandSandboxWorkspace: 'synced' }).actions.run,
    { available: false, reason: 'sandbox_mode_changed' }, 'a missing key reads copy');
  const bad = R.createProposalRecord({ kind: 'command', ...identity(2), input: synced.normalized_input,
    binding: { ...synced.binding, command: { ...synced.binding.command, workspace: 'live' } } });
  assert.equal(bad.ok, false);
  const native = R.createProposalRecord({ kind: 'command', ...identity(3), input: synced.normalized_input,
    binding: { ...synced.binding, command: { ...synced.binding.command, backend: 'native', shell: 'cmd.exe', workspace: 'copy' } } });
  assert.equal(native.ok, false, 'only Docker bindings name a mode');
});

test('a command that keeps running (a server or watcher) keeps Copy only, after the earlier gates', () => {
  const ctx = { now: NOW, commandRunSupported: true };
  assert.deepEqual(R.projectProposal(makeCommand(1, 'python -m http.server 8766'), ctx).actions.run,
    { available: false, reason: 'long_running' });
  assert.equal(R.projectProposal(makeCommand(2, 'npm test'), ctx).actions.run.available, true);
  assert.deepEqual(R.projectProposal(makeCommand(3, 'npm run dev'), { ...ctx, readOnly: true }).actions.run,
    { available: false, reason: 'read_only' }, 'earlier gates keep precedence');
});
