'use strict';

// Tracked-source scans for the env-var and error-code catalogs.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { cmp } = require('./common');

const SOURCE_SUFFIXES = new Set(['.js', '.cjs', '.mjs', '.py', '.rs', '.ps1']);
const ERROR_CODE_SUFFIXES = new Set(['.js', '.cjs', '.mjs', '.py']);
const ERROR_CODE_REGISTRY_FILES = Object.freeze([
  'sidecar/ai/error_codes.py',
  'services/backend/error-codes.js',
  'services/remote/remote-errors.js',
]);

// feature-flag-table.js declares flag env names without reading them, and the
// generator's own files name example env vars in prose: neither is a read.
const ENV_SCAN_SKIP = new Set(['services/feature-flag-table.js']);
const ENV_SCAN_SKIP_PREFIX = 'scripts/docs/';

// Direct reads (process.env.JENNY_X, env.JENNY_X) and any quoted name (env['X'], environ.get("X"), a helper argument).
const ENV_DIRECT = /\benv(?:iron)?\s*\.\s*(JENNY_[A-Z0-9_]+)\b/g;
const ENV_QUOTED = /['"`](JENNY_[A-Z0-9_]+)['"`]/g;
const ERROR_CODE = /\bCMP-[A-Z]+(?:-[A-Z0-9]+)+\b/g;

function listTrackedFiles(repoRoot) {
  const out = childProcess.execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, maxBuffer: 256 * 1024 * 1024 });
  return out.toString('utf8').split('\0').filter(Boolean).sort(cmp);
}

function isSourcePath(file, suffixes) {
  if (file.startsWith('tests/') || file.startsWith('docs/')) return false;
  return suffixes.has(path.posix.extname(file));
}

// Reads the tracked source files whose suffix is in `suffixes`, outside tests/ and docs/.
function readTrackedSources(repoRoot, files, suffixes) {
  const sources = [];
  for (const file of files) {
    if (!isSourcePath(file, suffixes)) continue;
    try {
      sources.push({ file, text: fs.readFileSync(path.join(repoRoot, file), 'utf8') });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return sources;
}

function addTo(map, key, file) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(file);
}

// [{name, files}] sorted by name; files sorted. Prefix-only names such as JENNY_ENABLE_ are dropped.
function extractEnvVars(sources) {
  const byName = new Map();
  for (const { file, text } of sources) {
    if (ENV_SCAN_SKIP.has(file) || file.startsWith(ENV_SCAN_SKIP_PREFIX)) continue;
    for (const pattern of [ENV_DIRECT, ENV_QUOTED]) {
      for (const match of text.matchAll(pattern)) {
        if (!match[1].endsWith('_')) addTo(byName, match[1], file);
      }
    }
  }
  return [...byName.keys()].sort(cmp).map((name) => ({ name, files: [...byName.get(name)].sort(cmp) }));
}

// [{code, registryFiles, otherFiles}] sorted by code. Template placeholders (NNNN) are not codes.
function extractErrorCodes(sources) {
  const byCode = new Map();
  for (const { file, text } of sources) {
    for (const match of text.matchAll(ERROR_CODE)) {
      if (!match[0].includes('NNNN')) addTo(byCode, match[0], file);
    }
  }
  return [...byCode.keys()].sort(cmp).map((codeName) => {
    const files = [...byCode.get(codeName)].sort(cmp);
    return {
      code: codeName,
      registryFiles: files.filter((file) => ERROR_CODE_REGISTRY_FILES.includes(file)),
      otherFiles: files.filter((file) => !ERROR_CODE_REGISTRY_FILES.includes(file)),
    };
  });
}

module.exports = {
  ERROR_CODE_REGISTRY_FILES,
  ERROR_CODE_SUFFIXES,
  SOURCE_SUFFIXES,
  extractEnvVars,
  extractErrorCodes,
  listTrackedFiles,
  readTrackedSources,
};
