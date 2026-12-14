/**
 * shared/html-artifact-csp.js
 *
 * Canonical strict CSP profile shared by services/artifact-frame-protocol.js
 * and renderer/features/renderer-html-artifact-frame-utils.js.
 * Must match html-artifact-frame.html byte for byte.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.jennyHtmlArtifactCsp = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HTML_ARTIFACT_FRAME_CSP =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
    + "img-src data: blob:; connect-src 'none'; font-src data:; base-uri 'none'; form-action 'none'";

  return {
    HTML_ARTIFACT_FRAME_CSP,
  };
});
