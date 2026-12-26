'use strict';

// Coverage for renderer/chat/renderer-chat-codebase-cite-utils.js
// Pure-ish renderer util: builds a JSDOM per test, no full shell/IDE harness,
// no app.dispose (those are only needed for createHarness()-style tests).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const {
  createCodebaseCiteController,
  findCodebaseCitations,
  parseCodebaseCiteHref,
  buildCodebaseCiteHref,
} = require('../renderer/chat/renderer-chat-codebase-cite-utils');
const {
  setOuterHtmlPreservingCodeScroll,
} = require('../renderer/chat/renderer-stream-dom-patch-utils');

// ---------------------------------------------------------------------------
// DOM factory — fresh JSDOM per test
// ---------------------------------------------------------------------------

function buildDom(bodyHtml) {
  const dom = new JSDOM(
    '<!doctype html><html><body>'
      + '<div id="chatView">'
      + '<div id="chatTimeline" role="feed">'
      + (bodyHtml || '')
      + '</div>'
      + '</div>'
      + '</body></html>',
    { url: 'https://jenny.local/chat' }
  );
  return dom;
}

function assistantBubble(innerHtml, status) {
  const st = status || 'complete';
  return '<article class="chat-entry message-shell assistant" data-message-id="m1"'
    + ' data-message-role="assistant" data-message-status="' + st + '">'
    + '<div class="chat-bubble chat-bubble-markdown">' + innerHtml + '</div>'
    + '</article>';
}

function makeController(dom, overrides) {
  const opts = Object.assign({
    document: dom.window.document,
    window: dom.window,
    chatTimeline: dom.window.document.getElementById('chatTimeline'),
    getWorkspaceFs() { return null; },
    isEnabled() { return true; },
    appendClientLog() {},
  }, overrides || {});
  return createCodebaseCiteController(opts);
}

// ---------------------------------------------------------------------------
// findCodebaseCitations — pure
// ---------------------------------------------------------------------------

test('findCodebaseCitations matches path:line with POSIX paths', () => {
  const found = findCodebaseCitations('auth is in services/auth/login.js:42 today');
  assert.equal(found.length, 1);
  assert.equal(found[0].path, 'services/auth/login.js');
  assert.equal(found[0].line, 42);
  assert.equal(found[0].column, null);
});

test('findCodebaseCitations captures optional :column', () => {
  const found = findCodebaseCitations('see renderer/app.js:120:5');
  assert.equal(found.length, 1);
  assert.equal(found[0].path, 'renderer/app.js');
  assert.equal(found[0].line, 120);
  assert.equal(found[0].column, 5);
});

test('findCodebaseCitations finds multiple citations with correct spans', () => {
  const text = 'a.js:1 and dir/b.ts:2';
  const found = findCodebaseCitations(text);
  assert.equal(found.length, 2);
  assert.equal(text.slice(found[0].index, found[0].index + found[0].length), 'a.js:1');
  assert.equal(text.slice(found[1].index, found[1].index + found[1].length), 'dir/b.ts:2');
});

test('findCodebaseCitations ignores bare filenames without a line number', () => {
  assert.deepEqual(findCodebaseCitations('edit your package.json please'), []);
});

test('findCodebaseCitations ignores unknown extensions', () => {
  assert.deepEqual(findCodebaseCitations('grab report.pdf:3'), []);
});

test('findCodebaseCitations rejects parent-escape and absolute paths', () => {
  assert.deepEqual(findCodebaseCitations('../secret.js:1'), []);
  assert.deepEqual(findCodebaseCitations('/etc/app.js:1'), []);
});

test('findCodebaseCitations does not match inside an http(s) URL', () => {
  assert.deepEqual(findCodebaseCitations('open https://cdn.example.com/app.js:80 now'), []);
});

// ---------------------------------------------------------------------------
// parse / build href — pure
// ---------------------------------------------------------------------------

test('buildCodebaseCiteHref + parseCodebaseCiteHref round-trip', () => {
  const href = buildCodebaseCiteHref('services/auth/login.js', 42);
  assert.equal(href, '#codebase:services/auth/login.js:42');
  assert.deepEqual(parseCodebaseCiteHref(href), {
    path: 'services/auth/login.js', line: 42, column: null,
  });
});

test('parseCodebaseCiteHref handles a column and rejects non-codebase hrefs', () => {
  assert.deepEqual(parseCodebaseCiteHref('#codebase:a/b.ts:9:3'), {
    path: 'a/b.ts', line: 9, column: 3,
  });
  assert.equal(parseCodebaseCiteHref('#message:m1'), null);
  assert.equal(parseCodebaseCiteHref('#codebase:a/b.ts'), null);
  assert.equal(parseCodebaseCiteHref('#codebase:../b.ts:1'), null);
  assert.equal(parseCodebaseCiteHref(''), null);
});

// ---------------------------------------------------------------------------
// enhanceBubble — DOM linkification
// ---------------------------------------------------------------------------

test('enhanceBubble wraps a citation in a clickable anchor', () => {
  const dom = buildDom(assistantBubble('Auth lives in services/auth/login.js:42 for now.'));
  const controller = makeController(dom);
  const bubble = dom.window.document.querySelector('.chat-bubble-markdown');
  assert.equal(controller.enhanceBubble(bubble), true);

  const anchor = bubble.querySelector('a.codebase-cite-link');
  assert.ok(anchor, 'expected a cite anchor');
  assert.equal(anchor.getAttribute('href'), '#codebase:services/auth/login.js:42');
  assert.equal(anchor.textContent, 'services/auth/login.js:42');
  // Surrounding prose is preserved.
  assert.ok(bubble.textContent.includes('Auth lives in services/auth/login.js:42 for now.'));
  // Bubble is stamped to prevent reprocessing.
  assert.equal(bubble.getAttribute('data-codebase-cite-enhanced'), '1');
});

test('enhanceBubble skips citations inside <pre> code blocks', () => {
  const dom = buildDom(assistantBubble('<pre><code>const p = "a/b.js:1";</code></pre>'));
  const controller = makeController(dom);
  const bubble = dom.window.document.querySelector('.chat-bubble-markdown');
  controller.enhanceBubble(bubble);
  assert.equal(bubble.querySelector('a.codebase-cite-link'), null);
});

test('enhanceBubble is idempotent (skips already-stamped bubbles)', () => {
  const dom = buildDom(assistantBubble('x a/b.js:1 y'));
  const controller = makeController(dom);
  const bubble = dom.window.document.querySelector('.chat-bubble-markdown');
  controller.enhanceBubble(bubble);
  const firstCount = bubble.querySelectorAll('a.codebase-cite-link').length;
  controller.enhanceBubble(bubble);
  assert.equal(bubble.querySelectorAll('a.codebase-cite-link').length, firstCount);
});

test('enhanceAll skips streaming articles and respects the enable gate', () => {
  const streamingDom = buildDom(assistantBubble('a/b.js:1', 'streaming'));
  const streamingController = makeController(streamingDom);
  assert.equal(streamingController.enhanceAll(), 0);
  assert.equal(streamingDom.window.document.querySelector('a.codebase-cite-link'), null);

  const disabledDom = buildDom(assistantBubble('a/b.js:1'));
  const disabledController = makeController(disabledDom, { isEnabled() { return false; } });
  assert.equal(disabledController.enhanceAll(), 0);
  assert.equal(disabledDom.window.document.querySelector('a.codebase-cite-link'), null);
});

test('R2 mutation enhancement scans only the changed article after initial attach', async (t) => {
  const dom = buildDom(assistantBubble('settled without a citation'));
  const controller = makeController(dom);
  t.after(() => controller.dispose());
  controller.attach();
  const timeline = dom.window.document.getElementById('chatTimeline');
  const originalQuerySelectorAll = timeline.querySelectorAll.bind(timeline);
  timeline.querySelectorAll = function rejectWholeTimelineRescan() {
    throw new Error('unexpected whole-timeline scan');
  };

  const host = dom.window.document.createElement('div');
  host.innerHTML = assistantBubble('new citation renderer/chat/app.js:77');
  timeline.appendChild(host.firstElementChild);
  await new Promise((resolve) => dom.window.setTimeout(resolve, 20));

  timeline.querySelectorAll = originalQuerySelectorAll;
  assert.ok(timeline.querySelector('a.codebase-cite-link'));
});

test('an in-place terminal article morph linkifies a citation skipped while streaming', async (t) => {
  const dom = buildDom(assistantBubble('See renderer/app.js:42', 'streaming'));
  const controller = makeController(dom);
  t.after(() => controller.dispose());
  controller.attach();
  const article = dom.window.document.querySelector('.chat-entry');

  const result = setOuterHtmlPreservingCodeScroll(
    article,
    assistantBubble('See renderer/app.js:42', 'complete')
  );
  await new Promise((resolve) => dom.window.setTimeout(resolve, 30));

  assert.equal(result.outcome, 'morph_applied');
  assert.equal(article.dataset.messageStatus, 'complete');
  assert.equal(article.querySelectorAll('a.codebase-cite-link').length, 1);
});

// ---------------------------------------------------------------------------
// click handling — dispatch + unclaimed cue (no OS fallback)
// ---------------------------------------------------------------------------

test('an unclaimed cite click dispatches ide:open-file-at-line and never calls the OS opener', () => {
  // F2: no automatic shell.openPath fallback; the link explains itself instead.
  const dom = buildDom(assistantBubble('go to services/auth/login.js:42 here'));
  const opens = [];
  const events = [];
  const notices = [];
  dom.window.addEventListener('ide:open-file-at-line', (e) => { events.push(e.detail); });
  const controller = makeController(dom, {
    notifyError(message) { notices.push(message); },
    getWorkspaceFs() {
      return { openInDefaultApp(arg) { opens.push(arg); return Promise.resolve({ opened: true }); } };
    },
  });
  controller.attach();

  const anchor = dom.window.document.querySelector('a.codebase-cite-link');
  assert.ok(anchor, 'expected the link to be enhanced on attach()');
  const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
  anchor.dispatchEvent(event);

  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(events, [{ path: 'services/auth/login.js', line: 42, column: null, pane: 0 }]);
  assert.deepEqual(opens, []);
  assert.equal(anchor.getAttribute('data-codebase-cite-error'), '1');
  assert.equal(anchor.getAttribute('title'), 'Couldn’t open services/auth/login.js from here.');
  assert.equal(notices.length, 1);
});

test('a claiming listener (preventDefault) owns the navigation', () => {
  const dom = buildDom(assistantBubble('go to a/b.js:7 here'));
  const opens = [];
  dom.window.addEventListener('ide:open-file-at-line', (e) => { e.preventDefault(); });
  const controller = makeController(dom, {
    getWorkspaceFs() {
      return { openInDefaultApp(arg) { opens.push(arg); return Promise.resolve({}); } };
    },
  });
  controller.attach();

  const anchor = dom.window.document.querySelector('a.codebase-cite-link');
  anchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.deepEqual(opens, []);
});

test('ordinary external links are not intercepted', () => {
  const dom = buildDom(assistantBubble('<a id="plain" href="https://example.com">external</a>'));
  const controller = makeController(dom);
  controller.attach();
  const anchor = dom.window.document.getElementById('plain');
  const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
  anchor.dispatchEvent(event);
  assert.equal(event.defaultPrevented, false);
});

// --- regressions from the adversarial review -------------------------------

test('hyphenated paths linkify (path alphabet allows - and _)', () => {
  // Regression: an earlier path-safety check wrongly rejected hyphens.
  const text = 'see renderer-chat-codebase-cite-utils.js:5 and a/my_mod-2.ts:9';
  const found = findCodebaseCitations(text);
  assert.equal(found.length, 2);
  assert.equal(found[0].path, 'renderer-chat-codebase-cite-utils.js');
  assert.equal(found[0].line, 5);
  assert.equal(found[1].path, 'a/my_mod-2.ts');
  assert.equal(found[1].line, 9);
  // Spans are internally consistent (slice round-trips to the matched text).
  assert.equal(text.slice(found[0].index, found[0].index + found[0].length), 'renderer-chat-codebase-cite-utils.js:5');
  const dom = buildDom(assistantBubble('edit renderer-chat-codebase-cite-utils.js:5 now'));
  const controller = makeController(dom);
  const bubble = dom.window.document.querySelector('.chat-bubble-markdown');
  controller.enhanceBubble(bubble);
  assert.equal(
    bubble.querySelector('a.codebase-cite-link').getAttribute('href'),
    '#codebase:renderer-chat-codebase-cite-utils.js:5'
  );
});

test('enhanceTextNode splices multiple citations preserving surrounding prose', () => {
  const dom = buildDom(assistantBubble('before a/one.js:1 middle dir/two.ts:2 after'));
  const controller = makeController(dom);
  const bubble = dom.window.document.querySelector('.chat-bubble-markdown');
  controller.enhanceBubble(bubble);
  const anchors = bubble.querySelectorAll('a.codebase-cite-link');
  assert.equal(anchors.length, 2);
  assert.equal(anchors[0].textContent, 'a/one.js:1');
  assert.equal(anchors[1].textContent, 'dir/two.ts:2');
  // Full visible text (prose + links) is intact and in order.
  assert.equal(bubble.textContent, 'before a/one.js:1 middle dir/two.ts:2 after');
});

test('parseCodebaseCiteHref rejects whitespace in the path (find/parse alphabet parity)', () => {
  assert.equal(parseCodebaseCiteHref('#codebase:a b.js:1'), null);
});

test('a listener that omits preventDefault leaves the link unclaimed, not OS-opened', () => {
  // Locks the contract that the in-editor listener MUST preventDefault to claim
  // the navigation; an unclaimed click only marks the link.
  const dom = buildDom(assistantBubble('go to a/b.js:7 here'));
  const opens = [];
  dom.window.addEventListener('ide:open-file-at-line', () => { /* no preventDefault */ });
  const controller = makeController(dom, {
    getWorkspaceFs() {
      return { openInDefaultApp(arg) { opens.push(arg); return Promise.resolve({}); } };
    },
  });
  controller.attach();
  const anchor = dom.window.document.querySelector('a.codebase-cite-link');
  anchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.deepEqual(opens, []);
  assert.equal(anchor.getAttribute('data-codebase-cite-error'), '1');
});

test('no workspace bridge marks the link unavailable synchronously', () => {
  const dom = buildDom(assistantBubble('see a/b.js:3 here'));
  const notices = [];
  const controller = makeController(dom, {
    notifyError(message) { notices.push(message); },
    getWorkspaceFs() { return null; },
  });
  controller.attach();
  const anchor = dom.window.document.querySelector('a.codebase-cite-link');
  anchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(anchor.getAttribute('data-codebase-cite-error'), '1');
  assert.equal(notices.length, 1);
});

test('a successful retry clears a prior error stamp', () => {
  const dom = buildDom(assistantBubble('see a/b.js:3 here'));
  let claim = false;
  dom.window.addEventListener('ide:open-file-at-line', (e) => { if (claim) e.preventDefault(); });
  const controller = makeController(dom);
  controller.attach();
  const anchor = dom.window.document.querySelector('a.codebase-cite-link');
  anchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(anchor.getAttribute('data-codebase-cite-error'), '1');
  // Second click: the stamp is cleared synchronously at the top of the handler,
  // and the now-claimed open does not re-mark it.
  claim = true;
  anchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(anchor.getAttribute('data-codebase-cite-error'), null);
});

test('dispose() removes the click listener and stops enhancing', () => {
  const dom = buildDom(assistantBubble('a/b.js:1'));
  const opens = [];
  const controller = makeController(dom, {
    getWorkspaceFs() {
      return { openInDefaultApp(arg) { opens.push(arg); return Promise.resolve({}); } };
    },
  });
  const detach = controller.attach();
  const anchor = dom.window.document.querySelector('a.codebase-cite-link');
  assert.ok(anchor, 'enhanced on attach');
  detach();
  // After dispose the delegated click handler no longer routes citations.
  anchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.deepEqual(opens, []);
});

// ---------------------------------------------------------------------------
// Row 95 phase 3: absolute in-workspace paths in prose (absolute_path_links)
// ---------------------------------------------------------------------------

const pathResolve = require('../renderer/shared/workspace-path-resolve');

function withAbsoluteLinks(t, enabled, workspaceRoot) {
  pathResolve.setContextProvider(() => ({ enabled, workspaceRoot }));
  t.after(() => pathResolve.setContextProvider(null));
}

function chips(dom) {
  return Array.from(dom.window.document.querySelectorAll('[data-chat-path-open]'));
}

test('prose absolute paths inside the workspace become path chips with their line and column', (t) => {
  withAbsoluteLinks(t, true, 'G:\\ws');
  const dom = buildDom(assistantBubble('<p>Edited G:\\ws\\src\\a.js:42:7 and G:/ws/lib/ today.</p>'));
  assert.equal(makeController(dom).enhanceAll(), 1);
  const found = chips(dom);
  assert.equal(found.length, 2);
  assert.equal(found[0].getAttribute('data-chat-path-open'), 'src/a.js');
  assert.equal(found[0].getAttribute('data-chat-path-line'), '42');
  assert.equal(found[0].getAttribute('data-chat-path-column'), '7');
  assert.equal(found[0].textContent, 'G:\\ws\\src\\a.js:42:7');
  assert.equal(found[1].getAttribute('data-chat-path-open'), 'lib');
  assert.equal(found[1].getAttribute('data-chat-path-kind'), 'dir');
  assert.equal(dom.window.document.querySelector('p').textContent, 'Edited G:\\ws\\src\\a.js:42:7 and G:/ws/lib/ today.');
});

test('paths outside the workspace, escapes and UNC paths stay plain text', (t) => {
  withAbsoluteLinks(t, true, 'G:\\ws');
  const dom = buildDom(assistantBubble('<p>See C:\\Users\\me\\x.txt, G:\\ws\\..\\..\\secret.txt and \\\\srv\\share\\a.js.</p>'));
  makeController(dom).enhanceAll();
  assert.equal(chips(dom).length, 0);
});

test('absolute linking is independent of the codebase-context flag and runs when only it is on', (t) => {
  withAbsoluteLinks(t, true, '/home/dev/ws');
  const dom = buildDom(assistantBubble('<p>Wrote /home/dev/ws/out/r.md and src/app.js:3.</p>'));
  makeController(dom, { isEnabled() { return false; } }).enhanceAll();
  assert.deepEqual(chips(dom).map((el) => el.getAttribute('data-chat-path-open')), ['out/r.md']);
  assert.equal(dom.window.document.querySelectorAll('a.codebase-cite-link').length, 0, 'the relative cite rule stays gated');
});

test('with the codebase flag on, relative cites and absolute chips link side by side', (t) => {
  withAbsoluteLinks(t, true, 'G:\\ws');
  const dom = buildDom(assistantBubble('<p>Compare src/app.js:3 with G:\\ws\\lib\\b.js:9.</p>'));
  makeController(dom).enhanceAll();
  assert.equal(dom.window.document.querySelectorAll('a.codebase-cite-link').length, 1);
  assert.deepEqual(chips(dom).map((el) => el.getAttribute('data-chat-path-open')), ['lib/b.js']);
});

test('absolute chips are not made inside fenced code, inline code, existing chips or streaming bubbles', (t) => {
  withAbsoluteLinks(t, true, 'G:\\ws');
  const html = '<pre><code>G:\\ws\\a.js</code></pre><p><code>G:\\ws\\b.js</code></p>'
    + '<p><span data-chat-path-open="c.js">G:\\ws\\c.js</span></p>';
  const dom = buildDom(assistantBubble(html));
  makeController(dom).enhanceAll();
  assert.equal(chips(dom).length, 1, 'only the pre-existing chip');
  const streaming = buildDom(assistantBubble('<p>G:\\ws\\d.js</p>', 'streaming'));
  makeController(streaming).enhanceAll();
  assert.equal(chips(streaming).length, 0);
});

test('absolute linking is off without a published context or a bound root', (t) => {
  const bubble = assistantBubble('<p>Edited G:\\ws\\src\\a.js</p>');
  const none = buildDom(bubble);
  makeController(none).enhanceAll();
  assert.equal(chips(none).length, 0, 'no provider: the pre-row-93 behavior');
  withAbsoluteLinks(t, false, 'G:\\ws');
  const off = buildDom(bubble);
  makeController(off).enhanceAll();
  assert.equal(chips(off).length, 0, 'flag off');
  withAbsoluteLinks(t, true, '');
  const rootless = buildDom(bubble);
  makeController(rootless).enhanceAll();
  assert.equal(chips(rootless).length, 0, 'no root');
});

test('a bubble settled before the workspace context existed still gets its absolute chips later', (t) => {
  const dom = buildDom(assistantBubble('<p>Wrote G:\\ws\\src\\a.js:3 and src/app.js:9.</p>'));
  const controller = makeController(dom);
  assert.equal(controller.enhanceAll(), 1, 'the relative cite still links with no context');
  assert.equal(chips(dom).length, 0, 'restored history rendered before the root was hydrated');
  withAbsoluteLinks(t, true, 'G:\\ws');
  assert.equal(controller.enhanceAll(), 1, 'the absolute pass runs once the context is available');
  assert.deepEqual(chips(dom).map((el) => el.getAttribute('data-chat-path-open')), ['src/a.js']);
  assert.equal(dom.window.document.querySelectorAll('a.codebase-cite-link').length, 1, 'the cite is not linked twice');
  assert.equal(controller.enhanceAll(), 0, 'both passes are stamped now');
  assert.equal(chips(dom).length, 1);
});

test('project folders arriving after a root-only pass make settled bubbles due again', (t) => {
  let projectRoots = [];
  pathResolve.setContextProvider(() => ({ enabled: true, workspaceRoot: 'G:\\ws', projectRoots }));
  t.after(() => pathResolve.setContextProvider(null));
  const dom = buildDom(assistantBubble('<p>Edited G:\\ws\\src\\a.js and D:\\notes\\plan.md today.</p>'));
  const controller = makeController(dom);
  assert.equal(controller.enhanceAll(), 1);
  assert.deepEqual(chips(dom).map((el) => el.getAttribute('data-chat-path-open')), ['src/a.js']);
  projectRoots = [{ id: 'p-notes', rootPath: 'D:\\notes' }];
  assert.equal(controller.enhanceAll(), 1, 'the new folders re-open the absolute pass');
  assert.deepEqual(chips(dom).map((el) => el.getAttribute('data-chat-path-open')), ['src/a.js', 'D:\\notes\\plan.md'],
    'the project path is chipped and the workspace chip is not doubled');
  assert.equal(controller.enhanceAll(), 0, 'stamped with the new generation');
});

test('publishing the context re-runs the absolute pass over settled bubbles without a new mutation', async (t) => {
  const dom = buildDom(assistantBubble('<p>Wrote G:\\ws\\src\\a.js:3.</p>'));
  const controller = makeController(dom);
  const detach = controller.attach();
  t.after(() => { detach(); dom.window.close(); });
  assert.equal(chips(dom).length, 0);
  withAbsoluteLinks(t, true, 'G:\\ws');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(chips(dom).map((el) => el.getAttribute('data-chat-path-open')), ['src/a.js']);
});

test('a root that hydrates after the provider was set is picked up the next time the context is read', async (t) => {
  let root = '';
  pathResolve.setContextProvider(() => ({ enabled: true, workspaceRoot: root }));
  t.after(() => pathResolve.setContextProvider(null));
  const dom = buildDom(assistantBubble('<p>Wrote G:\\ws\\src\\a.js:3.</p>'));
  const controller = makeController(dom);
  const detach = controller.attach();
  t.after(() => { detach(); dom.window.close(); });
  assert.equal(chips(dom).length, 0);
  root = 'G:\\ws';
  pathResolve.getContext();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(chips(dom).length, 1);
});

// 4th-checkpoint cost: a live delta inside a streaming article does not walk
// that article for bubbles; the settle re-runs the pass and links the cite.
test('a streaming article delta skips the cite walk until the article settles', async () => {
  const dom = buildDom(assistantBubble('Thinking about a/b.js:1', 'streaming'));
  const controller = makeController(dom);
  controller.attach();
  const article = dom.window.document.querySelector('.chat-entry');
  const bubble = article.querySelector('.chat-bubble-markdown');
  const walks = { count: 0 };
  const queryAll = article.querySelectorAll.bind(article);
  article.querySelectorAll = (selector) => { walks.count += 1; return queryAll(selector); };
  bubble.appendChild(dom.window.document.createTextNode(' and c/d.js:2'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(walks.count, 0, 'no walk of the streaming article per delta');
  article.setAttribute('data-message-status', 'complete');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(bubble.querySelectorAll('a.codebase-cite-link').length, 2, 'the settle links both cites');
  controller.dispose();
});

// JB-506: a citation in the second pane was plain text, because only #chatTimeline was watched.
test('citations in a second pane become links that open for that pane, until the pane closes', async () => {
  const dom = buildDom(assistantBubble('See a/b.js:1'));
  const { window } = dom;
  const doc = window.document;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const zero = doc.createElement('div');
  zero.className = 'chat-pane';
  zero.dataset.paneId = '0';
  zero.append(doc.getElementById('chatTimeline'));
  doc.getElementById('chatView').append(zero);
  const controller = makeController(dom);
  controller.attach();
  const pane = doc.createElement('div');
  pane.className = 'chat-pane';
  pane.dataset.paneId = '1';
  pane.innerHTML = `<div data-chat-node="chatTimeline">${assistantBubble('See c/d.js:7')}</div>`;
  doc.getElementById('chatView').append(pane);
  await settle();
  const opened = [];
  window.addEventListener('ide:open-file-at-line', (event) => { event.preventDefault(); opened.push([event.detail.path, event.detail.line, event.detail.pane]); });
  const links = () => [...pane.querySelectorAll('a.codebase-cite-link')];
  assert.equal(links().length, 1, 'what the pane already showed');
  pane.firstChild.insertAdjacentHTML('beforeend', assistantBubble('And e/f.js:9'));
  await settle();
  assert.equal(links().length, 2, 'and what arrives later');
  links()[0].click();
  doc.querySelector('#chatTimeline a.codebase-cite-link').click();
  assert.deepEqual(opened, [['c/d.js', 7, 1], ['a/b.js', 1, 0]]);
  pane.remove();
  await settle();
  doc.getElementById('chatView').append(pane);
  controller.dispose();
  pane.firstChild.insertAdjacentHTML('beforeend', assistantBubble('Last g/h.js:2'));
  await settle();
  assert.equal(links().length, 2, 'a disposed controller watches no pane');
  dom.window.close();
});
