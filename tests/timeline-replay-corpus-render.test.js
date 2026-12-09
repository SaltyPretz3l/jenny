'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { normalizeChatMessages } = require('../renderer/chat/chat-message-utils');
const { projectTurnTree } = require('../renderer/chat/renderer-turn-tree-projector');
const { projectTurnRows } = require('../renderer/chat/renderer-turn-row-projector');
const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
const { createTurnRowRenderUtils } = require('../renderer/chat/renderer-turn-row-render-utils');
const { createReasoningV2Renderer } = require('../renderer/chat/renderer-transcript-reasoning-v2');
const {
  ThinkingPanelController,
  groupReasoningByPhase,
  shouldShowThinkingToggle,
} = require('../renderer/chat/chat-thinking-utils');
const { morphChildren } = require('../renderer/chat/renderer-stream-dom-patch-utils');
const {
  applyTurnStreamEvent,
  buildTurnEventFromStreamPayload,
  createTurnReducerState,
} = require('../renderer/chat/renderer-turn-reducer');

const FIXTURE_ROOT = path.join(__dirname, 'fixtures', 'timeline-replay');
const DETERMINISTIC_ROW_OPTIONS = Object.freeze({ deterministicRowId: true });
const SCENARIOS = fs.readdirSync(FIXTURE_ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function buildPersistedTurnEvents(projectedTurns) {
  let nextSeq = 0;
  const turns = Array.isArray(projectedTurns?.turns) ? projectedTurns.turns : [];
  return turns.flatMap((turn) => (
    Array.isArray(turn?.events) ? turn.events.map((event) => ({
      event_id: event.event_id,
      event_seq: nextSeq++,
      turn_id: event.turn_id,
      kind: event.kind,
      status: event.status || '',
      primary_message_id: event.primary_message_id || '',
      source_message_ids: Array.isArray(event.source_message_ids)
        ? event.source_message_ids.slice()
        : [],
      target_message_id: '',
      tool_call_id: event.tool_call_id || '',
      segment_group_index: event.segment_group_index ?? null,
      phase_id: event.phase_id || '',
      started_at: event.payload?.started_at || '',
      completed_at: event.payload?.completed_at || '',
      payload: JSON.parse(JSON.stringify(event.payload || {})),
    })) : []
  ));
}

function replayStreamEvents(streamEvents) {
  const reducerState = createTurnReducerState(DETERMINISTIC_ROW_OPTIONS);
  const events = Array.isArray(streamEvents) ? streamEvents : [];
  for (let index = 0; index < events.length; index += 1) {
    const entry = events[index] && typeof events[index] === 'object' ? events[index] : {};
    const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : entry;
    const context = entry.context && typeof entry.context === 'object' ? entry.context : {};
    const reducerEvents = buildTurnEventFromStreamPayload(payload, context);
    applyTurnStreamEvent(reducerState, reducerEvents);
  }
  return reducerState;
}

function resolveReplayTurnId(streamEvents) {
  const firstEntry = streamEvents.find((entry) => entry && typeof entry === 'object') || {};
  return String(
    firstEntry?.context?.turn_id
    || firstEntry?.payload?.streamId
    || firstEntry?.payload?.requestId
    || firstEntry?.payload?.request_id
    || ''
  ).trim();
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stablePayloadMarker(row) {
  const payload = row?.payload && typeof row.payload === 'object' ? row.payload : {};
  const value = payload.text
    || payload.summary
    || payload.tool_name
    || payload.state
    || payload.status
    || payload.prompt
    || payload.output_text
    || '';
  // Plan rows carry a summary, which would mask a live-vs-hydrated state
  // divergence (pending vs approved) behind an identical marker — keep the
  // state visible for this kind only.
  if (String(row?.kind || '') === 'plan_document') {
    return `${String(payload.state || '')}|${String(value)}`.slice(0, 80);
  }
  return String(value).slice(0, 80);
}

const rowListUtils = createTurnRowListUtils({
  buildRowBodyMarkup(row) {
    const kind = String(row?.kind || 'unknown');
    return `<span class="timeline-replay-row-marker" data-marker-kind="${escapeHtml(kind)}"`
      + ` data-marker-payload="${escapeHtml(stablePayloadMarker(row))}">${escapeHtml(kind)}</span>`;
  },
});

function loadScenario(scenarioName) {
  const scenarioDir = path.join(FIXTURE_ROOT, scenarioName);
  const messages = normalizeChatMessages(readJson(path.join(scenarioDir, 'session.json')));
  const projectedTurns = projectTurnTree({ messages });
  const hydratedTurns = projectTurnTree({
    messages,
    turn_event_log_version: 1,
    turn_events: buildPersistedTurnEvents(projectedTurns),
  });
  return {
    messages,
    projectedRows: projectedTurns.turns.map((turn) => ({
      turn_id: turn.turn_id,
      rows: projectTurnRows(turn.events, DETERMINISTIC_ROW_OPTIONS),
    })),
    hydratedRowsFromTurnEvents: hydratedTurns.turns.map((turn) => ({
      turn_id: turn.turn_id,
      rows: projectTurnRows(turn.events, DETERMINISTIC_ROW_OPTIONS),
    })),
  };
}

function renderRows(rows, messages, extraOptions) {
  return rowListUtils.buildTurnRowListMarkup(rows, messages, {
    turnRows: rows,
    ...(extraOptions || {}),
  });
}

// Transcript views (renderer-transcript-view-utils.js) change expansion
// defaults and, for 'answers', a stylesheet rule; never the row set. Every
// corpus shape must render the same data-row-id set under each view.
const TRANSCRIPT_VIEWS = ['answers', 'thinking', 'everything'];

// The stub body builder above cannot notice a view-dependent body (an empty
// body drops the whole row). This renderer routes reasoning rows through the
// real reasoning-v2 widget and tool rows through the real tool row builder
// that createTurnRowRenderUtils owns; the row-id set is read from its output.
const realRowRenderer = createTurnRowRenderUtils({
  escapeHtml,
  renderMarkdown: (text) => `<p>${escapeHtml(text)}</p>`,
  renderThinkingWidget: createReasoningV2Renderer({
    escapeHtml,
    groupReasoningByPhase,
    getReasoningEntries: (message) => (message?.reasoning?.entries || []),
    renderMarkdown: (text) => `<p>${escapeHtml(text)}</p>`,
    renderStreamingMarkdownUnits: (text) => ({ html: `<p>${escapeHtml(text)}</p>` }),
    shouldShowThinkingToggle,
    thinkingController: new ThinkingPanelController(),
  }).renderThinkingWidget,
});

function createMarkupHost(markup) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const host = dom.window.document.getElementById('host');
  host.innerHTML = markup;
  return { dom, host };
}

// Attributes that the live reducer and the hydrated projector are KNOWN to
// render differently for the same row_id, measured against this corpus. Two
// families today:
//
//   data-source-message-ids  -- HALF CLOSED (Wave 3c). The live reducer used to
//     attribute both the tool_use and the tool_result message to BOTH rows; the
//     tool_call side now takes only its own, matching the hydrated projector. The
//     live tool_result row still carries both, so its two entries remain.
//   data-chat-row-v2-*       -- the live approval_gap row carries the v2 chrome
//     (state, tone, summary text); after hydration every one of them is absent.
//
// This is the divergence Wave 3 exists to remove. The aggregate test below
// asserts this list EXACTLY, not as a subset: when a fold change fixes one of
// these, its entry must be deleted here in the same commit, the same way the
// complexity ratchets must be lowered when they drop.
const DIVERGENCE_LEDGER = [
  'data-chat-row-v2-kind @ 22-approval-pending/approval_gap',
  'data-chat-row-v2-state @ 22-approval-pending/approval_gap',
  'data-chat-row-v2-summary-kind @ 22-approval-pending/approval_gap',
  'data-chat-row-v2-summary-text @ 22-approval-pending/approval_gap',
  'data-chat-row-v2-target-kind @ 22-approval-pending/approval_gap',
  'data-chat-row-v2-tone @ 22-approval-pending/approval_gap',
  'data-source-message-ids @ 07-tool-use-error-invalid-args/tool_result',
  'data-source-message-ids @ 18-stream-events-tool-call-trace/tool_result',
  // HB-038 H2: scenario 24's denied approval now keeps its receipt row, and
  // the receipt carries the same live-only v2 chrome as scenario 22's card.
  'data-chat-row-v2-kind @ 24-settled-tool-no-assistant-text/approval_gap',
  'data-chat-row-v2-state @ 24-settled-tool-no-assistant-text/approval_gap',
  'data-chat-row-v2-summary-kind @ 24-settled-tool-no-assistant-text/approval_gap',
  'data-chat-row-v2-summary-text @ 24-settled-tool-no-assistant-text/approval_gap',
  'data-chat-row-v2-target-kind @ 24-settled-tool-no-assistant-text/approval_gap',
  'data-chat-row-v2-tone @ 24-settled-tool-no-assistant-text/approval_gap',
  // Scenario 29 exhibits the same half-closed tool_result family as 07/18 —
  // the plan_document row itself renders in lockstep.
  'data-source-message-ids @ 29-plan-approval-document/tool_result',
  // 2026-10-25 row-order invariant: data-source-event-id names the event a row
  // was sorted by. Diagnostic only, no chrome: these rows' first event is the
  // reducer's live event until hydration swaps in its canonical twin, so the
  // settle patches the attribute in place.
  'data-source-event-id @ 24-settled-tool-no-assistant-text/approval_gap',
  'data-source-event-id @ 28-reasoning-replay-after-text/assistant_text',
  'data-source-event-id @ 28-reasoning-replay-after-text/reasoning',
  'data-source-event-id @ 29-plan-approval-document/plan_document',
];

const LEDGER_ATTRIBUTES = new Set(DIVERGENCE_LEDGER.map((site) => site.split(' @ ')[0]));

function collectLiveHydratedRowPairs(scenarioName, scenario) {
  const streamEvents = readJson(path.join(FIXTURE_ROOT, scenarioName, 'stream-events.json'));
  const turnId = resolveReplayTurnId(streamEvents);
  assert.ok(turnId, `${scenarioName} stream-events fixture should identify the replay turn`);
  const liveRows = replayStreamEvents(streamEvents).turns_by_id[turnId]?.rows || [];
  const hydrated = scenario.hydratedRowsFromTurnEvents.find((turn) => turn.turn_id === turnId);
  assert.ok(hydrated, `expected hydrated rows for turn ${turnId}`);
  return liveRows.map((liveRow) => ({
    rowId: liveRow.row_id,
    kind: liveRow.kind,
    liveRow,
    hydratedRow: hydrated.rows.find((row) => row.row_id === liveRow.row_id) || null,
  }));
}

function renderRowHost(row, messages) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  dom.window.document.getElementById('host').innerHTML = renderRows([row], messages);
  return dom;
}

// Renders one live row and its hydrated twin, reports every attribute that
// differs as a "<attr> @ <scenario>/<kind>" site, then strips the ledgered
// attributes from both sides and hands back the remaining markup. Anything that
// still differs -- text, structure, or an undeclared attribute -- is a real
// regression rather than a known gap.
function diffRenderedRow(scenarioName, pair, messages) {
  const liveDom = renderRowHost(pair.liveRow, messages);
  const hydratedDom = renderRowHost(pair.hydratedRow, messages);
  try {
    const liveEls = Array.from(liveDom.window.document.querySelectorAll('*'));
    const hydratedEls = Array.from(hydratedDom.window.document.querySelectorAll('*'));
    const sites = new Set();
    if (liveEls.length !== hydratedEls.length) {
      sites.add(`<element-count> @ ${scenarioName}/${pair.kind}`);
    }
    const shared = Math.min(liveEls.length, hydratedEls.length);
    for (let index = 0; index < shared; index += 1) {
      const names = new Set([
        ...liveEls[index].getAttributeNames(),
        ...hydratedEls[index].getAttributeNames(),
      ]);
      for (const name of names) {
        if (liveEls[index].getAttribute(name) !== hydratedEls[index].getAttribute(name)) {
          sites.add(`${name} @ ${scenarioName}/${pair.kind}`);
        }
      }
    }
    for (const element of [...liveEls, ...hydratedEls]) {
      for (const name of LEDGER_ATTRIBUTES) {
        element.removeAttribute(name);
      }
    }
    return {
      sites: Array.from(sites).sort(),
      liveHtml: liveDom.window.document.getElementById('host').innerHTML,
      hydratedHtml: hydratedDom.window.document.getElementById('host').innerHTML,
    };
  } finally {
    liveDom.window.close();
    hydratedDom.window.close();
  }
}

// Non-vacuity guard for P5's real-builder pass: across the corpus the real
// reasoning and tool builders must actually render rows (an always-empty
// builder would make the row-id comparison trivially equal).
test('P5 real builders render reasoning and tool rows somewhere in the corpus', () => {
  const rendered = new Set();
  for (const scenarioName of SCENARIOS) {
    const scenario = loadScenario(scenarioName);
    for (const turn of scenario.projectedRows) {
      const { dom, host } = createMarkupHost(realRowRenderer.buildTurnRowListMarkup(
        turn.rows, scenario.messages, { turnRows: turn.rows, transcriptView: 'everything' },
      ));
      host.querySelectorAll('.chat-row').forEach((row) => rendered.add(row.getAttribute('data-row-kind') || ''));
      dom.window.close();
    }
  }
  assert.ok(rendered.has('reasoning'), `real builders rendered kinds: ${Array.from(rendered).join(', ')}`);
  assert.ok(rendered.has('tool_call'), `real builders rendered kinds: ${Array.from(rendered).join(', ')}`);
});

// GIP-1: the settled tool row the real builders produce must carry the call's
// generated artifact (its Open button on the header line), outside the inert body, both when
// projected from messages and when hydrated from persisted turn events.
test('P6 06-inline-artifacts: the real tool row renders its generated artifact outside the row body', () => {
  const scenario = loadScenario('06-inline-artifacts');
  for (const [label, turns] of [['projected', scenario.projectedRows], ['hydrated', scenario.hydratedRowsFromTurnEvents]]) {
    for (const transcriptView of TRANSCRIPT_VIEWS) {
      const cards = [];
      for (const turn of turns) {
        const { dom, host } = createMarkupHost(realRowRenderer.buildTurnRowListMarkup(
          turn.rows, scenario.messages, { turnRows: turn.rows, transcriptView },
        ));
        host.querySelectorAll('.tool-call-artifact-open[data-artifact-id="artifact_plan_06"]').forEach((card) => {
          cards.push({ inBody: Boolean(card.closest('.tool-call-row-body')), inRow: Boolean(card.closest('.tool-call-row')) });
        });
        dom.window.close();
      }
      assert.deepEqual(cards, [{ inBody: false, inRow: true }], `${label} / ${transcriptView}`);
    }
  }
});

for (const scenarioName of SCENARIOS) {
  test(`P1 ${scenarioName}: rendered row identity is unique and complete`, () => {
    const scenario = loadScenario(scenarioName);
    for (const turn of scenario.projectedRows) {
      const { dom, host } = createMarkupHost(renderRows(turn.rows, scenario.messages));
      const renderedRows = Array.from(host.querySelectorAll('.chat-row'));
      assert.ok(renderedRows.length > 0, `${turn.turn_id} should render at least one row`);
      const rowIds = renderedRows.map((row) => row.getAttribute('data-row-id')?.trim() || '');
      assert.ok(rowIds.every(Boolean), `${turn.turn_id} should give every rendered row a data-row-id`);
      assert.equal(new Set(rowIds).size, rowIds.length, `${turn.turn_id} should not duplicate data-row-id`);
      dom.window.close();
    }
  });

  // Answers adds one tool_run summary row before each run of two or more tool
  // steps (NEXT_STEPS row 21); every other row is shared by all three views.
  test(`P5 ${scenarioName}: every transcript view renders the same row-id set`, () => {
    const scenario = loadScenario(scenarioName);
    const rowIdsFor = (build, turn, transcriptView) => {
      const { dom, host } = createMarkupHost(build(turn.rows, scenario.messages, { transcriptView }));
      const ids = Array.from(host.querySelectorAll('.chat-row')).map((row) => row.getAttribute('data-row-id') || '');
      dom.window.close();
      return ids;
    };
    const stubBuild = renderRows;
    const realBuild = (rows, messages, extraOptions) => realRowRenderer.buildTurnRowListMarkup(
      rows, messages, { turnRows: rows, ...(extraOptions || {}) },
    );
    for (const [label, build] of [['stub body', stubBuild], ['real reasoning/tool builders', realBuild]]) {
      for (const turn of scenario.projectedRows) {
        const idsByView = TRANSCRIPT_VIEWS.map((transcriptView) => rowIdsFor(build, turn, transcriptView));
        const isRunSummary = (id) => id.includes(':tool_run:');
        idsByView.forEach((ids, index) => {
          if (TRANSCRIPT_VIEWS[index] !== 'answers') {
            assert.ok(!ids.some(isRunSummary), `${turn.turn_id} (${label}): ${TRANSCRIPT_VIEWS[index]} emits no tool runs`);
          }
          ids.forEach((id, position) => {
            if (!isRunSummary(id)) return;
            const firstMember = id.split(':tool_run:')[1];
            assert.ok(String(ids[position + 1] || '').includes(firstMember),
              `${turn.turn_id} (${label}): ${id} sits directly before its first step`);
          });
        });
        const shared = idsByView.map((ids) => ids.filter((id) => !isRunSummary(id)));
        for (let index = 1; index < shared.length; index += 1) {
          assert.deepEqual(shared[index], shared[0],
            `${turn.turn_id} (${label}): ${TRANSCRIPT_VIEWS[index]} must render the same rows as ${TRANSCRIPT_VIEWS[0]}`);
        }
      }
    }
  });

  const streamEventsPath = path.join(FIXTURE_ROOT, scenarioName, 'stream-events.json');
  if (fs.existsSync(streamEventsPath)) {
    test(`P2 ${scenarioName}: live rows render in lockstep with their hydrated twins`, () => {
      const scenario = loadScenario(scenarioName);
      const pairs = collectLiveHydratedRowPairs(scenarioName, scenario);
      assert.ok(pairs.length > 0, `${scenarioName} should replay at least one live reducer row`);
      if (scenarioName === '28-reasoning-replay-after-text') {
        assert.deepEqual(
          pairs.map((pair) => pair.kind),
          ['reasoning', 'assistant_text'],
          'scenario 28 must exercise both deterministic non-tool row anchors',
        );
      }
      for (const pair of pairs) {
        // Row identity is the contract the keyed morph rests on: a live row with
        // no hydrated twin under the same row_id is a row the morph deletes and
        // re-creates on settle, which is the terminal-blink class.
        assert.ok(pair.hydratedRow, `live row ${pair.rowId} should have a hydrated twin`);
        const diff = diffRenderedRow(scenarioName, pair, scenario.messages);
        assert.deepEqual(
          diff.sites.filter((site) => !DIVERGENCE_LEDGER.includes(site)),
          [],
          `${scenarioName}/${pair.kind}: undeclared live-vs-hydrated divergence`,
        );
        assert.equal(
          diff.liveHtml,
          diff.hydratedHtml,
          `${scenarioName}/${pair.kind}: markup diverges outside the ledgered attributes`,
        );
      }
    });
  }

  test(`P3 ${scenarioName}: identical row-list morph is idempotent`, () => {
    const scenario = loadScenario(scenarioName);
    for (const turn of scenario.projectedRows) {
      const markup = renderRows(turn.rows, scenario.messages);
      const target = createMarkupHost(markup);
      const source = createMarkupHost(markup);
      const firstRowBefore = target.host.querySelector('.chat-row');
      const stats = { reused: 0, cloned: 0, removed: 0 };

      assert.ok(firstRowBefore, `${turn.turn_id} should render a row for the identity assertion`);
      morphChildren(target.host, source.host, stats);

      assert.equal(stats.removed, 0, `${turn.turn_id} should remove no nodes`);
      assert.equal(stats.cloned, 0, `${turn.turn_id} should clone no nodes`);
      assert.ok(stats.reused > 0, `${turn.turn_id} should reuse nodes`);
      assert.strictEqual(target.host.querySelector('.chat-row'), firstRowBefore);
      target.dom.window.close();
      source.dom.window.close();
    }
  });

  test(`P4 ${scenarioName}: prefix-to-full row-list morph converges`, () => {
    const scenario = loadScenario(scenarioName);
    for (const turn of scenario.projectedRows) {
      const prefixRows = turn.rows.slice(0, Math.max(0, turn.rows.length - 1));
      if (prefixRows.length === 0) continue;
      assert.ok(prefixRows.length < turn.rows.length, `${turn.turn_id} should use a proper row prefix`);
      const target = createMarkupHost(renderRows(prefixRows, scenario.messages));
      const full = createMarkupHost(renderRows(turn.rows, scenario.messages));

      morphChildren(target.host, full.host);

      assert.equal(
        target.host.innerHTML,
        full.host.innerHTML,
        `${turn.turn_id} should converge to a fresh full render`,
      );
      target.dom.window.close();
      full.dom.window.close();
    }
  });
}

// Exact-match, not subset: a Wave 3 fold change that removes a divergence turns
// this red, forcing the ledger to shrink deliberately in the same commit rather
// than leaving a stale entry that quietly re-permits the bug later.
test('P2 aggregate: the live-vs-hydrated divergence ledger is exact', () => {
  const observed = new Set();
  for (const scenarioName of SCENARIOS) {
    if (!fs.existsSync(path.join(FIXTURE_ROOT, scenarioName, 'stream-events.json'))) continue;
    const scenario = loadScenario(scenarioName);
    for (const pair of collectLiveHydratedRowPairs(scenarioName, scenario)) {
      if (!pair.hydratedRow) continue;
      for (const site of diffRenderedRow(scenarioName, pair, scenario.messages).sites) {
        observed.add(site);
      }
    }
  }
  assert.deepEqual(
    Array.from(observed).sort(),
    DIVERGENCE_LEDGER.slice().sort(),
    'live-vs-hydrated divergence changed: update DIVERGENCE_LEDGER in the same commit',
  );
});

// The row-order invariant reads the painted rows of a settled turn against the
// persisted events. Every corpus shape, rendered from its persisted log, is a
// canonical paint, so the invariant must find nothing in any of them.
test('P7 the row-order invariant stays silent on every corpus scenario', () => {
  const { findRowOrderViolations } = require('../renderer/chat/renderer-row-order-invariant');
  const loud = [];
  for (const scenarioName of SCENARIOS) {
    const messages = normalizeChatMessages(readJson(path.join(FIXTURE_ROOT, scenarioName, 'session.json')));
    const persisted = buildPersistedTurnEvents(projectTurnTree({ messages }));
    const hydrated = projectTurnTree({ messages, turn_event_log_version: 1, turn_events: persisted });
    const markup = hydrated.turns.map((turn) => `<article data-turn-id="${escapeHtml(turn.turn_id)}">`
      + `${renderRows(projectTurnRows(turn.events, DETERMINISTIC_ROW_OPTIONS), messages)}</article>`).join('');
    const { dom, host } = createMarkupHost(markup);
    const violations = findRowOrderViolations(host, persisted);
    if (violations.length) loud.push(`${scenarioName}: ${JSON.stringify(violations)}`);
    dom.window.close();
  }
  assert.deepEqual(loud, []);
});

// P8: rows sort by the projection's sort_key, not by event_seq. The store
// records the prompt, attachments and notices first, then the live-captured
// events, then every other projected kind (canonical-turn-event-collector.js).
// Under that real seq order, the sort_key change must leave every captured
// row where event_seq put it; only rows of the moved kinds may change place.
test('P8 sort_key row order moves only the rows the store records out of place', () => {
  const { LIVE_CAPTURED_KINDS } = require('../services/backend/canonical-turn-event-collector-normalize');
  const PREFIX_KINDS = new Set(['user_prompt', 'attachment_cluster', 'system_notice']);
  const bucket = (event) => (PREFIX_KINDS.has(event.kind) ? 0 : LIVE_CAPTURED_KINDS.has(event.kind) ? 1 : 2);
  const paintedOrder = (rows, messages) => {
    const { dom, host } = createMarkupHost(renderRows(rows, messages));
    const order = Array.from(host.querySelectorAll('[data-row-id]')).map((el) => el.getAttribute('data-row-id'));
    dom.window.close();
    return order;
  };
  const unchanged = [];
  let movedScenarios = 0;
  for (const scenarioName of SCENARIOS) {
    const messages = normalizeChatMessages(readJson(path.join(FIXTURE_ROOT, scenarioName, 'session.json')));
    const projected = projectTurnTree({ messages });
    const storeOrdered = { turns: projected.turns.map((turn) => ({
      ...turn,
      events: turn.events.map((event, index) => ({ event, index }))
        .sort((a, b) => bucket(a.event) - bucket(b.event) || a.index - b.index)
        .map((entry) => entry.event),
    })) };
    const persisted = buildPersistedTurnEvents(storeOrdered);
    const hydrated = projectTurnTree({ messages, turn_event_log_version: 1, turn_events: persisted });
    for (const turn of hydrated.turns) {
      const movedIds = new Set(turn.events.filter((event) => bucket(event) !== 1 && event.kind !== 'user_prompt')
        .map((event) => event.event_id));
      const after = projectTurnRows(turn.events, DETERMINISTIC_ROW_OPTIONS);
      const before = projectTurnRows(turn.events.map(({ sort_key: _ignored, ...event }) => event), DETERMINISTIC_ROW_OPTIONS);
      const movedRowIds = new Set(after.filter((row) => movedIds.has(row.source_events[0])).map((row) => row.row_id));
      const afterOrder = paintedOrder(after, messages);
      const beforeOrder = paintedOrder(before, messages);
      if (movedRowIds.size === 0) {
        if (afterOrder.join('|') !== beforeOrder.join('|')) unchanged.push(`${scenarioName}/${turn.turn_id}: order changed`);
        continue;
      }
      movedScenarios += 1;
      // The painted data-row-id prefixes the turn and kind to the row id.
      const isMoved = (paintedId) => [...movedRowIds].some((rowId) => paintedId.endsWith(`:${rowId}`));
      const keep = (order) => order.filter((id) => !isMoved(id)).join('|');
      if (keep(afterOrder) !== keep(beforeOrder)) unchanged.push(`${scenarioName}/${turn.turn_id}: a captured row moved`);
    }
  }
  assert.deepEqual(unchanged, []);
  assert.ok(movedScenarios > 0, 'the corpus must hold at least one turn with a moved kind');
});
