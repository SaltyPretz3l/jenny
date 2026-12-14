'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadCascade, normalizeSelector, normalizeValue } = require('./helpers/css-cascade');

const {
  HTML_ARTIFACT_FRAME_FILL_CLASS,
} = require('../renderer/features/renderer-html-artifact-frame-utils');

// Fails unless one rule of the sheet lists every selector given (one rule, as in a comma list) and, for each
// expected property, declares that value.
function assertRule(stylesheetPath, selectors, expected = {}) {
  const sheet = loadCascade({ sheets: [stylesheetPath] });
  const wanted = selectors.map(normalizeSelector);
  const rules = sheet.rulesFor(selectors[0], { sheet: stylesheetPath }).filter((rule) => wanted.every((selector) => rule.selectors.includes(selector)));
  assert.ok(rules.length > 0, `${stylesheetPath} should contain a rule for ${selectors.join(', ')}`);
  for (const [prop, value] of Object.entries(expected)) {
    assert.ok(
      rules.some((rule) => rule.declarations.some(([name, declared]) => name === prop && declared === normalizeValue(value))),
      `${stylesheetPath}: ${selectors.join(', ')} should declare ${prop}: ${value}`
    );
  }
}

test('artifact panel CSS carries the fill-height HTML frame chain', () => {
  const fillClass = `.${HTML_ARTIFACT_FRAME_FILL_CLASS}`;
  // Every panel-chain gate must require a VISIBLE preview content: the
  // code-artifact renderer hides #artifactReviewPreviewContent without
  // clearing it, and a stale hidden fill host must never restructure the
  // panel around the editor.
  const visibleGate = `#artifactReviewPreviewContent:not(.hidden) ${fillClass}`;
  const panel = 'styles/artifact-panel.css';
  assertRule(panel, [`#artifactReviewPanel .artifact-panel-v2-scroll:has(${visibleGate})`]);
  assertRule(panel, [`#artifactReviewPanel .artifact-review-detail-panel:has(${visibleGate})`]);
  assertRule(panel, [
    `#artifactReviewPanel #artifactReviewPreviewShell:has(${visibleGate})`,
    `#artifactReviewPanel #artifactReviewPreviewContent:not(.hidden):has(${fillClass})`,
  ]);
  assertRule(panel, [`${fillClass} > iframe`]);
  assertRule(panel, [`.artifact-file-preview-frame-host${fillClass}`]);
  assertRule(panel, [`#artifactReviewPanel:not(.artifact-panel-v2) ${visibleGate}`]);
});

test('IDE preview CSS adopts the fill-height HTML frame chain', () => {
  const fillClass = `.${HTML_ARTIFACT_FRAME_FILL_CLASS}`;
  assertRule('styles/ide-preview.css', [`.ide-preview-stage-body:has(${fillClass})`]);
  assertRule('styles/ide-preview.css', [`.ide-preview-frame-host${fillClass}`]);
});

test('artifact HTML preview CSS keeps strip chrome fixed and failed fallback scrollable', () => {
  assertRule('styles/artifact-html-preview.css', ['.artifact-html-preview-strip'], { flex: '0 0 auto' });
  // Doubled class so min-height:0/overflow:auto outrank the fill class's
  // later-imported 120px floor if a fill host is ever left behind.
  assertRule('styles/artifact-html-preview.css', ['.artifact-html-preview-host.artifact-html-preview-host--failed'], { overflow: 'auto', 'min-height': '0' });
});
