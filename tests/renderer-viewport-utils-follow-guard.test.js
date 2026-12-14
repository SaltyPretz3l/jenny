const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createViewportControllerHarness,
} = require('./helpers/renderer-viewport-utils-helpers.js');
const { spendOpenLanding } = require('./helpers/renderer-viewport-open-landing-helpers.js');
const { deriveFollowLatestFromScroll } = require('../renderer/chat/chat-scroll-utils.js');

// Scroll-program W0 red suite for the follow-latch guard (fixed in W1b).
//
// The guard in syncThreadScrollState refuses to release followLatest on any
// frame where userInitiated is false. Navigation paths that move the timeline
// without marking intent (citation/tool-row/search jumps, wheel gestures whose
// threshold crossing lands after the 180 ms intent window) therefore leave
// follow latched, and the next assistant reply yanks the reader to the bottom.
//
// The post-fix discriminator is ATTRIBUTION, not direction: a frame whose
// movement has a known programmatic cause carries snapshot.programmaticReason
// (set by the scroll coordinator's write-in-flight marker) and must keep follow
// latched; unattributed upward movement must release. Direction alone is NOT
// sufficient: virtualizer anchor-restore compensation writes scrollTop directly
// and frequently decreases it, yielding direction 'up' with userInitiated false
// on a purely mechanical frame.

function makeDetachedUpSnapshot(overrides = {}) {
  // Reader well above the bottom: 1240 - (300 + 400) = 540 px bottom distance.
  return {
    scrollTop: 300,
    scrollHeight: 1240,
    clientHeight: 400,
    bottomDistance: 540,
    nearBottom: false,
    direction: 'up',
    userInitiated: false,
    programmaticReason: null,
    timestamp: 1,
    ...overrides,
  };
}

test('unattributed upward movement releases follow-latest (the latch bug)', () => {
  const harness = createViewportControllerHarness({ deriveFollowLatestFromScroll });
  try {
    harness.state.ui.followLatest = true;

    harness.controller.syncThreadScrollState(makeDetachedUpSnapshot());

    assert.equal(
      harness.state.ui.followLatest,
      false,
      'an upward frame with no user intent and no programmatic marker is reader '
        + 'movement; follow must release or the next stream sync yanks the reader '
        + 'to the bottom'
    );
  } finally {
    harness.restore();
  }
});

test('a release logs chat.follow_released once, naming the rule that decided it', () => {
  const harness = createViewportControllerHarness({ deriveFollowLatestFromScroll });
  try {
    harness.state.ui.followLatest = true;
    harness.controller.syncThreadScrollState(makeDetachedUpSnapshot());
    harness.controller.syncThreadScrollState(makeDetachedUpSnapshot({ scrollTop: 250 }));
    const released = harness.clientLogs.filter((entry) => entry.event === 'chat.follow_released');
    assert.equal(released.length, 1, 'only the turn from on to off is logged');
    assert.equal(released[0].details.why, 'scroll_sync_unattributed');
    assert.equal(released[0].details.direction, 'up');
    assert.equal(released[0].details.programmaticReason, null);
  } finally {
    harness.restore();
  }
});

test('virtualizer anchor-restore compensation keeps follow latched (regression trap)', () => {
  // restoreReaderAnchor() writes container.scrollTop directly after mount/unmount
  // mutations, frequently DECREASING it as compensation. That is direction 'up'
  // with userInitiated false — but it is attributed (programmaticReason set), so
  // follow must stay latched. A naive `direction !== 'up'` guard fix goes red
  // here; the attribution-based fix stays green.
  const harness = createViewportControllerHarness({ deriveFollowLatestFromScroll });
  try {
    harness.state.ui.followLatest = true;

    harness.controller.syncThreadScrollState(
      makeDetachedUpSnapshot({ programmaticReason: 'virtualizer' })
    );

    assert.equal(
      harness.state.ui.followLatest,
      true,
      'mechanical anchor-restore compensation must not detach the reader during '
        + 'ordinary virtualization'
    );
  } finally {
    harness.restore();
  }
});

test('a partial snapshot with no direction field is treated as none and latches', () => {
  // Production builds exactly this shape: the post-sync call site invokes
  // syncThreadScrollState({...getScrollMetrics(), userInitiated: false}) with no
  // direction (and no programmaticReason) field at all. Absent direction must be
  // treated as 'none' (layout-only growth), never as release-eligible movement —
  // and must not crash.
  const harness = createViewportControllerHarness({ deriveFollowLatestFromScroll });
  try {
    harness.state.ui.followLatest = true;

    harness.controller.syncThreadScrollState({
      scrollTop: 300,
      scrollHeight: 1240,
      clientHeight: 400,
      userInitiated: false,
    });

    assert.equal(
      harness.state.ui.followLatest,
      true,
      'a snapshot without a direction field must latch exactly like direction none'
    );
  } finally {
    harness.restore();
  }
});

test('unattributed downward movement keeps follow latched', () => {
  // Live-follow post-settle trailing scroll events move DOWN with no user intent
  // and, once the runtime is inactive, no attribution. Release applies to upward
  // reader movement only.
  const harness = createViewportControllerHarness({ deriveFollowLatestFromScroll });
  try {
    harness.state.ui.followLatest = true;

    harness.controller.syncThreadScrollState(makeDetachedUpSnapshot({ direction: 'down' }));

    assert.equal(
      harness.state.ui.followLatest,
      true,
      'downward drift with no user intent must not detach an inactive follower'
    );
  } finally {
    harness.restore();
  }
});

test('real auto-scroll gate follows an expanded live tail but cancels for historical expansion', () => {
  const liveHarness = createViewportControllerHarness({
    deferAnimationFrame: true,
    useRealAutoScrollGate: true,
  });
  try {
    spendOpenLanding(liveHarness);
    liveHarness.state.ui.followLatest = true;
    liveHarness.setScrollMetrics({ scrollTop: 600, scrollHeight: 1400, clientHeight: 400 });
    liveHarness.thinkingController.togglePhaseExpanded(
      'assistant_1',
      'think_live',
      false,
      { liveStreamingTail: true }
    );
    const liveWriteCount = liveHarness.getThreadScrollTopWriteCount();

    liveHarness.controller.scheduleMessageViewportSync([{ id: 'assistant_1' }]);
    liveHarness.flushAnimationFrame();

    assert.ok(
      liveHarness.getThreadScrollTopWriteCount() > liveWriteCount,
      'the live-tail exemption lets the follow animator write scrollTop'
    );
  } finally {
    liveHarness.restore();
  }

  const historicalHarness = createViewportControllerHarness({
    deferAnimationFrame: true,
    useRealAutoScrollGate: true,
  });
  try {
    spendOpenLanding(historicalHarness);
    historicalHarness.state.ui.followLatest = true;
    historicalHarness.setScrollMetrics({ scrollTop: 600, scrollHeight: 1400, clientHeight: 400 });
    historicalHarness.thinkingController.togglePhaseExpanded('assistant_1', 'think_hist');
    const historicalWriteCount = historicalHarness.getThreadScrollTopWriteCount();

    historicalHarness.controller.scheduleMessageViewportSync([{ id: 'assistant_1' }]);
    historicalHarness.flushAnimationFrame();

    assert.equal(
      historicalHarness.getThreadScrollTopWriteCount(),
      historicalWriteCount,
      'historical expansion takes the cancel path without a follow scroll write'
    );
  } finally {
    historicalHarness.restore();
  }
});

// Owner, 2026-12-06: while a reply streams the bottom moves on between the
// reader's wheel notches, so the 48 px band alone made a returning reader
// chase it. Their own move down that ends within reach re-latches follow.
function makeReturningReaderHarness({ streaming }) {
  const harness = createViewportControllerHarness({
    deriveFollowLatestFromScroll,
    scrollCoordinator: { isStreaming: () => streaming },
  });
  harness.state.ui.followLatest = false;
  return harness;
}

function moveDown(harness, bottomDistance, programmaticReason = null) {
  // clientHeight 400, scrollHeight 2000: scrollTop = 1600 - bottomDistance.
  harness.setScrollMetrics({ scrollTop: 1600 - bottomDistance, scrollHeight: 2000, clientHeight: 400 });
  harness.controller.syncThreadScrollState({
    scrollTop: 1600 - bottomDistance,
    scrollHeight: 2000,
    clientHeight: 400,
    direction: 'down',
    userInitiated: true,
    programmaticReason,
  });
}

test('a reader scrolling down to within reach of a streaming bottom re-latches follow', () => {
  const harness = makeReturningReaderHarness({ streaming: true });
  try {
    moveDown(harness, 120);
    assert.equal(harness.state.ui.followLatest, true, '120 px from a moving bottom is close enough to follow');
    assert.ok(harness.getThinkingResumeReasons().includes('reader_away'), 'auto-scroll resumes with follow');
  } finally {
    harness.restore();
  }
});

test('outside a stream, or outside reach, the 48 px band still decides', () => {
  const idle = makeReturningReaderHarness({ streaming: false });
  try {
    moveDown(idle, 120);
    assert.equal(idle.state.ui.followLatest, false, 'nothing moves the bottom: no wider reach');
  } finally {
    idle.restore();
  }
  const far = makeReturningReaderHarness({ streaming: true });
  try {
    moveDown(far, 300);
    assert.equal(far.state.ui.followLatest, false, 'well above the bottom is still reading');
  } finally {
    far.restore();
  }
  // Inside the intent window our own write (an anchor restore) also reads as
  // user-initiated; only the reader's movement earns the wider reach.
  const restored = makeReturningReaderHarness({ streaming: true });
  try {
    moveDown(restored, 120, 'anchor_restore');
    assert.equal(restored.state.ui.followLatest, false, 'a programmatic move down does not re-latch from 120 px');
  } finally {
    restored.restore();
  }
});
