// new-test-file: tests/renderer-context-ring.test.js is near its line cap
'use strict';

/* Row 206 C25: the composer ring reads the percent of the model's whole window, like the Session column's
   Context head. A compaction threshold is only the bar's mark; amber starts at 75% and red at 95% of the window.
   The ring's glance is three lines (row 230): the Context table is the Session column's. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const inventoryChip = require('../renderer/inventory/chip');
const inventoryPopover = require('../renderer/inventory/popover');
const inventoryActionButton = require('../renderer/inventory/action-button');
const contextPreview = require('../renderer/chat/renderer-context-preview');
const contextUsageUtils = require('../renderer/chat/renderer-context-usage-utils');
const contextMeterDetails = require('../renderer/chat/renderer-context-meter-details');

function fresh(t) {
  global.inventory = { chip: inventoryChip, popover: inventoryPopover, actionButton: inventoryActionButton };
  contextPreview.resetForTests();
  contextUsageUtils.clearAllUsage();
  t.after(() => {
    delete global.inventory;
    delete global.rendererContextPreview;
    contextPreview.resetForTests();
    contextUsageUtils.clearAllUsage();
    contextMeterDetails.dispose();
  });
}

// Provider-truth usage of a 1000-token window with an auto-compact threshold at 600.
function seed(sessionId, used, threshold = 600) {
  contextUsageUtils.updateUsage(sessionId, {
    usage: { total_tokens: used, last_request_input_tokens: used, context_tokens_estimate: used, context_window: 1000, compact_threshold_tokens: threshold, model: 'test-model' },
  });
}

function ring(sessionId, options = { autoCompactEnabled: true }) {
  const host = new JSDOM('<div id="h"></div>').window.document.getElementById('h');
  host.innerHTML = contextUsageUtils.renderContextUsage(sessionId, options) || '';
  return host;
}

test('the ring is a percent of the whole window even with a compaction threshold; the threshold is the mark', (t) => {
  fresh(t);
  seed('win-half', 500);
  const summary = contextUsageUtils.describeContextUsage('win-half', { autoCompactEnabled: true });
  assert.equal(summary.percent, 50, 'not 83% of the 600-token threshold');
  assert.equal(summary.limit, 1000);
  assert.equal(summary.targetType, 'context_window');
  assert.equal(summary.compactAt, 600);
  assert.equal(summary.severity, '');
  assert.match(ring('win-half').querySelector('#composerContextRing').getAttribute('aria-label'), /50%/);
});

test('amber from 75% of the window and red from 95%, whatever the threshold says', (t) => {
  fresh(t);
  const cls = (sessionId, used) => {
    seed(sessionId, used);
    return ring(sessionId).querySelector('#composerContextRing').className;
  };
  const below = cls('win-below', 740);
  assert.ok(!below.includes('inv-context-ring--warning') && !below.includes('inv-context-ring--danger'), 'past the threshold, below 75%: calm');
  const amber = cls('win-amber', 750);
  assert.ok(amber.includes('inv-context-ring--warning'));
  assert.ok(!amber.includes('inv-context-ring--danger'));
  const red = cls('win-red', 950);
  assert.ok(red.includes('inv-context-ring--danger'));
  assert.equal(contextUsageUtils.CONTEXT_WARNING_RATIO, 0.75, 'one amber point, shared with the Session column');
});

test('the ring glance is three lines: the Context table and its rows belong to the Session column', (t) => {
  fresh(t);
  const SID = 'win-popover';
  contextPreview.remember(SID, {
    status: 'estimated', scope: 'next_send', measurement: 'estimated',
    used_tokens: 15000, capacity_tokens: 32000, available_tokens: 17000, compact_at_tokens: 24000, auto_compact_ratio: 0.75,
    breakdown: { messages: 12000, system_prompt: 1000, tools: 1800, instructions: 200 },
    breakdown_detail: { version: 1, categories: [
      { key: 'messages', tokens: 12000 },
      { key: 'system_tools', tokens: 1800, items: [{ id: 'x', name: '<b>bold</b>', tokens: 1800 }] },
      { key: 'system_prompt', tokens: 1000 },
      { key: 'instructions', tokens: 200, items: [{ id: 'workspace_instructions', name: 'agentj.md', tokens: 200 }] },
    ], not_loaded_tools: { tokens: 0, items: [] } },
    sampled_at: '2026-12-04T10:00:00.000Z',
  });
  const host = ring(SID, { autoCompactEnabled: true, manualCompactionEnabled: true });
  const popover = host.querySelector('#composerContextDetailsPopover');
  assert.equal(popover.querySelector('.session-context-table, [data-context-fold]'), null, 'no rows, no folds');
  assert.equal(popover.querySelector('b'), null, 'a tool name is text, and the glance names none');
  assert.deepEqual([...popover.querySelectorAll('.session-context-bar > span')].map((node) => node.dataset.contextCategory),
    ['messages', 'system_tools', 'system_prompt', 'instructions'], 'the bar still shows the categories');
  assert.ok(popover.querySelector('.session-context-marker'), 'and the tick');
});
