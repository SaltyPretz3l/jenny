/*
 * renderer/chat/chat-scroll-utils.js — pure scroll-state helpers (UMD)
 *
 * Scroll anchoring is renderer-driven, not browser-driven. The transcript
 * explicitly disables browser overflow anchoring in styles/chat-thread.css.
 * renderer/shell/renderer-viewport-utils.js calls getScrollBehavior()
 * per-scroll to respect reduced-motion, active streaming, and follow-latest
 * state.  This module supplies the heuristics; the viewport controller owns
 * the actual scroll calls.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.chatScrollUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_SCROLL_FOLLOW_THRESHOLD = 48;
  const DEFAULT_LOGICAL_ANCHOR_CAP = 32;
  const MIN_RESTORE_SHIFT_PX = 1;
  const LOGICAL_ROW_SELECTOR = '[data-row-id]';
  const LOGICAL_ENTRY_FALLBACK_SELECTOR = '.chat-entry[data-message-id]';
  // Rows after the anchor (same message) kept as fallbacks for an anchor row
  // that loses its box, e.g. reasoning rows hiding at turn end (2026-11-12).
  const ANCHOR_FOLLOWER_CAP = 2;
  // Blocks inside a row: a long answer is one row taller than the viewport (2026-12-06).
  const ANCHOR_BLOCK_SELECTOR = 'p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, table, figure, hr, .chat-stream-unit';

  function getLatestUserMessageId(messages) {
    const list = Array.isArray(messages) ? messages : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (String(list[index] && list[index].role || '') === 'user') {
        return String(list[index].id || '');
      }
    }
    return '';
  }

  function isNearBottom(metrics, threshold = DEFAULT_SCROLL_FOLLOW_THRESHOLD) {
    const scrollTop = Number(metrics && metrics.scrollTop) || 0;
    const scrollHeight = Number(metrics && metrics.scrollHeight) || 0;
    const clientHeight = Number(metrics && metrics.clientHeight) || 0;
    return scrollHeight - (scrollTop + clientHeight) <= threshold;
  }

  function deriveFollowLatestFromScroll(metrics, threshold = DEFAULT_SCROLL_FOLLOW_THRESHOLD) {
    return isNearBottom(metrics, threshold);
  }

  function shouldAutoScrollThread(options) {
    const settings = options || {};
    if (settings.forceBottom) {
      return true;
    }
    return Boolean(settings.followLatest) && settings.thinkingAutoScroll !== false;
  }

  function readLogicalRowIdentity(node) {
    const rowId = String(node?.getAttribute?.('data-row-id') || '').trim();
    const parentMessageId = String(
      node?.closest?.('.chat-entry[data-message-id]')?.getAttribute?.('data-message-id') || ''
    ).trim();
    if (rowId) return { kind: 'row', id: rowId, parentMessageId };
    const messageId = String(node?.getAttribute?.('data-message-id') || '').trim();
    return messageId ? { kind: 'message', id: messageId, parentMessageId: messageId } : null;
  }

  function isVolatileApprovalRow(node) {
    return String(node?.getAttribute?.('data-row-kind') || '').trim() === 'approval_gap';
  }

  function findMessageEntry(rootNode, messageId) {
    const normalizedId = String(messageId || '').trim();
    if (!normalizedId || !rootNode || typeof rootNode.querySelectorAll !== 'function') return null;
    try {
      return Array.from(rootNode.querySelectorAll(LOGICAL_ENTRY_FALLBACK_SELECTOR))
        .find((node) => String(node?.getAttribute?.('data-message-id') || '').trim() === normalizedId)
        || null;
    } catch (_error) {
      return null;
    }
  }

  function collectLogicalRows(rootNode, options = {}) {
    if (!rootNode || typeof rootNode.querySelectorAll !== 'function') return [];
    try {
      if (options.preferEntries === true) {
        return Array.from(rootNode.querySelectorAll(LOGICAL_ENTRY_FALLBACK_SELECTOR));
      }
      const rowNodes = Array.from(rootNode.querySelectorAll(LOGICAL_ROW_SELECTOR));
      const candidates = rowNodes.length
        ? rowNodes
        : Array.from(rootNode.querySelectorAll(LOGICAL_ENTRY_FALLBACK_SELECTOR));
      const seen = new Set();
      return candidates.filter((node) => {
        const identity = readLogicalRowIdentity(node);
        if (!identity) return false;
        const key = `${identity.kind}:${identity.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    } catch (_error) {
      return [];
    }
  }

  function createLogicalScrollAnchorRegistry(options = {}) {
    const cap = Number.isFinite(options.cap)
      ? Math.max(1, Math.trunc(options.cap))
      : DEFAULT_LOGICAL_ANCHOR_CAP;
    const threshold = Number.isFinite(options.threshold)
      ? Math.max(0, Number(options.threshold))
      : DEFAULT_SCROLL_FOLLOW_THRESHOLD;
    const preferEntries = options.preferEntries === true;
    const refineEntries = preferEntries && options.refineEntries === true;
    const getContentGeneration = typeof options.getContentGeneration === 'function'
      ? options.getContentGeneration
      : null;
    const anchors = new Map();
    let captureRowCache = null;
    let disposed = false;

    function getMetrics(container) {
      return {
        scrollTop: Number(container?.scrollTop) || 0,
        scrollHeight: Number(container?.scrollHeight) || 0,
        clientHeight: Number(container?.clientHeight) || 0,
      };
    }

    function getRect(node) {
      try { return node?.getBoundingClientRect?.() || null; } catch (_error) { return null; }
    }

    function findFirstVisibleIndex(rows, containerTop) {
      if (!rows.length) return -1;
      if (!preferEntries) {
        return rows.findIndex((candidate) => {
          const rect = getRect(candidate);
          return rect && rect.bottom > containerTop;
        });
      }
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const rect = getRect(rows[middle]);
        if (!rect) {
          return rows.findIndex((candidate) => {
            const fallbackRect = getRect(candidate);
            return fallbackRect && fallbackRect.bottom > containerTop;
          });
        }
        if (rect.bottom > containerTop) high = middle;
        else low = middle + 1;
      }
      return low < rows.length ? low : -1;
    }

    function isRetainedAnchorNode(rootNode, node, identity) {
      if (!rootNode || !node || !identity) return false;
      try {
        if (rootNode !== node && !rootNode.contains?.(node)) return false;
      } catch (_error) {
        return false;
      }
      const currentIdentity = readLogicalRowIdentity(node);
      return currentIdentity?.kind === identity.kind && currentIdentity.id === identity.id;
    }

    function touch(key, value) {
      anchors.delete(key);
      anchors.set(key, value);
      while (anchors.size > cap) {
        anchors.delete(anchors.keys().next().value);
      }
    }

    function collectCaptureRows(rootNode) {
      if (!getContentGeneration) return collectLogicalRows(rootNode, { preferEntries });
      const generation = getContentGeneration();
      if (
        captureRowCache
        && captureRowCache.generation === generation
        && captureRowCache.rootNode === rootNode
      ) {
        return captureRowCache.rows;
      }
      const rows = collectLogicalRows(rootNode, { preferEntries });
      captureRowCache = { generation, rootNode, rows };
      return rows;
    }

    function capture(key, container, rootNode = container) {
      const normalizedKey = String(key || '').trim();
      if (disposed || !normalizedKey || !container) return false;
      const metrics = getMetrics(container);
      const containerRect = getRect(container);
      const rows = collectCaptureRows(rootNode);
      let row = null;
      let rowIndex = -1;
      if (containerRect) {
        rowIndex = findFirstVisibleIndex(rows, containerRect.top);
        if (rowIndex >= 0 && isVolatileApprovalRow(rows[rowIndex])) {
          const nextDurableIndex = rows.findIndex((candidate, index) => (
            index > rowIndex && !isVolatileApprovalRow(candidate)
          ));
          if (nextDurableIndex >= 0) {
            rowIndex = nextDurableIndex;
          } else {
            for (let index = rowIndex - 1; index >= 0; index -= 1) {
              if (!isVolatileApprovalRow(rows[index])) {
                rowIndex = index;
                break;
              }
            }
          }
        }
        if (rowIndex >= 0) row = rows[rowIndex];
      }
      // Refine only the located article, never scan every transcript row.
      // Keep its offset separately so a removed interior row has a safe fallback.
      const parentRect = getRect(row);
      let siblings = rows.slice(rowIndex + 1, rowIndex + 1 + ANCHOR_FOLLOWER_CAP);
      if (refineEntries && row && containerRect) {
        const interiorRows = collectLogicalRows(row);
        const interiorIndex = interiorRows.findIndex((candidate) => {
          if (isVolatileApprovalRow(candidate)) return false;
          const rect = getRect(candidate);
          return rect && rect.bottom > containerRect.top && rect.bottom > rect.top;
        });
        if (interiorIndex >= 0) {
          row = interiorRows[interiorIndex];
          siblings = interiorRows.slice(interiorIndex + 1);
        }
      }
      const identity = readLogicalRowIdentity(row);
      const rowRect = getRect(row);
      touch(normalizedKey, {
        identity,
        node: row,
        block: captureBlock(row, rowRect, containerRect),
        followers: identity?.kind === 'row' && containerRect
          ? captureFollowers(siblings, identity.parentMessageId, containerRect) : [],
        rowIndex,
        offset: rowRect && containerRect ? Number(rowRect.top - containerRect.top) || 0 : 0,
        parentOffset: refineEntries && parentRect && containerRect
          ? Number(parentRect.top - containerRect.top) || 0 : null,
        rawScrollTop: metrics.scrollTop,
        nearBottom: isNearBottom(metrics, threshold),
      });
      return true;
    }

    // Memoised per content generation; a same-task re-render shows as its last block leaving.
    let blockCache = null;
    function queryBlocks(row) {
      const generation = getContentGeneration?.();
      const last = blockCache?.blocks[blockCache.blocks.length - 1];
      if (generation === undefined || !blockCache || blockCache.row !== row || blockCache.generation !== generation
        || (last && !row.contains(last))) {
        blockCache = { row, generation, blocks: row?.querySelectorAll?.(ANCHOR_BLOCK_SELECTOR) || [] };
      }
      return blockCache.blocks;
    }

    // A row starting above the viewport anchors on its first block starting at
    // or below the top. Block tops rise in document order: binary search.
    function captureBlock(row, rowRect, containerRect) {
      if (!row || !rowRect || !containerRect || !(rowRect.top < containerRect.top)) return null;
      const blocks = queryBlocks(row);
      if (!blocks.length) return null;
      let low = 0;
      let high = blocks.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const rect = getRect(blocks[middle]);
        // A hidden block has no box and breaks the order: scan instead.
        if (!rect || !(rect.bottom > rect.top)) {
          low = Array.prototype.findIndex.call(blocks, (block) => {
            const box = getRect(block);
            return box && box.bottom > box.top && box.top >= containerRect.top;
          });
          if (low < 0) return null;
          break;
        }
        if (rect.top >= containerRect.top) high = middle;
        else low = middle + 1;
      }
      const index = Math.min(low, blocks.length - 1);
      const rect = getRect(blocks[index]);
      if (!rect || !(rect.bottom > rect.top)) return null;
      return { node: blocks[index], index, offset: Number(rect.top - containerRect.top) || 0 };
    }

    // The captured block, or the block at its index when the row re-rendered.
    function resolveBlock(row, block) {
      const node = row.contains?.(block.node) ? block.node : queryBlocks(row)[block.index];
      const rect = getRect(node);
      return rect && rect.bottom > rect.top ? node : null;
    }

    function captureFollowers(candidates, parentMessageId, containerRect) {
      const followers = [];
      for (let index = 0; index < candidates.length && followers.length < ANCHOR_FOLLOWER_CAP; index += 1) {
        const node = candidates[index];
        const identity = readLogicalRowIdentity(node);
        const rect = getRect(node);
        if (identity?.kind !== 'row' || identity.parentMessageId !== parentMessageId) continue;
        if (!rect || !(rect.bottom > rect.top) || isVolatileApprovalRow(node)) continue;
        followers.push({ identity, node, offset: Number(rect.top - containerRect.top) || 0 });
      }
      return followers;
    }

    function findBoxedFollower(rootNode, anchor) {
      return (anchor.followers || []).find((follower) => {
        if (!isRetainedAnchorNode(rootNode, follower.node, follower.identity)) return false;
        const rect = getRect(follower.node);
        return rect && rect.bottom > rect.top;
      }) || null;
    }

    // HB-005: a restore whose anchor did not move (the mutation landed below
    // it -- the streaming tail) must not write. A sub-pixel rewrite can still
    // fire a scroll event, the coordinator re-captures a fractionally different
    // offset, and the next restore writes again: a scroll event per render.
    function writeScrollTop(container, value) {
      const next = Math.max(0, Number(value) || 0);
      if (Math.abs(next - (Number(container.scrollTop) || 0)) < MIN_RESTORE_SHIFT_PX) return false;
      container.scrollTop = next;
      return true;
    }

    function restore(key, container, rootNode = container) {
      const normalizedKey = String(key || '').trim();
      if (disposed || !normalizedKey || !container) return 'unavailable';
      const anchor = anchors.get(normalizedKey);
      if (!anchor) return 'missing';
      touch(normalizedKey, anchor);
      if (anchor.nearBottom) {
        writeScrollTop(container, (Number(container.scrollHeight) || 0) - (Number(container.clientHeight) || 0));
        return 'near_bottom';
      }
      let rows = null;
      let target = isRetainedAnchorNode(rootNode, anchor.node, anchor.identity)
        ? anchor.node
        : null;
      if (!target && refineEntries && anchor.identity?.kind === 'row') {
        const parent = findMessageEntry(rootNode, anchor.identity.parentMessageId);
        target = collectLogicalRows(parent).find((row) => (
          readLogicalRowIdentity(row)?.id === anchor.identity.id
        )) || null;
      }
      if (!target && anchor.identity) {
        rows = collectLogicalRows(rootNode, { preferEntries });
        target = rows.find((row) => {
          const identity = readLogicalRowIdentity(row);
          return identity?.kind === anchor.identity.kind && identity.id === anchor.identity.id;
        }) || null;
      }
      let outcome = 'logical';
      if (!target && anchor.identity?.parentMessageId) {
        target = findMessageEntry(rootNode, anchor.identity.parentMessageId);
        outcome = target ? 'parent' : outcome;
      }
      // Older anchors without a parent identity retain the historical nearest
      // fallback. New row anchors never jump to an unrelated row when their
      // virtualized interior is temporarily absent.
      if (!target && !anchor.identity?.parentMessageId) {
        if (!rows) rows = collectLogicalRows(rootNode, { preferEntries });
      }
      if (!target && !anchor.identity?.parentMessageId && rows.length && anchor.rowIndex >= 0) {
        target = rows[Math.min(anchor.rowIndex, rows.length - 1)];
        outcome = 'nearest';
      }
      // A retained row that lost its box (a reasoning row the transcript view
      // hides) restores against the next captured row that kept one, so rows
      // hidden above it are compensated; else against its parent entry.
      let followerOffset = null;
      if (target && outcome === 'logical' && anchor.identity?.kind === 'row' && anchor.identity.parentMessageId) {
        const rowRect = getRect(target);
        const follower = !rowRect || !(rowRect.bottom > rowRect.top) ? findBoxedFollower(rootNode, anchor) : null;
        if (follower) {
          target = follower.node;
          outcome = 'sibling';
          followerOffset = follower.offset;
        } else if (!rowRect || !(rowRect.bottom > rowRect.top)) {
          const parent = findMessageEntry(rootNode, anchor.identity.parentMessageId);
          if (parent) {
            target = parent;
            outcome = 'parent';
          }
        }
      }
      let blockOffset = null;
      if (target && outcome === 'logical' && anchor.block) {
        const block = resolveBlock(target, anchor.block);
        if (block) {
          target = block;
          blockOffset = anchor.block.offset;
        }
      }
      const containerRect = getRect(container);
      const targetRect = getRect(target);
      if (target && containerRect && targetRect) {
        const capturedOffset = followerOffset !== null ? followerOffset
          : blockOffset !== null ? blockOffset
            : outcome === 'parent' && anchor.parentOffset !== null ? anchor.parentOffset : anchor.offset;
        writeScrollTop(container, (Number(container.scrollTop) || 0)
          + (Number(targetRect.top - containerRect.top) || 0) - capturedOffset);
        return outcome;
      }
      writeScrollTop(container, anchor.rawScrollTop);
      return 'raw';
    }

    function clear(key) {
      if (key === undefined) anchors.clear();
      else anchors.delete(String(key || '').trim());
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      anchors.clear();
      captureRowCache = null;
      blockCache = null;
    }

    return {
      capture,
      clear,
      dispose,
      restore,
      size() { return anchors.size; },
    };
  }

  // Telemetry: the distinct row kinds on screen (first 200 rows scanned).
  function readViewportRowKinds(scrollContainer, timelineContainer, max) {
    if (!timelineContainer?.querySelectorAll || !scrollContainer?.getBoundingClientRect) return [];
    let viewportRect;
    let rows;
    try {
      viewportRect = scrollContainer.getBoundingClientRect();
      rows = timelineContainer.querySelectorAll('.chat-row[data-row-kind]');
    } catch (_error) {
      return [];
    }
    const kinds = [];
    const seen = new Set();
    for (let index = 0; index < rows.length && index < 200 && kinds.length < max; index += 1) {
      let rect;
      try { rect = rows[index]?.getBoundingClientRect?.(); } catch (_error2) { rect = null; }
      if (!rect || rect.bottom <= viewportRect.top || rect.top >= viewportRect.bottom) continue;
      const kind = String(rows[index]?.getAttribute?.('data-row-kind') || '').trim();
      if (!kind || seen.has(kind)) continue;
      seen.add(kind);
      kinds.push(kind);
    }
    return kinds;
  }

  // A chat's reading position while the reader is in another chat: the entry at
  // the viewport top and its offset. Plain data (no DOM nodes), so a remembered
  // chat keeps no detached transcript alive. A restore waits for that entry to
  // render (a cold chat loads first), and gives up after the timeout (2026-12-11).
  const SESSION_POSITION_CAP = 32;
  const SESSION_RESTORE_TIMEOUT_MS = 4000;
  function createSessionPositionMemory(options = {}) {
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : SESSION_RESTORE_TIMEOUT_MS;
    const positions = new Map();
    let pending = null;
    const rectOf = (node) => { try { return node?.getBoundingClientRect?.() || null; } catch (_error) { return null; } };

    // Only when the transcript on screen is this chat's (its top entry is one of `messages`):
    // the caller may already point at the next chat, or a fast switch may not have rendered
    // this one yet. `detached` false forgets the chat (the reader was at the latest).
    function remember(sessionId, container, rootNode = container, { messages, detached } = {}) {
      const id = String(sessionId || '').trim();
      const containerRect = id && container ? rectOf(container) : null;
      if (!containerRect) return false;
      const entry = collectLogicalRows(rootNode, { preferEntries: true }).find((node) => {
        const rect = rectOf(node);
        return rect && rect.bottom > containerRect.top;
      });
      const messageId = String(entry?.getAttribute?.('data-message-id') || '').trim();
      if (!messageId || !Array.isArray(messages)
        || !messages.some((message) => String(message?.id || '').trim() === messageId)) return false;
      positions.delete(id);
      if (!detached) return false;
      positions.set(id, { messageId, offset: Number(rectOf(entry).top - containerRect.top) || 0 });
      while (positions.size > SESSION_POSITION_CAP) positions.delete(positions.keys().next().value);
      return true;
    }

    function arm(sessionId) {
      const id = String(sessionId || '').trim();
      const position = id ? positions.get(id) : null;
      pending = position ? { sessionId: id, position, until: now() + timeoutMs } : null;
      return pending !== null;
    }

    // 'idle' | 'waiting' | 'restored' | 'expired'. Message ids are unique per chat, so the
    // entry rendering is what says the armed chat is on screen (split view syncs pane ids late).
    // write(top, found): the restored position, or the bottom once the entry never rendered.
    function apply(container, rootNode, write) {
      if (!pending) return 'idle';
      const current = pending;
      const entryRect = rectOf(findMessageEntry(rootNode, current.position.messageId));
      const containerRect = rectOf(container);
      if (!entryRect || !containerRect) {
        if (now() <= current.until) return 'waiting';
        pending = null;
        positions.delete(current.sessionId);
        write(Number(container?.scrollHeight) || 0, false);
        return 'expired';
      }
      pending = null;
      positions.delete(current.sessionId);
      write(Math.max(0, (Number(container.scrollTop) || 0) + entryRect.top - containerRect.top - current.position.offset), true);
      return 'restored';
    }

    return {
      apply,
      arm,
      cancel() { pending = null; },
      isPending() { return pending !== null; },
      remember,
      size() { return positions.size; },
    };
  }

  // HB-005 diagnostic: programmatic scroll writes and native scroll events per
  // window. Each note returns the summary of the window it closed (or null),
  // so the caller decides whether a closed window is worth one log line.
  function createScrollWriteRateMeter(options = {}) {
    const windowMs = Number(options.windowMs) > 0 ? Number(options.windowMs) : 1000;
    let windowStart = null;
    let writes = 0;
    let scrollEvents = 0;
    let reasons = {};

    function roll(at) {
      const timestamp = Number(at) || 0;
      if (windowStart === null) windowStart = timestamp;
      const elapsed = timestamp - windowStart;
      if (elapsed < windowMs) return null;
      const perSecond = 1000 / elapsed;
      const summary = {
        writesPerSecond: Math.round(writes * perSecond),
        scrollEventsPerSecond: Math.round(scrollEvents * perSecond),
        windowMs: Math.round(elapsed),
        reasons,
      };
      windowStart = timestamp;
      writes = 0;
      scrollEvents = 0;
      reasons = {};
      return summary;
    }

    return {
      noteWrite(reason, at) {
        const closed = roll(at);
        const key = String(reason || '').trim() || 'unknown';
        writes += 1;
        reasons[key] = (reasons[key] || 0) + 1;
        return closed;
      },
      noteScrollEvent(at) {
        const closed = roll(at);
        scrollEvents += 1;
        return closed;
      },
    };
  }

  return {
    DEFAULT_LOGICAL_ANCHOR_CAP,
    DEFAULT_SCROLL_FOLLOW_THRESHOLD,
    collectLogicalRows,
    createLogicalScrollAnchorRegistry,
    createScrollWriteRateMeter,
    createSessionPositionMemory,
    deriveFollowLatestFromScroll,
    findMessageEntry,
    getLatestUserMessageId,
    isNearBottom,
    readLogicalRowIdentity,
    readViewportRowKinds,
    shouldAutoScrollThread,
  };
});
