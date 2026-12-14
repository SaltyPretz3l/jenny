const assert = require('node:assert/strict');
const test = require('node:test');

const { loadCascade } = require('./helpers/css-cascade');

const THREAD = { sheet: 'styles/chat-thread.css' };

function assertMovedRule(css, { focused, selector }) {
  assert.ok(css.rulesFor(selector, { sheet: focused }).length > 0, `${selector} should live in the focused stylesheet`);
  assert.equal(css.rulesFor(selector, THREAD).length, 0, `${selector} should not remain in chat-thread.css`);
}

test('chat thread split CSS loads immediately after the base thread stylesheet', () => {
  // The cascade order is the boot import order of styles.css, so adjacency here is the import adjacency.
  const imports = loadCascade().sheets;
  const threadIndex = imports.indexOf('styles/chat-thread.css');

  assert.notEqual(threadIndex, -1);
  assert.equal(imports[threadIndex + 1], 'styles/chat-thread-rail.css');
  assert.equal(imports[threadIndex + 2], 'styles/chat-thread-presets.css');
  assert.equal(imports[threadIndex + 3], 'styles/chat-a11y-v2.css');
});

test('chat thread rail selectors live in their focused stylesheet', () => {
  const css = loadCascade();
  const rail = 'styles/chat-thread-rail.css';

  for (const selector of [
    '.chat-thread-toggle',
    '.chat-thread-children',
  ]) {
    assertMovedRule(css, { focused: rail, selector });
  }
  // Row 135: the per-row gutter dot and the root rail line are gone.
  assert.deepEqual(css.rulesMatching(/\.chat-row-node-dot/, { sheet: rail }).map((rule) => rule.selector), []);
  assert.deepEqual(css.rulesMatching(/\.chat-thread-root::before/, { sheet: rail }).map((rule) => rule.selector), []);
});

test('chat thread preset selectors live in their focused stylesheet', () => {
  const css = loadCascade();

  for (const selector of [
    '.chat-view.thread-transition-ready.chat-active .hero-stack',
  ]) {
    assertMovedRule(css, { focused: 'styles/chat-thread-presets.css', selector });
  }
});
