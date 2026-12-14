'use strict';

function createFakeIpcMain() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    handlers,
    listeners,
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
    on(channel, listener) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(listener);
    },
    off(channel, listener) {
      listeners.get(channel)?.delete(listener);
    },
    removeListener(channel, listener) {
      listeners.get(channel)?.delete(listener);
    },
    async invoke(channel, event = {}, ...args) {
      const handler = handlers.get(channel);
      if (typeof handler !== 'function') {
        throw new Error(`No IPC handler registered for ${channel}`);
      }
      return handler(event, ...args);
    },
    emit(channel, event = {}, ...args) {
      for (const listener of [...(listeners.get(channel) || [])]) {
        listener(event, ...args);
      }
    },
  };
}

module.exports = { createFakeIpcMain };
