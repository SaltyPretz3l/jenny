(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSessionStateMove = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const COLLECTION_BRAND_PROBE = Object.freeze({});
  function hasNativeCollectionBrand(value, hasMethod) {
    if (!value) return false;
    try { hasMethod.call(value, COLLECTION_BRAND_PROBE); } catch (_error) { return false; }
    return true;
  }
  function isMapLike(value) { return hasNativeCollectionBrand(value, Map.prototype.has); }
  function isSetLike(value) { return hasNativeCollectionBrand(value, Set.prototype.has); }
  function repairSessionSetMapProperty(container, propertyName) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) return null;
    if (!Object.prototype.hasOwnProperty.call(container, propertyName)) return null;
    if (isMapLike(container[propertyName])) return container[propertyName];
    container[propertyName] = new Map();
    return container[propertyName];
  }
  function rekeySessionSetMap(map, sourceSessionId, targetSessionId) {
    if (!isMapLike(map) || !map.has(sourceSessionId)) return;
    const sourceSet = map.get(sourceSessionId);
    map.delete(sourceSessionId);
    if (!isSetLike(sourceSet) || !sourceSet.size) return;
    const targetSet = map.get(targetSessionId);
    if (isSetLike(targetSet)) sourceSet.forEach((item) => targetSet.add(item));
    else map.set(targetSessionId, new Set(sourceSet));
  }

  function getComposerV2SessionState(state) {
    const composer = state?.ui?.composerV2;
    return composer && typeof composer === 'object' ? composer : null;
  }

  function removeComposerV2SessionState(state, sessionId) {
    const normalizedSessionId = String(sessionId || '').trim();
    const composer = getComposerV2SessionState(state);
    if (!normalizedSessionId || !composer) {
      return;
    }
    composer.draftsBySession?.delete?.(normalizedSessionId);
    composer.lifecycleBySession?.delete?.(normalizedSessionId);
    composer.modeListeners?.delete?.(normalizedSessionId);
  }

  function rekeyComposerV2SessionState(state, sourceSessionId, targetSessionId) {
    const normalizedSource = String(sourceSessionId || '').trim();
    const normalizedTarget = String(targetSessionId || '').trim();
    const composer = getComposerV2SessionState(state);
    if (!composer || !normalizedSource || !normalizedTarget || normalizedSource === normalizedTarget) {
      return;
    }

    if (isMapLike(composer.draftsBySession) && composer.draftsBySession.has(normalizedSource)) {
      const draft = composer.draftsBySession.get(normalizedSource);
      composer.draftsBySession.delete(normalizedSource);
      if (!composer.draftsBySession.has(normalizedTarget)) {
        composer.draftsBySession.set(
          normalizedTarget,
          draft && typeof draft === 'object'
            ? { ...draft, sessionId: normalizedTarget }
            : draft
        );
      }
    }

    if (isMapLike(composer.lifecycleBySession) && composer.lifecycleBySession.has(normalizedSource)) {
      const lifecycle = composer.lifecycleBySession.get(normalizedSource);
      composer.lifecycleBySession.delete(normalizedSource);
      if (String(lifecycle || '').trim() && !composer.lifecycleBySession.has(normalizedTarget)) {
        composer.lifecycleBySession.set(normalizedTarget, lifecycle);
      }
    }

    if (isMapLike(composer.modeListeners) && composer.modeListeners.has(normalizedSource)) {
      const sourceListeners = composer.modeListeners.get(normalizedSource);
      composer.modeListeners.delete(normalizedSource);
      if (isSetLike(sourceListeners) && sourceListeners.size) {
        const targetListeners = composer.modeListeners.get(normalizedTarget);
        if (isSetLike(targetListeners)) {
          sourceListeners.forEach((listener) => targetListeners.add(listener));
        } else {
          composer.modeListeners.set(normalizedTarget, sourceListeners);
        }
      }
    }
  }

  function noteSessionMessageAccess(state, sessionId) {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) {
      return;
    }
    if (!(state.sessionMessageAccessOrder instanceof Map)) {
      state.sessionMessageAccessOrder = new Map();
    }
    state.sessionMessageAccessOrder.delete(normalizedSessionId);
    state.sessionMessageAccessOrder.set(normalizedSessionId, Date.now());
  }
  // Teardown and re-keying of every per-session cache the renderer keeps. The session
  // manager owns the message store and passes in the turn-event store and stream-controller
  // lookups it shares with this module.
  function createSessionStateMover(deps) {
    const { state, getTurnEventsStore, getMultiStreamController } = deps;
    const {
      clearProjectionContextCacheForSession,
      rekeyProjectionContextCache,
      onRemoveSessionState,
      onRekeySessionState,
      rekeySessionArtifacts,
    } = deps.callbacks;

    function removeSessionState(sessionId, options = {}) {
      const normalizedSessionId = String(sessionId || '').trim();
      if (!normalizedSessionId) {
        return;
      }
      const multiStreamController = getMultiStreamController();
      const preflight = multiStreamController?.getPreflight?.(normalizedSessionId) || null;
      if (preflight?.pending) {
        preflight.discarded = true;
      }
      state.sessions = state.sessions.filter((session) => {
        const sessionKey = String(session?.id || '').trim();
        return sessionKey !== normalizedSessionId;
      });
      state.sessionsRevision = (state.sessionsRevision || 0) + 1;
      state.messagesBySession.delete(normalizedSessionId);
      getTurnEventsStore().delete(normalizedSessionId);
      state.sessionMessageAccessOrder?.delete(normalizedSessionId);
      state.interactiveDraftsBySession.delete(normalizedSessionId);
      if (isMapLike(state.ui?.interactiveRecapExpandedBySession)) {
        state.ui.interactiveRecapExpandedBySession.delete(normalizedSessionId);
      }
      if (isMapLike(state.ui?.reasoningPhaseExpansionBySession)) {
        state.ui.reasoningPhaseExpansionBySession.delete(normalizedSessionId);
      }
      repairSessionSetMapProperty(state.ui, 'threadBranchesCollapsedBySession')?.delete(normalizedSessionId);
      if (isMapLike(state.ui?.chatSendLifecycleBySession)) {
        state.ui.chatSendLifecycleBySession.delete(normalizedSessionId);
      }
      if (isMapLike(state.ui?.chatTimelineRowModelBySession)) {
        state.ui.chatTimelineRowModelBySession.delete(normalizedSessionId);
      }
      if (isMapLike(state.ui?.chatTimelineRowModelMetaBySession)) {
        state.ui.chatTimelineRowModelMetaBySession.delete(normalizedSessionId);
      }
      if (isMapLike(state.ui?.chatTimelineLiveStateBySession)) {
        state.ui.chatTimelineLiveStateBySession.delete(normalizedSessionId);
      }
      state.ui?.chatTimelineVisibilityTracker?.clearSession?.(normalizedSessionId);
      removeComposerV2SessionState(state, normalizedSessionId);
      // UIUX-006: release/drop the session-owned composer record (text,
      // selection, attachments) the same way every other per-session cache
      // is torn down here — otherwise a backgrounded draft's attachment
      // assets leak past the session's deletion.
      globalThis.rendererComposerSessionStateController?.dropSession(normalizedSessionId);
      state.sendReceiptController?.clearFailedPayloads?.(normalizedSessionId);
      clearProjectionContextCacheForSession(normalizedSessionId);
      onRemoveSessionState(normalizedSessionId);
      if (state.sendOutboxController?.clearSession) {
        state.sendOutboxController.clearSession(normalizedSessionId);
      } else {
        state.sendOutboxBySession?.delete(normalizedSessionId);
        state.queuedSendBySession?.delete(normalizedSessionId);
      }
      state.turnClockBySession?.delete(normalizedSessionId); multiStreamController?.clearSessionStream?.(normalizedSessionId);
      multiStreamController?.forgetSessionGeneration?.(normalizedSessionId);
      multiStreamController?.clearPreflight?.(normalizedSessionId);
      // CTL-013: a delete mid-postwork must invalidate the generation token and
      // drop postwork membership so a late hydration/refresh continuation for
      // this (now gone) session cannot resurrect messagesBySession or any
      // other renderer state, and so the session-busy gate is not left set.
      multiStreamController?.clearTerminalPostwork?.(normalizedSessionId);
      // Audit A2: tombstone the deleted id so a sessions.list() snapshot that
      // was awaited BEFORE the backend delete cannot resurrect this session
      // into state.sessions when it resolves after this teardown (the
      // stale-snapshot TOCTOU behind late-refresh repopulation). Bounded and
      // TTL-pruned by the list-refresh side, so a genuine future re-list
      // (e.g. an import under a fresh id — ids are never reused) self-heals.
      // Opt-in ONLY for callers that know a delete actually happened: this
      // teardown is shared with reconcileSessionCaches, whose "orphan" verdict
      // comes from the same possibly-stale list snapshot the tombstone guards
      // against — tombstoning there would hide a LIVE session that a racing
      // list momentarily omitted for the full TTL (code review 2026-07-10).
      if (options.tombstone === true) {
        if (!(state.recentlyDeletedSessionIds instanceof Map)) {
          state.recentlyDeletedSessionIds = new Map();
        }
        state.recentlyDeletedSessionIds.set(normalizedSessionId, Date.now());
        while (state.recentlyDeletedSessionIds.size > 128) {
          const oldestDeletedId = state.recentlyDeletedSessionIds.keys().next().value;
          state.recentlyDeletedSessionIds.delete(oldestDeletedId);
        }
      }
      if (String(state.activeStreamSessionId || '').trim() === normalizedSessionId) {
        state.activeStreamSessionId = '';
      }
      if (String(state.currentSessionId || '').trim() === normalizedSessionId) {
        state.currentSessionId = '';
      }
    }

    function rekeySessionState(sourceSessionId, targetSessionId) {
      const normalizedSource = String(sourceSessionId || '').trim();
      const normalizedTarget = String(targetSessionId || '').trim();
      if (!normalizedSource || !normalizedTarget || normalizedSource === normalizedTarget) {
        return normalizedTarget || normalizedSource;
      }
      const multiStreamController = getMultiStreamController();

      const sourceMessages = state.messagesBySession.get(normalizedSource);
      const targetMessages = state.messagesBySession.get(normalizedTarget);
      if (sourceMessages) {
        state.messagesBySession.set(
          normalizedTarget,
          Array.isArray(targetMessages) && targetMessages.length ? targetMessages : sourceMessages
        );
        state.messagesBySession.delete(normalizedSource);
      }

      const sourceTurnEvents = getTurnEventsStore().get(normalizedSource);
      const targetTurnEvents = getTurnEventsStore().get(normalizedTarget);
      if (sourceTurnEvents) {
        getTurnEventsStore().set(
          normalizedTarget,
          targetTurnEvents && Array.isArray(targetTurnEvents.turnEvents) && targetTurnEvents.turnEvents.length
            ? targetTurnEvents
            : sourceTurnEvents
        );
        getTurnEventsStore().delete(normalizedSource);
      }

      const accessOrder = state.sessionMessageAccessOrder;
      if (accessOrder instanceof Map && accessOrder.has(normalizedSource)) {
        const accessTimestamp = accessOrder.get(normalizedSource);
        accessOrder.delete(normalizedSource);
        accessOrder.set(normalizedTarget, accessTimestamp);
      }

      if (state.interactiveDraftsBySession.has(normalizedSource)) {
        const draft = state.interactiveDraftsBySession.get(normalizedSource);
        state.interactiveDraftsBySession.set(normalizedTarget, draft);
        state.interactiveDraftsBySession.delete(normalizedSource);
      }

      rekeySessionSetMap(state.ui?.interactiveRecapExpandedBySession, normalizedSource, normalizedTarget);
      const threadCollapseMap = repairSessionSetMapProperty(state.ui, 'threadBranchesCollapsedBySession');
      rekeySessionSetMap(threadCollapseMap, normalizedSource, normalizedTarget);

      if (isMapLike(state.ui?.reasoningPhaseExpansionBySession) && state.ui.reasoningPhaseExpansionBySession.has(normalizedSource)) {
        const sourcePhaseOverrides = state.ui.reasoningPhaseExpansionBySession.get(normalizedSource);
        state.ui.reasoningPhaseExpansionBySession.delete(normalizedSource);
        if (sourcePhaseOverrides && typeof sourcePhaseOverrides.entries === 'function') {
          const existingTargetOverrides = state.ui.reasoningPhaseExpansionBySession.get(normalizedTarget);
          const mergedTargetOverrides = existingTargetOverrides instanceof Map
            ? new Map(existingTargetOverrides)
            : new Map();
          for (const [phaseKey, expanded] of sourcePhaseOverrides.entries()) {
            mergedTargetOverrides.set(phaseKey, expanded === true);
          }
          if (mergedTargetOverrides.size) {
            state.ui.reasoningPhaseExpansionBySession.set(normalizedTarget, mergedTargetOverrides);
          }
        }
      }

      if (isMapLike(state.ui?.chatSendLifecycleBySession) && state.ui.chatSendLifecycleBySession.has(normalizedSource)) {
        const sourceLifecycle = String(state.ui.chatSendLifecycleBySession.get(normalizedSource) || '').trim();
        state.ui.chatSendLifecycleBySession.delete(normalizedSource);
        if (sourceLifecycle) {
          state.ui.chatSendLifecycleBySession.set(normalizedTarget, sourceLifecycle);
        }
      }

      if (isMapLike(state.ui?.chatTimelineRowModelBySession) && state.ui.chatTimelineRowModelBySession.has(normalizedSource)) {
        const sourceRowModel = state.ui.chatTimelineRowModelBySession.get(normalizedSource) === true;
        state.ui.chatTimelineRowModelBySession.delete(normalizedSource);
        state.ui.chatTimelineRowModelBySession.set(normalizedTarget, sourceRowModel);
      }

      if (isMapLike(state.ui?.chatTimelineRowModelMetaBySession) && state.ui.chatTimelineRowModelMetaBySession.has(normalizedSource)) {
        const sourceRowModelMeta = state.ui.chatTimelineRowModelMetaBySession.get(normalizedSource);
        state.ui.chatTimelineRowModelMetaBySession.delete(normalizedSource);
        state.ui.chatTimelineRowModelMetaBySession.set(normalizedTarget, sourceRowModelMeta);
      }

      if (isMapLike(state.ui?.chatTimelineLiveStateBySession) && state.ui.chatTimelineLiveStateBySession.has(normalizedSource)) {
        const liveState = state.ui.chatTimelineLiveStateBySession.get(normalizedSource);
        state.ui.chatTimelineLiveStateBySession.delete(normalizedSource);
        state.ui.chatTimelineLiveStateBySession.set(normalizedTarget, liveState);
      }

      state.ui?.chatTimelineVisibilityTracker?.rekeySession?.(normalizedSource, normalizedTarget);

      rekeyComposerV2SessionState(state, normalizedSource, normalizedTarget);
      // UIUX-006: an optimistic local session id migrating to its
      // server-assigned id must carry its composer record (text/selection/
      // attachments) forward the same way interactiveDraftsBySession does
      // above, or a draft typed before the id resolved vanishes.
      globalThis.rendererComposerSessionStateController?.rekeySession(normalizedSource, normalizedTarget);
      rekeyProjectionContextCache(normalizedSource, normalizedTarget);
      onRekeySessionState(normalizedSource, normalizedTarget);

      if (state.sendOutboxController?.rekeySession) {
        state.sendOutboxController.rekeySession(normalizedSource, normalizedTarget);
      } else if (state.sendOutboxBySession?.has(normalizedSource)) {
        const outbox = (state.sendOutboxBySession.get(normalizedSource) || []).map((entry) => Object.freeze({
          ...entry,
          sessionId: normalizedTarget,
          revision: (Number(entry?.revision) || 0) + 1,
        }));
        state.sendOutboxBySession.set(normalizedTarget, outbox);
        state.sendOutboxBySession.delete(normalizedSource);
      }

      if (state.queuedSendBySession?.has(normalizedSource)) {
        const queuedSend = state.queuedSendBySession.get(normalizedSource);
        state.queuedSendBySession.set(normalizedTarget, { ...queuedSend, sessionId: normalizedTarget });
        state.queuedSendBySession.delete(normalizedSource);
      }
      if (state.turnClockBySession?.has(normalizedSource)) { state.turnClockBySession.set(normalizedTarget, state.turnClockBySession.get(normalizedSource)); state.turnClockBySession.delete(normalizedSource); }
      const sourceIndex = state.sessions.findIndex(
        (session) => String(session?.id || '').trim() === normalizedSource
      );
      if (sourceIndex !== -1) {
        state.sessionsRevision = (state.sessionsRevision || 0) + 1;
        const sourceSession = state.sessions[sourceIndex];
        const targetIndex = state.sessions.findIndex(
          (session, index) => index !== sourceIndex && String(session?.id || '').trim() === normalizedTarget
        );
        if (targetIndex !== -1) {
          state.sessions[targetIndex] = {
            ...state.sessions[targetIndex],
            ...sourceSession,
            id: normalizedTarget,
          };
          state.sessions.splice(sourceIndex, 1);
        } else {
          state.sessions[sourceIndex] = {
            ...sourceSession,
            id: normalizedTarget,
          };
        }
      }

      if (String(state.currentSessionId || '').trim() === normalizedSource) {
        state.currentSessionId = normalizedTarget;
      }
      if (String(state.activeStreamSessionId || '').trim() === normalizedSource) {
        state.activeStreamSessionId = normalizedTarget;
      }
      multiStreamController?.rekeySessionStream?.(normalizedSource, normalizedTarget);

      if (state.sendPreflight && typeof state.sendPreflight === 'object') {
        if (String(state.sendPreflight.sessionId || '').trim() === normalizedSource) {
          state.sendPreflight.sessionId = normalizedTarget;
        }
        if (String(state.sendPreflight.optimisticSessionId || '').trim() === normalizedSource) {
          state.sendPreflight.optimisticSessionId = normalizedTarget;
        }
        if (String(state.sendPreflight.previousSessionId || '').trim() === normalizedSource) {
          state.sendPreflight.previousSessionId = normalizedTarget;
        }
      }
      const controllerPreflight = multiStreamController?.getPreflight?.(normalizedSource) || null;
      if (controllerPreflight) {
        multiStreamController.clearPreflight?.(normalizedSource);
        if (String(controllerPreflight.sessionId || '').trim() === normalizedSource) {
          controllerPreflight.sessionId = normalizedTarget;
        }
        if (String(controllerPreflight.optimisticSessionId || '').trim() === normalizedSource) {
          controllerPreflight.optimisticSessionId = normalizedTarget;
        }
        if (String(controllerPreflight.previousSessionId || '').trim() === normalizedSource) {
          controllerPreflight.previousSessionId = normalizedTarget;
        }
        multiStreamController.registerPreflight?.(normalizedTarget, controllerPreflight);
      }

      for (const approval of state.pendingToolApprovals.values()) {
        if (!approval || typeof approval !== 'object') {
          continue;
        }
        if (String(approval.sessionId || '').trim() === normalizedSource) {
          approval.sessionId = normalizedTarget;
        }
      }

      rekeySessionArtifacts?.(normalizedSource, normalizedTarget);

      return normalizedTarget;
    }

    return { removeSessionState, rekeySessionState };
  }

  return { createSessionStateMover, noteSessionMessageAccess };
});
