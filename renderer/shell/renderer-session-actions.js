/* renderer/shell/renderer-session-actions.js
 *
 * Session row actions for the chats panel (nav overhaul W7): the ⋯ /
 * right-click context menu (Pin / Rename / Move to project / Archive /
 * Copy / Delete), inline title
 * rename via the inventory inline-title-editor, pin/archive toggles over the
 * sessions:set-meta IPC, and optimistic session delete with an undo toast —
 * the real delete IPC is deferred for the undo window via the shared
 * destructive-undo scheduler, so the palette Undo group picks it up through
 * listPendingUndos().
 *
 * Pending deletes are tracked renderer-side on state.ui.pendingSessionDeletes
 * (array of session ids); renderSessions() filters those rows out and its
 * signature includes the list, so marking/unmarking rebuilds immediately.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSessionActionsUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var { resolveDefaultTitle, isPrimarySession = () => false } = globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : {});
  var jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  var SESSION_DELETE_UNDO_MS_DEFAULT = 6000;

  function createSessionActionsController(deps) {
    const { state, windowRef } = deps;
    const { TOAST_SOURCE } = deps.constants;
    const undoWindowMs = Number.isFinite(deps.constants.SESSION_DELETE_UNDO_MS)
      ? deps.constants.SESSION_DELETE_UNDO_MS
      : SESSION_DELETE_UNDO_MS_DEFAULT;
    const {
      hardDeleteSession,
      renameSession,
      refreshSessions,
      renderSessions,
      renderAll,
      setActiveView,
      activateWorkspaceSession,
      showToastMessage,
      dismissToast,
      showSessionActionError,
      appendClientLog,
      registerCleanup,
      stopSessionStream,
      getProjectSwitcher,
      openLinkedSessions,
      openSendToChat, openYourData,
    } = deps.callbacks;

    const contextMenu = deps.inventory?.contextMenu || windowRef.inventoryContextMenu;
    const inlineTitleEditor = deps.inventory?.inlineTitleEditor || windowRef.inventoryInlineTitleEditor;
    const destructiveUndoUtils = deps.modules?.destructiveUndoUtils || windowRef.rendererDestructiveUndoUtils;

    const deleteUndoScheduler = destructiveUndoUtils.createDestructiveUndoScheduler({
      keyFn: (sessionId) => String(sessionId || ''),
      registerCleanup,
      showToastMessage,
      dismissToast,
    });

    // Load the sidebar-only helpers (the bulk bar; the menus' Copy items, which the
    // chats panel's project header menu reads too) without expanding the startup script list.
    let actionsDisposed = false;
    registerCleanup(() => { actionsDisposed = true; });
    if (windowRef.document?.getElementById('conversationGroups')) {
      const loadHelper = (src, global, failureEvent, onReady) => windowRef.scriptLoaderUtils.ensureScript({ src, isReady: () => Boolean(windowRef[global]), log: appendClientLog })
        .then(() => { if (!actionsDisposed) onReady?.(); })
        .catch((error) => { if (!actionsDisposed) appendClientLog('WARN', failureEvent, { message: String(error?.message || error) }); });
      loadHelper('renderer/shell/renderer-sidebar-bulk-actions.js', 'rendererSidebarBulkActions', 'sessions.bulk_controls_unavailable', () => windowRef.rendererSidebarBulkActions?.createSidebarBulkActions({
        state, windowRef, callbacks: deps.callbacks, scheduler: deleteUndoScheduler, undoWindowMs,
      }));
      loadHelper('renderer/shell/renderer-sidebar-copy-items.js', 'rendererSidebarCopyItems', 'sessions.copy_items_unavailable');
    }
    let copyItems = null; // the row menu's Copy group, once the helper has loaded
    function rowCopyItems(summary) {
      copyItems = copyItems || windowRef.rendererSidebarCopyItems?.createSidebarCopyItems({ windowRef, getSwitcher: getProjectSwitcher, showToastMessage, appendClientLog, toastSource: TOAST_SOURCE.sessionAction });
      return copyItems ? copyItems.chatItems(summary) : [];
    }

    function getSummary(sessionId) {
      return (Array.isArray(state.sessions) ? state.sessions : [])
        .find((session) => session?.id === sessionId) || null;
    }
    // The primary "Jenny" chat (row 69): never archived, deleted, moved or linked from here.
    const isPrimary = isPrimarySession;

    const metaPending = new Set();
    state.ui.sidebarMetaPending = metaPending;
    async function persistMeta(sessionId, patch) {
      metaPending.add(sessionId);
      try { return await windowRef.jennyShell.sessions.setMeta(sessionId, patch); }
      finally { metaPending.delete(sessionId); }
    }

    function patchSummary(sessionId, patch) {
      state.sessions = (Array.isArray(state.sessions) ? state.sessions : []).map((session) =>
        session?.id === sessionId ? { ...session, ...patch } : session
      );
      state.sessionsRevision = (state.sessionsRevision || 0) + 1;
    }

    function isOfflineLockdownEnabled() {
      return state.features?.featureFlags?.session_offline_lockdown === true;
    }

    async function toggleOfflineLockdown(sessionId) {
      const summary = getSummary(sessionId);
      if (!summary || !isOfflineLockdownEnabled()) return false;
      const nextLockdown = summary.lockdown !== true;
      const activeStreamId = nextLockdown
        ? String(windowRef.rendererMultiStreamController?.getActiveStreamIdForCancel?.(sessionId) || '').trim()
        : '';
      let turnStopped = false;
      if (activeStreamId) {
        // Same path as the Stop button: its outbox hold makes the cancelled
        // terminal restore a queued send instead of starting a replacement
        // turn before the lockdown preference is written. A refused stop
        // (stream already finished) still locks, but claims no stopped turn.
        const stopped = typeof stopSessionStream === 'function'
          ? await stopSessionStream(sessionId)
          : await windowRef.jennyShell.chat.cancelStream(activeStreamId);
        turnStopped = stopped !== null;
      }
      const persisted = await windowRef.jennyShell.sessions.setPreferences(sessionId, {
        lockdown: nextLockdown,
      });
      if (
        String(persisted?.id || '').trim() !== String(sessionId || '').trim()
        || persisted.lockdown !== nextLockdown
      ) {
        throw new Error('Offline lockdown persistence acknowledgement did not match the requested change.');
      }
      patchSummary(sessionId, { lockdown: nextLockdown });
      renderAll();
      if (turnStopped) showToastMessage(jt('sidebar.sessionActions.turnStoppedLocked', 'Turn stopped: session locked.'));
      appendClientLog('INFO', 'sessions.offline_lockdown_updated', {
        sessionId,
        lockdown: nextLockdown,
      });
      return true;
    }

    function clipTitle(value) {
      const normalized = String(value || jt('sidebar.sessionActions.newChat', 'New Chat')).replace(/\s+/g, ' ').trim() || jt('sidebar.sessionActions.newChat', 'New Chat');
      return normalized.length <= 40 ? normalized : `${normalized.slice(0, 37).trim()}...`;
    }

    function getPendingDeleteIds() {
      return Array.isArray(state.ui.pendingSessionDeletes) ? state.ui.pendingSessionDeletes : [];
    }

    function isSessionPendingDelete(sessionId) {
      return getPendingDeleteIds().includes(sessionId);
    }

    function markPendingDelete(sessionId) {
      state.ui.pendingSessionDeletes = [...getPendingDeleteIds().filter((id) => id !== sessionId), sessionId];
      renderSessions();
    }

    function unmarkPendingDelete(sessionId) {
      state.ui.pendingSessionDeletes = getPendingDeleteIds().filter((id) => id !== sessionId);
      renderSessions();
    }

    /* Pending sessions still mutate while the undo toast is up (an active
       stream finishing, a queued send landing). Deleting fresher data than
       the user saw when they clicked Delete is never right — cancel instead. */
    function buildActivityStamp(summary) {
      return `${summary?.updated_at || ''}|${summary?.message_count || 0}`;
    }

    function reportDeleteOutcome(result) {
      const degraded = result?.cleanup_status === 'degraded';
      const bytes = Number(result?.freed?.bytes) || 0;
      if (!degraded && bytes <= 0) return; // cleanup_status and freed come from the main-process delete
      showToastMessage(degraded ? jt('sidebar.sessionActions.deletedPartial', 'Chat deleted. Some of its files could not be removed.') : jt('sidebar.sessionActions.deletedFreed', 'Chat deleted. Freed {size}.', { size: windowRef.dataLifecycleUtils?.formatBytes?.(bytes) || `${bytes} B` }), { tone: degraded ? 'warning' : 'info', source: TOAST_SOURCE.sessionAction, ...(degraded && openYourData ? { actions: [{ id: 'open-your-data', label: jt('sidebar.sessionActions.openYourData', 'Your data'), kind: 'secondary', onClick: openYourData }] } : {}) });
    }

    function requestDeleteSession(sessionId) {
      const summary = getSummary(sessionId);
      if (!summary || isPrimary(summary) || state.ui.sidebarBulkBusy || metaPending.has(sessionId) || isSessionPendingDelete(sessionId)) {
        return false;
      }
      const title = clipTitle(summary.title);
      const activityStamp = buildActivityStamp(summary);
      let scheduled;
      try {
        scheduled = deleteUndoScheduler.schedule([sessionId], {
          windowMs: undoWindowMs,
          label: jt('sidebar.sessionActions.deleteNamed', 'delete "{title}"', { title: title }),
          markPending: () => markPendingDelete(sessionId),
          onDisposeCleanup: () => unmarkPendingDelete(sessionId),
          onUndo: () => {
            unmarkPendingDelete(sessionId);
            appendClientLog('INFO', 'sessions.delete_undone', { sessionId });
          },
          commit: async () => {
            const current = getSummary(sessionId);
            if (current && buildActivityStamp(current) !== activityStamp) {
              unmarkPendingDelete(sessionId);
              appendClientLog('INFO', 'sessions.delete_canceled_by_activity', { sessionId });
              showToastMessage(jt('sidebar.sessionActions.deleteCanceledActivity', '"{title}" got new activity, so it was not deleted.', { title: title }), {
                title: jt('sidebar.sessionActions.deleteCanceled', 'Delete Canceled'),
                tone: 'info',
                source: TOAST_SOURCE.sessionAction,
              });
              return;
            }
            try {
              reportDeleteOutcome(await hardDeleteSession(sessionId));
            } finally {
              state.ui.pendingSessionDeletes = getPendingDeleteIds().filter((id) => id !== sessionId);
            }
          },
          onCommitError: (error) => {
            unmarkPendingDelete(sessionId);
            showSessionActionError(error, jt('sidebar.sessionActions.deleteFailed', 'Delete Failed'));
          },
          // The row is already hidden, so the toast speaks in the past tense; its
          // × (or the window running out) lets the delete go through.
          buildToast: ({ onUndo }) => ({
            message: jt('sidebar.sessionActions.deletedNamed', 'Deleted “{title}”', { title: String(title) }),
            options: {
              tone: 'info',
              source: TOAST_SOURCE.sessionAction,
              actions: [
                { id: 'session-delete-undo', label: jt('sidebar.sessionActions.undo', 'Undo'), kind: 'primary', onClick: onUndo },
              ],
            },
          }),
        });
      } catch (error) {
        unmarkPendingDelete(sessionId);
        showSessionActionError(error, jt('sidebar.sessionActions.deleteFailed', 'Delete Failed'));
        return false;
      }
      return scheduled;
    }

    function listPendingUndos() {
      return deleteUndoScheduler.list().map((entry) => ({
        kind: 'session-delete',
        key: entry.key,
        label: entry.label,
        undo: entry.undo,
      }));
    }

    async function togglePinSession(sessionId) {
      const summary = getSummary(sessionId);
      if (!summary || state.ui.sidebarBulkBusy || metaPending.has(sessionId)) return;
      const nextPinned = !(summary.pinned === true);
      let updated;
      try {
        updated = await persistMeta(sessionId, { pinned: nextPinned });
      } catch (error) {
        showSessionActionError(error, nextPinned ? jt('sidebar.sessionActions.pinFailed', 'Pin Failed') : jt('sidebar.sessionActions.unpinFailed', 'Unpin Failed'));
        return;
      }
      if (!updated || typeof updated !== 'object' || updated.id !== sessionId) {
        showSessionMetaUnavailable();
        return;
      }
      patchSummary(sessionId, { pinned: updated.pinned === true });
      renderSessions();
      appendClientLog('INFO', 'sessions.meta_updated', { sessionId, pinned: updated.pinned === true });
    }

    async function toggleArchiveSession(sessionId) {
      const summary = getSummary(sessionId);
      if (!summary || isPrimary(summary) || state.ui.sidebarBulkBusy || metaPending.has(sessionId)) return;
      const nextArchivedAt = summary.archived_at ? null : new Date().toISOString();
      let updated;
      try {
        updated = await persistMeta(sessionId, { archived_at: nextArchivedAt });
      } catch (error) {
        showSessionActionError(error, nextArchivedAt ? jt('sidebar.sessionActions.archiveFailed', 'Archive Failed') : jt('sidebar.sessionActions.unarchiveFailed', 'Unarchive Failed'));
        return;
      }
      if (!updated || typeof updated !== 'object' || updated.id !== sessionId) {
        showSessionMetaUnavailable();
        return;
      }
      patchSummary(sessionId, { archived_at: updated.archived_at || null });
      renderSessions();
      appendClientLog('INFO', 'sessions.meta_updated', { sessionId, archived: Boolean(updated.archived_at) });
      showToastMessage(
        updated.archived_at ? jt('sidebar.sessionActions.archivedNamed', 'Archived "{title}"', { title: clipTitle(summary.title) }) : jt('sidebar.sessionActions.restoredNamed', 'Restored "{title}" from the archive', { title: clipTitle(summary.title) }),
        { tone: 'info', source: TOAST_SOURCE.sessionAction, dedupeKey: `${TOAST_SOURCE.sessionAction}:archive:${sessionId}` }
      );
    }

    function showSessionMetaUnavailable() {
      showToastMessage(jt('sidebar.sessionActions.metaUnavailableMessage', 'Pinning and archiving are not available with this backend mode.'), {
        title: jt('sidebar.sessionActions.notAvailable', 'Not Available'),
        tone: 'warning',
        source: TOAST_SOURCE.sessionAction,
        dedupeKey: `${TOAST_SOURCE.sessionAction}:meta-unavailable`,
      });
    }

    function escapeSelectorValue(value) {
      const cssRef = windowRef.CSS;
      if (cssRef && typeof cssRef.escape === 'function') {
        return cssRef.escape(value);
      }
      return String(value || '').replace(/"/g, '\\"');
    }

    function beginInlineRename(sessionId) {
      const summary = getSummary(sessionId);
      const row = windowRef.document.querySelector(
        `.conversation-item[data-session-id="${escapeSelectorValue(sessionId)}"]`
      );
      const titleEl = row?.querySelector('.session-row__title');
      if (!summary || !titleEl) {
        return false;
      }
      const editor = inlineTitleEditor.startInlineTitleEdit({
        titleEl,
        initialValue: resolveDefaultTitle(summary.title),
        ariaLabel: jt('sidebar.sessionActions.renameChat', 'Rename chat'),
        onCommit: (value) => {
          Promise.resolve(renameSession(sessionId, value))
            .catch((error) => showSessionActionError(error, jt('sidebar.sessionActions.renameFailed', 'Rename Failed')));
        },
        // renderSessions() suppresses structural rebuilds while the editor is
        // mounted; flush any update that queued up behind the edit.
        onCancel: () => renderSessions(),
      });
      return Boolean(editor);
    }

    // Mirrors the sidebar's openConversationCard: open the session in an explicit
    // tab mode, switch to chat, and repaint. Used by the context-menu override.
    async function openSessionWithMode(sessionId, mode) {
      if (typeof activateWorkspaceSession !== 'function') { return; }
      await activateWorkspaceSession(sessionId, { mode });
      if (typeof setActiveView === 'function') { setActiveView('chat'); }
      if (typeof renderAll === 'function') { renderAll(); }
    }

    function rowMenuButton(sessionId) {
      return windowRef.document.querySelector(
        `.conversation-item[data-session-id="${escapeSelectorValue(sessionId)}"] [data-session-action="menu"]`
      );
    }

    // "Move to project ›": the shared "Move this chat to" menu, anchored on the
    // row's ⋯ (the right-click menu has no trigger). The switcher owns the
    // idle rule, the toast and its Undo.
    async function openMoveToProject(sessionId, trigger) {
      const anchor = (trigger && trigger.isConnected !== false ? trigger : null)
        || rowMenuButton(sessionId)
        || windowRef.document.querySelector(`.conversation-item[data-session-id="${escapeSelectorValue(sessionId)}"]`);
      const switcher = await getProjectSwitcher();
      if (actionsDisposed || !switcher) return false;
      if (typeof switcher.openMoveMenu === 'function') {
        await switcher.openMoveMenu(anchor, [sessionId], { source: 'row_menu' });
        return true;
      }
      if (typeof switcher.openMoveChatMenu === 'function') {
        await switcher.openMoveChatMenu({ anchor, sessionId, projectId: getSummary(sessionId)?.project_id || '' });
        return true;
      }
      return false;
    }

    // "Report back to the original chat" (row 59 cp5b-1) for a linked child. The summary projects
    // reporting_enabled (null: the container is frozen, so the switch is unavailable). A confirmed setReporting
    // answer is held only until the summary refreshes, so a later backend change (parent deleted) still shows.
    const reportingConfirmed = new Map();
    function getMessagesStore() {
      const holder = deps.chatMessagesStore || windowRef.rendererChatMessagesStore;
      const store = typeof holder?.getDefaultStore === 'function' ? holder.getDefaultStore() : holder;
      return store && typeof store.setReporting === 'function' ? store : null;
    }

    function isReportingEnabled(summary) {
      const projected = summary.reporting_enabled === undefined ? true : summary.reporting_enabled;
      const confirmed = reportingConfirmed.get(summary.id);
      if (confirmed && confirmed.basis === projected) return confirmed.value;
      reportingConfirmed.delete(summary.id);
      return typeof projected === 'boolean' ? projected : null;
    }

    async function toggleReportBack(sessionId) {
      const summary = getSummary(sessionId);
      const store = getMessagesStore();
      if (!summary || !store) return false;
      const next = !isReportingEnabled(summary);
      const answer = await store.setReporting(sessionId, next);
      if (answer?.ok !== true) {
        showSessionActionError(new Error(jt('sidebar.sessionActions.reportBackFailed', "Couldn't change whether this chat reports back. Try again.")), jt('sidebar.sessionActions.reportBackFailedTitle', 'Report Back Failed'));
        return false;
      }
      const value = typeof answer.enabled === 'boolean' ? answer.enabled : next;
      reportingConfirmed.set(sessionId, { value, basis: summary.reporting_enabled === undefined ? true : summary.reporting_enabled });
      appendClientLog('INFO', 'sessions.report_back_updated', { sessionId, enabled: value });
      return true;
    }

    function openSessionRowMenu({ sessionId, anchorX, anchorY, trigger }) {
      const summary = getSummary(sessionId);
      if (!summary || state.ui.sidebarBulkBusy || metaPending.has(sessionId) || isSessionPendingDelete(sessionId)) return false;
      const pinned = summary.pinned === true;
      const primary = isPrimary(summary);
      const archived = Boolean(summary.archived_at);
      const lockdown = summary.lockdown === true;
      // Offer the OPPOSITE of the current default so the user can override it
      // per-click: default replace → "Open in New Tab"; default new-tab → "Open
      // in This Tab". Only shown when the open path + preference are both wired.
      const defaultNewTab = globalThis.sessionOpenPrefUtils?.getOpenSessionsInNewTab?.() === true;
      const overrideItems = typeof activateWorkspaceSession === 'function'
        ? [{
            label: defaultNewTab ? jt('sidebar.sessionActions.openInThisTab', 'Open in This Tab') : jt('sidebar.sessionActions.openInNewTab', 'Open in New Tab'),
            action: () => openSessionWithMode(sessionId, defaultNewTab ? 'replace' : 'new-tab'),
          }, { separator: true }]
        : [];
      // Plugin sessions belong to their provider, not to a project.
      const moveItems = typeof getProjectSwitcher === 'function' && summary.session_type !== 'plugin' && !primary
        ? [{ label: jt('sidebar.sessionActions.moveToProject', 'Move to project ›'), action: () => openMoveToProject(sessionId, trigger) }]
        : [];
      // Linking is reachable from here even with one open chat (the rail's
      // tab menu needs two tabs to exist). Same labels as the tab menu.
      const linkedCount = (summary.linked_session_ids || []).filter(Boolean).length;
      const linkItems = typeof openLinkedSessions === 'function' && summary.session_type !== 'plugin' && !primary
        ? [{
            label: linkedCount > 0
              ? jt('shell.workspaceChrome.linkSessionsLinkedCount', 'Link sessions… · {count} linked', { count: linkedCount })
              : jt('shell.workspaceChrome.linkSessionsMenu', 'Link sessions…'),
            action: () => openLinkedSessions(sessionId, trigger || rowMenuButton(sessionId)),
          }]
        : [];
      // Addressed messaging (row 59 cp4): any live, non-plugin chat can be the sender; the
      // dialog owns the recipient picker. Archived chats are not offered, nor a chat without a
      // session incarnation (imported, or legacy before its first turn), which cannot be addressed.
      const sendItems = typeof openSendToChat === 'function' && summary.session_type !== 'plugin' && !archived
        && summary.messaging_addressable !== false
        ? [{ label: jt('sidebar.sessionActions.sendToChat', 'Send to chat…'), action: () => openSendToChat(sessionId, trigger || rowMenuButton(sessionId)) }]
        : [];
      const primaryMenu = primary && globalThis.rendererPrimarySessionMenu;
      const primaryItems = primaryMenu ? primaryMenu.buildPrimaryMenuItems({ sessionId, summary, store: deps.callbacks.getPrimaryChatStore?.(), flags: state.features?.featureFlags || {}, callbacks: deps.callbacks, jt, trigger: trigger || rowMenuButton(sessionId) }) : [];
      const linkedChild = Boolean(summary.spawned_from) && summary.session_type !== 'plugin' && getMessagesStore();
      const reportItems = linkedChild
        ? [{
            label: jt('sidebar.sessionActions.reportBack', 'Report back to the original chat'),
            toggle: true,
            checked: isReportingEnabled(summary) === true,
            disabled: isReportingEnabled(summary) === null,
            action: () => toggleReportBack(sessionId),
          }]
        : [];
      contextMenu.show({
        rootEl: windowRef.document.body,
        anchorX,
        anchorY,
        restoreFocusTo: trigger || rowMenuButton(sessionId),
        onActionError: (error) => showSessionActionError(error, jt('sidebar.sessionActions.actionFailed', 'Session Action Failed')),
        items: [ // Row 136 leads: "Finish this first" while a reply runs, "Take turns again" on the chat that is first.
          ...(windowRef.rendererStreamWaitingLine?.firstChatMenuItems(sessionId, windowRef.rendererMultiStreamController?.isSessionStreaming?.(sessionId) === true) || []),
          ...overrideItems,
          ...(primary ? [] : [{ label: pinned ? jt('sidebar.sessionActions.unpin', 'Unpin') : jt('sidebar.sessionActions.pin', 'Pin'), action: () => togglePinSession(sessionId) }]),
          ...(isOfflineLockdownEnabled()
            ? [{
                label: jt('sidebar.sessionActions.offlineLockdown', 'Offline lockdown'),
                shortcutHint: lockdown ? 'On' : 'Off',
                action: () => toggleOfflineLockdown(sessionId),
              }]
            : []),
          { label: jt('common.rename', 'Rename'), action: () => beginInlineRename(sessionId) },
          ...linkItems,
          ...sendItems,
          ...primaryItems,
          ...reportItems,
          ...moveItems,
          ...(primary ? [] : [{ label: archived ? jt('sidebar.sessionActions.unarchive', 'Unarchive') : jt('sidebar.sessionActions.archive', 'Archive'), action: () => toggleArchiveSession(sessionId) }]),
          ...rowCopyItems(summary),
          ...(primary ? [] : [
            { separator: true },
            { label: jt('common.delete', 'Delete'), action: () => requestDeleteSession(sessionId) },
          ]),
        ],
      });
      return true;
    }

    /* Sweep is two-step: a dry run sizes the batch, then a toast action
       performs the actual deletes — no window.confirm, mirroring the
       undo-toast posture of single deletes. */
    async function sweepEmptyChats() {
      let dryRun;
      try {
        dryRun = await windowRef.jennyShell.sessions.sweepEmpty({
          dryRun: true,
          currentSessionId: state.currentSessionId || null,
        });
      } catch (error) {
        showSessionActionError(error, jt('sidebar.sessionActions.sweepFailed', 'Sweep Failed'));
        return;
      }
      const candidateCount = Array.isArray(dryRun?.candidateIds) ? dryRun.candidateIds.length : 0;
      if (!candidateCount) {
        showToastMessage(jt('sidebar.sessionActions.noEmptyChats', 'No empty chats to sweep.'), {
          title: jt('sidebar.sessionActions.sweepEmptyChatsTitle', 'Sweep Empty Chats'),
          tone: 'info',
          source: TOAST_SOURCE.sessionAction,
          dedupeKey: `${TOAST_SOURCE.sessionAction}:sweep-empty`,
        });
        return;
      }
      showToastMessage(
        jtn('sidebar.sessionActions.sweepConfirmMessage', candidateCount, { count: candidateCount }, 'Sweeping will delete {count} empty chat (untitled, no messages).', 'Sweeping will delete {count} empty chats (untitled, no messages).'),
        {
          title: jt('sidebar.sessionActions.sweepEmptyChatsTitle', 'Sweep Empty Chats'),
          tone: 'warning',
          durationMs: 10000,
          source: TOAST_SOURCE.sessionAction,
          actions: [
            {
              id: 'session-sweep-confirm',
              label: jt('sidebar.sessionActions.deleteCount', 'Delete {count}', { count: candidateCount }),
              kind: 'primary',
              onClick: () => {
                runSweep().catch((error) => showSessionActionError(error, jt('sidebar.sessionActions.sweepFailed', 'Sweep Failed')));
              },
            },
          ],
        }
      );
    }

    async function runSweep() {
      const result = await windowRef.jennyShell.sessions.sweepEmpty({
        dryRun: false,
        currentSessionId: state.currentSessionId || null,
      });
      const deleted = Number(result?.deleted || 0);
      await refreshSessions();
      renderSessions();
      appendClientLog('INFO', 'sessions.swept_empty', { deleted });
      showToastMessage(jtn('sidebar.sessionActions.sweptEmptyChats', deleted, { count: deleted }, 'Swept {count} empty chat.', 'Swept {count} empty chats.'), {
        tone: 'success',
        source: TOAST_SOURCE.sessionAction,
        dedupeKey: `${TOAST_SOURCE.sessionAction}:sweep-done`,
      });
    }

    // The Chats panel's own actions: its overflow menu, and Chat's Chats tab More menu (renderer-chat-workbench.js).
    function panelMenuItems() {
      return [{ label: jt('sidebar.sessionActions.sweepEmptyChats', 'Sweep empty chats'), action: () => sweepEmptyChats() }];
    }

    function openPanelOverflowMenu({ anchorX, anchorY, trigger }) {
      contextMenu.show({
        rootEl: windowRef.document.body,
        anchorX,
        anchorY,
        restoreFocusTo: trigger,
        onActionError: (error) => showSessionActionError(error, jt('sidebar.sessionActions.actionFailed', 'Session Action Failed')),
        onHide: () => { if (trigger?.dataset) delete trigger.dataset.menuOpen; },
        items: panelMenuItems(),
      });
      // The trigger rests at opacity 0 and only paints on sidebar hover/focus,
      // so without this flag the dots vanish the moment the pointer leaves the
      // sidebar for the menu they just opened. Set it AFTER show(): show()
      // hides any open menu first, and that hide fires the previous onHide --
      // which would delete the flag we just wrote when reopening on the same
      // trigger.
      if (trigger?.dataset) trigger.dataset.menuOpen = '';
      return true;
    }

    registerCleanup(() => contextMenu.hide({ restoreFocus: false }));
    windowRef.rendererChatsPanelMenuItems = panelMenuItems; registerCleanup(() => { if (windowRef.rendererChatsPanelMenuItems === panelMenuItems) delete windowRef.rendererChatsPanelMenuItems; });

    return {
      openSessionRowMenu,
      openPanelOverflowMenu,
      panelMenuItems,
      beginInlineRename,
      togglePinSession,
      toggleOfflineLockdown,
      toggleArchiveSession,
      requestDeleteSession,
      sweepEmptyChats,
      isSessionPendingDelete,
      listPendingUndos,
    };
  }

  return { createSessionActionsController };
});
