const assert = require('node:assert/strict');
const test = require('node:test');

const { loadCascade } = require('./helpers/css-cascade');

test('fullscreen Mermaid viewport and toolbar retain their base styling', () => {
  const css = loadCascade();
  const firstRule = (selector) => css.rulesFor(selector)[0];
  const overlay = firstRule('.mermaid-fullscreen-overlay');
  assert.ok(overlay, 'missing the fullscreen overlay rule');
  for (const fullscreenSelector of [
    '.mermaid-fullscreen-stage .mermaid-viewport',
    '.mermaid-fullscreen-stage .mermaid-viewport:active',
    '.mermaid-fullscreen-stage .mermaid-viewport svg',
    '.mermaid-fullscreen-shell .mermaid-controls',
    '.mermaid-fullscreen-shell .mermaid-control-btn',
    '.mermaid-fullscreen-shell .mermaid-control-btn:hover',
    '.mermaid-fullscreen-shell .mermaid-zoom-label',
  ]) {
    const rule = firstRule(fullscreenSelector);
    assert.ok(rule, `missing fullscreen base selector: ${fullscreenSelector}`);
    assert.ok(rule.order < overlay.order,
      `${fullscreenSelector} must share the base rule before fullscreen overrides`);
  }
});
