const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { t } = require('../../i18n-main');
const { resolveSkillsAuthority } = require('../../skills-project-scope');
const { SkillsDraftService } = require('../../skills/skills-draft-service');
const { registerKnowledgeIpcHandlers } = require('../knowledge-ipc-handlers');

// Guidance domain IPC: skills (one catalog per Workspace or per chat scope), the
// knowledge layer and the semantic catalog. The latter two stay unregistered
// while their feature flags are off.

// skills.getState(): the open Workspace's catalog (Settings). skills.getState
// ({ session_id?, project_id? }): one chat's catalog, its project scope read from
// the chat's canonical binding (a draft's project_id only before it persists).
function normalizeSkillsScopePayload(payload) {
  const valid = payload && typeof payload === 'object' && !Array.isArray(payload)
    && Object.keys(payload).every((key) => key === 'session_id' || key === 'project_id')
    && Object.values(payload).every((value) => typeof value === 'string' && value.length <= 256);
  if (!valid) throw new TypeError('Invalid skills scope.');
  return { sessionId: payload.session_id || '', projectId: payload.project_id || '' };
}

function optionalAuthority(projectAuthority, payload) {
  if (!payload || (!payload.session_id && !payload.project_id)) return undefined;
  return resolveSkillsAuthority(projectAuthority, {
    sessionId: typeof payload.session_id === 'string' ? payload.session_id : '',
    projectId: typeof payload.project_id === 'string' ? payload.project_id : '',
  });
}

function assertObjectPayload(payload, name) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError(`Invalid ${name} payload.`);
  }
  return payload;
}

function registerGuidanceIpcHandlers(
  ipcMainLike,
  skillService,
  { authorization = {}, projectAuthority = null, skillsDraftService = null, isHosted = false } = {},
) {
  const desktopOnly = () => {
    if (isHosted) return { ok: false, code: 'unavailable', message: t('main.skills.authoring.desktopOnly', 'Skill authoring is only available on Desktop Jenny.') };
    return null;
  };
  registerIpcInvokeHandlers(ipcMainLike, {
    'skills.getState': (_, payload) => (payload === undefined || payload === null
      ? skillService.getState()
      : skillService.getState({
        authority: resolveSkillsAuthority(projectAuthority, normalizeSkillsScopePayload(payload)),
      })),
    'skills.updateSettings': (_, patch) => skillService.updateSettings(patch),
    'skills.openScopeFolder': (_, scope) => skillService.openScopeFolder(scope),
    'skills.readForEdit': (_, raw) => {
      const blocked = desktopOnly();
      if (blocked) return blocked;
      const payload = assertObjectPayload(raw, 'skills.readForEdit');
      return skillService.readForEdit({
        id: payload.id,
        authority: optionalAuthority(projectAuthority, payload),
      });
    },
    'skills.save': (_, raw) => {
      const blocked = desktopOnly();
      if (blocked) return blocked;
      const payload = assertObjectPayload(raw, 'skills.save');
      return skillService.saveSkill({
        scope: payload.scope,
        authority: optionalAuthority(projectAuthority, payload),
        editingId: typeof payload.editingId === 'string' ? payload.editingId : '',
        expectedDigest: typeof payload.expectedDigest === 'string' ? payload.expectedDigest : '',
        draft: payload.draft,
      });
    },
    'skills.delete': (_, raw) => {
      const blocked = desktopOnly();
      if (blocked) return blocked;
      const payload = assertObjectPayload(raw, 'skills.delete');
      return skillService.deleteSkill({
        id: payload.id,
        authority: optionalAuthority(projectAuthority, payload),
      });
    },
    'skills.undoDelete': (_, raw) => {
      const blocked = desktopOnly();
      if (blocked) return blocked;
      const payload = assertObjectPayload(raw, 'skills.undoDelete');
      return skillService.undoDeleteSkill({ undoToken: payload.undoToken });
    },
    'skills.prepareDraft': (_, raw) => {
      const blocked = desktopOnly();
      if (blocked) return blocked;
      if (!skillsDraftService) return { ok: false, reason: 'unavailable' };
      const payload = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      return skillsDraftService.prepareDraft({ sessionId: payload.sessionId || payload.session_id || '' });
    },
    'skills.draftFromChat': (_, raw) => {
      const blocked = desktopOnly();
      if (blocked) return blocked;
      if (!skillsDraftService) return { ok: false, reason: 'unavailable' };
      const payload = assertObjectPayload(raw, 'skills.draftFromChat');
      return skillsDraftService.draftFromChat({
        sessionId: payload.sessionId || payload.session_id || '',
        requestId: payload.requestId || payload.request_id || '',
      });
    },
    'skills.cancelDraft': (_, raw) => {
      const blocked = desktopOnly();
      if (blocked) return blocked;
      if (!skillsDraftService) return { ok: false, reason: 'unavailable' };
      const requestId = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? (raw.requestId || raw.request_id || '') : '');
      return skillsDraftService.cancelDraft(requestId);
    },
  }, authorization);
}

function registerGuidanceKnowledgeIpcHandlers(ipcMain, {
  backendService,
  skillsService,
  knowledgeService,
  shellConfigService,
  dialog,
  getMainWindow,
  workspaceAuthorization,
}) {
  const skillsDraftService = backendService && skillsService
    ? new SkillsDraftService({ backendService, skillsService })
    : null;
  if (backendService && skillsDraftService) backendService.skillsDraftService = skillsDraftService;
  registerGuidanceIpcHandlers(
    ipcMain, skillsService, {
      authorization: workspaceAuthorization,
      projectAuthority: backendService?.projectAuthority || null,
      skillsDraftService,
      isHosted: backendService?.hostMode === 'server',
    }
  );
  registerKnowledgeIpcHandlers(ipcMain, knowledgeService, {
    enabled: true,
    dialog,
    getOwnerWindow: getMainWindow,
    projectAuthority: backendService?.projectAuthority || null,
    authorization: workspaceAuthorization,
  });
  require('../catalog-ipc-handlers').registerCatalogIpcHandlers(ipcMain, {
    enabled: backendService?.featureFlags?.semantic_catalog === true,
    getCatalogService: () => backendService?.semanticCatalogService || null,
    shellConfigService, dialog, getOwnerWindow: getMainWindow, authorization: workspaceAuthorization,
  });
}

module.exports = {
  normalizeSkillsScopePayload,
  registerGuidanceIpcHandlers,
  registerGuidanceKnowledgeIpcHandlers,
};
