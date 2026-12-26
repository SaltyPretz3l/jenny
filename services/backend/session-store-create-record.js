'use strict';

const crypto = require('crypto');
const { GENERAL_PROJECT_ID } = require('../projects/project-schema');
const { normalizeSessionStartDate, normalizeSessionWorktreePath } = require('./session-normalizers');
const { buildSessionPreferencesPatch } = require('./session-preferences-patch');
const { normalizeSpawnedFrom } = require('./session-coordination-records');
const {
  normalizeSessionType, normalizePluginSession, createOfficialImagePluginSession, normalizeHelperMeta,
} = require('./session-type');
const { normalizeSessionRole } = require('./primary-session');

const MAX_SEED_MESSAGES = 4096; // helper-continuation refuses a longer copy as `too_large` before it gets here
function seedOf(seed, helperMeta) {
  if (!(helperMeta?.attempt || helperMeta?.fork) || !seed || typeof seed !== 'object' || !Array.isArray(seed.messages)
    || seed.messages.length > MAX_SEED_MESSAGES) return null;
  const messageSeqCounter = seed.messages.reduce((max, row) => Math.max(max, Number.isInteger(row?.event_seq) ? row.event_seq + 1 : 0),
    seed.messages.length);
  return { messages: seed.messages, messageSeqCounter, compactionSnapshot: seed.compactionSnapshot || null };
}

function buildCreatedSession(sessionId, {
  title, preferences, sessionType, pluginSession, imageConfig, composerDraft, linkedTaskId, projectId,
  sessionIncarnation, spawnedFrom, sessionRole, helperMeta, seed, helperWorktreePath,
} = {}, { normalizeSession, clipTitle }) {
  if (sessionIncarnation !== undefined && (typeof sessionIncarnation !== 'string'
    || !/^inc_[0-9a-f]{32}$/.test(sessionIncarnation))) throw new TypeError('session_incarnation_invalid');
  const provenance = normalizeSpawnedFrom(spawnedFrom);
  if (spawnedFrom !== undefined && (!provenance || provenance.schema_version !== 1)) {
    throw new TypeError('spawned_from_invalid');
  }
  const createdAt = new Date().toISOString();
  const rawSessionType = String(sessionType || '').trim().toLowerCase();
  const normalizedType = normalizeSessionType(rawSessionType);
  const normalizedPluginSession = normalizedType === 'plugin'
    ? (normalizePluginSession(pluginSession)
      || (rawSessionType === 'image' ? createOfficialImagePluginSession(imageConfig) : null))
    : null;
  if (normalizedType === 'plugin' && !normalizedPluginSession) return null;
  // Row 257: a helper needs valid lineage; helperMeta on any other type is ignored.
  const normalizedHelperMeta = normalizedType === 'helper' ? normalizeHelperMeta(helperMeta) : null;
  if (normalizedType === 'helper' && !normalizedHelperMeta) return null;
  // Row 257 Wave 4: a worktree helper is born bound to the worktree the app issued it, and only it may name one.
  const worktreePath = normalizeSessionWorktreePath(helperWorktreePath);
  if ((normalizedHelperMeta?.write?.kind === 'worktree') !== Boolean(worktreePath)
    || (helperWorktreePath != null && !worktreePath)) return null;
  // Row 257 Wave 3: only a continuation attempt is born with history, the copy of the attempt it continues, in the
  // same write that creates it, and (Wave 6) a forked helper with its copy of the chat.
  const seeded = seed !== undefined ? seedOf(seed, normalizedHelperMeta) : null;
  if (seed !== undefined && !seeded) return null;
  // Row 69: a primary chat is born pinned; only the internal ensure path passes a role.
  const role = normalizedType === 'chat' ? normalizeSessionRole(sessionRole) : null;
  const session = normalizeSession(sessionId, {
    title: clipTitle(title),
    ...(normalizedType === 'chat' && !role && !provenance && (projectId || GENERAL_PROJECT_ID) === GENERAL_PROJECT_ID
      ? { general_scratch_enabled: true } : {}),
    project_id: projectId || GENERAL_PROJECT_ID,
    session_type: normalizedType,
    plugin_session: normalizedPluginSession,
    ...(normalizedHelperMeta ? { helper_meta: normalizedHelperMeta } : {}),
    ...(worktreePath ? { worktree_path: worktreePath } : {}),
    session_start_date: normalizeSessionStartDate(preferences && preferences.session_start_date, createdAt),
    ...buildSessionPreferencesPatch(preferences),
    created_at: createdAt,
    updated_at: createdAt,
    session_incarnation: sessionIncarnation ?? `inc_${crypto.randomUUID().replace(/-/g, '')}`,
    ...(provenance ? { spawned_from: provenance } : {}),
    ...(composerDraft ? { composer_draft: composerDraft } : {}),
    ...(linkedTaskId ? { linked_task_id: linkedTaskId } : {}),
    ...(role ? { session_role: role, pinned: true } : {}),
    messages: seeded ? seeded.messages : [],
    ...(seeded ? { message_seq_counter: seeded.messageSeqCounter } : {}),
    ...(seeded?.compactionSnapshot ? { compaction_snapshot: seeded.compactionSnapshot } : {}),
  });
  if (provenance) session.session_mail.reporting_enabled = true;
  return session;
}

module.exports = { MAX_SEED_MESSAGES, buildCreatedSession };
