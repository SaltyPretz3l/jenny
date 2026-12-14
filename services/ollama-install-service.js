'use strict';

/**
 * services/ollama-install-service.js
 *
 * Transparent, OPT-IN download + install of the official Ollama runtime for the
 * onboarding flow. Kept separate from SetupService so the network/download/spawn/
 * hash-verify surface is isolated and fully mockable in unit tests.
 *
 * Transparency + safety contract:
 *  - getInstallPlan() returns the pinned URL/version/size/SHA256 from a committed
 *    provenance manifest with NO network call, so the renderer can show the exact
 *    source + size + hash BEFORE the user opts in.
 *  - installOllama() requires `confirmed === true`; there is no code path that
 *    downloads anything without it (returns code 'opt_in_required' otherwise).
 *  - The download is SHA256-verified against the manifest and FAILS CLOSED
 *    (deletes the temp file, never runs the installer) on mismatch.
 *  - Any failure surfaces a manualFallbackUrl (ollama.com/download).
 *  - Linux archives are extracted into a staging dir beside $XDG_DATA_HOME/jenny/ollama,
 *    published by rename only after bin/ollama --version reports the pinned version, and
 *    started by the process manager; uninstall never removes that directory.
 *
 * Does NOT touch OLLAMA_* runtime env (anti-thrash settings are owned by
 * ollama-process-manager / ollama-env). The OS installer sets none of those.
 */

const path = require('path');
const { EventEmitter } = require('events');
const { spawn: defaultSpawn } = require('child_process');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');

const { normalizeString } = require('./backend/path-utils');
const { killProcessTree } = require('./backend/process-utils');
const { sanitizeSpawnEnv } = require('./backend/sanitize-spawn-env');
const { SETUP_ERROR_CODES } = require('./backend/error-codes');
const { extractTarZst } = require('./ollama-linux-archive');
const { releaseInstallLatch, releaseOwnedEngine, restoreOwnedEngine } = require('./ollama-install-release');
const { downloadPinnedFile } = require('./pinned-download');
const { installCancelledPatch, installStartRefusal, stopInstallOnLocalOnly } = require('./ollama-local-only-gate');
const { removeTreeSync } = require('./fs-remove-no-follow'); // never Node's rm: it follows junctions
const { probeOllamaPort, withDeadline } = require('./backend/ollama-daemon-port');
const { ollamaInstallDirs, ollamaUserInstallRoot } = require('./ollama-runtime-paths');
const { createRequestId, normalizeRequestId } = require('./setup-service-helpers');

const INSTALLER_SILENT_ARGS = Object.freeze(['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART']);
const FALLBACK_URLS_BY_PLATFORM = Object.freeze({
  win32: 'https://ollama.com/download/windows',
  darwin: 'https://ollama.com/download/mac',
  linux: 'https://ollama.com/download/linux',
});
const GENERIC_FALLBACK_URL = 'https://ollama.com/download';

function defaultOllamaFallbackUrl(platform) {
  return FALLBACK_URLS_BY_PLATFORM[normalizeString(platform)] || GENERIC_FALLBACK_URL;
}
const RESPONSE_START_TIMEOUT_MS = 30_000;
const DOWNLOAD_INACTIVITY_MS = 60_000;
const INSTALLER_TIMEOUT_MS = 10 * 60 * 1000;
const BINARY_PROBE_TIMEOUT_MS = 30_000;
const POST_INSTALL_READINESS_TIMEOUT_MS = 30_000;
const TERMINATION_TIMEOUT_MS = 5_000;
const PROGRESS_INTERVAL_MS = 250;

function boundedError(value) {
  return String(value || '')
    .replace(/(?:[A-Za-z]:\\|\/)(?:[^\s:"']+[\\/])+[^\s:"']*/g, '[path]')
    .replace(/\b(api[_-]?key|token|secret|password)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .trim()
    .slice(0, 300);
}

function installError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === 'https:';
  } catch (_error) {
    return false;
  }
}

class OllamaInstallService extends EventEmitter {
  constructor({
    manifest = {},
    fetchImpl = globalThis.fetch,
    spawnImpl = defaultSpawn,
    fsImpl = fs,
    extractImpl = extractTarZst,
    archiveMaxEntries = 20000,
    archiveMaxBytes = 16 * (1024 ** 3),
    cryptoImpl = crypto,
    tmpDirProvider = () => os.tmpdir(),
    detectImpl = null,
    isLocalOnly = () => false,
    probePortImpl = probeOllamaPort,
    releaseOwnedImpl = null,
    restartImpl = null,
    delayImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    requestIdProvider = createRequestId,
    killProcessTreeImpl = killProcessTree,
    responseStartTimeoutMs = RESPONSE_START_TIMEOUT_MS,
    downloadInactivityMs = DOWNLOAD_INACTIVITY_MS,
    installerTimeoutMs = INSTALLER_TIMEOUT_MS,
    binaryProbeTimeoutMs = BINARY_PROBE_TIMEOUT_MS,
    postInstallReadinessTimeoutMs = POST_INSTALL_READINESS_TIMEOUT_MS,
    terminationTimeoutMs = TERMINATION_TIMEOUT_MS,
    logger = () => {},
  } = {}) {
    super();
    this.manifest = manifest && typeof manifest === 'object' ? manifest : {};
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
    this.spawnImpl = typeof spawnImpl === 'function' ? spawnImpl : defaultSpawn;
    this.fsImpl = fsImpl || fs;
    this.extractImpl = typeof extractImpl === 'function' ? extractImpl : extractTarZst;
    this.archiveMaxEntries = archiveMaxEntries;
    this.archiveMaxBytes = archiveMaxBytes;
    this.cryptoImpl = cryptoImpl || crypto;
    this.tmpDirProvider = typeof tmpDirProvider === 'function' ? tmpDirProvider : () => os.tmpdir();
    this.detectImpl = typeof detectImpl === 'function' ? detectImpl : null;
    this.isLocalOnly = isLocalOnly;
    this.probePortImpl = probePortImpl;
    this.releaseOwnedImpl = typeof releaseOwnedImpl === 'function' ? releaseOwnedImpl : null;
    this.restartImpl = typeof restartImpl === 'function' ? restartImpl : null;
    this.delayImpl = typeof delayImpl === 'function' ? delayImpl : (ms) => new Promise((r) => setTimeout(r, ms));
    this.platform = normalizeString(platform) || process.platform;
    this.arch = normalizeString(arch) || process.arch;
    this.defaultFallbackUrl = defaultOllamaFallbackUrl(this.platform);
    this.env = env && typeof env === 'object' ? env : process.env;
    this.requestIdProvider = typeof requestIdProvider === 'function' ? requestIdProvider : createRequestId;
    this.logger = typeof logger === 'function' ? logger : () => {};
    this.killProcessTreeImpl = killProcessTreeImpl;
    this.responseStartTimeoutMs = Math.max(1, Number(responseStartTimeoutMs) || RESPONSE_START_TIMEOUT_MS);
    this.downloadInactivityMs = Math.max(1, Number(downloadInactivityMs) || DOWNLOAD_INACTIVITY_MS);
    this.installerTimeoutMs = Math.max(1, Number(installerTimeoutMs) || INSTALLER_TIMEOUT_MS);
    this.binaryProbeTimeoutMs = Math.max(1, Number(binaryProbeTimeoutMs) || BINARY_PROBE_TIMEOUT_MS);
    this.postInstallReadinessTimeoutMs = Math.max(
      1,
      Number(postInstallReadinessTimeoutMs) || POST_INSTALL_READINESS_TIMEOUT_MS
    );
    this.terminationTimeoutMs = Math.max(1, Number(terminationTimeoutMs) || TERMINATION_TIMEOUT_MS);
    this._active = new Map();
    this._activeOperation = null;
  }

  _log(level, event, data) {
    try {
      this.logger(level, event, data || {});
    } catch (_error) {
      // logging must never throw
    }
  }

  _manifestEntry() {
    if (this.platform === 'win32') {
      return { entry: this.manifest || {}, format: 'exe' };
    }
    if (this.platform !== 'linux') {
      return null;
    }
    const entry = this.manifest.platforms?.linux?.[this.arch];
    return entry && typeof entry === 'object' && !Array.isArray(entry)
      ? { entry, format: normalizeString(entry.format) }
      : null;
  }

  getInstallPlan() {
    const m = this.manifest || {};
    const selected = this._manifestEntry();
    const entry = selected?.entry || {};
    const format = selected?.format || '';
    const url = normalizeString(entry.url);
    const version = normalizeString(entry.version);
    const minimumVersion = normalizeString(m.minimumSupportedVersion) || version;
    const sha256 = normalizeString(entry.sha256);
    const manualFallbackUrl = normalizeString(entry.manualFallbackUrl) || this.defaultFallbackUrl;
    const parsedSize = Number(entry.sizeBytes);
    const sizeBytes = Number.isSafeInteger(parsedSize) && parsedSize > 0 ? parsedSize : 0;
    const expectedFormat = this.platform === 'win32' ? 'exe' : 'tar.zst';
    const available = Boolean(selected)
      && Boolean(version && sizeBytes)
      && isHttpsUrl(url)
      && /^[a-f0-9]{64}$/i.test(sha256)
      && format === expectedFormat;
    return {
      available,
      url,
      version,
      minimumVersion,
      sizeBytes,
      sha256,
      license: normalizeString(entry.license) || normalizeString(m.license),
      manualFallbackUrl,
      platform: this.platform,
      arch: this.arch,
      format,
      installDir: this.platform === 'linux' ? ollamaUserInstallRoot(this.env) : '',
    };
  }

  _public(entry) {
    return {
      requestId: entry.requestId,
      status: entry.status,
      phase: entry.phase,
      percent: Number.isFinite(entry.percent) ? entry.percent : 0,
      downloadedBytes: Number.isFinite(entry.downloadedBytes) ? entry.downloadedBytes : 0,
      totalBytes: Number.isFinite(entry.totalBytes) ? entry.totalBytes : 0,
      summary: entry.summary || '',
      code: entry.code || '',
      error: boundedError(entry.error),
      manualFallbackUrl: entry.manualFallbackUrl || this.defaultFallbackUrl,
    };
  }

  _emit(entry, phase, { terminal = false } = {}) {
    if (phase) {
      entry.phase = phase;
    }
    const now = Date.now();
    if (!terminal && entry.lastEmitAt && now - entry.lastEmitAt < PROGRESS_INTERVAL_MS) return;
    entry.lastEmitAt = now;
    this.emit('install-progress', this._public(entry));
  }

  async _restartEngine(entry) {
    entry.restartAttempted = true;
    try {
      const restart = await this.restartImpl();
      if (restart?.ok === false) throw new Error(restart.reason || 'restart_failed');
    } catch (error) {
      this._log('WARN', 'ollama_install.restart_failed', {
        requestId: entry.requestId, reason: boundedError(error?.message || error),
      });
    }
  }

  _finish(entry, patch = {}) {
    if (entry.finished) {
      return this._public(entry);
    }
    entry.finished = true;
    entry.status = patch.status || entry.status;
    entry.code = patch.code || entry.code;
    entry.summary = patch.summary || entry.summary;
    if (patch.error) entry.error = boundedError(patch.error);
    if (patch.manualFallbackUrl) {
      entry.manualFallbackUrl = patch.manualFallbackUrl;
    }
    // Jenny's own engine was stopped to free the port; never leave it down after a failed install.
    if (entry.ownedReleased && !entry.restartAttempted && this.restartImpl) void restoreOwnedEngine(this, entry);
    releaseInstallLatch(this, entry);
    this._emit(entry, entry.status, { terminal: true });
    this._log(entry.status === 'completed' ? 'INFO' : 'WARN', 'ollama_install.finished', {
      requestId: entry.requestId,
      status: entry.status,
      code: entry.code,
      error: entry.error,
    });
    const publicState = this._public(entry);
    entry.resolveSettlement?.(publicState);
    entry.resolveSettlement = null;
    return publicState;
  }

  _safeCleanup(entry) {
    try {
      if (entry?.stagingDir && typeof this.fsImpl.lstatSync === 'function') {
        removeTreeSync(entry.stagingDir, { fsImpl: this.fsImpl });
        entry.stagingDir = null;
      }
    } catch (error) {
      this._logCleanupFailure(entry, 'staging', error);
    }
    try {
      if (entry?.tempDir && typeof this.fsImpl.lstatSync === 'function') {
        removeTreeSync(entry.tempDir, { fsImpl: this.fsImpl });
      } else if (entry?.destPath && typeof this.fsImpl.unlinkSync === 'function') {
        this.fsImpl.unlinkSync(entry.destPath);
      }
    } catch (error) {
      this._logCleanupFailure(entry, 'download', error);
    }
  }

  // Cleanup stays best-effort (it never changes the install result), but a
  // leftover staging dir or installer file is a real failure worth a log line.
  _logCleanupFailure(entry, target, error) {
    this._log('WARN', 'ollama_install.cleanup_failed', {
      requestId: entry?.requestId, target, reason: boundedError(error?.message || error),
    });
  }

  _createTempTarget() {
    if (typeof this.fsImpl.mkdtempSync !== 'function') {
      throw installError('temp_create_failed', 'A secure temporary directory could not be created.');
    }
    const tempDir = this.fsImpl.mkdtempSync(path.join(this.tmpDirProvider(), 'jenny-ollama-'));
    const filename = this._manifestEntry()?.format === 'tar.zst'
      ? 'ollama-linux-amd64.tar.zst'
      : 'OllamaSetup.exe';
    return { tempDir, destPath: path.join(tempDir, filename) };
  }

  _isCompatibleDetection(detected) {
    if (!detected || detected.installed !== true || detected.upgradeRequired === true) {
      return false;
    }
    if (detected.versionSupported === true) {
      return true;
    }
    return detected.versionStatus === 'unverified' && detected.running === true;
  }

  _isReadyDetection(detected) {
    return detected?.running === true && this._isCompatibleDetection(detected);
  }

  async _detectWithin(timeoutMs) {
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve().then(() => this.detectImpl()),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(installError('readiness_timeout', 'Ollama readiness probe timed out.')),
            Math.max(1, timeoutMs)
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async _download(url, destPath, entry, expectedBytes) {
    entry.abortController = typeof AbortController === 'function' ? new AbortController() : null;
    try {
      return await downloadPinnedFile({
        url,
        destPath,
        expectedBytes,
        fetchImpl: this.fetchImpl,
        fsImpl: this.fsImpl,
        cryptoImpl: this.cryptoImpl,
        abortController: entry.abortController,
        responseStartTimeoutMs: this.responseStartTimeoutMs,
        inactivityMs: this.downloadInactivityMs,
        isCancelled: () => entry.cancelled === true,
        onProgress: ({ downloadedBytes }) => {
          stopInstallOnLocalOnly(this.isLocalOnly, entry);
          entry.downloadedBytes = downloadedBytes;
          entry.totalBytes = expectedBytes;
          entry.percent = Math.min(Math.round((downloadedBytes / expectedBytes) * 100), 100);
          this._emit(entry, 'downloading');
        },
      });
    } finally {
      entry.abortController = null;
    }
  }

  async _terminateEntry(entry) {
    entry.abortController?.abort();
    const pid = Number(entry.child?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      try { entry.child?.kill?.(); } catch (_error) { /* reported as unconfirmed */ }
      return false;
    }
    try {
      const result = await this.killProcessTreeImpl(pid, {
        force: true,
        confirmExit: true,
        timeoutMs: this.terminationTimeoutMs,
        platform: this.platform,
      });
      return result?.terminated === true;
    } catch (_error) {
      return false;
    }
  }

  _runInstaller(installerPath, entry) {
    return new Promise((resolve, reject) => {
      let child;
      let settled = false;
      let timedOut = false;
      const settle = (callback, value) => {
        if (settled) return;
        settled = true;
        callback(value);
      };
      try {
        child = this.spawnImpl(installerPath, INSTALLER_SILENT_ARGS.slice(), { windowsHide: true });
      } catch (error) {
        reject(error);
        return;
      }
      entry.child = child;
      const clearOwnedChild = () => {
        if (entry.child === child) entry.child = null;
      };
      const timeout = setTimeout(() => {
        timedOut = true;
        void this._terminateEntry(entry).then((confirmed) => {
          const error = installError('installer_timeout', 'The Ollama installer timed out.');
          error.terminationConfirmed = confirmed;
          settle(reject, error);
        });
      }, this.installerTimeoutMs);
      timeout.unref?.();
      if (child && typeof child.once === 'function') {
        child.once('error', (error) => {
          clearOwnedChild();
          if (timedOut) return;
          clearTimeout(timeout);
          settle(reject, error);
        });
        child.once('exit', (code) => {
          clearOwnedChild();
          if (timedOut) return;
          clearTimeout(timeout);
          entry.terminationConfirmed = entry.cancelled === true;
          settle(resolve, typeof code === 'number' && Number.isFinite(code) ? code : 1);
        });
      } else {
        clearTimeout(timeout);
        settle(resolve, 1);
      }
    });
  }

  _probeArchiveBinary(binary, version, entry) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawnImpl(binary, ['--version'], {
          env: sanitizeSpawnEnv(this.env),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(installError('binary_probe_failed', String(error?.message || error)));
        return;
      }
      entry.child = child;
      let settled = false;
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      const append = (current, chunk) => Buffer.concat([current, Buffer.from(chunk).subarray(0, 4096 - current.length)]);
      child?.stdout?.on?.('data', (chunk) => { stdout = append(stdout, chunk); });
      child?.stderr?.on?.('data', (chunk) => { stderr = append(stderr, chunk); });
      const clearOwnedChild = () => {
        if (entry.child === child) entry.child = null;
      };
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearOwnedChild();
        callback(value);
      };
      const timeout = setTimeout(() => {
        void this._terminateEntry(entry).then((confirmed) => {
          entry.terminationConfirmed = confirmed;
          finish(reject, installError('binary_probe_failed', 'The staged Ollama binary probe timed out.'));
        });
      }, this.binaryProbeTimeoutMs);
      timeout.unref?.();
      child?.once?.('error', (error) => {
        finish(reject, installError('binary_probe_failed', String(error?.message || error)));
      });
      // 'close' (not 'exit') so the version line has flushed through stdio before it is read.
      child?.once?.('close', (code) => {
        const output = `${stdout.toString('utf8')}\n${stderr.toString('utf8')}`;
        const escapedVersion = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const versionPattern = new RegExp(`(?:^|[^0-9A-Za-z])${escapedVersion}(?=$|[^0-9A-Za-z])`);
        if (versionPattern.test(output)) {
          finish(resolve);
          return;
        }
        finish(reject, installError(
          'binary_probe_failed',
          `Staged Ollama probe exited with code ${code}: ${boundedError(output) || 'no version output'}`
        ));
      });
      if (!child || typeof child.once !== 'function') {
        finish(reject, installError('binary_probe_failed', 'The staged Ollama binary probe could not start.'));
      }
    });
  }

  // Repairs what a process kill leaves behind in the archive publish, which is two
  // renames (installDir -> <base>.previous-<ts>, then staging -> installDir): restores
  // the newest previous install when the live directory is gone, then drops the
  // superseded previous installs and staging directories no active install owns.
  // Synchronous and never throws, so it is safe at app startup; a no-op off Linux.
  reconcileArchiveInstall() {
    try {
      if (this.platform !== 'linux') return;
      const plan = this.getInstallPlan();
      const installDir = normalizeString(plan.installDir);
      if (plan.format !== 'tar.zst' || !installDir) return;
      const parent = path.dirname(installDir);
      const previousPattern = new RegExp(
        `^${path.basename(installDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.previous-(\\d+)$`
      );
      const stagingPattern = /^\.ollama\.staging-[A-Za-z0-9]+$/;
      const isRealDirectory = (target) => {
        try {
          return this.fsImpl.lstatSync(target).isDirectory();
        } catch (_error) {
          return false;
        }
      };
      let names;
      try {
        names = this.fsImpl.readdirSync(parent);
      } catch (_error) {
        return;
      }
      const previous = names
        .filter((name) => previousPattern.test(name) && isRealDirectory(path.join(parent, name)))
        .sort((a, b) => Number(previousPattern.exec(b)[1]) - Number(previousPattern.exec(a)[1]));
      let installExists = true;
      try {
        this.fsImpl.lstatSync(installDir);
      } catch (_error) {
        installExists = false;
      }
      if (!installExists && previous.length) {
        const newest = previous.shift();
        try {
          this.fsImpl.renameSync(path.join(parent, newest), installDir);
          installExists = true;
          this._log('WARN', 'ollama_install.previous_restored', { previous: newest });
        } catch (error) {
          this._logCleanupFailure(null, 'previous_install_restore', error);
          return;
        }
      }
      const abandoned = installExists ? previous : [];
      const activeStaging = new Set(
        [...this._active.values()]
          .filter((active) => active.stagingDir)
          .map((active) => path.resolve(active.stagingDir))
      );
      for (const name of names.filter((candidate) => stagingPattern.test(candidate))) {
        const target = path.join(parent, name);
        if (!activeStaging.has(path.resolve(target)) && isRealDirectory(target)) abandoned.push(name);
      }
      for (const name of abandoned) {
        try {
          removeTreeSync(path.join(parent, name), { fsImpl: this.fsImpl });
        } catch (error) {
          this._logCleanupFailure(null, 'abandoned_install', error);
        }
      }
    } catch (error) {
      this._logCleanupFailure(null, 'reconcile', error);
    }
  }

  async _installArchive(entry, plan) {
    const installDir = normalizeString(plan?.installDir);
    if (!installDir) {
      throw installError('install_dir_unavailable', 'The Linux Ollama install directory is unavailable.');
    }
    const parent = path.dirname(installDir);
    this.reconcileArchiveInstall();
    try {
      this.fsImpl.mkdirSync(parent, { recursive: true });
      entry.stagingDir = this.fsImpl.mkdtempSync(path.join(parent, '.ollama.staging-'));
    } catch (error) {
      throw installError('staging_failed', String(error?.message || error));
    }
    entry.lastEmitAt = 0;
    this._emit(entry, 'installing');
    try {
      await this.extractImpl({
        archivePath: entry.destPath,
        destinationDir: entry.stagingDir,
        fsImpl: this.fsImpl,
        maxEntries: this.archiveMaxEntries,
        maxBytes: this.archiveMaxBytes,
        onProgress: ({ compressedBytes } = {}) => {
          if (plan.sizeBytes > 0 && Number.isFinite(compressedBytes)) {
            entry.percent = Math.min(100, Math.round((compressedBytes / plan.sizeBytes) * 100));
          }
          this._emit(entry, 'installing');
        },
        isCancelled: () => entry.cancelled === true,
      });
    } catch (error) {
      if (entry.cancelled || error?.code === 'cancelled') {
        throw installError('cancelled', 'Install cancelled.');
      }
      const detail = error?.code
        ? `${error.code}${error.entry === undefined ? '' : `: ${error.entry}`}`
        : String(error?.message || error);
      throw installError('extract_failed', detail);
    }
    if (entry.cancelled) throw installError('cancelled', 'Install cancelled.');
    const binary = path.join(entry.stagingDir, 'bin', 'ollama');
    let binaryExists;
    try {
      binaryExists = this.fsImpl.existsSync(binary);
    } catch (error) {
      throw installError('binary_probe_failed', String(error?.message || error));
    }
    if (!binaryExists) {
      throw installError('binary_probe_failed', 'The staged Ollama binary is missing.');
    }
    await this._probeArchiveBinary(binary, plan.version, entry);
    if (entry.cancelled) throw installError('cancelled', 'Install cancelled.');
    const previous = `${installDir}.previous-${Date.now()}`;
    try {
      if (this.fsImpl.existsSync(installDir)) this.fsImpl.renameSync(installDir, previous);
      this.fsImpl.renameSync(entry.stagingDir, installDir);
    } catch (error) {
      try {
        if (this.fsImpl.existsSync(previous)) this.fsImpl.renameSync(previous, installDir);
      } catch (rollbackError) {
        this._logCleanupFailure(entry, 'previous_install_restore', rollbackError);
      }
      throw installError('publish_failed', String(error?.message || error));
    }
    entry.stagingDir = null;
    entry.published = true;
    try {
      if (this.fsImpl.existsSync(previous)) removeTreeSync(previous, { fsImpl: this.fsImpl });
    } catch (error) {
      this._logCleanupFailure(entry, 'previous_install', error);
    }
  }

  async _reprobe(entry) {
    if (!this.detectImpl) {
      return false;
    }
    const deadline = Date.now() + this.postInstallReadinessTimeoutMs;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (entry?.cancelled) return false;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      try {
        const detected = await this._detectWithin(remaining);
        if (this._isReadyDetection(detected)) {
          return true;
        }
      } catch (_error) {
        // keep retrying
      }
      const delayMs = Math.min(1000, Math.max(deadline - Date.now(), 0));
      if (delayMs > 0) await this.delayImpl(delayMs);
    }
    return false;
  }

  /**
   * Download + verify + silently install Ollama. Requires explicit opt-in.
   * Streams 'install-progress' events; resolves to the terminal public state.
   */
  async installOllama({ confirmed, requestId } = {}) {
    const plan = this.getInstallPlan();
    const id = normalizeRequestId(requestId)
      || normalizeRequestId(this.requestIdProvider())
      || createRequestId();
    const existing = this._activeOperation || this._active.get(id);
    if (existing) {
      this._log('INFO', 'ollama_install.duplicate_request_coalesced', {
        requestId: existing.requestId,
        adoptedRequestId: id,
        phase: existing.phase,
      });
      return this._public(existing);
    }
    const entry = {
      requestId: id,
      status: 'queued',
      phase: 'queued',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      summary: '',
      code: '',
      error: '',
      manualFallbackUrl: plan.manualFallbackUrl,
      cancelled: false,
      finished: false,
      child: null,
      stagingDir: null,
      abortController: null,
      terminationPromise: null,
      terminationConfirmed: false,
      lastEmitAt: 0,
    };
    entry.settlement = new Promise((resolve) => { entry.resolveSettlement = resolve; });
    this._active.set(id, entry);
    this._activeOperation = entry;

    const refusal = installStartRefusal(confirmed, this.isLocalOnly);
    if (refusal) return this._finish(entry, refusal);
    if (!plan.available || !this.fetchImpl) {
      return this._finish(entry, {
        status: 'failed',
        code: 'not_configured',
        summary: 'Automatic Ollama install is not available. Install it manually from ollama.com.',
      });
    }

    // Already installed? Short-circuit without downloading anything.
    let upgradeRequired = false;
    if (this.detectImpl) {
      try {
        const detected = await this._detectWithin(this.postInstallReadinessTimeoutMs);
        upgradeRequired = detected?.upgradeRequired === true;
        if (this._isCompatibleDetection(detected)) {
          return this._finish(entry, {
            status: 'completed',
            code: 'already_installed',
            summary: 'Ollama is already installed.',
          });
        }
      } catch (error) {
        // Detection failure is not fatal: proceed with the opted-in install.
        this._log('WARN', 'ollama_install.detect_failed', {
          requestId: entry.requestId, reason: boundedError(error?.message || error),
        });
      }
    }
    if (entry.cancelled) {
      entry.terminationConfirmed = true;
      return this._finish(entry, { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' });
    }

    if (this.platform === 'linux') {
      // Outside the probe deadline: the manager's own bounded stop must settle first.
      if (this.releaseOwnedImpl) await releaseOwnedEngine(this, entry);
      if (entry.finished) return this._public(entry);
      const port = await withDeadline(
        () => this.probePortImpl({ platform: this.platform }), 3000, { state: 'unknown' },
      );
      if (port?.state !== 'free') {
        return this._finish(entry, {
          status: 'failed',
          code: port?.state === 'occupied' ? 'port_held_external' : 'port_state_unknown',
          summary: port?.state === 'occupied'
            ? 'Port 11434 is in use. Stop the program using it, then install.'
            : 'Jenny could not verify that port 11434 is free. Re-check before installing.',
        });
      }
      if (entry.cancelled) {
        entry.terminationConfirmed = true;
        return this._finish(entry, { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' });
      }
    }

    let tempTarget;
    try {
      tempTarget = this._createTempTarget();
      entry.tempDir = tempTarget.tempDir;
      entry.destPath = tempTarget.destPath;
    } catch (_error) {
      return this._finish(entry, {
        status: 'failed', code: 'temp_create_failed', summary: 'A secure temporary installer file could not be created.',
      });
    }

    // Download (streamed progress).
    let digest;
    try {
      entry.status = 'running';
      this._emit(entry, 'downloading');
      digest = await this._download(plan.url, entry.destPath, entry, plan.sizeBytes);
    } catch (error) {
      this._safeCleanup(entry);
      if (entry.cancelled || (error && error.code === 'cancelled')) {
        entry.terminationConfirmed = true;
        return this._finish(entry, installCancelledPatch(entry));
      }
      return this._finish(entry, {
        status: 'failed',
        code: (error && error.code) || 'download_failed',
        summary: 'Download failed. Install Ollama manually from ollama.com.',
        error: String((error && error.message) || error),
      });
    }

    if (entry.cancelled) {
      this._safeCleanup(entry);
      entry.terminationConfirmed = true;
      return this._finish(entry, { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' });
    }

    // Verify SHA256 — FAIL CLOSED on mismatch (never run an unverified installer).
    if (plan.format === 'tar.zst') entry.lastEmitAt = 0;
    this._emit(entry, 'verifying');
    if (String(digest).toLowerCase() !== String(plan.sha256).toLowerCase()) {
      this._safeCleanup(entry);
      return this._finish(entry, {
        status: 'failed',
        code: 'hash_mismatch',
        summary: 'Downloaded installer failed its integrity check and was deleted.',
        error: `expected ${plan.sha256}, got ${digest}`,
      });
    }

    // Install the verified platform artifact.
    let exitCode;
    try {
      if (plan.format === 'tar.zst') {
        await this._installArchive(entry, plan);
        exitCode = 0;
      } else {
        // Silent, per-user; no admin for Ollama's Inno Setup installer.
        this._emit(entry, 'installing');
        exitCode = await this._runInstaller(entry.destPath, entry);
      }
    } catch (error) {
      this._safeCleanup(entry);
      if (plan.format === 'tar.zst') {
        if (entry.cancelled || error?.code === 'cancelled') {
          entry.terminationConfirmed = true;
          return this._finish(entry, { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' });
        }
        return this._finish(entry, {
          status: 'failed',
          code: error?.code || 'extract_failed',
          summary: 'The Ollama archive could not be installed.',
          error: String(error?.message || error),
        });
      }
      if (entry.cancelled || (error && error.code === 'cancelled')) {
        if (entry.terminationPromise) {
          entry.terminationConfirmed = await entry.terminationPromise;
        }
        return this._finish(entry, entry.terminationConfirmed
          ? { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' }
          : {
              status: 'failed', code: 'termination_failed',
              summary: 'The installer could not be confirmed stopped.',
              error: 'Process termination was not confirmed.',
            });
      }
      if (typeof error?.terminationConfirmed === 'boolean') {
        entry.terminationConfirmed = error.terminationConfirmed;
      }
      const terminationFailed = error?.code === 'installer_timeout'
        && error?.terminationConfirmed === false;
      return this._finish(entry, {
        status: 'failed',
        code: terminationFailed ? 'termination_failed' : (error?.code || 'installer_failed'),
        summary: terminationFailed
          ? 'The timed-out Ollama installer could not be confirmed stopped.'
          : error?.code === 'installer_timeout'
            ? 'The Ollama installer timed out.'
          : 'The Ollama installer could not be launched.',
        error: String((error && error.message) || error),
      });
    }
    this._safeCleanup(entry);

    if (entry.cancelled) {
      if (plan.format === 'tar.zst') {
        entry.terminationConfirmed = true;
        return this._finish(entry, { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' });
      }
      if (entry.terminationPromise) {
        entry.terminationConfirmed = await entry.terminationPromise;
      }
      return this._finish(entry, entry.terminationConfirmed
        ? { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' }
        : {
            status: 'failed', code: 'termination_failed',
            summary: 'The installer could not be confirmed stopped.',
            error: 'Process termination was not confirmed.',
          });
    }

    if (exitCode !== 0) {
      return this._finish(entry, {
        status: 'failed',
        code: 'installer_failed',
        summary: `The Ollama installer exited with code ${exitCode}.`,
      });
    }

    // The installer wrote the new PATH to the registry, but this process kept
    // its old PATH snapshot. Prepend the known Ollama install dir(s) so the
    // re-probe (and later serve/pull spawns) resolve 'ollama' without the user
    // having to open a fresh shell — mirrors scripts/setup/setup.js's post-winget
    // PATH prepend. Best-effort: only runs when platform/env are cleanly available.
    try {
      const fileExists = typeof this.fsImpl.existsSync === 'function' ? this.fsImpl.existsSync : fs.existsSync;
      const dirs = ollamaInstallDirs(this.platform, this.env).filter((dir) => fileExists(dir));
      if (dirs.length) {
        const existingPath = String(this.env.PATH || '');
        const existingDirs = new Set(existingPath.split(path.delimiter).filter(Boolean));
        const newDirs = dirs.filter((dir) => !existingDirs.has(dir));
        if (newDirs.length) {
          this.env.PATH = [...newDirs, existingPath].filter(Boolean).join(path.delimiter);
        }
      }
    } catch (error) {
      // Best-effort PATH prepend: never block the install on it.
      this._log('WARN', 'ollama_install.path_prepend_failed', {
        requestId: entry.requestId, reason: boundedError(error?.message || error),
      });
    }

    if ((upgradeRequired || plan.format === 'tar.zst') && this.restartImpl) {
      if (plan.format === 'tar.zst') entry.lastEmitAt = 0;
      this._emit(entry, 'restarting');
      await this._restartEngine(entry);
    }

    // PATH propagation lags the installer; re-probe a few times before reporting.
    const verified = await this._reprobe(entry);
    if (entry.cancelled) {
      entry.terminationConfirmed = true;
      return this._finish(entry, { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' });
    }
    return this._finish(entry, {
      status: verified ? 'completed' : 'failed',
      code: verified ? 'installed' : 'installed_unverified',
      summary: verified
        ? 'Ollama installed successfully.'
        : 'Ollama installed, but Jenny could not verify a supported serving version. Restart Ollama and try again.',
    });
  }

  async cancelOllamaInstall({ requestId } = {}) {
    const requestedId = normalizeRequestId(requestId);
    const entry = requestedId ? this._active.get(requestedId) : this._activeOperation;
    if (!entry) {
      return {
        cancelled: false, termination_confirmed: false, request_id: requestedId,
        status: 'not_found', code: 'not_found', error_code: '',
      };
    }
    if (entry.published) {
      // The archive is already rename-published; a cancel now would only mislabel a
      // finished install. Let the restart and re-probe report the real outcome.
      this._log('INFO', 'ollama_install.cancel_after_publish', { requestId: entry.requestId });
      return {
        cancelled: false, termination_confirmed: true, request_id: entry.requestId,
        status: entry.status, code: 'already_published', error_code: '',
      };
    }
    entry.cancelled = true;
    entry.abortController?.abort();
    const hadChild = Boolean(entry.child);
    if (hadChild && !entry.terminationPromise) {
      entry.terminationPromise = this._terminateEntry(entry);
    }
    const terminationConfirmed = hadChild ? await entry.terminationPromise : false;
    if (hadChild) entry.terminationConfirmed = terminationConfirmed;
    let timer = null;
    const timed = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), this.terminationTimeoutMs);
      timer.unref?.();
    });
    const settled = await Promise.race([entry.settlement, timed]);
    if (timer) clearTimeout(timer);
    if (!settled && !entry.finished) {
      this._safeCleanup(entry);
      this._finish(entry, terminationConfirmed
        ? { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' }
        : {
            status: 'failed', code: 'termination_failed',
            summary: 'The setup operation could not be confirmed stopped.',
            error: 'Operation termination was not confirmed.',
          });
    }
    return {
      cancelled: entry.status === 'cancelled',
      termination_confirmed: entry.terminationConfirmed === true,
      request_id: entry.requestId,
      status: entry.status,
      code: entry.code,
      error_code: entry.status === 'cancelled' ? '' : SETUP_ERROR_CODES.TERMINATION_FAILED,
    };
  }

  signalActiveInstalls() {
    for (const entry of this._active.values()) {
      entry.cancelled = true;
      entry.abortController?.abort();
      try { entry.child?.kill?.(); } catch (_error) { /* emergency best effort */ }
    }
    return this._active.size;
  }

  async disposeActiveInstalls() {
    const entries = [...this._active.values()];
    await Promise.all(entries.map((entry) => this.cancelOllamaInstall({ requestId: entry.requestId })));
    return entries.length;
  }

}

module.exports = {
  OllamaInstallService,
  defaultOllamaFallbackUrl,
};
