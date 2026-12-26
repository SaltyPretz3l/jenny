'use strict';
/* global document, history */
// Browser globals are referenced strictly inside Playwright `page.evaluate()` callbacks.

// Motion and the phone's own Back, in the real built page (run by remote-mobile-smoke.js on a phone profile): Back closes
// a sheet, then the chat, and the address never changes; Escape closes a sheet; reduced motion opens a screen with no
// column moving; and nothing is left half-closed.

const assert = require('node:assert/strict');

const TIMEOUT_MS = 20_000;

// Waits until every animation that ends has ended and nothing is on its way out. Jenny's sprite does not count: it
// moves on its own beside whatever is open, and some of its forms rest only after a few rounds.
async function settled(page) {
  await page.waitForFunction(() => !document.querySelector('[data-moving], [data-leaving]')
    && document.getAnimations().every((run) => run.playState !== 'running' || run.effect.getTiming().iterations === Infinity
      || run.effect.target?.closest('.rp-sprite')),
  null, { timeout: TIMEOUT_MS });
}

const rowOf = (sessionId) => `[data-session-id="${sessionId}"]`;

async function openSheetFromChat(page) {
  await page.locator('[data-role="field"] [data-action="plus"]').click();
  await page.locator('[data-role="sheet"]').waitFor({ state: 'visible', timeout: TIMEOUT_MS });
}

// The page holds one extra history entry while something is open; Back is only meaningful once it is there.
async function phoneBack(page) {
  await page.waitForFunction(() => Boolean(history.state && history.state.jennyBack), null, { timeout: TIMEOUT_MS });
  await page.goBack();
}

const sheetGone = (page) => page.locator('[data-role="sheet"]').waitFor({ state: 'detached', timeout: TIMEOUT_MS });
const detail = (page, state) => page.locator(`.rp-shell[data-detail="${state}"]`).waitFor({ state: 'attached', timeout: TIMEOUT_MS });

// The columns that are moving right after the tap, read in the same turn as the tap.
function columnsMovingOnClick(page, selector) {
  return page.evaluate((target) => {
    document.querySelector(target).click();
    return document.getAnimations().filter((run) => run.playState === 'running' && run.effect.target?.classList.contains('rp-col')).length;
  }, selector);
}

async function runMotionChecks({ page, tag, sessionId }) {
  const row = rowOf(sessionId);
  await page.locator(row).waitFor({ state: 'visible', timeout: TIMEOUT_MS });
  await settled(page);
  const address = page.url();
  const sameAddress = () => assert.equal(page.url(), address, `${tag}: the address never changes`);

  // Back from a chat returns to the list.
  await page.locator(row).click();
  await detail(page, 'open');
  await settled(page);
  sameAddress();
  await phoneBack(page);
  await detail(page, 'closed');
  await settled(page);
  await page.locator(row).waitFor({ state: 'visible', timeout: TIMEOUT_MS });
  sameAddress();

  // With a sheet open, Back closes the sheet first and the chat second.
  await page.locator(row).click();
  await settled(page);
  await openSheetFromChat(page);
  await phoneBack(page);
  await sheetGone(page);
  await detail(page, 'open');
  sameAddress();
  await phoneBack(page);
  await detail(page, 'closed');
  await settled(page);
  sameAddress();

  // Escape closes a sheet and leaves the chat.
  await page.locator(row).click();
  await settled(page);
  await openSheetFromChat(page);
  await page.keyboard.press('Escape');
  await sheetGone(page);
  await detail(page, 'open');
  await phoneBack(page);
  await detail(page, 'closed');
  await settled(page);

  // A screen slides in; for a person who asked for no motion it is simply there.
  assert.ok(await columnsMovingOnClick(page, row) > 0, `${tag}: a screen slides in`);
  await settled(page);
  await page.locator('[data-action="back"]:visible').click();
  await settled(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    assert.equal(await columnsMovingOnClick(page, row), 0, `${tag}: reduced motion opens a screen with no column moving`);
    await detail(page, 'open');
    await page.locator('[data-action="back"]:visible').click();
    await detail(page, 'closed');
  } finally {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  }

  // Nothing is left half-closed.
  await settled(page);
  assert.equal(await page.locator('[data-leaving], [data-moving], [data-role="sheet"]').count(), 0, `${tag}: a closed thing left something behind`);
}

module.exports = { runMotionChecks, settled };
