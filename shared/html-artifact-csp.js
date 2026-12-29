/**
 * shared/html-artifact-csp.js
 *
 * Canonical strict CSP profile, and what else keeps a made page from the app, shared by services/artifact-frame-protocol.js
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

  // First in every such page: no content policy stops WebRTC, so its constructors go before page code runs.
  // A frame the page nests has its own; desktop's preload.js takes those away, and phone pages block nested frames (remote-page-frame-guard.js).
  const HTML_ARTIFACT_NO_WEBRTC_SCRIPT =
    "<script>['RTCPeerConnection','webkitRTCPeerConnection'].forEach(function (name) { "
    + 'Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false }); });</script>';

  // Chromium's CSS parser overflows its stack at 600 to 1,000 open blocks (`.a{` never closed), in the frame and in
  // the window's own DOMParser, which share a process: the whole app would close. A sheet is cut where it nests deeper than this, and the parser
  // closes what is open. CSS that a page's own script writes is not covered.
  const MAX_CSS_NESTING = 200;
  const CSS_NESTING_TOKEN = /\/\*[^]*?(?:\*\/|$)|"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?|\\[^]|[{}()[\]]/g;

  function capCssNesting(css) {
    let depth = 0;
    for (const match of css.matchAll(CSS_NESTING_TOKEN)) {
      if ('{(['.includes(match[0])) {
        depth += 1;
        if (depth > MAX_CSS_NESTING) return css.slice(0, match.index);
      } else if ('})]'.includes(match[0]) && depth > 0) depth -= 1;
    }
    return css;
  }

  function capStyleNesting(html) {
    const open = /<(style|script)\b/gi; // what a script holds is not a sheet, whatever it says
    const close = { style: /<\/style/gi, script: /<\/script/gi };
    let out = '';
    let last = 0;
    for (let tag = open.exec(html); tag; tag = open.exec(html)) {
      const from = html.indexOf('>', open.lastIndex) + 1;
      if (!from) break;
      const name = tag[1].toLowerCase();
      close[name].lastIndex = from;
      const to = close[name].exec(html)?.index ?? html.length;
      const text = html.slice(from, to);
      out += html.slice(last, from) + (name === 'style' ? capCssNesting(text) : text);
      last = to;
      open.lastIndex = to;
    }
    return out + html.slice(last);
  }

  return {
    HTML_ARTIFACT_FRAME_CSP,
    HTML_ARTIFACT_NO_WEBRTC_SCRIPT,
    capCssNesting,
    capStyleNesting,
  };
});
