'use strict';

// UIUX-004 (UI_UX_COMPREHENSIVE_AUDIT_2026-07-12.md) responsive/legibility CSS contract.
//
// Pins the pieces of the minimum-window remediation that live in CSS:
//  - Diagnostics Activity collapses its list/detail layout and restacks rows.
//  - The composer must derive its width from its grid column, never from the
//    viewport (a 100vw-based width overflows the column when the artifact
//    review rail is open at narrow window widths).
//  - The narrow-layout ladder the lowered window floor exposes (Logs 980/760,
//    Chat 700) must keep existing so the floor change stays meaningful.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadCascade } = require('./helpers/css-cascade');

const cascadeOf = (name) => loadCascade({ sheets: [`styles/${name}`] });

test('composer width never derives from the viewport', () => {
  const composer = cascadeOf('chat-composer.css');
  const wrapRules = composer.rulesFor('.composer-wrap', { sheet: 'styles/chat-composer.css', at: null });
  assert.ok(wrapRules.length > 0, 'expected a base ".composer-wrap" rule');
  for (const rule of wrapRules) {
    assert.ok(
      !rule.declarations.some(([, value]) => /100vw/.test(value)),
      'base .composer-wrap sizing must be column-relative (no 100vw): a viewport-derived width overflows the grid column when the artifact rail is open'
    );
  }

  const media = cascadeOf('chat-media-queries.css');
  // Any .composer-wrap rule inside media queries must not size via 100vw either.
  for (const rule of media.rulesMatching(/\.composer-wrap/, { sheet: 'styles/chat-media-queries.css' })) {
    for (const [prop, value] of rule.declarations) {
      assert.ok(
        !(/width$/.test(prop) && /100vw/.test(value)),
        `media-query .composer-wrap width must not use 100vw (found: ${rule.selector} { ${prop}: ${value} })`
      );
    }
  }
});

test('narrow-layout breakpoint ladder stays intact for the lowered window floor', () => {
  const diagnostics = cascadeOf('diagnostics-activity.css');
  assert.ok(diagnostics.rulesMatching(/./, { at: '@media (max-width: 1240px)' }).length > 0, 'Diagnostics list/detail collapse breakpoint must exist');
  assert.ok(diagnostics.rulesMatching(/./, { at: '@media (max-width: 620px)' }).length > 0, 'Diagnostics inspector-replaces-list breakpoint must exist');

  const media = cascadeOf('chat-media-queries.css');
  assert.ok(media.rulesMatching(/./, { at: '@media (max-width: 700px)' }).length > 0, 'Chat narrow-collapse breakpoint (700) must exist');
});
