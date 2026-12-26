/* renderer/chat/renderer-chat-codebase-cite-utils.js
 * Tier-3 keyword code-search context (grounded `file:line` citations) — renderer half.
 * This is plain keyword/substring code search, NOT embeddings/semantic Q&A.
 *
 * Post-processes settled assistant message markdown to turn `path/to/file.js:42`
 * citations (which the backend codebase-grounding context primes the model to
 * emit) into clickable links.
 *
 * Click behavior: dispatches a CANCELABLE CustomEvent('ide:open-file-at-line',
 * {detail:{path,line,column}}). The production consumer is
 * renderer-chat-path-open.js (W1-4): it preventDefault()s to CLAIM the
 * navigation, switches to the Workspace IDE, and opens the file at line via
 * the IDE controller's openFileAtLine seam. Any claiming listener MUST
 * preventDefault() to avoid a double-open; when nothing claims (rootless
 * shell, listener absent) the link only marks itself "couldn't open from
 * here". There is no OS default-app fallback: shell.openPath would run
 * whatever file the model cited (F2).
 *
 * This module self-installs a MutationObserver on #chatTimeline, and on the
 * second pane's timeline while it is open, and touches no other file: enhancement is purely imperative DOM work that runs AFTER the
 * markdown sanitizer (so it is unaffected by DOMPurify's data-attr stripping).
 * Gated on the workspace_codebase_context feature flag (default ON —
 * services/feature-flags.js), read once at boot via
 * window.jennyShell.features.getState(); the observer is only attached
 * when the flag is on, so a disabled feature costs nothing.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  var api = factory();
  root.rendererChatCodebaseCiteUtils = api;
  if (api && typeof api.installSelf === 'function') {
    api.installSelf(root);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var CITE_HREF_PREFIX = '#codebase:';
  var CITE_LINK_CLASS = 'codebase-cite-link';
  var ENHANCED_ATTR = 'data-codebase-cite-enhanced';
  // The absolute-path pass is stamped on its own: it only counts once the workspace context was there to run it.
  var ABSOLUTE_ATTR = 'data-codebase-abs-enhanced';
  var MAX_PATH_LENGTH = 512;
  var MAX_LINE = 100000000;

  // Source-ish extensions a citation path may end with. This is a deliberate
  // SUBSET of the backend codebase-context-utils TEXT_EXTENSIONS: the backend
  // additionally scans `.m`/`.mm` (Objective-C), which are intentionally NOT
  // linkified here because the 1-char `.m` extension produces false positives
  // in prose (e.g. "by 9 a.m:30"); such citations still render as plain text.
  // Keep the two lists in sync for every OTHER extension (the backend also
  // omits `.env` — see the note there).
  var EXTENSIONS = [
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'json', 'jsonc',
    'md', 'markdown', 'css', 'scss', 'sass', 'less', 'html', 'htm',
    'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf',
    'sh', 'bash', 'zsh', 'ps1', 'bat', 'txt', 'sql', 'graphql', 'gql',
    'go', 'rs', 'java', 'kt', 'rb', 'php', 'c', 'h', 'cpp', 'hpp',
    'cc', 'cs', 'swift', 'vue', 'svelte', 'astro', 'xml',
  ];

  // Match `path/to/file.ext:line[:col]`. The negative lookbehind keeps us from
  // starting mid-path or inside a URL (e.g. https://host/app.js:80 — the chars
  // before each path segment are '/' or ':' and so are excluded).
  function buildCitationRegExp() {
    return new RegExp(
      '(?<![\\w/:.@\\\\-])'
      + '((?:[\\w.-]+[\\\\/])*[\\w.-]+\\.(?:' + EXTENSIONS.join('|') + '))'
      + ':(\\d{1,8})'
      + '(?::(\\d{1,8}))?',
      'gi'
    );
  }

  // The path shape rule is shared with the chat path controller (workspace-path-resolve.js).
  var shared = globalThis.jennyWorkspacePathResolve || require('../shared/workspace-path-resolve');
  var normalizeRelPath = shared.normalizeRelPath;
  var isSafeRelPath = shared.isOpenableRelPath;
  function clampLine(value) {
    return shared.clampLine(value, MAX_LINE);
  }

  // Row 95: absolute in-workspace paths in prose become path chips (the data-chat-path-open
  // contract renderer-chat-path-open.js drives). The flag, root and registered project folders come
  // from the shared resolver's context, which that controller publishes; it is off until then.
  function absoluteContext() {
    var ctx = shared.getContext();
    var projectRoots = ctx.projectRoots || [];
    if (!ctx.enabled || !(ctx.workspaceRoot || projectRoots.length)) return null;
    // The stamp is the context generation: new folders (or a new root) make every bubble due again.
    var stamp = String(typeof shared.getContextGeneration === 'function' ? shared.getContextGeneration() : 1);
    return { resolver: shared, root: ctx.workspaceRoot, projectRoots: projectRoots, stamp: stamp };
  }

  /**
   * Find file:line citations in a plain-text string. Returns an array of
   * { index, length, path, line, column } describing each match's span (so a
   * caller can splice clickable links in place). Unsafe paths are skipped.
   */
  function findCodebaseCitations(text) {
    var source = String(text == null ? '' : text);
    if (!source) {
      return [];
    }
    var regex = buildCitationRegExp();
    var matches = [];
    var match;
    while ((match = regex.exec(source)) !== null) {
      var rawPath = normalizeRelPath(match[1]);
      var line = clampLine(match[2]);
      var column = match[3] ? clampLine(match[3]) : null;
      if (line == null || !isSafeRelPath(rawPath)) {
        continue;
      }
      matches.push({
        index: match.index,
        length: match[0].length,
        path: rawPath,
        line: line,
        column: column,
      });
    }
    return matches;
  }

  function buildCodebaseCiteHref(relPath, line, column) {
    var href = CITE_HREF_PREFIX + normalizeRelPath(relPath) + ':' + String(line);
    if (column) {
      href += ':' + String(column);
    }
    return href;
  }

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch (_error) {
      return value;
    }
  }

  function resolveHash(rawHref, currentHref) {
    var href = String(rawHref || '').trim();
    if (!href) {
      return '';
    }
    if (href.charAt(0) === '#') {
      return href;
    }
    var baseHref = String(currentHref || '').trim();
    if (!baseHref || typeof URL !== 'function') {
      return '';
    }
    try {
      var current = new URL(baseHref);
      var target = new URL(href, current.href);
      if (
        target.origin !== current.origin
        || target.pathname !== current.pathname
        || target.search !== current.search
      ) {
        return '';
      }
      return target.hash || '';
    } catch (_error) {
      return '';
    }
  }

  /**
   * Parse a `#codebase:<path>:<line>[:<col>]` href into { path, line, column },
   * or null if it is not a (safe) codebase citation href.
   */
  function parseCodebaseCiteHref(rawHref, currentHref) {
    var hash = resolveHash(rawHref, currentHref);
    if (!hash || hash.indexOf(CITE_HREF_PREFIX) !== 0) {
      return null;
    }
    var body = safeDecode(hash.slice(CITE_HREF_PREFIX.length));
    var parts = body.split(':');
    if (parts.length < 2) {
      return null;
    }
    var relPath = normalizeRelPath(parts[0]);
    var line = clampLine(parts[1]);
    var column = parts.length >= 3 ? clampLine(parts[2]) : null;
    if (line == null || !isSafeRelPath(relPath)) {
      return null;
    }
    return { path: relPath, line: line, column: column };
  }

  // Calls onOpen(timeline) for the timeline of every chat pane that is not pane 0, now and as panes open,
  // and onClose(timeline) when one is gone (JB-506). The plan cards use it too. Returns the stop function.
  function watchSideTimelines(watch) {
    var paneZero = watch.doc && watch.doc.querySelector('.chat-pane[data-pane-id="0"]');
    var host = paneZero && paneZero.parentElement; // the panes sit side by side in it
    if (!host || !watch.win || typeof watch.win.MutationObserver !== 'function') return function noopStop() {};
    var open = new Set();
    function sync() {
      var now = new Set(host.querySelectorAll('.chat-pane[data-pane-id]:not([data-pane-id="0"]) [data-chat-node="chatTimeline"]'));
      Array.from(open).forEach(function (timeline) { if (!now.has(timeline)) { open.delete(timeline); watch.onClose(timeline); } });
      now.forEach(function (timeline) { if (!open.has(timeline)) { open.add(timeline); watch.onOpen(timeline); } });
    }
    var panesObserver = new watch.win.MutationObserver(sync);
    panesObserver.observe(host, { childList: true }); // panes are its children; a transcript write never reaches it
    sync();
    return function stop() { panesObserver.disconnect(); };
  }

  function createCodebaseCiteController(deps) {
    var options = deps || {};
    var doc = options.document || (typeof document !== 'undefined' ? document : null);
    var win = options.window || (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
    var chatTimeline = options.chatTimeline || null;
    var isEnabled = typeof options.isEnabled === 'function'
      ? options.isEnabled
      : function defaultIsEnabled() { return true; };
    var appendClientLog = typeof options.appendClientLog === 'function'
      ? options.appendClientLog
      : function noopAppendClientLog() {};
    // Optional user-facing notifier (default noop). The shell's toast surface is
    // injected into controllers rather than exposed globally, so this seam lets
    // a future caller wire a real toast; today the self-contained anchor cue
    // below (title tooltip + data-codebase-cite-error stamp) is the live signal.
    var notifyError = typeof options.notifyError === 'function'
      ? options.notifyError
      : function noopNotifyError() {};

    var disposed = false;
    var observer = null;
    var scheduled = false;
    var scheduledHandle = null;
    var scheduledWithAnimationFrame = false;
    var pendingEnhanceRoots = new Set();
    var timelines = []; // #chatTimeline and, while it is open, the second pane's
    var stopPaneWatch = null;
    var stopContextWatch = null;

    function isInsideSkippableNode(node) {
      var el = node && node.parentNode;
      while (el && el !== chatTimeline) {
        var tag = el.tagName;
        if (tag === 'A' || tag === 'PRE') {
          return true; // never linkify inside existing links or fenced code blocks
        }
        el = el.parentNode;
      }
      return false;
    }

    function buildCiteAnchor(matchText, citation) {
      var anchor = doc.createElement('a');
      anchor.className = CITE_LINK_CLASS;
      anchor.setAttribute('href', buildCodebaseCiteHref(citation.path, citation.line, citation.column));
      anchor.setAttribute(
        'title',
        jt('chat.codebaseCite.openAtLine', 'Open {path} at line {line}', { path: citation.path, line: citation.line })
      );
      anchor.textContent = matchText;
      return anchor;
    }

    // Replace a single text node with [text?, <a>, text?, <a>, ...] for each
    // citation it contains. Returns true if any link was injected.
    function enhanceTextNode(textNode, absolute, withCites) {
      var value = textNode.nodeValue;
      var citations = withCites ? findCodebaseCitations(value) : [];
      if (absolute) {
        citations = absolute.resolver.mergeSpans(citations, absolute.resolver.linkableAbsoluteSpans(value, absolute.root, absolute.projectRoots));
      }
      if (citations.length === 0) {
        return false;
      }
      var fragment = doc.createDocumentFragment();
      var cursor = 0;
      for (var i = 0; i < citations.length; i += 1) {
        var c = citations[i];
        if (c.index > cursor) {
          fragment.appendChild(doc.createTextNode(value.slice(cursor, c.index)));
        }
        var matchText = value.slice(c.index, c.index + c.length);
        fragment.appendChild(c.relPath ? absolute.resolver.createPathChip(doc, matchText, c) : buildCiteAnchor(matchText, c));
        cursor = c.index + c.length;
      }
      if (cursor < value.length) {
        fragment.appendChild(doc.createTextNode(value.slice(cursor)));
      }
      textNode.parentNode.replaceChild(fragment, textNode);
      return true;
    }

    function enhanceBubble(bubble) {
      if (!bubble || disposed) {
        return false;
      }
      // Two passes, two stamps: the relative-cite pass is done once; the absolute-path pass waits
      // for the workspace context (restored history can render before the root is hydrated).
      var citesDone = bubble.getAttribute(ENHANCED_ATTR) === '1';
      var current = absoluteContext();
      var absolute = current && bubble.getAttribute(ABSOLUTE_ATTR) !== current.stamp ? current : null;
      var withCites = !citesDone && isEnabled();
      if (citesDone && !absolute) {
        return false;
      }
      // Collect text nodes first; the walk must not be disturbed by the
      // replacements we perform afterward.
      var walker = doc.createTreeWalker(bubble, 4 /* NodeFilter.SHOW_TEXT */, null);
      var pending = [];
      var node = walker.nextNode();
      while (node) {
        var value = node.nodeValue;
        if (value && !isInsideSkippableNode(node)
          && ((withCites && /[\w.-]+\.[a-z0-9]+:\d/i.test(value)) || (absolute && /[A-Za-z]:[\\/]|\/[\w.@+~-]+\//.test(value)))) {
          pending.push(node);
        }
        node = walker.nextNode();
      }
      var changed = false;
      for (var i = 0; i < pending.length; i += 1) {
        // Chips and inline code are already path chips: never nest links in them.
        var parent = pending[i].parentNode;
        var inChip = Boolean(absolute && parent && typeof parent.closest === 'function' && parent.closest('code, [data-chat-path-open]'));
        if (enhanceTextNode(pending[i], inChip ? null : absolute, withCites)) {
          changed = true;
        }
      }
      // Stamp synchronously so the observer's async callback skips this bubble
      // (including the mutations our own link injection just produced).
      bubble.setAttribute(ENHANCED_ATTR, '1');
      if (absolute) bubble.setAttribute(ABSOLUTE_ATTR, absolute.stamp);
      return changed;
    }

    function isStreamingArticle(bubble) {
      var article = typeof bubble.closest === 'function' ? bubble.closest('.chat-entry') : null;
      return Boolean(article && article.getAttribute('data-message-status') === 'streaming');
    }

    function enhanceWithin(rootNode) {
      if (disposed || !rootNode || (!isEnabled() && !absoluteContext()) || typeof rootNode.querySelectorAll !== 'function') {
        return 0;
      }
      // Every bubble of a streaming article waits for the settle (below), so a
      // live delta's mutation must not walk the whole turn article for them;
      // the settle flips data-message-status, which schedules this pass again.
      var entry = typeof rootNode.closest === 'function' ? rootNode.closest('.chat-entry') : null;
      if (entry && entry.getAttribute('data-message-status') === 'streaming') {
        return 0;
      }
      // Without a workspace context only the cite stamp matters; with one, a bubble still lacking the absolute stamp is due.
      var current = absoluteContext();
      var due = current ? ':not([' + ENHANCED_ATTR + '="1"][' + ABSOLUTE_ATTR + '="' + current.stamp + '"])' : ':not([' + ENHANCED_ATTR + '="1"])';
      var bubbles = Array.from(rootNode.querySelectorAll(
        '[data-message-role="assistant"] .chat-bubble-markdown' + due
      ));
      if (
        rootNode.matches
        && rootNode.matches('.chat-bubble-markdown' + due)
        && rootNode.closest?.('[data-message-role="assistant"]')
      ) {
        bubbles.unshift(rootNode);
      }
      var count = 0;
      for (var i = 0; i < bubbles.length; i += 1) {
        if (isStreamingArticle(bubbles[i])) {
          continue; // wait until the message settles
        }
        if (enhanceBubble(bubbles[i])) {
          count += 1;
        }
      }
      return count;
    }

    function enhanceAll() {
      var count = 0;
      (timelines.length ? timelines : [chatTimeline]).forEach(function (timeline) { count += enhanceWithin(timeline); });
      return count;
    }

    function collectMutationRoots(records) {
      var sourceRecords = Array.isArray(records) ? records : [];
      for (var recordIndex = 0; recordIndex < sourceRecords.length; recordIndex += 1) {
        var record = sourceRecords[recordIndex];
        var addedNodes = Array.from(record && record.addedNodes || []);
        if (!addedNodes.length && record && record.target) addedNodes.push(record.target);
        for (var nodeIndex = 0; nodeIndex < addedNodes.length; nodeIndex += 1) {
          var node = addedNodes[nodeIndex];
          var element = node && node.nodeType === 1 ? node : node && node.parentElement;
          if (!element) continue;
          pendingEnhanceRoots.add(element.closest?.('.chat-entry') || element);
          if (pendingEnhanceRoots.size > 32) {
            pendingEnhanceRoots.clear();
            timelines.forEach(function (timeline) { pendingEnhanceRoots.add(timeline); });
            return;
          }
        }
      }
    }

    function scheduleEnhanceAll(records) {
      collectMutationRoots(records);
      if (scheduled || disposed) {
        return;
      }
      scheduled = true;
      var run = function runScheduledEnhance() {
        scheduled = false;
        scheduledHandle = null;
        var roots = pendingEnhanceRoots.size ? Array.from(pendingEnhanceRoots) : timelines.slice();
        pendingEnhanceRoots.clear();
        for (var index = 0; index < roots.length; index += 1) {
          try { enhanceWithin(roots[index]); } catch (_error) { /* isolate one malformed subtree */ }
        }
      };
      if (win && typeof win.requestAnimationFrame === 'function') {
        scheduledWithAnimationFrame = true;
        scheduledHandle = win.requestAnimationFrame(run);
      } else if (win && typeof win.setTimeout === 'function') {
        scheduledWithAnimationFrame = false;
        scheduledHandle = win.setTimeout(run, 0);
      } else {
        run();
      }
    }

    // Self-contained, CSS-free feedback at the point of interaction: stamp the
    // clicked link so a dead citation visibly explains itself on hover (title)
    // and exposes a styling hook (data-codebase-cite-error). Also fire the
    // optional notifyError seam for any wired toast surface.
    function markCiteError(anchor, message) {
      notifyError(message, {});
      if (anchor && typeof anchor.setAttribute === 'function') {
        anchor.setAttribute('data-codebase-cite-error', '1');
        anchor.setAttribute('title', message);
      }
    }

    // The split-view pane of the link (W7c: a bound Workspace chat opens in its group).
    function citeTargetPane(anchor) {
      var pane = anchor && typeof anchor.closest === 'function' ? anchor.closest('.chat-pane[data-pane-id]') : null;
      return pane && pane.getAttribute('data-pane-id') === '1' ? 1 : 0;
    }

    function openCitation(citation, anchor) {
      if (!citation) {
        return;
      }
      // Clear any prior failure cue so a retry that now succeeds doesn't keep a
      // stale "couldn't open" tooltip on the link.
      if (anchor && typeof anchor.removeAttribute === 'function') {
        anchor.removeAttribute('data-codebase-cite-error');
      }
      var handled = false;
      try {
        if (win && typeof win.CustomEvent === 'function' && typeof win.dispatchEvent === 'function') {
          var event = new win.CustomEvent('ide:open-file-at-line', {
            detail: { path: citation.path, line: citation.line, column: citation.column || null, pane: citeTargetPane(anchor) },
            bubbles: true,
            cancelable: true,
          });
          // dispatchEvent returns false ONLY when a listener called
          // preventDefault, i.e. the IDE claimed the in-editor navigation. Any
          // future in-editor listener MUST preventDefault to avoid a double-open.
          handled = win.dispatchEvent(event) === false;
        }
      } catch (_error) {
        handled = false;
      }
      appendClientLog('INFO', 'chat.codebase_cite_open', {
        path: citation.path,
        line: citation.line,
        handled: handled,
      });
      if (handled) {
        return;
      }
      // No in-editor listener claimed it: say so on the link. Never hand the
      // cited file to the OS opener.
      appendClientLog('WARN', 'chat.codebase_cite_open_unavailable', { path: citation.path });
      markCiteError(anchor, jt('chat.codebaseCite.openUnavailable', 'Couldn’t open {path} from here.', { path: citation.path }));
    }

    function findCiteAnchor(target) {
      if (!target || typeof target.closest !== 'function') {
        return null;
      }
      var anchor = target.closest('a[href]');
      if (!anchor || !timelines.some(function (timeline) { return timeline.contains(anchor); })) {
        return null;
      }
      if (typeof anchor.closest !== 'function' || !anchor.closest('.chat-bubble-markdown')) {
        return null;
      }
      return anchor;
    }

    function handleClick(event) {
      if (disposed) {
        return;
      }
      var anchor = findCiteAnchor(event && event.target);
      if (!anchor) {
        return;
      }
      var citation = parseCodebaseCiteHref(
        anchor.getAttribute('href'),
        doc && doc.location && doc.location.href
      );
      if (!citation) {
        return; // not ours — let other handlers / default behavior proceed
      }
      event.preventDefault();
      if (typeof event.stopPropagation === 'function') {
        event.stopPropagation();
      }
      openCitation(citation, anchor);
    }

    function openTimeline(timeline) {
      timelines.push(timeline);
      timeline.addEventListener('click', handleClick);
      observer?.observe(timeline, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-message-status'],
      });
    }

    function closeTimeline(timeline) {
      timelines = timelines.filter(function (entry) { return entry !== timeline; });
      timeline.removeEventListener('click', handleClick);
    }

    function attach() {
      if (disposed || !chatTimeline) {
        return function noopDetach() {};
      }
      if (win && typeof win.MutationObserver === 'function') {
        observer = new win.MutationObserver(function onMutations(records) {
          var actionable = Array.from(records || []).filter(function isActionable(record) {
            return record.type !== 'attributes'
              || (
                record.attributeName === 'data-message-status'
                && record.target
                && record.target.getAttribute('data-message-status') !== 'streaming'
              );
          });
          if (actionable.length) scheduleEnhanceAll(actionable);
        });
      }
      openTimeline(chatTimeline);
      stopPaneWatch = watchSideTimelines({ doc: doc, win: win, onClose: closeTimeline,
        onOpen: function (timeline) { openTimeline(timeline); enhanceWithin(timeline); } });
      // The path-open controller publishing the context (or the root hydrating) re-runs the absolute pass over settled bubbles.
      stopContextWatch = typeof shared.onContextChange === 'function' ? shared.onContextChange(enhanceAll) : null;
      enhanceAll();
      return dispose;
    }

    function dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      if (observer && typeof observer.disconnect === 'function') {
        observer.disconnect();
      }
      observer = null;
      if (stopContextWatch) {
        stopContextWatch();
        stopContextWatch = null;
      }
      if (scheduledHandle !== null && win) {
        if (scheduledWithAnimationFrame && typeof win.cancelAnimationFrame === 'function') {
          win.cancelAnimationFrame(scheduledHandle);
        } else if (!scheduledWithAnimationFrame && typeof win.clearTimeout === 'function') {
          win.clearTimeout(scheduledHandle);
        }
      }
      scheduledHandle = null;
      scheduled = false;
      pendingEnhanceRoots.clear();
      stopPaneWatch?.();
      timelines.forEach(closeTimeline);
    }

    return {
      attach: attach,
      dispose: dispose,
      enhanceAll: enhanceAll,
      enhanceBubble: enhanceBubble,
      openCitation: openCitation,
    };
  }

  // Self-installation: wire a default controller against the live DOM, the real
  // workspaceFs bridge, and the feature-flag state. No other module imports
  // this — it is fully decoupled. The observer/listener are only attached once
  // the flag is confirmed ON (read once at boot), so a disabled feature is inert.
  function installSelf(root) {
    var doc = root && root.document;
    if (!doc) {
      return null; // non-browser (test) context
    }
    var enabled = false;
    var absoluteLinks = false;
    var attached = false;
    var controller = null;
    var controllerDispose = null;

    function isEnabled() {
      return enabled === true;
    }

    function ensureAttached() {
      if ((enabled || absoluteLinks) && controller && !attached) {
        attached = true;
        controllerDispose = controller.attach();
      }
    }

    function applyFlagState(state) {
      enabled = Boolean(
        state && state.featureFlags && state.featureFlags.workspace_codebase_context === true
      );
      absoluteLinks = Boolean(state && state.featureFlags);
      ensureAttached();
    }

    // Read the flag once at boot. We deliberately do NOT hold a
    // features.onChanged subscription: this module self-installs outside the
    // shell's cleanup registry, so a live subscription would leak across
    // renderer reloads (and inflate the lifecycle listener counts). Toggling
    // the flag applies on the next reload, which is an acceptable trade for
    // staying fully decoupled.
    function refreshFlag() {
      try {
        var features = root.jennyShell && root.jennyShell.features;
        if (features && typeof features.getState === 'function') {
          Promise.resolve(features.getState()).then(applyFlagState).catch(function noop() {});
        }
      } catch (_error) {
        // best-effort — feature gating just stays off
      }
    }

    function boot() {
      var chatTimeline = doc.getElementById('chatTimeline');
      if (!chatTimeline) {
        return;
      }
      controller = createCodebaseCiteController({
        document: doc,
        window: root,
        chatTimeline: chatTimeline,
        isEnabled: isEnabled,
      });
      // Attach is deferred to refreshFlag()->applyFlagState()->ensureAttached()
      // so the MutationObserver is only created when the feature is enabled.
      refreshFlag();
    }

    function dispose() {
      if (typeof controllerDispose === 'function') {
        controllerDispose();
        controllerDispose = null;
      } else if (controller && typeof controller.dispose === 'function') {
        controller.dispose();
      }
    }

    if (doc.readyState === 'loading') {
      doc.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
    return { boot: boot, dispose: dispose };
  }

  return {
    createCodebaseCiteController: createCodebaseCiteController,
    watchSideTimelines: watchSideTimelines,
    findCodebaseCitations: findCodebaseCitations,
    parseCodebaseCiteHref: parseCodebaseCiteHref,
    buildCodebaseCiteHref: buildCodebaseCiteHref,
    installSelf: installSelf,
  };
});
