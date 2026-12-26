(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererComposerV2Status = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  // All text files of one send together; services/attachment-budget.js MAX_TOTAL_CHARS, checked by a test.
  const MAX_ATTACHED_TEXT_CHARS = 400_000;
  function createComposerV2StatusController(deps) {
    const { state } = deps;
    const {
      appendClientLog,
      getRendererElapsedMs,
      // Split view W3-1: re-syncs the composer of the non-zero pane showing a
      // session (the pane composition's composer route; a no-op with one pane).
      renderSessionComposer = () => {},
      // Pane 0's notice host (no argument: #composerStatusNotice).
      renderComposerStatusNotice = () => {},
    } = deps.callbacks;

    // A keyed notice paints under the pane showing its session. Nothing else
    // re-renders that pane's composer when the slot changes (a rejected paste
    // fires no input event), so a write that sets or drops a keyed notice
    // routes a composer sync to the session(s) involved -- and repaints pane
    // 0's host, which may have held the slot before (gate §D: a notice moving
    // to pane 1 left pane 0's copy up until pane 0's next composer render).
    function syncKeyedNoticePanes(previousSessionId) {
      const nextSessionId = String(state.ui.composerStatusNoticeSessionId || '').trim();
      if (previousSessionId) renderSessionComposer(previousSessionId);
      if (nextSessionId && nextSessionId !== previousSessionId) renderSessionComposer(nextSessionId);
      if (previousSessionId || nextSessionId) renderComposerStatusNotice();
    }
    function getMultiStreamController() {
      return globalThis.rendererMultiStreamController || null;
    }

    function getCurrentSessionId() {
      return String(state.currentSessionId || '').trim();
    }

    function syncLegacyBusySnapshots() {
      const multiStreamController = getMultiStreamController();
      if (!multiStreamController) {
        return;
      }
      const currentSessionId = getCurrentSessionId();
      const streamingSessionIds = multiStreamController.getStreamingSessionIds();
      const activeSessionId = multiStreamController.isSessionStreaming(currentSessionId)
        ? currentSessionId
        : String(streamingSessionIds[0] || '').trim();
      state.activeStreamSessionId = activeSessionId;
      state.activeStreamId = activeSessionId
        ? String(multiStreamController.getStreamIdForSession(activeSessionId) || '').trim()
        : '';
      const preflightSessionId = multiStreamController.getPreflight?.(currentSessionId)
        ? currentSessionId
        : String(multiStreamController.getPreflightSessionIds?.()[0] || '').trim();
      state.sendPreflight = preflightSessionId
        ? (multiStreamController.getPreflight?.(preflightSessionId) || null)
        : null;
    }

    function buildAttachmentBudget(entries) {
      const accepted = [];
      const skipped = [];
      let remaining = MAX_ATTACHED_TEXT_CHARS;

      for (const entry of Array.isArray(entries) ? entries : []) {
        // Media goes whole (row 143: a video is its stills and has no text); its own caps applied at intake.
        if (['image', 'audio', 'video'].includes(String(entry?.kind || '').trim())) {
          accepted.push({
            ...entry,
            budgetTruncated: false,
          });
          continue;
        }
        const text = String(entry && entry.text ? entry.text : '');
        if (!text) {
          skipped.push({
            ...entry,
            skippedReason: jt('composer.attachments.contentEmpty', 'Attachment content is empty.'),
          });
          continue;
        }
        if (remaining <= 0) {
          skipped.push({
            ...entry,
            skippedReason: jt('composer.attachments.totalBudgetExhausted', 'Total attachment budget exhausted.'),
          });
          continue;
        }
        // A resent file already ends in the cut's marker, which is not file text.
        const body = entry.truncated === true && text.endsWith('\n...[truncated]') ? text.slice(0, -'\n...[truncated]'.length) : text;
        if (body.length <= remaining) {
          accepted.push({
            ...entry,
            budgetTruncated: false,
          });
          remaining -= body.length;
          continue;
        }
        // Never cut between the halves of a surrogate pair (an emoji).
        const end = /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(body.slice(remaining - 1, remaining + 1)) ? remaining - 1 : remaining;
        const truncatedText = `${body.slice(0, end).trimEnd()}\n...[truncated]`;
        accepted.push({
          ...entry,
          text: truncatedText,
          truncated: true,
          budgetTruncated: true,
        });
        remaining = 0;
      }

      return {
        accepted,
        skipped,
      };
    }

    function summarizeAttachmentPreparation(payload) {
      const parts = [];
      const accepted = Array.isArray(payload && payload.accepted) ? payload.accepted : [];
      const rejected = Array.isArray(payload && payload.rejected) ? payload.rejected : [];
      if (accepted.some((entry) => entry.truncated)) {
        parts.push(jt('composer.attachments.someTruncated', 'Some attachments were truncated to fit the per-file limit.'));
      }
      if (rejected.length) {
        parts.push(rejected[0].reason || jt('composer.attachments.someNotAdded', 'Some attachments could not be added.'));
      }
      return parts.join(' ');
    }

    function buildAttachmentToastMessage(payload, droppedForCapacity, addedCount) {
      const parts = [];
      // Files main turned away for the count alone are the same news as those the full tray dropped.
      const overLimit = (entry) => /^Attachment limit reached/.test(String(entry?.reason || ''));
      const rejected = Array.isArray(payload?.rejected) ? payload.rejected : [];
      const resolvedDropped = (Number(droppedForCapacity) || 0) + rejected.filter(overLimit).length;
      const resolvedAdded = Number(addedCount) || 0;

      if (resolvedAdded > 0) {
        parts.push(jtn('composer.attachments.addedCount', resolvedAdded, { count: resolvedAdded }, 'Added {count} attachment.', 'Added {count} attachments.'));
      }

      const summary = summarizeAttachmentPreparation({ ...payload, rejected: rejected.filter((entry) => !overLimit(entry)) });
      if (summary) {
        parts.push(summary);
      }

      if (resolvedDropped > 0) {
        parts.push(
          jtn('composer.attachments.skippedOverLimit', resolvedDropped, { count: resolvedDropped, limit: 20 }, '{count} file was not added: a message takes up to {limit}.', '{count} files were not added: a message takes up to {limit}.')
        );
      }

      return parts.join(' ').trim();
    }

    function setAttachmentNotice(message) {
      state.attachments.notice = String(message || '').trim();
    }

    function clearAttachmentNotice() {
      state.attachments.notice = '';
    }

    function normalizeComposerNoticeTone(value) {
      const token = String(value || '').trim().toLowerCase();
      if (token === 'pending' || token === 'success' || token === 'warning' || token === 'danger') {
        return token;
      }
      return 'default';
    }

    // One optional action on a notice: { label, actionId }; the callback is registered under the id
    // (registerComposerNoticeAction) and run by the notice host's click handler.
    function normalizeComposerNoticeAction(value) {
      const label = String(value && value.label || '').trim();
      const actionId = String(value && value.actionId || '').trim();
      return label && actionId ? { label, actionId } : null;
    }

    function setComposerStatusNotice(message, options) {
      const resolvedOptions = options || {};
      const nextMessage = String(message || '').trim();
      const owner = String(resolvedOptions.owner || '').trim();
      const timestamp = Number.isFinite(Number(resolvedOptions.at)) ? Number(resolvedOptions.at) : Date.now();
      if (
        state.ui.composerStatusNotice &&
        Number(state.ui.composerStatusNoticeAt || 0) > timestamp &&
        state.ui.composerStatusNoticeOwner !== owner
      ) {
        return false;
      }
      const previousSessionId = String(state.ui.composerStatusNoticeSessionId || '').trim();
      state.ui.composerStatusNotice = nextMessage;
      state.ui.composerStatusNoticeAt = timestamp;
      state.ui.composerStatusNoticeOwner = owner;
      state.ui.composerStatusNoticeTone = normalizeComposerNoticeTone(resolvedOptions.tone);
      state.ui.composerStatusNoticeSpinner = resolvedOptions.spinner === true;
      state.ui.composerStatusNoticeBadgeText = String(resolvedOptions.badgeText || '').trim();
      state.ui.composerStatusNoticeAction = normalizeComposerNoticeAction(resolvedOptions.action);
      // Split view W3-1: the session the notice belongs to ('' = unkeyed, pane 0's).
      state.ui.composerStatusNoticeSessionId = String(resolvedOptions.sessionId || '').trim();
      syncKeyedNoticePanes(previousSessionId);
      return true;
    }

    function clearComposerStatusNotice(options) {
      const resolvedOptions = options || {};
      const owner = String(resolvedOptions.owner || '').trim();
      if (owner && state.ui.composerStatusNoticeOwner && state.ui.composerStatusNoticeOwner !== owner) {
        return;
      }
      const previousSessionId = String(state.ui.composerStatusNoticeSessionId || '').trim();
      state.ui.composerStatusNotice = '';
      state.ui.composerStatusNoticeAt = 0;
      state.ui.composerStatusNoticeOwner = '';
      state.ui.composerStatusNoticeTone = 'default';
      state.ui.composerStatusNoticeSpinner = false;
      state.ui.composerStatusNoticeBadgeText = '';
      state.ui.composerStatusNoticeAction = null;
      state.ui.composerStatusNoticeSessionId = '';
      syncKeyedNoticePanes(previousSessionId);
    }

    function getActiveSendPreflight() {
      const multiStreamController = getMultiStreamController();
      if (multiStreamController?.getPreflight) {
        syncLegacyBusySnapshots();
        return multiStreamController.getPreflight(getCurrentSessionId()) || null;
      }
      return state.sendPreflight && typeof state.sendPreflight === 'object'
        ? state.sendPreflight
        : null;
    }

    function isSendPreflightPending() {
      return Boolean(getActiveSendPreflight()?.pending);
    }

    function getStreamingSessionIds() {
      const multiStreamController = getMultiStreamController();
      if (multiStreamController?.getStreamingSessionIds) {
        syncLegacyBusySnapshots();
        return multiStreamController.getStreamingSessionIds();
      }
      const activeSessionId = String(state.activeStreamSessionId || '').trim();
      return activeSessionId ? [activeSessionId] : [];
    }

    function getActiveStreamSessionId() {
      return String(getStreamingSessionIds()[0] || '').trim();
    }

    function isAnySendBusy() {
      const multiStreamController = getMultiStreamController();
      if (multiStreamController?.isAnySendBusy) {
        syncLegacyBusySnapshots();
        return multiStreamController.isAnySendBusy();
      }
      return isSendPreflightPending() || Boolean(String(state.activeStreamId || '').trim());
    }

    function isSessionStreaming(sessionId) {
      const normalizedSessionId = String(sessionId || '').trim();
      const multiStreamController = getMultiStreamController();
      if (!normalizedSessionId) {
        return false;
      }
      if (multiStreamController?.isSessionStreaming) {
        syncLegacyBusySnapshots();
        return multiStreamController.isSessionStreaming(normalizedSessionId);
      }
      return normalizedSessionId === getActiveStreamSessionId() && Boolean(String(state.activeStreamId || '').trim());
    }

    function hasPendingToolApprovalForSession(sessionId) {
      const normalizedSessionId = String(sessionId || '').trim();
      if (!normalizedSessionId) {
        return false;
      }
      for (const approval of state.pendingToolApprovals.values()) {
        if (String(approval?.sessionId || '').trim() === normalizedSessionId) {
          return true;
        }
      }
      return false;
    }

    function isSendBusy() {
      if (globalThis.rendererCompactionCoordinator?.getCompactionActivity?.(state, getCurrentSessionId())?.pending === true) {
        return true;
      }
      const multiStreamController = getMultiStreamController();
      if (multiStreamController) {
        const currentSessionId = getCurrentSessionId();
        // Mirror the send gate (streaming | preflight | terminal-post-work) so
        // the composer shows the "Queue" affordance during post-work instead of
        // a "Send" that silently queues.
        return Boolean(currentSessionId && multiStreamController.isSessionSendBusy(currentSessionId));
      }
      return isAnySendBusy();
    }

    latestController = {
      setComposerStatusNotice,
    };

    return {
      buildAttachmentBudget,
      summarizeAttachmentPreparation,
      buildAttachmentToastMessage,
      setAttachmentNotice,
      clearAttachmentNotice,
      setComposerStatusNotice,
      clearComposerStatusNotice,
      getActiveSendPreflight,
      isSendPreflightPending,
      getStreamingSessionIds,
      getActiveStreamSessionId,
      isAnySendBusy,
      isSessionStreaming,
      hasPendingToolApprovalForSession,
      isSendBusy,
    };
  }

  const noticeActions = new Map();
  /* The running app has one controller: other renderer modules that cannot be handed its setter
   * (the context ring's low-credit line) reach it here. */
  let latestController = null;

  // false when nothing was shown (no controller yet, or a newer notice holds the slot).
  function setActiveComposerStatusNotice(message, options) {
    return latestController ? latestController.setComposerStatusNotice(message, options) !== false : false;
  }

  function registerComposerNoticeAction(actionId, callback) {
    const id = String(actionId || '').trim();
    if (!id || typeof callback !== 'function') return () => {};
    noticeActions.set(id, callback);
    return () => { if (noticeActions.get(id) === callback) noticeActions.delete(id); };
  }

  function runComposerNoticeAction(actionId) {
    const callback = noticeActions.get(String(actionId || '').trim());
    if (!callback) return false;
    callback();
    return true;
  }

  return { MAX_ATTACHED_TEXT_CHARS, createComposerV2StatusController, registerComposerNoticeAction, runComposerNoticeAction, setActiveComposerStatusNotice };
});
