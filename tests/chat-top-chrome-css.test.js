const assert = require('node:assert/strict');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const RAIL = { sheet: 'styles/workspace-rail.css' };
const CHATS = { sheet: 'styles/chats-panel.css' };

// True when some rule for a selector matching `pattern` has a declaration whose value reads `token`.
const usesToken = (css, pattern, token, options) => css.rulesMatching(pattern, options)
  .some((rule) => rule.declarations.some(([, value]) => value.includes(token)));

// These are presentation contracts that only exist in the cascade: jsdom parses
// the DOM but never applies author stylesheets, so the only place to assert them
// is the parsed stylesheet.

test('the session tab band collapses below two open tabs', () => {
  const css = loadCascade();

  // The band must be removed from layout, not just emptied.
  for (const count of ['0', '1']) {
    assertDeclares(css, `.workspace-rail-shell[data-tab-count="${count}"]`, { display: 'none' }, RAIL);
  }
});

// `.workspace-rail-shell:empty` cannot carry this on its own: renderRail()
// builds the scroll arrows, the rail, and the + button unconditionally on its
// first call, so the shell stops being :empty the moment the chat view paints.
test('the :empty rule is kept but is not the only collapse condition', () => {
  const css = loadCascade();
  assert.ok(css.rulesFor('.workspace-rail-shell:empty', RAIL).length > 0, ':empty still covers the pre-first-render state');
  assert.ok(css.rulesMatching(/\[data-tab-count="0"\]/, RAIL).length > 0, 'the tab-count rule is what collapses the band after render');
});

// The + button is a sibling of .workspace-rail (it is not a tab, so it stays out
// of the role="tablist"). A stretching rail would therefore shove it to the far
// right of the window; shrink-wrapping the rail parks it after the last tab.
test('the rail shrink-wraps its tabs so the + button trails the last tab', () => {
  const css = loadCascade();

  assert.ok(css.rulesFor('.workspace-rail', RAIL).length > 0, '.workspace-rail rule should exist');
  assert.equal(css.values('.workspace-rail', 'flex', RAIL).includes('1'), false, '.workspace-rail must not stretch to fill the band');
  assertDeclares(css, '.workspace-rail', { flex: '0 1 auto' }, RAIL); // shrink-wraps its tabs
});

test('the shell owns the band paint and drag region once the rail shrink-wraps', () => {
  assertDeclares(loadCascade(), '.workspace-rail-shell', {
    background: /\S/, // the shell must paint the band across its full width
    'border-bottom': /\S/, // the shell must carry the band divider
    '-webkit-app-region': 'drag', // the leftover strip stays a window-drag area
  }, RAIL);
});

test('the chats overflow trigger rests hidden but stays focusable', () => {
  const css = loadCascade();

  assertDeclares(css, '.chats-tool-button', { opacity: '0' }, CHATS); // the trigger rests invisible
  // display:none / visibility:hidden would drop it out of the tab order and the
  // accessibility tree; opacity keeps it reachable by keyboard.
  assert.equal(css.values('.chats-tool-button', 'display', CHATS).includes('none'), false, 'must not be removed from layout');
  assert.equal(css.values('.chats-tool-button', 'visibility', CHATS).includes('hidden'), false, 'must not be removed from the a11y tree');
});

test('the chats overflow trigger reveals on hover, focus, and while its menu is open', () => {
  const css = loadCascade();
  const [rule] = css.rulesFor('.chats-tool-button[data-menu-open]', CHATS);

  assert.ok(rule, 'a combined reveal rule should exist');
  for (const selector of ['.view-panel:hover .chats-tool-button', '.chats-tool-button:focus-visible']) {
    assert.ok(rule.selectors.includes(selector), `${selector} shares the reveal rule`);
  }
  assertDeclares(css, '.chats-tool-button[data-menu-open]', { opacity: '1' }, CHATS); // all three states must paint the trigger
});

// ---- Chat tab rail (shell-chrome area 2) ----

test('a tab keeps a 134px minimum so about 14 characters of title survive (real-app gate C2)', () => {
  assertDeclares(loadCascade(), '.workspace-rail-tab', { 'min-width': '134px', 'max-width': '220px' }, RAIL);
});

test('the rail state dot shares the sidebar state tokens', () => {
  const css = loadCascade();
  assert.ok(css.rulesFor('.workspace-rail-state-dot', RAIL).length > 0);
  assert.ok(usesToken(css, /\[data-session-dominant-state="streaming"\].*\.workspace-rail-state-dot$/, 'var(--sidebar-state-streaming-color)', RAIL));
  assert.ok(usesToken(css, /\[data-session-dominant-state="approval"\].*\.workspace-rail-state-dot$/, 'var(--sidebar-state-approval-color)', RAIL));
  assert.equal(css.rulesMatching(/\.workspace-rail-indicator/, RAIL).length, 0, 'the state word is retired from the tab');
});

test('the rail fades the clipped edge when tabs overflow', () => {
  const css = loadCascade();
  for (const selector of [
    '.workspace-rail[data-overflow-start]',
    '.workspace-rail[data-overflow-end]',
    '.workspace-rail[data-overflow-start][data-overflow-end]',
  ]) {
    // each overflow edge combination needs a mask rule
    assertDeclares(css, selector, { 'mask-image': /^linear-gradient/ }, RAIL);
  }
});

test('the rail glyph buttons use a role type token', () => {
  const css = loadCascade();
  const mentionsSmallToken = css.rules.filter((rule) => rule.sheet === RAIL.sheet
    && rule.declarations.some(([prop, value]) => /--font-size-sm\b/.test(`${prop}: ${value}`)));
  assert.deepEqual(mentionsSmallToken.map((rule) => rule.selector), []);
});

test('a chat open as a tab no longer paints a ring in the sidebar dot column', () => {
  const css = loadCascade();
  const ring = css.rulesMatching((rule) => rule.selectors.some((selector) => /\[data-session-dominant-state="open"\]/.test(selector) && /\.session-row__dot/.test(selector))
    && rule.declarations.some(([prop]) => prop === 'box-shadow'), CHATS);
  assert.deepEqual(ring.map((rule) => rule.selector), [], 'the open ring is retired: the dot column only carries attention states');
  assert.equal(css.rulesMatching(/data-session-tab-open/, CHATS).length, 0, 'the open mark is the dominant state, not a second attribute');
  // Working is a pulsing grey shared by the rail and the sidebar.
  assert.ok(css.rules.some((rule) => rule.sheet === 'styles/foundation.css'
    && rule.declarations.some(([prop, value]) => prop === '--sidebar-state-streaming-color' && value === 'var(--text-muted)')),
  'working is a pulsing grey shared by the rail and the sidebar');
});

test('the chat pane\'s first tab starts on the pane edge, with no start padding between it and the sidebar divider', () => {
  // 2026-12-14: the row's 4px and the rail's 2px start padding left a 6px strip between the Chats sidebar and the first tab.
  const css = loadCascade();
  const bench = { sheet: 'styles/chat-workbench.css' };
  assertDeclares(css, 'html[data-chat-workbench="on"] .chat-view > .chat-pane > .chat-timeline-utility-cluster:has(> .chat-pane-tabs:not([hidden]))',
    { 'padding-inline-start': '0' }, bench);
  assertDeclares(css, 'html[data-chat-workbench="on"] .chat-view > .chat-pane > .chat-timeline-utility-cluster > .chat-pane-tabs > .workspace-rail',
    { 'padding-inline-start': '0' }, bench);
});

test('in Chat the Chats panel header row is hidden, so search sits right under the Chats tab', () => {
  // 2026-12-14: the row kept only an invisible overflow button and left a 44px strip under the tab;
  // its action moved to the Chats tab's More menu (tests/renderer-chat-workbench.test.js).
  const css = loadCascade();
  const bench = { sheet: 'styles/chat-workbench.css' };
  assertDeclares(css, '.chat-workbench [data-wb-view="chats"] .sidebar-header', { display: 'none' }, bench);
  assertDeclares(css, '.chat-workbench [data-wb-view="chats"] .sidebar-top', { 'padding-block-start': 'var(--space-6)' }, bench);
});
