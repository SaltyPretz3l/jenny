(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-user-questions-block'),
      require('./renderer-stream-handler-tools'),
      require('./renderer-enter-keydown-utils')
    );
    return;
  }
  root.rendererUserQuestionsActions = factory(
    root.rendererUserQuestionsBlock || {},
    root.rendererStreamHandlerTools || {},
    root.rendererEnterKeydownUtils || {}
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (
  userQuestionsRenderer,
  defaultStreamToolHandlers,
  enterKeydownUtils
) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // What the card holds now, in the wire shape chat.answerUserQuestions takes.
  function collectUserQuestionAnswers(block) {
    if (!block || typeof block.querySelectorAll !== 'function') {
      return [];
    }
    return Array.from(block.querySelectorAll('[data-user-question-id]')).map((questionNode) => {
      const id = String(questionNode.dataset?.userQuestionId || '').trim();
      const multiSelect = questionNode.dataset?.multiSelect === 'true';
      const freeText = questionNode.querySelector('[data-user-question-free-text]');
      if (freeText) {
        return { id, value: String(freeText.value || '') };
      }
      const selected = Array.from(questionNode.querySelectorAll('[data-user-question-option]:checked'))
        .map((option) => String(option.value || ''));
      const answer = {
        id,
        value: multiSelect ? selected : (selected[0] || ''),
      };
      const otherToggle = questionNode.querySelector('[data-user-question-other-toggle]');
      const otherInput = questionNode.querySelector('[data-user-question-other-input]');
      if (otherToggle?.checked && otherInput) {
        const other = String(otherInput.value || '');
        if (other) {
          answer.other = other;
        }
      }
      return answer;
    });
  }

  // How many questions have an answer (free text included): the composer's pick count.
  // Locks the card while its answers are in flight; unlocking lets it recompute Submit.
  // The card's own Submit and a composer send with picks (renderer-send-flow-helpers.js) share it.
  function setUserQuestionsBlockBusy(block, busy) {
    if (!block || typeof block.querySelectorAll !== 'function') {
      return;
    }
    block.setAttribute('aria-busy', busy ? 'true' : 'false');
    block.querySelectorAll('button, input, textarea, select').forEach((control) => {
      control.disabled = busy;
    });
    if (!busy) {
      userQuestionsRenderer?.syncUserQuestionsState?.(block);
    }
  }

  // The card's last sync stores its count (renderer-user-questions-block.js); a card
  // never synced yet is counted from its fields.
  function countUserQuestionPicks(block) {
    const cached = block?.getAttribute?.('data-pick-count');
    if (cached != null && cached !== '' && block.getAttribute('aria-busy') !== 'true') {
      return Number(cached) || 0;
    }
    if (!block || typeof block.querySelectorAll !== 'function') {
      return 0;
    }
    return Array.from(block.querySelectorAll('[data-user-question-id]'))
      .filter((questionNode) => userQuestionsRenderer?.isQuestionAnswered?.(questionNode)).length;
  }

  function isTextEntryTarget(target) {
    return Boolean(target?.matches?.('textarea, select, [contenteditable]:not([contenteditable="false"]), '
      + '[role="listbox"], [role="combobox"], [role="option"], [role="slider"], [role="spinbutton"], [role="textbox"]'))
      || (target?.matches?.('input') && !/^(?:radio|checkbox|button|submit)$/i.test(String(target.type || '')));
  }

  function createUserQuestionsActions(deps = {}) {
    const {
      state,
      doc,
      windowRef,
      appendClientLog = function noopAppendClientLog() {},
      showComposerActionError = function noopShowComposerActionError() {},
      resolveApprovalFocusFallback = function noopResolveApprovalFocusFallback() { return null; },
      watchApprovalRowRemoval = function noopWatchApprovalRowRemoval() {},
      isDisposed = function defaultIsDisposed() { return false; },
      getJennyShell = function defaultGetJennyShell() { return windowRef?.jennyShell; },
      getSessionMessages = function noopGetSessionMessages() { return []; },
      setSessionMessages = function noopSetSessionMessages() {},
      streamToolHandlers = defaultStreamToolHandlers,
    } = deps;
    let disposed = false;
    let pendingClear = null;

    function isActionDisposed() {
      return disposed || isDisposed();
    }

    // The answered count and Submit's enabled state (renderer-user-questions-block.js).
    function refreshUserQuestionsState(block) {
      userQuestionsRenderer?.syncUserQuestionsState?.(block);
    }

    // sessionId is the chat that asked: the owner may be elsewhere when the refusal arrives (JB-027).
    function markUserQuestionsStale(block, sessionId) {
      if (!block || block.dataset?.userQuestionsStale === 'true') {
        return;
      }
      const questionRef = String(block.dataset?.questionRef || '').trim();
      streamToolHandlers?.markUserQuestionsStale?.(sessionId, questionRef, {
        getSessionMessages,
        setSessionMessages,
      });
      // Keep what was asked: the receipt lists the prompts the card showed.
      const questions = Array.from(block.querySelectorAll('[data-user-question-id]')).map((questionNode) => ({
        id: String(questionNode.dataset?.userQuestionId || '').trim(),
        prompt: String(questionNode.querySelector('.user-questions-prompt-text')?.textContent || ''),
      }));
      const markup = userQuestionsRenderer?.renderUserQuestionsReceipt?.({
        toolCallId: String(block.dataset?.toolCallId || '').trim(),
        stale: true,
        questions,
      });
      if (!markup) {
        return;
      }
      block.dataset.userQuestionsStale = 'true';
      block.dataset.userQuestionsLivenessChecked = 'true';
      block.setAttribute('aria-label', jt('chat.questions.inactiveLabel', 'These questions are no longer active'));
      block.removeAttribute('aria-busy');
      block.innerHTML = markup;
    }

    function submitUserQuestions(block, decline) {
      if (!block || block.getAttribute('aria-busy') === 'true') {
        return;
      }
      const questionRef = String(block.dataset?.questionRef || '').trim();
      if (!questionRef) {
        return;
      }
      const originSessionId = String(state?.currentSessionId || '').trim();
      const fallbackTarget = resolveApprovalFocusFallback(block);
      const heldFocus = Boolean(doc && block.contains(doc.activeElement));
      const answers = decline ? null : collectUserQuestionAnswers(block);
      setUserQuestionsBlockBusy(block, true);
      const chat = getJennyShell()?.chat;
      const request = decline
        ? () => chat.declineUserQuestions(questionRef)
        : () => chat.answerUserQuestions(questionRef, { answers });
      Promise.resolve()
        .then(request)
        .then((result) => {
          if (isActionDisposed()) {
            return;
          }
          if (result === false) {
            // The waiter was already settled elsewhere (stream ended, another
            // window answered/declined, approval timeout). The stale receipt
            // is passive — also raise the explicit failure surface so the
            // user knows their answers were NOT delivered.
            markUserQuestionsStale(block, originSessionId);
            showComposerActionError(
              new Error('These questions were already resolved or are no longer active.'),
              decline ? jt('chat.questions.declineFailedTitle', 'Decline Failed') : jt('chat.questions.submitFailedTitle', 'Submit Failed')
            );
            return;
          }
          const currentSessionId = String(state?.currentSessionId || '').trim();
          if (originSessionId === currentSessionId && block.isConnected) {
            watchApprovalRowRemoval(block, fallbackTarget, heldFocus);
          }
        })
        .catch((error) => {
          if (isActionDisposed()) {
            return;
          }
          setUserQuestionsBlockBusy(block, false);
          appendClientLog(
            'ERROR',
            decline ? 'chat.decline_user_questions_failed' : 'chat.answer_user_questions_failed',
            {
              questionRef: questionRef.slice(0, 120),
              message: String(error?.message || error).slice(0, 200),
            }
          );
          showComposerActionError(error, decline ? jt('chat.questions.declineFailedTitle', 'Decline Failed') : jt('chat.questions.submitFailedTitle', 'Submit Failed'));
        });
    }

    function checkUserQuestionsLiveness(block) {
      const check = getJennyShell()?.chat?.hasPendingUserQuestions;
      if (
        isActionDisposed()
        || typeof check !== 'function'
        || !block
        || block.dataset?.userQuestionsLivenessChecked === 'true'
        || block.dataset?.userQuestionsStale === 'true'
        || block.getAttribute('aria-busy') === 'true'
      ) {
        return;
      }
      const questionRef = String(block.dataset?.questionRef || '').trim();
      if (!questionRef) {
        return;
      }
      const originSessionId = String(state?.currentSessionId || '').trim();
      block.dataset.userQuestionsLivenessChecked = 'true';
      Promise.resolve()
        .then(() => check(questionRef))
        .then((pending) => {
          const currentSessionId = String(state?.currentSessionId || '').trim();
          if (
            !isActionDisposed()
            && pending === false
            && block.isConnected
            && originSessionId === currentSessionId
          ) {
            markUserQuestionsStale(block, originSessionId);
          }
        })
        .catch(() => {
          // The probe is best-effort, but a transient IPC failure must not
          // burn the card's single liveness check: clear the one-shot flag so
          // the next hover/focus retries (markUserQuestionsStale re-sets it
          // when the card is genuinely demoted).
          if (block?.dataset && block.dataset.userQuestionsStale !== 'true') {
            delete block.dataset.userQuestionsLivenessChecked;
          }
        });
    }

    function changeEventFor(type) {
      const EventCtor = windowRef?.Event || globalThis.Event;
      return new EventCtor(type, { bubbles: true });
    }

    function isBusy(block) {
      return block.getAttribute('aria-busy') === 'true';
    }

    function focusOtherField(row) {
      row?.querySelector('[data-user-question-other-input]')?.focus();
    }

    // A radio pick that ticking Other is about to clear, kept on the row so an Other
    // left empty can hand it back (renderer-user-questions-block.js closes the row).
    function rememberPick(row, toggle) {
      if (toggle.type !== 'radio' || toggle.checked) {
        return;
      }
      const picked = row.closest('[data-user-question-id]')?.querySelector('[data-user-question-option]:checked');
      if (picked) {
        row.dataset.previousPick = String(picked.value || '');
      } else {
        delete row.dataset.previousPick;
      }
    }

    // Opens the Other field in place: ticks the hidden toggle (a radio group clears
    // the question's other picks) and puts the caret in the field.
    function openOtherRow(row) {
      const toggle = row?.querySelector('[data-user-question-other-toggle]');
      if (!toggle || toggle.disabled) {
        return;
      }
      row.setAttribute('data-open', 'true');
      rememberPick(row, toggle);
      if (!toggle.checked) {
        toggle.checked = true;
        toggle.dispatchEvent(changeEventFor('change'));
      }
      focusOtherField(row);
    }

    // The next required question still waiting for an answer, after the one holding
    // focus; the first one when none follows. Returns its first control.
    function focusNextUnanswered(block, from) {
      const nodes = Array.from(block.querySelectorAll('[data-user-question-id]'));
      const fromNode = from?.closest?.('[data-user-question-id]');
      const start = Math.max(0, nodes.indexOf(fromNode) + 1);
      const ordered = nodes.slice(start).concat(nodes.slice(0, start)).filter((node) => node !== fromNode);
      const isOpen = (node) => !userQuestionsRenderer?.isQuestionAnswered?.(node);
      const target = ordered.find((node) => node.getAttribute('data-optional') !== 'true' && isOpen(node))
        || ordered.find(isOpen);
      target?.querySelector('[data-user-question-free-text], [data-user-question-option]')?.focus();
    }

    // Enter submits a complete card from any option or Other field; a plain Enter on
    // an incomplete one moves to the next question still owed an answer. A free-text
    // box keeps plain Enter for a new line and submits on Ctrl+Enter. Shift+Enter, IME
    // composition and a button (Skip stays Skip) are left alone.
    function handleSubmitKeydown(event, block) {
      if (!block || isBusy(block) || event.altKey || event.metaKey) {
        return false;
      }
      if (!enterKeydownUtils?.shouldSendOnEnterKeydown?.(event) || event.target?.matches?.('button')) {
        return false;
      }
      if (event.target?.matches?.('textarea') && !event.ctrlKey) {
        return false;
      }
      event.preventDefault();
      const submit = block.querySelector('.user-questions-submit-btn');
      if (submit && !submit.disabled) {
        submit.click();
      } else {
        focusNextUnanswered(block, event.target);
      }
      return true;
    }

    function handleKeydown(event, block) {
      pendingClear = null;
      return handleSubmitKeydown(event, block);
    }

    // The card a digit key reaches: the one holding focus, else the newest live card
    // that still has a choice question to answer.
    function resolveDigitBlock(target, scope) {
      const own = target?.closest?.('.user-questions-block[data-question-ref]');
      if (own) {
        return own;
      }
      const live = Array.from(scope?.querySelectorAll?.('.user-questions-block[data-question-ref]') || [])
        .filter((block) => block.querySelector('[data-user-question-id][data-active="true"]'));
      return live[live.length - 1] || null;
    }

    // Digit N picks row N (the options, then Other) of the active question; a
    // multi-select question holding focus takes its own digits. Bound on the chat
    // pane, so it works without clicking into the card first; never in a text field
    // or the composer. The pick resyncs the card, which moves "active" on.
    function handleDigitKeydown(event, scope) {
      pendingClear = null;
      if (!/^[1-9]$/.test(String(event.key || '')) || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey
        || event.isComposing === true || event.keyCode === 229 || event.repeat === true) {
        return false;
      }
      const target = event.target;
      if (isTextEntryTarget(target) || target?.closest?.('.composer-wrap, [data-chat-node="composerWrap"]')) {
        return false;
      }
      const block = resolveDigitBlock(target, scope);
      if (!block || isBusy(block)) {
        return false;
      }
      const focused = target?.closest?.('[data-user-question-id]');
      const questionNode = focused && block.contains(focused) && focused.getAttribute('data-multi-select') === 'true'
        ? focused
        : block.querySelector('[data-user-question-id][data-active="true"]');
      const row = questionNode?.querySelectorAll('.user-questions-option')[Number(event.key) - 1];
      const input = row?.querySelector('input[type="radio"], input[type="checkbox"]');
      if (!input || input.disabled) {
        return false;
      }
      event.preventDefault();
      if (input.hasAttribute('data-user-question-other-toggle')) {
        openOtherRow(row.closest('.user-questions-other-option'));
        return true;
      }
      const next = input.type === 'checkbox' ? !input.checked : true;
      if (input.checked !== next) {
        input.checked = next;
        input.dispatchEvent(changeEventFor('change'));
      }
      // A multi-select pick keeps focus, so the next digits stay with that question
      // (a single choice moves on instead, and focus stays where it was).
      if (input.type === 'checkbox') {
        input.focus();
      }
      return true;
    }

    // A pointer press on a picked single-select row is remembered; the click that
    // follows clears it. Keyboard selection (Space) never clears, as a native radio.
    function handleOptionPointerdown(event) {
      pendingClear = null;
      const input = event.target?.closest?.('.user-questions-block[data-question-ref] label.user-questions-option')
        ?.querySelector('input[type="radio"][data-user-question-option]');
      if (input && !input.disabled && input.checked) {
        pendingClear = input;
      }
    }

    function handleOptionClick(event) {
      const input = pendingClear;
      if (!input || event.target !== input) {
        return false;
      }
      pendingClear = null;
      input.checked = false;
      refreshUserQuestionsState(input.closest('.user-questions-block[data-question-ref]'));
      return true;
    }

    // Typing in Other selects it (a radio group clears its siblings). Every edit
    // refreshes the count and Submit. The free-text box grows by CSS field-sizing.
    function handleFieldInput(event) {
      const target = event.target;
      const block = target?.closest?.('.user-questions-block[data-question-ref]');
      if (!block) {
        return;
      }
      if (target.matches('[data-user-question-other-input]')) {
        const toggle = target.closest('[data-user-question-id]')?.querySelector('[data-user-question-other-toggle]');
        if (toggle && !toggle.checked && String(target.value || '').trim() !== '') {
          toggle.checked = true;
        }
      }
      refreshUserQuestionsState(block);
    }

    function handleFieldChange(event) {
      const block = event.target?.closest?.('.user-questions-block[data-question-ref]');
      if (block) {
        refreshUserQuestionsState(block);
      }
    }

    // Leaving an empty Other field folds it back to the quiet "Other…" row.
    function handleFocusout(event) {
      const input = event.target;
      if (!input?.matches?.('[data-user-question-other-input]')) {
        return;
      }
      const row = input.closest('.user-questions-other-option');
      const block = input.closest('.user-questions-block[data-question-ref]');
      if (!row || !block || isBusy(block) || String(input.value || '').trim() !== '') {
        return;
      }
      if (event.relatedTarget && row.contains(event.relatedTarget)) {
        return;
      }
      input.value = '';
      const toggle = row.querySelector('[data-user-question-other-toggle]');
      if (toggle) {
        toggle.checked = false;
      }
      const previous = row.dataset.previousPick;
      delete row.dataset.previousPick;
      const restore = previous == null ? null : Array.from(row.closest('[data-user-question-id]')
        ?.querySelectorAll('[data-user-question-option]') || []).find((option) => option.value === previous);
      if (restore) {
        restore.checked = true;
      }
      row.setAttribute('data-open', 'false');
      refreshUserQuestionsState(block);
    }

    // A click on the quiet "Other…" row ticks the toggle through its label; the
    // caret then moves into the field it opened (keyboard selection included, as
    // the hidden toggle leaves the page once the field shows).
    function handleOtherTriggerClick(event) {
      const trigger = event.target?.closest?.('.user-questions-block[data-question-ref] .user-questions-other-trigger');
      if (!trigger || event.target.matches('[data-user-question-other-input]')) {
        return;
      }
      const row = trigger.closest('.user-questions-other-option');
      // The label's own click runs before it ticks the toggle: the pick it clears is still readable.
      const toggle = row.querySelector('[data-user-question-other-toggle]');
      if (toggle) {
        rememberPick(row, toggle);
      }
      const settle = typeof windowRef?.setTimeout === 'function' ? windowRef.setTimeout.bind(windowRef) : setTimeout;
      settle(() => {
        if (!isActionDisposed() && row.querySelector('[data-user-question-other-toggle]')?.checked) {
          row.setAttribute('data-open', 'true');
          focusOtherField(row);
        }
      }, 0);
    }

    function dispose() {
      disposed = true;
      pendingClear = null;
    }

    return {
      checkUserQuestionsLiveness,
      handleDigitKeydown,
      handleFieldChange,
      handleFieldInput,
      handleFocusout,
      handleKeydown,
      handleOptionClick,
      handleOptionPointerdown,
      handleOtherTriggerClick,
      submitUserQuestions,
      dispose,
    };
  }

  return { createUserQuestionsActions, collectUserQuestionAnswers, countUserQuestionPicks, setUserQuestionsBlockBusy };
});
