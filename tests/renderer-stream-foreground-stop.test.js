'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createForegroundCommandStop } = require('../renderer/chat/renderer-stream-test-progress');

test('inline Stop button mounts on promoted foreground tool row, calls backgroundJobs.kill, and removes on finish', async (t) => {
  const dom = new JSDOM(`
    <div id="chatTimeline">
      <div class="tool-call-row--minimal" data-tool-call-id="call_fg_1" data-tool-status="running">
        <div class="tool-call-row-header">
          <span class="tool-call-title">Bash python -c "..."</span>
          <span class="tool-call-status-cluster"><span class="tool-call-status">Running</span></span>
        </div>
      </div>
    </div>
  `);
  const timeline = dom.window.document.getElementById('chatTimeline');
  let onChangedListener = null;
  const killed = [];
  const bridge = {
    getState: async () => ({ jobs: [] }),
    onChanged: (cb) => {
      onChangedListener = cb;
      return () => { onChangedListener = null; };
    },
    kill: async (jobId) => {
      killed.push(jobId);
      return { ok: true };
    },
  };

  const controller = createForegroundCommandStop({ getChatTimeline: () => timeline });
  t.after(() => controller.dispose());
  controller.watchBackgroundJobs(bridge, (sid) => sid === 'sess_1');

  // Non-foreground background job does NOT get an inline Stop button.
  onChangedListener({
    jobs: [{ jobId: 'abcdef012345', toolCallId: 'call_fg_1', sessionId: 'sess_1', state: 'running', command: 'sleep 10' }],
  });
  assert.equal(timeline.querySelector('[data-fg-stop-job]'), null);

  // Promoted foreground job mounts the inline Stop button.
  onChangedListener({
    jobs: [{
      jobId: 'fg:call_fg_1',
      toolCallId: 'call_fg_1',
      sessionId: 'sess_1',
      foreground: true,
      state: 'running',
      command: 'python -c "while True: pass"',
    }],
  });
  const btn = timeline.querySelector('[data-fg-stop-job="fg:call_fg_1"]');
  assert.ok(btn, 'expected inline Stop button to mount');
  assert.equal(btn.disabled, false);

  // Clicking Stop calls bridge.kill and does not bubble up to toggle the row.
  let bubbled = false;
  timeline.addEventListener('click', () => { bubbled = true; });
  btn.click();
  await Promise.resolve();
  assert.deepEqual(killed, ['fg:call_fg_1']);
  assert.equal(bubbled, false);
  const stoppingBtn = timeline.querySelector('[data-fg-stop-job="fg:call_fg_1"]');
  assert.equal(stoppingBtn.disabled, true);

  // Finishing removes the button cleanly.
  onChangedListener({ jobs: [] });
  assert.equal(timeline.querySelector('[data-fg-stop-job]'), null);
});
