(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.chatBubbleActionUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const _stringUtils = typeof globalThis !== 'undefined' && typeof globalThis.stringUtils !== 'undefined' ? globalThis.stringUtils
    : typeof require === 'function' ? require('../../shared/string-utils')
    : { normalizeString: function (v) { return String(v || '').trim(); }, normalizeId: function (v) { return String(v || '').trim(); } };
  const { normalizeString, normalizeId } = _stringUtils;
  const _terminalStatusVocabulary = typeof globalThis !== 'undefined' && typeof globalThis.chatTerminalStatusVocabulary !== 'undefined'
    ? globalThis.chatTerminalStatusVocabulary
    : typeof require === 'function' ? require('./chat-terminal-status-vocabulary')
    : null;
  const { normalizeTerminalStatus, coarseRenderStatus } = _terminalStatusVocabulary;

  const STREAMING_STATUS = 'streaming';
  const COMPLETE_STATUS = 'complete';
  const ERROR_STATUS = 'error';
  const ELABORATE_PROMPT = 'Can you elaborate on that?';
  const FOLLOW_UP_ACTION_BUSY_REASON =
    jt('shell.fallback.waitForCurrentResponse', 'Wait for the current response to finish before trying that.');
  const FOLLOW_UP_AUTH_BLOCKED_REASON =
    jt('chat.bubbleActions.signInBeforeTrying', 'Sign in before trying that.');
  const FOLLOW_UP_BACKEND_NOT_READY_REASON =
    jt('chat.bubbleActions.waitForBackend', 'Wait for Jenny to finish connecting before trying that.');
  const REGENERATE_DISABLED_REASON =
    jt('shell.fallback.regenerateLatestOnly', 'Regenerate is only available for the latest assistant reply.');
  const REGENERATE_MISSING_SOURCE_REASON =
    jt('shell.fallback.sourcePromptNotFound', 'Could not find the source prompt for this reply.');
  const REGENERATE_TEXT_ATTACHMENTS_REASON =
    jt('shell.fallback.regenerateTextAttachmentsUnsupported', 'Regenerate cannot replay text file attachments yet.');
  const EDIT_DISABLED_REASON_DURING_EDIT = jt('chat.bubbleActions.finishCurrentEdit', 'Finish the current edit first.');
  const HANDOFF_PREPARATION_RETRY_REASON =
    jt('chat.bubbleActions.handoffPreparationRetry', 'Retry this from the New session card.');
  const APPLICATION_TURN_RETRY_REASON = jt('chat.bubbleActions.applicationTurnRetry', 'Send a message to continue.');
  // The anchor of an app-started turn is an app label (services/backend/session-handoff-context.js
  // and application-turns.js), so Retry and Edit would replay it as an ordinary prompt: only the
  // proposal card runs a preparation turn again, and a wake or auto-resume continues with a message.
  const APPLICATION_TURNS = new Set(['handoff_preparation', 'wake', 'auto_resume', 'scheduled_check', 'digest']);
  // The quiet line an app-started turn draws (owner pick C1 for row 85): a fired scheduled check names
  // its title (its label is "Scheduled check: <title>", primary-scheduled-check.js); a row 86 digest reads
  // "While you were away"; an auto-resume keeps its sentence. Wake and preparation turns draw nothing
  // (their card says why they ran).
  function applicationTurnNoteText(message) {
    const kind = applicationTurnOf(message);
    if (kind === 'digest') return jt('chat.applicationTurn.digest', 'While you were away');
    if (kind !== 'scheduled_check') {
      return jt('chat.applicationTurn.autoResumed', 'Resumed automatically after a turn-budget stop');
    }
    const title = normalizeString(message?.content).replace(/^Scheduled check:\s*/, '');
    return jt('chat.applicationTurn.scheduledCheck', 'Scheduled check · {title}', { title });
  }

  function applicationTurnOf(message) {
    const kind = normalizeString(message?.application_turn);
    return normalizeString(message?.role) === 'user' && APPLICATION_TURNS.has(kind) ? kind : '';
  }
  const NON_REPLY_ASSISTANT_KINDS = new Set([
    'interactive_round_recap',
    'proactive_suggestion',
    'question_batch',
    'slash_command_output',
    'memory_note',
    'tool_use',
  ]);

  // Unrecognized statuses fail closed to 'unknown'; eligibility only accepts complete/error.
  function normalizeMessageStatus(message) {
    const status = normalizeString(message?.status);
    if (!status) {
      return COMPLETE_STATUS;
    }
    return coarseRenderStatus(normalizeTerminalStatus(status));
  }

  function isReplyEligibleAssistantMessage(message) {
    const source = message || {};
    const role = normalizeString(source.role);
    const kind = normalizeString(source.kind);
    const status = normalizeMessageStatus(source);
    return role === 'assistant'
      && status === COMPLETE_STATUS
      && !NON_REPLY_ASSISTANT_KINDS.has(kind);
  }

  function getLatestReplyAssistantMessageId(messages) {
    const list = Array.isArray(messages) ? messages : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (isReplyEligibleAssistantMessage(list[index])) {
        return normalizeId(list[index].id);
      }
    }
    return '';
  }

  /* A failed assistant message is retryable only when it is the session's last assistant message; newer assistant output makes it stale. */
  function isRetryEligibleFailedAssistantMessage(message, list, targetIndex) {
    const source = message || {};
    if (normalizeString(source.role) !== 'assistant') return false;
    if (NON_REPLY_ASSISTANT_KINDS.has(normalizeString(source.kind))) return false;
    if (normalizeMessageStatus(source) !== ERROR_STATUS) return false;
    for (let index = list.length - 1; index > targetIndex; index -= 1) {
      if (normalizeString(list[index]?.role) === 'assistant') return false;
    }
    return true;
  }

  function buildReplayableImageAttachments(message) {
    return (Array.isArray(message?.attachments) ? message.attachments : [])
      .filter((attachment) => normalizeString(attachment?.kind) === 'image')
      .map((attachment) => ({
        id: normalizeId(attachment?.id),
        kind: 'image',
        displayName: normalizeString(attachment?.displayName),
        mimeType: normalizeString(attachment?.mimeType),
        sizeBytes: Math.max(Number(attachment?.sizeBytes || 0), 0),
        width: Math.max(Number(attachment?.width || 0), 0),
        height: Math.max(Number(attachment?.height || 0), 0),
        assetPath: normalizeString(attachment?.assetPath),
        sourceKind: normalizeString(attachment?.sourceKind) || 'file',
      }))
      .filter((attachment) => attachment.assetPath);
  }

  function hasTextAttachmentMetadata(message) {
    return (Array.isArray(message?.attachments) ? message.attachments : []).some(
      (attachment) => normalizeString(attachment?.kind) === 'text'
    );
  }

  function resolveRegenerateRequest(messageId, messages, options) {
    const settings = options || {};
    const list = Array.isArray(messages) ? messages : [];
    const targetId = normalizeId(messageId);
    const latestReplyAssistantMessageId =
      normalizeId(settings.latestReplyAssistantMessageId) || getLatestReplyAssistantMessageId(list);
    const blockedResult = {
      allowed: false,
      prompt: '',
      visiblePrompt: '',
      replayImageAttachments: [],
      sourceMessageId: '',
      targetMessageId: targetId,
      hasTextAttachments: false,
      reason: REGENERATE_DISABLED_REASON,
    };
    if (!targetId) {
      return blockedResult;
    }

    const idToIndex = settings.idToIndex instanceof Map ? settings.idToIndex : null;
    const targetIndex = idToIndex
      ? (idToIndex.get(targetId) ?? -1)
      : list.findIndex((message) => normalizeId(message?.id) === targetId);
    if (targetIndex === -1) {
      return blockedResult;
    }

    const targetMessage = list[targetIndex];
    const isStandardTarget = normalizeId(targetMessage?.id) === latestReplyAssistantMessageId
      && isReplyEligibleAssistantMessage(targetMessage);
    const isErrorTarget = settings.allowErrorTarget === true
      && isRetryEligibleFailedAssistantMessage(targetMessage, list, targetIndex);
    if (!isStandardTarget && !isErrorTarget) {
      return blockedResult;
    }

    if (settings.followUpActionsBusy === true) {
      return {
        ...blockedResult,
        reason: FOLLOW_UP_ACTION_BUSY_REASON,
      };
    }

    // F36: the latest plan decision between a message and the user message
    // before it (Build it resolves inside the turn and adds no user message).
    // A steer row is never a replay's prompt.
    const isOpeningUserMessage = (entry) => normalizeString(entry?.role) === 'user' && normalizeString(entry?.kind) !== 'steer';
    const readPlanState = (fromIndex) => {
      for (let index = fromIndex; index >= 0; index -= 1) {
        if (isOpeningUserMessage(list[index])) return { state: '', userIndex: index };
        if (normalizeString(list[index]?.kind) === 'plan_document') {
          const plan = list[index]?.plan_document;
          return { state: normalizeString(plan?.state || plan?.transition), userIndex: -1 };
        }
      }
      return { state: '', userIndex: -1 };
    };
    const isApprovedPlanState = (value) => value === 'approved' || value === 'approved_auto';
    const buildPrompt = jt('chat.planDocument.buildAcceptedMessage', 'Build the accepted plan.');
    let sourceIndex = -1;
    for (let index = targetIndex - 1; index >= 0; index -= 1) {
      if (isOpeningUserMessage(list[index])) {
        sourceIndex = index;
        break;
      }
    }
    const sourceMessage = sourceIndex >= 0 ? list[sourceIndex] : null;
    const latestPlanState = isErrorTarget ? readPlanState(targetIndex - 1).state : '';
    // A failed retry of the build replays that build message in the mode Build it chose.
    const retriedBuildState = isErrorTarget && sourceMessage && !latestPlanState
      && normalizeString(sourceMessage.content) === buildPrompt
      ? readPlanState(sourceIndex - 1).state
      : '';

    if (!sourceMessage) {
      return {
        ...blockedResult,
        reason: REGENERATE_MISSING_SOURCE_REASON,
      };
    }

    const sourceApplicationTurn = applicationTurnOf(sourceMessage);
    if (sourceApplicationTurn) {
      return {
        ...blockedResult,
        sourceMessageId: normalizeId(sourceMessage.id),
        reason: sourceApplicationTurn === 'handoff_preparation' ? HANDOFF_PREPARATION_RETRY_REASON : APPLICATION_TURN_RETRY_REASON,
      };
    }

    if (isApprovedPlanState(latestPlanState)) {
      return {
        allowed: true,
        prompt: buildPrompt,
        visiblePrompt: buildPrompt,
        replayImageAttachments: [],
        sourceMessageId: '',
        targetMessageId: targetId,
        hasTextAttachments: false,
        runModeOverride: latestPlanState === 'approved_auto' ? 'auto' : 'ask',
        reason: '',
      };
    }

    const prompt = normalizeString(sourceMessage.content);
    const replayImageAttachments = buildReplayableImageAttachments(sourceMessage);
    const hasTextAttachments = hasTextAttachmentMetadata(sourceMessage);
    if (hasTextAttachments) {
      return {
        ...blockedResult,
        prompt,
        visiblePrompt: prompt,
        replayImageAttachments,
        sourceMessageId: normalizeId(sourceMessage.id),
        hasTextAttachments: true,
        reason: REGENERATE_TEXT_ATTACHMENTS_REASON,
      };
    }

    if (!prompt && !replayImageAttachments.length) {
      return {
        ...blockedResult,
        sourceMessageId: normalizeId(sourceMessage.id),
        reason: REGENERATE_MISSING_SOURCE_REASON,
      };
    }

    return {
      allowed: true,
      prompt,
      visiblePrompt: prompt,
      replayImageAttachments,
      sourceMessageId: normalizeId(sourceMessage.id),
      targetMessageId: targetId,
      hasTextAttachments: false,
      ...(isApprovedPlanState(retriedBuildState)
        ? { runModeOverride: retriedBuildState === 'approved_auto' ? 'auto' : 'ask' }
        : {}),
      reason: '',
    };
  }

  function buildMessageActionModel(message, options) {
    const settings = options || {};
    const source = message || {};
    const role = normalizeString(source.role);
    const messageId = normalizeId(source.id);
    const kind = normalizeString(source.kind);
    const isSteer = kind === 'steer';
    const status = normalizeMessageStatus(source);
    const latestReplyAssistantMessageId = normalizeId(settings.latestReplyAssistantMessageId);
    const followUpActionsBusy = settings.followUpActionsBusy === true;
    const followUpDisabledReason = normalizeString(
      settings.followUpDisabledReason || (followUpActionsBusy ? FOLLOW_UP_ACTION_BUSY_REASON : '')
    );
    const regenerateRequest =
      settings.regenerateRequest && typeof settings.regenerateRequest === 'object'
        ? settings.regenerateRequest
        : null;
    const isAssistant = role === 'assistant';
    const isUser = role === 'user';
    const isLatestReplyAssistant =
      isReplyEligibleAssistantMessage(source)
      && !!messageId
      && messageId === latestReplyAssistantMessageId;
    const isStreamingAssistant = isAssistant && status === STREAMING_STATUS;
    const isInteractiveBatch = isAssistant && kind === 'question_batch';
    const isInteractiveRoundRecap = isAssistant && kind === 'interactive_round_recap';
    const isSpecialAssistantCard = isInteractiveBatch || isInteractiveRoundRecap;
    const durability = source.durability && typeof source.durability === 'object'
      ? source.durability
      : null;
    const unsavedReplyVisible = isAssistant
      && !isStreamingAssistant
      && normalizeString(durability?.state).toLowerCase() === 'unsaved';
    const editingMessageId = normalizeId(settings.editingMessageId);
    const isEditingThisRow = !!editingMessageId
      && !!messageId
      && editingMessageId === messageId;
    // The editor's footer takes the hover row's place while its message is edited.
    const showHoverRow = !isEditingThisRow
      && (isUser || (isAssistant && !isStreamingAssistant && !isSpecialAssistantCard));
    // A stopped reply has no error card, so its Regenerate lives here while it is the last reply.
    const isStoppedTail = isAssistant && status === ERROR_STATUS && !!messageId
      && normalizeId(settings.resumeTailMessageId) === messageId
      && /^user_(cancel|explicit)$/.test(normalizeString(source.terminal_subcode));
    const regenerateEnabled = !followUpDisabledReason
      && (isStoppedTail || (isLatestReplyAssistant && regenerateRequest?.allowed === true));
    const regenerateReason = regenerateEnabled
      ? ''
      : followUpDisabledReason || normalizeString(regenerateRequest?.reason) || REGENERATE_DISABLED_REASON;

    const editLockedByOtherEdit = !!editingMessageId
      && !!messageId
      && editingMessageId !== messageId;
    const editEnabled = isUser
      && !followUpDisabledReason
      && !isEditingThisRow
      && !editLockedByOtherEdit;
    const branchVisible = !!messageId
      && (isUser || isAssistant)
      && !isStreamingAssistant
      && !kind
      && settings.branchUnavailable !== true;
    const branchEnabled = branchVisible && !followUpDisabledReason;
    let editReason = '';
    if (isUser) {
      if (followUpDisabledReason) {
        editReason = followUpDisabledReason;
      } else if (editLockedByOtherEdit) {
        editReason = EDIT_DISABLED_REASON_DURING_EDIT;
      }
    }
    // Pin to board (row 150 slice C5): only when the caller says the `project_boards` flag is on, so a row without it is unchanged.
    const pinVisible = settings.pinToBoard === true && !isSteer && !!messageId && !!normalizeString(source.content)
      && (isUser || isReplyEligibleAssistantMessage(source));
    // Bookmark (row 278): `bookmarked` is a boolean where the chat can keep one, else absent.
    const bookmarkVisible = typeof settings.bookmarked === 'boolean' && !isSteer && !!messageId
      && (isUser || isReplyEligibleAssistantMessage(source));
    return {
      role,
      status,
      isLatestAssistant: isLatestReplyAssistant,
      showHoverRow,
      showMeta: isAssistant && !isStreamingAssistant && !isSpecialAssistantCard,
      unsavedReply: {
        visible: unsavedReplyVisible,
        artifactId: unsavedReplyVisible ? normalizeId(durability?.artifact_id || durability?.artifactId) : '',
        reason: unsavedReplyVisible ? normalizeString(durability?.reason) : '',
        scope: unsavedReplyVisible ? normalizeString(durability?.scope) : '',
      },
      actions: {
        edit: {
          visible: isUser && !isSteer && !applicationTurnOf(source),
          enabled: editEnabled,
          reason: editReason,
        },
        regenerate: {
          visible: (isLatestReplyAssistant || isStoppedTail) && !isSpecialAssistantCard,
          enabled: regenerateEnabled,
          reason: regenerateReason,
        },
        branch: {
          visible: branchVisible,
          enabled: branchEnabled,
          reason: branchVisible && !branchEnabled ? followUpDisabledReason : '',
        },
        copy: {
          visible: (isAssistant && !isSpecialAssistantCard) || isUser,
          enabled: isAssistant || isUser,
        },
        elaborate: {
          visible: isLatestReplyAssistant && !isSpecialAssistantCard,
          enabled: isLatestReplyAssistant && !followUpDisabledReason,
          reason: isLatestReplyAssistant ? followUpDisabledReason : '',
        },
        ...(settings.pinToBoard === true ? { pin: { visible: pinVisible, enabled: pinVisible } } : {}),
        ...(bookmarkVisible ? { bookmark: { visible: true, enabled: true, on: settings.bookmarked } } : {}),
      },
    };
  }

  function getElaboratePrompt(message, options) {
    const model = buildMessageActionModel(message, options);
    return model.actions.elaborate.visible && model.actions.elaborate.enabled
      ? ELABORATE_PROMPT
      : '';
  }

  return {
    STREAMING_STATUS,
    COMPLETE_STATUS,
    ERROR_STATUS,
    ELABORATE_PROMPT,
    FOLLOW_UP_ACTION_BUSY_REASON,
    FOLLOW_UP_AUTH_BLOCKED_REASON,
    FOLLOW_UP_BACKEND_NOT_READY_REASON,
    REGENERATE_DISABLED_REASON,
    REGENERATE_MISSING_SOURCE_REASON,
    REGENERATE_TEXT_ATTACHMENTS_REASON,
    EDIT_DISABLED_REASON_DURING_EDIT,
    applicationTurnNoteText,
    applicationTurnOf,
    buildMessageActionModel,
    getLatestReplyAssistantMessageId,
    getElaboratePrompt,
    isReplyEligibleAssistantMessage,
    resolveRegenerateRequest,
    buildReplayableImageAttachments,
    hasTextAttachmentMetadata,
  };
});
