const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

/* Static contract over the composer Tools panel rules (styles/chat-composer-shell-v2.css). The composer Tools
 * panel opens from the chip's start edge at up to 384 px wide; in a narrow
 * composer (700 px window with the Chats sidebar, a split pane, the IDE dock)
 * that ran past the window edge (2026-11-03 pre-screen: 715 px in a 700 px
 * viewport, "Tool settings" cut off). The composer is a size container, and
 * below the threshold the panel spans the composer instead of the chip. */
const NARROW = '@container composer (max-width: 480px)';

test('the composer box is an inline-size container named composer', () => {
  assertDeclares(loadCascade(), '.composer', { 'container-type': 'inline-size', 'container-name': 'composer' });
});

test('the Tools list shrinks on a short window so the panel stays below the app header', () => {
  // 2026-11-08 pre-screen: at 700 x 818 CSS px with a taller composer, the 440 px
  // list pushed the panel under the header and hid its title and tally.
  assertDeclares(loadCascade(), '.composer-chat-list', {
    'max-height': 'min(56vh, 440px, max(200px, calc(100vh - 500px)))',
  });
});

test('a narrow composer anchors the Tools panel to the composer, not the chip', () => {
  const css = loadCascade();
  // The id selector beats the base `#composerToolToggleSlot { position: relative }`.
  assertDeclares(css, ':is(#composerToolToggleSlot, .composer-toggle-slot)', { position: 'static' }, { at: NARROW });
  assertDeclares(css, '.composer-chat-panel', { 'inset-inline': '0', width: 'auto' }, { at: NARROW });
});
