'use strict';

// new-test-file: a new module (row 140 Step 5, the Hugging Face lookup); its untrusted-metadata rules are their own surface.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  companionHeaderHints, companionFilesFromInfo, lookupCompanionFiles,
} = require('../services/gguf-companion-lookup');

const candidateRepoFromHeader = (value) => companionHeaderHints(value).candidateRepo;
const { companionDownloadUrl } = require('../services/gguf-companion-catalog');

const SHA = (char) => char.repeat(64);
const REV = 'b'.repeat(40);
const GIB = 1024 * 1024 * 1024;
const sibling = (rfilename, size = 1000, sha256 = SHA('c')) => ({ rfilename, size, lfs: { sha256, size, pointerSize: 134 } });
const header = (kv) => ({ architecture: 'qwen35', kv });

test('the suggested repo comes from the header, and only as a plain owner/name', () => {
  const unsloth = { 'general.repo_url': 'https://huggingface.co/unsloth', 'general.basename': 'Qwen3.8-27B', 'general.size_label': '27B' };
  assert.equal(candidateRepoFromHeader(header(unsloth)), 'unsloth/Qwen3.8-27B-GGUF');
  assert.equal(candidateRepoFromHeader(header({ ...unsloth, 'general.basename': 'Qwen3', 'general.size_label': '8B' })), 'unsloth/Qwen3-8B-GGUF');
  assert.equal(candidateRepoFromHeader(header({ 'general.repo_url': 'https://huggingface.co/someone/Model-GGUF/' })), 'someone/Model-GGUF');
  assert.equal(candidateRepoFromHeader(header({ ...unsloth, 'general.basename': 'My Model' })), 'unsloth/My-Model-27B-GGUF');
  for (const kv of [
    {},
    { 'general.repo_url': 'https://example.com/unsloth', 'general.basename': 'Qwen3' },
    { 'general.repo_url': 'http://huggingface.co/unsloth', 'general.basename': 'Qwen3' },
    { 'general.repo_url': 'https://huggingface.co/unsloth' },
    { 'general.repo_url': 'https://huggingface.co/unsloth', 'general.basename': '../../etc' },
    { 'general.repo_url': 'https://huggingface.co/..', 'general.basename': 'Qwen3' },
    { 'general.repo_url': 'https://huggingface.co/unsloth', 'general.basename': 7 },
  ]) {
    assert.equal(candidateRepoFromHeader(header(kv)), '', JSON.stringify(kv));
  }
  assert.equal(candidateRepoFromHeader(null), '');
  assert.deepEqual(companionHeaderHints(header({ ...unsloth, 'general.basename': ' My  Model ' })).basename, 'My-Model');
  // A crafted 64 KB run of slashes is trimmed in linear time (a /\/+$/ regex is quadratic on it).
  const started = Date.now();
  assert.equal(candidateRepoFromHeader(header({ ...unsloth, 'general.repo_url': `https://huggingface.co/${'/'.repeat(65000)}x` })), '');
  assert.ok(Date.now() - started < 200, 'linear trim');
});

test('the answer keeps the smallest drafter and an F16 projector, pinned to the commit', () => {
  const info = {
    sha: REV,
    siblings: [
      sibling('Model-Q4_K_M.gguf', 5 * GIB),
      sibling('MTP/mtp-Model-Q8_0.gguf', 2000, SHA('d')),
      sibling('MTP/mtp-Model-Q4_0.gguf', 1000, SHA('e')),
      sibling('mmproj-BF16.gguf', 900, SHA('1')),
      sibling('mmproj-F32.gguf', 1800, SHA('2')),
      sibling('mmproj-F16.gguf', 950, SHA('3')),
      sibling('README.md', 10),
    ],
  };
  const answer = companionFilesFromInfo(info, 'someone/Model-GGUF');
  assert.deepEqual(answer.drafter, { repo: 'someone/Model-GGUF', revision: REV, repoPath: 'MTP/mtp-Model-Q4_0.gguf', name: 'mtp-Model-Q4_0.gguf', bytes: 1000, sha256: SHA('e') });
  assert.deepEqual(answer.projector, { repo: 'someone/Model-GGUF', revision: REV, repoPath: 'mmproj-F16.gguf', name: 'mmproj-F16.gguf', bytes: 950, sha256: SHA('3') });
  assert.equal(companionDownloadUrl(answer.drafter), `https://huggingface.co/someone/Model-GGUF/resolve/${REV}/MTP/mtp-Model-Q4_0.gguf`);
});

test('untrusted siblings that break a rule are dropped', () => {
  const bad = [
    sibling('../mmproj-F16.gguf'),
    sibling('a/b/mmproj-F16.gguf'),
    sibling('dir\\mmproj-F16.gguf'),
    sibling('/mmproj-F16.gguf'),
    sibling('mmproj-F16.bin'),
    sibling('mmproj-F16.gguf', 1000, 'NOT-A-HASH'),
    sibling('mmproj-F16.gguf', 4 * GIB + 1),
    sibling('mmproj-F16.gguf', 0),
    sibling('mmproj-F16.gguf', 1.5),
    { rfilename: 'mmproj-F16.gguf', size: 1000 },
    sibling('MTP/mtp-Model-Q4_0.gguf', 8 * GIB + 1),
    null,
    'mmproj-F16.gguf',
  ];
  const answer = companionFilesFromInfo({ sha: REV, siblings: bad }, 'o/r');
  assert.equal(answer.drafter, null);
  assert.equal(answer.projector, null);
});

test('an answer of the wrong shape fails closed', () => {
  for (const info of [null, [], 'x', { siblings: [] }, { sha: 'main', siblings: [] }, { sha: REV.toUpperCase(), siblings: [] }, { sha: REV }]) {
    assert.throws(() => companionFilesFromInfo(info, 'o/r'), (error) => error.reason === 'lookup_failed', JSON.stringify(info));
  }
  const many = { sha: REV, siblings: Array.from({ length: 5001 }, () => sibling('x.gguf')) };
  assert.throws(() => companionFilesFromInfo(many, 'o/r'), (error) => error.reason === 'too_large');
});

function reply(status, json, headers = {}) {
  const body = Buffer.from(typeof json === 'string' ? json : JSON.stringify(json));
  return {
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    body: (async function* chunks() { yield body; }()),
  };
}

test('the lookup asks one URL, follows no redirect, sends no credentials, and maps each failure', async () => {
  const calls = [];
  const fetchOk = async (url, options) => {
    calls.push({ url, options });
    return reply(200, { sha: REV, siblings: [sibling('mmproj-F16.gguf')], cardData: { ignored: true } });
  };
  const found = await lookupCompanionFiles(' hf.co/someone/Model-GGUF ', { fetchImpl: fetchOk });
  assert.equal(found.ok, true);
  assert.equal(found.repo, 'someone/Model-GGUF');
  assert.equal(found.projector.repoPath, 'mmproj-F16.gguf');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://huggingface.co/api/models/someone/Model-GGUF?blobs=true');
  assert.equal(calls[0].options.redirect, 'error');
  assert.deepEqual(Object.keys(calls[0].options.headers), ['Accept']);

  const answers = [
    [async () => reply(401, {}), 'lookup_not_found'],
    [async () => reply(403, {}), 'hf_gated'],
    [async () => reply(404, {}), 'lookup_not_found'],
    [async () => reply(500, {}), 'lookup_failed'],
    [async () => reply(200, 'not json'), 'lookup_failed'],
    [async () => reply(200, {}, { 'content-length': String(9 * 1024 * 1024) }), 'lookup_failed'],
    [async () => { throw new Error('offline'); }, 'lookup_failed'],
  ];
  for (const [fetchImpl, reason] of answers) {
    assert.deepEqual(await lookupCompanionFiles('someone/Model-GGUF', { fetchImpl }), { ok: false, reason, repo: 'someone/Model-GGUF' });
  }
  let asked = 0;
  for (const text of ['', 'not a repo', 'https://example.com/o/r', 'o/r/extra', '../r', '.hidden/r']) {
    assert.deepEqual(await lookupCompanionFiles(text, { fetchImpl: async () => { asked += 1; return reply(200, {}); } }), { ok: false, reason: 'invalid_repo' }, text);
  }
  assert.equal(asked, 0, 'text that names no repo asks nothing');
});

test('an anonymous 401 for a missing repo is not found, and a gated repo stays gated', async () => {
  const answers = [
    // Hugging Face answers an anonymous request for a repo that does not exist with 401.
    [async () => reply(401, {}, { 'x-error-code': 'RepoNotFound' }), 'lookup_not_found'],
    [async () => reply(403, {}, { 'x-error-code': 'RepoNotFound' }), 'lookup_not_found'],
    [async () => reply(401, {}, { 'x-error-code': 'GatedRepo' }), 'hf_gated'],
    [async () => reply(403, {}, { 'x-error-code': 'GatedRepo' }), 'hf_gated'],
    [async () => reply(401, {}, { 'x-error-code': 'SomethingElse' }), 'lookup_not_found'],
    [async () => reply(404, {}, { 'x-error-code': 'RepoNotFound' }), 'lookup_not_found'],
  ];
  for (const [fetchImpl, reason] of answers) {
    assert.deepEqual(await lookupCompanionFiles('someone/Model-GGUF', { fetchImpl }), { ok: false, reason, repo: 'someone/Model-GGUF' }, reason);
  }
});

test('a header with general.name but no general.basename falls back to the name, and basename still wins', () => {
  const repoUrl = { 'general.repo_url': 'https://huggingface.co/unsloth', 'general.size_label': '27B' };
  const named = companionHeaderHints(header({ ...repoUrl, 'general.name': ' Qwen3.8  27B Instruct ' }));
  assert.equal(named.basename, 'Qwen3.8-27B-Instruct');
  assert.equal(named.candidateRepo, 'unsloth/Qwen3.8-27B-Instruct-GGUF');
  assert.equal(companionHeaderHints(header({ ...repoUrl, 'general.name': 'Qwen3.8', 'general.basename': 'Base' })).basename, 'Base');
  assert.equal(companionHeaderHints(header({ ...repoUrl, 'general.name': 7 })).candidateRepo, '');
  assert.equal(companionHeaderHints(header({ ...repoUrl, 'general.name': '../../etc' })).candidateRepo, '');
  assert.equal(companionHeaderHints(header({ 'general.repo_url': 'https://huggingface.co/unsloth' })).basename, '');
});
