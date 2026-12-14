// UIUX-004 residual (Wave 2): pane collapse at compact desktop widths that
// W0-F's 640×560 window floor made reachable.
//
// The context panel yields to the artifact rail:
// `.chat-view.artifact-review-mode > .chat-context-panel { display: none }`
// in context-panel.css — pinned here so it can't silently regress.
const test = require('node:test');
const assert = require('node:assert/strict');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('context panel yields whenever the artifact rail is open (priority 1)', () => {
  // The artifact rail and context panel must never fight for the same band.
  assertDeclares(loadCascade(), '.chat-view.artifact-review-mode > .chat-context-panel', { display: 'none' },
    { sheet: 'styles/context-panel.css', at: null });
});

test('compact desktop widths hide the context rail before it crushes the thread', () => {
  const css = loadCascade();
  const compact = { sheet: 'styles/chat-media-queries.css', at: '(max-width: 1040px)' };
  // An expanded sessions panel and context rail must not reduce the chat thread to an unusable sliver.
  assert.ok(css.rulesMatching((rule) => rule.declarations.some(([prop, value]) => prop === '--context-panel-width' && value === '0px'), compact).length > 0,
    'the compact width zeroes --context-panel-width');
  assertDeclares(css, '.chat-view > .chat-context-panel', { display: 'none' }, compact);
});
