'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const { projectTurnTree } = require('../renderer/chat/renderer-turn-tree-projector');
const { projectTurn } = require('../renderer/chat/renderer-turn-row-projector');
const {
  buildMessageProjectionFingerprint,
  computeMessageFingerprintList,
} = require('../renderer/chat/renderer-message-index-utils');
const { createHydrationPipeline } = require('../renderer/chat/renderer-render-pipeline-hydration');
const { indexRowsByRenderMessageId } = require('../renderer/chat/renderer-render-message-index-utils');
const { BUDGETS } = require('../renderer/chat/renderer-render-pipeline-projection-cache');

const PERF_BUDGET_MS = 500;

function buildCorpus(turnCount, mode) {
  const messages = [];
  for (let index = 0; index < turnCount; index += 1) {
    const streamId = `r2_stream_${index}`;
    messages.push({ id: `r2_user_${index}`, role: 'user', content: `Prompt ${index}`, streamId });
    if (mode === 'tool' || mode === 'mermaid') {
      messages.push({
        id: `r2_tool_call_${index}`,
        role: 'assistant',
        kind: 'tool_use',
        streamId,
        tool_call: { call_id: `r2_call_${index}`, name: 'workspace_read', status: 'completed' },
      });
      messages.push({
        id: `r2_tool_result_${index}`,
        role: 'tool',
        kind: 'tool_result',
        streamId,
        tool_result: {
          call_id: `r2_call_${index}`,
          status: 'completed',
          output_text: mode === 'mermaid' ? '```mermaid\ngraph TD; A-->B\n```' : `result ${index}`,
        },
      });
    }
    messages.push({
      id: `r2_assistant_${index}`,
      role: 'assistant',
      status: index === turnCount - 1 && mode === 'streaming' ? 'streaming' : 'complete',
      streamId,
      content: `Answer ${index} ${'x'.repeat(200)}`,
      phases: mode === 'reasoning'
        ? [{ id: `r2_phase_${index}`, kind: 'reasoning', status: 'complete', entries: [{ id: `r2_entry_${index}`, text: 'reason '.repeat(40) }] }]
        : [],
    });
  }
  return messages;
}

function projectCorpus(messages) {
  const startedAt = performance.now();
  const tree = projectTurnTree({ messages });
  let rowCount = 0;
  for (const turn of tree.turns) rowCount += projectTurn(turn, { deterministicRowId: true }).rows.length;
  computeMessageFingerprintList(messages);
  return { elapsedMs: performance.now() - startedAt, rowCount, turnCount: tree.turns.length };
}

for (const [name, turns, mode] of [
  ['short', 12, 'text'],
  ['100+ tool-heavy', 120, 'tool'],
  ['100+ reasoning-heavy', 120, 'reasoning'],
  ['100+ Mermaid tool results', 120, 'mermaid'],
]) {
  test(`R2 projection corpus: ${name}`, () => {
    const result = projectCorpus(buildCorpus(turns, mode));
    assert.equal(result.turnCount, turns);
    assert.ok(result.rowCount >= turns);
    assert.ok(result.elapsedMs < PERF_BUDGET_MS, `${name} projection took ${result.elapsedMs.toFixed(1)}ms`);
  });
}

test('R2 long streaming tail stays within the focused projection budget', () => {
  let messages = buildCorpus(120, 'streaming');
  const startedAt = performance.now();
  for (let index = 0; index < 100; index += 1) {
    const tail = messages[messages.length - 1];
    messages = messages.slice(0, -1).concat({ ...tail, content: `${tail.content}.${index}` });
    const result = projectCorpus(messages);
    assert.equal(result.turnCount, 120);
  }
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < PERF_BUDGET_MS * 4, `100 streaming projections took ${elapsedMs.toFixed(1)}ms`);
});

function buildHydratedProjection(messages) {
  const state = { features: { featureFlags: {} }, pendingStreams: new Map(), ui: {} };
  const hydration = createHydrationPipeline({
    state,
    callbacks: {
      projectTurnTree,
      projectTurn,
      projectTurnRows: (events, options) => projectTurn({ turn_id: '', events }, options).rows,
      buildMessageProjectionFingerprint,
      indexRowsByRenderMessageId,
    },
  });
  const fingerprints = computeMessageFingerprintList(messages);
  const fingerprintById = new Map(messages.map((message, index) => [message.id, fingerprints[index].content]));
  const cache = new Map();
  const projection = hydration.buildHydratedTurnProjection(
    messages,
    null,
    { turnEventLogVersion: 0, turnEvents: [] },
    { turnRowCache: cache, messageContentFingerprintById: fingerprintById, sessionId: 'r2-session' }
  );
  return { cache, projection, stats: state.ui.longThreadBudgetStats };
}

test('R2 retains identical full projection while capping only rebuildable turn cache', () => {
  const messages = buildCorpus(220, 'tool');
  const bounded = buildHydratedProjection(messages);
  assert.equal(bounded.projection.turnTree.turns.length, 220);
  assert.equal(bounded.projection.rowsByTurnId.size, 220);
  assert.equal(bounded.cache.size, BUDGETS.projectedTurns);
  assert.equal(bounded.cache.has('r2_stream_219'), true, 'newest/active turn remains cached');
  assert.equal(bounded.stats.projectedTurnCacheEntries, BUDGETS.projectedTurns);
  assert.equal(bounded.stats.projectedTurns, 220);
  assert.ok(Number.isFinite(bounded.stats.projectionMs));
});

function createCountingHydration() {
  const state = { features: { featureFlags: {} }, pendingStreams: new Map(), ui: {} };
  const counter = { projectTurn: 0 };
  const hydration = createHydrationPipeline({
    state,
    callbacks: {
      projectTurnTree,
      projectTurn(turn, options) {
        counter.projectTurn += 1;
        return projectTurn(turn, options);
      },
      projectTurnRows: (events, options) => projectTurn({ turn_id: '', events }, options).rows,
      buildMessageProjectionFingerprint,
      indexRowsByRenderMessageId,
    },
  });
  const turnRowCache = new Map();
  const turnRowOverflow = new Map();
  function build(messages) {
    const fingerprints = computeMessageFingerprintList(messages);
    const fingerprintById = new Map(messages.map((message, index) => [message.id, fingerprints[index].content]));
    return hydration.buildHydratedTurnProjection(
      messages,
      null,
      { turnEventLogVersion: 0, turnEvents: [] },
      { turnRowCache, turnRowOverflow, messageContentFingerprintById: fingerprintById, sessionId: 'r2-overflow' }
    );
  }
  return { build, counter, state, turnRowCache, turnRowOverflow };
}

test('R2 a streaming frame past the turn cap re-projects only the changed turn', () => {
  let messages = buildCorpus(400, 'streaming');
  const harness = createCountingHydration();
  harness.build(messages);
  assert.equal(harness.counter.projectTurn, 400);
  harness.counter.projectTurn = 0;
  const tail = messages[messages.length - 1];
  messages = messages.slice(0, -1).concat({ ...tail, content: `${tail.content} more` });
  const projection = harness.build(messages);
  assert.ok(harness.counter.projectTurn <= 2, `second frame re-projected ${harness.counter.projectTurn} turns`);
  assert.equal(projection.rowsByTurnId.size, 400);
  assert.equal(harness.turnRowCache.size, BUDGETS.projectedTurns, 'the bounded cache keeps its budget');
  assert.ok(harness.turnRowOverflow.size <= 400 - BUDGETS.projectedTurns, 'carry-over holds only turns of this projection');
  // An edited older turn (beyond the cap) still re-projects.
  harness.counter.projectTurn = 0;
  messages = messages.map((message) => (message.id === 'r2_assistant_3' ? { ...message, content: 'edited' } : message));
  harness.build(messages);
  assert.equal(harness.counter.projectTurn, 1, 'only the edited old turn re-projects');
});

test('R2 1,250-turn chat: frame projection cost with the carry-over', () => {
  let messages = buildCorpus(1250, 'streaming');
  const harness = createCountingHydration();
  harness.build(messages);
  harness.counter.projectTurn = 0;
  const startedAt = performance.now();
  for (let index = 0; index < 20; index += 1) {
    const tail = messages[messages.length - 1];
    messages = messages.slice(0, -1).concat({ ...tail, content: `${tail.content}.${index}` });
    harness.build(messages);
  }
  const elapsedMs = performance.now() - startedAt;
  assert.ok(harness.counter.projectTurn <= 20, `20 frames re-projected ${harness.counter.projectTurn} turns`);
  assert.ok(elapsedMs < PERF_BUDGET_MS * 4, `20 frames took ${elapsedMs.toFixed(1)}ms`);
});

// Row 188 P1: Open WebUI cites 300 code blocks streaming in about 9 s. This streams one message with 300 fenced
// blocks through the stream renderer in 256-character flushes. Measured 2026-12-06 on the owner's PC: 527 flushes
// in about 1.1 s, the slowest about 10-15 ms. The ceilings are generous so the case guards regressions (a flush
// falling back to a full render, a cost that grows with the block count) rather than machine speed.
function buildCodeBlockMessage(blockCount) {
  const languages = ['js', 'python', 'bash', 'json', 'ts'];
  let source = '';
  for (let index = 0; index < blockCount; index += 1) {
    source += `Step ${index + 1}: here is the next piece of the change, with a short note on why.\n\n`;
    source += `\`\`\`${languages[index % languages.length]}\n`;
    for (let line = 0; line < 8; line += 1) source += `const value${index}_${line} = compute(${index}, ${line}); // line ${line}\n`;
    source += '```\n\n';
  }
  return source;
}

test('R188 a message with 300 code blocks streams through the renderer within budget', () => {
  const markdownUtils = require('../renderer/shared/markdown-utils');
  // The first render in Node loads jsdom and DOMPurify (about 1 s); in the app they are already loaded globals.
  markdownUtils.renderStreamingMarkdownUnits('warm-up `x`\n\n```js\nconst a = 1;\n```\n', {});
  markdownUtils.clearMarkdownRenderCache();
  const source = buildCodeBlockMessage(300);
  const flushChars = 256;
  let previousUnits = [];
  let result;
  let slowestMs = 0;
  let flushes = 0;
  const fullFlushes = [];
  const startedAt = performance.now();
  for (let end = flushChars; ; end += flushChars) {
    const frameStartedAt = performance.now();
    result = markdownUtils.renderStreamingMarkdownUnits(source.slice(0, Math.min(end, source.length)), { previousUnits });
    slowestMs = Math.max(slowestMs, performance.now() - frameStartedAt);
    if (flushes > 0 && result.renderMode !== 'incremental') fullFlushes.push(`${flushes}:${result.fallbackReason}`);
    flushes += 1;
    previousUnits = result.units;
    if (end >= source.length) break;
  }
  const totalMs = performance.now() - startedAt;
  assert.equal((result.html.match(/<pre\b/g) || []).length, 300, 'every code block rendered');
  assert.deepEqual(fullFlushes, [], 'every flush after the first stays on the incremental path');
  assert.ok(totalMs < 9000, `${flushes} flushes took ${totalMs.toFixed(1)}ms (Open WebUI's figure is 9 s)`);
  assert.ok(slowestMs < 250, `the slowest flush took ${slowestMs.toFixed(1)}ms`);
  markdownUtils.clearMarkdownRenderCache();
  const fromScratch = markdownUtils.renderStreamingMarkdownUnits(source, {});
  assert.equal(result.html, fromScratch.html, 'the streamed message matches a from-scratch render');
});
