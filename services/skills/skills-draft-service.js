'use strict';

/**
 * services/skills/skills-draft-service.js
 *
 * Main-process owner for Row 281 off-transcript chat-to-skill drafting.
 * Mirrors `services/project-recap-service.js`: desktop personal chats only,
 * fail-closed on hosted/Team hosts and when `save_skill` is off, enforces
 * Offline lockdown and Force local, supports cancellation via `cancelSignal`,
 * and never appends to chat history or logs clear-text chat/draft content.
 */

const { randomUUID } = require('node:crypto');
const { API_VERSION } = require('../backend/sidecar-client');
const { requestRuntimeInference } = require('../backend/backend-runtime-inference');
const {
  forceLocalBlocks,
  isLocalEngine,
  openAiCompatibleUrlFromService,
} = require('../backend/session-lockdown-gate');
const { liveTeamSelection } = require('../backend/team-engine-models');
const { redactSecretLikeText } = require('../backend/tool-loop-input-sanitization');
const { GENERAL_PROJECT_ID } = require('../projects/project-schema');
const { countSkillsInScopeDir } = require('./skills-authoring');
const { normalizeAllowedTools, slugifySkillCommand } = require('./skills-serializer');

const DRAFT_TIMEOUT_MS = 120_000;
const SCRIPTED_ENGINES = new Set(['mock', 'replay']);
const SIDECAR_ERROR_REASONS = new Set(['no_evidence', 'generation_failed', 'draft_invalid', 'cancelled']);
const MAX_MESSAGES = 24;
const MAX_MESSAGE_CHARS = 1_200;
const MAX_INFLIGHT = 6;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|glpat|github_pat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /((?:api[_-]?key|token|secret|password|passwd|authorization|auth)\s*[:=]\s*['"]?)[^\s'",;]{8,}/gi,
];

function isValidRequestId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(value.trim());
}

function scrubSecrets(text) {
  let out = redactSecretLikeText(String(text || ''));
  out = out.replace(SECRET_PATTERNS[0], '[REDACTED_PRIVATE_KEY]');
  out = out.replace(SECRET_PATTERNS[1], '[REDACTED_TOKEN]');
  out = out.replace(SECRET_PATTERNS[2], '[REDACTED_AWS_KEY]');
  out = out.replace(SECRET_PATTERNS[3], '[REDACTED_AUTH]');
  out = out.replace(SECRET_PATTERNS[4], '$1[REDACTED]');
  return out;
}

function extractSessionSnapshot(session) {
  const rawMessages = Array.isArray(session?.messages) ? session.messages : [];
  const messages = [];
  const tools = new Set();
  for (const row of rawMessages) {
    if (!row || typeof row !== 'object') continue;
    const toolName = String(row.tool_name || row.toolName || row.name || '').trim();
    if ((row.kind === 'tool_call' || row.role === 'tool') && toolName) {
      tools.add(toolName);
    }
    if (Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls) {
        const name = String(call?.name || call?.function?.name || '').trim();
        if (name) tools.add(name);
      }
    }
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    if (row.kind && row.kind !== 'chat') continue;
    const content = typeof row.content === 'string' ? row.content.trim() : '';
    if (!content) continue;
    const scrubbed = scrubSecrets(content);
    messages.push({
      role: row.role,
      content: scrubbed.length > MAX_MESSAGE_CHARS ? `${scrubbed.slice(0, MAX_MESSAGE_CHARS - 1)}…` : scrubbed,
    });
  }
  return {
    messages: messages.slice(-MAX_MESSAGES),
    toolsUsed: normalizeAllowedTools([...tools]),
  };
}

class SkillsDraftService {
  constructor({
    backendService,
    skillsService,
    requestInference = requestRuntimeInference,
    logger = () => {},
  } = {}) {
    this._backend = backendService || null;
    this._skills = skillsService || null;
    this._requestInference = requestInference;
    this._log = typeof logger === 'function' ? logger : () => {};
    this._inFlight = new Map();
    this._disposed = false;
  }

  isEnabled() {
    if (this._disposed || !this._backend || !this._skills) return false;
    if (this._backend.hostMode === 'server') return false;
    if (this._skills.featureEnabled !== true) return false;
    return this._backend.featureFlags?.save_skill !== false;
  }

  _routeInfo() {
    const svc = this._backend;
    const engineType = String(svc?.currentEngineType || '').trim().toLowerCase();
    const model = String(svc?.currentModel || '').trim();
    const modelLoaded = svc?.currentStatus?.model_loaded === true || Boolean(model);
    const openAiUrl = openAiCompatibleUrlFromService(svc);
    const local = Boolean(engineType) && isLocalEngine(engineType, openAiUrl, model);
    return { engineType, model, modelLoaded, local };
  }

  _draftAvailability(session, messageCount) {
    const svc = this._backend;
    if (messageCount === 0) return { available: false, reason: 'empty_chat' };
    const { engineType, model, modelLoaded, local } = this._routeInfo();
    if (SCRIPTED_ENGINES.has(engineType)) return { available: false, reason: 'scripted_engine' };
    if (!svc?.sidecarClient) return { available: false, reason: 'sidecar_not_ready' };
    const phase = typeof svc.sidecarManager?.getStatus === 'function'
      ? String(svc.sidecarManager.getStatus()?.phase || '').trim().toLowerCase()
      : 'ready';
    if (phase !== 'ready') return { available: false, reason: 'sidecar_not_ready' };
    if (svc.activeStreams && Number(svc.activeStreams.size) > 0) return { available: false, reason: 'chat_busy' };
    if (!modelLoaded) return { available: false, reason: 'no_model_loaded' };
    if (liveTeamSelection(svc)) return { available: false, reason: 'team_model_active' };
    if (forceLocalBlocks(svc, engineType, model)) return { available: false, reason: 'force_local_blocked' };
    if (session?.lockdown === true && !local) return { available: false, reason: 'chat_locked' };
    return { available: true, reason: null, model, engineType, isLocal: local };
  }

  _resolveScopeContext(session) {
    const settings = this._skills._getSettings();
    const userRoot = this._skills.getUserRoot();
    const userPriorCount = settings.userEnabled ? 0 : countSkillsInScopeDir(userRoot);
    let projectId = String(session?.project_id || '').trim();
    let projectName = '';
    let projectRoot = '';
    if (session && typeof this._backend.projectAuthority?.captureSession === 'function') {
      try {
        const auth = this._backend.projectAuthority.captureSession(session.id);
        if (auth?.project_id && auth.project_id !== GENERAL_PROJECT_ID && auth.root_path) {
          projectId = auth.project_id;
          projectRoot = auth.root_path;
        }
      } catch (_err) { /* General fallback */ }
    } else if (!session) {
      const wsRoot = this._skills._getToolsWorkspaceRoot();
      if (wsRoot) projectRoot = wsRoot;
    }
    if (projectId && typeof this._backend.projectService?.getProject === 'function') {
      try {
        projectName = String(this._backend.projectService.getProject(projectId)?.name || '').trim();
      } catch (_err) { /* optional */ }
    }
    const projectSkillsDir = projectRoot ? require('node:path').join(projectRoot, '.jenny', 'skills') : '';
    const projectPriorCount = settings.projectEnabled || !projectSkillsDir ? 0 : countSkillsInScopeDir(projectSkillsDir);
    return {
      user: {
        enabled: settings.userEnabled === true,
        path: userRoot,
        priorCount: userPriorCount,
      },
      project: {
        available: Boolean(projectRoot),
        enabled: settings.projectEnabled === true,
        projectId: projectRoot ? projectId : '',
        projectName: projectName || (projectRoot ? require('node:path').basename(projectRoot) : ''),
        path: projectSkillsDir,
        priorCount: projectPriorCount,
      },
    };
  }

  _loadPersonalSession(sessionId) {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId) return { ok: false, reason: 'invalid_session' };
    const session = this._backend.sessionStore?.getSession?.(cleanId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (session.session_type === 'plugin' || session.archived_at) return { ok: false, reason: 'unsupported_session' };
    return { ok: true, session };
  }

  prepareDraft({ sessionId = '' } = {}) {
    if (!this.isEnabled()) return { ok: false, reason: 'feature_disabled' };
    const cleanId = String(sessionId || '').trim();
    if (!cleanId) {
      return {
        ok: true,
        scopes: this._resolveScopeContext(null),
        draftAvailability: { available: false, reason: 'no_chat' },
        starter: { name: '', command: '', description: '', instructions: '', allowedTools: [], autoIndex: false },
      };
    }
    const loaded = this._loadPersonalSession(cleanId);
    if (!loaded.ok) return loaded;
    const { session } = loaded;
    const snapshot = extractSessionSnapshot(session);
    const title = String(session.title || 'Saved workflow').trim().slice(0, 80);
    return {
      ok: true,
      sessionId: cleanId,
      chatTitle: title,
      chatLocked: session.lockdown === true,
      scopes: this._resolveScopeContext(session),
      draftAvailability: this._draftAvailability(session, snapshot.messages.length),
      starter: {
        name: title,
        command: slugifySkillCommand(title) || 'saved-workflow',
        description: '',
        instructions: '',
        allowedTools: snapshot.toolsUsed,
        autoIndex: false,
      },
    };
  }

  async draftFromChat({ sessionId = '', requestId = '' } = {}) {
    if (this._disposed) return { ok: false, reason: 'cancelled' };
    if (!this.isEnabled()) return { ok: false, reason: 'feature_disabled' };
    const reqId = isValidRequestId(requestId) ? requestId.trim() : `skill_draft_${randomUUID()}`;
    if (this._inFlight.size >= MAX_INFLIGHT) return { ok: false, reason: 'too_many_requests' };
    if (this._inFlight.has(reqId)) return { ok: false, reason: 'request_in_flight' };

    const loaded = this._loadPersonalSession(sessionId);
    if (!loaded.ok) return loaded;
    const { session } = loaded;
    const snapshot = extractSessionSnapshot(session);
    const availability = this._draftAvailability(session, snapshot.messages.length);
    if (!availability.available) return { ok: false, reason: availability.reason };

    const controller = new AbortController();
    this._inFlight.set(reqId, controller);
    try {
      const scopes = this._resolveScopeContext(session);
      const packet = {
        chat_title: String(session.title || 'Chat').trim().slice(0, 120),
        project_name: scopes.project.projectName || '',
        messages: snapshot.messages,
        tools_used: snapshot.toolsUsed,
      };
      const result = await this._requestInference(this._backend, 'skills.draft_from_chat', {
        accept_version: API_VERSION,
        packet,
      }, {
        preemptible: true,
        cancelSignal: controller.signal,
        timeoutMs: DRAFT_TIMEOUT_MS,
        usageSessionId: String(session.id || ''),
      });
      if (controller.signal.aborted || this._disposed) return { ok: false, reason: 'cancelled' };
      const status = String(result?.status || '').trim();
      const rawDraft = status === 'ok' && result?.draft && typeof result.draft === 'object' ? result.draft : null;
      if (rawDraft && String(rawDraft.instructions || '').trim()) {
        const name = String(rawDraft.name || session.title || 'Saved Skill').trim().slice(0, 80);
        const command = slugifySkillCommand(rawDraft.command || name) || 'saved-skill';
        const description = String(rawDraft.description || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
        const instructions = String(rawDraft.instructions || '').replace(/\r\n/g, '\n').trim();
        const allowedTools = normalizeAllowedTools(rawDraft.allowed_tools || rawDraft.allowedTools || []);
        this._log('INFO', 'skills.draft_result', { status: 'ok', truncated: result?.truncated === true });
        return {
          ok: true,
          requestId: reqId,
          model: String(result?.model || availability.model || ''),
          engineType: availability.engineType,
          isLocal: availability.isLocal === true,
          truncated: result?.truncated === true,
          draft: {
            name,
            command,
            description,
            instructions,
            allowedTools,
            autoIndex: false,
          },
        };
      }
      const rawReason = String(result?.reason || '').trim();
      const reason = SIDECAR_ERROR_REASONS.has(rawReason) ? rawReason : 'generation_failed';
      this._log('WARN', 'skills.draft_result', { status: 'error', reason });
      return { ok: false, reason };
    } catch (error) {
      if (controller.signal.aborted || this._disposed || error?.reason === 'auxiliary_preempted') {
        return { ok: false, reason: 'cancelled' };
      }
      const reason = typeof error?.reason === 'string' && error.reason ? error.reason : 'request_failed';
      this._log('WARN', 'skills.draft_result', { status: 'error', reason });
      return { ok: false, reason };
    } finally {
      this._inFlight.delete(reqId);
    }
  }

  cancelDraft(requestId) {
    if (!this.isEnabled()) return { ok: false, reason: 'feature_disabled' };
    const reqId = isValidRequestId(requestId) ? requestId.trim() : '';
    if (!reqId) return { ok: false, reason: 'invalid_request_id' };
    const controller = this._inFlight.get(reqId);
    if (!controller) return { ok: true, cancelled: false };
    this._inFlight.delete(reqId);
    try { controller.abort(); } catch (_error) { /* best effort */ }
    return { ok: true, cancelled: true };
  }

  dispose() {
    this._disposed = true;
    for (const controller of this._inFlight.values()) {
      try { controller.abort(); } catch (_error) { /* best effort */ }
    }
    this._inFlight.clear();
  }
}

module.exports = {
  SkillsDraftService,
  extractSessionSnapshot,
  scrubSecrets,
};
