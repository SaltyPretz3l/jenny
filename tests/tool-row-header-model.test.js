'use strict';

// new-test-file: toolRowHeaderModel (renderer/chat/tool-call-status.js) is a new pure model (row 249). One tool step's header as data,
// shared by Local Chat's tool rows and Team Project Chat's step lines; plus the parity of the same turn drawn by
// Local Chat's row chain, Team's compact step lines and Team's Details panel (the three real rendering entries).

const test = require('node:test');
const assert = require('node:assert/strict');

const hm = require('../renderer/chat/tool-call-status').toolRowHeaderModel;
const tcu = require('../renderer/chat/tool-call-utils');
const pop = require('../renderer/team/renderer-team-turn-pop');
const steps = require('../renderer/team/renderer-team-turn-steps');
const { escapeHtml } = require('../shared/string-utils');
const fx = require('./helpers/team-turn-fixtures');

globalThis.inventory = { ...(globalThis.inventory || {}), actionButton: require('../renderer/inventory/action-button') };

const { TURN, KEY, page, parse, countDetailRegistrations } = fx;
let seq = 0;
const use = (...args) => ({ ...fx.use(...args), event_seq: (seq += 1) });
const result = (...args) => ({ ...fx.result(...args), event_seq: (seq += 1) });
const text = (id, content) => ({ id, role: 'assistant', content, status: 'complete', turn_id: TURN, event_seq: (seq += 1) });
const prompt = () => ({ id: 'u1', role: 'user', content: 'Read the readme and fix it', status: 'complete', turn_id: TURN, event_seq: 0 });

// Text, read, text and two edits; one failed command.
function turn() {
  seq = 0;
  return [prompt(), text('a0', 'Let me look first.'), use('t1', 'read_file', { path: 'README.md' }), result('t1', 'read_file'), text('a1', 'It needs two fixes.'),
    use('t2', 'edit_file', { path: 'README.md', old_string: 'a\nb', new_string: 'c' }), result('t2', 'edit_file'),
    use('t3', 'write_file', { path: 'docs/new.md', content: 'x\ny\nz\n' }), result('t3', 'write_file'),
    use('t4', 'run_command', { command: 'npm test' }), result('t4', 'run_command', { is_error: true, output_text: JSON.stringify({ stdout: '', stderr: 'FAIL', exit_code: 1 }), metadata: { exit_code: 1 } }),
    text('a2', 'Done: the readme reads well now.')];
}

// The facts a reader sees on each step, read from one surface's markup.
function factsOf(root) {
  return [...root.querySelectorAll('[data-tool-status]')].filter((el) => el.querySelector('.tool-call-name')).map((row) => ({
    status: row.getAttribute('data-tool-status'),
    name: row.querySelector('.tool-call-name').textContent,
    path: ((row.querySelector('.team-step__path, .tool-path-text, .tool-path-chip') || {}).textContent || ''),
    words: ((row.querySelector('.tool-call-row-summary') || {}).textContent || ''),
    add: ((row.querySelector('.tool-call-line-add') || {}).textContent || ''),
    remove: ((row.querySelector('.tool-call-line-remove') || {}).textContent || ''),
    failure: ((row.querySelector('.tool-call-failure-summary') || {}).textContent || ''),
    status_label: ((row.querySelector('.tool-call-status-label') || {}).textContent || ''),
  }));
}

// Local Chat's own row chain over the same messages (the trusted desktop mode, not the Team's compact one).
function localChatHtml(local, view = 'everything') {
  const projected = pop.turnRowsOf({ messages: local, turnId: TURN, live: false });
  const utils = require('../renderer/chat/renderer-turn-row-render-utils').createTurnRowRenderUtils({ escapeHtml, renderMarkdown: (t) => '<p>' + escapeHtml(t) + '</p>',
    renderStreamingMarkdownUnits: (t) => ({ html: escapeHtml(t), units: [], changedStartIndex: -1 }), renderThinkingWidget: () => '', getApprovalCardState: () => null, getFeatureFlags: () => ({}) });
  return utils.buildTurnRowListMarkup(projected.rows, projected.local, { turnRows: projected.rows, transcriptView: view, sessionId: 'local-1', turnId: TURN,
    messageById: new Map(projected.local.map((m) => [m.id, m])), turnPhase: 'done', skipLazyDetailRegistration: true });
}

test('row 249 first workflow: Local Chat, Team steps and Team Details show the same steps, in order, with the same facts', () => {
  const doc = page();
  const local = pop.toLocalMessages(turn());
  const localFacts = factsOf(parse(doc, localChatHtml(local)));
  const details = parse(doc, pop.turnBodyHtml({ messages: local, doc, sessionKey: KEY, turnId: TURN }));
  const detailsFacts = factsOf(details);
  const model = steps.read({ messages: steps.stepMessages(local), turnId: TURN });
  const teamFacts = factsOf(parse(doc, steps.workHtml(model, { turnId: TURN, open: true }).body));
  const expected = [
    { status: 'completed', name: 'Read', path: 'README.md', words: '', add: '', remove: '', failure: '', status_label: 'Success' },
    { status: 'completed', name: 'Edit', path: 'README.md', words: '', add: '+1', remove: '−2', failure: '', status_label: 'Success' },
    { status: 'completed', name: 'Write', path: 'docs/new.md', words: '', add: '+3', remove: '−0', failure: '', status_label: 'Success' },
  ];
  for (const [name, facts] of [['Local Chat', localFacts], ['Team Details', detailsFacts], ['Team steps', teamFacts]]) {
    assert.deepEqual(facts.slice(0, 3), expected, name);
    assert.equal(facts.length, 4, name + ': four steps, the read once');
    assert.equal(facts[3].name, 'Run command', name);
    assert.match(facts[3].failure, /exit 1/, name + ': the failure is said, no invented success');
  }
  assert.deepEqual(teamFacts, detailsFacts, 'Team steps and Details agree to the letter');
  assert.deepEqual(model.lines, { additions: 4, deletions: 2 }, 'the heading counts sum the steps\' own counts');
  assert.equal(model.failed, 1);
  // Local Chat and Details interleave text and steps in time order (row 249 D1); the Team channel keeps its compact layout.
  const order = [...details.querySelectorAll('[data-row-kind]')].map((row) => row.getAttribute('data-row-kind')).filter((k) => k !== 'user_bubble');
  assert.deepEqual(order, ['assistant_text', 'tool_call', 'assistant_text', 'tool_call', 'tool_call', 'tool_call', 'assistant_text']);
});

test('row 249: Team step lines are built from data through the shared header builder; a builder that throws leaves the empty model, not a crash', () => {
  const local = pop.toLocalMessages(turn());
  const real = tcu.buildToolHeaderInner;
  const drawn = [];
  tcu.buildToolHeaderInner = (fields, options) => { drawn.push(fields.displayToolName); return real(fields, options); };
  try {
    const model = steps.read({ messages: steps.stepMessages(local), turnId: TURN });
    assert.equal(model.count, 4);
    assert.deepEqual(drawn, ['Read', 'Edit', 'Write', 'Run command'], 'each line\'s header is drawn from the model\'s own fields, in order');
    tcu.buildToolHeaderInner = () => { throw new Error('Local header changed'); };
    const broken = steps.read({ messages: steps.stepMessages(local), turnId: TURN });
    assert.deepEqual([broken.count, broken.rows.length, broken.sentence], [0, 0, ''], 'no line is better than a thrown draw');
    assert.deepEqual(steps.workHtml(broken, { turnId: TURN, open: true }), { html: '', body: '' });
  } finally { tcu.buildToolHeaderInner = real; }
});

test('row 249: reading the steps registers no lazy details, which the panel\'s own builder does', () => {
  const local = pop.toLocalMessages(turn());
  assert.equal(countDetailRegistrations(() => pop.turnBodyHtml({ messages: local, doc: page(), sessionKey: KEY, turnId: TURN })) > 0, true, 'the probe sees the store');
  assert.equal(countDetailRegistrations(() => steps.read({ messages: steps.stepMessages(local), turnId: TURN })), 0);
});

test('row 249: a long turn projects only the call that is new, over pages of fresh equal host objects', () => {
  const host = steps.stepMessages(turn());
  const real = pop.turnRowsOf;
  let projections = 0;
  pop.turnRowsOf = (args) => { projections += 1; return real(args); };
  try {
    const cache = new Map();
    const locals = new Map();
    const readPage = (count) => steps.read({ messages: steps.localSteps(structuredClone(host.slice(0, count)), locals).messages(), turnId: TURN, cache });
    readPage(6);
    assert.equal(projections, 3);
    assert.equal(readPage(8).count, 4);
    assert.equal(projections, 4, 'one more call, one more projection');
    readPage(8);
    assert.equal(projections, 4, 'nothing new, nothing projected');
  } finally { pop.turnRowsOf = real; }
});

// Row 249 review F5, F13: one member builder, `runMemberOf`, for Local's run summarizer and Team's step lines.
test('review wave 2: a Local tool row render builds no run member', () => {
  const rowUtils = require('../renderer/chat/renderer-turn-row-tool-render-utils');
  const realLines = tcu.toolRunMemberLines;
  let built = 0;
  tcu.toolRunMemberLines = (...args) => { built += 1; return realLines(...args); };
  try {
    const projected = pop.turnRowsOf({ messages: pop.toLocalMessages(turn()), turnId: TURN, live: false });
    const renderer = rowUtils.createTurnRowToolRenderUtils({ escapeHtml, skipLazyDetailRegistration: true });
    const row = projected.rows.find((r) => r.kind === 'tool_call');
    const { pairedResultRowByCallRow } = hm.pairToolResultRows(projected.rows);
    assert.ok(renderer.buildToolCallRowMarkup(row, projected.local, { turnRows: projected.rows, pairedToolResultRow: pairedResultRowByCallRow.get(row) }).includes('tool-call-row'));
    assert.equal(built, 0, 'a Local tool row render builds no run member');
  } finally { tcu.toolRunMemberLines = realLines; }
});

test('review wave 2: the same steps make the same run members on Local Chat and on Team', () => {
  const calls = { summaries: [] };
  const realSummarize = tcu.summarizeToolRun;
  tcu.summarizeToolRun = (members, scope) => { calls.summaries.push({ scope, members: structuredClone(members) }); return realSummarize(members, scope); };
  try {
    const local = pop.toLocalMessages(turn());
    localChatHtml(local, 'answers');
    const localMembers = calls.summaries.pop();
    calls.summaries.length = 0;
    steps.read({ messages: steps.stepMessages(local), turnId: TURN });
    const teamMembers = calls.summaries.find((c) => c.scope === 'ledger');
    assert.ok(localMembers && teamMembers, 'both surfaces summarize their steps');
    assert.equal(teamMembers.members.length, 4);
    assert.equal(localMembers.members.length, 3, 'Local folds the three steps after the text row into one run');
    assert.deepEqual(teamMembers.members.slice(1), localMembers.members, 'the same steps make the same members, on either surface');
  } finally { tcu.summarizeToolRun = realSummarize; }
});

test('review wave 2: a command that ends in "(exit N)" with no result metadata keeps its words; a synced command names the files it changed', () => {
  const line = (host) => steps.read({ messages: pop.toLocalMessages(host), turnId: TURN }).rows[0].inner;
  const words = (inner) => (/tool-call-row-summary">([^<]*)</.exec(inner) || [])[1];
  assert.equal(words(line([use('c1', 'run_command', { command: 'npm test (exit 1)' }), result('c1', 'run_command')])), 'Run npm test (exit 1)');
  assert.equal(words(line([use('c2', 'run_command', { command: 'make' }), result('c2', 'run_command', { metadata: { workspace: 'synced', changed_files: 2 } })])), 'Run make · changed 2 files');
  assert.equal(words(line([use('c3', 'run_command', { command: 'make (exit 0)' }), result('c3', 'run_command', { metadata: { workspace: 'synced', changed_files: 0 } })])), 'Run make · changed no files');
});

test('pairing: one result per call, an orphan result stays unpaired; the live guard; the retried CMP-LOOP-0016 slip', () => {
  const call = (id, extra = {}) => ({ kind: 'tool_call', turn_id: TURN, tool_call_id: id, payload: { tool_call_id: id, tool_name: 'write_file', state: 'interrupted', ...extra } });
  const res = (id, extra = {}) => ({ kind: 'tool_result', turn_id: TURN, tool_call_id: id, payload: { tool_call_id: id, tool_name: 'write_file', ...extra } });
  const rows = [call('a'), res('a'), res('orphan'), call('b')];
  const { pairedResultRowByCallRow, consumedResultRows } = hm.pairToolResultRows(rows);
  assert.equal(pairedResultRowByCallRow.get(rows[0]), rows[1]);
  assert.deepEqual([consumedResultRows.has(rows[2]), pairedResultRowByCallRow.has(rows[3])], [false, false], 'an orphan stays its own row');
  assert.equal(hm.guardLiveToolRows(rows, false), rows);
  assert.deepEqual(hm.guardLiveToolRows(rows, true).map((r) => r.payload.state), ['running', undefined, undefined, 'running']);
  assert.equal(rows[0].payload.state, 'interrupted', 'never mutated');
  const slip = res('s1', { is_error: true, error_code: 'CMP-LOOP-0016' });
  const turnRows = [call('s1', { input_json: '{"path":"a.md"}' }), slip, call('s2', { input_json: '{"path":"a.md"}' }), res('s2')];
  assert.equal(hm.isRetriedValidationSlip(turnRows, slip), true);
  const model = hm.resolveToolCallHeaderModel(turnRows[0], [], { pairedToolResultRow: slip, turnRows });
  assert.deepEqual([model.shownStatus, model.isError], ['abandoned', true], 'superseded, not failed');
});

test('the model: plan-card suppression, the path apart from the words, the live clock, and no DOM', () => {
  const plan = { kind: 'tool_call', turn_id: TURN, payload: { tool_call_id: 'p1', tool_name: 'exit_plan_mode', state: 'completed' } };
  assert.equal(hm.resolveToolCallHeaderModel(plan, [{ kind: 'plan_document', plan_document: { tool_call_id: 'p1' } }], {}), null);
  const read = { kind: 'tool_call', turn_id: TURN, payload: { tool_call_id: 'r1', tool_name: 'read_file', state: 'running', input: { path: 'src/a.rs', offset: 1, limit: 9 }, running_started_at_ms: 1000 } };
  const live = hm.resolveToolCallHeaderModel(read, [], {}, { getNow: () => 6000 });
  assert.deepEqual([live.isRunning, live.liveElapsed.startedAtMs, live.callId, 'member' in live], [true, 1000, 'r1', false], 'the model builds no run member: runMemberOf does');
  assert.deepEqual(hm.runMemberOf({ toolName: live.rawToolName, payload: live.payload, status: 'running', isError: false, metadata: live.metadata, durationMs: undefined, startedAtMs: 1000 }, tcu),
    { tool: 'read_file', toolLabel: 'Read', status: 'running', isError: false, lines: null, durationMs: 0, ran: false, label: 'Read src/a.rs lines 1-9', startedAtMs: 1000 });
  assert.deepEqual([hm.parseInput({ input_json: ' {"a":1}' }), hm.parseInput({ input_json: '[1]' }), hm.parseInput({ input: { b: 2 } }), hm.parseInput({ input: [1] }), hm.plain([]), hm.plain(null), hm.plain({ c: 3 })],
    [{ a: 1 }, null, { b: 2 }, null, null, null, { c: 3 }]);
  const helpers = hm.headerInnerHelpers(live, escapeHtml);
  assert.equal(helpers.renderDuration('1:00'), ' <span class="tool-result-duration" data-turn-elapsed="true" data-elapsed-started-at="1000" data-elapsed-running="true">1:00</span>');
  assert.equal(helpers.renderDuration(''), '');
  assert.deepEqual([helpers.renderIcon('I'), hm.headerInnerHelpers({ ...live, isFileOperation: true }, escapeHtml).renderIcon('I'), hm.headerInnerHelpers({ ...live, isFileOperation: true }, escapeHtml).renderIcon('')],
    ['', '<span class="tool-call-file-icon" aria-hidden="true">I</span>', '']);
  assert.deepEqual(hm.summaryPartsOf(live), { summaryText: 'Read lines 1-9', path: 'src/a.rs', pathTakenOut: true, words: 'lines 1-9', hasSummary: true });
  assert.match(hm.liveElapsedAttrs(live), /data-elapsed-started-at="1000"/);
  const grep = { kind: 'tool_call', turn_id: TURN, payload: { tool_call_id: 'g1', tool_name: 'grep_search', state: 'completed', input: { pattern: 'TODO', path: 'src' } } };
  const parts = hm.summaryPartsOf(hm.resolveToolCallHeaderModel(grep, [], {}));
  assert.deepEqual([parts.path, parts.pathTakenOut], ['src', false], 'a search names its pattern; its directory rides beside');
  assert.equal(tcu.buildToolHeaderInner(hm.headerInnerFields(live), { escapeHtml, disclosure: false }).includes('tool-call-disclosure'), false);
  assert.equal(tcu.buildToolHeaderInner(hm.headerInnerFields(live), { escapeHtml }).includes('tool-call-disclosure'), true);
});

test('row 249 review: a validation slip is one error result row; a prebuilt index gives the retried rule the same answers, and Team\'s line reads it', () => {
  const call = (id, tool, path, extra = {}) => ({ kind: 'tool_call', turn_id: TURN, tool_call_id: id, payload: { tool_call_id: id, tool_name: tool, state: 'completed', input_json: JSON.stringify({ path }), ...extra } });
  const res = (id, tool, extra = {}) => ({ kind: 'tool_result', turn_id: TURN, tool_call_id: id, payload: { tool_call_id: id, tool_name: tool, ...extra } });
  const slip = (id, tool = 'write_file') => res(id, tool, { is_error: true, error_code: 'CMP-LOOP-0016' });
  assert.deepEqual([slip('s'), res('s', 'write_file'), res('s', 'write_file', { is_error: true, error_code: 'CMP-X' }), call('s', 'write_file', 'a'), null, {}].map((row) => hm.isValidationSlip(row)),
    [true, false, false, false, false, false]);
  const cases = {
    retried: (s1) => [call('s1', 'write_file', 'a'), s1, call('s2', 'write_file', 'a'), res('s2', 'write_file')],
    'retry failed': (s1) => [call('s1', 'write_file', 'a'), s1, call('s2', 'write_file', 'a'), res('s2', 'write_file', { is_error: true })],
    'another path': (s1) => [call('s1', 'write_file', 'a'), s1, call('s2', 'write_file', 'b'), res('s2', 'write_file')],
    'another tool': (s1) => [call('s1', 'write_file', 'a'), s1, call('s2', 'read_file', 'a'), res('s2', 'read_file')],
    'no later call': (s1) => [call('s1', 'write_file', 'a'), s1],
    'later call unanswered': (s1) => [call('s1', 'write_file', 'a'), s1, call('s2', 'write_file', 'a')],
    'another turn': (s1) => [call('s1', 'write_file', 'a'), s1, { ...call('s2', 'write_file', 'a'), turn_id: 'turn_2' }, res('s2', 'write_file')],
    'no call row': (s1) => [s1, call('s2', 'write_file', 'a'), res('s2', 'write_file')],
  };
  for (const [name, build] of Object.entries(cases)) {
    const rows = build(slip('s1'));
    const slipRow = rows.find((row) => hm.isValidationSlip(row));
    assert.equal(hm.isRetriedValidationSlip(rows, slipRow, steps.slipIndex(rows)), hm.isRetriedValidationSlip(rows, slipRow), name);
  }
  assert.equal(hm.isRetriedValidationSlip(cases.retried(slip('s1')), cases.retried(slip('s1'))[1]), false, 'a slip that is not one of the rows is never retried');
  const rows = cases.retried(slip('s1'));
  assert.equal(hm.isRetriedValidationSlip(rows, rows[1], steps.slipIndex(rows)), true);
  // Team's step line: the slipped call reads superseded (abandoned), the retry succeeds.
  const model = steps.read({ messages: pop.toLocalMessages([use('s1', 'write_file', { path: 'a.md', content: 'x' }), result('s1', 'write_file', { is_error: true, error_code: 'CMP-LOOP-0016', output_text: 'bad input' }),
    use('s2', 'write_file', { path: 'a.md', content: 'x' }), result('s2', 'write_file')]), turnId: TURN });
  assert.deepEqual(model.rows.map((row) => row.status), ['abandoned', 'completed']);
});

test('list_dir reads "Listed <folder>" / "Listing <folder>" like its neighbours, never "List Dir"', () => {
  const rowOf = (state, args) => ({ row_id: 'r', kind: 'tool_call', tool_call_id: 'l1', payload: { tool_name: 'list_dir', tool_call_id: 'l1', state, input: args } });
  const header = (state, args = { path: 'notes' }) => hm.resolveToolCallHeaderModel(rowOf(state, args), [], {});
  for (const [state, name] of [['completed', 'Listed'], ['running', 'Listing']]) {
    const model = header(state);
    assert.equal(model.displayToolName, name);
    const parts = hm.summaryPartsOf(model);
    assert.deepEqual([parts.path, parts.words], ['notes', ''], state);
    const root = header(state, {});
    assert.equal(hm.summaryPartsOf(root).words, 'the project folder', 'the workspace root has no path to show');
  }
  assert.equal(tcu.getToolDisplayName('list_dir'), 'List folder');
  const member = hm.runMemberOf({ toolName: 'list_dir', payload: rowOf('running', { path: 'notes' }).payload, status: 'running' }, tcu);
  assert.equal(member.label, 'Listing notes');
});
