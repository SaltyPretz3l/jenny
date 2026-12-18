'use strict';

// new-test-file: dedicated unit coverage for the new shared helper renderer/team/renderer-team-stream-markdown.js (C4):
// incremental unit-level Markdown patching, settled prefix DOM node preservation, soft tail fade + reduced-motion opt-out,
// 32 ms RAF coalescer, reset/dispose cleanup, untrusted HTML/image sanitization, and fallback when streaming utils are absent.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const streamMd = require('../renderer/team/renderer-team-stream-markdown');
const markdownUtils = require('../renderer/shared/markdown-utils');

function harness({ reduced = false } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host" class="team-msg__text chat-bubble-markdown"></div></body>');
  const win = dom.window;
  win.matchMedia = (q) => ({ matches: reduced && q.includes('prefers-reduced-motion'), media: q });
  const doc = win.document;
  const host = doc.getElementById('host');
  let now = 1000;
  const timers = new Map();
  const frames = new Map();
  let seq = 1;
  const api = {
    clock: () => now,
    timers: { set: (fn, ms) => { const id = seq++; timers.set(id, { fn, at: now + ms }); return id; }, clear: (id) => timers.delete(id) },
    frames: { request: (fn) => { const id = seq++; frames.set(id, fn); return id; }, cancel: (id) => frames.delete(id) },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = Math.max(now, due[1].at);
        timers.delete(due[0]);
        due[1].fn();
      }
      now = end;
    },
    frame() { for (const [id, fn] of [...frames]) { frames.delete(id); fn(); } },
    timersMap: timers,
    framesMap: frames,
  };
  return { dom, win, doc, host, ...api };
}

test('patchNow preserves settled prefix DOM node identity across tail deltas and applies tail fade unless reduced motion', () => {
  const h = harness({ reduced: false });
  const ctrl = streamMd.createStreamMarkdown({ clock: h.clock, timers: h.timers, frames: h.frames, markdownUtils });

  ctrl.patchNow(h.host, 'Paragraph one.\n\nParagraph two', 's1');
  const unit0 = h.host.querySelector('[data-stream-unit-index="0"]');
  const unit1 = h.host.querySelector('[data-stream-unit-index="1"]');
  assert.ok(unit0 && unit1, 'two markdown units mounted');
  assert.equal(unit0.textContent, 'Paragraph one.');

  h.advance(40);
  ctrl.patchNow(h.host, 'Paragraph one.\n\nParagraph two **grows**', 's1');
  assert.equal(h.host.querySelector('[data-stream-unit-index="0"]'), unit0, 'settled prefix unit keeps exact DOM node identity');
  assert.equal(h.host.querySelector('[data-stream-unit-index="1"]'), unit1, 'tail unit updated in place');
  assert.equal(unit1.querySelector('strong').textContent, 'grows');
  assert.ok(unit1.querySelector('.chat-stream-token'), 'newly revealed tail text wrapped with fade span');
  assert.equal(unit0.querySelector('.chat-stream-token'), null, 'prefix unit never gets fade spans');
  ctrl.dispose();

  // Reduced motion skips fade spans cleanly
  const rm = harness({ reduced: true });
  const rmCtrl = streamMd.createStreamMarkdown({ clock: rm.clock, timers: rm.timers, frames: rm.frames, markdownUtils });
  rmCtrl.patchNow(rm.host, 'Alpha', 's1');
  rm.advance(40);
  rmCtrl.patchNow(rm.host, 'Alpha beta', 's1');
  assert.equal(rm.host.textContent, 'Alpha beta');
  assert.equal(rm.host.querySelector('.chat-stream-token'), null, 'reduced motion skips token fade spans');
  rmCtrl.dispose();
});

test('schedule coalesces rapid bursts at 32 ms cadence and reset/dispose cancel pending work cleanly', () => {
  const h = harness({ reduced: true });
  let patches = 0;
  const ctrl = streamMd.createStreamMarkdown({ clock: h.clock, timers: h.timers, frames: h.frames, markdownUtils, onPatch: () => { patches += 1; } });

  // First schedule paints on next frame immediately (lastPaintAt is -Infinity)
  ctrl.schedule(() => h.host, 'One', 's1');
  assert.equal(ctrl.pending(), true);
  h.frame();
  assert.equal(patches, 1);
  assert.equal(h.host.textContent, 'One');

  // Rapid burst inside 32 ms coalesces into a single scheduled paint with latest text
  ctrl.schedule(() => h.host, 'One two', 's1');
  ctrl.schedule(() => h.host, 'One two three', 's1');
  ctrl.schedule(() => h.host, 'One two three four', 's1');
  assert.equal(h.timersMap.size, 1, 'one 32 ms cadence timer');
  h.advance(16);
  h.frame();
  assert.equal(patches, 1, 'still waiting for 32 ms floor');
  h.advance(16);
  h.frame();
  assert.equal(patches, 2, 'single coalesced paint after 32 ms');
  assert.equal(h.host.textContent, 'One two three four');

  // Stream switch resets state cleanly
  ctrl.patchNow(h.host, 'Fresh stream', 's2');
  assert.equal(ctrl.state().streamId, 's2');
  assert.equal(h.host.textContent, 'Fresh stream');

  // Pending scheduled update cancelled by reset/dispose never touches DOM
  ctrl.schedule(() => h.host, 'Should not paint', 's2');
  assert.equal(ctrl.pending(), true);
  ctrl.dispose();
  assert.equal(ctrl.pending(), false);
  h.advance(100);
  h.frame();
  assert.equal(h.host.textContent, 'Fresh stream');
});

test('enforces untrusted Markdown policy (rawHtml escape, images omit) and falls back cleanly when streaming utils are unavailable', () => {
  const h = harness({ reduced: true });
  const ctrl = streamMd.createStreamMarkdown({ clock: h.clock, timers: h.timers, frames: h.frames, markdownUtils });
  ctrl.patchNow(h.host, '<img src=x onerror=alert(1)> ![alt](https://example.test/a.png) **safe** `code`', 's1');
  assert.equal(h.host.querySelector('img, script, [onerror]'), null, 'no raw HTML or images in untrusted stream');
  assert.equal(h.host.querySelector('strong').textContent, 'safe');
  assert.equal(h.host.querySelector('code').textContent, 'code');
  ctrl.dispose();

  // Fallback when renderStreamingMarkdownUnits is unavailable
  const fbHost = h.doc.createElement('div');
  const fbCtrl = streamMd.createStreamMarkdown({
    clock: h.clock, timers: h.timers, frames: h.frames,
    markdownUtils: null,
    fallbackRender: (t) => '<p data-fallback="1">' + t.replace(/</g, '&lt;') + '</p>',
  });
  const res = fbCtrl.patchNow(fbHost, '<b>plain</b>', 's3');
  assert.equal(res.mode, 'fallback');
  assert.equal(fbHost.querySelector('b'), null);
  assert.equal(fbHost.querySelector('[data-fallback="1"]').textContent, '<b>plain</b>');
  fbCtrl.dispose();

  // renderHtml stateless helper also falls back cleanly without markdownUtils
  assert.equal(streamMd.renderHtml('<x>', { markdownUtils: null }), '<p>&lt;x&gt;</p>');
});
