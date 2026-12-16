'use strict';

// Row 34 S5 step 2: the script tool card. run_command (and its Bash/bash
// aliases), run_temp_script and python_execute show their output first, then
// a "Changed files" section built from the shared .file-diff rows, with honest
// notices from scripted_change_review that never read as "no changes".

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const toolCallUtils = require('../renderer/chat/tool-call-utils');
const detailBody = require('../renderer/chat/renderer-tool-detail-body');
const fileDiffBindings = require('../renderer/chat/renderer-file-diff-bindings');
const { escapeHtml } = require('../shared/string-utils');
const { withInventory } = require('./helpers/inventory-harness');
const { loadCascade } = require('./helpers/css-cascade');
const { createTranscriptToolCallRenderer } = require('../renderer/chat/renderer-transcript-tool-calls');
const { createTurnRowToolRenderUtils } = require('../renderer/chat/renderer-turn-row-tool-render-utils');

function review(overrides = {}) {
  return {
    schema_version: 1,
    state: 'observed',
    certainty: 'observed_during_call',
    call_outcome: 'succeeded',
    changed_paths: ['src/app.py'],
    changed_path_count: 1,
    diff_count: 1,
    summary_only_count: 0,
    omitted_count: 0,
    coverage: 'git_status_paths',
    ...overrides,
  };
}

function fullDiff(path = 'src/app.py', overrides = {}) {
  return {
    diff_id: `scripted:${path}`, operation_index: 0, path, status: 'modified', review_state: 'full',
    body_kind: 'inline_hunks', additions: 2, deletions: 1, truncated: false, truncation_reason: null,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-a = 1', '+a = 2', '+b = 3'] }],
    ...overrides,
  };
}

function summaryDiff(path, reason) {
  return {
    diff_id: `scripted:${path}`, operation_index: 1, path, status: 'modified', review_state: 'summary_only',
    body_kind: 'summary_only', additions: 0, deletions: 0, truncated: true, truncation_reason: reason, hunks: [],
  };
}

const SCRIPTED_MODELS = {
  run_command: (metadata, extra = {}) => ({
    toolName: 'run_command', toolKind: 'Bash', callId: 'call-cmd', sessionId: 'session-s5', domToken: 'cmd',
    input: { command: 'python fix.py' }, inputJson: '{"command":"python fix.py"}',
    outputText: '', metadata: { stdout: 'fixed\n', exit_code: 0, ...metadata }, ...extra,
  }),
  run_temp_script: (metadata, extra = {}) => ({
    toolName: 'run_temp_script', toolKind: 'run_temp_script', callId: 'call-temp', sessionId: 'session-s5', domToken: 'temp',
    input: { language: 'python', script: 'print("fixed")' }, inputJson: '{"language":"python","script":"print(\\"fixed\\")"}',
    outputText: '', metadata: { stdout: 'fixed\n', exit_code: 0, ...metadata }, ...extra,
  }),
  python_execute: (metadata, extra = {}) => ({
    toolName: 'python_execute', toolKind: 'python_execute', callId: 'call-py', sessionId: 'session-s5', domToken: 'py',
    input: { code: 'print("fixed")' }, inputJson: '{"code":"print(\\"fixed\\")"}',
    outputText: JSON.stringify({ stdout: 'fixed\n' }), metadata: { ...metadata }, ...extra,
  }),
};

function detailDoc(model) {
  const html = detailBody.createToolDetailBody({ toolCallUtils }).buildDetailBodyMarkup(model);
  return new JSDOM(`<body>${html}</body>`).window.document;
}

// The detail body is the only renderer of a scripted tool's card body.
function renderers(t) {
  withInventory(t);
  return [
    ['detail body', (model) => detailDoc(model)],
  ];
}

function kickers(doc) {
  return Array.from(doc.querySelectorAll('.tool-call-section-kicker'), (node) => node.textContent.trim());
}

function changedFilesSection(doc) {
  return Array.from(doc.querySelectorAll('.tool-call-section'))
    .find((section) => section.querySelector('.tool-call-section-kicker')?.textContent.trim() === 'Changed files') || null;
}

function noticeTexts(doc) {
  const section = changedFilesSection(doc);
  return section ? Array.from(section.querySelectorAll('.tool-call-empty'), (node) => node.textContent.trim()) : [];
}

test('all three scripted tools render their output, then the changed files', (t) => {
  fileDiffBindings.disposeFileDiffBindings();
  t.after(() => fileDiffBindings.disposeFileDiffBindings());
  for (const [label, render] of renderers(t)) {
    for (const [toolName, build] of Object.entries(SCRIPTED_MODELS)) {
      const doc = render(build({ diffs: [fullDiff()], scripted_change_review: review() }));
      const names = kickers(doc);
      const changedAt = names.indexOf('Changed files');
      assert.ok(changedAt > 0, `${label} ${toolName}: Changed files section present after output (${names})`);
      assert.ok(names.slice(0, changedAt).some((name) => /Stdout|Output/.test(name)), `${label} ${toolName}: output first`);
      const section = changedFilesSection(doc);
      const rows = section.querySelectorAll('.file-diff');
      assert.equal(rows.length, 1, `${label} ${toolName}: one diff row`);
      assert.equal(section.querySelector('.file-diff-basename').textContent, 'app.py');
      assert.equal(section.querySelector('.file-diff-count-add').textContent, '+2');
      assert.ok(doc.body.textContent.includes('fixed'), `${label} ${toolName}: output text kept`);
      assert.equal(noticeTexts(doc).length, 0, `${label} ${toolName}: an observed review adds no notice`);
    }
  }
});

test('a sensitive file renders path-only with the secrets note; other summary-only rows keep their look', (t) => {
  for (const [label, render] of renderers(t)) {
    const doc = render(SCRIPTED_MODELS.run_command({
      diffs: [summaryDiff('.env', 'sensitive_path'), summaryDiff('big.log', 'time_limit')],
      scripted_change_review: review({ state: 'partial', changed_path_count: 2, summary_only_count: 2 }),
    }));
    const [sensitive, other] = changedFilesSection(doc).querySelectorAll('.file-diff');
    assert.equal(sensitive.querySelector('.file-diff-basename').textContent, '.env');
    assert.equal(sensitive.querySelector('.file-diff-truncated').textContent, 'contents not shown: looks like a secrets file');
    assert.equal(sensitive.querySelector('.file-diff-body'), null, `${label}: no diff body for a sensitive file`);
    assert.equal(sensitive.querySelector('.file-diff-chevron'), null);
    assert.equal(sensitive.querySelector('.file-diff-open'), null, `${label}: path only, no editor link`);
    assert.equal(other.querySelector('.file-diff-truncated').textContent, 'took too long to compare', 'row 160: the reason names why');
  }
});

test('unavailable and unsupported reviews say so honestly and never read as no changes', (t) => {
  const cases = [
    [review({ state: 'unavailable', reason: 'probe_failed', changed_paths: [], changed_path_count: 0 }), "Couldn't check which files changed"],
    [review({ state: 'unavailable', reason: 'status_over_limit', changed_paths: [], changed_path_count: 0 }), "Couldn't check which files changed"],
    [review({ state: 'unsupported', reason: 'not_git', changed_paths: [], changed_path_count: 0 }), 'Change tracking needs a git folder'],
  ];
  for (const [label, render] of renderers(t)) {
    for (const [scriptedReview, copy] of cases) {
      for (const build of Object.values(SCRIPTED_MODELS)) {
        const doc = render(build({ scripted_change_review: scriptedReview }));
        assert.deepEqual(noticeTexts(doc), [copy], `${label}: ${scriptedReview.state}/${scriptedReview.reason}`);
        assert.doesNotMatch(doc.body.textContent, /no changes/i);
      }
    }
  }
});

test('a background start and a background finish carry their own copy', (t) => {
  for (const [label, render] of renderers(t)) {
    const started = render(SCRIPTED_MODELS.run_command({
      scripted_change_review: review({ state: 'unavailable', reason: 'background', changed_paths: [], changed_path_count: 0 }),
    }));
    assert.deepEqual(noticeTexts(started), ['Changes are checked when it finishes'], label);

    const finished = render(SCRIPTED_MODELS.run_command({
      diffs: [fullDiff('a.py'), fullDiff('b.py'), fullDiff('c.py')],
      scripted_change_review: review({ certainty: 'background_window', changed_path_count: 3, diff_count: 3 }),
    }));
    assert.deepEqual(noticeTexts(finished), ['3 files changed while it ran (may include other edits)'], label);
    assert.equal(changedFilesSection(finished).querySelectorAll('.file-diff').length, 3);

    const single = render(SCRIPTED_MODELS.run_command({
      diffs: [fullDiff('a.py')],
      scripted_change_review: review({ certainty: 'background_window', changed_path_count: 1 }),
    }));
    assert.deepEqual(noticeTexts(single), ['1 file changed while it ran (may include other edits)'], label);
  }
});

test('files over the cap are counted, not dropped silently', (t) => {
  for (const [label, render] of renderers(t)) {
    const doc = render(SCRIPTED_MODELS.python_execute({
      diffs: [fullDiff()],
      scripted_change_review: review({ state: 'partial', changed_path_count: 56, omitted_count: 55 }),
    }));
    assert.deepEqual(noticeTexts(doc), ['55 more files not shown'], label);
  }
});

test('an observed review with no changed paths leaves the card unchanged', (t) => {
  for (const [label, render] of renderers(t)) {
    const doc = render(SCRIPTED_MODELS.run_command({
      scripted_change_review: review({ changed_paths: [], changed_path_count: 0, diff_count: 0 }),
    }));
    assert.equal(changedFilesSection(doc), null, label);
  }
});

test('a failed python_execute keeps its error and still shows the changed files after it', (t) => {
  for (const [label, render] of renderers(t)) {
    const doc = render(SCRIPTED_MODELS.python_execute({
      diffs: [fullDiff()],
      scripted_change_review: review({ call_outcome: 'failed' }),
    }, {
      isError: true, status: 'errored',
      outputText: JSON.stringify({ stdout: 'half done\n', error: { message: 'ValueError: bad', traceback: 'Traceback\nValueError: bad' } }),
    }));
    const names = kickers(doc);
    const errorAt = names.findIndex((name) => /Error/.test(name));
    const changedAt = names.indexOf('Changed files');
    assert.ok(errorAt >= 0, `${label}: error shown (${names})`);
    assert.ok(changedAt > errorAt, `${label}: changed files after the error (${names})`);
    assert.ok(doc.body.textContent.includes('ValueError: bad'));
    assert.equal(changedFilesSection(doc).querySelectorAll('.file-diff').length, 1);
  }
});

test('a failed run_command keeps its exit presentation and shows the changed files', (t) => {
  for (const [label, render] of renderers(t)) {
    const doc = render(SCRIPTED_MODELS.run_command({
      exit_code: 1, stderr: 'boom', diffs: [fullDiff()], scripted_change_review: review({ call_outcome: 'failed' }),
    }, { isError: true, status: 'errored' }));
    assert.ok(doc.querySelector('.bash-exit-badge'), `${label}: exit badge kept`);
    assert.match(doc.querySelector('.bash-exit-badge').textContent, /exit 1/);
    assert.equal(changedFilesSection(doc).querySelectorAll('.file-diff').length, 1, label);
  }
});

test('long output stays clamped at ten lines in the detail body when files changed', () => {
  const stdout = Array.from({ length: 30 }, (_, index) => `line ${index}`).join('\n');
  const doc = detailDoc(SCRIPTED_MODELS.run_command({ stdout, diffs: [fullDiff()] }));
  const stdoutSection = Array.from(doc.querySelectorAll('.tool-call-section'))
    .find((section) => section.querySelector('.tool-call-section-kicker')?.textContent.trim() === 'Stdout');
  assert.equal(stdoutSection.querySelector('pre').getAttribute('data-detail-clamped'), 'true');
  assert.match(stdoutSection.querySelector('.tool-detail-toggle').textContent, /Show 20 more lines/);
});

test('header meta counts files and full/partial lines for scripted tools only', () => {
  const metadata = {
    diffs: [fullDiff('a.py'), fullDiff('b.py', { review_state: 'partial', additions: 3, deletions: 0 }), summaryDiff('.env', 'sensitive_path')],
    scripted_change_review: review({ state: 'partial', changed_path_count: 4 }),
  };
  for (const name of ['run_command', 'Bash', 'bash', 'run_temp_script', 'python_execute']) {
    assert.deepEqual(toolCallUtils.getToolLineCounts(name, metadata, 'completed', false), { files: 4, additions: 5, deletions: 1 }, name);
    assert.deepEqual(toolCallUtils.getToolLineCounts(name, metadata, 'errored', true), { files: 4, additions: 5, deletions: 1 }, `${name} failed`);
  }
  assert.deepEqual(
    toolCallUtils.getToolLineCounts('run_command', { diffs: [summaryDiff('.env', 'sensitive_path')] }, 'completed', false),
    { files: 1 },
    'no +/- when no diff carries reviewable lines; files fall back to the diff count'
  );
  assert.equal(toolCallUtils.getToolLineCounts('run_command', { diffs: [] }, 'completed', false), null);
  assert.equal(toolCallUtils.getToolLineCounts('run_command', { scripted_change_review: review() }, 'completed', false), null);
  assert.equal(toolCallUtils.getToolLineCounts('run_command', { diff: fullDiff() }, 'completed', false), null);
  assert.deepEqual(toolCallUtils.getToolLineCounts('Edit', { diff: fullDiff() }, 'completed', false), { additions: 2, deletions: 1 });
});

function renderRows(toolName, meta, isError = false) {
  const input = { command: 'python fix.py' };
  const result = { call_id: 'call-s5', tool_name: toolName, metadata: meta, is_error: isError, duration_ms: 300 };
  const use = { id: 'use-s5', role: 'assistant', kind: 'tool_use', tool_call: { call_id: 'call-s5', tool_name: toolName, input, status: 'running' } };
  const message = { id: 'result-s5', role: 'tool', kind: 'tool_result', tool_result: result };
  const transcript = createTranscriptToolCallRenderer({ escapeHtml, toolCallUtils });
  const timeline = createTurnRowToolRenderUtils({ escapeHtml });
  return [
    transcript.renderToolCallBlock(use, [use, message], {}),
    timeline.buildToolCallRowMarkup({ row_id: 'row-s5', payload: { tool_call_id: 'call-s5', tool_name: toolName, input, state: 'running' } }, [message], {
      pairedToolResultRow: { primary_message_id: message.id, payload: result },
    }),
  ];
}

test('both header render paths show "{n} files changed · +a −d" for a scripted call', () => {
  const meta = {
    stdout: 'ok', exit_code: 1,
    diffs: [fullDiff('a.py'), fullDiff('b.py')],
    scripted_change_review: review({ changed_path_count: 2, call_outcome: 'failed' }),
  };
  for (const markup of renderRows('run_command', meta, true)) {
    const doc = new JSDOM(markup).window.document;
    const counts = doc.querySelector('.tool-call-status-cluster > .tool-call-line-counts');
    assert.ok(counts, 'count group present');
    assert.equal(counts.querySelector('.tool-call-line-files').textContent, '2 files changed');
    assert.equal(counts.querySelector('.tool-call-line-add').textContent, '+4');
    assert.equal(counts.querySelector('.tool-call-line-remove').textContent, '−2');
    assert.match(counts.textContent.replace(/\s+/g, ' '), /2 files changed · /);
  }
  for (const markup of renderRows('python_execute', { diffs: [summaryDiff('.env', 'sensitive_path')] })) {
    const doc = new JSDOM(markup).window.document;
    assert.equal(doc.querySelector('.tool-call-line-files').textContent, '1 file changed');
    assert.equal(doc.querySelector('.tool-call-line-add'), null);
  }
});

test('a synced-workspace run lists paths not copied back, host-run files and a missing undo', (t) => {
  const synced = (overrides = {}) => review({
    coverage: 'synced_write_back', refused_paths: [], refused_count: 0, host_run_paths: [], host_run_count: 0,
    restore_point: { kind: 'git_checkpoint', ref: 'refs/jenny/sandbox/s1/2', created_at: '2026-11-03T10:00:00.000Z' }, ...overrides,
  });
  for (const [label, render] of renderers(t)) {
    const clean = render(SCRIPTED_MODELS.run_command({ diffs: [fullDiff()], scripted_change_review: synced() }));
    assert.deepEqual(noticeTexts(clean), [], `${label}: an applied run with a restore point adds no notice`);

    const doc = render(SCRIPTED_MODELS.run_command({
      diffs: [fullDiff('package.json')],
      scripted_change_review: synced({
        state: 'partial', changed_paths: ['package.json'], restore_point: { kind: 'none', reason: 'not_git' },
        host_run_paths: ['package.json', '.vscode/tasks.json'], host_run_count: 2,
        refused_paths: [{ path: 'src/a.py', reason: 'conflict' }, { path: '.git/hooks/pre-commit', reason: 'protected' },
          { path: 'link', reason: 'symlink' }, { path: 'x', reason: 'outbox_invalid' }], refused_count: 4,
      }),
    }));
    assert.deepEqual(noticeTexts(doc), [
      'No undo for this run',
      'These files run on this computer later: package.json, .vscode/tasks.json',
      '4 changes were not copied back',
      'src/a.py: changed in your folder while it ran',
      '.git/hooks/pre-commit: protected location',
      'link: link or special file',
      "x: couldn't be written",
    ], label);
    assert.equal(changedFilesSection(doc).querySelectorAll('.file-diff').length, 1);

    const many = render(SCRIPTED_MODELS.run_command({
      scripted_change_review: synced({
        state: 'partial', changed_paths: [], changed_path_count: 0, refused_count: 12,
        refused_paths: Array.from({ length: 12 }, (_, index) => ({ path: `f${index}`, reason: 'path_reserved_name' })),
      }),
    }));
    const texts = noticeTexts(many);
    assert.equal(texts[0], '12 changes were not copied back');
    assert.equal(texts[1], 'f0: name not allowed on Windows');
    assert.equal(texts.at(-1), '(+2 more)');
    assert.equal(texts.length, 12, `${label}: no undo line when nothing was copied back`);
  }
});

test('a synced write-back that failed or was too large says what happened to the folder', (t) => {
  const base = { coverage: 'synced_write_back', refused_paths: [], refused_count: 0, host_run_paths: [], host_run_count: 0,
    changed_paths: [], changed_path_count: 0, diff_count: 0 };
  for (const [label, render] of renderers(t)) {
    const large = render(SCRIPTED_MODELS.run_command({ scripted_change_review: review({ ...base, state: 'unavailable', reason: 'write_back_too_large' }) }));
    assert.deepEqual(noticeTexts(large), ['Too many changes to copy back; your folder was not changed'], label);
    const failed = render(SCRIPTED_MODELS.run_command({ scripted_change_review: review({ ...base, state: 'unavailable', reason: 'write_back_failed' }) }));
    assert.deepEqual(noticeTexts(failed), ["Changes couldn't be copied back to your folder"], label);
  }
});

test('row 145 C8: a failed command with a parsed result shows no second Error section; one without keeps it', (t) => {
  for (const [label, render] of renderers(t)) {
    const parsed = render(SCRIPTED_MODELS.run_command({}, { isError: true, status: 'errored', metadata: { exit_code: 1 },
      outputText: JSON.stringify({ stdout: 'PASS a\n', stderr: 'FAIL b\n', exit_code: 1 }) }));
    assert.deepEqual(kickers(parsed).filter((name) => /Error/.test(name)), [], `${label}: the result is shown once (${kickers(parsed)})`);
    assert.ok(kickers(parsed).includes('Command'), label);
    assert.match(parsed.querySelector('.bash-exit-badge').textContent, /exit 1/, label);
    assert.match(parsed.body.textContent, /FAIL b/, label);
    const refused = render(SCRIPTED_MODELS.run_command({}, { isError: true, status: 'errored', metadata: {},
      outputText: 'The command was not run: this project does not allow commands.' }));
    assert.ok(kickers(refused).some((name) => /Error/.test(name)), `${label}: a refusal keeps its Error section (${kickers(refused)})`);
    assert.match(refused.body.textContent, /does not allow commands/, label);
  }
});

// Row 250: one non-interactive inventory badge after the output, by exit state.
test('the exit badge follows the state matrix and says its wording once', (t) => {
  const cases = [
    ['exit 0', { exit_code: 0 }, 'inv-badge--success', 'exit 0'],
    ['exit 2', { exit_code: 2 }, 'inv-badge--danger', 'exit 2'],
    ['timeout with exit 0', { exit_code: 0, timed_out: true }, 'inv-badge--danger', 'exit 0 (timed out)'],
    ['timeout with exit 3', { exit_code: 3, timedOut: true }, 'inv-badge--danger', 'exit 3 (timed out)'],
    ['timeout without a code', { exit_code: undefined, timed_out: true }, 'inv-badge--danger', 'timed out'],
  ];
  for (const [label, render] of renderers(t)) {
    for (const [name, metadata, tone, text] of cases) {
      const doc = render(SCRIPTED_MODELS.run_command(metadata));
      const badges = doc.querySelectorAll('.bash-exit-badge');
      assert.equal(badges.length, 1, `${label} ${name}: one badge`);
      assert.ok(badges[0].matches(`.inv-badge.${tone}`), `${label} ${name}: ${badges[0].className}`);
      assert.equal(badges[0].textContent, text, `${label} ${name}`);
      assert.equal(doc.body.textContent.split(text).length - 1, 1, `${label} ${name}: wording once`);
      assert.equal(badges[0].querySelector('button, a, [tabindex]'), null, `${label} ${name}: inert`);
    }
    const none = render(SCRIPTED_MODELS.run_command({ exit_code: undefined }));
    assert.equal(none.querySelector('.bash-exit-badge'), null, `${label}: no code and no timeout draws no badge`);
  }
});

test('the inventory badge is borderless with 4 px corners and the Bash badge keeps no pill of its own', () => {
  const css = loadCascade({ sheets: ['renderer/inventory/inventory.css', 'styles/chat-tools.css'] });
  assert.ok(css.declares('.inv-badge', 'border', /^(0|none)$/), 'borderless');
  assert.ok(css.declares('.inv-badge', 'border-radius', /^(4px|var\(--radius-xs\))$/), '4px corners');
  assert.equal(css.values('.inv-badge', 'border-radius').length, 1);
  for (const selector of ['.bash-exit-badge', '.bash-exit-success', '.bash-exit-error']) {
    for (const prop of ['border-radius', 'border', 'background', 'color']) {
      assert.deepEqual(css.values(selector, prop), [], `${selector} paints no ${prop}`);
    }
  }
  for (const tone of ['success', 'danger', 'warning', 'pending', 'muted']) {
    const rules = css.rulesFor(`.inv-badge--${tone}`);
    assert.ok(rules.length > 0, `${tone} tone`);
    assert.equal(css.values(`.inv-badge--${tone}`, 'border-color').length, 0, `${tone} paints no border`);
  }
  const foundation = loadCascade({ sheets: ['styles/foundation.css'] });
  assert.ok(foundation.declares(':root', '--radius-xs', '4px'));
});
