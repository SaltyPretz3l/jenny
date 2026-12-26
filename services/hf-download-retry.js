'use strict';

// Retries one pinned Hugging Face file download when it failed in a way that is likely to pass on
// the next try: a stalled response (response_timeout), a stalled body (download_inactivity) or a
// dropped connection (download_failed). downloadPinnedHfFile keeps the partial file on those
// failures, so each retry resumes it with a Range request. At most 1 + delaysMs.length attempts per
// file, and none after an attempt that added nothing to a large partial. Everything else (a refusal, a bad checksum, no space, a cancel) is returned as it came back,
// and the last failure is returned unchanged so the caller reports the same reason code as before.

const DEFAULT_RETRY_DELAYS_MS = Object.freeze([2000, 5000]);
const TRANSIENT_REASONS = Object.freeze(['response_timeout', 'download_inactivity', 'download_failed']);
const CANCELLED = Object.freeze({ ok: false, reason: 'cancelled' });
// Each attempt re-hashes the kept partial before it opens a request (minutes for tens of GB), so an
// attempt that added nothing to a partial this large is not retried: the network is likely down.
const CHEAP_REHASH_BYTES = 256 * 1024 * 1024;

// The kept partial's size from the download's own fs (0 when absent, unknown or not a file).
async function partialBytes(options) {
  try {
    const stat = await options?.fsImpl?.promises?.lstat?.(options.partialPath);
    return stat?.isFile?.() ? stat.size : 0;
  } catch (_error) {
    return 0;
  }
}

// Resolves true after `ms`, or false at once when the signal fires first; the timer is always cleared.
function waitUnlessAborted(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve(true);
    }, Math.max(0, Number(ms) || 0));
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function retryDelays(value) {
  if (!Array.isArray(value)) return DEFAULT_RETRY_DELAYS_MS;
  return value.filter((ms) => Number.isFinite(ms) && ms >= 0);
}

// `download(options)` is the downloadPinnedHfFile shape. `signal` is the same signal given in `options`.
// `beforeRetry()` runs after each wait, before the next attempt (a caller may abort the signal there);
// `onRetry({ reason, attempt })` is told once per retry that is about to run.
async function downloadWithRetry(download, options, { delaysMs, signal, beforeRetry, onRetry } = {}) {
  const delays = retryDelays(delaysMs);
  for (let attempt = 0; ; attempt += 1) {
    const before = await partialBytes(options);
    const result = await download(options);
    if (result?.ok) return result;
    if (signal?.aborted) return CANCELLED;
    const reason = String(result?.reason || 'download_failed');
    if (!TRANSIENT_REASONS.includes(reason) || attempt >= delays.length) return result;
    const after = await partialBytes(options);
    if (after <= before && after >= CHEAP_REHASH_BYTES) return result;
    if (!await waitUnlessAborted(delays[attempt], signal)) return CANCELLED;
    try { beforeRetry?.(); } catch (_error) { /* a broken hook never stops the download */ }
    if (signal?.aborted) return CANCELLED;
    try { onRetry?.({ reason, attempt: attempt + 1 }); } catch (_error) { /* logging never fails a download */ }
  }
}

module.exports = { downloadWithRetry, CHEAP_REHASH_BYTES, DEFAULT_RETRY_DELAYS_MS, TRANSIENT_REASONS };
