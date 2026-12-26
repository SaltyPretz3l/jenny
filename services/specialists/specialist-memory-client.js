'use strict';

// Row 257 Wave 5: the owner's side of specialist notes (`memory.specialist`). The sidecar owns the rows; this only
// names a namespace. A refusal is `{ ok: false, code }`, and only its reason is logged, never a note.

const { requestMemoryRpc } = require('../backend/backend-memory');

const REASON_RE = /^[a-z][a-z0-9_]{0,40}$/u;
const text = (value, max) => typeof value === 'string' && value.length <= max;
const NAMESPACE_KEYS = ['origin', 'specialist_id', 'project_id', 'scope'];

function namespaceOf(value) {
  if (!value || typeof value !== 'object' || !NAMESPACE_KEYS.every((key) => text(value[key], 128))) return null;
  return Object.fromEntries(NAMESPACE_KEYS.map((key) => [key, value[key]]));
}

function createSpecialistMemoryClient(service) {
  async function ask(params) {
    try {
      return { ok: true, ...await requestMemoryRpc(service, 'memory.specialist', params) };
    } catch (error) {
      const code = REASON_RE.test(String(error?.reason || '')) ? error.reason : 'unavailable';
      service._emitServiceLog?.('WARN', 'specialist.memory_request_failed', { action: params.action, reason: code });
      return { ok: false, code };
    }
  }
  const forId = (action) => (memoryId) => (Number.isSafeInteger(memoryId) && memoryId > 0
    ? ask({ action, memory_id: memoryId }) : { ok: false, code: 'bad_request' });
  const forNamespace = (action, extra = () => ({})) => (namespace, value) => {
    const own = namespaceOf(namespace);
    return own ? ask({ action, namespace: own, ...extra(value) }) : { ok: false, code: 'bad_request' };
  };
  return Object.freeze({
    list: () => ask({ action: 'list' }),
    approve: forId('approve'),
    delete: forId('delete'),
    clear: forNamespace('clear'),
    /** The notes were made by an earlier version; the owner keeps them for this one. */
    keep: forNamespace('keep', (sha256) => ({ definition_sha256: String(sha256 || '') })),
    /** The owner says a renamed specialist is the same one. */
    relink: (from, to) => (namespaceOf(from) && namespaceOf(to)
      ? ask({ action: 'relink', namespace: namespaceOf(from), target: namespaceOf(to) }) : { ok: false, code: 'bad_request' }),
    /** Everything a removed specialist kept: in its project, or everywhere for a personal one. */
    purge: (origin, id, projectId) => ask({ action: 'purge', origin, specialist_id: id, project_id: origin === 'project' ? projectId : '' }),
  });
}

module.exports = { createSpecialistMemoryClient };
