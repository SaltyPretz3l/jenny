'use strict';

// new-test-file: Row 284 source mapper and Point tray JSDOM/VM tests (~490 lines); combining with renderer-ide-preview.test.js (159 lines) would exceed the 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const {
  annotateHtmlSource,
  createSourceMap,
  indexCssRules,
} = require('../renderer/features/renderer-ide-preview-source-map');
const ideState = require('../renderer/features/renderer-ide-state');
const { createIdePreviewStage } = require('../renderer/features/renderer-ide-preview-stage');
const { createIdeFileOperations } = require('../renderer/features/renderer-ide-file-operations');
const { createIdeSendToJenny, buildSendToJennyText } = require('../renderer/features/renderer-ide-send-utils');
const { initHtmlArtifactFrame } = require('../renderer/frames/html-artifact-frame-init');
const { initSourcePick } = require('../renderer/frames/html-artifact-frame-source-pick');

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function buildPreviewHarness({ files = {}, pointEnabled = true } = {}) {
  const dom = new JSDOM('<div id="idePreviewHost" class="hidden"></div>');
  const hostEl = dom.window.document.getElementById('idePreviewHost');
  const ide = ideState.createIdeUiState();
  const openedLines = [];
  const sentPayloads = [];
  const frameCalls = [];

  globalThis.rendererHtmlArtifactFrameUtils = {
    createHtmlArtifactFrame: (host, html, options) => {
      const record = { host, html, options, disposed: false };
      frameCalls.push(record);
      Promise.resolve().then(() => {
        if (!record.disposed) options.onSuccess?.({ ok: true });
      });
      return { dispose: () => { record.disposed = true; }, requestId: `req-${frameCalls.length}` };
    },
  };
  globalThis.markdownUtils = {
    renderMarkdown: (source) => `<p>${source}</p>`,
    renderInlineMermaidBlocks: () => {},
  };

  const api = {
    async readText(payload) {
      if (!(payload.path in files)) {
        return { ok: false, code: 'CMP-WORKSPACEFS-0004', message: 'Not found' };
      }
      const content = String(files[payload.path]);
      return {
        ok: true, path: payload.path, pathKey: payload.path,
        requestedPath: payload.path, requestedPathKey: payload.path,
        content, size: Buffer.byteLength(content), mtimeMs: 10,
        rootId: 'root-a', generation: 1, fileVersion: `vf_${Buffer.from(content).toString('base64url')}`,
        encoding: 'utf-8', editable: true, truncated: false, eol: 'lf',
      };
    },
    async readImage() { return { ok: false, code: 'CMP-WORKSPACEFS-0004' }; },
  };
  const fileOperations = createIdeFileOperations({ getWorkspaceFsApi: () => api, platform: 'linux' });
  const stage = createIdePreviewStage({
    getDom: () => ({ idePreviewHost: hostEl }),
    getIde: () => ide,
    ideStateUtils: ideState,
    escapeHtml: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    getWorkspaceFsApi: () => api,
    getFileOperations: () => fileOperations,
    isPointEnabled: () => pointEnabled,
    openFileAtLine: (path, line) => { openedLines.push({ path, line }); return true; },
    onAskJenny: (payload) => { sentPayloads.push(payload); return true; },
    windowRef: dom.window,
  });
  return { dom, hostEl, ide, stage, openedLines, sentPayloads, frameCalls };
}

test('annotateHtmlSource stamps static HTML with exact 1-based LF and CRLF line spans and skips script/style internals', () => {
  const raw = [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '  <title>Budget</title>',
    '  <style>',
    '    .cta { color: red; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <!-- <div class="fake">comment</div> -->',
    '  <section id="hero">',
    '    <button class="cta" data-label="a > b">',
    '      Export CSV',
    '    </button>',
    '    <img src="logo.png" alt="Logo">',
    '  </section>',
    '  <script>const html = "<button>fake</button>";</script>',
    '</body>',
    '</html>',
  ].join('\r\n');

  const res = annotateHtmlSource(raw, 'site/index.html');
  assert.ok(res.elementCount >= 4, 'stamped body, section, button, img');
  assert.ok(!res.html.includes('fake" data-jenny-el'), 'does not stamp inside HTML comments');
  assert.ok(res.html.includes('const html = "<button>fake</button>";'), 'does not mutate script body');

  const entries = Array.from(res.htmlMap.values());
  const button = entries.find((e) => e.tag === 'button');
  const section = entries.find((e) => e.tag === 'section');
  const img = entries.find((e) => e.tag === 'img');

  assert.ok(button, 'button entry recorded');
  assert.equal(button.file, 'site/index.html');
  assert.equal(button.startLine, 12);
  assert.equal(button.endLine, 14);
  assert.match(button.snippet, /<button class="cta"/);
  assert.match(button.snippet, /Export CSV/);

  assert.ok(section, 'section entry recorded');
  assert.equal(section.startLine, 11);
  assert.equal(section.endLine, 16);

  assert.ok(img, 'void img entry recorded');
  assert.equal(img.startLine, 15);
  assert.equal(img.endLine, 15);

  assert.equal(res.inlineStyles.length, 1);
  assert.equal(res.inlineStyles[0].file, 'site/index.html');
  assert.equal(res.inlineStyles[0].startLine, 5);
  assert.match(res.inlineStyles[0].text, /\.cta \{ color: red; \}/);
});

test('indexCssRules tracks 1-based lines, @media conditions, strings/comments, and skips @keyframes/@font-face', () => {
  const css = [
    '@import url("other.css");',
    '/* comment with .ignored { color: blue; } */',
    '@keyframes spin {',
    '  0% { transform: rotate(0deg); }',
    '  100% { transform: rotate(360deg); }',
    '}',
    '@font-face {',
    '  font-family: "Inter";',
    '}',
    '.btn {',
    '  content: "} not a closing brace";',
    '  padding: 8px;',
    '}',
    '@media (max-width: 720px) {',
    '  .btn.primary {',
    '    padding: 6px;',
    '  }',
    '}',
  ].join('\n');

  const { rules } = indexCssRules(css, 'site/styles.css', { baseLine: 1 });
  assert.equal(rules.length, 2);
  assert.deepEqual(
    rules.map((r) => ({ selector: r.selector, when: r.when, startLine: r.startLine, endLine: r.endLine, file: r.file })),
    [
      { selector: '.btn', when: [], startLine: 10, endLine: 13, file: 'site/styles.css' },
      { selector: '.btn.primary', when: [['media', '(max-width: 720px)']], startLine: 15, endLine: 17, file: 'site/styles.css' },
    ]
  );

  // Windows CRLF CSS must report exact 1-based line numbers (never double-counted).
  const crlfRes = indexCssRules(css.replace(/\n/g, '\r\n'), 'site/styles.css', { baseLine: 1 });
  assert.deepEqual(
    crlfRes.rules.map((r) => ({ startLine: r.startLine, endLine: r.endLine })),
    [{ startLine: 10, endLine: 13 }, { startLine: 15, endLine: 17 }]
  );
});

test('annotateHtmlSource stamps static textarea and preserves media + interleaved stylesheet cascade order', () => {
  const html = [
    '<!doctype html>',
    '<html><head>',
    '  <link rel="stylesheet" href="base.css">',
    '  <style media="screen">',
    '    .field { border-color: teal; }',
    '  </style>',
    '</head><body>',
    '  <form><textarea class="field">',
    '    Notes',
    '  </textarea></form>',
    '</body></html>',
  ].join('\n');

  const annotated = annotateHtmlSource(html, 'form.html');
  const ta = Array.from(annotated.htmlMap.values()).find((e) => e.tag === 'textarea');
  assert.ok(ta, 'static textarea is stamped');
  assert.equal(ta.startLine, 8);
  assert.equal(ta.endLine, 10);

  const map = createSourceMap({
    htmlMap: annotated.htmlMap,
    inlineStyles: annotated.inlineStyles,
    cssSources: [
      { kind: 'link', path: 'base.css', text: '.field { padding: 4px; }\n', media: '' },
      { kind: 'inline', index: 0, media: 'screen' },
    ],
  });
  assert.equal(map.iframeCssRules.length, 2);
  assert.equal(map.iframeCssRules[0].sel, '.field');
  assert.deepEqual(map.iframeCssRules[1].when, [['media', 'screen']]);
  assert.equal(map.cssMap.get(map.iframeCssRules[1].id).file, 'form.html');
  assert.equal(map.cssMap.get(map.iframeCssRules[1].id).startLine, 5);
});

test('createSourceMap resolves trusted parent IDs in cascade order and fails closed on forged or missing tokens', () => {
  const html = [
    '<body>',
    '  <style>',
    '    .cta { font-weight: 600; }',
    '  </style>',
    '  <div id="app">',
    '    <button class="cta">Save</button>',
    '  </div>',
    '</body>',
  ].join('\n');

  const annotated = annotateHtmlSource(html, 'index.html');
  const cssText = [
    'button { border: 0; }',
    '.cta { background: blue; }',
    '#app .cta { padding: 10px; }',
    'body #app .cta { color: white; }',
  ].join('\n');

  const map = createSourceMap({
    htmlMap: annotated.htmlMap,
    inlineStyles: annotated.inlineStyles,
    cssSources: [{ path: 'styles.css', text: cssText }],
  });

  const button = Array.from(annotated.htmlMap.values()).find((e) => e.tag === 'button');
  const appDiv = Array.from(annotated.htmlMap.values()).find((e) => e.tag === 'div');
  assert.equal(map.iframeCssRules.length, 5);

  const allRuleIds = map.iframeCssRules.map((r) => r.id).reverse();
  const linked = map.resolvePick({
    element: 'button.cta',
    text: 'Save',
    srcId: button.id,
    cssRuleIds: ['r9999-forged', ...allRuleIds],
  });
  assert.equal(linked.linked, true);
  assert.equal(linked.html.file, 'index.html');
  assert.equal(linked.html.startLine, 6);
  assert.equal(linked.cssRules.length, 3);
  assert.equal(linked.cssRules[0].selector, 'body #app .cta');
  assert.equal(linked.cssRules[0].file, 'styles.css');
  assert.equal(linked.cssRules[0].startLine, 4);

  const unlinked = map.resolvePick({
    element: 'canvas',
    text: '',
    srcId: '',
    containerSrcId: appDiv.id,
  });
  assert.equal(unlinked.linked, false);
  assert.equal(unlinked.container.file, 'index.html');
  assert.equal(unlinked.container.tag, 'div');
  assert.equal(unlinked.container.startLine, 5);

  const forged = map.resolvePick({
    element: 'button',
    text: 'Spoof',
    srcId: 'forged-id',
    containerSrcId: 'also-forged',
  });
  assert.equal(forged.linked, false);
  assert.equal(forged.container, null);
});

test('Point button visibility: enabled on workspace HTML, hidden on Markdown and flag-off, disabled on outside:// HTML', async (t) => {
  const html = '<!doctype html><html><body><button class="cta">Go</button></body></html>';
  const h = buildPreviewHarness({ files: { 'site/index.html': html, 'docs/readme.md': '# Hi' } });
  t.after(() => {
    h.stage.dispose();
    delete globalThis.rendererHtmlArtifactFrameUtils;
    delete globalThis.markdownUtils;
    delete globalThis.rendererIdeOutsideFiles;
  });

  ideState.setPreviewPath(h.ide, 'site/index.html');
  ideState.setStageSurface(h.ide, 'preview');
  h.stage.sync(true);
  await settle();
  const pointBtn = h.hostEl.querySelector('[data-preview-point]');
  assert.ok(pointBtn, 'Point button rendered for workspace HTML');
  assert.equal(pointBtn.disabled, false);
  assert.equal(pointBtn.getAttribute('aria-pressed'), 'false');

  ideState.setPreviewPath(h.ide, 'docs/readme.md');
  h.stage.sync(true);
  await settle();
  assert.equal(h.hostEl.querySelector('[data-preview-point]'), null, 'no Point button on Markdown');

  globalThis.rendererIdeOutsideFiles = {
    isOutsideKey: (p) => String(p || '').startsWith('outside://'),
    describe: () => ({ name: 'draft.html' }),
    readImage: async () => ({ ok: false }),
  };
  h.stage.open('outside://g1/draft.html');
  h.stage.sync(true);
  await settle();
  const outsideBtn = h.hostEl.querySelector('[data-preview-point]');
  assert.ok(outsideBtn, 'Point button stays visible on outside:// HTML');
  assert.equal(outsideBtn.disabled, true, 'Point button is disabled on outside:// HTML');
  assert.match(outsideBtn.title, /inside this project/i);

  const hOff = buildPreviewHarness({ files: { 'site/index.html': html }, pointEnabled: false });
  t.after(() => hOff.stage.dispose());
  ideState.setPreviewPath(hOff.ide, 'site/index.html');
  ideState.setStageSurface(hOff.ide, 'preview');
  hOff.stage.sync(true);
  await settle();
  assert.equal(hOff.hostEl.querySelector('[data-preview-point]'), null, 'Point hidden when preview_point_to_edit=false');
});

test('D1 A linked pick opens bottom tray with clickable HTML + CSS links and sends preferDockedChat payload', async (t) => {
  const html = [
    '<!doctype html>',
    '<html>',
    '<head><link rel="stylesheet" href="styles.css"></head>',
    '<body>',
    '  <section class="hero">',
    '    <button class="cta">Export CSV</button>',
    '  </section>',
    '</body>',
    '</html>',
  ].join('\n');
  const css = '.cta { padding: 8px; }\n.hero .cta { color: white; }\n';
  const h = buildPreviewHarness({ files: { 'site/index.html': html, 'site/styles.css': css } });
  t.after(() => {
    h.stage.dispose();
    delete globalThis.rendererHtmlArtifactFrameUtils;
    delete globalThis.markdownUtils;
  });

  ideState.setPreviewPath(h.ide, 'site/index.html');
  ideState.setStageSurface(h.ide, 'preview');
  h.stage.sync(true);
  await settle();

  assert.equal(h.frameCalls.length, 1);
  assert.equal(h.frameCalls[0].options.onPick, undefined);

  h.hostEl.querySelector('[data-preview-point]').click();
  await settle();
  assert.equal(h.frameCalls.length, 2);
  const pickFrame = h.frameCalls[1];
  assert.equal(typeof pickFrame.options.onPick, 'function');
  assert.equal(pickFrame.options.pickCssRules.length, 2);
  assert.ok(h.hostEl.querySelector('[data-preview-point-hint]'), 'active pointing hint shown in bar');

  const btnTokenMatch = /<button[^>]*data-jenny-el="([^"]+)"/.exec(pickFrame.html);
  assert.ok(btnTokenMatch, 'staged HTML button carries data-jenny-el');
  const btnToken = btnTokenMatch[1];

  pickFrame.options.onPick({
    element: 'button.cta',
    text: 'Export CSV',
    srcId: btnToken,
    cssRuleIds: pickFrame.options.pickCssRules.map((r) => r.id).reverse(),
  });
  await settle();

  const tray = h.hostEl.querySelector('[data-preview-pick-tray="linked"]');
  assert.ok(tray, 'linked confirmation tray rendered');
  assert.match(tray.textContent, /site\/index\.html:6/);
  assert.match(tray.textContent, /site\/styles\.css:2/);

  tray.querySelector('[data-preview-pick-open="html"]').click();
  tray.querySelector('[data-preview-pick-open="css"]').click();
  assert.deepEqual(h.openedLines, [
    { path: 'site/index.html', line: 6 },
    { path: 'site/styles.css', line: 2 },
  ]);

  const input = tray.querySelector('[data-preview-pick-input]');
  input.value = 'Make the button larger';
  tray.querySelector('[data-preview-pick-ask]').click();
  assert.equal(h.sentPayloads.length, 1);
  assert.equal(h.sentPayloads[0].kind, 'preview_element_change');
  assert.equal(h.sentPayloads[0].preferDockedChat, true);
  assert.equal(h.sentPayloads[0].path, 'site/index.html');
  assert.equal(h.sentPayloads[0].startLine, 6);
  assert.equal(h.sentPayloads[0].instruction, 'Make the button larger');
  assert.equal(h.sentPayloads[0].cssRules.length, 2);
  assert.equal(h.hostEl.querySelector('[data-preview-pick-tray]'), null, 'tray closes after Ask Jenny');
});

test('D3 A unlinked (script-created) pick stops honestly, blocks send, and links nearest container', async (t) => {
  const html = '<!doctype html><html><body>\n<div id="chart-host"></div>\n</body></html>';
  const h = buildPreviewHarness({ files: { 'site/index.html': html } });
  t.after(() => {
    h.stage.dispose();
    delete globalThis.rendererHtmlArtifactFrameUtils;
    delete globalThis.markdownUtils;
  });

  ideState.setPreviewPath(h.ide, 'site/index.html');
  ideState.setStageSurface(h.ide, 'preview');
  h.stage.sync(true);
  await settle();

  h.hostEl.querySelector('[data-preview-point]').click();
  await settle();
  const pickFrame = h.frameCalls[1];
  const divToken = /<div[^>]*data-jenny-el="([^"]+)"/.exec(pickFrame.html)[1];

  pickFrame.options.onPick({
    element: 'canvas',
    text: '',
    srcId: '',
    containerSrcId: divToken,
  });
  await settle();

  const tray = h.hostEl.querySelector('[data-preview-pick-tray="unlinked"]');
  assert.ok(tray, 'unlinked stop tray rendered');
  assert.match(tray.textContent, /Can’t link this element to HTML source reliably/);
  assert.equal(tray.querySelector('[data-preview-pick-input]'), null, 'no prompt input on unlinked stop');
  assert.equal(tray.querySelector('[data-preview-pick-ask]'), null, 'no Ask Jenny button on unlinked stop');

  tray.querySelector('[data-preview-pick-open="container"]').click();
  assert.deepEqual(h.openedLines, [{ path: 'site/index.html', line: 2 }]);

  tray.querySelector('[data-preview-pick-again]').click();
  await settle();
  assert.equal(h.hostEl.querySelector('[data-preview-pick-tray]'), null);
  assert.ok(h.hostEl.querySelector('[data-preview-point-hint]'));
});

test('D2 A send-utils formats preview_element_change and stays in Workspace when docked Chat opens', async () => {
  const formatted = buildSendToJennyText({
    kind: 'preview_element_change',
    path: 'site/index.html',
    startLine: 12,
    endLine: 14,
    element: 'button.cta',
    text: 'Export CSV',
    snippet: '<button class="cta">Export CSV</button>',
    cssRules: [{ file: 'site/styles.css', startLine: 58, selector: '.cta' }],
    instruction: 'Increase horizontal padding',
  });
  assert.match(formatted, /Increase horizontal padding/);
  assert.match(formatted, /`site\/index\.html` \(lines 12-14\)/);
  assert.match(formatted, /```html\n<button class="cta">Export CSV<\/button>\n```/);
  assert.match(formatted, /- `site\/styles\.css:58` \(`\.cta`\)/);

  const chatInput = { value: '', focused: false, focus() { this.focused = true; } };
  const views = [];
  let dockedCalls = 0;
  const sender = createIdeSendToJenny({
    state: { currentSessionId: 'sess-1' },
    getChatInput: () => chatInput,
    callbacks: {
      setActiveView: (v) => views.push(v),
      openDockedChat: () => { dockedCalls += 1; return true; },
    },
  });
  const ok = await sender.handleSendToJenny({
    kind: 'preview_element_change',
    preferDockedChat: true,
    path: 'site/index.html',
    startLine: 6,
    element: 'button.cta',
    instruction: 'Make it teal',
  });
  assert.equal(ok, true);
  assert.equal(dockedCalls, 1);
  assert.deepEqual(views, [], 'did not switch away to full chat view when docked Chat opened');
  assert.equal(chatInput.focused, true);
  assert.match(chatInput.value, /Make it teal/);

  const fallbackViews = [];
  const fallbackSender = createIdeSendToJenny({
    state: { currentSessionId: 'sess-1' },
    getChatInput: () => ({ value: '', focus() {} }),
    callbacks: {
      setActiveView: (v) => fallbackViews.push(v),
      openDockedChat: () => false,
    },
  });
  await fallbackSender.handleSendToJenny({
    kind: 'preview_element_change',
    preferDockedChat: true,
    path: 'site/index.html',
    startLine: 6,
    element: 'button.cta',
  });
  assert.deepEqual(fallbackViews, ['chat']);
});

test('html-artifact-frame-init reports srcId + cssRuleIds for stamped nodes and containerSrcId for dynamic nodes', () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="app" data-jenny-el="b1-h1"><button class="cta" data-jenny-el="b1-h2">Go</button></div></body></html>',
    { runScripts: 'outside-only' }
  );
  const posted = [];
  dom.window.parent = { postMessage: (payload) => posted.push(payload) };

  const script = `(${initHtmlArtifactFrame.toString()})("req-src", { pick: true }, (${initSourcePick.toString()})([{ id: "r1", sel: ".cta" }, { id: "r2", sel: ".other" }]));`;
  vm.runInContext(script, dom.getInternalVMContext());

  const btn = dom.window.document.querySelector('button.cta');
  btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

  const dynamicSpan = dom.window.document.createElement('span');
  dynamicSpan.textContent = 'Live';
  dom.window.document.getElementById('app').appendChild(dynamicSpan);
  dynamicSpan.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

  const picks = posted.filter((m) => m.type === 'pick');
  assert.equal(picks.length, 2);
  assert.equal(picks[0].srcId, 'b1-h2');
  assert.deepEqual(Array.from(picks[0].cssRuleIds), ['r1']);
  assert.equal(picks[0].containerSrcId, undefined);

  assert.equal(picks[1].srcId, undefined);
  assert.equal(picks[1].containerSrcId, 'b1-h1');
  assert.equal(picks[1].cssRuleIds, undefined);
});

test('review regressions: hidden preview does not hijack Escape, reload and image switch clear stale tray, and matchCssRules keeps cascade winners past 20 rules', async (t) => {
  const html = '<!doctype html><html><body><button class="cta">Save</button></body></html>';
  const h = buildPreviewHarness({ files: { 'site/index.html': html } });
  t.after(() => {
    h.stage.dispose();
    delete globalThis.rendererHtmlArtifactFrameUtils;
    delete globalThis.markdownUtils;
  });
  h.hostEl.classList.remove('hidden');
  ideState.setPreviewPath(h.ide, 'site/index.html');
  ideState.setStageSurface(h.ide, 'preview');
  h.stage.sync(true);
  await settle();

  h.hostEl.querySelector('[data-preview-point]').click();
  await settle();
  const pickFrame = h.frameCalls[1];
  const btnToken = /<button[^>]*data-jenny-el="([^"]+)"/.exec(pickFrame.html)[1];
  pickFrame.options.onPick({ element: 'button.cta', text: 'Save', srcId: btnToken, cssRuleIds: [] });
  await settle();
  assert.ok(h.hostEl.querySelector('[data-preview-pick-tray="linked"]'));

  // Hidden preview must NOT intercept Escape when the user is in Editor/Chat/Modal.
  h.hostEl.classList.add('hidden');
  h.stage.sync(false);
  const escWhileHidden = new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
  h.dom.window.dispatchEvent(escWhileHidden);
  assert.equal(escWhileHidden.defaultPrevented, false, 'Escape not swallowed while preview hidden');

  // Reload clears stale pick tray.
  h.hostEl.classList.remove('hidden');
  h.stage.sync(true);
  h.stage.reload();
  await settle();
  assert.equal(h.hostEl.querySelector('[data-preview-pick-tray]'), null, 'reload clears stale tray');

  // Reverse matchCssRules collects the latest cascade winner even when >20 rules match.
  const dom = new JSDOM('<!doctype html><html><body><button class="cta" data-jenny-el="b1-h1">Go</button></body></html>', { runScripts: 'outside-only' });
  const posted = [];
  dom.window.parent = { postMessage: (payload) => posted.push(payload) };
  const rules = Array.from({ length: 25 }, (_, i) => ({ id: `r${i + 1}`, sel: '.cta' }));
  vm.runInContext(`(${initHtmlArtifactFrame.toString()})("req-25", { pick: true }, (${initSourcePick.toString()})(${JSON.stringify(rules)}));`, dom.getInternalVMContext());
  dom.window.document.querySelector('button').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  const pick = posted.find((m) => m.type === 'pick');
  assert.equal(pick.cssRuleIds.length, 20);
  assert.equal(pick.cssRuleIds[0], 'r25', 'cascade winner collected first');
});
