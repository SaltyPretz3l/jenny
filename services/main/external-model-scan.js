'use strict';

// Row 261: single user-triggered bounded scan of standard LM Studio and Hugging Face
// cache locations for compatible local GGUF models. Never crawls drives, never makes
// network requests, never imports automatically, and never grants chat workspace access.
// Containment is enforced via realpath against each scanned root (allowing Hugging Face
// snapshot symlinks that target blobs inside the same hub root while rejecting any link
// escaping the root).

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  chatModelRefusal,
} = require('../llama-server-gguf-files');
const { isLocalAbsolutePath } = require('../shared/local-absolute-path');

const MAX_DEPTH = 6;
const MAX_ENTRIES = 4000;
const MAX_RESULTS = 50;
const MAX_SKIPPED = 50;
const MAX_TIME_MS = 5000;

const PARTIAL_SUFFIX_RE = /\.(?:jenny-partial|part|tmp|download|incomplete|crdownload|bak)$/i;
const AUXILIARY_NAME_RE = /(?:^|[-_.])(?:mmproj|projector|vision[-_]?proj|embed(?:ding)?|bge[-_]|rerank|whisper|tts|kokoro|piper|draft(?:er)?|eagle|medusa|mtp)(?:[-_.]|\.gguf$|$)/i;
const SHARD_PART_RE = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i;

function normalizePathKey(value, platform) {
  const resolved = path.resolve(String(value || ''));
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinRoot(targetReal, rootReal, platform) {
  const rel = path.relative(normalizePathKey(rootReal, platform), normalizePathKey(targetReal, platform));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function defaultExternalLocations({ homedir = '', env = process.env, platform = process.platform } = {}) {
  let home = typeof homedir === 'string' ? homedir.trim() : '';
  if (!home) {
    try { home = String(os.homedir() || '').trim(); } catch (_error) { home = ''; }
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const out = [];
  const add = (source, label, dir) => {
    const clean = String(dir || '').trim();
    if (!clean || !isLocalAbsolutePath(clean, { platform })) return;
    const resolved = pathApi.resolve(clean);
    const key = normalizePathKey(resolved, platform);
    if (out.some((entry) => entry.key === key)) return;
    out.push({ source, label, dir: resolved, key });
  };
  if (home) {
    add('lm-studio', 'LM Studio', pathApi.join(home, '.cache', 'lm-studio', 'models'));
    add('lm-studio', 'LM Studio', pathApi.join(home, '.lmstudio', 'models'));
  }
  const hfHome = String(env?.HF_HOME || '').trim();
  if (hfHome && isLocalAbsolutePath(hfHome, { platform })) {
    add('huggingface', 'Hugging Face', pathApi.join(hfHome, 'hub'));
  }
  if (home) {
    add('huggingface', 'Hugging Face', pathApi.join(home, '.cache', 'huggingface', 'hub'));
  }
  return out;
}

function friendlyName(filePath, source, rootDir) {
  const base = path.basename(filePath).replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '');
  if (source === 'huggingface') {
    const rel = path.relative(rootDir, filePath).split(/[\\/]+/);
    const modelDir = rel.find((seg) => seg.startsWith('models--'));
    if (modelDir && base.length < 64) {
      const repo = modelDir.slice('models--'.length).replace(/--/g, '/');
      return `${base} (${repo})`;
    }
  }
  return base || path.basename(filePath);
}

function skipReasonFor(fileName, filePath, fsImpl) {
  if (PARTIAL_SUFFIX_RE.test(fileName)) return 'partial_download';
  if (AUXILIARY_NAME_RE.test(fileName)) return 'helper_or_non_chat';
  const refusal = chatModelRefusal(filePath, { fsImpl });
  if (refusal) return refusal;
  return '';
}

// Asynchronous (JB-324): up to 4,000 entries and 5 s of disk must not hold the main process.
async function scanExternalModelLocations({
  locations = null,
  homedir = '',
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  now = () => Date.now(),
  maxDepth = MAX_DEPTH,
  maxEntries = MAX_ENTRIES,
  maxResults = MAX_RESULTS,
  maxTimeMs = MAX_TIME_MS,
} = {}) {
  const startedAt = now();
  const roots = Array.isArray(locations)
    ? locations
    : defaultExternalLocations({ homedir, env, platform });
  const fsp = fsImpl.promises;

  const candidates = [];
  const skipped = [];
  const seenRealPaths = new Set();
  const seenSplitPrimary = new Set();
  const scannedLocations = [];
  let entriesVisited = 0;
  let truncated = false;

  const pushSkipped = (name, source, reason) => {
    if (skipped.length >= MAX_SKIPPED) return;
    skipped.push({ name: String(name || '').slice(0, 160), source, reason });
  };

  for (const loc of roots) {
    if (!loc || !loc.dir || !isLocalAbsolutePath(loc.dir, { platform })) continue;
    let rootStat;
    let rootReal;
    try {
      rootStat = await fsp.lstat(loc.dir);
      if (!rootStat.isDirectory()) continue;
      rootReal = await fsp.realpath(loc.dir);
      if (!isLocalAbsolutePath(rootReal, { platform })) continue;
    } catch (_error) {
      continue;
    }
    scannedLocations.push({ source: loc.source, label: loc.label || loc.source, dir: loc.dir });

    const queue = [{ dir: loc.dir, depth: 0 }];
    const visitedDirs = new Set([normalizePathKey(rootReal, platform)]);

    while (queue.length > 0) {
      if (candidates.length >= maxResults || entriesVisited >= maxEntries || (now() - startedAt) >= maxTimeMs) {
        truncated = true;
        break;
      }
      const { dir, depth } = queue.shift();
      let dirEntries;
      try {
        dirEntries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (_error) {
        continue;
      }
      for (const entry of dirEntries) {
        entriesVisited += 1;
        if (entriesVisited > maxEntries || (now() - startedAt) >= maxTimeMs || candidates.length >= maxResults) {
          truncated = true;
          break;
        }
        const name = String(entry?.name || '');
        if (!name || name === '.' || name === '..') continue;
        // Skip Hugging Face raw blob storage directly (snapshots hold named .gguf links)
        if (loc.source === 'huggingface' && name === 'blobs') continue;
        if (name === '.locks' || name === '.no_exist' || name.startsWith('.jenny-')) continue;

        const fullPath = path.join(dir, name);
        let lstat;
        try {
          lstat = await fsp.lstat(fullPath);
        } catch (_error) {
          continue;
        }

        if (lstat.isDirectory()) {
          if (depth < maxDepth) {
            try {
              const dirReal = await fsp.realpath(fullPath);
              const dirKey = normalizePathKey(dirReal, platform);
              if (isWithinRoot(dirReal, rootReal, platform) && !visitedDirs.has(dirKey)) {
                visitedDirs.add(dirKey);
                queue.push({ dir: fullPath, depth: depth + 1 });
              }
            } catch (_error) { /* ignore broken dir */ }
          }
          continue;
        }

        const isGguf = /\.gguf$/i.test(name);
        if (!isGguf) {
          if (/\.gguf\./i.test(name) && PARTIAL_SUFFIX_RE.test(name)) {
            pushSkipped(name, loc.source, 'partial_download');
          }
          continue;
        }

        // Resolve realpath (supports HF cache symlinks inside the same hub root; rejects escapes).
        let targetReal;
        let targetStat;
        try {
          targetReal = await fsp.realpath(fullPath);
          if (!isLocalAbsolutePath(targetReal, { platform }) || !isWithinRoot(targetReal, rootReal, platform)) {
            pushSkipped(name, loc.source, 'unsafe_link_outside_root');
            continue;
          }
          targetStat = await fsp.stat(targetReal);
          if (!targetStat.isFile() || targetStat.size <= 0) {
            pushSkipped(name, loc.source, 'unreadable_or_empty');
            continue;
          }
        } catch (_error) {
          pushSkipped(name, loc.source, 'broken_link');
          continue;
        }

        const realKey = normalizePathKey(targetReal, platform);
        if (seenRealPaths.has(realKey)) continue;

        const reason = skipReasonFor(name, fullPath, fsImpl);
        if (reason) {
          seenRealPaths.add(realKey);
          pushSkipped(name, loc.source, reason);
          continue;
        }

        // Handle split GGUF shards: register only the first shard, verify every shard
        // exists and stays contained inside rootReal (supporting HF cache symlinks),
        // and sum all shard sizes.
        let canonicalPath = fullPath;
        let shardCount = 1;
        let totalBytes = targetStat.size;
        const shardMatch = SHARD_PART_RE.exec(name);
        if (shardMatch) {
          const prefix = shardMatch[1];
          const totalStr = shardMatch[3];
          const expectedTotal = Number(totalStr);
          if (!Number.isInteger(expectedTotal) || expectedTotal < 1 || expectedTotal > 512) {
            seenRealPaths.add(realKey);
            pushSkipped(name, loc.source, 'incomplete_split_model');
            continue;
          }
          const firstShardName = `${prefix}-00001-of-${totalStr}.gguf`;
          canonicalPath = path.join(dir, firstShardName);
          const splitKey = normalizePathKey(canonicalPath, platform);
          if (seenSplitPrimary.has(splitKey)) {
            seenRealPaths.add(realKey);
            continue;
          }
          let missingShard = false;
          let shardUnsafe = false;
          let sumBytes = 0;
          const shardRealKeys = [];
          for (let part = 1; part <= expectedTotal; part += 1) {
            const shardName = `${prefix}-${String(part).padStart(5, '0')}-of-${totalStr}.gguf`;
            const shardPath = path.join(dir, shardName);
            try {
              const shardReal = await fsp.realpath(shardPath);
              if (!isLocalAbsolutePath(shardReal, { platform }) || !isWithinRoot(shardReal, rootReal, platform)) {
                shardUnsafe = true;
                break;
              }
              const shardStat = await fsp.stat(shardReal);
              if (!shardStat.isFile() || shardStat.size <= 0) {
                missingShard = true;
                break;
              }
              sumBytes += shardStat.size;
              shardRealKeys.push(normalizePathKey(shardReal, platform));
            } catch (shardErr) {
              if (shardErr && shardErr.code === 'ENOENT') missingShard = true;
              else shardUnsafe = true;
              break;
            }
          }
          if (shardUnsafe) {
            seenRealPaths.add(realKey);
            pushSkipped(firstShardName, loc.source, 'unsafe_link_outside_root');
            continue;
          }
          if (missingShard) {
            seenRealPaths.add(realKey);
            pushSkipped(name, loc.source, 'incomplete_split_model');
            continue;
          }
          const firstReason = skipReasonFor(firstShardName, canonicalPath, fsImpl);
          if (firstReason) {
            seenRealPaths.add(realKey);
            pushSkipped(firstShardName, loc.source, firstReason);
            continue;
          }
          seenSplitPrimary.add(splitKey);
          for (const k of shardRealKeys) seenRealPaths.add(k);
          shardCount = expectedTotal;
          totalBytes = sumBytes || targetStat.size;
        }

        seenRealPaths.add(realKey);
        candidates.push({
          name: friendlyName(canonicalPath, loc.source, loc.dir).slice(0, 160),
          fileName: path.basename(canonicalPath).slice(0, 160),
          path: canonicalPath,
          sizeBytes: totalBytes,
          shardCount,
          source: loc.source,
          sourceLabel: loc.label || loc.source,
        });
      }
    }
  }

  return {
    ok: true,
    candidates,
    skipped,
    scannedLocations,
    truncated,
  };
}

module.exports = {
  MAX_DEPTH,
  MAX_ENTRIES,
  MAX_RESULTS,
  MAX_TIME_MS,
  defaultExternalLocations,
  normalizePathKey,
  scanExternalModelLocations,
};
