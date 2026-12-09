/* Collapsed settings popover row (spec 2026-09-26 §4 step 3): the context
 * ring chip also carries a thin usage bar sized by --usage-ratio and a visible
 * percent. The stylesheet hides both on the toolbar and hides the ring in the
 * popover; aria-label, title and the severity classes stay as they were.
 * Split from renderer-context-ring.test.js (line cap). */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const inventoryChip = require('../renderer/inventory/chip');
const contextUsageUtils = require('../renderer/chat/renderer-context-usage-utils');

function withInventory(t) {
  global.inventory = { chip: inventoryChip };
  t.after(() => {
    delete global.inventory;
    contextUsageUtils.clearAllUsage();
  });
  contextUsageUtils.clearAllUsage();
}

// Provider-truth usage with an explicit compaction budget as the denominator.
function seedUsage(sessionId, usedTokens, compactBudget) {
  contextUsageUtils.updateUsage(sessionId, {
    usage: {
      total_tokens: usedTokens,
      last_request_input_tokens: usedTokens,
      context_tokens_estimate: usedTokens,
      context_window: compactBudget,
      compact_threshold_tokens: compactBudget,
      model: 'test-model',
    },
  });
}

function renderRing(dom, sessionId) {
  const doc = dom.window.document;
  let host = doc.getElementById('ringHost');
  if (!host) {
    host = doc.createElement('div');
    host.id = 'ringHost';
    doc.body.appendChild(host);
  }
  host.innerHTML = contextUsageUtils.renderContextUsage(sessionId) || '';
  return host.querySelector('#composerContextRing');
}
test('the ring chip carries --usage-ratio, a usage bar and a visible percent after the ring', (t) => {
  withInventory(t);
  const dom = new JSDOM('<body></body>');
  seedUsage('ring-bar', 437, 1000);
  const ring = renderRing(dom, 'ring-bar');
  assert.equal(ring.getAttribute('style'), '--usage-ratio:0.437');
  assert.equal(ring.style.getPropertyValue('--usage-ratio'), '0.437');
  const children = Array.from(ring.children);
  assert.equal(children.length, 3, 'icon, bar, percent');
  assert.ok(children[0].classList.contains('inv-chip-icon'), 'the ring svg icon stays first');
  assert.ok(children[0].querySelector('.inv-context-ring-svg'));
  const bar = children[1];
  assert.equal(bar.className, 'inv-usage-bar');
  assert.equal(bar.getAttribute('aria-hidden'), 'true');
  assert.equal(bar.innerHTML, '<span class="inv-usage-bar-fill"></span>');
  const percent = children[2];
  assert.equal(percent.className, 'inv-chip-label inv-context-ring-percent');
  assert.equal(percent.textContent, '44%', 'the aria-label rounding');
  assert.equal(ring.querySelectorAll('.inv-chip-label').length, 1, 'one label, not a duplicate');
  assert.match(ring.getAttribute('aria-label'), /· 44%$/, 'aria-label unchanged and agrees with the visible percent');
  assert.match(ring.getAttribute('title'), /^Context: 44%\n/);
  assert.equal(ring.getAttribute('aria-haspopup'), null, 'no popover primitive in this harness, no popup');
});

test('the bar ratio clamps to 0..1 at 4 decimals and the severity classes still colour it', (t) => {
  withInventory(t);
  const dom = new JSDOM('<body></body>');
  seedUsage('ring-bar-fine', 1, 3);
  let ring = renderRing(dom, 'ring-bar-fine');
  assert.equal(ring.style.getPropertyValue('--usage-ratio'), '0.3333', 'four decimals at most');
  assert.equal(ring.querySelector('.inv-context-ring-percent').textContent, '33%');

  seedUsage('ring-bar-warn', 800, 1000);
  ring = renderRing(dom, 'ring-bar-warn');
  assert.equal(ring.style.getPropertyValue('--usage-ratio'), '0.8');
  assert.ok(ring.classList.contains('inv-context-ring--warning'), 'warning class on the chip at 0.8');
  assert.equal(ring.querySelector('.inv-context-ring-percent').textContent, '80%');

  seedUsage('ring-bar-danger', 950, 1000);
  ring = renderRing(dom, 'ring-bar-danger');
  assert.ok(ring.classList.contains('inv-context-ring--danger'), 'danger class on the chip at 0.95');
  assert.equal(ring.querySelector('.inv-context-ring-percent').textContent, '95%');

  seedUsage('ring-bar-over', 1500, 1000);
  ring = renderRing(dom, 'ring-bar-over');
  assert.equal(ring.style.getPropertyValue('--usage-ratio'), '1', 'an overshoot clamps to 1');
  assert.equal(ring.querySelector('.inv-context-ring-percent').textContent, '100%');

  seedUsage('ring-bar-tiny', 1200, 131072);
  ring = renderRing(dom, 'ring-bar-tiny');
  assert.equal(ring.querySelector('.inv-context-ring-percent').textContent, '<1%', 'the same label the aria-label reads');
  assert.equal(ring.style.getPropertyValue('--usage-ratio'), '0.0092');
});

test('in-place patching preserves SVG/button nodes, quantizes micro-ticks, syncs closed glance lazily, and avoids pulse double-repaints', (t) => {
  const inventoryPopover = require('../renderer/inventory/popover');
  const inventoryActionButton = require('../renderer/inventory/action-button');
  const contextMeterDetails = require('../renderer/chat/renderer-context-meter-details');
  const { createShellRuntimeController } = require('../renderer/shell/renderer-shell-runtime-utils');
  global.inventory = { chip: inventoryChip, popover: inventoryPopover, actionButton: inventoryActionButton };
  t.after(() => {
    delete global.inventory;
    contextUsageUtils.clearAllUsage();
    contextMeterDetails.dispose();
  });
  contextUsageUtils.clearAllUsage();

  const dom = new JSDOM('<body><div id="composerContextUsageSlot"></div></body>');
  const doc = dom.window.document;
  dom.window.inventory = global.inventory;
  const slot = doc.getElementById('composerContextUsageSlot');
  const controller = createShellRuntimeController({
    windowRef: dom.window,
    state: { currentSessionId: 'ring-patch', sessions: [{ id: 'ring-patch', message_count: 2 }] },
    dom: { composerContextUsageSlot: slot },
    modules: { contextUsageModule: contextUsageUtils },
    callbacks: {},
  });

  seedUsage('ring-patch', 80000, 100000); // 80% warning
  controller.renderComposerEnhancements();
  const ring = slot.querySelector('#composerContextRing');
  const svg = ring.querySelector('.inv-context-ring-svg');
  const arc = ring.querySelector('.inv-context-ring-arc');
  const popover = slot.querySelector('#composerContextDetailsPopover');
  assert.ok(ring.classList.contains('inv-context-ring--warn-pulse'), 'initial warning render pulses');

  // Repeated render with the same usage must NOT tear down the node or strip the active pulse prematurely.
  controller.renderComposerEnhancements();
  assert.equal(slot.querySelector('#composerContextRing'), ring, 'ring button preserved');
  assert.equal(slot.querySelector('.inv-context-ring-svg'), svg, 'SVG node preserved');
  assert.ok(ring.classList.contains('inv-context-ring--warn-pulse'), 'pulse stays until animationend');

  // Small sub-0.5% token delta (80000 -> 80010 out of 100000) keeps quantized arc/ratio unchanged and preserves nodes.
  const arcBefore = arc.getAttribute('stroke-dasharray');
  const ratioBefore = ring.style.getPropertyValue('--usage-ratio');
  seedUsage('ring-patch', 80010, 100000);
  controller.renderComposerEnhancements();
  assert.equal(slot.querySelector('#composerContextRing'), ring);
  assert.equal(arc.getAttribute('stroke-dasharray'), arcBefore, 'sub-0.5% delta does not repaint arc');
  assert.equal(ring.style.getPropertyValue('--usage-ratio'), ratioBefore, 'sub-0.5% delta does not rewrite --usage-ratio');

  // Larger jump (80% -> 96% danger) patches attributes in place without recreating nodes, and leaves closed popover lazy until opened.
  seedUsage('ring-patch', 96000, 100000);
  controller.renderComposerEnhancements();
  assert.equal(slot.querySelector('#composerContextRing'), ring, 'ring preserved across severity escalation');
  assert.equal(slot.querySelector('.inv-context-ring-svg'), svg, 'SVG preserved across severity escalation');
  assert.ok(ring.classList.contains('inv-context-ring--danger'));
  assert.ok(ring.classList.contains('inv-context-ring--pulse'));
  assert.equal(ring.querySelector('.inv-context-ring-percent').textContent, '96%');
  assert.equal(popover.querySelector('.inv-context-details-percent').textContent, '80%', 'hidden glance is not rebuilt on background ticks');

  // Opening the glance syncs it lazily to the latest figure.
  contextMeterDetails.handleClick({
    event: { target: ring, preventDefault() {} },
    composerWrap: slot,
    state: { currentSessionId: 'ring-patch' },
  });
  assert.equal(popover.hidden, false);
  assert.equal(popover.querySelector('.inv-context-details-percent').textContent, '96%', 'glance syncs on open');
});
