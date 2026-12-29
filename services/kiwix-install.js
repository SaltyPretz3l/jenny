'use strict';

// Installs the one pinned kiwix-serve (row 288, D1 A) into <userData>/kiwix/current, after the owner confirms.
// Windows x64 only. The archive's size and SHA-256 are in config/kiwix-install-manifest.json; nothing is
// unpacked before they match, and nothing is published before the unpacked program names its version. The
// server is stopped around the swap, because Windows locks a running program's files. The previous install is
// moved aside, not deleted, until the new one is in place; reconcile() puts it back if Jenny died in between.

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');

const { sanitizeSpawnEnv } = require('./backend/sanitize-spawn-env');
const { removeTree } = require('./fs-remove-no-follow');
const { RECEIPT_NAME, inspectKiwixProgram } = require('./kiwix-program-check');
const { extractRuntimeZip } = require('./llama-server-runtime-extract');
const { spawnOffMainThread } = require('./ninfer-spawn-worker');
const { readLocalOnly, stopInstallOnLocalOnly } = require('./ollama-local-only-gate');
const { downloadPinnedFile } = require('./pinned-download');
const { renameWithRetryAsync } = require('./shared/durable-fs');

const PROGRESS_INTERVAL_MS = 250;
const MAX_VERSION_CHARS = 4096;
const INSTALL_CODES = new Set([
  'cancelled', 'download_failed', 'install_invalid', 'integrity_mismatch', 'local_only', 'publish_failed', 'unpack_failed',
]);

function installError(code) {
  return Object.assign(new Error(code), { code });
}

// The pinned hash is what makes the download safe; an answer that is not HTTPS is still refused. Kiwix picks a mirror by
// where the PC is and some have no HTTPS, so its own server, which has it, is asked then (JB-650).
function httpsOnly(fetchImpl, originUrl) {
  const isHttps = (response, url) => String(response?.url || url).startsWith('https://');
  return async (url, options) => {
    const response = await fetchImpl(url, options);
    if (isHttps(response, url)) return response;
    await response.body?.cancel?.();
    const origin = await fetchImpl(originUrl, options);
    if (!isHttps(origin, originUrl)) throw installError('download_failed');
    return origin;
  };
}

class KiwixInstaller extends EventEmitter {
  constructor({
    manifest, userDataPath, whileStopped, isLocalOnly = () => false, logger = () => {},
    platform = process.platform, arch = process.arch, env = process.env, fsImpl = fs,
    fetchImpl = globalThis.fetch, spawnImpl = spawnOffMainThread,
    downloadImpl = downloadPinnedFile, extractImpl = extractRuntimeZip, inspectProgram = inspectKiwixProgram,
    responseStartTimeoutMs = 30_000, inactivityMs = 60_000, versionTimeoutMs = 30_000,
  }) {
    super();
    Object.assign(this, {
      manifest, whileStopped, isLocalOnly, logger, env, fsImpl, fetchImpl, spawnImpl, downloadImpl, extractImpl, inspectProgram,
      responseStartTimeoutMs, inactivityMs, versionTimeoutMs,
    });
    this.supported = platform === 'win32' && arch === 'x64';
    this.rootDir = path.join(userDataPath, 'kiwix');
    this.currentDir = path.join(this.rootDir, 'current');
    this._active = null;
    this._changed = false; // the last look found another program there, so setup is offered again
  }

  // What to start: { ok: true, binaryPath } or { ok: false, reason }. Reads every file of the program.
  async checkProgram() {
    if (!this.supported) return { ok: false, reason: 'unsupported_platform' };
    this._changed = false;
    const binaryPath = this.getBinaryPath();
    if (!binaryPath) return { ok: false, reason: 'not_installed' };
    const checked = await this.inspectProgram(this.currentDir, { manifest: this.manifest, env: this.env, fsImpl: this.fsImpl });
    if (checked.ok) return { ok: true, binaryPath };
    this._changed = checked.reason === 'not_installed';
    this.logger('WARN', 'kiwix_install.program_refused', { reason: checked.reason });
    return checked;
  }

  // The installed program, or '' when it is missing or is not the pinned version.
  getBinaryPath() {
    if (!this.supported || this._changed) return '';
    const binaryPath = path.join(this.currentDir, this.manifest.executable);
    try {
      const receipt = JSON.parse(this.fsImpl.readFileSync(path.join(this.currentDir, RECEIPT_NAME), 'utf8'));
      if (receipt.version !== this.manifest.version || receipt.sha256 !== this.manifest.sha256) return '';
      return this.fsImpl.lstatSync(binaryPath).isFile() ? binaryPath : '';
    } catch (_error) {
      return '';
    }
  }

  getPlan() {
    const { version, archiveUrl, archiveBytes, extractedBytes, sha256, manualUrl, source, license } = this.manifest;
    return {
      supported: this.supported, installed: Boolean(this.getBinaryPath()),
      version, archiveUrl, archiveBytes, extractedBytes, sha256, manualUrl, source, license,
      active: this._active ? this._public(this._active) : null,
    };
  }

  _public({ phase, downloadedBytes }) {
    return { phase, downloadedBytes, totalBytes: this.manifest.archiveBytes };
  }

  _progress(entry, phase = '') {
    const at = Date.now();
    if (!phase && at - entry.lastEmitAt < PROGRESS_INTERVAL_MS) return;
    if (phase) entry.phase = phase;
    entry.lastEmitAt = at;
    this.emit('progress', this._public(entry));
  }

  _checkCancelled(entry) {
    stopInstallOnLocalOnly(this.isLocalOnly, entry);
    if (entry.localOnly) throw installError('local_only');
    if (entry.cancelled) throw installError('cancelled');
  }

  async _remove(target) {
    try {
      await removeTree(target, { fsImpl: this.fsImpl });
    } catch (error) {
      this.logger('WARN', 'kiwix_install.cleanup_failed', { code: String(error?.code || 'unknown') });
    }
  }

  // Jenny's own install folder must be a real directory; its parents may be junctions (a moved profile).
  async _makeRoot() {
    await this.fsImpl.promises.mkdir(this.rootDir, { recursive: true });
    const stat = await this.fsImpl.promises.lstat(this.rootDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw installError('install_invalid');
  }

  async _download(entry, archivePath) {
    let sha256;
    try {
      sha256 = await this.downloadImpl({
        url: this.manifest.archiveUrl, destPath: archivePath, expectedBytes: this.manifest.archiveBytes,
        fetchImpl: httpsOnly(this.fetchImpl, this.manifest.originUrl), fsImpl: this.fsImpl,
        responseStartTimeoutMs: this.responseStartTimeoutMs, inactivityMs: this.inactivityMs,
        abortController: entry.abortController, isCancelled: () => entry.cancelled,
        onProgress: ({ downloadedBytes }) => {
          stopInstallOnLocalOnly(this.isLocalOnly, entry);
          entry.downloadedBytes = downloadedBytes;
          this._progress(entry);
        },
      });
    } catch (error) {
      this._checkCancelled(entry);
      this.logger('WARN', 'kiwix_install.download_failed', { code: String(error?.code || 'unknown') });
      throw installError('download_failed');
    }
    if (sha256 !== this.manifest.sha256) throw installError('integrity_mismatch');
  }

  async _unpack(entry, archivePath, filesDir) {
    await this.fsImpl.promises.mkdir(filesDir);
    try {
      await this.extractImpl({
        zipPath: archivePath, destDir: filesDir, budget: { remaining: this.manifest.extractedBytes },
        signal: entry.abortController.signal, fsImpl: this.fsImpl,
      });
    } catch (error) {
      this._checkCancelled(entry);
      this.logger('WARN', 'kiwix_install.unpack_failed', { reason: String(error?.reason || 'unknown') });
      throw installError('unpack_failed');
    }
    if (await this._readVersion(path.join(filesDir, this.manifest.executable)) !== this.manifest.version) {
      throw installError('install_invalid');
    }
    const { version, sha256 } = this.manifest;
    await this.fsImpl.promises.writeFile(path.join(filesDir, RECEIPT_NAME), JSON.stringify({ version, sha256 }));
  }

  // Off the main thread: Windows may scan a new program for seconds before it lets it start.
  async _readVersion(binaryPath) {
    try {
      const child = await this.spawnImpl(binaryPath, ['--version'], {
        cwd: path.dirname(binaryPath), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: sanitizeSpawnEnv(this.env, { extraDeny: [/^JENNY_/i] }),
      });
      return await new Promise((resolve) => {
        let output = '';
        const timer = setTimeout(() => { child.kill(); resolve(''); }, this.versionTimeoutMs);
        const finish = (version) => { clearTimeout(timer); resolve(version); };
        child.stdout.on('data', (chunk) => { if (output.length < MAX_VERSION_CHARS) output += chunk; });
        child.stderr.on('data', () => {});
        child.on('error', () => finish(''));
        child.on('close', (code) => finish(code === 0 ? /^kiwix-tools (\S+)/m.exec(output)?.[1] || '' : ''));
      });
    } catch (_error) {
      return '';
    }
  }

  async _publish(filesDir, previousDir) {
    // Retried: Windows may still be scanning the program that has just run.
    const rename = (from, to) => renameWithRetryAsync(from, to, { fsImpl: this.fsImpl });
    let moved = false;
    try {
      await rename(this.currentDir, previousDir);
      moved = true;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw installError('publish_failed');
    }
    try {
      await rename(filesDir, this.currentDir);
    } catch (_error) {
      if (moved) await rename(previousDir, this.currentDir);
      throw installError('publish_failed');
    }
  }

  // { ok: true } or { ok: false, code }.
  async install({ confirmed } = {}) {
    if (confirmed !== true) return { ok: false, code: 'opt_in_required' };
    if (!this.supported) return { ok: false, code: 'unsupported_platform' };
    if (this._active) return { ok: false, code: 'in_progress' };
    if (readLocalOnly(this.isLocalOnly)) return { ok: false, code: 'local_only' };
    const id = randomBytes(6).toString('hex');
    const stagingDir = path.join(this.rootDir, `staging-${id}`);
    const previousDir = path.join(this.rootDir, `previous-${id}`);
    const filesDir = path.join(stagingDir, 'files');
    const archivePath = path.join(stagingDir, 'archive.zip');
    const entry = { phase: '', downloadedBytes: 0, lastEmitAt: 0, cancelled: false, abortController: new AbortController() };
    this._active = entry;
    let result = { ok: true };
    try {
      this._progress(entry, 'downloading');
      await this._makeRoot();
      await this.fsImpl.promises.mkdir(stagingDir);
      await this._download(entry, archivePath);
      this._progress(entry, 'checking');
      await this._unpack(entry, archivePath, filesDir);
      this._checkCancelled(entry);
      this._progress(entry, 'publishing');
      await this.whileStopped(() => this._publish(filesDir, previousDir));
      this._changed = false;
      await this._remove(previousDir);
    } catch (error) {
      result = { ok: false, code: INSTALL_CODES.has(error?.code) ? error.code : 'install_failed' };
    } finally {
      await this._remove(stagingDir);
      this._active = null;
    }
    this.logger(result.ok ? 'INFO' : 'WARN', 'kiwix_install.finished', { version: this.manifest.version, code: result.code || '' });
    this.emit('progress', { ...this._public(entry), phase: result.ok ? 'completed' : 'failed', code: result.code || '' });
    return result;
  }

  cancel() {
    if (!this._active) return;
    this._active.cancelled = true;
    this._active.abortController.abort();
  }

  // Local only was turned on: at once, not at the next piece of the download, which may never come (JB-646).
  stopForLocalOnly() {
    if (this._active) stopInstallOnLocalOnly(this.isLocalOnly, this._active);
  }

  // Tidies what an install that was cut off left behind.
  async reconcile() {
    let names;
    try {
      const stat = await this.fsImpl.promises.lstat(this.rootDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return;
      names = await this.fsImpl.promises.readdir(this.rootDir);
    } catch (_error) {
      return;
    }
    const previous = names.find((name) => name.startsWith('previous-'));
    if (previous && !names.includes('current')) {
      try {
        await this.fsImpl.promises.rename(path.join(this.rootDir, previous), this.currentDir);
      } catch (error) {
        this.logger('WARN', 'kiwix_install.restore_failed', { code: String(error?.code || 'unknown') });
        return;
      }
    }
    for (const name of names) {
      if (/^(?:staging|previous)-/.test(name)) await this._remove(path.join(this.rootDir, name));
    }
  }
}

module.exports = { KiwixInstaller };
