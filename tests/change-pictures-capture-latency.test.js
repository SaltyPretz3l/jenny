'use strict';

// new-test-file: row 236 W4.3b capture latency (coalescing, parallel render,
// static-page settle); change-pictures-service.test.js is at 530 lines and
// these cases would push it past the 600-line soft cap.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');

const { makeHarness } = require('./helpers/change-pictures-harness');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const { createChangePicturesService } = require('../services/change-pictures/change-pictures-service');
const { findAffectedPages } = require('../services/change-pictures/page-finder');
const { createChangePictureStore } = require('../services/change-pictures/picture-store');
const {
  STATIC_PAGE_PROBE_SCRIPT,
  STATIC_PROBE_TIMEOUT_MS,
  STATIC_SETTLE_MS,
  STATIC_STILL_MS,
} = require('../services/change-pictures/static-page-probe');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NO_PICTURES = { ok: true, enabled: true, record: null };

// A second service over the harness's workspace, browser and store, with the
// options the harness does not pass through.
function serviceOver(h, extra = {}) {
  return createChangePicturesService({
    browserSessionService: h.browser,
    snapshotStore: {
      async read(hash) {
        return h.snapshots.has(hash) ? { found: true, content: h.snapshots.get(hash) } : { found: false };
      },
    },
    pictureStore: createChangePictureStore({ rootDir: h.storeRoot }),
    findAffectedPages,
    resolveWorkspaceRoot: async () => h.root,
    settleMs: 0,
    stillMs: 0,
    ...extra,
  });
}

// Counts the hidden windows open at once; `limit` is the size of a small pool.
function trackWindows(browser, { limit = Infinity } = {}) {
  const state = { active: 0, maxActive: 0 };
  const open = browser.open.bind(browser);
  const close = browser.close.bind(browser);
  browser.open = async (options) => {
    if (state.active >= limit) throw new Error('Maximum active browser sessions reached.');
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      await open(options);
    } catch (error) {
      state.active -= 1;
      throw error;
    }
  };
  browser.close = async (sessionId) => {
    state.active -= 1;
    await close(sessionId);
  };
  return state;
}

// Holds every open() of a page whose URL ends with `suffix` until released.
function holdPage(browser, suffix) {
  const state = { held: false, release: null };
  const gate = new Promise((resolve) => {
    state.release = resolve;
  });
  const open = browser.open.bind(browser);
  browser.open = async (options) => {
    if (options.url.endsWith(suffix)) {
      state.held = true;
      await gate;
    }
    return open(options);
  };
  return state;
}

// A clock the capture's waits run on: time moves only when the capture has
// nothing else to do, so the elapsed time is the sum of the waits it needed.
function createFakeClock() {
  let now = 0;
  const timers = [];
  return {
    get now() {
      return now;
    },
    setTimeoutImpl(fn, ms) {
      timers.push({ at: now + ms, fn });
      return timers.length;
    },
    async run(promise) {
      let settled = false;
      let value;
      let failure;
      promise.then((result) => {
        settled = true;
        value = result;
      }, (error) => {
        settled = true;
        failure = error;
      });
      while (!settled) {
        await tick();
        if (settled) break;
        if (timers.length > 0) {
          timers.sort((left, right) => left.at - right.at);
          const next = timers.shift();
          now = Math.max(now, next.at);
          next.fn();
        }
      }
      if (failure) throw failure;
      return value;
    },
  };
}

const MULTI_PAGE = '<link href="a.css"><link href="b.css"><link href="c.css"><h1>Prices</h1>';

function queuedTurnHarness() {
  const h = makeHarness();
  h.write('index.html', MULTI_PAGE);
  h.write('block.html', '<p>blocker</p>');
  const changes = {
    a: h.edit('a.css', 'a{color:red}', 'a{color:blue}'),
    b: h.edit('b.css', 'b{color:red}', 'b{color:blue}'),
    c: h.edit('c.css', 'c{color:red}', 'c{color:blue}'),
  };
  const block = holdPage(h.browser, 'block.html');
  const blocker = h.service.capture({
    sessionId: 's1', turnId: 'blocker', files: [h.edit('block.html', '<p>old</p>', '<p>blocker</p>')],
  });
  return { h, changes, block, blocker };
}

// Asks in order, giving each request time to reach the queue behind the held capture.
async function queueUp(h, block, requests) {
  while (!block.held) await tick();
  const answers = [];
  for (const request of requests) {
    answers.push(h.service.capture({ sessionId: 's1', ...request }));
    await sleep(25);
  }
  return answers;
}

test('queued captures for one turn collapse to the newest without rendering the older ones', async () => {
  const { h, changes, block, blocker } = queuedTurnHarness();
  const answers = await queueUp(h, block, [
    { turnId: 't1', files: [changes.a] },
    { turnId: 't1', files: [changes.a, changes.b] },
    { turnId: 't1', files: [changes.a, changes.b, changes.c] },
  ]);
  block.release();
  const [first, second, newest] = await Promise.all(answers);
  await blocker;

  assert.deepEqual(first, NO_PICTURES);
  assert.deepEqual(second, NO_PICTURES);
  assert.equal(newest.record.pages.length, 1);
  assert.equal(newest.record.pages[0].state, 'ready');
  // The held capture's two windows and the newest capture's two: nothing for the older ones.
  assert.equal(h.browser.opened.length, 4);
});

test('a superseded request asked again is a new request, not the discarded answer', async () => {
  const { h, changes, block, blocker } = queuedTurnHarness();
  const answers = await queueUp(h, block, [
    { turnId: 't1', files: [changes.a] },
    { turnId: 't1', files: [changes.a, changes.b] },
    { turnId: 't1', files: [changes.a] },
  ]);
  block.release();
  const [first, second, again] = await Promise.all(answers);
  await blocker;

  assert.deepEqual(first, NO_PICTURES);
  assert.deepEqual(second, NO_PICTURES);
  assert.equal(again.record.pages[0].state, 'ready');
});

test('a force capture is never coalesced away and the newest non-force request still runs', async () => {
  const { h, changes, block, blocker } = queuedTurnHarness();
  const answers = await queueUp(h, block, [
    { turnId: 't1', files: [changes.a] },
    { turnId: 't1', files: [changes.a], force: true },
    { turnId: 't1', files: [changes.a, changes.b] },
  ]);
  block.release();
  const [older, forced, newest] = await Promise.all(answers);
  await blocker;

  assert.deepEqual(older, NO_PICTURES);
  assert.equal(forced.record.pages[0].state, 'ready');
  assert.equal(newest.record.pages[0].state, 'ready');
  assert.equal(h.browser.opened.length, 6);
});

test('captures for another turn or another viewport are not coalesced', async () => {
  const { h, changes, block, blocker } = queuedTurnHarness();
  const answers = await queueUp(h, block, [
    { turnId: 't1', files: [changes.a] },
    { turnId: 't1', viewport: 'phone', files: [changes.a, changes.b] },
    { turnId: 't2', files: [changes.a, changes.b, changes.c] },
  ]);
  block.release();
  const results = await Promise.all(answers);
  await blocker;

  for (const result of results) assert.equal(result.record.pages[0].state, 'ready');
  assert.equal(h.browser.opened.length, 8);
});

test('a working-tree capture superseded in the queue answers busy, as a save during it does', async () => {
  const tree = { files: [{ path: 'a.css', status: 'modified' }], readHead: async () => 'a{color:red}' };
  const h = makeHarness({ loadWorkingTree: async () => tree });
  h.write('index.html', MULTI_PAGE);
  h.write('a.css', 'a{color:blue}');
  h.write('block.html', '<p>blocker</p>');
  const block = holdPage(h.browser, 'block.html');
  const blocker = h.service.capture({
    sessionId: 's1', turnId: 'blocker', files: [h.edit('block.html', '<p>old</p>', '<p>blocker</p>')],
  });
  while (!block.held) await tick();

  const first = h.service.captureWorkingTree({ sessionId: 's1' });
  await sleep(25);
  h.write('a.css', 'a{color:green;padding:1px}');
  const newest = h.service.captureWorkingTree({ sessionId: 's1' });
  await sleep(25);
  block.release();
  await blocker;

  assert.deepEqual(await first, { ok: false, reason: 'busy' });
  assert.equal((await newest).ok, true);
  // The held capture's two windows and the newest's two: the superseded one drew nothing.
  assert.equal(h.browser.opened.length, 4);
});

// A modified page: its own file changed, so it has a Before and an After render.
function modifiedPageHarness(browserOptions) {
  const h = makeHarness({ browserOptions });
  const change = h.edit('index.html', '<h1>Old</h1>', '<h1>New</h1>');
  return { h, change };
}

test('a modified page renders its After and Before together and answers what the serial order answers', async () => {
  const { h, change } = modifiedPageHarness();
  const windows = trackWindows(h.browser);
  const parallel = await serviceOver(h).capture({ sessionId: 's1', turnId: 't1', files: [change] });
  assert.equal(windows.maxActive, 2);
  assert.equal(parallel.record.pages[0].state, 'ready');

  const serialHarness = modifiedPageHarness();
  const serialWindows = trackWindows(serialHarness.h.browser);
  const serial = await serviceOver(serialHarness.h, { isParallelCaptureEnabled: () => false })
    .capture({ sessionId: 's1', turnId: 't1', files: [serialHarness.change] });
  assert.equal(serialWindows.maxActive, 1);
  assert.deepEqual(
    serial.record.pages.map((page) => [page.path, page.state, page.width, page.height]),
    parallel.record.pages.map((page) => [page.path, page.state, page.width, page.height])
  );
  assert.deepEqual(h.browser.opened.map((options) => options.fileOverrides === null).sort(), [false, true]);
});

test('when the second window is busy the Before render waits for the first and nothing fails', async () => {
  const { h, change } = modifiedPageHarness();
  const windows = trackWindows(h.browser, { limit: 1 });

  const result = await serviceOver(h).capture({ sessionId: 's1', turnId: 't1', files: [change] });
  assert.equal(result.ok, true);
  assert.equal(result.record.pages[0].state, 'ready');
  assert.equal(windows.maxActive, 1);
  assert.equal(h.browser.opened.length, 2);
});

test('with no window free for either render the capture answers busy', async () => {
  const { h, change } = modifiedPageHarness({ busy: () => true });
  const result = await serviceOver(h).capture({ sessionId: 's1', turnId: 't1', files: [change] });
  assert.deepEqual(result, { ok: false, reason: 'busy' });
});

test('a modified page whose After render fails keeps its Before picture, in either order', async () => {
  for (const parallel of [true, false]) {
    const { h, change } = modifiedPageHarness({ failOpen: (options) => options.fileOverrides === null });
    const result = await serviceOver(h, { isParallelCaptureEnabled: () => parallel })
      .capture({ sessionId: 's1', turnId: 't1', files: [change] });
    assert.equal(result.record.pages[0].state, 'after_failed', `parallel=${parallel}`);
    assert.equal(result.record.pages[0].afterUrl, null);
    assert.ok(result.record.pages[0].beforeUrl);
  }
});

test('a modified page whose Before render breaks is answered failed, in either order', async () => {
  for (const parallel of [true, false]) {
    const { h, change } = modifiedPageHarness({ failOpen: (options) => options.fileOverrides !== null });
    const result = await serviceOver(h, { isParallelCaptureEnabled: () => parallel })
      .capture({ sessionId: 's1', turnId: 't1', files: [change] });
    assert.deepEqual(result, { ok: false, reason: 'failed' }, `parallel=${parallel}`);
  }
});

test('a modified page that waits on a blocked script has no pictures, in either order', async () => {
  for (const parallel of [true, false]) {
    const { h, change } = modifiedPageHarness({ waitsOnBlocked: () => true });
    const result = await serviceOver(h, { isParallelCaptureEnabled: () => parallel })
      .capture({ sessionId: 's1', turnId: 't1', files: [change] });
    assert.deepEqual(result.record.pages, [], `parallel=${parallel}`);
  }
});

// The page's answer to the static probe, or a failure.
function answerProbe(browser, answer) {
  browser.probes = [];
  browser.eval = async (sessionId, options) => {
    browser.probes.push({ sessionId, options });
    if (answer === 'throws') throw new Error('Browser eval timed out.');
    return { status: answer === 'error' ? 'eval_error' : 'evaluated', result: answer === true };
  };
}

async function timeCapture(options) {
  const { h, change } = modifiedPageHarness(options.browserOptions);
  if (options.answer !== undefined) answerProbe(h.browser, options.answer);
  const clock = createFakeClock();
  const service = serviceOver(h, {
    settleMs: 400,
    stillMs: 300,
    setTimeoutImpl: clock.setTimeoutImpl,
    isParallelCaptureEnabled: () => options.parallel !== false,
  });
  const result = await clock.run(service.capture({ sessionId: 's1', turnId: 't1', files: [change] }));
  return { elapsed: clock.now, result, browser: h.browser };
}

test('a static modified page is pictured in 240 ms of waiting, not 1400', async () => {
  const before = await timeCapture({ answer: false, parallel: false });
  const after = await timeCapture({ answer: true });

  // Serial and full budget: (400 + 300) for each of the two renders.
  assert.equal(before.elapsed, 1400);
  // Together, with the 120 ms settle and one 120 ms confirm check.
  assert.equal(STATIC_SETTLE_MS, 120);
  assert.equal(STATIC_STILL_MS, 120);
  assert.equal(after.elapsed, 240);
  assert.equal(after.result.record.pages[0].state, 'ready');
  assert.deepEqual(
    after.result.record.pages.map((page) => page.state),
    before.result.record.pages.map((page) => page.state)
  );
});

test('rendering together alone halves the budgeted wait of a page that is not static', async () => {
  const together = await timeCapture({ answer: false });
  assert.equal(together.elapsed, 700);
});

test('a page that cannot be probed keeps the full budget', async () => {
  for (const answer of ['throws', 'error', undefined]) {
    const run = await timeCapture({ answer });
    assert.equal(run.elapsed, 700, `answer=${answer}`);
    assert.equal(run.result.record.pages[0].state, 'ready');
  }
});

test('the probe runs in each rendered page, bounded in time', async () => {
  const run = await timeCapture({ answer: true });
  assert.equal(run.browser.probes.length, 2);
  for (const probe of run.browser.probes) {
    assert.equal(probe.options.script, STATIC_PAGE_PROBE_SCRIPT);
    assert.equal(probe.options.timeout_ms, STATIC_PROBE_TIMEOUT_MS);
    assert.ok(STATIC_PROBE_TIMEOUT_MS > 0 && STATIC_PROBE_TIMEOUT_MS <= 5000);
  }
});

test('a static page that starts moving at the confirm check gets the rest of the full budget', async () => {
  // Static to the probe, but the picture still changes at the first confirm
  // check and at the next one, then settles: 120 + 120 + 300 + 300 per render,
  // together.
  const run = await timeCapture({
    answer: true,
    browserOptions: { frame: (_options, shot) => (shot === 2 ? { mark: ' (moving)' } : null) },
  });
  assert.equal(run.elapsed, 120 + 120 + 300 + 300);
  assert.equal(run.result.record.pages[0].state, 'ready');
});

// The probe script as the page would run it, over a stand-in document.
async function runProbe(documentStub) {
  const sandbox = { document: documentStub, Array };
  return vm.runInNewContext(`(async () => {\n${STATIC_PAGE_PROBE_SCRIPT}\n})()`, sandbox);
}

const quietDocument = (changes = {}) => ({
  readyState: 'complete',
  images: [{ complete: true }],
  fonts: { status: 'loaded' },
  getAnimations: () => [],
  body: { childElementCount: 1, textContent: 'drawn' },
  ...changes,
});

test('the probe says static only for a loaded page with nothing animating or loading', async () => {
  assert.equal(await runProbe(quietDocument()), true);
  assert.equal(await runProbe(quietDocument({ getAnimations: () => [{}] })), false);
  assert.equal(await runProbe(quietDocument({ images: [{ complete: true }, { complete: false }] })), false);
  assert.equal(await runProbe(quietDocument({ fonts: { status: 'loading' } })), false);
  assert.equal(await runProbe(quietDocument({ readyState: 'loading' })), false);
  // A page a script has not drawn yet is not still.
  assert.equal(await runProbe(quietDocument({ body: { childElementCount: 0, textContent: ' ' } })), false);
  assert.equal(await runProbe(quietDocument({ getAnimations: undefined })), false);
});
