// SessionStorageBackend loaded-session cache: transcript-cache pressure and
// availability notices, the LRU touch and the prune that evicts under the
// 30-session and byte limits. Installed on the backend prototype by
// session-storage-backend.js, so every method keeps its name and `this`.
const { evictLoadedSession } = require('./session-storage-durability');

const cacheMethods = {
  getCachePressure() {
    this._syncTranscriptCache();
    return this._transcriptCache.snapshot((sessionId) => (
      this.hasPendingWriteForSession(sessionId) || Boolean(this._loadedSessions.get(sessionId)?.active_turn)
    ));
  },

  onCacheAvailable(listener) {
    if (typeof listener !== 'function') throw new TypeError('cache_listener_invalid');
    this._cacheAvailabilityListeners.add(listener);
    return () => this._cacheAvailabilityListeners.delete(listener);
  },

  _notifyCacheAvailability() {
    if (this._cacheNotificationQueued || !this._cacheAvailabilityListeners.size) return;
    this._cacheNotificationQueued = true;
    queueMicrotask(() => {
      this._cacheNotificationQueued = false;
      if (!this._cacheAvailabilityListeners.size) return;
      try {
        this._pruneCache();
        if (this.getCachePressure().backpressured) return;
        for (const listener of this._cacheAvailabilityListeners) {
          try { listener(); } catch (_error) { /* Admission observers own their errors. */ }
        }
      } catch (_error) { /* Unknown pressure remains closed at admission. */ }
    });
  },

  _touchSession(sessionId) {
    this._sessionLru.delete(sessionId);
    this._sessionLru.add(sessionId);
    this._pruneCache();
  },

  _pruneCache() {
    const maxCached = 30;
    const loadedPruningAllowed = this._mode !== 'monolithic_readonly';
    this._syncTranscriptCache();
    if ((!loadedPruningAllowed || this._loadedSessions.size <= maxCached)
      && this._sessionStores.size <= maxCached
      && (!loadedPruningAllowed
        || this._transcriptCache.accountedBytes <= this._transcriptCache.limitBytes)) {
      return;
    }
    for (const sessionId of this._sessionLru) {
      if (loadedPruningAllowed && (this._loadedSessions.size > maxCached
        || this._transcriptCache.accountedBytes > this._transcriptCache.limitBytes)) {
        // A session whose disk write is still debounced/in-flight must keep
        // its cache entry: evicting it would make the next getSession()
        // re-read STALE disk bytes and silently revert the pending mutation
        // (2026-07-02 lifecycle-triage F4 — a mass session load mid-window
        // dropped a freshly persisted user message this way).
        if (!this.hasPendingWriteForSession(sessionId)
          && !this._loadedSessions.get(sessionId)?.active_turn) {
          evictLoadedSession(this, sessionId);
          this._transcriptCache.remove(sessionId);
        }
      }
      if (this._sessionStores.size > maxCached) {
        const store = this._sessionStores.get(sessionId);
        if (store && !this.hasPendingWriteForSession(sessionId) && !store.hasPendingWrite()
          && !this._loadedSessions.get(sessionId)?.active_turn) {
          try {
            store.dispose();
          } catch (_e) {
            void _e;
          }
          this._sessionStores.delete(sessionId);
          if (!this._loadedSessions.has(sessionId)) this._sessionLru.delete(sessionId);
        }
      }
      if ((!loadedPruningAllowed || this._loadedSessions.size <= maxCached)
        && this._sessionStores.size <= maxCached) {
        if (!loadedPruningAllowed
          || this._transcriptCache.accountedBytes <= this._transcriptCache.limitBytes) break;
      }
    }
  },

  _syncTranscriptCache() {
    this._transcriptCache.synchronize(this._loadedSessions, (sessionId) => (
      this.hasPendingWriteForSession(sessionId)
    ));
  },
};

module.exports = { cacheMethods };
