/*
 * Bounded runtime-state preservation for structural transcript morphs.
 *
 * Generated markup remains authoritative. Components opt in only when they
 * have a stable source fingerprint; matching components retain their live DOM
 * identity, while small presentation states and focus are captured/restored
 * around the morph. A failed restore is isolated to that component.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory((control) => require('./renderer-tool-detail-body').toggleDetailClamp(control));
    return;
  }
  root.rendererComponentPreservationRegistry = factory((control) => root.rendererToolDetailBody?.toggleDetailClamp(control));
})(typeof globalThis !== 'undefined' ? globalThis : this, function (toggleDetailClamp) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const DEFAULT_CAPTURE_CAP = 64;
  const SCROLLABLE_CODE_SELECTOR = 'pre';
  const IDENTITY_ATTRIBUTES = Object.freeze([
    'data-row-id',
    'data-message-id',
    'data-thread-message-id',
    'data-tool-call-id',
    'data-call-id',
    'data-attachment-id',
  ]);

  function hashText(value) {
    const text = String(value || '');
    let hash = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function matchesSafe(node, selector) {
    try { return Boolean(node?.matches?.(selector)); } catch (_error) { return false; }
  }

  function queryAllSafe(rootNode, selector) {
    if (!rootNode || typeof rootNode.querySelectorAll !== 'function') return [];
    try { return Array.from(rootNode.querySelectorAll(selector)); } catch (_error) { return []; }
  }

  function collectSelfAndDescendants(rootNode, selector) {
    const nodes = matchesSafe(rootNode, selector) ? [rootNode] : [];
    return nodes.concat(queryAllSafe(rootNode, selector));
  }

  function readIdentity(node) {
    for (let current = node; current && current.nodeType === 1; current = current.parentElement) {
      for (const attribute of IDENTITY_ATTRIBUTES) {
        const value = String(current.getAttribute?.(attribute) || '').trim();
        if (value) return `${attribute}:${value}`;
      }
    }
    return '';
  }

  function readMediaSource(node) {
    const declaredSource = String(node?.getAttribute?.('src') || '').trim();
    const childSources = queryAllSafe(node, 'source')
      .map((source) => String(source.getAttribute?.('src') || source.src || '').trim())
      .filter(Boolean);
    if (declaredSource || childSources.length) {
      return [declaredSource, ...childSources].filter(Boolean).join('\x1f');
    }
    return String(node?.currentSrc || node?.src || '').trim();
  }

  function readCodeSource(node) {
    return String(node?.querySelector?.('code')?.textContent || node?.textContent || '').trim();
  }

  function readDetailsSource(node) {
    const summary = String(node?.querySelector?.('summary')?.textContent || '').trim();
    return `${summary}\x1f${String(node?.textContent || '').trim()}`;
  }

  function makeDefaultDefinitions() {
    return [
      {
        name: 'mermaid',
        selector: '.markdown-mermaid-block[data-mermaid-source]',
        tagNames: new Set(['DIV']),
        preserveIdentity: true,
        source(node) { return String(node.getAttribute('data-mermaid-source') || '').trim(); },
      },
      {
        name: 'code',
        selector: '.markdown-code-block',
        tagNames: new Set(['DIV']),
        preserveIdentity: true,
        source: readCodeSource,
      },
      {
        name: 'media',
        selector: 'audio, video',
        tagNames: new Set(['AUDIO', 'VIDEO']),
        preserveIdentity: true,
        source: readMediaSource,
      },
      {
        name: 'artifact-image',
        selector: 'img[data-inv-artifact-image-key]',
        tagNames: new Set(['IMG']),
        preserveIdentity: true,
        source(node) { return String(node.getAttribute('data-inv-artifact-image-key') || '').trim(); },
      },
      {
        name: 'details',
        selector: 'details',
        tagNames: new Set(['DETAILS']),
        preserveIdentity: true,
        source: readDetailsSource,
      },
      {
        name: 'user-questions',
        selector: '.user-questions-block[data-question-ref]',
        preserveIdentity: true,
        source(node) { return String(node.getAttribute('data-question-ref') || '').trim(); },
        capture(node) {
          return queryAllSafe(node, '[data-user-question-id]').map((question) => {
            const otherToggle = question.querySelector?.('[data-user-question-other-toggle]');
            const otherInput = question.querySelector?.('[data-user-question-other-input]');
            const freeText = question.querySelector?.('[data-user-question-free-text]');
            return {
              id: String(question.getAttribute('data-user-question-id') || ''),
              checked: queryAllSafe(question, '[data-user-question-option]:checked').map((input) => String(input.value || '')),
              otherChecked: otherToggle?.checked === true,
              otherOpen: question.querySelector?.('.user-questions-other-option')?.getAttribute('data-open') === 'true',
              otherText: otherInput ? String(otherInput.value || '') : null,
              freeText: freeText ? String(freeText.value || '') : null,
            };
          });
        },
        restore(node, state) {
          const questions = queryAllSafe(node, '[data-user-question-id]');
          for (const saved of Array.isArray(state) ? state : []) {
            const question = questions.find((candidate) => candidate.getAttribute('data-user-question-id') === saved?.id);
            if (!question) continue;
            const checked = new Set(Array.isArray(saved.checked) ? saved.checked.map(String) : []);
            for (const input of queryAllSafe(question, '[data-user-question-option]')) input.checked = checked.has(String(input.value || ''));
            const otherToggle = question.querySelector?.('[data-user-question-other-toggle]');
            const otherInput = question.querySelector?.('[data-user-question-other-input]');
            const freeText = question.querySelector?.('[data-user-question-free-text]');
            if (otherToggle) otherToggle.checked = saved.otherChecked === true;
            // An Other field being typed in stays open across the morph.
            question.querySelector?.('.user-questions-other-option')?.setAttribute('data-open', saved.otherOpen === true ? 'true' : 'false');
            if (otherInput && typeof saved.otherText === 'string') otherInput.value = saved.otherText;
            if (freeText && typeof saved.freeText === 'string') freeText.value = saved.freeText;
          }
          // Restored answers re-count and re-enable Submit (row 157: the card renders it disabled).
          const questionsBlock = globalThis.rendererUserQuestionsBlock
            || (typeof require === 'function' ? require('./renderer-user-questions-block') : null);
          questionsBlock?.syncUserQuestionsState?.(node, { announce: false });
        },
      },
      {
        name: 'expanded-row',
        selector: '.tool-call-row[data-expanded]',
        preserveIdentity: false,
        // A row re-rendered under another transcript view (answers | thinking
        // | everything) is a different source: its new default wins.
        source(node) { return `${readIdentity(node)}${node.getAttribute('data-transcript-view') || ''}`; },
        capture(node) { return node.getAttribute('data-expanded') === 'true'; },
        restore(node, expanded) {
          // A replacement row rendered collapsed and lazy (details not
          // materialized) has an empty body: forcing it open would show an
          // expanded header over nothing. That shape only arises when the old
          // row's expansion was status-driven (awaiting approval) rather than
          // the user's, whose toggle the renderer already honours.
          if (expanded && node.getAttribute('data-tool-details-materialized') === 'false') return;
          node.setAttribute('data-expanded', expanded ? 'true' : 'false');
          // One walk for both sets (timeline-perf 2026-10-04: this restore runs
          // for every tool row of the active turn root on every event, and the
          // `[aria-expanded]:not(.tool-call-row-body *)` selector was its cost).
          // Same members, same document order, same writes as the two queries.
          const toggles = [];
          const bodies = [];
          for (const element of queryAllSafe(node, '[aria-expanded], .tool-call-row-body')) {
            if (element.hasAttribute('data-review-finding-action')) continue; // a finding opens on its own, not with the row
            if (element.hasAttribute('aria-expanded') && !element.parentElement?.closest('.tool-call-row-body')) toggles.push(element);
            if (element.classList.contains('tool-call-row-body')) bodies.push(element);
          }
          for (const toggle of toggles) {
            toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
          }
          for (const body of bodies) {
            if (expanded) body.removeAttribute('inert');
            else body.setAttribute('inert', '');
          }
        },
      },
      {
        name: 'tool-detail-clamp',
        selector: '[data-tool-detail-section]',
        preserveIdentity: false,
        source(node) {
          const copyId = node.querySelector?.('[data-tool-detail-toggle]')?.getAttribute('data-copy-id');
          return copyId ? `${readIdentity(node)}\x1f${copyId}` : '';
        },
        capture(node) {
          return node.querySelector?.('[data-detail-clamped]')?.getAttribute('data-detail-clamped') === 'false';
        },
        restore(node, expanded) {
          const control = node.querySelector?.('[data-tool-detail-toggle]');
          const target = node.querySelector?.('[data-detail-clamped]');
          if (!control || !target) return;
          const current = target.getAttribute('data-detail-clamped') === 'false';
          control.setAttribute('aria-expanded', current ? 'true' : 'false');
          if (current !== expanded) toggleDetailClamp(control);
        },
      },
    ];
  }

  function definitionKey(definition, node) {
    if (!definition || !node) return '';
    let source;
    try { source = String(definition.source?.(node) || '').trim(); } catch (_error) { return ''; }
    if (!source) return '';
    return `component:${definition.name}:${hashText(source)}`;
  }

  // `tagNames` (optional per definition, upper-case): the element tag names
  // the selector can match. Checked before `matches`, because getNodeKey runs
  // for every element a keyed morph visits (~5 selector matches per node,
  // 18% of the renderer's time on a 119-row turn, timeline-perf 2026-09-30).
  // A definition without `tagNames` keeps the full `matches` path; order is
  // unchanged, so the first matching definition still wins.
  function findDefinition(definitions, node, identityOnly) {
    const tagName = String(node?.tagName || '');
    for (const definition of definitions) {
      if (identityOnly && definition.preserveIdentity !== true) continue;
      if (definition.tagNames && !definition.tagNames.has(tagName)) continue;
      if (matchesSafe(node, definition.selector)) return definition;
    }
    return null;
  }

  function captureFocus(rootNode) {
    const doc = rootNode?.ownerDocument || null;
    const active = doc?.activeElement || null;
    if (!active || active === doc.body || !(rootNode === active || rootNode?.contains?.(active))) {
      return null;
    }
    const messageIdentityNode = active.closest?.('[data-message-id]') || null;
    const chatEntry = messageIdentityNode?.closest?.('.chat-entry') || null;
    let anchor = chatEntry && (chatEntry === rootNode || rootNode?.contains?.(chatEntry))
      ? chatEntry
      : active;
    while (anchor && anchor !== rootNode && !readIdentity(anchor)) anchor = anchor.parentElement;
    if (!anchor) anchor = rootNode;
    const path = [];
    for (let node = active; node && node !== anchor; node = node.parentElement) {
      const parent = node.parentElement;
      if (!parent) return null;
      path.unshift(Array.prototype.indexOf.call(parent.children, node));
    }
    return {
      active,
      anchorIdentity: readIdentity(anchor),
      path,
      tagName: String(active.tagName || ''),
      action: String(active.getAttribute?.('data-action') || active.getAttribute?.('data-message-action') || ''),
    };
  }

  function findByIdentity(rootNode, identity) {
    if (!identity) return rootNode;
    const splitAt = identity.indexOf(':');
    const attribute = identity.slice(0, splitAt);
    const value = identity.slice(splitAt + 1);
    return collectSelfAndDescendants(rootNode, `[${attribute}]`)
      .find((node) => String(node.getAttribute?.(attribute) || '') === value) || null;
  }

  function restoreFocus(rootNode, focusState) {
    if (!focusState) return;
    const doc = rootNode?.ownerDocument || null;
    if (focusState.active?.isConnected && (rootNode === focusState.active || rootNode?.contains?.(focusState.active))) {
      return;
    }
    const anchor = findByIdentity(rootNode, focusState.anchorIdentity) || rootNode;
    let target = anchor;
    for (const index of focusState.path) {
      target = target?.children?.[index] || null;
      if (!target) break;
    }
    if (
      !target
      || (focusState.tagName && String(target.tagName || '') !== focusState.tagName)
      || (focusState.action && String(target.getAttribute?.('data-action') || target.getAttribute?.('data-message-action') || '') !== focusState.action)
    ) {
      target = focusState.action
        ? queryAllSafe(anchor, '[data-action], [data-message-action]').find((candidate) => (
          String(candidate.getAttribute?.('data-action') || candidate.getAttribute?.('data-message-action') || '')
            === focusState.action
        )) || anchor
        : anchor;
    }
    if (!target || typeof target.focus !== 'function') return;
    const hadTabindex = target.hasAttribute?.('tabindex') === true;
    const priorTabindex = target.getAttribute?.('tabindex');
    if (!hadTabindex) target.setAttribute?.('tabindex', '-1');
    try { target.focus({ preventScroll: true }); } catch (_error) { target.focus(); }
    if (!hadTabindex) target.removeAttribute?.('tabindex');
    else if (priorTabindex !== null) target.setAttribute?.('tabindex', priorTabindex);
  }

  function createComponentPreservationRegistry(options = {}) {
    const captureCap = Number.isFinite(options.captureCap)
      ? Math.max(1, Math.trunc(options.captureCap))
      : DEFAULT_CAPTURE_CAP;
    const definitions = makeDefaultDefinitions();
    let disposed = false;

    function register(definition) {
      if (disposed || !definition || !definition.name || !definition.selector) return () => {};
      definitions.push(definition);
      return function unregister() {
        const index = definitions.indexOf(definition);
        if (index >= 0) definitions.splice(index, 1);
      };
    }

    function getNodeKey(node) {
      if (disposed || !node || node.nodeType !== 1) return '';
      const definition = findDefinition(definitions, node, true);
      return definitionKey(definition, node);
    }

    function shouldRetainNode(currentNode, nextNode) {
      const currentKey = getNodeKey(currentNode);
      return Boolean(currentKey && currentKey === getNodeKey(nextNode));
    }

    function capture(rootNode) {
      if (disposed || !rootNode) return null;
      const entries = [];
      for (const definition of definitions) {
        if (typeof definition.capture !== 'function' || typeof definition.restore !== 'function') continue;
        const occurrences = new Map();
        // The cap is per definition: 64 tool rows must not spend the budget a
        // later definition (Show more clamps) needs.
        const firstEntry = entries.length;
        for (const node of collectSelfAndDescendants(rootNode, definition.selector)) {
          if (entries.length - firstEntry >= captureCap) break;
          const baseKey = definitionKey(definition, node);
          if (!baseKey) continue;
          const ordinal = occurrences.get(baseKey) || 0;
          occurrences.set(baseKey, ordinal + 1);
          try {
            entries.push({ definition, key: `${baseKey}:${ordinal}`, value: definition.capture(node) });
          } catch (_error) { /* one component must not suppress later captures */ }
        }
      }
      return { entries, focus: captureFocus(rootNode) };
    }

    function restore(rootNode, snapshot, options = {}) {
      if (disposed || !rootNode || !snapshot) return;
      const onError = typeof options.onError === 'function' ? options.onError : null;
      for (const definition of definitions) {
        if (typeof definition.restore !== 'function') continue;
        const occurrences = new Map();
        const byKey = new Map();
        for (const node of collectSelfAndDescendants(rootNode, definition.selector)) {
          const baseKey = definitionKey(definition, node);
          if (!baseKey) continue;
          const ordinal = occurrences.get(baseKey) || 0;
          occurrences.set(baseKey, ordinal + 1);
          byKey.set(`${baseKey}:${ordinal}`, node);
        }
        for (const entry of snapshot.entries || []) {
          if (entry.definition !== definition) continue;
          const node = byKey.get(entry.key);
          if (!node) continue;
          try { definition.restore(node, entry.value); } catch (error) { onError?.(error, definition.name); }
        }
      }
      try { restoreFocus(rootNode, snapshot.focus); } catch (error) { onError?.(error, 'focus'); }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      definitions.length = 0;
    }

    return { capture, dispose, getNodeKey, register, restore, shouldRetainNode };
  }

  // Code blocks keep their scroll, wrap and expand state by ordinal across a patch.
  function captureCodeBlockScroll(rootNode) {
    const blocks = queryAllSafe(rootNode, SCROLLABLE_CODE_SELECTOR);
    const saved = [];
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      const left = Number(block.scrollLeft) || 0;
      const top = Number(block.scrollTop) || 0;
      if (left || top) saved.push({ index, left, top });
    }
    return saved;
  }

  function restoreCodeBlockScroll(rootNode, saved) {
    if (!saved || !saved.length) return;
    const blocks = queryAllSafe(rootNode, SCROLLABLE_CODE_SELECTOR);
    for (const entry of saved) {
      const block = blocks[entry.index];
      if (!block) continue;
      if (entry.left) block.scrollLeft = entry.left;
      if (entry.top) block.scrollTop = entry.top;
    }
  }

  function captureCodeBlockWrapState(rootNode) {
    const blocks = collectSelfAndDescendants(rootNode, '.markdown-code-block');
    const saved = [];
    for (let index = 0; index < blocks.length; index += 1) {
      if (blocks[index].classList?.contains('is-wrapped')) saved.push(index);
    }
    return saved;
  }

  function restoreCodeBlockWrapState(rootNode, saved) {
    if (!saved || !saved.length) return;
    const blocks = collectSelfAndDescendants(rootNode, '.markdown-code-block');
    for (const index of saved) {
      const block = blocks[index];
      if (!block) continue;
      block.classList.add('is-wrapped');
      block.querySelector('.inv-codeblock-wrap-toggle')?.setAttribute('aria-pressed', 'true');
    }
  }

  function captureCodeBlockExpandState(rootNode) {
    const blocks = collectSelfAndDescendants(rootNode, '.markdown-code-block');
    const saved = [];
    for (let index = 0; index < blocks.length; index += 1) {
      const classList = blocks[index].classList;
      if (classList?.contains('collapsible') && !classList.contains('collapsed')) saved.push(index);
    }
    return saved;
  }

  function restoreCodeBlockExpandState(rootNode, saved) {
    if (!saved || !saved.length) return;
    const blocks = collectSelfAndDescendants(rootNode, '.markdown-code-block');
    for (const index of saved) {
      const block = blocks[index];
      if (!block?.classList?.contains('collapsible')) continue;
      block.classList.remove('collapsed');
      const overlay = block.querySelector?.('.markdown-code-expand-overlay');
      overlay?.setAttribute('aria-expanded', 'true');
      overlay?.setAttribute('aria-label', jt('chat.streamPatch.showLessCode', 'Show less code'));
      const label = overlay?.querySelector?.('span');
      if (label) label.textContent = jt('chat.streamPatch.showLess', 'Show less');
    }
  }

  return {
    DEFAULT_CAPTURE_CAP,
    captureCodeBlockExpandState,
    captureCodeBlockScroll,
    captureCodeBlockWrapState,
    createComponentPreservationRegistry,
    hashText,
    restoreCodeBlockExpandState,
    restoreCodeBlockScroll,
    restoreCodeBlockWrapState,
  };
});
