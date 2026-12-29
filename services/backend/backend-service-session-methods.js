/* services/backend/backend-service-session-methods.js - BackendService methods for sessions (list/create/rename/delete, messages, preferences and the primary chat).
 *
 * Installed on BackendService.prototype via installPrototypeMethods so the class
 * surface (and test stubs on prototypes or instances) stays unchanged.
 */
const path = require('path');

const { bindServiceDelegates } = require('../shared/install-prototype-methods');
const sessions = require('./backend-sessions');
const { listHelperSessions } = require('./helper-session-list');
const { deleteSessionWithQuiescence: _deleteSessionWithQuiescence } = require('./backend-session-delete-lifecycle');
const { PRIMARY_PROTECTED, ensurePrimarySession: _ensurePrimarySession, isPrimarySession } = require('./primary-session');
const { trackMemoryOptOutChange: _trackMemoryOptOutChange } = require('./backend-memory');
const { isReadOnlyPrimaryChat } = require('../shell-config-primary-chat');

// Jenny's model pin (primaryChat.model) is the source of truth; a recreated primary (fresh profile, import) loses its
// preferred_model, so re-apply the pin once the session exists. Never throws; a newer build's block is left alone.
async function reconcilePrimaryModelPin(service, sessionId) {
  try {
    const block = service.configService?.getState?.()?.primaryChat;
    const model = block && !isReadOnlyPrimaryChat(block) ? block.model : '';
    if (!sessionId || typeof model !== 'string' || !model) return;
    if (require('./team-engine-models').isReservedTeamModelId(service, model)) return; // OD-1: never Jenny's own model
    if (service.sessionStore?.getSessionSummary?.(sessionId)?.preferred_model === model) return;
    await service.setSessionPreferences(sessionId, { preferred_model: model });
    service._emitServiceLog('INFO', 'primary_session.model_pin_reconciled', { sessionId });
  } catch (error) {
    try {
      service._emitServiceLog('WARN', 'primary_session.model_pin_reconcile_failed', {
        errorName: String(error?.name || 'Error').slice(0, 80),
      });
    } catch (_logError) { /* logging must not break startup */ }
  }
}

const sessionMethods = {
  ...bindServiceDelegates({
    listSessions: sessions.listSessions,
    listHelperSessions,
    renameSession: sessions.renameSession,
    getSessionMessages: sessions.getSessionMessages,
    setSessionMeta: sessions.setSessionMeta,
    setMessageBookmark: sessions.setMessageBookmark,
    sweepEmptySessions: sessions.sweepEmptySessions,
    updateSessionMessage: sessions.updateSessionMessage,
  }, { async: true }),

  ...bindServiceDelegates({
    pauseSessionAutoRun: sessions.pauseSessionAutoRun,
    createLinkedChildSession: sessions.createLinkedChildSession,
  }),

  getSessionSummariesForScheduler() {
    return this.sessionStore.listSessions();
  },

  getBackgroundRuntimeRoot() {
    return path.join(this.options.userDataPath, 'background-memory');
  },

  async createSession({
    title, preferences, sessionType, initialPrompt, linkedTaskId, projectId, draftImageAttachments,
    handoffFromSessionId,
  } = {}) {
    return sessions.createSession(this, {
      title, preferences, sessionType, initialPrompt, linkedTaskId, projectId, draftImageAttachments,
      handoffFromSessionId,
    });
  },

  async deleteSession(sessionId, options) {
    // Row 69: refuse the primary chat before the deletion lifecycle cancels its stream.
    if (isPrimarySession(this.sessionStore, sessionId)) {
      return { object: 'session', id: String(sessionId).trim(), deleted: false, reason: PRIMARY_PROTECTED };
    }
    return _deleteSessionWithQuiescence(this, sessionId, options);
  },

  // Row 69: the profile's one primary Jenny chat. Internal path only (the wiring runs it deferred after
  // the window exists); never throws, and sessions.create can never mint a primary.
  async ensurePrimarySession() {
    const result = await _ensurePrimarySession({
      sessionStore: this.sessionStore,
      createSession: (options) => sessions.createSession(this, options),
      featureFlags: this.featureFlags,
      log: (level, event, details) => this._emitServiceLog(level, event, details),
    });
    await reconcilePrimaryModelPin(this, result?.session_id);
    return result;
  },

  getSessionDirectory() {
    return this.toolExecutor?.getSessionDirectoryService?.() || null;
  },

  async setSessionPreferences(sessionId, preferences = {}) {
    return _trackMemoryOptOutChange(this, sessionId, () => sessions.setSessionPreferences(this, sessionId, preferences));
  },

  async editUserMessageAndTruncate(sessionId, messageId, payload = {}) {
    const normalizedSessionId = String(sessionId || '').trim();
    const normalizedMessageId = String(messageId || '').trim();
    if (!normalizedSessionId || !normalizedMessageId) return null;
    return this.sessionTurnActors.runSessionMutation(
      normalizedSessionId,
      'sessions.edit_and_truncate',
      () => null,
      () => sessions.editUserMessageAndTruncate(this, normalizedSessionId, normalizedMessageId, payload),
      { requireIdle: true }
    );
  },
};

module.exports = { sessionMethods };
