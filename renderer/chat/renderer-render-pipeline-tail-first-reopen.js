/* renderer/chat/renderer-render-pipeline-tail-first-reopen.js
 *
 * Tail-first cold reopen (row 236 W2.1; flag chat_tail_first_reopen, default on,
 * JENNY_ENABLE_CHAT_TAIL_FIRST_REOPEN=0 mounts every article as before).
 *
 * The full render that switches a pane to a chat with more articles than the
 * virtualizer's DOM-window threshold mounts only the newest TAIL_ARTICLE_COUNT
 * articles and every pinned one. Each older settled article goes into the
 * timeline as a shell: its own opening tag (so its id, role, classes and
 * predicted min-height are the article's), marked data-virtualized="true",
 * holding the same text-only placeholder the virtualizer writes. The entry
 * store adopts the shells in the same task, indexed by message, row and
 * tool-call id, so scrolling up, focus, find-in-chat and citation jumps
 * rebuild a shell through requestEntryMarkup exactly like an article the
 * virtualizer unmounted itself.
 *
 * Never a shell: an article built for the active turn's row-list capture, an
 * article of the active or live turn, of a turn with a row that needs a pin
 * (rowRequiresPin: live or parked approvals, questions, running rows), one
 * whose markup carries an approval, a streaming bubble or live form state,
 * and one with no predicted height (a shell needs a height to hold).
 *
 * The article markup is built as before (the thread tree needs it); what the
 * shells save is the DOM parse, the layout and the post-render decoration of
 * every older article. The shell summary is the message's raw text, escaped:
 * never markup.
 *
 * Also the virtualized-article source: the last full render's article builder,
 * which every rebuild of a shell or an unmounted article reads.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-render-pipeline-projection-cache'),
      require('./renderer-chat-timeline-virtualizer-entry-store'),
      require('./renderer-chat-timeline-virtualizer')
    );
    return;
  }
  root.rendererRenderPipelineTailFirstReopen = factory(
    root.rendererRenderPipelineProjectionCacheUtils,
    root.rendererChatTimelineVirtualizerEntryStore,
    root.rendererChatTimelineVirtualizer
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (projectionCacheUtils, entryStoreUtils, virtualizerUtils) {
  'use strict';

  const TAIL_ARTICLE_COUNT = 32;
  const VIRT_THRESHOLD = Number(virtualizerUtils?.VIRT_THRESHOLD) || 80;
  const PREVIEW_TEXT_CAP = Number(entryStoreUtils?.SEMANTIC_PREVIEW_CAP) || 512;
  // Markup the virtualizer itself never unmounts (its approval pin and live-state
  // selectors), plus a streaming bubble: an article holding any of it mounts.
  const PINNED_MARKUP = Object.freeze([
    'approval-gap-row', 'tool-approval-block', 'data-approval-id', 'data-approval-state',
    'chat-bubble-streaming', 'data-streaming-message-id', 'data-virtualizer-pin-live',
    '<textarea', '<input', '<select', '<audio', '<video', 'contenteditable',
  ]);
  const ROW_ID_PATTERN = /\sdata-row-id="([^"]*)"/g;
  const TOOL_CALL_ID_PATTERN = /\sdata-(?:tool-call-id|call-id)="([^"]*)"/g;
  const ENTITY_PATTERN = /&(amp|lt|gt|quot|#39);/g;
  const ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': '\'' });

  const rowRequiresPin = typeof projectionCacheUtils?.rowRequiresPin === 'function'
    ? projectionCacheUtils.rowRequiresPin
    : function noRowPins() { return false; };

  function decodeAttribute(value) {
    return String(value || '').replace(ENTITY_PATTERN, (match, name) => ENTITIES[name]).trim();
  }

  function readAttribute(openTag, name) {
    const match = new RegExp('\\s' + name + '="([^"]*)"').exec(openTag);
    return match ? decodeAttribute(match[1]) : '';
  }

  function collectIds(markup, pattern) {
    const ids = [];
    pattern.lastIndex = 0;
    for (let match = pattern.exec(markup); match; match = pattern.exec(markup)) {
      const id = decodeAttribute(match[1]);
      if (id && ids.indexOf(id) < 0) ids.push(id);
    }
    return ids;
  }

  function isWhitespace(text) {
    return !String(text).trim();
  }

  // options: projectionContext, threadTree, editingMessageId, selectionModeActive, threshold, tailCount.
  function createTailFirstPass(options) {
    const opts = options || {};
    const projectionContext = opts.projectionContext || null;
    const threshold = Number.isFinite(opts.threshold) ? opts.threshold : VIRT_THRESHOLD;
    const tailCount = Number.isFinite(opts.tailCount) ? opts.tailCount : TAIL_ARTICLE_COUNT;
    const records = [];
    const prebuiltShells = new Map();
    const editingMessageId = String(opts.editingMessageId || '').trim();
    const selectionModeActive = opts.selectionModeActive === true;

    function turnIdFor(messageId, openTag) {
      return String(projectionContext?.turnIdByMessageId?.get?.(messageId) || (openTag ? readAttribute(openTag, 'data-turn-id') : '') || '').trim();
    }

    function isPinnedTurn(turnId) {
      if (!turnId) return false;
      if (turnId === String(projectionContext?.activeTurnId || '').trim()
        || turnId === String(projectionContext?.liveTurnId || '').trim()) return true;
      const rows = projectionContext?.rowsByTurnId?.get?.(turnId);
      return Array.isArray(rows) && rows.some(rowRequiresPin);
    }

    // Pre-compute eligible older settled article ids from the thread tree so
    // builders can emit placeholder shells directly without rendering markdown
    // or row HTML for hundreds of off-screen articles (row 203 C2).
    const candidateShellIds = new Set();
    if (!selectionModeActive && opts.threadTree && Array.isArray(opts.threadTree.roots)) {
      const coalesceUtils = globalThis.rendererTurnArticleCoalesceUtils || null;
      const bubbleActions = globalThis.chatBubbleActionUtils
        || (typeof require === 'function' ? (() => { try { return require('./chat-bubble-action-utils'); } catch { return null; } })() : null);
      const isNodeExpanded = typeof opts.isNodeExpanded === 'function' ? opts.isNodeExpanded : null;
      const hiddenAppTurns = new Set(['handoff_preparation', 'wake']);
      const articleIds = [];
      const stack = [];
      let unknownExpansion = false;
      for (let i = opts.threadTree.roots.length - 1; i >= 0; i -= 1) stack.push(opts.threadTree.roots[i]);
      while (stack.length) {
        const node = stack.pop();
        if (!node) continue;
        const msg = node.message;
        const id = String(msg?.id || node.id || '').trim();
        const appTurn = msg && typeof bubbleActions?.resolveApplicationTurnKind === 'function'
          ? bubbleActions.resolveApplicationTurnKind(msg)
          : String(msg?.metadata?.application_turn || msg?.metadata?.applicationTurn || '').trim();
        if (id && msg && msg.kind !== 'tool_result' && msg.kind !== 'steer' && !hiddenAppTurns.has(appTurn)) {
          let skipSibling = false;
          if (msg.role === 'assistant' && projectionContext && typeof coalesceUtils?.deriveTurnArticleAnchorMessageId === 'function') {
            const tid = turnIdFor(id, '');
            const rows = tid ? projectionContext.rowsByTurnId?.get?.(tid) : null;
            const anchor = tid && rows ? coalesceUtils.deriveTurnArticleAnchorMessageId(tid, rows, projectionContext) : '';
            if (anchor && anchor !== id) skipSibling = true;
          }
          if (!skipSibling) articleIds.push({ id, msg });
        }
        if (Array.isArray(node.children) && node.children.length > 0) {
          if (!isNodeExpanded) {
            unknownExpansion = true;
            break;
          }
          if (isNodeExpanded(node)) {
            for (let c = node.children.length - 1; c >= 0; c -= 1) stack.push(node.children[c]);
          }
        }
      }
      if (!unknownExpansion && articleIds.length > threshold) {
        const limit = articleIds.length - tailCount;
        for (let i = 0; i < limit; i += 1) {
          const { id, msg } = articleIds[i];
          if (id === editingMessageId) continue;
          if (msg.status === 'streaming' || msg.status === 'pending' || msg.status === 'sending') continue;
          if (Array.isArray(msg.attachments) && msg.attachments.length > 0) continue;
          const tid = turnIdFor(id, '');
          if (isPinnedTurn(tid)) continue;
          candidateShellIds.add(id);
        }
      }
    }

    function buildPlaceholder(role, status, rawText) {
      const semanticPreview = entryStoreUtils.formatSemanticPreview(role, status, rawText);
      return { semanticPreview, innerHtml: entryStoreUtils.buildPlaceholderHtml(semanticPreview) };
    }

    // The raw text the shell summary reads: a turn article's assistant messages, else the message.
    function rawTextFor(message, turnId) {
      const turn = turnId ? projectionContext?.turnById?.get?.(turnId) : null;
      const ids = String(message?.role || '') === 'assistant' && Array.isArray(turn?.source_message_ids)
        ? turn.source_message_ids : [];
      const parts = [];
      let length = 0;
      for (let index = 0; index < ids.length && length <= PREVIEW_TEXT_CAP; index += 1) {
        const source = projectionContext?.messageById?.get?.(ids[index]);
        if (!source || source.role !== 'assistant' || source.kind === 'tool_use' || source.kind === 'tool_result') continue;
        if (typeof source.content !== 'string' || !source.content.trim()) continue;
        parts.push(source.content);
        length += source.content.length + 1;
      }
      return parts.length ? parts.join(' ') : String(typeof message?.content === 'string' ? message.content : '');
    }

    function shellFor(record) {
      if (record.pinned) return null;
      const html = record.html;
      const open = html.indexOf('<article');
      const tagEnd = open < 0 ? -1 : html.indexOf('>', open);
      const close = html.lastIndexOf('</article>');
      if (tagEnd < 0 || close < tagEnd || !isWhitespace(html.slice(0, open)) || !isWhitespace(html.slice(close + 10))) return null;
      const openTag = html.slice(open, tagEnd + 1);
      const inner = html.slice(tagEnd + 1, close);
      if (inner.indexOf('<article') >= 0 || /\sdata-virtualized=/.test(openTag)) return null;
      if (!(Number(readAttribute(openTag, 'data-predicted-height')) > 0)) return null;
      const messageId = readAttribute(openTag, 'data-message-id');
      const turnId = messageId ? turnIdFor(messageId, openTag) : '';
      if (!messageId || isPinnedTurn(turnId)) return null;
      // The markup scan is the costly check, so it runs last.
      if (PINNED_MARKUP.some((marker) => inner.indexOf(marker) >= 0)) return null;
      const semanticPreview = entryStoreUtils.formatSemanticPreview(readAttribute(openTag, 'data-message-role'),
        readAttribute(openTag, 'data-message-status'), rawTextFor(record.message, turnId));
      return {
        messageId,
        markup: openTag.slice(0, -1) + ' data-virtualized="true">' + entryStoreUtils.buildPlaceholderHtml(semanticPreview) + '</article>',
        shell: { rowIds: collectIds(inner, ROW_ID_PATTERN), toolCallIds: collectIds(inner, TOOL_CALL_ID_PATTERN), semanticPreview },
      };
    }

    // Records each article in build order (the order the thread tree writes them).
    function wrap(buildArticle) {
      return function tailFirstBuildArticle(message, renderOptions) {
        const messageId = String(message?.id || '').trim();
        const pinned = Array.isArray(renderOptions?.rowListSegmentSink);
        if (!pinned && messageId && candidateShellIds.has(messageId)) {
          const sink = { buildPlaceholder, shell: null };
          const html = buildArticle(message, { ...(renderOptions || {}), tailFirstShell: sink });
          if (sink.shell && typeof html === 'string' && html.indexOf('data-virtualized="true"') >= 0) {
            prebuiltShells.set(messageId, sink.shell);
            return html;
          }
          if (typeof html === 'string' && /^\s*<article[\s>]/.test(html)) {
            records.push({ message, html, pinned: false });
          }
          return html;
        }
        const html = buildArticle(message, renderOptions);
        if (typeof html === 'string' && /^\s*<article[\s>]/.test(html)) {
          records.push({ message, html, pinned });
        }
        return html;
      };
    }

    // The timeline markup with each older settled article swapped for its shell:
    // { html, shells } where shells (null when none) maps message id -> index data.
    function finish(html) {
      if (typeof html !== 'string') return { html, shells: null };
      const totalArticles = prebuiltShells.size + records.length;
      if (totalArticles <= threshold) return { html, shells: prebuiltShells.size ? prebuiltShells : null };
      if (prebuiltShells.size > 0 && records.length <= tailCount) {
        return { html, shells: prebuiltShells };
      }
      const shells = new Map(prebuiltShells);
      const parts = [];
      let cursor = 0;
      const limit = Math.max(0, records.length - tailCount);
      for (let index = 0; index < limit; index += 1) {
        const shell = shellFor(records[index]);
        const at = shell && !shells.has(shell.messageId) ? html.indexOf(records[index].html, cursor) : -1;
        // An article the tree did not write as built: stop here, so a miss never rescans the timeline.
        if (shell && !shells.has(shell.messageId) && at < 0) break;
        if (at < 0) continue;
        parts.push(html.slice(cursor, at), shell.markup);
        cursor = at + records[index].html.length;
        shells.set(shell.messageId, shell.shell);
      }
      if (parts.length === 0) return { html, shells: shells.size ? shells : null };
      parts.push(html.slice(cursor));
      return { html: parts.join(''), shells };
    }

    return { wrap, finish };
  }

  // The article builder and messages of the last full render (render-effects
  // remembers them): the virtualizer's requestEntryMarkup rebuilds a shell, or
  // an article it unmounted past its string cache, from them.
  function createVirtualizedArticleSource() {
    let latestVirtualizedArticleContext = null;

    function remember(buildArticle, messages) {
      const messageById = new Map();
      for (let index = 0; index < messages.length; index += 1) {
        const messageId = String(messages[index]?.id || '').trim();
        if (messageId && !messageById.has(messageId)) messageById.set(messageId, messages[index]);
      }
      latestVirtualizedArticleContext = { buildArticle, messageById };
    }

    function buildInnerHtml(entryEl) {
      const messageId = String(entryEl?.getAttribute?.('data-message-id') || '').trim();
      const context = latestVirtualizedArticleContext;
      const message = messageId ? context?.messageById?.get?.(messageId) : null;
      if (!message || typeof context?.buildArticle !== 'function') return '';
      const articleMarkup = String(context.buildArticle(message) || '').trim();
      const doc = entryEl?.ownerDocument || (typeof document !== 'undefined' ? document : null);
      const template = doc?.createElement?.('template') || null;
      if (!articleMarkup || !template) return '';
      template.innerHTML = articleMarkup;
      return String(template.content?.querySelector?.('.chat-entry[data-message-id]')?.innerHTML || '');
    }

    function clear() {
      latestVirtualizedArticleContext = null;
    }

    return { remember, buildInnerHtml, clear };
  }

  return { TAIL_ARTICLE_COUNT, createTailFirstPass, createVirtualizedArticleSource };
});
