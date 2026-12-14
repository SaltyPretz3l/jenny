/* renderer/features/renderer-scratchpad-limits.js — UMD
 *
 * The one renderer copy of the Home scratchpad limits. services/home-config-schema.js
 * (MAX_HOME_SCRATCHPAD_* / HOME_SCRATCHPAD_ROWS_*) is the real enforcer; the renderer only uses
 * these to give early feedback so a write the schema would have capped never leaves the renderer.
 * tests/renderer-dashboard-scratchpad-actions.test.js pins every value equal to the main-process one.
 * Read by the scratchpad actions, the Home scratchpad widget, the pinned-note controller and the
 * capture popover, so a limit change is one edit here.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererScratchpadLimits = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  return Object.freeze({
    MAX_NOTES: 8,
    MAX_TITLE_CHARS: 60,
    MAX_NOTE_CHARS: 4000,
    MAX_PINS: 4,
    ROWS_MIN: 3,
    ROWS_MAX: 30,
    ROWS_DEFAULT: 6,
  });
});
