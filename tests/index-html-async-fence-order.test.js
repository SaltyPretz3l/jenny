const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

/* Contract over index.html: `renderer/shared/async-fence.js` must be
 * loaded before every renderer module whose UMD header captures
 * `root.rendererAsyncFence` at factory time. Deferred scripts execute in
 * document order, so a consumer listed earlier receives `undefined` and every
 * call into the fence throws (2026-09-07: every Mermaid diagram failed to
 * render because renderer-mermaid-utils.js loaded 28 lines too early).
 *
 * The scripts that precede the fence are run, in document order, in one window
 * that has no fence yet; a getter on `rendererAsyncFence` records which script
 * reads it while it loads. A read inside a function that runs later is not a
 * capture, so it is not flagged. */
test('async-fence.js loads before every module that captures rendererAsyncFence at factory time', (t) => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const { document } = new JSDOM(html).window;
  const scripts = [...document.querySelectorAll('script[src]')].map((script) => script.getAttribute('src'));
  const fenceIndex = scripts.indexOf('renderer/shared/async-fence.js');
  assert.ok(fenceIndex >= 0, 'index.html must load renderer/shared/async-fence.js');

  const { window } = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', url: 'http://localhost/' });
  t.after(() => window.close());
  let loading = null;
  const capturedBy = [];
  Object.defineProperty(window, 'rendererAsyncFence', {
    configurable: true,
    get() { capturedBy.push(loading); return undefined; },
  });
  for (const src of scripts.slice(0, fenceIndex).filter((entry) => entry.startsWith('renderer/'))) {
    const file = path.join(root, src);
    if (!fs.existsSync(file)) continue;
    loading = src;
    try {
      window.eval(fs.readFileSync(file, 'utf8'));
    } catch (_error) {
      // A script that needs a later script's global fails to load here, as it would in the app; only its reads of the fence matter.
    }
  }
  assert.deepEqual(capturedBy, [], 'these scripts capture root.rendererAsyncFence before async-fence.js has run');
});
