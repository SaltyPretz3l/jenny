/* renderer/chat/renderer-chat-approval-card-bindings.js owns the inline
 * approval cards' click handling in one pane timeline: Resume on a paused
 * reply, Allow (once / always / for linked chats) and Deny, with the busy
 * pair, Resume's re-offered approval id, the refused-outcome fold, the
 * post-answer reconciliation, the batch Allow-all / Deny-all controller and
 * the focus hand-off when an answered row leaves. It also owns the pane's
 * permission dock (row 206 C11): the dock's module loads with the Chat
 * workbench list, so the dock is made the first time a card is drawn after
 * that; until then a card is drawn in the chat as before. Loaded before
 * renderer-chat-event-transcript-bindings.js, which creates it per pane. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-approval-batch-utils'),
      require('./renderer-approval-focus-restore')
    );
    return;
  }
  root.rendererChatApprovalCardBindings = factory(
    root.rendererApprovalBatchUtils || {},
    root.rendererApprovalFocusRestore || {}
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (
  approvalBatchUtils,
  approvalFocusRestoreModule
) {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const canRequire = typeof require === 'function';
  const dockModule = () => globalThis.rendererApprovalDock || (canRequire ? require('./renderer-approval-dock') : null);
  const cardLayout = () => globalThis.rendererApprovalCardLayout || (canRequire ? require('./renderer-approval-card-layout') : null);
  const helperCards = () => globalThis.rendererHelperApprovalCard || (canRequire ? require('./renderer-helper-approval-card') : null);
  const explainModule = () => globalThis.rendererApprovalExplain || (canRequire ? require('./renderer-approval-explain') : null);
  const dockMakers = new WeakMap(); // pane timeline -> the bindings' ensureDock
  const dockSyncs = new WeakMap(); // pane timeline -> the bindings' syncHelperCards

  // The message box of the pane a timeline belongs to: the nearest one beside one of its ancestors.
  function findComposerWrap(chatTimeline) {
    for (let node = chatTimeline; node && node.parentElement; node = node.parentElement) {
      const wrap = Array.from(node.parentElement.children).find((child) => child !== node && child.classList?.contains('composer-wrap'));
      if (wrap) return wrap;
    }
    return null;
  }

  function createApprovalCardBindings(deps) {
    const {
      chatTimeline,
      doc,
      windowRef,
      state,
      getSessionId,
      appendClientLog,
      showComposerActionError,
      renderAll,
      refreshRecoveredSession,
      resolveToolCallId,
      approvalReconcileDelayMs,
      approvalReconcileSetTimeout,
      approvalReconcileClearTimeout,
    } = deps;

    // A2: resolve the actual `.tool-approval-block` container for a clicked
    // Allow/Deny button. `button.closest('[data-call-id], [data-tool-call-id]')`
    // self-matches the button (it carries those data attributes too), which
    // would scope setApprovalBlockBusy's querySelectorAll to the button's own
    // (empty) subtree — walk to the button's parentElement first so the
    // .closest() search starts above the button itself.
    function resolveApprovalBlockContainer(button) {
      if (!button) {
        return null;
      }
      const searchRoot = button.parentElement || button;
      return searchRoot.closest('.tool-approval-block')
        || searchRoot.closest('[data-call-id], [data-tool-call-id]')
        || null;
    }

    // The chat the card is in goes with its answer: a bare call id may name another chat's call too (JB-688).
    const inChat = (sessionId) => (sessionId ? { sessionId } : {});

    // F14: answer Resume's re-offer (new approval id), matched by call id within this session only.
    function answerLiveApproval(button, id, sessionId, answer) {
      const approvals = state.pendingToolApprovals instanceof Map ? state.pendingToolApprovals : null;
      const callId = String(button.dataset.callId || button.dataset.toolCallId || '').trim();
      const find = () => {
        if (!approvals || approvals.has(id)) return id;
        const matches = [...approvals.values()].filter((approval) => callId && String(approval?.callId || '').trim() === callId
          && String(approval?.sessionId || '').trim() === sessionId);
        return matches.length === 1 ? matches[0].approvalId : '';
      };
      if (find()) { try { return answer(find()); } catch (error) { return Promise.reject(error); } } // a synchronous throw still rejects: the caller releases its claim
      const wait = (waited) => new Promise((resolve) => setTimeout(resolve, 100))
        .then(() => (find() || waited >= 5000 ? answer(find() || id) : wait(waited + 100)));
      return wait(100);
    }

    // A2: busy/disable the Allow/Deny pair of one approval block (setBannerBusy, scoped to the block).
    function setApprovalBlockBusy(block, busy) {
      if (!block || typeof block.querySelectorAll !== 'function') {
        return;
      }
      block.querySelectorAll('.tool-approve-btn, .tool-deny-btn').forEach((button) => {
        button.disabled = busy;
        if (busy) {
          button.setAttribute('aria-busy', 'true');
        } else {
          button.removeAttribute('aria-busy');
        }
      });
    }

    const approvalReconciliation = approvalBatchUtils.createApprovalReconciliationController?.({
      scopeRoot: chatTimeline,
      getActiveTurnState: (sessionId) => windowRef?.jennyShell?.chat?.getActiveTurnState?.(sessionId),
      rehydrateSession: (sessionId) => refreshRecoveredSession({ payload: { sessionId }, reason: 'approval_reconcile' }),
      getCurrentSessionId: () => getSessionId(),
      setBlockBusy: setApprovalBlockBusy,
      appendClientLog,
      delayMs: approvalReconcileDelayMs,
      setTimeoutFn: approvalReconcileSetTimeout,
      clearTimeoutFn: approvalReconcileClearTimeout,
    }) || { start() {}, dispose() {} };
    // CTR-006/007: one batch controller per pane timeline, sharing the per-approval in-flight claims with the card handlers below.
    const approvalClaims = approvalBatchUtils.approvalClaims || { claim: () => true, release() {} };
    const batchCallbacks = {
      approveOne: (id, options) => window.jennyShell.tools.approve(id, options || {}), denyOne: (id) => window.jennyShell.tools.deny(id),
      setRowBusy: setApprovalBlockBusy,
      onError: (action, callId, error) => {
        const deny = action === 'deny-all';
        appendClientLog('ERROR', deny ? 'tool.deny_failed' : 'tool.approve_failed', { callId, batch_action: action, message: error?.message || String(error) });
        showComposerActionError(error, deny ? jt('app.controller.denyFailedTitle', 'Deny Failed') : jt('app.controller.approvalFailedTitle', 'Approval Failed'));
      },
    };
    const approvalBatch = approvalBatchUtils.bindApprovalBatchUx?.({ scopeRoot: chatTimeline, document: doc, callbacks: batchCallbacks });

    // Focus hand-off when a resolved approval row leaves the DOM (renderer-approval-focus-restore.js).
    const { resolveApprovalFocusFallback: resolveChatFocusFallback, watchApprovalRowRemoval, dispose: disposeApprovalFocusRestore } =
      approvalFocusRestoreModule.createApprovalFocusRestore?.({ chatTimeline, doc })
      || { resolveApprovalFocusFallback: () => null, watchApprovalRowRemoval() {}, dispose() {} };

    // Row 206 C11: the pane's permission dock, with its own batch bar and click listener. The rules
    // are the chat's: the same claims, the same batch controller, the same card handlers.
    let dock = null;
    let dockBatch = null;
    let disposed = false;
    const onDockClick = (event) => { if (!dock.handleClick(event)) handleApprovalClick(event); };
    let explain = null; // row 289: this pane's explanations, made on first need
    const explainer = () => explain || (disposed ? null : (explain = explainModule()?.createApprovalExplain?.({ doc, bridge: windowRef?.jennyShell?.tools, timeline: chatTimeline,
      announce: (message) => windowRef?.rendererLiveAnnouncerInstance?.announce?.(message, { key: 'approval.explain', dedupe: false }) }) || null));
    function ensureDock() {
      if (dock || disposed) return Boolean(dock);
      const composerWrap = chatTimeline ? findComposerWrap(chatTimeline) : null;
      dock = (composerWrap && dockModule()?.createApprovalDock?.({ chatTimeline, doc, composerWrap, extraCards: () => helperCards()?.dockCards(state, getSessionId()) || [],
        onCardDrawn: (card, held) => explainer()?.decorate(card, held), onCardsChanged: (refs) => explain?.release(refs), onRowsTouched: () => explain?.redrawRows() })) || null;
      if (!dock) return false;
      dock.element.addEventListener('click', onDockClick);
      dockBatch = approvalBatchUtils.bindApprovalBatchUx?.({
        scopeRoot: dock.element, document: doc, callbacks: batchCallbacks, turn: dock.batchTurn,
        decorateBanner: dock.decorateBanner, canApproveAll: (rows) => dock.unseenCount(rows) === 0,
      }) || null;
      dock.setShownChangeListener(() => dockBatch?.sync());
      return true;
    }
    if (chatTimeline) dockMakers.set(chatTimeline, ensureDock);

    // Row 257 Wave 4: a helper's waiting card is no row of this chat, so the pane's render says when it may have changed.
    let helperCardKey = '';
    function syncHelperCards() {
      const key = (helperCards()?.cardsOf(state, getSessionId()) || []).map((view) => view.parked_id).join(',');
      if (key === helperCardKey || !ensureDock()) return;
      helperCardKey = key;
      dock.sync();
    }
    if (chatTimeline) dockSyncs.set(chatTimeline, syncHelperCards);
    // A card in the dock hands the keyboard to the card that takes its place, else to the pane's message box.
    const resolveApprovalFocusFallback = (row) => (dock && dock.contains(row) ? dock.focusFallback(row) : resolveChatFocusFallback(row));

    // CTL-009: a resolved `false` from tools.approve/deny is a REFUSAL, not a
    // success — the approval reference is no longer pending (the approval
    // timeout deleted the pending entry before the click's IPC round-trip
    // landed, or the auxiliary fallback tier returned false for a stale
    // callId). Re-enable the controls so the user isn't stuck staring at a
    // permanently-disabled Allow/Deny pair, and surface a bounded message
    // instead of waiting forever for a row removal that will never come.
    // Returns true when refused so the caller bails before wiring the
    // row-removal watcher.
    function handleApprovalOutcomeRefused(result, { block, callId, logEvent, title }) {
      if (result !== false) {
        return false;
      }
      setApprovalBlockBusy(block, false);
      appendClientLog('WARN', logEvent, { callId });
      // A4: nothing waits on this card any more; fold it to its receipt.
      if (!(state.inactiveApprovalCallIds instanceof Set)) state.inactiveApprovalCallIds = new Set();
      state.inactiveApprovalCallIds.add(String(callId || ''));
      renderAll();
      // The person moved the chat to Plan or Propose under the card: the reply stops with its own calm card, no error.
      const session = state.sessions?.find?.((entry) => entry.id === String(getSessionId() || '').trim());
      const mode = String(session?.run_mode || '').toLowerCase();
      if (session?.plan_mode !== true && mode !== 'plan' && mode !== 'propose') showRefusedNotice(title);
      return true;
    }

    function showRefusedNotice(title) {
      showComposerActionError(new Error('This approval request was already resolved or is no longer active.'), title);
    }

    // Row 186: Allow once / Deny on a card that waited for the owner. The waiting request's own id is the only
    // handle; the live approve/deny bridge is never called for it.
    function answerParkedCard(button) {
      const tools = windowRef?.jennyShell?.tools;
      if (!tools || typeof tools.answerParked !== 'function') return;
      // Row 206 C15: as for a live card, a click just after this card took the dock's place was aimed at the last one.
      if (button.disabled || button.getAttribute('aria-busy') === 'true' || dockModule()?.tookPlaceJustNow?.(button)) return;
      const parkedId = String(button.dataset.parkedId || '').trim();
      if (!parkedId || !approvalClaims.claim(parkedId)) return;
      const deny = button.getAttribute('data-action') === 'deny-parked';
      const decision = deny ? 'deny' : 'approve';
      const block = resolveApprovalBlockContainer(button);
      const callId = String(state.parkedToolApprovals?.get?.(parkedId)?.call_id || block?.dataset?.callId || '').trim();
      const title = deny ? jt('chat.transcript.denyFailedTitle', 'Deny Failed') : jt('chat.transcript.approvalFailedTitle', 'Approval Failed');
      // The inbox controller loads the waiting requests, so it is there whenever a waiting card is.
      const refreshList = () => state.attentionInboxController?.refreshParkedApprovals?.();
      const heldFocus = Boolean(dock?.contains(button)) && button.contains(doc.activeElement);
      const focusNext = heldFocus ? dock.focusFallback(button.closest('.approval-gap-row')) : null;
      setApprovalBlockBusy(block, true);
      let request;
      try { request = Promise.resolve(tools.answerParked({ parked_id: parkedId, decision })); } catch (error) { request = Promise.reject(error); }
      request.then((result) => {
        if (!result || result.ok !== true) {
          setApprovalBlockBusy(block, false);
          appendClientLog('WARN', 'tool.parked_answer_refused', { parkedId, decision, reason: result?.reason || '' });
          showRefusedNotice(title);
          refreshList();
          return;
        }
        // Deny folds the card; Allow leaves it, answered, until the turn picks the answer up. The controller
        // updates what is held, repaints the chat and asks for the list again.
        state.attentionInboxController?.dropParked?.({ parkedId, callId }, decision);
        if (heldFocus && !button.isConnected && doc.activeElement === doc.body) focusNext?.focus?.();
      }).catch((error) => {
        setApprovalBlockBusy(block, false);
        appendClientLog('ERROR', 'tool.parked_answer_failed', { parkedId, message: error?.message || String(error) });
        showComposerActionError(error, title);
        refreshList();
      }).finally(() => approvalClaims.release(parkedId));
    }

    // The transcript click delegate's approval branches, in its order; true
    // when the click belonged to an approval card.
    function handleApprovalClick(event) {
      // "Why Jenny asks" opens its sentence; it answers nothing.
      if (cardLayout()?.toggleWhy?.(event.target)) {
        event.preventDefault();
        return true;
      }
      if (explainer()?.handleClick(event)) return true; // row 289: it answers nothing either
      const parkedAnswer = event.target.closest('[data-action="approve-parked"], [data-action="deny-parked"]');
      if (parkedAnswer) {
        event.preventDefault();
        answerParkedCard(parkedAnswer);
        return true;
      }

      // A4: a paused reply's card resumes that reply, like the queue strip.
      const resumeApproval = event.target.closest('[data-action="resume-paused-approval"]');
      if (resumeApproval) {
        event.preventDefault();
        if (!resumeApproval.disabled) {
          resumeApproval.disabled = true;
          Promise.resolve(state.runtimeSendController?.resume?.(resumeApproval.dataset.resumeKey))
            .catch(() => false).then(() => { resumeApproval.disabled = false; });
        }
        return true;
      }

      const toolApproveBtn = event.target.closest('.tool-approve-btn');
      if (toolApproveBtn) {
        event.preventDefault();
        // A2 double-click guard: the block is already busy (either button
        // mid-request) — ignore the re-click rather than firing a second
        // tools.approve for the same call. Row 206 C15: nor a click that lands
        // just after a docked card took the place, which was aimed at the last one.
        if (toolApproveBtn.disabled || toolApproveBtn.getAttribute('aria-busy') === 'true' || dockModule()?.tookPlaceJustNow?.(toolApproveBtn)) {
          return true;
        }
        const callId = resolveToolCallId(toolApproveBtn);
        if (callId && approvalClaims.claim(callId)) {
          const block = resolveApprovalBlockContainer(toolApproveBtn);
          // The scope is the button that was pressed ("Allow once" vs
          // "Always allow"), never a modifier read from elsewhere in the block.
          const alwaysAllow = toolApproveBtn.getAttribute('data-approval-scope') === 'always';
          // Row 87 C1: "Always allow for chats Jenny started" also asks the backend to save its offered rule.
          const remember = toolApproveBtn.getAttribute('data-approval-remember') === 'linked_children' ? 'linked_children' : undefined;
          // Row 166 D10: "Allow all" answers this call and asks the backend to take the round it offered.
          const round = toolApproveBtn.getAttribute('data-approval-round') === 'true';
          const approveOptions = { alwaysAllow, ...(remember ? { remember } : {}), ...(round ? { round: true } : {}) };
          const originSessionId = String(getSessionId() || '').trim();
          const approvalRow = toolApproveBtn.closest('.approval-gap-row') || block;
          const fallbackTarget = approvalRow ? resolveApprovalFocusFallback(approvalRow) : null;
          // Snapshot BEFORE setApprovalBlockBusy/disabling the button — disabling
          // can itself blur it, so this must reflect focus at click time.
          const heldFocus = !!(approvalRow && doc && approvalRow.contains(doc.activeElement));
          setApprovalBlockBusy(block, true);
          answerLiveApproval(toolApproveBtn, callId, originSessionId, (liveId) => window.jennyShell.tools.approve(liveId, { ...approveOptions, ...inChat(originSessionId) })).then((result) => {
            // CTL-009 refusal handling — see handleApprovalOutcomeRefused.
            if (handleApprovalOutcomeRefused(result, {
              block, callId, logEvent: 'tool.approve_refused', title: jt('chat.transcript.approvalFailedTitle', 'Approval Failed'),
            })) {
              return;
            }
            // Success: removeApprovalGapRow (renderer-turn-reducer-approval-gap.js)
            // splices this row out once the reducer sees the resolved status
            // come back over the event stream — watch for that removal and
            // restore focus to the pre-snapshotted fallback when it happens
            // (but only if the row actually held focus at click time — see
            // watchApprovalRowRemoval's heldFocus gate).
            // No re-enable here: the row (and its buttons) is on its way out.
            if (approvalRow) {
              const originStillCurrent = originSessionId === String(getSessionId() || '').trim();
              approvalReconciliation.start({ sessionId: originSessionId, reference: callId, row: approvalRow, block });
              if (originStillCurrent && approvalRow.isConnected) watchApprovalRowRemoval(approvalRow, fallbackTarget, heldFocus);
            }
          }).catch((error) => {
            setApprovalBlockBusy(block, false);
            appendClientLog('ERROR', 'tool.approve_failed', { callId, message: error.message || String(error) });
            showComposerActionError(error, jt('chat.transcript.approvalFailedTitle', 'Approval Failed'));
          }).finally(() => approvalClaims.release(callId));
        }
        return true;
      }

      const toolDenyBtn = event.target.closest('.tool-deny-btn');
      if (toolDenyBtn) {
        event.preventDefault();
        if (toolDenyBtn.disabled || toolDenyBtn.getAttribute('aria-busy') === 'true' || dockModule()?.tookPlaceJustNow?.(toolDenyBtn)) {
          return true;
        }
        const callId = resolveToolCallId(toolDenyBtn);
        if (callId && approvalClaims.claim(callId)) {
          const block = resolveApprovalBlockContainer(toolDenyBtn);
          const originSessionId = String(getSessionId() || '').trim();
          const approvalRow = toolDenyBtn.closest('.approval-gap-row') || block;
          const fallbackTarget = approvalRow ? resolveApprovalFocusFallback(approvalRow) : null;
          // Snapshot BEFORE setApprovalBlockBusy/disabling the button — see
          // the matching comment in the Allow branch above.
          const heldFocus = !!(approvalRow && doc && approvalRow.contains(doc.activeElement));
          setApprovalBlockBusy(block, true);
          answerLiveApproval(toolDenyBtn, callId, originSessionId, (liveId) => window.jennyShell.tools.deny(liveId, inChat(originSessionId))).then((result) => {
            // CTL-009 refusal handling — see handleApprovalOutcomeRefused.
            if (handleApprovalOutcomeRefused(result, {
              block, callId, logEvent: 'tool.deny_refused', title: jt('chat.transcript.denyFailedTitle', 'Deny Failed'),
            })) {
              return;
            }
            if (approvalRow) {
              const originStillCurrent = originSessionId === String(getSessionId() || '').trim();
              approvalReconciliation.start({ sessionId: originSessionId, reference: callId, row: approvalRow, block });
              if (originStillCurrent && approvalRow.isConnected) watchApprovalRowRemoval(approvalRow, fallbackTarget, heldFocus);
            }
          }).catch((error) => {
            setApprovalBlockBusy(block, false);
            appendClientLog('ERROR', 'tool.deny_failed', { callId, message: error.message || String(error) });
            showComposerActionError(error, jt('chat.transcript.denyFailedTitle', 'Deny Failed'));
          }).finally(() => approvalClaims.release(callId));
        }
        return true;
      }
      return false;
    }

    return {
      handleApprovalClick,
      resolveApprovalFocusFallback,
      watchApprovalRowRemoval,
      ensureDock,
      dispose() {
        disposed = true;
        disposeApprovalFocusRestore();
        approvalReconciliation.dispose(); approvalBatch?.dispose();
        if (chatTimeline) { dockMakers.delete(chatTimeline); dockSyncs.delete(chatTimeline); }
        dockBatch?.dispose();
        explain?.dispose();
        dock?.element.removeEventListener('click', onDockClick);
        dock?.dispose();
        dock = null;
      },
    };
  }

  /** True when this pane's approvals are drawn in its dock (made here on first need). */
  const ensureDockFor = (chatTimeline) => Boolean(chatTimeline && dockMakers.get(chatTimeline)?.());

  const syncDockFor = (chatTimeline) => dockSyncs.get(chatTimeline)?.();

  return { createApprovalCardBindings, ensureDockFor, syncDockFor };
});
