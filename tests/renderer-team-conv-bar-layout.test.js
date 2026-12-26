/* global document, window */
'use strict';

// new-test-file: no existing test lays the Team conversation bar out in a browser; this one drives the real
// stylesheets (index.html and the four team sheets) in headless Chromium through the shared layout harness.

/* Live run 2026-11-25: at about 800 px the Team bar's model pill showed only its status dot. In a narrow bar the
 * Tools chip gives way first (its word hides, its accessible name stays), so the pill keeps a readable name and
 * Send stays inside the box. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { SKIP } = require('./helpers/composer-layout-harness');
const { withSharedBrowser, closeSharedBrowser } = require('./helpers/layout-shared-browser');

test.after(closeSharedBrowser);

const ROOT = path.resolve(__dirname, '..');
const TEAM_SHEETS = require('../renderer/team/renderer-team-tab-gate').VIEW_STYLES.map((href) => path.basename(href));
const MODEL = 'Qwen3.8-27B-Instruct-Q6_K';

async function mountBar(browser, width) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, bypassCSP: true });
  await page.route('**/*', (route) => (/\.m?js(\?|$)/.test(route.request().url()) ? route.abort() : route.continue()));
  await page.goto(pathToFileURL(path.join(ROOT, 'index.html')).href);
  for (const sheet of TEAM_SHEETS) await page.addStyleTag({ url: pathToFileURL(path.join(ROOT, 'styles', sheet)).href });
  for (const file of ['shared/string-utils.js', 'renderer/inventory/chip.js', 'renderer/inventory/action-button.js']) {
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, file), 'utf8') });
  }
  await page.evaluate(({ barWidth, model }) => {
    document.getElementById('startupOverlay')?.remove();
    document.documentElement.dataset.palette = 'darkroom';
    const svg = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h6M3 11.5h1"/></svg>';
    const icon = (label) => window.inventoryActionButton({ plain: true, className: 'team-icon-btn', ariaLabel: label, title: label, trustedHtml: svg });
    const tools = '<span class="team-conv-ctl team-conv-ctl--tools">' + window.inventoryChip({
      id: 'team-tools', label: 'Tools', iconHtml: svg, hasPopup: true, title: 'Tools for this conversation',
      ariaLabel: 'Tools for this conversation: 4 of 4 on', className: 'composer-tools-chip',
    }) + '</span>';
    const pill = '<span class="team-conv-ctl team-conv-ctl--model">' + window.inventoryChip({
      id: 'team-model', label: model, hasPopup: true, className: 'composer-model-pill',
      iconHtml: '<span class="composer-model-pill-dot status-dot status-dot--ok" aria-hidden="true"></span>',
    }) + '</span>';
    const hint = '<span class="team-composer__hint" data-hint="send">Markdown · Enter to send</span>';
    const send = window.inventoryActionButton({ label: 'Send', variant: 'primary', size: 'sm', dataset: { 'project-action': 'send' } });
    const host = document.createElement('div');
    host.id = 'barHost';
    host.style.cssText = `position:fixed;inset-inline-start:10px;inset-block-start:200px;inline-size:${barWidth}px;display:flex;flex-direction:column`;
    host.innerHTML = '<div class="team-conv team-conv--channel"><div class="team-conv__box"><div class="team-composer-root"><div class="team-composer">'
      + '<div class="team-composer__field"><textarea class="team-composer__input"></textarea></div>'
      + '<div class="team-composer__bar"><div data-conv-box="left">' + icon('Code block') + icon('Insert a project file') + icon('Attach files') + icon('Dictate')
      + tools + hint + pill + '</div><div data-conv-box="bar">' + send + '</div></div></div></div></div></div>';
    document.body.appendChild(host);
  }, { barWidth: width, model: MODEL });
  return page;
}

const measureBar = (page) => page.evaluate(() => {
  const box = (selector) => {
    const rect = document.querySelector(`#barHost ${selector}`).getBoundingClientRect();
    return { left: rect.left, right: rect.right, width: rect.width };
  };
  const word = document.querySelector('#barHost .composer-tools-chip .inv-chip-label');
  return {
    shell: box('.team-composer'),
    label: box('.composer-model-pill .inv-chip-label'),
    send: box('[data-project-action="send"]'),
    toolsWord: word.getBoundingClientRect().width,
    toolsName: document.querySelector('#barHost .composer-tools-chip').getAttribute('aria-label'),
  };
});

for (const width of [300, 360, 420]) {
  test(`a ${width}px Team bar keeps a readable model name and Send inside the box`, { skip: SKIP }, async () => {
    await withSharedBrowser(async (browser) => {
      const m = await measureBar(await mountBar(browser, width));
      assert.ok(m.label.width >= 30, `the model name is ${m.label.width}px wide`);
      assert.ok(m.send.right <= m.shell.right + 0.5, `Send ends at ${m.send.right}, the box at ${m.shell.right}`);
      if (width <= 360) assert.equal(m.toolsWord, 0, 'the Tools word gives way first');
      assert.ok(m.toolsName, 'the Tools chip keeps its accessible name');
    });
  });
}

for (const width of [540, 700]) {
  test(`a ${width}px Team bar changes nothing: the Tools chip still shows its word`, { skip: SKIP }, async () => {
    await withSharedBrowser(async (browser) => {
      const m = await measureBar(await mountBar(browser, width));
      assert.ok(m.toolsWord > 0, 'the Tools word shows');
      // Row 240 C7 caps the model pill label at 18ch (~144 px), leaving room for the shortcut hint and actions.
      assert.ok(m.label.width >= 120, `the model name is ${m.label.width}px wide`);
      assert.ok(m.send.right <= m.shell.right + 0.5);
    });
  });
}

/* Row 223 gate run 2026-12-08 (P2-1): the side column's drag edge sat at the window's right edge, not on the border
 * between the chat and the column, so a pointer could not take it. */
for (const [label, sideWidth] of [['the default width', ''], ['a width the member set', '--team-side-w:300px;']]) {
  test(`the side column's drag edge sits on the border between the chat and the column (${label})`, { skip: SKIP }, async () => {
    await withSharedBrowser(async (browser) => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 800 }, bypassCSP: true });
      await page.route('**/*', (route) => (/\.m?js(\?|$)/.test(route.request().url()) ? route.abort() : route.continue()));
      await page.goto(pathToFileURL(path.join(ROOT, 'index.html')).href);
      for (const sheet of TEAM_SHEETS) await page.addStyleTag({ url: pathToFileURL(path.join(ROOT, 'styles', sheet)).href });
      const m = await page.evaluate((style) => {
        document.getElementById('startupOverlay')?.remove();
        const host = document.createElement('div');
        host.id = 'gripHost';
        host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;' + style;
        host.innerHTML = '<div class="team-conv team-conv--channel" data-work><div class="team-conv__stage"></div>'
          + '<div class="team-turn-pop-host"><div class="team-turn-pop"></div></div>'
          + '<div class="team-rail-grip" role="separator" data-side="end"></div></div>';
        document.body.appendChild(host);
        for (const running of document.getAnimations()) running.finish(); // the column slides in (row 271): measure it at rest
        const grip = document.querySelector('#gripHost .team-rail-grip').getBoundingClientRect();
        const column = document.querySelector('#gripHost .team-turn-pop-host').getBoundingClientRect();
        return { gripLeft: grip.left, gripRight: grip.right, columnLeft: column.left, columnWidth: column.width, view: window.innerWidth };
      }, sideWidth);
      assert.ok(m.columnWidth > 200 && m.columnWidth < m.view / 2, `the column is ${m.columnWidth}px wide`);
      assert.ok(m.gripLeft <= m.columnLeft && m.gripRight >= m.columnLeft, `the edge spans ${m.gripLeft}-${m.gripRight}, the border is at ${m.columnLeft}`);
    });
  });
}

/* Team chat and channel timelines align message text flush with the composer while hanging avatars outside in the left rail (matching Jenny personal). */
async function measureTimeline(browser, { width = 1455, chatWidth = 'standard', density = '', dir = 'ltr', kind = 'channel' }) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, bypassCSP: true });
  await page.route('**/*', (route) => (/\.m?js(\?|$)/.test(route.request().url()) ? route.abort() : route.continue()));
  await page.goto(pathToFileURL(path.join(ROOT, 'index.html')).href);
  for (const sheet of TEAM_SHEETS) await page.addStyleTag({ url: pathToFileURL(path.join(ROOT, 'styles', sheet)).href });
  const m = await page.evaluate(({ chatWidth: cw, density: d, dir: direction, kind: k }) => {
    document.getElementById('startupOverlay')?.remove();
    document.documentElement.dataset.palette = 'slate';
    document.documentElement.dataset.chatWidth = cw;
    if (d) document.documentElement.dataset.teamDensity = d;
    document.documentElement.dir = direction;
    const msg = '<div class="team-day" role="separator">Dec 15, 2026</div>'
      + '<div class="team-msg" data-first="true" data-asked-jenny="true"><span class="team-avatar" data-color="indigo">B</span>'
      + '<div class="team-msg__body"><div class="team-msg__meta"><span class="team-msg__author">Brendan</span><time class="team-msg__time">15:00</time></div>'
      + '<div class="team-msg__text chat-bubble-markdown"><p>Aligned with the composer.</p></div></div></div>';
    const composer = '<div class="team-composer-root"><div class="team-typing"></div><div class="team-composer">'
      + '<div class="team-composer__field"><textarea class="team-composer__input" rows="1"></textarea></div>'
      + '<div class="team-composer__bar"><div class="team-composer__left-group"></div><div class="team-composer__right-group"></div></div></div>'
      + '<div class="team-composer__meta-foot"><span class="team-composer__foot-rule">Enter sends</span></div></div>';
    if (k === 'board') {
      document.body.innerHTML = '<div style="position:fixed;inset:0;width:360px;height:100vh;display:flex;flex-direction:column;">'
        + '<div class="team-conv team-conv--channel" data-board="true"><div class="team-conv__stage"><div class="team-conv__scroll team-scroll">'
        + '<div data-conv-region="log">' + msg + '</div><div data-conv-region="live"></div></div></div><div class="team-conv__box">' + composer + '</div></div></div>';
    } else if (k === 'project-side') {
      document.body.innerHTML = '<div class="team-view active-view" style="position:fixed;inset:0;height:100vh;"><div class="team-shell" data-screen="channel">'
        + '<nav class="team-panel"></nav><div class="team-main team-main--chat"><div class="team-project-root">'
        + '<div class="team-conv team-conv--channel" data-board="false" data-work><div class="team-head"></div><div class="team-conv__stage">'
        + '<div class="team-conv__scroll team-scroll"><div data-conv-region="log">' + msg + '</div>'
        + '<div data-conv-region="live"><div class="team-conv__receipts"><div class="tool-approval-block">Allowed</div></div></div></div></div>'
        + '<div class="team-conv__box">' + composer + '</div>'
        + '<div class="team-turn-pop-host"><div class="team-col-thread"><div class="team-scroll team-col-thread__scroll">'
        + '<div class="team-msg" data-first="true"><span class="team-avatar">A</span><div class="team-msg__body"><div class="team-msg__text"><p>Reply</p></div></div></div>'
        + '</div></div></div></div></div></div></div></div>';
    } else {
      document.body.innerHTML = '<div class="team-view active-view" style="position:fixed;inset:0;height:100vh;"><div class="team-shell" data-screen="channel">'
        + '<nav class="team-panel"></nav><div class="team-main team-main--chat"><div class="team-head"></div>'
        + '<div class="team-timeline"><div class="team-scroll">' + msg + '<div class="team-pruned">Pruned</div></div></div>'
        + composer + '</div></div></div>';
    }
    const box = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
    const scroller = document.querySelector('.team-conv__scroll, .team-timeline > .team-scroll');
    return {
      overflowX: scroller.scrollWidth - scroller.clientWidth,
      scrollLeft: scroller.getBoundingClientRect().left,
      scrollRight: scroller.getBoundingClientRect().right,
      composer: box('.team-composer'),
      body: box('.team-msg .team-msg__body'),
      avatar: box('.team-msg .team-avatar'),
      day: box('.team-day'),
      pruned: box('.team-pruned'),
      receipts: box('.team-conv__receipts'),
      foot: box('.team-composer__meta-foot'),
      sideAvatar: box('.team-col-thread .team-avatar'),
      sideBody: box('.team-col-thread .team-msg__body'),
    };
  }, { chatWidth, density, dir, kind });
  await page.close();
  return m;
}

for (const [label, opts] of [
  ['channel standard 1455px', { width: 1455, chatWidth: 'standard', kind: 'channel' }],
  ['channel narrow-width mode 1455px', { width: 1455, chatWidth: 'narrow', kind: 'channel' }],
  ['channel wide mode 1455px', { width: 1455, chatWidth: 'full', kind: 'channel' }],
  ['channel narrow window 640px', { width: 640, chatWidth: 'standard', kind: 'channel' }],
  ['Project Chat with side thread open', { width: 1455, chatWidth: 'standard', kind: 'project-side' }],
]) {
  test(`outside sprite rail aligns message text with the composer (${label})`, { skip: SKIP }, async () => {
    await withSharedBrowser(async (browser) => {
      const m = await measureTimeline(browser, opts);
      assert.equal(m.overflowX, 0, 'no horizontal scroll');
      assert.ok(Math.abs(m.body.left - m.composer.left) <= 0.5, `body ${m.body.left} vs composer ${m.composer.left}`);
      assert.ok(Math.abs(m.body.right - m.composer.right) <= 0.5, `body right ${m.body.right} vs composer ${m.composer.right}`);
      assert.ok(Math.abs(m.day.left - m.composer.left) <= 0.5, 'day divider aligns with composer');
      assert.ok(Math.abs(m.foot.left - m.composer.left) <= 0.5, 'composer footer aligns with composer');
      assert.ok(m.avatar.right <= m.composer.left - 10, `avatar (${m.avatar.right}) sits outside composer (${m.composer.left})`);
      assert.ok(m.avatar.left >= m.scrollLeft + 10, `avatar (${m.avatar.left}) is not clipped by scroller (${m.scrollLeft})`);
      if (m.pruned) assert.ok(Math.abs(m.pruned.left - m.composer.left) <= 0.5, 'pruned note aligns with text');
      if (m.receipts) assert.ok(Math.abs(m.receipts.left - m.composer.left) <= 0.5, 'receipts align with text');
      if (m.sideAvatar) assert.ok(m.sideAvatar.right < m.sideBody.left, 'side thread keeps avatars inline');
    });
  });
}

test('outside sprite rail mirrors cleanly in RTL and aligns text in compact density', { skip: SKIP }, async () => {
  await withSharedBrowser(async (browser) => {
    const rtl = await measureTimeline(browser, { width: 1455, chatWidth: 'standard', dir: 'rtl', kind: 'channel' });
    assert.equal(rtl.overflowX, 0);
    assert.ok(Math.abs(rtl.body.right - rtl.composer.right) <= 0.5, 'RTL text aligns with composer start');
    assert.ok(rtl.avatar.left >= rtl.composer.right + 10, 'RTL avatar sits outside inline-start (right)');
    const compact = await measureTimeline(browser, { width: 1455, chatWidth: 'standard', density: 'compact', kind: 'channel' });
    assert.equal(compact.overflowX, 0);
    assert.ok(Math.abs(compact.body.left - compact.composer.left) <= 0.5, 'compact text aligns with composer');
    assert.equal(compact.avatar.width, 0, 'compact hides avatars');
  });
});

test('narrow panes (<= 520px) and Board columns keep avatars inline with no overflow', { skip: SKIP }, async () => {
  await withSharedBrowser(async (browser) => {
    for (const opts of [{ width: 420, kind: 'channel' }, { width: 1455, kind: 'board' }]) {
      const m = await measureTimeline(browser, opts);
      assert.equal(m.overflowX, 0);
      assert.ok(m.avatar.left >= m.composer.left, `avatar (${m.avatar.left}) stays inside composer (${m.composer.left})`);
      assert.ok(m.avatar.right < m.body.left, 'avatar sits inline before text');
    }
  });
});
