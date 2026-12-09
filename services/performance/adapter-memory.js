'use strict';

/* services/performance/adapter-memory.js - the one reading of "how much of the graphics card is used".
 *
 * Two main-process services report the card: the stats sample behind the title bar and the Health
 * popover (MiB, summed over cards) and the Performance collector behind Session (bytes, one adapter).
 * Both pass what they read through readAdapterMemory, so the used and total they publish for the
 * same nvidia-smi reading are the same two numbers. "Used" is the driver's own used figure; only a
 * reading that has no used figure falls back to total minus free. Never throws; null when unknown. */

const MIB = 1024 ** 2;
const known = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/* source: a stats sample {available, usedMb, totalMb} or a collector adapter
   {dedicated_total_bytes, dedicated_used_bytes, dedicated_free_bytes}. */
function readAdapterMemory(source) {
  if (!source || typeof source !== 'object') return null;
  let total; let used; let free = null;
  if ('dedicated_total_bytes' in source) {
    total = source.dedicated_total_bytes;
    used = source.dedicated_used_bytes;
    free = source.dedicated_free_bytes;
  } else {
    if (source.available === false) return null;
    total = known(source.totalMb) ? source.totalMb * MIB : NaN;
    used = known(source.usedMb) ? source.usedMb * MIB : NaN;
  }
  if (!known(total) || total <= 0) return null;
  if (!known(used)) used = known(free) ? total - free : NaN;
  if (!known(used)) return null;
  return { used_bytes: Math.round(Math.min(used, total)), total_bytes: Math.round(total) };
}

module.exports = { readAdapterMemory };
