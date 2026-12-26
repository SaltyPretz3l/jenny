/* renderer/shell/renderer-lifecycle-session-actions.js - session create / rename / delete of the lifecycle controller.
 *
 * Split out of renderer-lifecycle-utils.js (which creates this once per controller and keeps the
 * window.rendererTaskSessionActions / rendererSessionTeardown publications): the renderer-side flows
 * around the backend session calls, including the local-draft create while a send is busy and the
 * renderer teardown shared by Delete and Delete all chats.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererLifecycleSessionActions = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function createLocalDraftSessionId() { return `session_local_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`; }

  function createLifecycleSessionActions(deps) {
    const {
      state,
      fwd,
      call,
      chatInput,
      thinkingController,
      INTERACTIVE_SEQUENCE_IDLE,
      appendClientLog,
      getCurrentRuntimePreferences,
      mergeRequestedRuntimePreferences,
      normalizeReasoningEffort,
      getMultiStreamController,
      loadSessions,
      setActiveView,
      clearSessionStreamState,
      getComposerSessionStateController,
    } = deps;

    // A new chat starts on Default (the model running now) unless the caller names one; copying the
    // open chat's pick could load another engine's model on the first send and move the app's engine.
    function newChatRuntimePreferences(options) {
      const current = { ...getCurrentRuntimePreferences(), preferredModel: '' };
      return mergeRequestedRuntimePreferences(current, options.preferences, normalizeReasoningEffort);
    }

    async function handleCreateSession(options = {}) {
      const requestedProjectId = typeof options.projectId === 'string' && /^project_[A-Za-z0-9_-]{1,128}$/u.test(options.projectId)
        ? options.projectId : '';
      const previousCurrentSessionId = String(state.currentSessionId || '').trim();
      const knownSessionIds = new Set(
        Array.isArray(state.sessions)
          ? state.sessions.map((session) => String(session?.id || '').trim()).filter(Boolean)
          : []
      );
      fwd.clearComposerStatusNotice();
      if (fwd.isAnySendBusy() && typeof options.initialPrompt !== 'string' && options.requireRecord !== true) {
        const runtimePreferences = newChatRuntimePreferences(options);
        const sessionId = createLocalDraftSessionId();
        const timestamp = new Date().toISOString();
        fwd.upsertSessionSummary({
          id: sessionId, title: 'New Chat', session_type: 'chat',
          // The draft is listed under, and materializes into, the project it was asked for.
          ...(requestedProjectId ? { project_id: requestedProjectId } : {}),
          created_at: timestamp, updated_at: timestamp, message_count: 0,
          last_message_preview: '', last_model_used: '',
          preferred_model: runtimePreferences.preferredModel,
          reasoning_effort: runtimePreferences.reasoningEffort,
          conversation_mode: 'chat',
          pending_question_batch: null, interactive_sequence_state: INTERACTIVE_SEQUENCE_IDLE,
          interactive_round_count: 0, plan_mode: runtimePreferences.planMode === true,
          run_mode: runtimePreferences.runMode, pre_plan_run_mode: runtimePreferences.prePlanRunMode,
          context_preferences: {
            include_personality: runtimePreferences.contextPreferences.includePersonality !== false,
            include_memory: runtimePreferences.contextPreferences.includeMemory !== false,
            memory_opt_out: runtimePreferences.contextPreferences.memoryOptOut === true,
          },
          optimistic_local: true,
          local_draft: true,
        }, { prepend: true });
        fwd.setSessionMessages(sessionId, [], `session_${sessionId}`);
        // The box belongs to the chat being left: what it holds now (a queued send cleared it) is that chat's draft.
        getComposerSessionStateController()?.captureActive(previousCurrentSessionId, 'session_create');
        state.currentSessionId = sessionId;
        getComposerSessionStateController()?.restoreForSession(sessionId);
        state.runtimeDraft = {
          preferredModel: runtimePreferences.preferredModel,
          reasoningEffort: runtimePreferences.reasoningEffort,
          runMode: runtimePreferences.runMode,
          prePlanRunMode: runtimePreferences.prePlanRunMode,
          planMode: runtimePreferences.planMode,
          contextPreferences: runtimePreferences.contextPreferences,
        };
        fwd.renderAll();
        chatInput.focus();
        appendClientLog('INFO', 'sessions.created_local_draft', { sessionId });
        return sessionId;
      }
      const runtimePreferences = newChatRuntimePreferences(options);
      const payload = await window.jennyShell.sessions.create({
        title: String(options.title || 'New Chat').trim(),
        ...(typeof options.initialPrompt === 'string' ? { initialPrompt: options.initialPrompt } : {}), ...(typeof options.linkedTaskId === 'string' && options.linkedTaskId ? { linkedTaskId: options.linkedTaskId } : {}),
        ...(requestedProjectId ? { projectId: requestedProjectId } : {}),
        // /handoff links the new chat to its source (row 60 W4); the backend refuses one from the primary chat.
        ...(typeof options.handoffFromSessionId === 'string' && options.handoffFromSessionId && options.handoffFromSessionId.length <= 256
          ? { handoffFromSessionId: options.handoffFromSessionId } : {}),
        preferences: {
          preferred_model: runtimePreferences.preferredModel,
          reasoning_effort: runtimePreferences.reasoningEffort,
          ...(options.runMode === 'plan' ? { run_mode: 'plan' } : {}),
          context_preferences: {
            include_personality: runtimePreferences.contextPreferences.includePersonality,
            include_memory: runtimePreferences.contextPreferences.includeMemory,
            memory_opt_out: runtimePreferences.contextPreferences.memoryOptOut === true,
          },
        },
      });
      const createdSessionId = String(payload?.data?.id || '').trim();
      getComposerSessionStateController()?.captureActive(previousCurrentSessionId, 'session_create');
      state.currentSessionId = createdSessionId;
      // Pane 0's follow intent; a chat created into another pane re-latches that pane's own (pane composition).
      if (!(state.panes?.panes?.length > 1) || state.panes.focusedPaneId === 0) {
        thinkingController.resumeAutoScroll();
        fwd.setFollowLatest(true);
      }
      fwd.setSessionMessages(createdSessionId, [], `session_${createdSessionId}`);
      await loadSessions(createdSessionId, { skipOpenCurrent: true });
      if (state.currentSessionId === createdSessionId) { // navigation during the await: never restore over another session's composer
        getComposerSessionStateController()?.restoreForSession(createdSessionId);
        if (createdSessionId && typeof options.initialPrompt === 'string') setActiveView('chat');
        fwd.renderAll(); chatInput.focus();
      }
      appendClientLog('INFO', 'sessions.created', { sessionId: createdSessionId });
      return createdSessionId
        && createdSessionId !== previousCurrentSessionId
        && !knownSessionIds.has(createdSessionId)
        ? createdSessionId
        : '';
    }

    async function handleRenameSession(sessionId, nextTitleInput) {
      const session = state.sessions.find((item) => item.id === sessionId);
      const currentTitle = session && session.title ? session.title : 'New Chat';
      const nextTitle = String(nextTitleInput == null ? '' : nextTitleInput).trim();
      if (!nextTitle || nextTitle === currentTitle.trim()) {
        return;
      }
      await window.jennyShell.sessions.rename(sessionId, nextTitle);
      await loadSessions(sessionId, { skipOpenCurrent: true });
      fwd.renderSessions();
      fwd.renderHeader();
      appendClientLog('INFO', 'sessions.renamed', { sessionId });
    }

    function discardSessionPreflight(id) {
      const sp = state.sendPreflight;
      const pending = getMultiStreamController()?.getPreflight?.(id);
      if (pending) pending.discarded = true;
      if (sp && [sp.sessionId, sp.optimisticSessionId].some((value) => String(value || '').trim() === id)) sp.discarded = true;
    }
    function dropSessionState(id) { fwd.removeSessionState(id, { tombstone: true }); call.invalidateSessionArtifacts?.(id); }
    // Renderer teardown for a session the backend already deleted; Delete all chats (row 95) reuses it.
    async function forgetDeletedSession(sessionId) {
      const id = String(sessionId || '').trim();
      if (id) { discardSessionPreflight(id); await clearSessionStreamState(id, { cancelActive: true }); dropSessionState(id); }
    }

    async function handleDeleteSession(sessionId, options = {}) {
      // Confirmation moved to the undo window: renderer-session-actions defers
      // this hard delete behind an Undo toast; callers reach it via that path.
      const isOptimisticLocal = state.sessions.find((session) => session.id === sessionId)?.optimistic_local === true;
      const normalizedSessionId = String(sessionId || '').trim();
      const controllerPreflight = getMultiStreamController()?.getPreflight?.(normalizedSessionId) || null;
      if (options.onlyIfIdle === true && (controllerPreflight
        || getMultiStreamController()?.getActiveStreamIdForCancel?.(normalizedSessionId)
        || state.sendOutboxBySession?.get?.(normalizedSessionId)?.length
        || state.sendPreflight?.sessionId === normalizedSessionId
        || state.sendPreflight?.optimisticSessionId === normalizedSessionId)) {
        return { id: sessionId, deleted: false, reason: 'session_busy' };
      }
      discardSessionPreflight(normalizedSessionId);
      if (options.onlyIfIdle !== true) await clearSessionStreamState(sessionId, { cancelActive: true });
      let cleanup = {};
      if (!isOptimisticLocal) {
        const deleteResult = await window.jennyShell.sessions.delete(sessionId, options);
        // The main-process cleanup outcome rides back for the delete toast.
        if (deleteResult?.cleanup_status) cleanup = { cleanup_status: deleteResult.cleanup_status, freed: deleteResult.freed };
        if (options.onlyIfIdle === true && (deleteResult?.id !== sessionId || deleteResult?.deleted !== true)) {
          return { id: sessionId, deleted: false, reason: deleteResult?.reason || 'delete_unacknowledged' };
        }
        if (deleteResult && typeof deleteResult === 'object'
          && Object.prototype.hasOwnProperty.call(deleteResult, 'deleted') && deleteResult.deleted !== true) {
          if (options.onlyIfIdle === true) return deleteResult;
          if (deleteResult.reason === 'helper_worktrees') throw new Error(jt('sidebar.sessionActions.helperEditsArrived', 'A helper of this chat has new edits, so the chat was kept. Delete it again to choose what happens to them.'));
          throw new Error('Session could not be deleted because the session store refused the delete request.');
        }
      }
      // tombstone: the backend delete above succeeded (or the session was
      // optimistic-local and never reached the backend), so a stale list
      // snapshot must not resurrect the id (Audit A2).
      if (options.onlyIfIdle === true) await clearSessionStreamState(sessionId, { cancelActive: false });
      dropSessionState(normalizedSessionId);
      await loadSessions();
      fwd.renderAll();
      appendClientLog('INFO', 'sessions.deleted', { sessionId });
      return { id: sessionId, deleted: true, ...cleanup };
    }

    return { handleCreateSession, handleRenameSession, handleDeleteSession, forgetDeletedSession };
  }

  // A chat moved into a project can still hold scratch files: what Make project could not move safely.
  const mayHoldScratch = (summary, isPrimary) => Boolean(summary)
    && !isPrimary(summary) && summary.session_type !== 'plugin' && !summary.team_id;

  function isGeneralPersonalSession(summary, isPrimary) {
    if (!mayHoldScratch(summary, isPrimary)) return false;
    const pid = String(summary.project_id || '').trim();
    return !pid || pid === 'general' || pid === 'project_general';
  }

  async function saveScratchFiles({ api, sessionId, showToastMessage, TOAST_SOURCE, jt, actions }) {
    const exported = await Promise.resolve().then(() => api.exportGeneralScratch?.({ session_id: sessionId })).catch(() => null);
    if (!exported?.ok) {
      if (!exported?.canceled && exported?.reason !== 'canceled') {
        showToastMessage(exported?.message || jt('sidebar.sessionActions.saveFilesFailed', 'Could not save files; chat was kept.'), { tone: 'warning', source: TOAST_SOURCE.sessionAction });
      }
      return;
    }
    showToastMessage(jt('sidebar.sessionActions.saveFilesDone', 'Saved {count} file(s).', { count: exported.exportedCount || 0 }), {
      tone: 'info', source: TOAST_SOURCE.sessionAction, ...(actions ? { actions } : {}),
    });
  }

  async function makeProjectFromSession({
    sessionId, windowRef, getProjectSwitcher, refreshSessions, showToastMessage, showSessionActionError, TOAST_SOURCE, jt,
  }) {
    const api = windowRef.jennyShell?.projects;
    if (typeof api?.promoteGeneralScratch !== 'function') return;
    const runPromote = async () => {
      try {
        const result = await api.promoteGeneralScratch({ session_id: sessionId });
        if (!result || result.canceled || result.reason === 'canceled') return;
        if (!result.ok) {
          showToastMessage(
            result.message || result.error?.message || jt('sidebar.sessionActions.makeProjectFailed', 'Could not turn this chat into a project.'),
            { tone: 'warning', source: TOAST_SOURCE.sessionAction }
          );
          return;
        }
        await Promise.resolve(getProjectSwitcher?.()?.refresh?.()).catch(() => {});
        await Promise.resolve(refreshSessions?.()).catch(() => {});
        const projectName = result.project?.name || jt('common.project', 'Project');
        const message = result.recoveryDir
          ? jt('sidebar.sessionActions.makeProjectDoneRecovery', 'Moved into project “{name}”. Some files changed during the move, so their originals were kept. Save them to compare.', { name: projectName })
          : jt('sidebar.sessionActions.makeProjectDone', 'Moved into project “{name}”.', { name: projectName });
        showToastMessage(message, {
          tone: result.recoveryDir ? 'warning' : 'info',
          source: TOAST_SOURCE.sessionAction,
          ...(result.recoveryDir && typeof api.exportGeneralScratch === 'function' ? {
            durationMs: 15000,
            actions: [{
              id: 'scratch-save-kept',
              label: jt('sidebar.sessionActions.saveFiles', 'Save files'),
              kind: 'primary',
              onClick: () => saveScratchFiles({ api, sessionId, showToastMessage, TOAST_SOURCE, jt }),
            }],
          } : {}),
        });
      } catch (error) {
        showSessionActionError(error, jt('sidebar.sessionActions.makeProjectFailedTitle', 'Make Project Failed'));
      }
    };
    if (typeof api.listGeneralScratch === 'function') {
      try {
        const scratch = await api.listGeneralScratch({ session_id: sessionId });
        const count = Array.isArray(scratch?.files) ? scratch.files.length : 0;
        if (count > 0) {
          const preview = scratch.files.slice(0, 3).map((f) => f.relPath).join(', ');
          const suffix = count > 3 ? ` (+${count - 3})` : '';
          showToastMessage(
            jt('sidebar.sessionActions.makeProjectPreview', 'Move {count} scratch file(s) ({files}) into a new project folder?', { count, files: `${preview}${suffix}` }),
            {
              title: jt('sidebar.sessionActions.makeProject', 'Make project'),
              tone: 'info',
              sticky: true, // a question: it waits for an answer, and closing it means not now
              source: TOAST_SOURCE.sessionAction,
              dedupeKey: `${TOAST_SOURCE.sessionAction}:make-project:${sessionId}`,
              actions: [{
                id: 'scratch-make-project-choose',
                label: jt('sidebar.sessionActions.chooseProjectFolder', 'Choose folder'),
                kind: 'primary',
                onClick: () => { void runPromote(); },
              }],
            }
          );
          return;
        }
      } catch (_previewErr) {
        // Fall through to folder picker if preview lookup fails.
      }
    }
    await runPromote();
  }

  // Row 257 Wave 4: a chat whose writing helpers left edits nobody dealt with is deleted only after the owner says what becomes of
  // them. -> true when it asked (or is asking) and will call `proceedDelete({ helperWorktrees })` itself; false when there is nothing to ask.
  const helperEditsDialogs = new WeakMap();
  function promptHelperEditsBeforeDelete({ sessionId, state, windowRef, jt, jtn, appendClientLog, proceedDelete }) {
    const api = windowRef.jennyShell?.subagentControl;
    if (typeof api?.listHelpers !== 'function' || state.features?.featureFlags?.subagent_write_helpers === false) return false;
    void (async () => {
      const listed = await Promise.resolve().then(() => api.listHelpers({ sessionId })).catch(() => null);
      const waiting = (Array.isArray(listed?.helpers) ? listed.helpers : []).filter((row) => row?.write?.kind === 'worktree' && !row.write.outcome).length;
      // Nothing waits, or the list could not be read: the delete itself still refuses while edits wait.
      if (!waiting) { proceedDelete({ helperWorktrees: 'ask' }); return; }
      const doc = windowRef.document;
      let dialog = helperEditsDialogs.get(doc);
      const factory = windowRef.rendererIdeConfirmDialog?.createIdeConfirmDialog;
      const overlay = windowRef.inventoryHelpOverlay?.createHelpOverlay;
      if (!dialog && factory && overlay) {
        dialog = factory({ document: doc, actionButton: windowRef.inventoryActionButton, helpOverlayFactory: overlay, hostId: 'deleteHelperEditsOverlay' });
        helperEditsDialogs.set(doc, dialog);
      }
      const choice = dialog ? await dialog.choose({
        title: jt('sidebar.sessionActions.helperEditsTitle', 'Helper edits are waiting'),
        message: jtn('sidebar.sessionActions.helperEditsMessage', waiting, { count: waiting },
          '{count} helper of this chat has edits you have not merged. They are on their own copy of the project.',
          '{count} helpers of this chat have edits you have not merged. They are on their own copies of the project.'),
        choices: [
          { action: 'keep', label: jt('sidebar.sessionActions.helperEditsKeep', 'Keep worktrees on disk'), variant: 'primary' },
          { action: 'discard', label: jt('sidebar.sessionActions.helperEditsDiscard', 'Discard edits and delete'), variant: 'danger' },
        ],
      }) : 'cancel';
      if (choice === 'keep' || choice === 'discard') proceedDelete({ helperWorktrees: choice });
      else appendClientLog('INFO', 'sessions.delete_canceled_helper_edits', { sessionId });
    })();
    return true;
  }

  function promptScratchBeforeDelete({ sessionId, windowRef, showToastMessage, TOAST_SOURCE, jt, proceedDelete }) {
    const api = windowRef.jennyShell?.projects;
    if (typeof api?.listGeneralScratch !== 'function') return false;
    void Promise.resolve(api.listGeneralScratch({ session_id: sessionId }))
      .then((scratch) => {
        if (scratch?.ok !== true) {
          showToastMessage(
            jt('sidebar.sessionActions.scratchInspectFailed', 'Could not check this chat\'s scratch files; chat was kept.'),
            { tone: 'warning', source: TOAST_SOURCE.sessionAction }
          );
          return;
        }
        const count = Array.isArray(scratch?.files) ? scratch.files.length : 0;
        if (count <= 0) { proceedDelete({ skipScratchPrompt: true }); return; }
        const preview = scratch.files.slice(0, 3).map((f) => f.relPath).join(', ');
        const suffix = count > 3 ? ` (+${count - 3})` : '';
        showToastMessage(
          jt('sidebar.sessionActions.deleteScratchConfirm', 'This chat has {count} scratch file(s) ({files}). Save them before deleting?', { count, files: `${preview}${suffix}` }),
          {
            title: jt('sidebar.sessionActions.saveFilesTitle', 'Save scratch files'),
            tone: 'warning',
            source: TOAST_SOURCE.sessionAction,
            dedupeKey: `${TOAST_SOURCE.sessionAction}:scratch-delete:${sessionId}`,
            actions: [
              {
                id: 'scratch-export',
                label: jt('sidebar.sessionActions.saveFiles', 'Save files'),
                kind: 'primary',
                onClick: async () => {
                  await saveScratchFiles({
                    api, sessionId, showToastMessage, TOAST_SOURCE, jt,
                    actions: [{
                      id: 'scratch-delete-after-save',
                      label: jt('sidebar.sessionActions.deleteChat', 'Delete chat'),
                      kind: 'secondary',
                      onClick: () => proceedDelete({ skipScratchPrompt: true }),
                    }],
                  });
                },
              },
              {
                id: 'scratch-delete-anyway',
                label: jt('sidebar.sessionActions.deleteChat', 'Delete chat'),
                kind: 'secondary',
                onClick: () => proceedDelete({ skipScratchPrompt: true }),
              },
            ],
          }
        );
      })
      .catch(() => {
        showToastMessage(
          jt('sidebar.sessionActions.scratchCheckFailed', 'Could not check scratch files for this chat; chat was kept.'),
          { tone: 'warning', source: TOAST_SOURCE.sessionAction }
        );
      });
    return true;
  }

  async function sweepEmptyChats({
    state, windowRef, refreshSessions, renderSessions, appendClientLog, showToastMessage, showSessionActionError, TOAST_SOURCE, jt, jtn,
  }) {
    let dryRun;
    try {
      dryRun = await windowRef.jennyShell.sessions.sweepEmpty({ dryRun: true, currentSessionId: state.currentSessionId || null });
    } catch (error) {
      showSessionActionError(error, jt('sidebar.sessionActions.sweepFailed', 'Sweep Failed'));
      return;
    }
    const candidateCount = Array.isArray(dryRun?.candidateIds) ? dryRun.candidateIds.length : 0;
    if (!candidateCount) {
      showToastMessage(jt('sidebar.sessionActions.noEmptyChats', 'No empty chats to sweep.'), {
        title: jt('sidebar.sessionActions.sweepEmptyChatsTitle', 'Sweep Empty Chats'),
        tone: 'info', source: TOAST_SOURCE.sessionAction, dedupeKey: `${TOAST_SOURCE.sessionAction}:sweep-empty`,
      });
      return;
    }
    const runSweep = async () => {
      const result = await windowRef.jennyShell.sessions.sweepEmpty({ dryRun: false, currentSessionId: state.currentSessionId || null });
      const deleted = Number(result?.deleted || 0);
      await refreshSessions();
      renderSessions();
      appendClientLog('INFO', 'sessions.swept_empty', { deleted });
      showToastMessage(jtn('sidebar.sessionActions.sweptEmptyChats', deleted, { count: deleted }, 'Swept {count} empty chat.', 'Swept {count} empty chats.'), {
        tone: 'success', source: TOAST_SOURCE.sessionAction, dedupeKey: `${TOAST_SOURCE.sessionAction}:sweep-done`,
      });
    };
    showToastMessage(
      jtn('sidebar.sessionActions.sweepConfirmMessage', candidateCount, { count: candidateCount }, 'Sweeping will delete {count} empty chat (untitled, no messages).', 'Sweeping will delete {count} empty chats (untitled, no messages).'),
      {
        title: jt('sidebar.sessionActions.sweepEmptyChatsTitle', 'Sweep Empty Chats'),
        tone: 'warning', durationMs: 10000, source: TOAST_SOURCE.sessionAction,
        actions: [{
          id: 'session-sweep-confirm',
          label: jt('sidebar.sessionActions.deleteCount', 'Delete {count}', { count: candidateCount }),
          kind: 'primary',
          onClick: () => { runSweep().catch((error) => showSessionActionError(error, jt('sidebar.sessionActions.sweepFailed', 'Sweep Failed'))); },
        }],
      }
    );
  }

  return {
    createLifecycleSessionActions,
    isGeneralPersonalSession,
    mayHoldScratch,
    makeProjectFromSession,
    promptHelperEditsBeforeDelete,
    promptScratchBeforeDelete,
    sweepEmptyChats,
  };
});
