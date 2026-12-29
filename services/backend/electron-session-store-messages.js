// ElectronSessionStore message-history mutations (append, insert, update,
// replace, truncate-and-re-anchor). Installed on the class prototype by
// electron-session-store.js so the store surface is unchanged.
const { messageIntentMatches } = require('./conversation-store-port');
const { normalizeMessage } = require('./electron-session-store-normalize');
const { planInsertBefore, previewOfLast, previewOfMessage } = require('./session-message-store-helpers');
const { retainCompactionSnapshotForMessages } = require('./session-compaction-snapshot');
const { resolveReanchoredHistory } = require('./session-turn-events');

const messageMethods = {
  appendMessage(sessionId, message, { updatePreview = true, keepDraft = false } = {}) {
    const session = this.getSession(sessionId);
    if (!session) {
      return null;
    }
    const messageId = String(message?.id || '').trim();
    if (messageId) {
      const matches = session.messages.filter((entry) => String(entry?.id || '') === messageId);
      if (matches.length) {
        return matches.length === 1 && messageIntentMatches(matches[0], message)
          ? this._toSummary(session)
          : null;
      }
    }
    // Monotonic event_seq: an ordering anchor independent of array position, at least
    // messages.length so a legacy session (no stored counter) sorts new rows last.
    const effectiveSeq = Math.max(
      Number(session.message_seq_counter) || 0,
      session.messages.length
    );
    const normalized = normalizeMessage(
      { ...message, event_seq: effectiveSeq },
      session.last_model_used || ''
    );
    if (!normalized) {
      return null;
    }
    const messages = [...session.messages, normalized];
    return this.updateSession(sessionId, {
      messages,
      message_count: messages.length,
      message_seq_counter: effectiveSeq + 1,
      last_message_preview: updatePreview
        ? previewOfMessage(normalized) || session.last_message_preview
        : session.last_message_preview,
      last_model_used: String(normalized.model_used || session.last_model_used || ''),
      composer_draft: keepDraft ? session.composer_draft : '',
    });
  },

  // Context rows go just before the last user anchor; idempotent by row id; null on conflict.
  insertMessagesBefore(sessionId, anchorMessageId, rows) {
    const session = this.getSession(sessionId);
    const plan = session && planInsertBefore(session, anchorMessageId, rows, (row) => normalizeMessage(row, session.last_model_used || ''));
    if (!plan) return null;
    return plan.patch ? this.updateSession(sessionId, plan.patch) : this._toSummary(session);
  },

  updateMessage(sessionId, messageId, patch = {}) {
    // The cached canonical record avoids full-array normalization before the
    // target lookup. messages.map produces a new array, and
    // _withSessionMutation reuses tagged unchanged messages, so only the patched
    // message is normalized.
    const session = this._backend.getSession(sessionId);
    if (!session) {
      return null;
    }
    const targetId = String(messageId || '').trim();
    if (!targetId) {
      return null;
    }
    if (session.messages.filter((message) => String(message.id || '') === targetId).length !== 1) {
      return null;
    }
    let updatedMessage = null;
    const messages = session.messages.map((message) => {
      if (String(message.id || '') !== targetId) {
        return message;
      }
      updatedMessage = normalizeMessage(
        {
          ...message,
          ...patch,
          id: message.id,
          timestamp: message.timestamp,
        },
        session.last_model_used || ''
      );
      return updatedMessage;
    });
    if (!updatedMessage) {
      return null;
    }
    // JCA-003: an in-place edit INSIDE the snapshot's summarized prefix stales
    // the summary even though the (count, boundary-id) check still passes —
    // ids and length are unchanged. Reaction-only patches (the chat's markers, a
    // team message's `reactions`, row 223) don't alter what was summarized, so
    // they keep the snapshot; a team message's edit or delete stales it, so a
    // deleted message's words do not outlive it in the summary.
    const compactionStaled = session.compaction_snapshot
      && session.messages.findIndex((message) => String(message.id || '') === targetId)
        < session.compaction_snapshot.boundary_message_count
      && Object.keys(patch).some((key) => key !== 'message_reactions' && key !== 'reactions');
    return this.updateSession(sessionId, {
      messages,
      message_count: messages.length,
      last_message_preview: session.last_message_preview,
      ...(compactionStaled ? { compaction_snapshot: null } : {}),
    });
  },

  removeMessage(sessionId, messageId) {
    const session = this._backend.getSession(sessionId);
    if (!session) {
      return null;
    }
    const targetId = String(messageId || '').trim();
    if (!targetId) {
      return null;
    }
    if (session.messages.filter((message) => String(message.id || '') === targetId).length !== 1) {
      return null;
    }
    const targetIndex = session.messages.findIndex((message) => String(message.id || '') === targetId);
    const messages = session.messages.filter((message) => String(message.id || '') !== targetId);
    const compactionStaled = session.compaction_snapshot
      && targetIndex < session.compaction_snapshot.boundary_message_count;
    return this.updateSession(sessionId, {
      messages,
      message_count: messages.length,
      last_message_preview: session.last_message_preview,
      ...(compactionStaled ? { compaction_snapshot: null } : {}),
    });
  },

  replaceMessages(sessionId, messages) {
    const session = this.getSession(sessionId);
    if (!session) {
      return null;
    }
    const normalizedMessages = Array.isArray(messages)
      ? messages.map((message) => normalizeMessage(message, session.last_model_used || '')).filter(Boolean)
      : [];
    const lastMessage = normalizedMessages[normalizedMessages.length - 1] || null;
    return this.updateSession(sessionId, {
      messages: normalizedMessages,
      message_count: normalizedMessages.length,
      last_message_preview: previewOfLast(normalizedMessages) || '',
      last_model_used: String(lastMessage && lastMessage.model_used || session.last_model_used || ''),
      compaction_snapshot: retainCompactionSnapshotForMessages(
        session.compaction_snapshot,
        normalizedMessages
      ),
      // The seed measured a history that no longer exists.
      context_usage: null,
    });
  },

  // Truncate session history after a target user message. Used by the F2 edit-and-resend
  // flow: rewrites the messages list to end at the edited prompt and drops every turn_event
  // belonging to turns whose messages no longer survive. Returns null on missing session,
  // missing message, or a target that isn't role: 'user'. Preserves the target message's
  // id, timestamp, event_seq, and client_message_id so DOM addressability + memory refs
  // survive. Seq counters are NOT reset; future appends keep monotonic order.
  truncateAfterMessage(sessionId, messageId, options = {}) {
    const session = this.getSession(sessionId);
    if (!session) {
      return null;
    }
    const targetId = String(messageId || '').trim();
    if (!targetId) {
      return null;
    }
    const targetIndex = session.messages.findIndex(
      (message) => String(message?.id || '') === targetId
    );
    if (targetIndex < 0) {
      return null;
    }
    const targetMessage = session.messages[targetIndex];
    if (!targetMessage || targetMessage.role !== 'user') {
      return null;
    }
    const replaceContent = options.replaceMessageContent;
    const replaceAttachments = options.replaceMessageAttachments;
    const replaceSkillInvocation = options.replaceMessageSkillInvocation;
    let survivingTarget = targetMessage;
    if (typeof replaceContent === 'string' || Array.isArray(replaceAttachments)) {
      const patch = {
        ...targetMessage,
        id: targetMessage.id,
        timestamp: targetMessage.timestamp,
      };
      if (typeof replaceContent === 'string') patch.content = replaceContent;
      if (Array.isArray(replaceAttachments)) {
        patch.attachments = replaceAttachments;
      }
      if (replaceSkillInvocation !== undefined) patch.skill_invocation = replaceSkillInvocation;
      // Row 91: undefined keeps the stored image pin; null clears it (normalizeMessage drops a null pin).
      if (options.replaceMessageImagePromptPin !== undefined) patch.image_prompt_pin = options.replaceMessageImagePromptPin;
      if (typeof options.replaceMessageTurnId === 'string') patch.turn_id = options.replaceMessageTurnId;
      const normalized = normalizeMessage(patch, session.last_model_used || '');
      survivingTarget = normalized || targetMessage;
    }
    // Re-anchor modes live in session-turn-events and are shared with shadow storage.
    const { messages: nextMessages, turnEvents: nextTurnEvents, snapshotBasis } = resolveReanchoredHistory({
      messages: session.messages,
      targetIndex,
      targetId,
      survivingTarget,
      turnEvents: session.turn_events,
      preserveSupersededTurn: options.preserveSupersededTurn,
      targetUnchanged: survivingTarget === targetMessage,
    });
    // An edited message keeps its id, so its bookmark would name words that are gone (row 278). Those
    // after it go with their messages.
    const reworded = survivingTarget.content !== targetMessage.content
      || JSON.stringify(survivingTarget.attachments || []) !== JSON.stringify(targetMessage.attachments || []);
    const updated = this._updateSessionRecord(sessionId, {
      ...(reworded && session.bookmarks ? { bookmarks: session.bookmarks.filter((entry) => entry.message_id !== targetId) } : {}),
      messages: nextMessages,
      message_count: nextMessages.length,
      last_message_preview: previewOfLast(nextMessages) || '',
      turn_events: nextTurnEvents,
      active_turn: options.preserveActiveTurn === true ? session.active_turn : null,
      // Re-anchoring invalidates any compacted prefix that no longer survives.
      compaction_snapshot: retainCompactionSnapshotForMessages(session.compaction_snapshot, snapshotBasis),
      // Truncate and edit-and-resend both shorten/rewrite the measured history,
      // so the persisted context reading would over-report on a cold reopen.
      context_usage: null,
    });
    if (!updated) return null;
    return {
      ...updated,
      survivingTurnIds: [...new Set(nextTurnEvents.map((event) => String(event.turn_id || '')).filter(Boolean))],
    };
  },
};

module.exports = { messageMethods };
