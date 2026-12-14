/* global document, getComputedStyle */
'use strict';

/* Row 59 checkpoint 2, slice S3: the session rail's layout gate. The REAL rail stylesheet
 * (styles/chat-session-rail.css) and the real rail modules in headless Chromium, on the
 * reading-layout harness (every app script blocked; the rail modules and a fake chatWorkspace
 * bridge injected, the rail hosted in one fixed element as the Chat workbench's Session view hosts it).
 * jsdom cannot run CSS transitions, so this is the contract for the disclosure motion:
 *
 *   a closed section takes no height and its rows cannot take focus; folding and opening run a block-size transition
 *   data arriving after "checking" settles at once, with no height or opacity motion
 *
 * Where the rail sits and how wide it is belongs to the workbench (tests/renderer-chat-workbench.test.js). */

const test = require('node:test');
const assert = require('node:assert/strict');
const { SKIP, frames, mountReadingLayout } = require('./helpers/chat-reading-layout-harness');
const { installRails } = require('./helpers/session-rail-layout');
const { withSharedBrowser, closeSharedBrowser } = require('./helpers/layout-shared-browser');

// One browser serves every cell of the file, each on its own page; it exits with the file.
test.after(closeSharedBrowser);

test('session rail layout: a section disclosure animates height and a collapsed body is out of the tab order', { skip: SKIP, timeout: 120000 }, async () => {
  await withSharedBrowser(async (browser) => {
    const page = await mountReadingLayout(browser, { viewport: { width: 1455, height: 900 }, split: false });
    await installRails(page);
    const read = () => page.evaluate(() => {
      const head = document.querySelector('[data-rail-section="context"]');
      const body = head.parentElement.querySelector('[data-rail-body]');
      const rows = [...body.querySelectorAll('button')];
      return { expanded: head.getAttribute('aria-expanded'), height: body.getBoundingClientRect().height, visibility: getComputedStyle(body).visibility, interpolate: getComputedStyle(body).getPropertyValue('interpolate-size'), focusable: rows.filter((el) => getComputedStyle(el).visibility !== 'hidden').length };
    });
    // Context defaults to collapsed (2026-12-14 spec); opening it is the disclosure under test.
    const collapsed = await read();
    assert.equal(collapsed.expanded, 'false');
    assert.equal(collapsed.height, 0, 'the collapsed default takes no height');
    await page.click('[data-rail-section="context"]');
    // The open state, not a frame of its height transition (a slow runner read 26.7 px mid-way).
    await page.evaluate(() => { document.getAnimations().forEach((anim) => { try { anim.finish(); } catch (_e) { /* infinite */ } }); });
    await frames(page, 3);
    const open = await read();
    assert.equal(open.expanded, 'true');
    assert.ok(open.height > 40, `an open section has its rows' height (${open.height})`);
    assert.ok(open.focusable > 0, 'its Summarize button can take focus');
    await page.click('[data-rail-section="context"]');
    // The height transition is running: sample it half way through.
    const midway = await page.evaluate(() => {
      const body = document.querySelector('[data-rail-section="context"]').parentElement.querySelector('[data-rail-body]');
      const animations = body.getAnimations().filter((anim) => anim.effect && anim.effect.getComputedTiming().endTime > 0);
      animations.forEach((anim) => { anim.pause(); anim.currentTime = anim.effect.getComputedTiming().endTime * 0.5; });
      return { count: animations.length, properties: animations.map((anim) => anim.transitionProperty).filter(Boolean), height: body.getBoundingClientRect().height };
    });
    await page.evaluate(() => { document.getAnimations().forEach((anim) => { try { anim.finish(); } catch (_e) { /* infinite */ } }); });
    await frames(page, 3);
    const closed = await read();
    assert.equal(closed.expanded, 'false');
    assert.equal(closed.height, 0, 'a closed section takes no height');
    assert.equal(closed.visibility, 'hidden', 'its rows cannot take focus');
    assert.equal(closed.focusable, 0);
    assert.ok(midway.count > 0, 'folding runs a transition');
    assert.ok(midway.properties.some((property) => /block-size|height/.test(property)), `the height is what animates (${midway.properties.join(', ')})`);
    assert.ok(midway.height > 0 && midway.height < open.height, `half way the section is between open and closed (${midway.height} of ${open.height})`);
    await page.close();
  });
});

test('session rail layout: checklist steps wrap across lines, the active row is highlighted, and reduced motion stops the breathe', { skip: SKIP, timeout: 120000 }, async () => {
  await withSharedBrowser(async (browser) => {
    const page = await mountReadingLayout(browser, { viewport: { width: 1455, height: 900 }, split: false });
    // Wire the real getChecklist/isStreaming ports so the mounted rail paints the checklist end-to-end
    // (model -> render -> stylesheet), not a synthetic list.
    const steps = [
      { text: 'Load the ledger', state: 'done' },
      { text: 'Compare the quarterly ledger against the plan and chart the foreign-exchange deltas for the review', state: 'now' },
      { text: 'Chart FX', state: 'todo' },
    ];
    await installRails(page, { checklist: steps, streaming: true });
    // Wait for the summary fetch to resolve and the checklist section to appear.
    await page.waitForFunction(() => document.querySelector('[data-section="checklist"]'));
    await frames(page, 3);
    const wrap = await page.evaluate(() => {
      const list = document.querySelector('.session-checklist-list');
      const step = list.querySelector('.session-checklist-step[data-step-state="now"]');
      const rect = step.getBoundingClientRect();
      const styles = getComputedStyle(step);
      const glyph = getComputedStyle(list.querySelector('.checklist-glyph--now'));
      return {
        height: rect.height,
        scrollWidth: step.scrollWidth,
        clientWidth: step.clientWidth,
        background: styles.backgroundColor,
        animation: glyph.animationName,
        streaming: list.getAttribute('data-checklist-streaming'),
      };
    });
    assert.equal(wrap.streaming, 'true', 'the list carries the streaming flag');
    assert.ok(wrap.height > 30, `a long step wraps onto multiple lines (${wrap.height}px)`);
    assert.ok(wrap.scrollWidth <= wrap.clientWidth + 1, 'nothing overflows the row horizontally');
    assert.notEqual(wrap.background, 'rgba(0, 0, 0, 0)', 'the active step carries the soft row highlight');
    assert.equal(wrap.animation, 'tool-call-running-breathe', 'the active glyph breathes while streaming');
    // Reduced motion stops the breathe.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const quiet = await page.evaluate(() => getComputedStyle(document.querySelector('.checklist-glyph--now')).animationName);
    assert.equal(quiet, 'none', 'prefers-reduced-motion suppresses the breathe');
    await page.close();
  });
});

test('session rail layout: data arriving after "checking" settles at once, with no height or opacity motion', { skip: SKIP, timeout: 120000 }, async () => {
  await withSharedBrowser(async (browser) => {
    const page = await mountReadingLayout(browser, { viewport: { width: 1455, height: 900 }, split: false });
    await installRails(page, { summaryDelayMs: 250 });
    assert.equal(await page.evaluate(() => document.querySelector('[data-section="context"]').dataset.state), 'checking', 'the first paint is still checking');
    await page.waitForFunction(() => document.querySelector('[data-section="context"]').dataset.state === 'available');
    const motion = await page.evaluate(() => document.getAnimations()
      .filter((anim) => anim.effect && anim.effect.target && anim.effect.target.closest && anim.effect.target.closest('.session-rail-tray') && anim.transitionProperty)
      .map((anim) => anim.transitionProperty));
    assert.deepEqual(motion, [], 'nothing animates on load or a session switch');
    const open = await page.evaluate(() => ['this_chat', 'context', 'running_now'].map((key) => document.querySelector(`[data-rail-section="${key}"]`).getAttribute('aria-expanded')));
    assert.deepEqual(open, ['true', 'false', 'true'], 'the defaults applied (Context collapsed, 2026-12-14 spec)');
    await page.close();
  });
});
