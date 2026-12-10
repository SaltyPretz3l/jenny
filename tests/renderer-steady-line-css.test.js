'use strict';
// new-test-file: CSS contract lane for the steady line (docs/plans/THINKING_ROW_PACE_SPEC_2026-12-08.md, C4, C7, C8);
// the activity-row and sprite-dot CSS test files are at their line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-activity-row.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// A small CSS reader: rules as { selectors, decls, media }, one level of @media nesting.
function parse(text, media = '') {
  const rules = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open === -1) break;
    const prelude = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === '{') depth += 1;
      else if (text[j] === '}') depth -= 1;
      j += 1;
    }
    const body = text.slice(open + 1, j - 1);
    if (prelude.startsWith('@media')) rules.push(...parse(body, prelude));
    else if (!prelude.startsWith('@')) {
      const decls = new Map();
      for (const part of body.split(';')) {
        const at = part.indexOf(':');
        if (at > 0) decls.set(part.slice(0, at).trim(), part.slice(at + 1).replace(/\s+/g, ' ').trim());
      }
      rules.push({ selectors: prelude.split(',').map((s) => s.replace(/\s+/g, ' ').trim()), decls, media });
    }
    i = j;
  }
  return rules;
}

const rules = parse(css);
const T = '.chat-timeline[data-transcript-view="thinking"]';
const LIVE = `${T} .turn-activity-row.now-line[data-now-kind="thinking"][data-now-tone="active"]`;
// The cascade's view of one selector: every matching rule's declarations, later ones winning.
const declsOf = (selector, media = '') => {
  const matching = rules.filter((r) => r.media === media && r.selectors.includes(selector));
  assert.ok(matching.length, `no rule for ${selector}${media ? ` in ${media}` : ''}`);
  return new Map(matching.flatMap((r) => [...r.decls]));
};

test('a live thought pulses the word "Thinking" and leaves the sentence steady', () => {
  assert.match(declsOf(`${LIVE} .turn-activity-name`).get('animation'), /^shimmer-text var\(--motion-duration-sheen\)/);
  const label = declsOf(`${LIVE} .turn-activity-label`);
  assert.equal(label.get('animation'), 'none');
  assert.equal(label.get('color'), 'var(--text-secondary)');
});

test('with reduced motion nothing on the line pulses', () => {
  const reduced = rules.filter((r) => /prefers-reduced-motion:\s*reduce/.test(r.media) && r.selectors.includes(`${LIVE} .turn-activity-name`));
  assert.equal(reduced.length, 1);
  assert.equal(reduced[0].decls.get('animation'), 'none');
});

test('the window fades its bottom line only while the thought streams, and keeps the top fade when scrolled', () => {
  const streaming = declsOf(`${T} .now-window:not([data-settled])`);
  assert.match(streaming.get('mask-image'), /calc\(100% - 1\.62em\), rgb\(0 0 0 \/ 0\.35\) 100%\)$/);
  assert.equal(streaming.get('-webkit-mask-image'), streaming.get('mask-image'));
  const both = declsOf(`${T} .now-window[data-scrolled]:not([data-settled])`);
  assert.match(both.get('mask-image'), /^linear-gradient\(to bottom, rgb\(0 0 0 \/ 0\.25\) 0, #000 1\.62em, #000 calc\(100% - 1\.62em\)/);
  // A settled window keeps only the existing top fade.
  assert.doesNotMatch(declsOf(`${T} .now-window[data-scrolled]`).get('mask-image'), /100%\)$/);
});

test('the pause note shows the row\'s localized text over the live window on hover, without moving the page', () => {
  const note = declsOf(`${T} .chat-row[data-row-kind="now_line"]:has(> .now-window:hover:not([data-settled]):not([hidden]))::after`);
  assert.equal(note.get('content'), 'attr(data-paused-note)');
  assert.equal(note.get('position'), 'absolute');
  assert.equal(note.get('pointer-events'), 'none');
  assert.equal(declsOf(`${T} .chat-row[data-row-kind="now_line"]`).get('position'), 'relative');
});

test('table copy buttons inside reasoning panels stay hidden until hover or focus', () => {
  const mdCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'markdown.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const mdRules = parse(mdCss);
  const mdDecls = (selector) => {
    const matching = mdRules.filter((r) => !r.media && r.selectors.includes(selector));
    assert.ok(matching.length, `no rule for ${selector}`);
    return new Map(matching.flatMap((r) => [...r.decls]));
  };
  assert.equal(mdDecls('.reasoning-row-panel-body.chat-bubble-markdown .inv-table-copy').get('opacity'), '0');
  assert.equal(mdDecls('.reasoning-row-panel-body.chat-bubble-markdown .markdown-table-wrapper:hover .inv-table-copy').get('opacity'), '1');
  assert.equal(mdDecls('.reasoning-row-panel-body.chat-bubble-markdown .inv-table-copy:focus-visible').get('opacity'), '1');
});
