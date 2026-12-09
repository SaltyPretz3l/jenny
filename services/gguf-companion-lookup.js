'use strict';

// Row 140 Step 5: the Hugging Face lookup for a GGUF model the pinned catalog does not
// list. One request, https://huggingface.co/api/models/<repo>?blobs=true (no token, no
// cookie, no redirect followed, size-capped and timed out), read for three things only:
// the repo's commit sha, and each sibling's rfilename and lfs.{size, sha256}. Every one
// of them is untrusted and passes the catalog's own rules (repo, 40-hex revision, a path
// of at most two plain segments, a 64-hex sha256, the per-kind size cap) before it is
// kept; no URL from the response is ever fetched. The file a download later fetches is
// built from those checked fields and pinned to the returned commit and hash. That
// trusts Hugging Face's hash on first use, which is weaker than a reviewed catalog pin,
// and the drawer says so. A candidate repo comes from the model's header (untrusted
// too), only as text the user can see and change before anything is asked.

const {
  F16_PROJECTOR, HF_ORIGIN, fetchHfApiJson, parseHfAddress,
} = require('./hf-gguf-repo');
const { splitGgufFiles } = require('./llama-server-gguf-files');
const {
  MAX_BYTES, REPO, REVISION, SHA256, repoOfUrl, validateRepoPath,
} = require('./gguf-companion-catalog');

// A real 5000-file answer is about 1.5 MB; the cap bounds what one synchronous parse holds.
const MAX_INFO_BYTES = 4 * 1024 * 1024;
const MAX_SIBLINGS = 5000;
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

function fail(reason) {
  return Object.assign(new Error(reason), { reason });
}

const headerString = (kv, key) => (typeof kv?.[key] === 'string' ? kv[key].trim() : '');

// The repo a model's header suggests, as "<owner>/<name>", or ''. A header whose repo
// URL already names a "-GGUF" repo gives that repo; otherwise the URL's first segment
// (Unsloth writes only "https://huggingface.co/unsloth") and the base name, with the
// size label when the name lacks it: "unsloth/Qwen3.8-27B-GGUF". Only a suggestion: the
// drawer shows it in a box the user can change, and nothing is asked until they press.
function candidateRepo(kv, basename) {
  const path = repoOfUrl(headerString(kv, 'general.repo_url'));
  if (!path) return '';
  const segments = path.split('/');
  if (segments.length === 2 && /-gguf$/i.test(segments[1])) return parseHfAddress(path)?.repo || '';
  const owner = segments[0];
  if (!PLAIN_NAME.test(owner) || !PLAIN_NAME.test(basename)) return '';
  const size = headerString(kv, 'general.size_label');
  const withSize = size && PLAIN_NAME.test(size) && !basename.toLowerCase().includes(size.toLowerCase())
    ? `${basename}-${size}` : basename;
  return parseHfAddress(`${owner}/${withSize}-GGUF`)?.repo || '';
}

// What a model's header (untrusted, possibly null) offers the lookup: the suggested repo
// and the base name with spaces as dashes (a found projector is saved under it).
function companionHeaderHints(header) {
  const kv = header && typeof header.kv === 'object' && header.kv ? header.kv : {};
  // Some conversions write only general.name (the model's display name): it stands in for a missing basename.
  const basename = (headerString(kv, 'general.basename') || headerString(kv, 'general.name')).replace(/\s+/g, '-');
  return { candidateRepo: candidateRepo(kv, basename), basename };
}

// One sibling as a usable companion file of `kind`, or null.
function siblingFile(sibling, kind) {
  if (!sibling || typeof sibling !== 'object') return null;
  const repoPath = sibling.rfilename;
  if (!validateRepoPath(repoPath)) return null;
  const lfs = sibling.lfs && typeof sibling.lfs === 'object' ? sibling.lfs : null;
  if (!lfs || typeof lfs.sha256 !== 'string' || !SHA256.test(lfs.sha256)) return null;
  const bytes = lfs.size;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_BYTES[kind]) return null;
  const name = repoPath.split('/').pop();
  const split = splitGgufFiles([name]);
  if (kind === 'drafter' && !split.drafters.includes(name)) return null;
  // Owner pick Q4: a projector is F16 only ("BF16" does not match: no separator before F16).
  if (kind === 'projector' && !(split.projectors.includes(name) && F16_PROJECTOR.test(name))) return null;
  return { repoPath, name, bytes, sha256: lfs.sha256 };
}

// The smallest file of `kind` (a drafter is meant to be cheap; F16 projectors of one
// model differ little), ties broken by path so the pick is stable.
function pickSibling(siblings, kind) {
  const files = siblings.map((sibling) => siblingFile(sibling, kind)).filter(Boolean);
  files.sort((a, b) => a.bytes - b.bytes || a.repoPath.localeCompare(b.repoPath));
  return files[0] || null;
}

// The checked answer to one info request: { drafter, projector }, each file
// { repo, revision, repoPath, name, bytes, sha256 } or null. Throws `lookup_failed` or
// `too_large` for an answer that is not the shape asked for.
function companionFilesFromInfo(info, repo) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) throw fail('lookup_failed');
  const revision = typeof info.sha === 'string' && REVISION.test(info.sha) ? info.sha : '';
  if (!revision || !Array.isArray(info.siblings)) throw fail('lookup_failed');
  if (info.siblings.length > MAX_SIBLINGS) throw fail('too_large');
  const pinned = (file) => (file ? { repo, revision, ...file } : null);
  return {
    drafter: pinned(pickSibling(info.siblings, 'drafter')),
    projector: pinned(pickSibling(info.siblings, 'projector')),
  };
}

const LOOKUP_REASON = Object.freeze({ gated: 'hf_gated', not_found: 'lookup_not_found' });

// Asks Hugging Face what companion files `repo` holds. Never throws: a failure is
// { ok: false, reason, repo } with reason hf_gated, lookup_not_found or lookup_failed
// (or { ok: false, reason: 'invalid_repo' } for text that names no repo).
async function lookupCompanionFiles(repo, { fetchImpl = globalThis.fetch, signal = null, timeoutMs = 15_000 } = {}) {
  const parsed = parseHfAddress(String(repo || ''));
  if (!parsed || !REPO.test(parsed.repo)) return { ok: false, reason: 'invalid_repo' };
  try {
    const info = await fetchHfApiJson(`${HF_ORIGIN}/api/models/${parsed.repo}?blobs=true`, {
      fetchImpl, outer: signal, limit: MAX_INFO_BYTES, timeoutMs,
    });
    return { ok: true, repo: parsed.repo, ...companionFilesFromInfo(info, parsed.repo) };
  } catch (error) {
    return { ok: false, reason: LOOKUP_REASON[error?.reason] || 'lookup_failed', repo: parsed.repo };
  }
}

module.exports = {
  companionHeaderHints,
  companionFilesFromInfo,
  lookupCompanionFiles,
};
