'use strict';
/* global window, document, getComputedStyle */
// Browser globals are referenced strictly inside Playwright `page.evaluate()` callbacks.

// Autonomous headless mobile verification runner for Jenny Remote Control PWA (row 229).
// Runs real built `build/remote/` against the real Remote Control HTTP/SSE server on
// 127.0.0.1 in headless Chromium and/or WebKit (Safari/iOS engine) with zero visible
// windows and asserts mobile-app invariants (no iOS <16px focus-zoom, zero horizontal
// overflow, composer alignment & no right-edge clipping, Stop/Send exclusivity, visual
// viewport keyboard pinning, Next-Step cards, live streaming, and approval parity).
//
// Usage:
//   npm run test:remote:mobile
//   node scripts/tests/remote-mobile-smoke.js --engine=webkit --devices=iphone,iphone-se,ipad
//   node scripts/tests/remote-mobile-smoke.js --no-screenshots --no-build

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEVICE_PROFILES,
  parseCliArgs,
  launchMobileBrowser,
  startRemoteMobileServer,
} = require('./remote-mobile-env');
const { runMotionChecks, settled } = require('./remote-mobile-motion');
const { runTeamChecks } = require('./remote-mobile-team');
const { GONE_CHAT, runAwayChecks } = require('./remote-mobile-away');

const TIMEOUT_MS = 20_000;
// Playwright's WebKit on Windows can miss that its browser has exited, and then waits for ever.
const CLOSE_WAIT_MS = 10_000;
const IOS_ZOOM_FONT_FLOOR_PX = 16;
const TOUCH_TARGET_MIN_PX = 44;

// Pure metric assertions exported for fast deterministic unit tests.
function assertLayoutInvariants(metrics, label) {
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `${label}: horizontal overflow (scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth})`
  );
  for (const input of metrics.inputs || []) {
    assert.ok(
      input.fontSize >= IOS_ZOOM_FONT_FLOOR_PX - 0.05,
      `${label}: ${input.selector} font-size ${input.fontSize}px < ${IOS_ZOOM_FONT_FLOOR_PX}px (triggers iOS WebKit focus-zoom)`
    );
  }
  if (metrics.composer) {
    const c = metrics.composer;
    assert.ok(c.field.left >= -1, `${label}: composer pill clips left (${c.field.left})`);
    assert.ok(
      c.field.right <= metrics.innerWidth + 1,
      `${label}: composer pill clips right (${c.field.right} > ${metrics.innerWidth})`
    );
    for (const btn of c.buttons) {
      assert.ok(btn.width >= TOUCH_TARGET_MIN_PX - 1 && btn.height >= TOUCH_TARGET_MIN_PX - 1,
        `${label}: ${btn.action} tap target too small (${btn.width}x${btn.height})`);
      assert.ok(
        btn.right <= c.field.right + 1 && btn.right <= metrics.innerWidth + 1,
        `${label}: ${btn.action} clipped on right (${btn.right} vs field ${c.field.right} / viewport ${metrics.innerWidth})`
      );
      assert.ok(btn.left >= c.field.left - 1, `${label}: ${btn.action} clipped on left (${btn.left})`);
    }
    assert.ok(
      !(c.stopVisible && c.sendVisible),
      `${label}: Stop and Send buttons are both visible at the same time`
    );
  }
}

async function readLayoutMetrics(page) {
  // Measured once everything is in place: a button popping in or a screen sliding over is not the layout.
  await settled(page);
  return page.evaluate(() => {
    const rectOf = (node) => {
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const visible = (node) => {
      if (!node) return false;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const inputs = [...document.querySelectorAll('input, textarea')]
      .filter(visible)
      .map((node) => ({
        selector: `${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ''}`,
        fontSize: parseFloat(getComputedStyle(node).fontSize) || 0,
        rect: rectOf(node),
      }));
    const field = document.querySelector('[data-role="field"]');
    let composer = null;
    if (visible(field)) {
      const textarea = field.querySelector('textarea');
      const plus = field.querySelector('[data-action="plus"]');
      const stop = field.querySelector('[data-action="stop"]');
      const send = field.querySelector('[data-action="send"]');
      const buttons = [...field.querySelectorAll('button')].filter(visible).map((btn) => ({
        action: btn.getAttribute('data-action') || 'btn',
        ...rectOf(btn),
      }));
      composer = {
        field: rectOf(field),
        textarea: rectOf(textarea),
        plus: rectOf(plus),
        buttons,
        stopVisible: visible(stop),
        sendVisible: visible(send),
      };
    }
    const header = [...document.querySelectorAll('.rp-head')].find(visible) || null;
    const composerBar = document.querySelector('.rp-composer');
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      header: rectOf(header),
      composerBar: visible(composerBar) ? rectOf(composerBar) : null,
      inputs,
      composer,
    };
  });
}

// Reports a visual viewport to the page as a phone's keyboard would, or with null the browser's own again.
async function setVisualViewport(page, box) {
  await page.evaluate((next) => {
    const viewport = window.visualViewport;
    for (const key of ['height', 'offsetTop']) {
      if (next) Object.defineProperty(viewport, key, { value: next[key], configurable: true });
      else delete viewport[key];
    }
    viewport.dispatchEvent(new window.Event('resize'));
  }, box);
}

async function saveShot(page, dir, name, state = null) {
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  // Playwright WebKit injects an internal <style> during screenshot capture, which triggers a CSP notice under `default-src 'self'`.
  if (state) state.capturing = true;
  try {
    await page.screenshot({ path: path.join(dir, name), caret: 'initial' });
  } finally {
    if (state) state.capturing = false;
  }
}

async function openChat(page, sessionId) {
  const row = page.locator(`[data-session-id="${sessionId}"]`);
  await row.waitFor({ state: 'visible', timeout: TIMEOUT_MS });
  await row.click();
  await page.locator('[data-role="field"] textarea').waitFor({ state: 'visible', timeout: TIMEOUT_MS });
  await settled(page);
}

async function backToChatsIfNeeded(page, profile) {
  if (profile.splitLayout) return;
  const back = page.locator('[data-action="back"]:visible');
  if (await back.isVisible()) {
    await back.click();
    await page.locator('[data-action="places"]').waitFor({ state: 'visible', timeout: TIMEOUT_MS });
    await settled(page);
  }
}

// One of this phone's own choices: its row opens a sheet, and a pick closes it.
async function pick(page, preference, choice) {
  await page.locator(`[data-pref="${preference}"]`).click();
  await page.locator(`[data-choice="${choice}"]`).click();
  await page.locator('[data-role="sheet"]').waitFor({ state: 'detached', timeout: TIMEOUT_MS });
}

async function runProfileChecks({ browser, engine, profile, server, screenshotsDir }) {
  const tag = `${engine}/${profile.name}`;
  const shotDir = screenshotsDir && profile.name === 'iphone' ? screenshotsDir : '';
  const context = await browser.newContext({
    viewport: profile.viewport,
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    userAgent: profile.userAgent,
    colorScheme: 'dark',
  });
  const errors = [];
  const captureState = { capturing: false };
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (captureState.capturing && /Refused to apply a stylesheet.*Content Security Policy/i.test(text)) return;
    if (/^Failed to load resource/.test(text)) return; // Named below, with the request behind it.
    errors.push(`console.error: ${text}`);
  });
  page.on('response', (res) => {
    const asked = res.request().postData() || '';
    if (res.status() < 400 || (res.status() === 404 && asked.includes(GONE_CHAT))) return;
    errors.push(`${res.status()} ${new URL(res.url()).pathname} ${asked.slice(0, 160)}`);
  });

  try {
    // 1. Pair via real fragment URL and confirm clean URL + Chats hub.
    const pairUrl = await server.openPairUrl();
    await page.goto(pairUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS });
    await page.locator('[data-action="places"]').waitFor({ state: 'visible', timeout: TIMEOUT_MS });
    assert.equal(new URL(page.url()).hash, '', `${tag}: #pair= fragment must be stripped`);
    assertLayoutInvariants(await readLayoutMetrics(page), `${tag}: chats-hub`);
    await saveShot(page, shotDir, `${engine}-01-chats-slate.png`, captureState);

    // 2. Open Release audit chat: verify Markdown table/code, Next-Step card, and idle composer geometry.
    await openChat(page, server.sessions.auditId);
    await page.locator('[data-role="next-step"] [data-action="next-step-action"]').first().waitFor({ state: 'visible', timeout: TIMEOUT_MS });
    const idleMetrics = await readLayoutMetrics(page);
    assertLayoutInvariants(idleMetrics, `${tag}: audit-idle`);
    assert.ok(idleMetrics.composer.textarea.height >= 42 && idleMetrics.composer.textarea.height <= 48,
      `${tag}: single-line textarea height expected ~44px, got ${idleMetrics.composer.textarea.height}`);
    assert.ok(
      idleMetrics.composer.plus.top >= idleMetrics.composer.textarea.bottom - 3,
      `${tag}: the tools row must sit under the textarea (+ at ${idleMetrics.composer.plus.top}, textarea ends ${idleMetrics.composer.textarea.bottom})`
    );
    if (profile.splitLayout) {
      assert.equal(await page.locator('.rp-col--list').isVisible(), true, `${tag}: tablet shows list alongside chat`);
    }
    await saveShot(page, shotDir, `${engine}-02-chat-idle-slate.png`, captureState);

    // 3. Multi-line composer growth + clear reset without clipping.
    const textarea = page.locator('[data-role="field"] textarea');
    await textarea.click();
    await textarea.fill('Hm, could you try to\npropose that again please?');
    const multiMetrics = await readLayoutMetrics(page);
    assertLayoutInvariants(multiMetrics, `${tag}: composer-multiline`);
    assert.ok(multiMetrics.composer.textarea.height > 54 && multiMetrics.composer.textarea.height <= 146,
      `${tag}: 2-line textarea did not expand cleanly (${multiMetrics.composer.textarea.height}px)`);
    await saveShot(page, shotDir, `${engine}-03-composer-multiline-slate.png`, captureState);

    // 4. The on-screen keyboard: iOS keeps the window's size and shrinks only the visual viewport.
    await setVisualViewport(page, { height: profile.keyboardHeight, offsetTop: 0 });
    await page.waitForTimeout(80);
    const kbMetrics = await readLayoutMetrics(page);
    assertLayoutInvariants(kbMetrics, `${tag}: keyboard-open`);
    assert.ok(kbMetrics.header && kbMetrics.header.top >= -1 && kbMetrics.header.top <= 2,
      `${tag}: header scrolled off top under keyboard (${kbMetrics.header?.top})`);
    assert.ok(
      kbMetrics.composerBar && Math.abs(kbMetrics.composerBar.bottom - profile.keyboardHeight) <= 3,
      `${tag}: composer not pinned to keyboard viewport bottom (${kbMetrics.composerBar?.bottom} vs ${profile.keyboardHeight})`
    );
    await saveShot(page, shotDir, `${engine}-04-composer-keyboard-slate.png`, captureState);
    // iOS may also move the page up to show the field: the box follows what is in view.
    await setVisualViewport(page, { height: profile.keyboardHeight, offsetTop: 60 });
    const movedMetrics = await readLayoutMetrics(page);
    assert.ok(Math.abs(movedMetrics.composerBar.bottom - profile.keyboardHeight - 60) <= 3,
      `${tag}: composer left the view as the page moved (${movedMetrics.composerBar.bottom})`);
    await setVisualViewport(page, null);
    await textarea.fill('');
    const clearedMetrics = await readLayoutMetrics(page);
    assert.ok(clearedMetrics.composer.textarea.height <= 48,
      `${tag}: clearing draft did not reset textarea height (${clearedMetrics.composer.textarea.height}px)`);

    // 5. Verify Compact & Large text sizes + Chalk (Light) palette never drop inputs below 16px or overflow.
    await backToChatsIfNeeded(page, profile);
    await page.locator('[data-action="open-settings"]').click();
    await pick(page, 'text-size', 'compact');
    await pick(page, 'theme', 'light');
    await page.locator('.rp-col--list [data-action="back"]').click();
    await openChat(page, server.sessions.auditId);
    assert.equal(await page.locator('html').getAttribute('data-palette'), 'chalk', `${tag}: Light selects Chalk`);
    assertLayoutInvariants(await readLayoutMetrics(page), `${tag}: chalk-compact`);
    await saveShot(page, shotDir, `${engine}-06-chat-chalk-light.png`, captureState);

    await backToChatsIfNeeded(page, profile);
    await page.locator('[data-action="open-settings"]').click();
    await pick(page, 'text-size', 'large');
    await pick(page, 'theme', 'dark');
    await page.locator('.rp-col--list [data-action="back"]').click();
    await openChat(page, server.sessions.auditId);
    assertLayoutInvariants(await readLayoutMetrics(page), `${tag}: slate-large`);

    // Reset to Default text size before live streaming check.
    await backToChatsIfNeeded(page, profile);
    await page.locator('[data-action="open-settings"]').click();
    await pick(page, 'text-size', 'default');
    await page.locator('.rp-col--list [data-action="back"]').click();

    // 6. Desktop-only approval caption & disabled Allow once check.
    await openChat(page, server.sessions.desktopOnlyId);
    await page.locator('[data-role="cards"] [data-role="allow-on-pc"]').waitFor({ state: 'visible', timeout: TIMEOUT_MS });
    assert.equal(await page.locator('[data-role="cards"] [data-action="allow-once"]').isDisabled(), true, `${tag}: desktop-only Allow once disabled`);
    assertLayoutInvariants(await readLayoutMetrics(page), `${tag}: desktop-only-approval`);

    // 7. Live turn + Stop/Send swap + streamed deltas + inline approval (iphone only so turns don't collide across devices).
    if (profile.name === 'iphone') {
      await backToChatsIfNeeded(page, profile);
      await openChat(page, server.sessions.liveId);
      const liveInput = page.locator('[data-role="field"] textarea');
      await liveInput.fill('Check the mobile stream');
      await page.locator('[data-action="send"]').click();
      await page.locator('[data-action="stop"]').waitFor({ state: 'visible', timeout: TIMEOUT_MS });
      const runningMetrics = await readLayoutMetrics(page);
      assertLayoutInvariants(runningMetrics, `${tag}: running-empty`);
      assert.equal(runningMetrics.composer.stopVisible, true, `${tag}: Stop visible while running and empty`);
      assert.equal(runningMetrics.composer.sendVisible, false, `${tag}: Send hidden while Stop is shown`);

      // Typing a steer swaps Stop -> Send cleanly.
      await liveInput.fill('Focus on CSS only');
      const steerMetrics = await readLayoutMetrics(page);
      assertLayoutInvariants(steerMetrics, `${tag}: running-steer`);
      assert.equal(steerMetrics.composer.stopVisible, false, `${tag}: Stop hidden while steering`);
      assert.equal(steerMetrics.composer.sendVisible, true, `${tag}: Send visible while steering`);
      await liveInput.fill('');

      // Stream live deltas + raise an actionable approval card, then allow once.
      server.fixture.emit(server.sessions.liveId, { type: 'delta', channel: 'response', content: 'Streaming smoothly on mobile.' });
      await page.locator('[data-role="live"]').waitFor({ state: 'visible', timeout: TIMEOUT_MS });
      const approvalPromise = server.fixture.requestApproval(server.sessions.liveId, {
        toolName: 'write_file',
        callId: `call_mobile_${engine}`,
        input: { file_path: 'notes.txt', content: 'verified' },
      });
      await page.locator('[data-role="cards"] [data-action="allow-once"]').waitFor({ state: 'visible', timeout: TIMEOUT_MS });
      assertLayoutInvariants(await readLayoutMetrics(page), `${tag}: running-approval`);
      await saveShot(page, shotDir, `${engine}-05-running-approval-slate.png`, captureState);
      await page.locator('[data-role="cards"] [data-action="allow-once"]').click();
      assert.equal(await approvalPromise, true, `${tag}: Allow once resolved true on backend`);

      server.fixture.backend.sessionStore.appendMessage(server.sessions.liveId, {
        id: `asst_mobile_${engine}`,
        role: 'assistant',
        content: 'Streaming smoothly on mobile.',
        timestamp: new Date().toISOString(),
      });
      server.fixture.settle(server.sessions.liveId, server.fixture.streamOf(server.sessions.liveId), 'complete');
      await page.locator('[data-action="mic"]').waitFor({ state: 'visible', timeout: TIMEOUT_MS });
    }

    // 8. Search, the project's files and a tapped alert, on every phone size.
    const checkScreen = async (label, shot) => {
      assertLayoutInvariants(await readLayoutMetrics(page), `${tag}: ${label}`);
      await saveShot(page, shotDir, `${engine}-${shot}.png`, captureState);
    };
    if (!profile.splitLayout) {
      await backToChatsIfNeeded(page, profile);
      await runAwayChecks({ page, tag, server, checkScreen });
    }

    // 9. The Team stop, then motion and the phone's own Back (the phone profile only).
    if (profile.name === 'iphone') {
      await backToChatsIfNeeded(page, profile);
      await runTeamChecks({
        page,
        tag,
        checkScreen,
      });
      await runMotionChecks({ page, tag, sessionId: server.sessions.auditId });
    }

    assert.deepEqual(errors, [], `${tag}: unexpected browser errors: ${errors.join('; ')}`);
  } finally {
    await context.close().catch(() => {});
    await server.resetDevices().catch(() => {});
  }
}

async function runMobileSmoke(options = parseCliArgs()) {
  const playwright = require('playwright-core');
  const requestedEngines = options.engine === 'all' ? ['chromium', 'webkit'] : [options.engine];
  const server = await startRemoteMobileServer({ build: options.build });
  const results = [];
  try {
    for (const engine of requestedEngines) {
      let launched;
      try {
        launched = await launchMobileBrowser(playwright, engine);
      } catch (error) {
        if (engine === 'webkit' && options.engine === 'all' && !options.requireWebkit && error.code === 'WEBKIT_MISSING') {
          console.log(`[remote:mobile] SKIP webkit — ${error.message}`);
          continue;
        }
        throw error;
      }
      console.log(`[remote:mobile] Engine: ${launched.label}`);
      try {
        for (const deviceName of options.devices) {
          const profile = DEVICE_PROFILES[deviceName];
          const startedAt = Date.now();
          await runProfileChecks({
            browser: launched.browser,
            engine,
            profile,
            server,
            screenshotsDir: options.screenshotsDir,
          });
          const ms = Date.now() - startedAt;
          results.push({ engine, device: deviceName, ms });
          console.log(`[remote:mobile] PASS ${engine}/${deviceName} (${ms} ms)`);
        }
      } finally {
        await Promise.race([launched.browser.close().catch(() => {}), new Promise((resolve) => { setTimeout(resolve, CLOSE_WAIT_MS); })]);
      }
    }
    if (!results.length) throw new Error('No browser engine ran.');
    if (options.screenshotsDir) {
      console.log(`[remote:mobile] Screenshots saved to ${options.screenshotsDir}`);
    }
    return results;
  } finally {
    await server.dispose();
  }
}

if (require.main === module) {
  runMobileSmoke()
    .then((results) => {
      console.log(`[remote:mobile] ALL PASSED (${results.length} runs)`);
      process.exit(0);
    })
    .catch((error) => {
      console.error(`[remote:mobile] FAILED: ${error && error.stack ? error.stack : error}`);
      process.exit(1);
    });
}

module.exports = {
  IOS_ZOOM_FONT_FLOOR_PX,
  TOUCH_TARGET_MIN_PX,
  assertLayoutInvariants,
  runMobileSmoke,
};
