'use strict';

// Offline Wikipedia (row 288): keeps kiwix-serve in step with the owner's settings and tells the sidecar when
// it is ready. Off means no process and nothing in the sidecar config. It never changes the settings: a file
// that is missing today (an unplugged drive) keeps its path and shows as a problem until retry().

const { EventEmitter } = require('node:events');
const { inspectZimFile } = require('./kiwix-zim-file');
const { readLocalOnly } = require('./ollama-local-only-gate');

const REFRESH_REASON = 'kiwix_state_changed';
const PREFLIGHT_INSTALL_CODES = new Set(['opt_in_required', 'unsupported_platform', 'in_progress', 'local_only']);

class OfflineWikipediaService extends EventEmitter {
  constructor({
    manager, installer, getSettings, refreshSidecarConfig, isLocalOnly = () => false,
    inspectFile = inspectZimFile, onDispose = () => {}, logger = () => {},
  }) {
    super();
    Object.assign(this, { manager, installer, getSettings, refreshSidecarConfig, isLocalOnly, inspectFile, onDispose, logger });
    this._problem = '';
    this._lastInstallCode = '';
    this._published = '{}'; // the sidecar starts without it
    this._run = 0;
    this._inFlightSync = null;
    this._inFlightKey = '';
    this._disposed = false;
    this._onInstallerProgress = (progress) => {
      if (this._disposed) return;
      if (progress?.phase === 'downloading' || progress?.phase === 'completed') this._lastInstallCode = '';
      else if (progress?.phase === 'failed') this._lastInstallCode = String(progress.code || 'install_failed');
      this.emit('changed', this.getState());
    };
    this.installer?.on?.('progress', this._onInstallerProgress);
  }

  async start() {
    await this.installer.reconcile();
    return this.sync();
  }

  // Brings the server to what the settings ask for. Coalesces back-to-back calls for the
  // same settings (e.g. configService 'changed' + IPC await), while a newer call still wins.
  sync({ force = false } = {}) {
    if (this._disposed) return Promise.resolve(this.getState());
    const key = JSON.stringify(this.getSettings());
    if (!force && this._inFlightSync && this._inFlightKey === key) return this._inFlightSync;
    this._run += 1;
    const run = this._run;
    const promise = (async () => {
      const target = await this._target();
      if (run !== this._run || this._disposed) return this.getState();
      this._problem = target.problem || '';
      if (target.spec) await this.manager.ensureRunning(target.spec);
      else await this.manager.stop();
      if (!this._disposed) this.emit('changed', this.getState());
      return this.getState();
    })().finally(() => {
      if (this._inFlightSync === promise) {
        this._inFlightSync = null;
        this._inFlightKey = '';
      }
    });
    this._inFlightSync = promise;
    this._inFlightKey = key;
    return promise;
  }

  retry() {
    return this.sync({ force: true });
  }

  async _target() {
    const { enabled, zimPath } = this.getSettings();
    if (!enabled) return {};
    if (!zimPath) return { problem: 'file_not_chosen' };
    const program = await this.installer.checkProgram();
    if (!program.ok) return { problem: program.reason };
    const file = await this.inspectFile(zimPath);
    if (!file.ok) return { problem: `file_${file.reason}` };
    return { spec: { binaryPath: program.binaryPath, zimPath: file.path } };
  }

  async install(options) {
    const result = await this.installer.install(options);
    // Early preflight refusals never stopped or swapped the server, so skip sync().
    if (result?.ok === false && PREFLIGHT_INSTALL_CODES.has(result.code)) return result;
    await this.sync({ force: true });
    return result;
  }

  // Non-blocking install start for IPC: validates preflight synchronously, kicks off the
  // background download/verify/swap (progress flows via 'changed'), and returns immediately
  // so Cancel remains responsive in Settings.
  startInstall({ confirmed } = {}) {
    if (confirmed !== true) return { ok: false, code: 'opt_in_required' };
    if (!this.installer.supported) return { ok: false, code: 'unsupported_platform' };
    if (this.installer.getPlan?.()?.active) return { ok: false, code: 'in_progress' };
    if (readLocalOnly(this.isLocalOnly)) return { ok: false, code: 'local_only' };
    void this.install({ confirmed: true }).catch(() => {
      this.logger('WARN', 'offline_wikipedia.install_failed', {});
    });
    return { ok: true };
  }

  // The manager reports every state here; the sidecar only needs to hear when what it can use changes.
  handleServerState() {
    if (this._disposed) return;
    this.emit('changed', this.getState());
    const next = JSON.stringify(this.getSidecarConfig());
    if (next === this._published) return;
    this._published = next;
    Promise.resolve()
      .then(() => this.refreshSidecarConfig(REFRESH_REASON))
      .catch(() => {
        this._published = ''; // the next state report tries again
        this.logger('WARN', 'offline_wikipedia.refresh_failed', {});
      });
  }

  notifyChanged() {
    if (!this._disposed) this.emit('changed', this.getState());
  }

  getState() {
    const { enabled, zimPath } = this.getSettings();
    const { state, lastError, facts } = this.manager.getStatus();
    return {
      enabled,
      zimPath,
      state,
      problem: this._problem || lastError || '',
      edition: facts?.edition || '',
      wikiHost: facts?.wikiHost || '',
      localOnly: readLocalOnly(this.isLocalOnly),
      lastInstallCode: this._lastInstallCode,
      plan: typeof this.installer?.getPlan === 'function' ? this.installer.getPlan() : null,
    };
  }

  getSidecarConfig() {
    const { state, baseUrl, facts } = this.manager.getStatus();
    if (state !== 'ready' || !facts) return {};
    return {
      tools_wikipedia_enabled: true,
      wikipedia: { base_url: baseUrl, book: facts.book, edition: facts.edition, wiki_host: facts.wikiHost },
    };
  }

  // A normal quit waits for the server without blocking the window; dispose() is the emergency path.
  async shutdown() {
    this._disposed = true;
    this.installer?.removeListener?.('progress', this._onInstallerProgress);
    try { this.onDispose(); } catch (_error) { /* best effort */ }
    this.installer.cancel();
    await this.manager.stop();
  }

  dispose() {
    this._disposed = true;
    this.installer?.removeListener?.('progress', this._onInstallerProgress);
    try { this.onDispose(); } catch (_error) { /* best effort */ }
    this.installer.cancel();
    this.manager.stopSync();
  }
}

module.exports = { OfflineWikipediaService };
