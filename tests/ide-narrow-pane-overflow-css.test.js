'use strict';

// Squeezing the Workspace editor column by widening the chat dock (or the
// dock itself by narrowing it) must not let content escape its column:
// - the PDF/DOCX/image toolbars wrapped only on a narrow WINDOW, so in a narrow
//   editor column they painted over the chat dock;
// - the user bubble's row list took the ~400px min-content of its nowrap
//   hover-row meta, overflowed the capped article and was clipped on the left.

const assert = require('node:assert/strict');
const test = require('node:test');

const { SHEET_ORDER } = require('../renderer/shared/stylesheet-manifest');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
const { loadRendererApp, waitForUi } = require('./helpers/renderer-shell-harness');

// The cascade plus the IDE document-pane sheets, which the editor host loads on its own, outside the manifest.
const appCascade = () => loadCascade({
  sheets: [...SHEET_ORDER, ...['ide-document-pane', 'ide-pdf-pane', 'ide-docx-pane'].map((name) => `styles/${name}.css`)],
});

test('document panes clip to the editor column', () => {
  const css = appCascade();
  for (const selector of ['.ide-docx-pane', '.ide-image-pane']) {
    assertDeclares(css, selector, { overflow: 'hidden' });
  }
  // The PDF and DOCX panes share one rule (`.ide-pdf-pane, .ide-docx-pane`).
  assert.ok(css.rulesFor('.ide-pdf-pane').some((rule) => rule.selectors.includes('.ide-docx-pane')),
    'the PDF pane shares the clipping rule');
});

test('PDF and DOCX toolbars wrap by pane width, not window width', () => {
  const css = appCascade();
  assertDeclares(css, '.ide-pdf-pane', { container: 'ide-pdf / inline-size' });
  assertDeclares(css, '.ide-pdf-toolbar-row', { 'flex-wrap': 'wrap' });
  assert.ok(css.rulesMatching(/\.ide-pdf/, { at: '@container ide-pdf (max-width: 900px)' }).length > 0,
    'the PDF toolbar answers to the pane container at 900px');
  assert.deepEqual(css.rulesMatching(/\.ide-pdf/, { at: /^@media[^{]*max-width/ }).map((rule) => rule.selector), [],
    'a viewport query misses a dock-squeezed pane');
  assertDeclares(css, '.ide-pdf-note', { 'min-width': '0' });

  assertDeclares(css, '.ide-docx-toolbar', { 'flex-wrap': 'wrap' });
  assertDeclares(css, '.ide-image-meta', { 'min-width': '0' });
});

test('every child of a rendered user article is capped to the article width', async (t) => {
  // The guard is a rule that only lists `.chat-entry.user > .<child>` selectors and only sets max-width: 100%.
  const guards = appCascade().rules.filter((rule) => rule.selectors.every((selector) => /^\.chat-entry\.user > \.[\w-]+$/.test(selector))
    && rule.declarations.length === 1 && rule.declarations[0][0] === 'max-width' && rule.declarations[0][1] === '100%');
  assert.ok(guards.length > 0, 'missing the user-article child max-width guard');
  const guardedClasses = guards.flatMap((rule) => rule.selectors).map((selector) => selector.replace('.chat-entry.user > .', ''));

  const app = await loadRendererApp();
  t.after(async () => {
    await app.dispose();
  });
  const { window } = app;
  const input = window.document.getElementById('chatInput');
  input.value = 'x C4 update check: reply with the single word ok.';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  window.document.getElementById('sendButton').click();
  await waitForUi(window, 30);

  const article = window.document.querySelector('#chatTimeline .chat-entry.user');
  assert.ok(article, 'user article rendered');
  const children = Array.from(article.children);
  assert.ok(children.length > 0);
  for (const child of children) {
    assert.ok(
      guardedClasses.some((name) => child.classList.contains(name)),
      `unguarded user-article child .${Array.from(child.classList).join('.')} can spill left of a narrow transcript`
    );
  }
});
