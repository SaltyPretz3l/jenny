// SessionStorageBackend active-turn scan registry: the snapshot view and the
// per-record tracking and one-time disk seed behind it. Installed on the
// backend prototype by session-storage-backend.js, so every method keeps its
// name and `this`.
const activeTurnScanMethods = {
  // Active-turn view over every indexed session, answered from the scan
  // registry instead of loading session bodies. First call seeds the registry
  // with one cache-neutral disk pass (crash-orphaned turns from a previous run
  // live only on disk); later calls are O(index). Values are the normalized
  // active_turn objects by reference — read-only, like getSession() records.
  getActiveTurnSnapshots() {
    this._seedActiveTurnScan();
    const snapshots = new Map();
    for (const [sessionId, activeTurn] of this._scanActiveTurns) {
      if (activeTurn && this.hasSession(sessionId)) {
        snapshots.set(sessionId, activeTurn);
      }
    }
    return snapshots;
  },

  _trackActiveTurn(sessionId, session) {
    const activeTurn =
      session && typeof session === 'object' && !Array.isArray(session)
        ? session.active_turn
        : null;
    const tracked = activeTurn && typeof activeTurn === 'object' && !Array.isArray(activeTurn) ? activeTurn : null;
    if (tracked) this._activeTurnMarker.note(sessionId, tracked);
    this._scanActiveTurns.set(sessionId, tracked);
  },

  _seedActiveTurnScan() {
    if (this._activeTurnScanSeeded) {
      return;
    }
    this._activeTurnScanSeeded = true;
    const retained = [];
    for (const sessionId of this._activeTurnMarker.seedCandidates() || this.getSessionIds()) {
      if (this._scanActiveTurns.has(sessionId) || !this.hasSession(sessionId)) {
        continue;
      }
      const session = this.peekSession(sessionId);
      if (!session) retained.push(sessionId);
      this._trackActiveTurn(sessionId, session);
    }
    this._activeTurnMarker.rebuild({ retained });
  },
};

module.exports = { activeTurnScanMethods };
