'use strict';

// Row 214 Q7: a write or edit of a credential file is shown and stored as "contents hidden".
// The cases that belong to one older surface (diff metadata, the approval, the stored row, the phone's
// diff and snapshot) sit in that surface's own test file; this file covers the module and the phone's
// approval card, whose own test file is at its line cap.
// new-test-file: tests/remote/remote-decisions.test.js is at 600 lines, so the card's cases live here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CONTENT_FIELDS, HIDDEN_TEXT, hiddenSummary, hideSensitiveWriteInput, isSensitiveWriteInput, lineCount,
  sensitiveGuardEnabled,
} = require('../services/tools/sensitive-write-input');
const { buildExactApprovalPresentation } = require('../services/backend/chat-stream-exact-approval');
const { createRemoteDecisionAdapter } = require('../services/remote/remote-decision-adapter');
const { projectToolDiff } = require('../services/remote/remote-diff-projector');
const { fileSymlinkSkip, linkDirectory } = require('./helpers/platform-skips');

const OFF = { JENNY_ENABLE_SENSITIVE_PATH_GUARD: '0' };

test('the guard is on unless its kill switch says 0', () => {
  assert.equal(sensitiveGuardEnabled({}), true);
  assert.equal(sensitiveGuardEnabled({ JENNY_ENABLE_SENSITIVE_PATH_GUARD: '1' }), true);
  assert.equal(sensitiveGuardEnabled(OFF), false);
});

test('isSensitiveWriteInput judges the path by the shared rule, in either argument name', () => {
  for (const file of ['.env', 'config/.ENV', 'keys\\id_rsa', '.aws/credentials', 'a/../.env', 'C:\\proj\\.env.local']) {
    assert.equal(isSensitiveWriteInput({ path: file }), true, file);
    assert.equal(isSensitiveWriteInput({ file_path: file }), true, file);
    assert.equal(isSensitiveWriteInput({ path: file }, { env: OFF }), false, `${file} with the guard off`);
  }
  assert.equal(isSensitiveWriteInput({ path: 'src/secrets.py' }), false);
  assert.equal(isSensitiveWriteInput({ path: 'src/a.js', file_path: '.env' }), true, 'the name the card ignores cannot hide the file');
  for (const none of [null, {}, { path: '' }, { path: 5 }, 'x']) assert.equal(isSensitiveWriteInput(none), false);
});

test('a junction or symlink to a credential file is sensitive with the root, and a missing file is not', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-q7-unit-'));
  try {
    fs.mkdirSync(path.join(root, '.ssh'));
    linkDirectory(path.join(root, '.ssh'), path.join(root, 'shortcut'));
    assert.equal(isSensitiveWriteInput({ path: 'shortcut/known_hosts' }), false);
    assert.equal(isSensitiveWriteInput({ path: 'shortcut/known_hosts' }, { rootPath: root }), true);
    assert.equal(isSensitiveWriteInput({ path: 'shortcut/known_hosts' }, { rootPath: root, env: OFF }), false);
    assert.equal(isSensitiveWriteInput({ path: 'missing/new.txt' }, { rootPath: root }), false);
    assert.equal(isSensitiveWriteInput({ path: 'src/a.js' }, { rootPath: path.join(root, 'nope') }), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a file symlink to .env is sensitive with the root', { skip: fileSymlinkSkip() }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-q7-file-'));
  try {
    fs.writeFileSync(path.join(root, '.env'), 'A=1\n');
    fs.symlinkSync(path.join(root, '.env'), path.join(root, 'settings.txt'), 'file');
    assert.equal(isSensitiveWriteInput({ path: 'settings.txt' }, { rootPath: root }), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lineCount counts lines, not a final newline', () => {
  assert.deepEqual(['', 'a', 'a\n', 'a\nb', 'a\r\nb\r\n', 'a\rb', '\n', 'a\n\nb'].map(lineCount), [0, 1, 1, 2, 2, 2, 1, 3]);
  assert.equal(lineCount(5), 0);
  assert.equal(lineCount(undefined), 0);
});

test('hiddenSummary counts a write, an edit pair, an edits array and a JSON string of one', () => {
  assert.deepEqual(hiddenSummary('write_file', { path: '.env', file_content: 'a\nb\n' }), { kind: 'write', lines: 2 });
  assert.deepEqual(hiddenSummary('edit_file', { old_string: 'a\nb', new_string: 'c' }), {
    kind: 'edit', edits: 1, removed_lines: 2, added_lines: 1,
  });
  const edits = [{ old_string: 'a', new_string: 'b\nc' }, { old_string: 'd\ne', new_string: '' }];
  const both = { kind: 'edit', edits: 3, removed_lines: 5, added_lines: 3 };
  assert.deepEqual(hiddenSummary('edit_file', { old_string: 'x\ny', new_string: 'z', edits }), both);
  assert.deepEqual(hiddenSummary('edit_file', { edits: JSON.stringify(edits) }), {
    kind: 'edit', edits: 2, removed_lines: 3, added_lines: 2,
  });
  assert.deepEqual(hiddenSummary('edit_file', { edits: '{not json' }), { kind: 'edit', edits: 1, removed_lines: 0, added_lines: 0 });
  assert.deepEqual(hiddenSummary('edit_file', { edits: [null, 'x'] }), { kind: 'edit', edits: 2, removed_lines: 0, added_lines: 0 });
  assert.equal(hiddenSummary('write_file', { content: 'x\n'.repeat(1000001) }).lines, 1000000);
  // An input that is already hidden has lost its counts.
  assert.equal(hiddenSummary('write_file', { content: HIDDEN_TEXT }), null);
});

test('hideSensitiveWriteInput replaces every present content field and leaves the rest', () => {
  const input = { path: '.env', content: 'a', old_string: 'b', edits: [{ new_string: 'secret' }], replace_all: true };
  const hidden = hideSensitiveWriteInput(input);
  assert.deepEqual(hidden, { path: '.env', content: HIDDEN_TEXT, old_string: HIDDEN_TEXT, edits: HIDDEN_TEXT, replace_all: true });
  assert.equal(input.content, 'a');
  assert.equal(Object.hasOwn(hidden, 'new_string'), false);
  assert.deepEqual(CONTENT_FIELDS, ['content', 'file_content', 'old_string', 'new_string', 'edits']);
});

// The phone's approval card: what it shows is never more than the desktop card.
function cardFor(toolName, toolInput, exactOptions = {}) {
  const exact = buildExactApprovalPresentation(toolName, toolInput, exactOptions);
  const pending = {
    approvalId: 'a1', streamId: 's', sessionId: 'sess', callId: 'c1', toolName, toolInput, summary: `Write ${toolInput.path}`,
    exactApproval: exact, exactApprovalSha256: exact.sha256,
  };
  const hosted = {
    listApprovals: () => [{
      approval_id: 'a1', call_id: 'c1', stream_id: 's', tool_name: toolName, summary: pending.summary, decision_revision: 1,
    }],
    listQuestions: () => [],
  };
  const backendService = { pendingToolApprovals: new Map([['a1', pending]]), pendingUserQuestions: new Map() };
  const sessionAccess = { requireVisible: () => ({}), isVisible: () => true };
  const adapter = createRemoteDecisionAdapter({ backendService, sessionAccess, projectToolDiff, hostedDecisions: hosted });
  return { card: adapter.listPending('sess').approvals[0], exact };
}

test('the phone card of a .env write has no contents, the counts, the marker, and the real digest', () => {
  const content = 'API_KEY=hunter2-real-secret\nDB=swordfish-real-secret\n';
  const { card, exact } = cardFor('write_file', { path: '.env', content });
  assert.equal(JSON.stringify(card).includes('hunter2'), false);
  assert.equal(JSON.stringify(card).includes('swordfish'), false);
  // A card shows its diff when whole, else its exact text: a hidden diff is never whole, so the exact text shows.
  assert.equal(card.diff, null);
  assert.deepEqual(card.exact, { fields: [{ name: 'path', text: '.env' }], complete: true, sensitive: true, hidden: { kind: 'write', lines: 2 } });
  assert.equal(card.input_digest, exact.sha256);
  assert.equal(card.can_allow, true, 'the desktop card can be allowed, so the phone card can');
});

test('the phone card of a .env edit carries counts only', () => {
  const edits = [{ old_string: 'A=1\nB=2', new_string: 'A=9' }];
  const { card } = cardFor('edit_file', { file_path: '.env.local', edits });
  assert.equal(JSON.stringify(card).includes('A=9'), false);
  assert.deepEqual(card.exact.hidden, { kind: 'edit', edits: 1, removed_lines: 2, added_lines: 1 });
  assert.equal(card.exact.sensitive, true);
  assert.deepEqual(card.exact.fields, [{ name: 'file_path', text: '.env.local' }]);
});

test('the phone card of a write through a link to a credential folder is hidden when the card was', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-q7-card-'));
  try {
    fs.mkdirSync(path.join(root, '.aws'));
    linkDirectory(path.join(root, '.aws'), path.join(root, 'cloud'));
    const { card } = cardFor('write_file', { path: 'cloud/credentials', content: 'aws_secret=hunter2\n' }, { rootPath: root });
    assert.equal(JSON.stringify(card).includes('hunter2'), false);
    assert.equal(card.exact.sensitive, true);
    // Were the exact text not whole, the diff would be shown: it is hidden by the card's marker, not by the path.
    assert.equal(projectToolDiff('write_file', { path: 'cloud/credentials', content: 'hunter2' }, { sensitive: true }).unified, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a card for an ordinary file, and for .env with the guard off, shows its diff as before', () => {
  const plain = cardFor('write_file', { path: 'src/secrets.py', content: 'x = 1\n' }).card;
  assert.equal(plain.diff.sensitive, undefined);
  assert.ok(plain.diff.unified.includes('+x = 1'));
  const saved = process.env.JENNY_ENABLE_SENSITIVE_PATH_GUARD;
  process.env.JENNY_ENABLE_SENSITIVE_PATH_GUARD = '0';
  try {
    const off = cardFor('write_file', { path: '.env', content: 'A=1\n' }).card;
    assert.equal(off.diff.sensitive, undefined);
    assert.ok(off.diff.unified.includes('+A=1'));
  } finally {
    if (saved === undefined) delete process.env.JENNY_ENABLE_SENSITIVE_PATH_GUARD;
    else process.env.JENNY_ENABLE_SENSITIVE_PATH_GUARD = saved;
  }
});

// Review fix: the stored row and a round's later cards see a link to a credentials folder when given the project root.
test('a write through a link to a credentials folder is hidden on the stored row and on a round offer', () => {
  const { buildPersistedToolInputSnapshot } = require('../services/backend/tool-loop-input-sanitization');
  const { roundOfferFor } = require('../services/backend/round-approval-gate');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-q7-row-'));
  try {
    fs.mkdirSync(path.join(root, '.ssh'));
    linkDirectory(path.join(root, '.ssh'), path.join(root, 'shortcut'));
    const input = { path: 'shortcut/known_hosts', content: 'host key hunter2\n' };
    assert.equal(buildPersistedToolInputSnapshot(input).input.content, input.content, 'the name alone does not show it');
    const stored = buildPersistedToolInputSnapshot(input, { rootPath: root });
    assert.equal(stored.input.content, HIDDEN_TEXT);
    assert.equal(stored.inputJson.includes('hunter2'), false);
    assert.equal(buildPersistedToolInputSnapshot(input, { rootPath: null }).input.content, input.content);

    const desktop = { configService: { getChatUiState: () => ({ safetyMode: 'strict' }) } };
    const first = { path: 'src/a.txt', content: 'one\n' };
    const [later] = roundOfferFor(desktop, {
      toolName: 'write_file', callId: 'call-1', oneOffOnly: false, sensitiveOptions: { rootPath: root },
      exactApproval: buildExactApprovalPresentation('write_file', first),
      params: { round_calls: [{ tool_call_id: 'call-2', tool_name: 'write_file', tool_input: input }] },
    });
    assert.equal(later.exactApproval.sensitive, true);
    assert.equal(JSON.stringify(later.exactApproval).includes('hunter2'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Row 214 S7: parked hidden-contents writes keep real-input digest binding and allow from parked list and phone.
test('a parked sensitive write (direct or through a link) rebuilds its hidden exact approval with the real digest and allows from desktop or phone', async () => {
  const { cardMayPark, takeParkedGrant, visibleInputDigest } = require('../services/backend/parked-approval-gate');
  const { listParkedApprovals } = require('../services/backend/parked-approval-service');
  const { ParkedDecisionStore } = require('../services/session-runtime/parked-decisions');
  const { buildPersistedToolInputSnapshot } = require('../services/backend/tool-loop-input-sanitization');
  const { buildToolCallPayload } = require('../services/backend/chat-stream-tool-payload-utils');
  const { buildSensitiveWriteMeta } = require('../services/tools/sensitive-write-input');
  const { createDeviceActor } = require('../services/remote/remote-policy');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-s7-parked-'));
  try {
    fs.mkdirSync(path.join(root, '.ssh'));
    linkDirectory(path.join(root, '.ssh'), path.join(root, 'shortcut'));
    const storeDir = path.join(root, 'store');
    const store = new ParkedDecisionStore(storeDir);

    const directInput = { path: '.env', content: 'API_KEY=top-secret-value\nLINE=2\n' };
    const linkInput = { path: 'shortcut/known_hosts', content: 'ssh-rsa AAAA-link-secret\n' };

    for (const [index, [toolInput, callId]] of [[directInput, 'call_direct'], [linkInput, 'call_link']].entries()) {
      const exact = buildExactApprovalPresentation('write_file', toolInput, { rootPath: root });
      assert.equal(exact.sensitive, true);
      const sensitiveWrite = buildSensitiveWriteMeta(toolInput, exact, visibleInputDigest);
      const snapshot = buildPersistedToolInputSnapshot(hideSensitiveWriteInput(toolInput));
      const service = {
        parkedDecisions: store,
        featureFlags: { deferred_approvals: true },
        projectAuthority: { captureSession: () => ({ root_path: root }) },
        sessionStore: {
          getSessionSummary: () => ({ id: 'sess_1', run_mode: 'ask' }),
          peekSessionMessages: () => [{
            kind: 'tool_use',
            tool_call: buildToolCallPayload({
              callId,
              toolName: 'write_file',
              input: toolInput,
              inputSnapshot: snapshot,
              summary: `Write ${toolInput.path}`,
              status: 'pending_approval',
              approvalState: 'pending',
              streamId: `stream_${index}`,
              sensitiveWrite,
            }),
          }],
        },
        sessionRuntime: {
          scheduler: { active: new Map([[`work_${index}`, { attempt: { stream_id: `stream_${index}` } }]]) },
          store: { get: (id) => ({ work_id: id, status: 'running', attempt: { stream_id: `stream_${index}` } }) },
        },
      };
      assert.equal(cardMayPark(service, {
        sessionId: 'sess_1', toolName: 'write_file', input: toolInput, storedInput: snapshot.input,
        requireExactRef: true, sensitiveWrite: true,
      }), true, callId);
      assert.equal(cardMayPark(service, {
        sessionId: 'sess_1', toolName: 'write_file', input: toolInput, storedInput: snapshot.input,
        requireExactRef: true, sensitiveWrite: false,
      }), false, 'without sensitiveWrite a hidden row does not match');

      const begun = store.begin({
        trigger: 'away', session_id: 'sess_1', project_id: 'proj_1', work_id: `work_${index}`,
        turn_id: `turn_${index}`, call_id: callId, tool_name: 'write_file', policy_decision_id: '',
        decision_id: `dec_${index}`, visible_input_sha256: visibleInputDigest(toolInput),
        preview: `Write ${toolInput.path}`, origin: { application_turn: '', label: '' },
      });
      store.confirm(begun.parked_id, { checkpoint_id: `cp_${index}`, effective_args_sha256: 'a'.repeat(64) });

      const listed = listParkedApprovals(service, { session_id: 'sess_1' });
      const row = listed.parked.find((item) => item.call_id === callId);
      assert.ok(row && row.exact_approval);
      assert.equal(row.exact_approval.sensitive, true);
      assert.equal(row.exact_approval.sha256, exact.sha256);
      assert.deepEqual(row.exact_approval.fields, [{ name: 'path', text: toolInput.path }]);
      assert.equal(JSON.stringify(row).includes('secret'), false);

      // Phone sees the parked hidden write with can_allow: true, zero contents, and resolves via real digest.
      const answered = [];
      const adapter = createRemoteDecisionAdapter({
        backendService: {
          pendingToolApprovals: new Map(),
          pendingUserQuestions: new Map(),
          listParkedApprovals: (filter) => listParkedApprovals(service, filter),
          answerParkedApproval: async (req) => { answered.push(req); return { ok: true, status: 'approved' }; },
        },
        sessionAccess: { requireVisible: () => ({ id: 'sess_1' }), isVisible: () => true, listVisible: () => [{ id: 'sess_1' }] },
      });
      const phoneRow = adapter.listPending('sess_1').parked.find((item) => item.call_id === callId);
      assert.equal(phoneRow.can_allow, true);
      assert.equal(phoneRow.input_digest, exact.sha256);
      assert.equal(phoneRow.exact.sensitive, true);
      assert.equal(JSON.stringify(phoneRow).includes('secret'), false);

      const phone = createDeviceActor({ deviceId: 'rdev_AAAAAAAAAAAAAAAA', transport: 'loopback_https', sessionEpoch: 'e1' });
      await assert.rejects(
        () => adapter.handlers['parked.resolve'](phone, {
          parked_id: phoneRow.parked_id, call_id: callId, input_digest: '0'.repeat(64), decision: 'approve_once',
        }),
        /changed|stale|digest|mismatch/i,
      );
      const resolved = await adapter.handlers['parked.resolve'](phone, {
        parked_id: phoneRow.parked_id, call_id: callId, input_digest: exact.sha256, decision: 'approve_once',
      });
      assert.deepEqual(resolved, { resolved: true, decision: 'approve_once' });
      assert.deepEqual(answered, [{ parked_id: phoneRow.parked_id, decision: 'approve' }]);

      // Resumed turn verifies the stored real-input digest against the real frozen input.
      store.approve(begun.parked_id);
      const grant = takeParkedGrant(service, {
        streamId: `stream_${index}`, sessionId: 'sess_1', callId, toolName: 'write_file', input: toolInput,
      });
      assert.deepEqual(grant, { approved: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Row 214 S7: rows rebuilt from stored events follow links to credentials files.
test('rebuilt tool rows, diffs, and continuation projections follow links to a credentials folder', () => {
  const { hideSensitiveDiff } = require('../services/tools/sensitive-write-input');
  const {
    settlePendingApprovalsForStream, settleUnfinishedToolsForStream,
  } = require('../services/backend/chat-stream-tool-handling');
  const { contextForBody, decisionProjection } = require('../services/backend/runtime-continuation-effects');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-s7-rebuild-'));
  try {
    fs.mkdirSync(path.join(root, '.ssh'));
    linkDirectory(path.join(root, '.ssh'), path.join(root, 'shortcut'));

    // 1. hideSensitiveDiff strips hunks and hashes for a linked path when given rootPath.
    const diff = hideSensitiveDiff(
      { path: 'shortcut/known_hosts', hunks: [{ lines: ['+ssh-secret'] }], before_hash: 'aaa', after_hash: 'bbb', review_state: 'full' },
      { path: 'shortcut/known_hosts' },
      { rootPath: root },
    );
    assert.deepEqual(diff.hunks, []);
    assert.equal(diff.truncation_reason, 'sensitive_path');
    assert.equal(diff.before_hash, null);

    // 2. settlePendingApprovalsForStream & settleUnfinishedToolsForStream hide linked writes when rebuilding tool_call.
    const makeRow = (id, status, approvalState) => ({
      id, kind: 'tool_use',
      tool_call: {
        call_id: `call_${id}`, tool_name: 'write_file', status, approval_state: approvalState,
        parent_stream_id: 'stream_1',
        input: { path: 'shortcut/known_hosts', content: 'SECRET_LINK_REBUILD=1\n' },
      },
    });
    const stored = [makeRow('m_pending', 'pending_approval', 'pending'), makeRow('m_running', 'running', 'auto')];
    const updates = [];
    const emitted = [];
    const service = {
      currentModel: 'qwen4',
      pendingToolApprovals: new Map(),
      projectAuthority: { captureSession: () => ({ root_path: root }) },
      sessionStore: {
        getSessionMessages: () => stored,
        peekSessionMessages: () => stored,
        updateMessage: (_sid, id, patch) => { updates.push({ id, patch }); },
        appendMessage: () => {},
      },
      emit: (_ch, evt) => { emitted.push(evt); },
    };
    assert.equal(settlePendingApprovalsForStream(service, 'sess_1', 'stream_1', 'cancelled'), 1);
    settleUnfinishedToolsForStream(service, { resolvedSessionId: 'sess_1', streamId: 'stream_1', workspaceRoot: root }, 'interrupted');
    const pendingUpdate = updates.find((entry) => entry.id === 'm_pending');
    const runningUpdate = updates.find((entry) => entry.id === 'm_running');
    assert.equal(pendingUpdate.patch.tool_call.input.content, HIDDEN_TEXT);
    assert.equal(runningUpdate.patch.tool_call.input.content, HIDDEN_TEXT);
    assert.equal(JSON.stringify([updates, emitted]).includes('SECRET_LINK_REBUILD'), false);

    // 3. decisionProjection matches a hidden persisted input for a linked write using execution_context root.
    const rawArgs = { path: 'shortcut/known_hosts', content: 'SECRET_LINK_REBUILD=1\n' };
    const body = {
      session_id: 'sess_1', turn_id: 'turn_1', stream_id: 'stream_1',
      decision: { kind: 'approval', call_id: 'call_1' },
      tool_batch: { calls: [{ call_id: 'call_1', tool_id: 'write_file', arguments: rawArgs }] },
      frozen_first_input: { execution_context_payload: { tools_workspace_root: root } },
    };
    const event = {
      event_id: 'turn_1:tool_use:0:stream_1', turn_id: 'turn_1', kind: 'tool_use', tool_call_id: 'call_1',
      status: 'pending_approval',
      payload: {
        tool_name: 'write_file', parent_stream_id: 'stream_1', approval_id: 'approval_sess_1_stream_1_call_1',
        input: { path: 'shortcut/known_hosts', content: HIDDEN_TEXT },
      },
    };
    assert.equal(decisionProjection(event, contextForBody(body)), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Row 214 S7 review fixes: fail-closed rebuildHiddenExactApproval, oversized symlinked write,
// and writes into a missing subdirectory under a linked credentials folder.
test('rebuildHiddenExactApproval fails closed on tampered path, tool, or bytes, and supports parked edit_file', () => {
  const { buildSensitiveWriteMeta, rebuildHiddenExactApproval } = require('../services/tools/sensitive-write-input');
  const { visibleInputDigest } = require('../services/backend/parked-approval-gate');

  const editInput = { path: '.env', old_string: 'A=1', new_string: 'A=2' };
  const exact = buildExactApprovalPresentation('edit_file', editInput);
  const meta = buildSensitiveWriteMeta(editInput, exact, visibleInputDigest);
  const expectedSha = visibleInputDigest(editInput);
  const hiddenInput = hideSensitiveWriteInput(editInput);
  const rebuilt = rebuildHiddenExactApproval(
    'edit_file', { input: hiddenInput, sensitive_write: meta }, expectedSha, buildExactApprovalPresentation, { inputDigestFn: visibleInputDigest },
  );
  assert.ok(rebuilt && rebuilt.sensitive === true && rebuilt.sha256 === exact.sha256);

  // Tampered displayed path fails closed against stored_sha256.
  const tamperedPath = { ...hiddenInput, path: 'README.md' };
  assert.equal(rebuildHiddenExactApproval(
    'edit_file', { input: tamperedPath, sensitive_write: meta }, expectedSha, buildExactApprovalPresentation, { inputDigestFn: visibleInputDigest },
  ), null);
  // Non-write tool, wrong expected input digest, or out-of-range bytes all fail closed.
  assert.equal(rebuildHiddenExactApproval(
    'run_command', { input: hiddenInput, sensitive_write: meta }, expectedSha, buildExactApprovalPresentation, { inputDigestFn: visibleInputDigest },
  ), null);
  assert.equal(rebuildHiddenExactApproval(
    'edit_file', { input: hiddenInput, sensitive_write: meta }, '0'.repeat(64), buildExactApprovalPresentation, { inputDigestFn: visibleInputDigest },
  ), null);
  assert.equal(rebuildHiddenExactApproval(
    'edit_file', { input: hiddenInput, sensitive_write: { ...meta, bytes: 999999 } }, expectedSha, buildExactApprovalPresentation, { inputDigestFn: visibleInputDigest },
  ), null);
});

test('oversized (>32 KiB) symlinked write and missing nested folder under a linked credentials dir stay hidden', () => {
  const { buildSensitiveWriteMeta } = require('../services/tools/sensitive-write-input');
  const { buildPersistedToolInputSnapshot } = require('../services/backend/tool-loop-input-sanitization');
  const { visibleInputDigest } = require('../services/backend/parked-approval-gate');
  const { projectToolDiff } = require('../services/remote/remote-diff-projector');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-s7-large-link-'));
  try {
    fs.mkdirSync(path.join(root, '.ssh'));
    linkDirectory(path.join(root, '.ssh'), path.join(root, 'shortcut'));

    // Missing nested directory inside a linked credentials folder is still recognized.
    assert.equal(
      isSensitiveWriteInput({ path: 'shortcut/new-sub/deeper/id_ed25519', content: 'private-marker' }, { rootPath: root }),
      true,
    );

    // Oversized (>32 KiB) write through a link marks exactApproval.sensitive without enabling Allow.
    const bigInput = { path: 'shortcut/known_hosts', content: 'CANARY_OVERSIZED_991\n' + 'A'.repeat(40000) };
    const exact = buildExactApprovalPresentation('write_file', bigInput, { rootPath: root });
    assert.equal(exact.too_large, true);
    assert.equal(exact.sensitive, true);
    assert.equal(exact.sha256, undefined);
    assert.equal(buildSensitiveWriteMeta(bigInput, exact, visibleInputDigest), null);

    const persisted = buildPersistedToolInputSnapshot(bigInput, { rootPath: root });
    assert.equal(persisted.input.content, HIDDEN_TEXT);
    assert.equal(persisted.inputJson.includes('CANARY_OVERSIZED_991'), false);

    const phoneDiff = projectToolDiff('write_file', bigInput, { sensitive: exact.sensitive === true });
    assert.equal(phoneDiff.sensitive, true);
    assert.equal(phoneDiff.unified, '');
    assert.equal(JSON.stringify(phoneDiff).includes('CANARY_OVERSIZED_991'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
