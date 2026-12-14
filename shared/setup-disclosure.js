/**
 * shared/setup-disclosure.js
 *
 * Canonical setup disclosure version shared by services/agent-quiet-launch.js,
 * renderer/features/setup-scenes/scene-utils.js, and dev/demo seed scripts.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.jennySetupDisclosure = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Bump only when the disclosure text changes materially.
  // Kept at '1' for the first-run sheet's reworded three points (row 191, owner decision D8 A, 2026-12-13).
  const DISCLOSURE_VERSION = '1';

  return {
    DISCLOSURE_VERSION,
  };
});
