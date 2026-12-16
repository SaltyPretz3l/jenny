const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { rankOf } = require('../renderer/shared/stylesheet-manifest');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const {
  buildMarkdownArtifactDocumentHtml,
  buildMarkdownArtifactDocumentSignature,
  decorateMarkdownArtifactDocument,
  detectArtifactDocumentHint,
  slugifyArtifactDocumentHeadingText,
} = require('../renderer/features/renderer-artifact-document-render.js');

function markdownStub(source) {
  return String(source || '')
    .replace(/^### (.+)$/gm, '<h3>$1</h3>')
    .replace(/^## (.+)$/gm, '<h2>$1</h2>')
    .replace(/^# (.+)$/gm, '<h1>$1</h1>')
    .replace(/^> \[!(IMPORTANT|CAUTION|WARNING|NOTE|TIP)\]\n> (.+)$/gm, '<blockquote><p>[!$1]<br>$2</p></blockquote>')
    .replace(/```(\w+)\n([\s\S]*?)```/gm, '<div class="markdown-code-block"><div class="markdown-code-header"><span class="markdown-code-language">$1</span></div><pre><code>$2</code></pre></div>');
}

test('buildMarkdownArtifactDocumentHtml renders sanitized markdown inside document shell', () => {
  const html = buildMarkdownArtifactDocumentHtml({
    title: 'Implementation Plan',
    content: '# Implementation Plan\n\n```powershell\nnpm test\n```',
    mode: 'read',
    editable: true,
  }, {
    renderMarkdown: markdownStub,
    escapeHtml: (value) => String(value || '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  });

  assert.match(html, /artifact-document/);
  assert.match(html, /data-artifact-document-mode="read"/);
  assert.match(html, /Implementation Plan/);
  assert.doesNotMatch(html, /data-inv-segmented=/, 'the panel header\'s Preview | Code is the one view switch (owner 2026-12-15)');
  assert.match(html, /data-artifact-document-progress/);
  assert.match(html, /data-artifact-document-back-to-top/);
  assert.match(html, /markdown-code-block/);

  const fallbackHtml = buildMarkdownArtifactDocumentHtml({
    content: '<script>alert(1)</script>',
  });
  assert.match(fallbackHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  const thrownRendererHtml = buildMarkdownArtifactDocumentHtml({
    content: '<img src=x onerror=alert(1)>',
  }, {
    renderMarkdown() {
      throw new Error('parser unavailable');
    },
  });
  assert.match(thrownRendererHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(thrownRendererHtml, /<img src=x/);
});

test('buildMarkdownArtifactDocumentHtml skips markdown rendering in source mode', () => {
  let renderCalls = 0;
  const html = buildMarkdownArtifactDocumentHtml({
    title: 'Source Only',
    content: '# Hidden Read View',
    mode: 'source',
    editable: true,
  }, {
    renderMarkdown() {
      renderCalls += 1;
      return '<h1>Hidden Read View</h1>';
    },
  });

  assert.equal(renderCalls, 0);
  assert.match(html, /data-artifact-document-mode="source"/);
  assert.doesNotMatch(html, /<h1>Hidden Read View<\/h1>/);
});

test('slugifyArtifactDocumentHeadingText normalizes rendered heading text into selector-safe ids', () => {
  assert.equal(slugifyArtifactDocumentHeadingText('Formatted Heading!'), 'formatted-heading');
  assert.equal(slugifyArtifactDocumentHeadingText('Plan: API/IPC & UI'), 'plan-api-ipc-ui');
  assert.equal(slugifyArtifactDocumentHeadingText('Résumé Findings'), 'resume-findings');
  assert.equal(slugifyArtifactDocumentHeadingText('2026 Launch Plan'), 'section-2026-launch-plan');
  assert.equal(slugifyArtifactDocumentHeadingText('🔥 ✅'), '');
});

test('decorateMarkdownArtifactDocument assigns stable unique heading ids and outline buttons', () => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const root = dom.window.document.getElementById('root');
  root.innerHTML = buildMarkdownArtifactDocumentHtml({
    title: 'Heading Cases',
    content: '# ignored',
    mode: 'read',
    editable: true,
  }, {
    renderMarkdown: () => [
      '<h1><em>Formatted</em> Heading!</h1>',
      '<h2>Plan: API/IPC &amp; UI</h2>',
      '<h2>Plan: API/IPC &amp; UI</h2>',
      '<h3>🔥 ✅</h3>',
      '<h2 id="existing-safe_id">Existing ID</h2>',
      '<h2 id="unsafe id?">Unsafe ID</h2>',
    ].join(''),
  });

  const result = decorateMarkdownArtifactDocument(root, { documentRef: dom.window.document });

  assert.deepEqual(
    Array.from(root.querySelectorAll('h1,h2,h3')).map((heading) => heading.id),
    ['formatted-heading', 'plan-api-ipc-ui', 'plan-api-ipc-ui-2', 'section-4', 'existing-safe_id', 'unsafe-id']
  );
  assert.equal(result.outline.length, 6);
  assert.equal(root.querySelector('[data-artifact-document-outline-shell]').hidden, false);
  assert.equal(root.querySelectorAll('[data-artifact-document-outline-target]').length, 6);
  assert.equal(root.querySelector('[data-artifact-document-outline-target="formatted-heading"]').getAttribute('aria-current'), 'true');
  assert.equal(root.querySelector('[data-artifact-document-outline]').getAttribute('aria-label'), 'Document outline');
});

test('decorateMarkdownArtifactDocument omits short outlines and caps long outlines', () => {
  const shortDom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const shortRoot = shortDom.window.document.getElementById('root');
  shortRoot.innerHTML = buildMarkdownArtifactDocumentHtml({
    content: '# Short\n\n## Tiny',
  }, {
    renderMarkdown: markdownStub,
  });

  decorateMarkdownArtifactDocument(shortRoot, { documentRef: shortDom.window.document });

  const shortShell = shortRoot.querySelector('[data-artifact-document-outline-shell]');
  assert.equal(shortShell.hidden, false);
  assert.equal(shortShell.getAttribute('aria-hidden'), 'true');
  assert.equal(shortShell.dataset.artifactDocumentOutlineVisible, 'false');
  assert.equal(shortRoot.querySelectorAll('[data-artifact-document-outline-target]').length, 0);

  const longDom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const longRoot = longDom.window.document.getElementById('root');
  const longMarkdown = Array.from({ length: 30 }, (_value, index) => `## Section ${index + 1}`).join('\n\n');
  longRoot.innerHTML = buildMarkdownArtifactDocumentHtml({
    content: longMarkdown,
  }, {
    renderMarkdown: markdownStub,
  });

  decorateMarkdownArtifactDocument(longRoot, { documentRef: longDom.window.document });

  assert.equal(longRoot.querySelectorAll('[data-artifact-document-outline-target]').length, 24);
  assert.equal(longRoot.querySelector('[data-artifact-document-outline-shell]').dataset.outlineCapped, 'true');
  assert.equal(longRoot.querySelector('[data-artifact-document-outline-target="section-24"]').textContent.trim(), 'Section 24');
});

test('decorateMarkdownArtifactDocument applies subtle document hints without changing generic documents', () => {
  const planDom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const planRoot = planDom.window.document.getElementById('root');
  planRoot.innerHTML = buildMarkdownArtifactDocumentHtml({
    content: '# Plan\n\n## User Review Required\n\n## Proposed Changes\n\n## Verification Plan',
  }, {
    renderMarkdown: markdownStub,
  });

  decorateMarkdownArtifactDocument(planRoot, { documentRef: planDom.window.document });

  assert.equal(planRoot.querySelector('.artifact-document').dataset.artifactDocumentHint, 'plan');
  assert.equal(planRoot.querySelector('[data-artifact-document-kind-badge]').hidden, false);
  assert.match(planRoot.querySelector('[data-artifact-document-kind-badge]').textContent, /Plan/);

  const ambiguous = detectArtifactDocumentHint([
    'Scope of Review',
    'Issues Found',
    'Summary',
    'User Review Required',
    'Proposed Changes',
    'Verification Plan',
  ]);
  assert.equal(ambiguous, 'generic');

  const genericDom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const genericRoot = genericDom.window.document.getElementById('root');
  genericRoot.innerHTML = buildMarkdownArtifactDocumentHtml({
    content: '# Notes\n\n## Random\n\n## Other\n\n## Last',
  }, {
    renderMarkdown: markdownStub,
  });

  decorateMarkdownArtifactDocument(genericRoot, { documentRef: genericDom.window.document });

  assert.equal(genericRoot.querySelector('.artifact-document').dataset.artifactDocumentHint, 'generic');
  assert.equal(genericRoot.querySelector('[data-artifact-document-kind-badge]').hidden, true);
});

test('buildMarkdownArtifactDocumentSignature is stable for unchanged reader inputs', () => {
  const first = buildMarkdownArtifactDocumentSignature({
    title: 'Plan',
    content: '# Plan',
    mode: 'read',
    editable: true,
    surfaceKey: 'full',
  });
  const same = buildMarkdownArtifactDocumentSignature({
    title: 'Plan',
    content: '# Plan',
    mode: 'read',
    editable: true,
    surfaceKey: 'full',
  });
  const changedMode = buildMarkdownArtifactDocumentSignature({
    title: 'Plan',
    content: '# Plan',
    mode: 'source',
    editable: true,
    surfaceKey: 'full',
  });
  const changedContent = buildMarkdownArtifactDocumentSignature({
    title: 'Plan',
    content: '# Plan\n\n## More',
    mode: 'read',
    editable: true,
    surfaceKey: 'full',
  });
  const changedStatusOnly = buildMarkdownArtifactDocumentSignature({
    title: 'Plan',
    content: '# Plan',
    mode: 'read',
    editable: true,
    surfaceKey: 'full',
    status: 'loading',
    error: 'transient',
  });

  assert.equal(first, same);
  assert.notEqual(first, changedMode);
  assert.notEqual(first, changedContent);
  assert.equal(first, changedStatusOnly);
});

test('buildMarkdownArtifactDocumentSignature uses metadata instead of full content text', () => {
  const first = buildMarkdownArtifactDocumentSignature({
    title: 'Plan',
    content: 'abcd',
    contentRevision: 7,
    artifactId: 'artifact-1',
    mode: 'read',
    editable: true,
    surfaceKey: 'full',
  });
  const sameLengthSameRevision = buildMarkdownArtifactDocumentSignature({
    title: 'Plan',
    content: 'wxyz',
    contentRevision: 7,
    artifactId: 'artifact-1',
    mode: 'read',
    editable: true,
    surfaceKey: 'full',
  });
  const sameLengthNextRevision = buildMarkdownArtifactDocumentSignature({
    title: 'Plan',
    content: 'wxyz',
    contentRevision: 8,
    artifactId: 'artifact-1',
    mode: 'read',
    editable: true,
    surfaceKey: 'full',
  });

  assert.equal(first, sameLengthSameRevision);
  assert.notEqual(first, sameLengthNextRevision);
});

test('artifact document CSS keeps the full-surface reader grid stable', () => {
  const css = loadCascade();

  assertDeclares(
    css,
    '.artifact-document[data-artifact-document-surface="full"] .artifact-document-reader-layout',
    { 'grid-template-columns': /^minmax\(160px, 220px\) minmax\(0, 1fr\)/ }
  );
  const outlineGrids = css.rulesMatching(/data-artifact-document-has-outline="true"[^{]+\.artifact-document-reader-layout$/)
    .filter((rule) => rule.declarations.some(([prop]) => prop === 'grid-template-columns'));
  assert.deepEqual(outlineGrids.map((rule) => rule.selector), []);
});

test('artifact document CSS is registered between studio and HTML preview styles', () => {
  const studioRank = rankOf('styles/artifacts-studio.css');
  const documentRank = rankOf('styles/artifact-document.css');
  const htmlPreviewRank = rankOf('styles/artifact-html-preview.css');

  assert.ok(studioRank >= 0, 'artifacts-studio.css import is missing');
  assert.ok(documentRank > studioRank, 'artifact-document.css must follow artifacts-studio.css');
  assert.ok(htmlPreviewRank > documentRank, 'artifact-document.css must precede artifact-html-preview.css');
});

test('the document toolbar is gone while its kind badge is hidden (owner 2026-12-15)', () => {
  const { loadCascade, assertDeclares } = require('./helpers/css-cascade');
  const css = loadCascade({ sheets: ['styles/artifact-document.css'] });
  assertDeclares(css, '.artifact-document-toolbar:has(> .artifact-document-kind-badge[hidden])', { display: 'none' });
  assert.deepEqual(css.rulesMatching(/artifact-document-mode-button/).map((rule) => rule.selector), []);
});

test('decorateMarkdownArtifactDocument upgrades portable callouts and code copy buttons', () => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const root = dom.window.document.getElementById('root');
  root.innerHTML = buildMarkdownArtifactDocumentHtml({
    title: 'Hardening Review',
    content: '# Hardening Review\n\n> [!CAUTION]\n> Severity: High\n\n```diff\n+ok\n```',
    mode: 'read',
    editable: true,
  }, {
    renderMarkdown: markdownStub,
    escapeHtml: (value) => String(value || '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  });

  decorateMarkdownArtifactDocument(root, { documentRef: dom.window.document });

  const callout = root.querySelector('.artifact-document-callout');
  assert.ok(callout);
  assert.equal(callout.dataset.calloutType, 'caution');
  assert.match(callout.querySelector('.artifact-document-callout-label').textContent, /CAUTION/);
  assert.doesNotMatch(callout.textContent, /\[!CAUTION\]/);
  assert.notEqual(callout.querySelector('p')?.firstElementChild?.tagName, 'BR');

  const copyButton = root.querySelector('[data-artifact-document-copy-code]');
  assert.ok(copyButton);
  assert.equal(copyButton.getAttribute('type'), 'button');
  assert.match(copyButton.getAttribute('aria-label'), /Copy code/);
});

/* ── KaTeX math in .md artifact documents ── */

test('.md artifact document renders KaTeX markup when math rendering is on', () => {
  const markdownUtils = require('../renderer/shared/markdown-utils.js');
  const markdownMathUtils = require('../renderer/shared/markdown-math-utils.js');
  const katex = require('katex');
  const previous = markdownMathUtils.isMathRenderingEnabled();
  try {
    const buildDocument = () => buildMarkdownArtifactDocumentHtml({
      title: 'math.md',
      content: 'Pythagoras: $a^2 + b^2 = c^2$\n\n$$c = \\sqrt{a^2 + b^2}$$',
      mode: 'read',
      editable: false,
    }, {
      renderMarkdown: markdownUtils.renderMarkdown,
    });

    // Math rendering on: same sequence the artifacts surface controller runs —
    // build → insert → decorate → renderMathInto on the live preview node.
    markdownMathUtils.setMathRenderingEnabled(true);
    markdownUtils.clearMarkdownRenderCache();
    const onDom = new JSDOM(`<div id="preview">${buildDocument()}</div>`);
    const preview = onDom.window.document.getElementById('preview');
    decorateMarkdownArtifactDocument(preview);
    const result = markdownMathUtils.renderMathInto(preview, { katexLib: katex });
    assert.equal(result.rendered, 2, `expected inline + display typeset, got ${JSON.stringify(result)}`);
    assert.ok(preview.querySelector('.markdown-math .katex'), 'inline .katex markup missing');
    assert.ok(preview.querySelector('.markdown-math .katex-display'), 'display .katex-display markup missing');
  } finally {
    markdownMathUtils.setMathRenderingEnabled(previous);
  }
});
