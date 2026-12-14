const test = require('node:test');
const assert = require('node:assert/strict');

const { loadRendererApp } = require('./helpers/renderer-shell-harness');

// renderer/app.js builds its compositions before its const appendClientLog exists, so a callback that hands over the bare
// binding reads it too early and the startup guard catches a ReferenceError. The real app.js boots in the harness' JSDOM
// here; a failed bootstrap is reported and puts the startup overlay into its error state.
test('renderer app boots without a bootstrap callback reading the later appendClientLog binding', async (t) => {
  const reported = [];
  const app = await loadRendererApp({ shell: { diagnostics: { reportRendererError: (payload) => { reported.push(payload); } } } });
  t.after(() => app.dispose());
  assert.deepEqual(reported.filter((payload) => payload?.source === 'renderer-app-bootstrap').map((payload) => payload.message), []);
  const overlay = app.window.document.getElementById('startupOverlay');
  assert.ok(overlay, 'the startup overlay is part of the page');
  assert.notEqual(overlay.getAttribute('data-state'), 'error');
});
