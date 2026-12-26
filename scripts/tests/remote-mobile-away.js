'use strict';
/* global document, window */
// Browser globals are referenced strictly inside Playwright `page.evaluate()` callbacks.

// Search, a tapped alert and the project's files in the real built page (run by remote-mobile-smoke.js), against the real
// PC side over a real folder with a real commit. `checkScreen(label, shot)` is the smoke's layout check and picture.

const assert = require('node:assert/strict');

const { settled } = require('./remote-mobile-motion');

const TIMEOUT_MS = 20_000;
const MIN_TARGET_PX = 43.5;

const see = (page, selector) => page.locator(selector).first().waitFor({ state: 'visible', timeout: TIMEOUT_MS });
const tap = (page, selector) => page.locator(selector).first().click();

// Everything that can be tapped is tall enough for a finger, and no row runs past the edge.
async function assertTargets(page, tag, scope) {
  const small = await page.evaluate(({ root, min }) => [...document.querySelectorAll(`${root} button:not([hidden]), ${root} input`)]
    .map((node) => ({ box: node.getBoundingClientRect(), what: node.textContent.trim().slice(0, 40) || node.getAttribute('aria-label') || node.className }))
    .filter(({ box }) => box.width > 0 && box.height > 0 && box.height < min)
    .map(({ box, what }) => `${what} (${Math.round(box.height)}px)`), { root: scope, min: MIN_TARGET_PX });
  assert.deepEqual(small, [], `${tag}: too small to tap`);
  const wide = await page.evaluate((root) => [...document.querySelectorAll(`${root} .rp-row`)]
    .filter((node) => node.getBoundingClientRect().right > window.innerWidth + 1).length, scope);
  assert.equal(wide, 0, `${tag}: rows run past the edge`);
}

async function runSearchChecks({ page, tag, server, checkScreen }) {
  const input = page.locator('.rp-search input').first();
  await tap(page, '[data-action="open-search"]');
  assert.equal(await input.evaluate((node) => node === document.activeElement), true, `${tag}: the tap puts the cursor in the field`);
  await see(page, '[data-role="search-hint"]');
  await input.fill('lent');
  await see(page, '[data-role="hits-messages"] .rp-row');
  assert.match(await page.locator('[data-role="hits-messages"] .rp-row').first().textContent(), /Pantry project/, `${tag}: the title is read from the chat`);
  assert.equal(await page.locator('[data-role="hits-messages"] mark').first().textContent(), 'Lent', `${tag}: the match is marked`);
  await assertTargets(page, `${tag}: search`, '.rp-col--list');
  await checkScreen('search', '11-search');
  await tap(page, '[data-role="hits-messages"] .rp-row');
  await see(page, `[data-msg-id="seed_${server.sessions.projectId}_1"]`);
  await settled(page);
  await tap(page, '[data-action="back"]:visible');
  await see(page, '[data-role="hits-messages"] .rp-row');
  assert.equal(await input.inputValue(), 'lent', `${tag}: Back keeps what was typed`);
  await settled(page);
  await tap(page, '[data-action="search-cancel"]');
  await see(page, '[data-role="chat-list"] .rp-row');
}

async function runFilesChecks({ page, tag, server, checkScreen }) {
  await page.locator(`[data-role="chat-list"] [data-session-id="${server.sessions.projectId}"]`).click();
  await see(page, '[data-action="open-changes"] .rp-count');
  await settled(page);
  await checkScreen('project-chat', '12-project-chat');
  await tap(page, '[data-action="open-changes"]');
  await see(page, '[data-change-path="src/shelf.js"]');
  await see(page, '[data-role="outside-list"] [data-change-path="build.log"]');
  await settled(page);
  await assertTargets(page, `${tag}: changes`, '.rp-col--detail');
  await checkScreen('changes', '13-changes');

  await tap(page, '[data-change-path="src/shelf.js"]');
  await see(page, '[data-role="change-since"]');
  assert.match(await page.locator('[data-role="diff"]').first().textContent(), /lentils/, `${tag}: the change shows the new line`);
  await settled(page);
  await checkScreen('change', '14-change');
  await tap(page, '[data-action="open-file"]');
  await see(page, '[data-role="file-text"]');
  await settled(page);
  await checkScreen('file', '15-file');
  await tap(page, '[data-action="back"]:visible');
  await see(page, '[data-change-path="src/shelf.js"]');
  await settled(page);

  await tap(page, '[data-inv-segmented="rp-files"] [data-value="all"]');
  await see(page, '[data-file-path=".env"][aria-disabled="true"]');
  await assertTargets(page, `${tag}: folders`, '.rp-col--detail');
  await checkScreen('folders', '16-folders');
  // A closed row takes the tap and does nothing.
  await page.locator('[data-file-path=".env"]').click({ force: true });
  for (const folder of ['src', 'src/a-folder-with-a-long-name', 'src/a-folder-with-a-long-name/another-one-inside-it']) await tap(page, `[data-file-path="${folder}"]`);
  await see(page, '[data-file-path$="notes.txt"]');
  await settled(page);
  const cut = await page.locator('.rp-crumbs').evaluate((node) => node.lastElementChild.getBoundingClientRect().right - node.getBoundingClientRect().right);
  assert.ok(cut <= 1, `${tag}: a long trail ends with the folder on screen, not ${cut}px past the edge`);
  await checkScreen('deep-folder', '17-deep-folder');
  await tap(page, '[data-file-path$="notes.txt"]');
  await see(page, '[data-role="file-text"]');
  await settled(page);
  await checkScreen('long-line', '18-long-line');
  await tap(page, '[data-action="back"]:visible');
  await see(page, '[data-file-path$="notes.txt"]');
  await settled(page);
  await tap(page, '[data-action="back"]:visible');
  await see(page, '[data-action="open-changes"]');
  await settled(page);
  await tap(page, '[data-action="back"]:visible');
  await see(page, '[data-role="chat-list"] .rp-row');
  await settled(page);
}

// Asked for once, by a tapped alert, and answered 404: the only refusal a run may see.
const GONE_CHAT = 'sess_not_here';

// A tap that opened the page: the address is cleared and the chat is on screen.
async function runAlertChecks({ page, tag, server }) {
  await page.evaluate((id) => { window.location.hash = `#alert=run_finished:${id}`; }, server.sessions.projectId);
  await see(page, `[data-msg-id="seed_${server.sessions.projectId}_1"]`);
  assert.equal(new URL(page.url()).hash, '', `${tag}: the alert is taken out of the address`);
  await settled(page);
  await tap(page, '[data-action="back"]:visible');
  await see(page, '[data-role="chat-list"] .rp-row');
  await settled(page);
  await page.evaluate((id) => { window.location.hash = `#alert=run_finished:${id}`; }, GONE_CHAT);
  await see(page, '[data-role="toast"]');
  await settled(page);
}

async function runAwayChecks(options) {
  await runSearchChecks(options);
  await runFilesChecks(options);
  await runAlertChecks(options);
}

module.exports = { GONE_CHAT, runAwayChecks };
