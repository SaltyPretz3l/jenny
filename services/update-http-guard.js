'use strict';

// The network edge of UpdateService: every electron-updater request passes
// through this executor, which admits only HTTPS on port 443 to the GitHub
// release hosts, caps metadata bodies at MAX_BODY_BYTES, and can end the live
// requests when a download stalls.

const path = require('path');
const { Transform } = require('stream');
const { GITHUB_UPDATE_HOSTS, MAX_BODY_BYTES } = require('./github-release-client');

// The token type lives in electron-updater's own runtime dependency; resolve it
// from there rather than relying on the dependency being hoisted.
function createCancellationToken() {
  try {
    const runtimePath = require.resolve('builder-util-runtime', {
      paths: [path.dirname(require.resolve('electron-updater'))],
    });
    const { CancellationToken } = require(runtimePath);
    return typeof CancellationToken === 'function' ? new CancellationToken() : null;
  } catch (_error) {
    return null;
  }
}

function updateError(code, details = {}) {
  return Object.assign(new Error(code), { code, ...details });
}

function createBoundedMetadataResponse(response) {
  let receivedBytes = 0;
  const bounded = new Transform({
    transform(chunk, encoding, callback) {
      receivedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
      if (receivedBytes > MAX_BODY_BYTES) {
        callback(updateError('update-metadata-too-large'));
        return;
      }
      callback(null, chunk);
    },
  });
  bounded.statusCode = response.statusCode;
  bounded.statusMessage = response.statusMessage;
  bounded.headers = response.headers;
  response.on('error', (error) => bounded.destroy(error));
  return bounded;
}

function createGuardedElectronHttpExecutor(delegate) {
  const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor');
  return new class GuardedElectronHttpExecutor extends ElectronHttpExecutor {
    constructor() {
      super();
      this._delegate = delegate && typeof delegate.createRequest === 'function' ? delegate : null;
      this._metadataRequests = new WeakSet();
      this._liveRequests = new Set();
      if (Number.isSafeInteger(delegate?.maxRedirects)) this.maxRedirects = delegate.maxRedirects;
    }

    doApiRequest(options, cancellationToken, requestProcessor, redirectCount = 0) {
      this._metadataRequests.add(options);
      return super.doApiRequest(options, cancellationToken, requestProcessor, redirectCount);
    }

    createRequest(options, callback) {
      const protocol = String(options?.protocol || '').toLowerCase();
      const hosts = [options?.headers?.Host, options?.host, options?.hostname]
        .filter(Boolean).map((value) => String(value).toLowerCase());
      const host = hosts.find((value) => !GITHUB_UPDATE_HOSTS.includes(value)) || hosts[0] || '';
      const port = options?.port == null ? '' : String(options.port);
      if (protocol !== 'https:' || !hosts.length || hosts.some((value) => !GITHUB_UPDATE_HOSTS.includes(value))
        || !['', '443'].includes(port)) {
        throw updateError('update-destination-refused', { host, protocol });
      }
      let request;
      const responseCallback = this._metadataRequests.has(options) ? (response) => {
        const bounded = createBoundedMetadataResponse(response);
        callback(bounded);
        bounded.once('error', () => {
          response.destroy?.();
          request?.abort?.();
        });
        response.pipe(bounded);
      } : callback;
      request = this._delegate
        ? this._delegate.createRequest(options, responseCallback)
        : super.createRequest(options, responseCallback);
      if (typeof request?.once === 'function') {
        this._liveRequests.add(request);
        const forget = () => this._liveRequests.delete(request);
        request.once('close', forget);
        request.once('abort', forget);
      }
      return request;
    }

    // The differential downloader ignores its cancellation token until data
    // arrives, so a stall must end the live requests themselves. Electron's
    // abort() alone settles nothing before a response: hand the error to
    // requests that listen for one.
    abortLiveRequests(error) {
      for (const request of [...this._liveRequests]) {
        this._liveRequests.delete(request);
        try {
          if (request.listenerCount?.('error') > 0) request.emit('error', error);
          request.abort?.();
        } catch (_error) { /* already closed */ }
      }
    }
  }();
}

module.exports = {
  createBoundedMetadataResponse,
  createCancellationToken,
  createGuardedElectronHttpExecutor,
  updateError,
};
