'use strict';

const path = require('node:path');

const { recoverTurnEventJournal } = require('../session-recovery-service');
const { TerminalCoordinator } = require('./chat-stream-terminal-coordinator');
const { ElectronSessionStore } = require('./electron-session-store');
const { removeLegacyShadowStore } = require('./legacy-shadow-cleanup');
const { ensureSessionTurnActorRegistry } = require('./session-turn-actor');
const { TerminalRepairStore } = require('./terminal-repair-store');
const { TurnEventJournal } = require('./turn-event-journal');
const { initializeApplicationProjects } = require('../projects/application-project-scope');

function initializeConversationStorage(service, options) {
  const logger = (level, event, details) => service._emitServiceLog(level, event, details);
  const writeDebounceMs = 500;
  service.sessionStore = new ElectronSessionStore(
    path.join(options.userDataPath, 'sessions.json'),
    {
      shellConfigService: service.configService,
      logger,
      writeDebounceMs,
    }
  );
  initializeApplicationProjects(service, options);
  if (typeof service.configService?.setWorkspaceSessionIdProvider === 'function') {
    service.configService.setWorkspaceSessionIdProvider(
      () => service.sessionStore.getSessionIds()
    );
  }
  service.turnEventJournal = new TurnEventJournal(
    path.join(options.userDataPath, 'turn-event-journal.json'),
    { logger }
  );
  service.terminalRepairStore = new TerminalRepairStore(
    path.join(options.userDataPath, 'terminal-repairs.json'),
    { logger }
  );
  service.sessionTurnActors = ensureSessionTurnActorRegistry(service);
  service.sessionConversationStore = service.sessionStore.conversationStore;
  service.conversationStore = service.sessionConversationStore;
  service.terminalCoordinator = new TerminalCoordinator({
    actorRegistry: service.sessionTurnActors,
    journal: service.turnEventJournal,
    repairStore: service.terminalRepairStore,
    emitTerminal(payload) {
      service.emit('chat-stream', payload);
      return true;
    },
    emitDurabilityUpdate(payload) {
      const messageId = Array.isArray(payload.persistedMessageIds)
        ? payload.persistedMessageIds.at(-1)
        : '';
      if (!messageId) return false;
      service.emit('chat-stream', {
        type: 'message_updated',
        sessionId: payload.sessionId,
        streamId: payload.streamId,
        messageId,
        patch: { durability: payload.durability },
      });
      return true;
    },
    logger,
  });
  service._pendingSessionMigrationScheduled = false;
  service._pendingSessionMigrationImmediate = null;
  recoverTurnEventJournal({
    sessionStore: service.sessionStore,
    journal: service.turnEventJournal,
    logger,
  });
  // The retired shadow store's leftover chat copies (row 235 W2.1); async and best effort.
  service.legacyShadowCleanup = removeLegacyShadowStore(options.userDataPath, { logger })
    .catch(() => ({ removed: 0, failed: 1 }));
}

module.exports = {
  initializeConversationStorage,
};
