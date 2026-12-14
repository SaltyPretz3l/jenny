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
