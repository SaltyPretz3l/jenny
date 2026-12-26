/* renderer/shared/markdown-inline-paths.js
 * Sibling of markdown-utils.js (that file sits at the file-size cap): path-
 * shaped inline code spans in rendered markdown become first-class path
 * chips — focusable role=link plus the data-chat-path* contract — so the
 * chat timeline's shared chip handlers (renderer-chat-path-open.js: click,
 * Enter/Space, contextmenu) drive them with full keyboard parity.
 *
 * Runs post-sanitize inside decorateCodeBlocks; adds only inert data/ARIA
 * attributes. The chip handler re-validates the path before navigating, so
 * this is affordance, not authority.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.markdownInlinePaths = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Absolute paths (row 95): `G:\ws\src\a.js:4`, `/home/me/ws/a.js` and file:/// URLs become
  // chips too while absolute_path_links is on. Only the shape is checked here; whether the path
  // is inside the workspace is decided at click time (renderer-chat-path-open.js), so the render
  // cache never holds a root-dependent result. Out-of-root chips offer Copy path only.
  function resolveAbsoluteResolver() {
    if (typeof globalThis !== 'undefined' && globalThis.jennyWorkspacePathResolve) {
      return globalThis.jennyWorkspacePathResolve;
    }
    try { return require('./workspace-path-resolve'); } catch (_e) { /* unavailable */ }
    return null;
  }

  // Parity with renderer-chat-path-open.js: workspace-relative shape, word-ish
  // segments, at least one separator, no absolute/parent escapes, optional
  // trailing :line[:column]. NB [\w.-]+ matches '..', so parent escapes must
  // be rejected explicitly after the match.
  const INLINE_PATH_TARGET_RE = /^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)+(?::(\d+)(?::(\d+))?)?$/;

  function parseInlineCodePathTarget(rawText) {
    const text = String(rawText || '').trim().replace(/\\/g, '/');
    if (!text || text.length > 512) {
      return null;
    }
    const match = INLINE_PATH_TARGET_RE.exec(text);
    if (!match) {
      return null;
    }
    const path = text.replace(/:\d+(?::\d+)?$/, '');
    if (path.split('/').some((segment) => segment === '..')) {
      return null;
    }
    const line = match[1] ? parseInt(match[1], 10) : 0;
    const column = match[2] ? parseInt(match[2], 10) : 0;
    return {
      path,
      line: line >= 1 ? line : null,
      column: column >= 1 ? column : null,
    };
  }

  function parseAbsoluteCodeTarget(rawText) {
    const resolver = resolveAbsoluteResolver();
    if (!resolver || !resolver.getContext().enabled) {
      return null;
    }
    return resolver.parseAbsolutePathText(rawText);
  }

  function markChip(node, target) {
    node.classList.add('chat-inline-path');
    node.setAttribute('role', 'link');
    node.setAttribute('tabindex', '0');
    node.setAttribute('data-chat-path-open', target.path);
    node.setAttribute('data-chat-path', target.path);
    if (target.isDir) node.setAttribute('data-chat-path-kind', 'dir');
    if (target.line) node.setAttribute('data-chat-path-line', String(target.line));
    if (target.column) node.setAttribute('data-chat-path-column', String(target.column));
  }

  // contentRoot: the decorate template's DocumentFragment (or any container).
  // Fenced blocks (code inside <pre>) are never decorated.
  function decorateInlinePathChips(contentRoot) {
    if (!contentRoot || typeof contentRoot.querySelectorAll !== 'function') {
      return;
    }
    contentRoot.querySelectorAll('code').forEach((codeNode) => {
      if (codeNode.closest('pre') || codeNode.hasAttribute('data-chat-path-open')) {
        return;
      }
      const pathTarget = parseInlineCodePathTarget(codeNode.textContent) || parseAbsoluteCodeTarget(codeNode.textContent);
      if (!pathTarget) {
        return;
      }
      markChip(codeNode, pathTarget);
    });
    // A named link to a project file ("[the guide](docs/README.md)"): the sanitizer dropped its href and left the path
    // (shared/safe-markdown.js). A path inside it that is already a chip keeps its own.
    contentRoot.querySelectorAll('a[data-md-file]').forEach((link) => {
      const match = /^(.*?)(?::(\d+)(?::(\d+))?)?$/.exec(link.getAttribute('data-md-file'));
      link.removeAttribute('data-md-file');
      if (link.hasAttribute('href') || !match[1] || link.querySelector('[data-chat-path-open]')) return;
      markChip(link, { path: match[1], line: Number(match[2]) || null, column: Number(match[3]) || null });
      if (!link.hasAttribute('title')) link.setAttribute('title', match[0]);
    });
  }

  return {
    parseInlineCodePathTarget,
    parseAbsoluteCodeTarget,
    decorateInlinePathChips,
  };
});
