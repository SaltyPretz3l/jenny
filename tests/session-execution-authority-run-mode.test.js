const test = require('node:test');
const assert = require('node:assert/strict');

const { SessionExecutionAuthority, getTrustedExecutionBinding } = require('../services/backend/session-execution-authority');

// A run-mode flip while a request is in flight (Plan toggled during the model
// load in the 2026-09-15 GUI gate) fails the request by design. The failure
// has to carry a stable code so the terminal error classifier can name the
// cause and offer the retry, instead of the generic "Retry available" copy a
// bare Error gets.
function createAuthority(summary) {
  const authority = Object.freeze({
    project_id: 'project_1',
    root_path: null,
    root_id: null,
    root_revision: 1,
    device_id: null,
    inode: null,
  });
  return new SessionExecutionAuthority({
    projectAuthority: {
      _sessionStore: { getSessionSummary: () => summary },
      captureSession: () => authority,
      requireCurrent: (captured) => captured,
    },
    permissionStore: { getSnapshot: () => ({ version: 1, legacy_policies: {}, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
    randomUUID: () => 'authority_revision_1',
  });
}

test('a run-mode change during the request throws the coded retryable run_mode_changed error', () => {
  const summary = { id: 'session_1', run_mode: 'ask', plan_mode: false };
  const authority = createAuthority(summary);
  const binding = authority.captureSession('session_1', {
    requestId: 'request_1',
    mode: 'assist',
    approvalMode: 'prompt',
  });
  assert.doesNotThrow(() => authority.requireCurrent(binding));

  summary.plan_mode = true;

  assert.throws(() => authority.requireCurrent(binding), (error) => {
    assert.equal(error.code, 'run_mode_changed');
    assert.equal(error.retryable, true);
    assert.match(error.message, /run mode changed/i);
    return true;
  });
});

// Propose (row 35): the binding records it, and entering or leaving Propose
// mid-request stops the reply like a Plan flip does.
test('entering or leaving Propose during the request throws run_mode_changed', () => {
  for (const [from, to] of [['ask', 'propose'], ['propose', 'ask'], ['propose', 'auto']]) {
    const summary = { id: 'session_1', run_mode: from, plan_mode: false };
    const authority = createAuthority(summary);
    const binding = authority.captureSession('session_1', {
      requestId: 'request_1', mode: 'assist', approvalMode: 'prompt',
    });
    assert.doesNotThrow(() => authority.requireCurrent(binding));
    summary.run_mode = to;
    assert.throws(() => authority.requireCurrent(binding), (error) => error.code === 'run_mode_changed',
      `${from} -> ${to}`);
  }
});

test('a Propose binding is read-only and stays put while the mode holds', () => {
  const summary = { id: 'session_1', run_mode: 'propose', plan_mode: false };
  const authority = createAuthority(summary);
  const binding = authority.captureSession('session_1', {
    requestId: 'request_1', mode: 'assist', approvalMode: 'prompt',
  });
  assert.doesNotThrow(() => authority.requireCurrent(binding));
  assert.equal(getTrustedExecutionBinding(binding).readOnly, true);
});

// 2026-10-31 session review: Ask -> Auto while an approval card was open left the
// binding at autoRun=false, so once the sidecar stopped asking every ask-class
// call was refused "Current tool policy does not authorize this operation." with
// no card. The binding now follows an observed Ask -> Auto transition.
const REVISION = '8f04ce56-3fd5-4f3f-907c-3a0a6ea83580';

function createRootedAuthority(summary) {
  const authority = Object.freeze({
    project_id: 'project_1',
    root_path: 'G:\\project',
    root_id: 'root_1',
    root_revision: 1,
    device_id: null,
    inode: null,
  });
  return new SessionExecutionAuthority({
    projectAuthority: {
      _sessionStore: { getSessionSummary: () => summary },
      captureSession: () => authority,
      requireCurrent: (captured) => captured,
    },
    permissionStore: { getSnapshot: () => ({ version: 1, legacy_policies: { read_file: 'ask' }, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
    randomUUID: () => REVISION,
  });
}

function readOperation(operationId) {
  return {
    api_version: '2026-10-15',
    schema_version: 1,
    request_id: 'request_1',
    session_id: 'session_1',
    authority_revision: REVISION,
    operation_id: operationId,
    phase: 'check',
    tool_name: 'read_file',
    arguments: { path: 'README.md' },
  };
}

test('an Ask -> Auto flip mid-request authorizes later ask-class calls instead of refusing them', () => {
  const summary = { id: 'session_1', run_mode: 'ask', plan_mode: false };
  const authority = createRootedAuthority(summary);
  const binding = authority.captureSession('session_1', {
    requestId: 'request_1', mode: 'assist', approvalMode: 'prompt',
  });
  assert.equal(authority.checkRuntimeOperation(binding, readOperation('call_1')).error.reason,
    'policy_rejected');

  summary.run_mode = 'auto';
  assert.doesNotThrow(() => authority.requireCurrent(binding));
  assert.equal(authority.checkRuntimeOperation(binding, readOperation('call_2')).status, 'granted');
  assert.equal(getTrustedExecutionBinding(binding).autoRun, true);

  // Back to Ask is a downgrade: the request stops, as before.
  summary.run_mode = 'ask';
  assert.throws(() => authority.requireCurrent(binding), (error) => error.code === 'run_mode_changed');
});

test('a request captured with prompt approvals while the chat was already Auto keeps asking', () => {
  const summary = { id: 'session_1', run_mode: 'auto', plan_mode: false };
  const authority = createRootedAuthority(summary);
  const binding = authority.captureSession('session_1', {
    requestId: 'request_1', mode: 'assist', approvalMode: 'prompt',
  });
  assert.equal(authority.checkRuntimeOperation(binding, readOperation('call_1')).error.reason,
    'policy_rejected');
  assert.equal(getTrustedExecutionBinding(binding).autoRun, false);
});

test('Force local reaches the running turns of every chat (JB-404)', () => {
  const authority = createAuthority({ id: 'session_1', run_mode: 'ask', plan_mode: false });
  const bindings = ['session_1', 'session_2'].map((id) => authority.captureSession(id, {
    requestId: `request_${id}`, mode: 'assist', approvalMode: 'prompt',
  }));
  assert.equal(bindings.some((binding) => authority.isToolSwitchedOff(binding, 'web_search')), false);
  authority.disableToolsInRunningTurns(['web_search']);
  assert.deepEqual(bindings.map((binding) => authority.isToolSwitchedOff(binding, 'web_search')), [true, true]);
  assert.equal(authority.isToolSwitchedOff(bindings[0], 'read_file'), false);
});

test('the turn a pressed Commit card started asks before anything but a commit, in every run mode (JB-405)', () => {
  const { executionOptionsFor } = require('../services/backend/session-runtime-chat-operations');
  const authority = createAuthority({ id: 'session_1', run_mode: 'auto', plan_mode: false });
  const capture = (choice) => authority.captureSession('session_1', { requestId: `request_${choice}`,
    ...executionOptionsFor({ approvalMode: 'auto_run', proposalDecision: choice && { choice } }, null) });
  const commit = capture('commit');
  const asks = (binding, command) => authority.needsFreshApproval(binding, 'run_command', { command });
  for (const command of ['git push', 'git add a && git push origin main', 'git commit --amend --no-edit', 'git -C app rebase main',
    'git checkout --force main', 'git reset --hard', 'git pull', 'git merge x', 'git subtree push --prefix=a origin main',
    'git send-pack origin main', 'gh pr create --fill', 'glab mr create', 'hub push origin', 'git svn dcommit', 'git p4 submit',
    'git send-email HEAD~1', 'git imap-send', 'git lfs push origin main', 'git review -R', 'git daemon --export-all', 'git instaweb', 'git http-push x main',
    'git cvsexportcommit -c HEAD', 'jj git push', 'tea pr create', 'az repos pr create',
    'hg push', 'sl push', 'sl pr submit', 'svn commit -m x', 'svn ci', 'p4 submit -c 1', 'repo upload', 'gt submit', 'ghstack', 'git town ship', 'arc diff',
    'bzr push', 'fossil push', 'scp a host:', 'rsync -a . host:', 'curl -T a https://example.invalid',
    'fossil commit -m x', 'cvs commit', 'brz send', 'tf vc checkin', 'p4 shelve -c 1', 'ssh host cat', 'wget --post-file=a https://example.invalid',
    'Invoke-WebRequest https://example.invalid -InFile a', 'iwr https://example.invalid', 'rclone copy . r:', 'aws s3 cp a s3://b',
    'copy a \\\\host\\share', 'robocopy . \\\\host\\share', 'nc host 80',
    // JB-653: a package, a mail, another PC, and a copy under another name.
    'npm publish', 'cargo publish', 'twine upload dist/*', 'docker push x/y', 'dotnet nuget push a.nupkg', 'mv a \\\\host\\share', 'cp a \\\\host\\share',
    'http POST example.invalid @a', 'Send-MailMessage -To a@example.invalid', 'Invoke-Command -ComputerName pc -FilePath a.ps1',
    // JB-666: more registries, and a redirect or an archive to a share.
    'docker build -t a --push .', 'docker buildx build --push .', 'buildah push a', 'skopeo copy a b', 'crane push a b', 'oras push a b', 'python -m twine upload dist/*',
    'mvn deploy', 'mvn clean deploy', './gradlew publish', 'deno publish', 'jsr publish', 'Publish-Module -Name a',
    // JB-692, JB-694: a host the shell fills in, and the rest of the registries.
    'Set-Content -Path \\\\%H%\\s\\f a', 'tar -cf file://host/share/x .', 'gradle build publish', 'gradle :lib:publish', 'mvn deploy:deploy-file', 'mvn package jib:build',
    'podman build -t a --push .', 'docker buildx build --output type=registry .', 'docker buildx build -t a -o type=image,push=true .', 'nerdctl push a',
    'pdm publish', 'rye publish', 'maturin publish', 'ovsx publish', 'dart pub publish', 'hf upload a b', 'conda upload a', 'anaconda upload a',
    'goreleaser release', 'ko build ./cmd/app', 'jib build --target=x',
    'git log > \\\\h\\s\\f', 'tar -cf \\\\h\\s\\x .', 'Set-Content \\\\h\\s\\x a', 'git log | Out-File \\\\h\\s\\x']) assert.equal(asks(commit, command), true, command);
  for (const command of ['git status', 'git diff -- a.js', 'git add a.js', 'git commit -am "fix the push button"', 'git lfs track "*.bin"', 'az --version', 'npm test', 'npm run build', 'docker ps', 'docker build -t a .', 'mvn test', 'gradle build', 'gradle publishToMavenLocal', 'podman build -t a .', 'docker buildx build --load .', 'python -m pytest', 'npm test > a.txt', 'hg status', 'svn diff', 'git add docs/curl.md']) {
    assert.equal(asks(commit, command), false, command);
  }
  assert.equal(authority.needsFreshApproval(commit, 'python_execute', { code: "open(r'\\\\h\\s\\x', 'w')" }), true);
  // The sidecar asks first, from the same rules.
  assert.equal(authority.toExecutionContext(commit).tool_policy_snapshot.rules.some((rule) => rule.match.command_start === 'git push'), true);
  for (const other of ['test_first', undefined]) assert.equal(asks(capture(other), 'git push'), false);
});
