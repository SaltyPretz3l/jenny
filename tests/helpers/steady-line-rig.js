'use strict';

// The steady line's test rig (tests/renderer-steady-line.test.js): a hand-cranked words clock and
// a turn row list whose rows draw as plain markup.

const { createTurnRowListUtils } = require('../../renderer/chat/renderer-turn-row-list-utils');
const { createTurnWordsClock } = require('../../renderer/chat/renderer-turn-words-clock');

// A hand-cranked clock: time moves only when the test says so, and due timers fire in order.
function createRig() {
  let nowMs = 100000;
  let nextId = 1;
  const timers = new Map();
  const clock = createTurnWordsClock({
    now: () => nowMs,
    setTimeoutFn: (fn, ms) => { const id = nextId; nextId += 1; timers.set(id, { fn, at: nowMs + ms }); return id; },
    clearTimeoutFn: (id) => timers.delete(id),
  });
  function advance(ms) {
    const target = nowMs + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      nowMs = next[1].at;
      next[1].fn();
    }
    nowMs = target;
  }
  return { clock, timers, advance, now: () => nowMs };
}

function createList() {
  return createTurnRowListUtils({
    buildRowId: (row) => `${row.turn_id}:${row.kind}:${row.tool_call_id || row.row_id}`,
    isStreamingRow: (row) => row.streaming === true,
    buildRowBodyMarkup(row) {
      if (row.kind === 'assistant_text') return `<p>${row.payload.text}</p>`;
      if (row.kind === 'reasoning') {
        const live = row.streaming === true;
        const text = (row.payload.entries || []).map((entry) => entry.text).join('\n\n');
        return `<div class="reasoning-row-stack"><div class="reasoning-row-block"${live ? ' data-reasoning-live-tail="true"' : ''}`
          + ` data-reasoning-status="${live ? 'streaming' : 'complete'}"><div class="reasoning-row-panel" hidden>`
          + `<div class="reasoning-row-panel-body"><p>${text}</p></div></div></div></div>`;
      }
      if (row.kind === 'plan_document') return '<div class="plan-document">The plan</div>';
      return `<div class="tool-call-row tool-call-row--minimal" data-tool-status="${row.payload.state}" data-is-error="false">${row.payload.tool_name}</div>`;
    },
  });
}

module.exports = { createRig, createList };
