'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const path = require('node:path');

const {
  APPROVAL_FACT_KINDS,
  formatToolCallSummary,
  formatToolElapsedLabel,
  getApprovalCommandPreview,
  getApprovalFacts,
  getApprovalPurpose,
  getToolPrimaryPath,
  isFileOperationSettledStatus,
  shouldAutoExpandToolDetails,
} = require('../renderer/chat/tool-call-utils');

test('row labels leave clipping to the row CSS so a Wide chat width row fills (row 92)', () => {
  const { getApprovalLabel } = require('../renderer/chat/tool-call-utils');
  const command = 'npm run test -- ' + 'tests/renderer-chat-layout.test.js '.repeat(5);
  assert.equal(formatToolCallSummary('Bash', { command }), 'Run ' + command.trim());
  const query = 'how do css container query units resolve inside a nested flex row';
  assert.equal(formatToolCallSummary('web_search', { query }), 'Search web for ' + query);
  const runaway = formatToolCallSummary('Bash', { command: 'x'.repeat(2000) });
  assert.equal(runaway.length, 'Run '.length + 500);
  assert.ok(runaway.endsWith('...'));
  // The approval headline wraps, so it keeps its short clip.
  assert.equal(getApprovalLabel('Bash', { command }), 'Jenny wants to run: ' + ('Run ' + command).slice(0, 57) + '...');
});

test('display name precedence: renderer alias, then catalog name, then title case (F16)', () => {
  const { getToolDisplayName } = require('../renderer/chat/tool-call-utils');
  assert.equal(getToolDisplayName('run_command', 'Run Command'), 'Run command');
  for (const shell of ['cmd.exe', '/bin/sh', 'pwsh']) {
    assert.equal(formatToolCallSummary('run_command', { command: 'git status' }, { metadata: { shell } }), shell + ' · Run git status');
  }
  assert.equal(getToolDisplayName('read_file', 'Read File'), 'Read');
  assert.equal(getToolDisplayName('fetch_url', 'Fetch URL'), 'Fetch URL');
  assert.equal(getToolDisplayName('fetch_url'), 'Fetch Url');
  assert.equal(getToolDisplayName('python_execute', 'Python Runtime'), 'Python Runtime');
  assert.equal(getToolDisplayName('inspect_harness', '  Inspect Harness '), 'Inspect Harness');
  assert.equal(getToolDisplayName('', 'Anything'), 'Tool');
});

test('a connected tool is named "tool (server)", whatever its catalog name says', () => {
  const { getToolDisplayName } = require('../renderer/chat/tool-call-utils');
  assert.equal(getToolDisplayName('mcp__echosrv__echo_word'), 'echo_word (echosrv)');
  assert.equal(getToolDisplayName('mcp__echosrv__echo_word', 'Mcp Echosrv Echo Word'), 'echo_word (echosrv)');
  assert.equal(getToolDisplayName('mcp__echosrv'), 'Mcp Echosrv');
});

test('a collapsed failure summarizes its own failure text on one bounded line (R2-12)', () => {
  const { summarizeToolFailure, buildToolHeaderInner } = require('../renderer/chat/tool-call-utils');
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  assert.equal(
    summarizeToolFailure({ isError: true, status: 'errored', outputText: '\n  npm ERR! missing script: test\nnpm ERR! more', resultSummary: 'exit 1' }),
    'npm ERR! missing script: test',
    'the first non-empty output line wins, like the detail body'
  );
  assert.equal(summarizeToolFailure({ isError: true, status: 'errored', resultSummary: 'exit 1' }), 'exit 1');
  assert.equal(summarizeToolFailure({ isError: true, status: 'errored' }), 'Tool failed');
  assert.equal(summarizeToolFailure({ isError: false, status: 'completed', outputText: 'fine' }), '');
  for (const status of ['denied', 'cancelled', 'blocked', 'timed_out', 'interrupted', 'abandoned']) {
    assert.equal(summarizeToolFailure({ isError: true, status, outputText: 'x' }), '', status + ' already says so in its status word');
  }
  assert.equal(summarizeToolFailure({ isError: true, status: 'errored', errorCode: 'CMP-APPROVAL-REJECTED', outputText: 'x' }), '');
  assert.equal(
    summarizeToolFailure({ isError: true, status: 'errored', outputText: 'a\u202eb\u0007c' }),
    'a b c',
    'bidi and control characters never reach the header'
  );
  const long = summarizeToolFailure({ isError: true, status: 'errored', outputText: 'y'.repeat(2000) });
  assert.equal(Array.from(long).length, 500);
  assert.ok(long.endsWith('...'));

  const header = buildToolHeaderInner({
    displayToolName: 'Bash', summary: 'npm test', status: 'errored', isRunning: false,
    statusLabel: 'Failed', durationLabel: '', secondaryMeta: '', failureSummary: 'npm ERR! <missing>',
  }, { escapeHtml: esc });
  assert.match(header, /<span class="tool-call-failure-summary">npm ERR! &lt;missing&gt;<\/span><\/span>/);
  const clean = buildToolHeaderInner({
    displayToolName: 'Bash', summary: 'npm test', status: 'completed', isRunning: false,
    statusLabel: 'Done', durationLabel: '', secondaryMeta: '', failureSummary: '',
  }, { escapeHtml: esc });
  assert.doesNotMatch(clean, /tool-call-failure-summary/);
});

test('read summary displays the final selected line index', () => {
  const summary = formatToolCallSummary('read_file', {
    path: 'README.md',
    offset: 0,
    limit: 10,
  });

  assert.equal(summary, 'Read README.md lines 0-9');
});

test('file-operation helpers format long elapsed times and summarize batch moves', () => {
  const moves = [
    { source: 'a.txt', destination: 'archive/a.txt' },
    { source: 'b.txt', destination: 'archive/b.txt' },
  ];

  assert.equal(formatToolElapsedLabel(3_903_000), '1:05:03');
  assert.equal(formatToolCallSummary('move_file', { moves }), 'Move 2 files');
  assert.equal(getToolPrimaryPath('move_file', { moves }), 'archive/a.txt');
});

test('file-operation settled state covers every terminal status', () => {
  for (const status of ['running', 'executing', 'requested', 'approved', 'awaiting_approval', '']) {
    assert.equal(isFileOperationSettledStatus(status), false, status || 'blank');
  }
  for (const status of [
    'completed', 'errored', 'denied', 'cancelled', 'blocked',
    'timed_out', 'interrupted', 'abandoned',
  ]) {
    assert.equal(isFileOperationSettledStatus(status), true, status);
  }
});

test('no row opens itself: a waiting call has its card in the dock, finished rows stay collapsed', () => {
  assert.equal(shouldAutoExpandToolDetails('awaiting_approval'), false);

  for (const status of [
    'errored', 'denied', 'cancelled', 'blocked',
    'timed_out', 'interrupted', 'abandoned', 'completed',
  ]) {
    assert.equal(
      shouldAutoExpandToolDetails(status),
      false,
      status + ' rows must default collapsed',
    );
  }
});

test('approval facts use only each tool kind\'s declared effect parameter', () => {
  const cases = [
    ['run_command', { command: 'npm test' }, [{ kind: 'execute', label: 'Jenny cannot check what this does' }]],
    ['python_execute', { code: 'print(1)' }, [{ kind: 'execute', label: 'Jenny cannot check what this does' }]],
    ['run_temp_script', { script: 'echo ok' }, [{ kind: 'execute', label: 'Jenny cannot check what this does' }]],
    ['read_file', { path: 'README.md' }, [{ kind: 'read', label: 'Reads README.md' }]],
    ['write_file', { path: 'out.txt' }, [{ kind: 'write', label: 'Writes out.txt' }]],
    ['edit_file', { file_path: 'app.js' }, [{ kind: 'write', label: 'Changes app.js' }]],
    ['delete_file', { path: 'old.txt' }, [{ kind: 'delete', label: 'Deletes old.txt' }]],
    ['fetch_url', { url: 'https://example.com:8443/private?q=secret' }, [{ kind: 'network', label: 'Connects to example.com:8443' }]],
    ['web_search', { query: 'current weather' }, [{ kind: 'network', label: 'Searches the web' }]],
    ['glob_files', { pattern: '*.js', path: 'src' }, [{ kind: 'read', label: 'Reads file names under src' }]],
    ['grep_search', { pattern: 'TODO', path: 'src' }, [{ kind: 'read', label: 'Reads files under src' }]],
  ];

  assert.deepEqual(APPROVAL_FACT_KINDS, {
    READ: 'read', WRITE: 'write', DELETE: 'delete', NETWORK: 'network', EXECUTE: 'execute',
  });
  for (const [toolName, input, expected] of cases) {
    assert.deepEqual(getApprovalFacts(toolName, input), expected, toolName);
    assert.deepEqual(getApprovalFacts(toolName, { purpose: 'Explain the call' }), [], toolName + ' without effect parameter');
  }
});

test('move approval facts describe declared source and destination in consequence order', () => {
  assert.deepEqual(getApprovalFacts('move_file', { source: 'old.txt', destination: 'new.txt' }), [
    { kind: 'delete', label: 'Removes old.txt' },
    { kind: 'write', label: 'Writes new.txt' },
  ]);
  assert.deepEqual(getApprovalFacts('move_file', {
    moves: [
      { source: 'a.txt', destination: 'archive/a.txt' },
      { source: 'b.txt', destination: 'archive/b.txt' },
    ],
  }), [
    { kind: 'delete', label: 'Removes 2 source paths' },
    { kind: 'write', label: 'Writes 2 destination paths' },
  ]);
  assert.deepEqual(getApprovalFacts('move_file', { source: 'old.txt' }), []);
});

test('opaque command and code bodies never manufacture inferred facts', () => {
  assert.deepEqual(getApprovalFacts('run_command', { command: 'rm -rf /' }), [
    { kind: 'execute', label: 'Jenny cannot check what this does' },
  ]);
  assert.equal(getApprovalFacts('run_command', { command: 'rm -rf /' }).some((fact) => fact.kind === 'delete'), false);

  assert.deepEqual(getApprovalFacts('python_execute', { code: 'requests.get("https://example.com")' }), [
    { kind: 'execute', label: 'Jenny cannot check what this does' },
  ]);
  assert.equal(getApprovalFacts('python_execute', { code: 'requests.get("https://example.com")' })
    .some((fact) => fact.kind === 'network'), false);
  assert.deepEqual(getApprovalFacts('unlisted_tool', { path: 'secret.txt', url: 'https://example.com' }), []);
});

test('unknown approval previews use bounded flat lines and preserve nested JSON', () => {
  assert.equal(getApprovalCommandPreview('unlisted_tool', {
    alpha: 'one',
    count: 2,
    enabled: false,
  }), 'alpha: one\ncount: 2\nenabled: false');

  assert.equal(getApprovalCommandPreview('unlisted_tool', {
    config: { mode: 'safe' },
  }), '{\n  "config": {\n    "mode": "safe"\n  }\n}');

  const preview = getApprovalCommandPreview('unlisted_tool', {
    enormous: 'x'.repeat(1000),
    visible: 'still here',
  });
  const [firstLine, secondLine] = preview.split('\n');
  assert.equal(firstLine.length, 'enormous: '.length + 240);
  assert.equal(firstLine.endsWith('...'), true);
  assert.equal(secondLine, 'visible: still here');
});

test('approval purpose is normalized, bounded, and excluded from every preview path', () => {
  assert.equal(getApprovalPurpose({ purpose: '  Explain\n what\twill happen.  ' }), 'Explain what will happen.');
  assert.equal(getApprovalPurpose({ purpose: 42 }), '');
  assert.equal(getApprovalPurpose({ purpose: 'x'.repeat(1000) }).length, 240);

  assert.equal(getApprovalCommandPreview('run_command', {
    command: 'npm test',
    purpose: 'Run the focused tests',
  }), 'npm test');
  assert.equal(getApprovalCommandPreview('unlisted_tool', {
    purpose: 'Summarize the call',
    count: 2,
  }), 'count: 2');
  assert.equal(getApprovalCommandPreview('unlisted_tool', {
    purpose: 'Summarize the call',
    config: { mode: 'safe' },
  }), '{\n  "config": {\n    "mode": "safe"\n  }\n}');
  assert.equal(getApprovalCommandPreview('unlisted_tool', { purpose: 'Only purpose' }), '');
});

test('every approval-gated manifest tool (plus fetch_url) declares optional purpose', () => {
  // Derived from the manifest and the policy defaults so a new approval-gated
  // tool cannot ship without the field: an approval card with no stated
  // intent shows only the derived prompt. A side-effecting tool whose default
  // policy is 'auto' (verify, todo_write) never shows a card; fetch_url is read-only but
  // reaches the network.
  const { DEFAULT_TOOL_DEFAULTS } = require('../services/tools/tool-policy-evaluator');
  const manifestPath = path.join(__dirname, '..', 'services', 'tools', 'tool-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const expectedNames = [...new Set([
    ...manifest.tools
      .filter((tool) => tool.side_effecting === true && DEFAULT_TOOL_DEFAULTS[tool.name] !== 'auto')
      .map((tool) => tool.name),
    'fetch_url',
  ])].sort();
  assert.equal(expectedNames.length, 22, expectedNames.join(',')); // 15th: session_stop (row 69), 16th: settings_change (row 88), 17th/18th: chat_organize, chat_configure (row 94), 19th: schedule_change (row 85), 20th: project_create (row 94 P2), 21st/22nd: session_export, terminal_run (row 94 P4)
  assert.equal(expectedNames.includes('exit_plan_mode'), false, 'the plan card is not an intent card');
  // propose_command's purpose is the proposal card's display text, not an
  // approval-card intent: the tool itself only records a proposal. app_view (row 94 P3) has no card;
  // its required purpose states why the view should move.
  const withPurpose = manifest.tools
    .filter((tool) => tool.parameters?.properties?.purpose && !['propose_command', 'app_view'].includes(tool.name))
    .map((tool) => tool.name)
    .sort();

  // todo_write defaults to auto but keeps its purpose: a user's own Ask rule
  // can still put it on an approval card.
  assert.deepEqual(withPurpose, [...expectedNames, 'todo_write'].sort());
  for (const toolName of expectedNames) {
    const tool = manifest.tools.find((candidate) => candidate.name === toolName);
    // A tool may bound the purpose (session tools, row 69); the shape is otherwise fixed.
    const { maxLength, minLength, ...purpose } = tool.parameters.properties.purpose;
    assert.deepEqual(purpose, {
      type: 'string',
      description: "One short plain sentence explaining what will happen in the user's terms.",
    }, toolName);
    // settings_change (row 88), the chat management pair (row 94), schedule_change (row 85) and project_create (row 94 P2), session_export and terminal_run (row 94 P4) are the intent-bearing tools whose purpose is required: 1..200 characters.
    const settings = ['settings_change', 'chat_organize', 'chat_configure', 'schedule_change', 'project_create', 'session_export', 'terminal_run'].includes(toolName);
    assert.ok(maxLength === undefined || maxLength === (settings ? 200 : 1024), `${toolName} purpose bound`);
    assert.ok(minLength === undefined || (settings && minLength === 1), `${toolName} purpose minimum`);
    assert.equal(tool.parameters.required?.includes('purpose') || false, settings, toolName);
  }
});

test('tools reaching the renderer under their manifest name get a real preview, not a dump', () => {
  // TOOL_KIND_ALIASES never rewrites glob_files/grep_search, so a switch that
  // matched only the 'Glob'/'Grep' aliases sent both to the JSON fallback.
  for (const toolName of ['glob_files', 'Glob', 'grep_search', 'Grep']) {
    assert.equal(
      getApprovalCommandPreview(toolName, { pattern: 'src/**/*.js', path: 'renderer' }),
      'src/**/*.js',
      `${toolName} must preview its pattern`
    );
  }
  assert.equal(
    getApprovalCommandPreview('run_temp_script', { script: 'print(1)', language: 'python' }),
    'print(1)'
  );
});

test('move_file previews each source and destination pair', () => {
  assert.equal(
    getApprovalCommandPreview('move_file', { source: 'a.txt', destination: 'b.txt' }),
    'a.txt -> b.txt'
  );
  assert.equal(
    getApprovalCommandPreview('move_file', {
      moves: [
        { source: 'a.txt', destination: 'b.txt' },
        { source: 'c.txt', destination: 'd.txt' },
      ],
      purpose: 'Tidy the tree',
    }),
    'a.txt -> b.txt\nc.txt -> d.txt'
  );
});

test('a bounded purpose keeps its ellipsis inside the bound', () => {
  const bounded = getApprovalPurpose({ purpose: 'x'.repeat(400) });
  assert.equal(bounded.length, 240);
  assert.ok(bounded.endsWith('...'));
  // Surrogate pairs must not be split into a broken code unit.
  const emoji = getApprovalPurpose({ purpose: '😀'.repeat(400) });
  assert.equal(Array.from(emoji).length, 240);
});

test('declared arguments that widen an effect surface as facts', () => {
  // recursive, cwd and overwrite are declared inputs, not inferred from free
  // text, so stating them on the card is safe and omitting them was the defect:
  // a recursive delete read exactly like a single-file one.
  assert.deepEqual(getApprovalFacts('delete_file', { path: 'build', recursive: true }), [
    { kind: 'delete', label: 'Deletes build and everything under it' },
  ]);
  assert.deepEqual(getApprovalFacts('delete_file', { path: 'build', recursive: 'yes' }), [
    { kind: 'delete', label: 'Deletes build' },
  ]);
  assert.deepEqual(getApprovalFacts('run_command', { command: 'npm test', cwd: 'packages/app' }), [
    { kind: 'execute', label: 'Jenny cannot check what this does' },
    { kind: 'execute', label: 'Runs in packages/app' },
  ]);
  assert.deepEqual(getApprovalFacts('run_temp_script', { script: 'echo hi', cwd: 'tmp' }), [
    { kind: 'execute', label: 'Jenny cannot check what this does' },
    { kind: 'execute', label: 'Runs in tmp' },
  ]);
  assert.deepEqual(getApprovalFacts('python_execute', { code: 'print(1)', cwd: 'ignored' }), [
    { kind: 'execute', label: 'Jenny cannot check what this does' },
  ]);
  assert.deepEqual(getApprovalFacts('move_file', { source: 'a.txt', destination: 'b.txt', overwrite: true }), [
    { kind: 'delete', label: 'Removes a.txt' },
    { kind: 'write', label: 'Replaces b.txt' },
  ]);
  assert.deepEqual(getApprovalFacts('move_file', {
    moves: [{ source: 'a', destination: 'b' }, { source: 'c', destination: 'd' }], overwrite: true,
  }), [
    { kind: 'delete', label: 'Removes 2 source paths' },
    { kind: 'write', label: 'Replaces 2 destination paths' },
  ]);
});

test('tool approval facts exposes the extracted factory and preserves toolCallUtils behavior', () => {
  const toolApprovalFacts = require('../renderer/chat/tool-approval-facts');
  const toolCallUtils = require('../renderer/chat/tool-call-utils');

  assert.equal(typeof toolApprovalFacts.createToolApprovalFacts, 'function');
  assert.deepEqual(toolApprovalFacts.APPROVAL_FACT_KINDS, toolCallUtils.APPROVAL_FACT_KINDS);
  assert.throws(() => toolApprovalFacts.createToolApprovalFacts({}), TypeError);

  const extracted = toolApprovalFacts.createToolApprovalFacts({
    normalizeToolKind: toolCallUtils.normalizeToolKind,
    normalizeString: (value) => String(value || '').trim(),
  });
  assert.deepEqual(
    extracted.getApprovalFacts('read_file', { path: 'a.txt' }),
    toolCallUtils.getApprovalFacts('read_file', { path: 'a.txt' })
  );
});

test('every tool-call status label resolves through the i18n catalog', (t) => {
  const MODULE_PATH = require.resolve('../renderer/chat/tool-call-utils');
  const englishUtils = require('../renderer/chat/tool-call-utils');
  assert.equal(englishUtils.getStatusLabel('completed'), 'Success', 'English default text is unchanged');
  assert.equal(englishUtils.getStatusLabel('interrupted'), 'Interrupted', 'English default text is unchanged');

  const hadI18n = Object.prototype.hasOwnProperty.call(globalThis, 'jennyI18n');
  const previousI18n = globalThis.jennyI18n;
  t.after(() => {
    if (hadI18n) globalThis.jennyI18n = previousI18n;
    else delete globalThis.jennyI18n;
    delete require.cache[MODULE_PATH];
  });

  globalThis.jennyI18n = { t: (key, fallback) => '[' + key + '|' + fallback + ']' };
  delete require.cache[MODULE_PATH];
  const { getStatusLabel } = require('../renderer/chat/tool-call-utils');

  const expected = [
    ['requested', '[chat.toolCall.requested|Requested]'],
    ['awaiting_approval', '[chat.toolCall.awaitingApproval|Awaiting approval]'],
    ['pending_approval', '[chat.toolCall.awaitingApproval|Awaiting approval]'],
    ['approved', '[chat.toolCall.approved|Approved]'],
    ['running', '[chat.toolCall.running|Running]'],
    ['completed', '[chat.toolCall.success|Success]'],
    ['errored', '[chat.toolCall.error|Error]'],
    ['error', '[chat.toolCall.error|Error]'],
    ['denied', '[chat.toolCall.denied|Denied]'],
    ['blocked', '[chat.toolCall.blocked|Blocked]'],
    ['timed_out', '[chat.toolCall.timedOut|Timed out]'],
    ['cancelled', '[chat.toolCall.cancelled|Cancelled]'],
    ['abandoned', '[chat.toolCall.noResult|No result]'],
    ['interrupted', '[chat.toolCall.interrupted|Interrupted]'],
    ['zzz', 'zzz'],
    ['', '[chat.toolCall.unknown|Unknown]'],
  ];
  for (const [status, label] of expected) {
    assert.equal(getStatusLabel(status), label, 'status ' + (status || '(empty)') + ' must resolve through the catalog');
  }
});

test('todo_write reads as the checklist with its progress (FG-006)', () => {
  const { getToolDisplayName } = require('../renderer/chat/tool-call-utils');
  assert.equal(getToolDisplayName('todo_write', 'Todo Write'), 'Checklist');
  assert.equal(getToolDisplayName('todo_read', 'Todo Read'), 'Todo Read', 'only the writer is renamed');
  const todos = [
    { content: 'Parse the bank exports', status: 'completed' },
    { content: 'Normalize dates', status: 'completed' },
    { content: 'Extract check numbers', status: 'pending' },
    { content: 'Match cleared checks', status: 'in_progress' },
  ];
  assert.equal(formatToolCallSummary('todo_write', { purpose: 'Track it', todos }),
    '2 of 4 done · Match cleared checks', 'the in-progress item wins');
  assert.equal(formatToolCallSummary('todo_write', { todos: todos.slice(0, 3) }),
    '2 of 3 done · Extract check numbers', 'else the first unfinished item');
  assert.equal(formatToolCallSummary('todo_write', { todos: todos.slice(0, 2) }), '2 of 2 done');
  assert.equal(formatToolCallSummary('todo_write', { todos: [] }), 'Checklist', 'empty list: name only (no summary)');
});

test('toolRowKeySessionPrefix is the prefix every buildToolRowKey key of that session starts with', () => {
  const { buildToolRowKey, toolRowKeySessionPrefix } = require('../renderer/chat/tool-call-utils');
  const key = buildToolRowKey({ sessionId: 'sess A/1', turnId: 't1', rowId: 'r1', callId: 'c1' });
  assert.equal(toolRowKeySessionPrefix('sess A/1'), 'session=sess%20A%2F1|');
  assert.equal(key.startsWith(toolRowKeySessionPrefix('sess A/1')), true);
  assert.equal(toolRowKeySessionPrefix('  sess A/1  '), toolRowKeySessionPrefix('sess A/1'), 'trimmed like the key builder');
  assert.equal(key.startsWith(toolRowKeySessionPrefix('sess A')), false, 'no cross-session prefix match');
});

test('toolRunVerb maps a tool name onto its run verb through the kind aliases', () => {
  const { toolRunVerb } = require('../renderer/chat/tool-call-utils');
  assert.equal(toolRunVerb('Grep'), 'search');
  assert.equal(toolRunVerb('web_search'), 'web');
  assert.equal(toolRunVerb('read_file'), 'read');
  assert.equal(toolRunVerb('glob_files'), 'search');
  assert.equal(toolRunVerb('run_command'), 'run');
  assert.equal(toolRunVerb('some_unknown_tool'), '');
  assert.equal(toolRunVerb(''), '');
});

test('propose_change reads as a suggestion, never as an edit (Plan Plus)', () => {
  assert.equal(formatToolCallSummary('propose_change', { path: 'src/app.py' }), 'Suggest change: src/app.py');
  assert.equal(formatToolCallSummary('propose_change', {}), 'Suggest change');
});

test('project_notes results label the header meta and failures stay quiet', () => {
  const toolCallUtils = require('../renderer/chat/tool-call-utils');
  const meta = (overrides) => ({ result_kind: 'project_notes', status: 'ok', ...overrides });
  assert.equal(toolCallUtils.formatToolResultMeta('project_notes', meta({ action: 'read' })), 'notes read');
  assert.equal(toolCallUtils.formatToolResultMeta('project_notes', meta({ action: 'append' })), 'notes updated');
  assert.equal(toolCallUtils.formatToolResultMeta('project_notes', meta({ action: 'replace' })), 'notes updated');
  assert.equal(toolCallUtils.formatToolResultMeta('project_notes', meta({ action: 'append', status: 'failed' })), '');
  assert.equal(toolCallUtils.formatToolResultMeta('project_notes', meta({ action: 'bogus' })), '');
  assert.equal(toolCallUtils.isToolRunFoldable({ toolName: 'project_notes', status: 'completed' }), false);
});

test('memory results name the write in the header meta and never fold into a tool run', () => {
  const toolCallUtils = require('../renderer/chat/tool-call-utils');
  const meta = (overrides) => ({ result_kind: 'memory', action: 'remember', status: 'saved', ...overrides });
  assert.equal(toolCallUtils.formatToolResultMeta('memory', meta()), 'Remembered');
  assert.equal(toolCallUtils.formatToolResultMeta('memory', meta({ action: 'update' })), 'Updated a memory');
  assert.equal(toolCallUtils.formatToolResultMeta('memory', meta({ action: 'forget' })), 'Forgot a memory');
  assert.equal(toolCallUtils.formatToolResultMeta('memory', meta({ status: 'pending_approval' })), 'Memory waiting for approval');
  assert.equal(toolCallUtils.formatToolResultMeta('memory', meta({ status: 'refused', reason: 'capacity' })), '');
  assert.equal(toolCallUtils.formatToolResultMeta('memory', meta({ action: 'recall', status: 'ok' })), '');
  assert.equal(toolCallUtils.isToolRunFoldable({ toolName: 'memory', status: 'completed' }), false);
});

test('directory-target tools expose their path argument, never the pattern, and nothing when it is absent', () => {
  const { getToolPathTarget } = require('../renderer/chat/tool-call-utils');
  assert.equal(getToolPrimaryPath('list_dir', { path: 'src/utils' }), 'src/utils');
  assert.equal(getToolPrimaryPath('list_dir', {}), '');
  assert.equal(getToolPrimaryPath('list_dir', { path: '.' }), '');
  assert.equal(getToolPrimaryPath('glob_files', { pattern: 'src/**/*.js', path: 'renderer' }), 'renderer');
  assert.equal(getToolPrimaryPath('glob_files', { pattern: 'src/**/*.js' }), '');
  assert.equal(getToolPrimaryPath('grep_search', { pattern: 'TODO|FIXME', path: 'sidecar/ai' }), 'sidecar/ai');
  assert.equal(getToolPrimaryPath('grep_search', { pattern: 'a/b' }), '');
  assert.equal(getToolPrimaryPath('grep_search', { pattern: 'a', path: './' }), '');

  assert.deepEqual(getToolPathTarget('list_dir', { path: 'src' }), { path: 'src', kind: 'dir', appendChip: false });
  assert.deepEqual(getToolPathTarget('glob_files', { pattern: '*.js', path: 'src' }), { path: 'src', kind: 'dir', appendChip: true });
  assert.deepEqual(getToolPathTarget('grep_search', { pattern: 'x', path: 'src/app.js' }), { path: 'src/app.js', kind: '', appendChip: true });
  assert.deepEqual(getToolPathTarget('grep_search', { pattern: 'x', path: 'src/' }), { path: 'src/', kind: 'dir', appendChip: true });
  assert.deepEqual(getToolPathTarget('read_file', { path: 'a.js' }), { path: 'a.js', kind: '', appendChip: false });
  assert.deepEqual(getToolPathTarget('glob_files', { pattern: '*.js' }), { path: '', kind: '', appendChip: false });
});

test('a command preview shows hidden characters as markers instead of honoring them', () => {
  assert.equal(getApprovalCommandPreview('run_command', { command: 'echo a\u202Etxt.exe' }), 'echo a\u27E8U+202E\u27E9txt.exe');
  assert.equal(getApprovalCommandPreview('run_command', { command: 'echo a\n  b' }), 'echo a\n  b');
});

test('scheduled-check rows name what Jenny did by the action alone, with the check or a count beside the status (row 215)', () => {
  const utils = require('../renderer/chat/tool-call-utils');
  const hostile = { label: '<img src=x> HOSTILE', instruction: 'HOSTILE', purpose: 'HOSTILE', title: 'HOSTILE', path: 'HOSTILE' };
  assert.equal(utils.getToolRowDisplayName('schedule_change'), 'Scheduled checks');
  assert.equal(utils.getToolRowDisplayName('schedule_list'), 'Scheduled checks');
  assert.equal(utils.getToolDisplayName('schedule_change'), 'Schedule Change', 'the approval card keeps the tool name');
  assert.equal(utils.getToolRowDisplayName('read_file'), utils.getToolDisplayName('read_file'));
  const words = { create: 'Added a check', update: 'Changed a check', enable: 'Turned a check on', disable: 'Turned a check off', cancel: 'Deleted a check' };
  for (const [action, expected] of Object.entries(words)) {
    assert.equal(utils.formatToolCallSummary('schedule_change', { action, ...hostile }), expected);
  }
  for (const action of ['delete', 'constructor', '__proto__', '', 7, null]) {
    assert.equal(utils.formatToolCallSummary('schedule_change', { action, ...hostile }), 'Scheduled checks', String(action));
  }
  assert.equal(utils.formatToolCallSummary('schedule_list', {}), 'Looked at your checks');
  assert.equal(utils.formatToolResultMeta('schedule_change', { result_kind: 'schedule_change', status: 'ok', label: 'What finished overnight' }), 'What finished overnight');
  assert.equal(utils.formatToolResultMeta('schedule_change', { result_kind: 'schedule_change', status: 'refused', reason: 'denied' }), '');
  assert.equal(utils.formatToolResultMeta('schedule_list', { result_kind: 'schedule_list', status: 'ok', check_count: 3 }), '3 checks');
  assert.equal(utils.formatToolResultMeta('schedule_list', { result_kind: 'schedule_list', status: 'ok', check_count: 1 }), '1 check');
  assert.equal(utils.formatToolResultMeta('schedule_list', { result_kind: 'schedule_list', status: 'ok', check_count: 'x' }), '');
});

test('data-file rows name the file or a count; the row count is header meta from dataset results only (row 238)', () => {
  const utils = require('../renderer/chat/tool-call-utils');
  assert.equal(utils.formatToolCallSummary('dataset_inspect', { paths: ['data/2026/sales.parquet'] }), 'Inspect sales.parquet');
  assert.equal(utils.formatToolCallSummary('dataset_inspect', { paths: ['a.csv', 'b.csv', 'c.csv'] }), 'Inspect 3 data files');
  const query = { sources: [{ name: 'sales', path: 'data\\sales.parquet' }], sql: 'SELECT 1' };
  const withRows = { metadata: { result_kind: 'dataset', row_count: 42, truncated: false } };
  assert.equal(utils.formatToolCallSummary('dataset_query', query, withRows), 'Query sales.parquet', 'the label never carries the count');
  assert.equal(utils.formatToolCallSummary('dataset_query', { sources: [{ path: 'a.csv' }, { path: 'b.csv' }] }), 'Query 2 data files');
  assert.equal(utils.formatToolResultMeta('dataset_query', withRows.metadata), '42 rows');
  assert.equal(utils.formatToolResultMeta('dataset_query', { result_kind: 'dataset', row_count: 1 }), '1 row');
  assert.equal(utils.formatToolResultMeta('dataset_query', { result_kind: 'dataset', row_count: 50, truncated: true }), 'first 50 rows');
  for (const metadata of [{ row_count: 9 }, { result_kind: 'dataset', row_count: -1 }, { result_kind: 'dataset', row_count: '9' }, { result_kind: 'dataset', row_count: 1.5 }, { result_kind: 'dataset', row_count: 2 ** 53 }]) {
    assert.equal(utils.formatToolResultMeta('dataset_query', metadata), '', JSON.stringify(metadata));
  }
  assert.equal(utils.formatToolResultMeta('dataset_inspect', withRows.metadata), '');
  // Hostile input never throws, never prints an object, and shows direction characters as markers.
  for (const paths of ['not-a-list', null, [{ a: 1 }], [7, null], [Object.create(null)]]) {
    assert.equal(utils.formatToolCallSummary('dataset_inspect', { paths }), 'Inspect data files', JSON.stringify(paths));
  }
  for (const sources of [null, {}, [{ path: {} }], [null], [{ path: ['x.csv'] }]]) {
    assert.equal(utils.formatToolCallSummary('dataset_query', { sources }), 'Query data files', JSON.stringify(sources));
  }
  assert.equal(utils.formatToolCallSummary('dataset_inspect', { paths: ['data/x\u202Etxt.csv'] }), 'Inspect x\u27E8U+202E\u27E9txt.csv');
  assert.ok(utils.formatToolCallSummary('dataset_inspect', { paths: ['a'.repeat(100000) + '.csv'] }).length < 200);
  assert.equal(utils.getToolIcon('dataset_inspect'), utils.getToolIcon('dataset_query'));
});

test('row 145 C8: a command result with an exit code and no command key is summarized as an exit, never as its raw first line', () => {
  const { summarizeToolFailure } = require('../renderer/chat/tool-call-utils');
  const fail = (outputText) => summarizeToolFailure({ isError: true, status: 'errored', outputText });
  assert.equal(fail('{"stdout":"x","stderr":"y","exit_code":2}'), 'failed, exit 2');
  assert.equal(fail(JSON.stringify({ stdout: 'a', stderr: '', exit_code: 1, timed_out: true })), 'timed out');
  assert.equal(fail('{"stdout":"x","timed_out":true}'), 'timed out');
  assert.equal(fail('{"command":"npm test","stderr":"npm ERR! bad","exit_code":1}'), 'npm ERR! bad', 'the desktop shape with a command key is unchanged');
  assert.notEqual(fail('{"exit_code":"1","stdout":"x"}'), 'failed, exit 1');
});
