'use strict';
/* global document */
// Browser globals are referenced strictly inside Playwright `page.evaluate()` callbacks.

// The Team stop in the real built page (run by remote-mobile-smoke.js on a phone profile), against the fake team service:
// the list, a channel, its side thread and back, and the project chat with its approval card, answered once.
// `checkScreen(label, shot)` is the smoke's layout check and picture of what is on screen.

const assert = require('node:assert/strict');

const { settled } = require('./remote-mobile-motion');

const TIMEOUT_MS = 20_000;

const see = (page, selector) => page.locator(selector).first().waitFor({ state: 'visible', timeout: TIMEOUT_MS });
const tap = (page, selector) => page.locator(selector).first().click();

// The approval card sits under the messages, edge to edge with them, and the newest line is in view.
async function assertRoomFrame(page, tag) {
  const frame = await page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const body = document.querySelector('.rp-team__stream .rp-body');
    const card = box('[data-role="approval"]');
    const list = box('[data-role="messages"]');
    return {
      left: card.left - list.left, right: card.right - list.right, below: body.scrollHeight - body.scrollTop - body.clientHeight,
    };
  });
  assert.ok(Math.abs(frame.left) <= 1 && Math.abs(frame.right) <= 1, `${tag}: approval card not in line with the messages (${frame.left}, ${frame.right})`);
  assert.ok(frame.below <= 2, `${tag}: the room did not stay at its newest line (${frame.below}px below)`);
}

async function runTeamChecks({ page, tag, checkScreen }) {
  await tap(page, '[data-action="places"]');
  await tap(page, '[data-stop="team"]');
  await see(page, '[data-role="team-row"]');
  await checkScreen('team-list', '07-team-list');

  await tap(page, '[data-role="team-row"][data-kind="channel"]');
  await see(page, '[data-action="open-thread"]');
  await checkScreen('team-channel', '08-team-channel');

  await tap(page, '[data-action="open-thread"]');
  await see(page, '[data-action="back-to-conversation"]');
  await see(page, '[data-role="messages"] [data-role="msg"]');
  await checkScreen('team-thread', '09-team-thread');
  await tap(page, '[data-action="back-to-conversation"]');
  await see(page, '[data-action="open-thread"]');
  await settled(page);
  await tap(page, '[data-action="back"]:visible');
  await see(page, '[data-role="team-row"]');
  await settled(page);

  await tap(page, '[data-role="team-row"][data-kind="project"]');
  await see(page, '[data-role="approval"] [data-action="allow-once"]');
  await checkScreen('team-project', '10-team-project-approval');
  await assertRoomFrame(page, tag);

  // Answered from the phone: the card says so, then closes.
  const cards = await page.locator('[data-role="approval"]').count();
  await tap(page, '[data-role="approval"] [data-action="allow-once"]:enabled');
  await see(page, '[data-role="receipt"]');
  await page.waitForFunction((before) => document.querySelectorAll('[data-role="approval"]').length === before - 1, cards, { timeout: TIMEOUT_MS });
  await settled(page);

  await tap(page, '[data-action="back"]:visible');
  await see(page, '[data-role="team-row"]');
  await settled(page);
  await tap(page, '.rp-col--list [data-action="back"]');
}

module.exports = { runTeamChecks };
