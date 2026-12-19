const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const presentation = require('../scripts/demo/demo-presentation');

test('the overlay script installs the cursor, caption, and crossfade API into a page', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true, runScripts: 'outside-only' });
  const context = dom.getInternalVMContext();
  const installed = vm.runInContext(presentation.OVERLAY_INSTALL_SCRIPT, context);
  assert.equal(installed, true);
  const api = dom.window.__demoPresentation;
  for (const name of ['show', 'moveTo', 'press', 'setCaption', 'setCleanMode', 'setCrossfade', 'position']) {
    assert.equal(typeof api[name], 'function', `${name} is exposed`);
  }
  assert.ok(dom.window.document.getElementById('demoCursor'), 'cursor element mounted');
  assert.ok(dom.window.document.getElementById('demoCaption'), 'caption element mounted');

  api.setCaption('Palette · Midnight');
  const caption = dom.window.document.getElementById('demoCaption');
  assert.equal(caption.textContent, 'Palette · Midnight');
  assert.ok(caption.classList.contains('demo-caption-visible'));
  api.setCleanMode(true);
  assert.ok(!caption.classList.contains('demo-caption-visible'));
  api.setCaption('Ignored under clean mode');
  assert.ok(!caption.classList.contains('demo-caption-visible'));
  api.setCleanMode(false);
  api.setCaption('');
  assert.ok(!caption.classList.contains('demo-caption-visible'));

  api.setCrossfade(true);
  assert.ok(dom.window.document.documentElement.classList.contains(presentation.CROSSFADE_CLASS));
  api.setCrossfade(false);
  assert.ok(!dom.window.document.documentElement.classList.contains(presentation.CROSSFADE_CLASS));

  assert.equal(vm.runInContext(presentation.OVERLAY_INSTALL_SCRIPT, context), true, 'idempotent');
  assert.equal(dom.window.document.querySelectorAll('#demoCursor').length, 1);
  dom.window.close();
});

test('recordings leave real telemetry and model labels alone', () => {
  assert.doesNotMatch(presentation.OVERLAY_INSTALL_SCRIPT, /metricList|composerModelPill|pinModelLabel|pinMetrics/);
});

test('the demo stylesheet hides exactly the replay-only chrome and defines the crossfade', () => {
  const css = presentation.DEMO_STYLE_CSS;
  for (const selector of presentation.HIDDEN_CHROME_SELECTORS) {
    assert.ok(css.includes(selector), `${selector} is hidden by the demo stylesheet`);
  }
  assert.deepEqual(presentation.HIDDEN_CHROME_SELECTORS, ['#workbenchHealthPillSlot']);
  assert.ok(!css.includes('#composerModelPillSlot'), 'the composer model pill stays visible');
  assert.match(css, /visibility: hidden !important/);
  assert.ok(css.includes(`html.${presentation.CROSSFADE_CLASS}`));
  assert.ok(css.includes(`${presentation.CROSSFADE_MS}ms`));
  assert.doesNotMatch(css, /display:\s*none/, 'hiding must not reflow the layout');
});

test('typingDelays is seeded, jittered around the base, and slower after spaces and punctuation', () => {
  const text = 'What does this project do? Check the README.';
  const first = presentation.typingDelays(text, 40, 7);
  const second = presentation.typingDelays(text, 40, 7);
  assert.deepEqual(first, second, 'same seed, same cadence');
  assert.notDeepEqual(first, presentation.typingDelays(text, 40, 8), 'a different seed changes the cadence');
  assert.equal(first.length, Array.from(text).length);
  const chars = Array.from(text);
  chars.forEach((char, index) => {
    const delay = first[index];
    if (/[,.?!;:]/.test(char)) {
      assert.ok(delay >= 40 * 0.55 + 40 * 2.2 - 1, `punctuation "${char}" gets a long beat (${delay})`);
    } else if (char === ' ') {
      assert.ok(delay >= 40 * 0.55 + 40 * 0.5 - 1 && delay <= 40 * 1.45 + 40 * 0.5 + 1, `space beat ${delay}`);
    } else {
      assert.ok(delay >= 21 && delay <= 59, `letter delay ${delay} stays within 0.55x-1.45x of the base`);
    }
  });
  assert.deepEqual(presentation.typingDelays('', 40, 1), []);
  assert.ok(presentation.typingDelays('ab', 0, 1).every((delay) => delay === 0));
});

test('social preview template embeds real repo assets and supports optional hero screenshots', () => {
  const { SOCIAL_PREVIEW_SIZE, buildSocialPreviewHtml } = require('../scripts/demo/social-preview-template');
  const { parseArgs } = require('../scripts/demo/render-social-preview');

  assert.deepEqual(SOCIAL_PREVIEW_SIZE, { width: 1280, height: 640 });
  const cardsHtml = buildSocialPreviewHtml({ screenshotPath: null });
  assert.match(cardsHtml, /font-family:\s*"Anastasia"/);
  assert.match(cardsHtml, /data:font\/woff2;base64,/);
  assert.match(cardsHtml, /data:image\/png;base64,/);
  assert.match(cardsHtml, /class="feature-stack"/);
  assert.match(cardsHtml, /github\.com\/SaltyPretz3l\/jenny/);

  const shotHtml = buildSocialPreviewHtml({
    screenshotPath: require('node:path').resolve(__dirname, '..', 'build', 'icon.png'),
  });
  assert.match(shotHtml, /class="shot-stage"/);
  assert.doesNotMatch(shotHtml, /class="feature-stack"/);

  const parsed = parseArgs(['--no-screenshot', '--out', 'preview.png']);
  assert.equal(parsed.screenshotPath, null);
  assert.ok(parsed.outPath.endsWith('preview.png'));
});
