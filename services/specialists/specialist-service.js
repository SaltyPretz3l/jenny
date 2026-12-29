'use strict';

// Row 257 Wave 5 (D9, D10): specialists at launch and while they run. The registry says which definition is approved;
// this turns it into the one record a helper's own request carries (`runtimeHelperSpecialist`), re-checks it right
// before the helper's work becomes durable, and answers for every call the helper makes whether it still may.
// The record is app-issued: nothing in it comes from a model or a renderer except the name that was picked.

const path = require('node:path');
const { resolveSessionToolDenyList } = require('../backend/backend-service-utils');
const { readMemorySettings } = require('../backend/backend-memory');
const { isSessionOfflineLockdownActive, isToolAvailableDuringSessionLockdown } = require('../backend/session-lockdown-gate');
const { turnRootsEnabled } = require('../session-runtime/helper-root');
const { forkEnabled } = require('../session-runtime/context-fork');
const { peerMessagesEnabled, reachedByPeer } = require('../session-runtime/helper-peers');
const { AGENTS_DIR } = require('./specialist-files');
const { createSpecialistRegistry } = require('./specialist-registry');
const { skillCallAllowed, specialistAccess } = require('./specialist-policy');

const PREFIX = 'runtime_child_specialist_';
// Why a specialist did not start, in the app's own words (never text from a definition).
const SPECIALIST_MESSAGES = Object.freeze({
  [`${PREFIX}disabled`]: 'Specialists are turned off here.',
  [`${PREFIX}not_found`]: 'No specialist of this project has that name.',
  [`${PREFIX}not_approved`]: 'The owner has not approved that specialist.',
  [`${PREFIX}changed`]: 'That specialist changed since the owner approved it. The owner must review it in Settings > Extensions > Specialists.',
  [`${PREFIX}off`]: 'The owner turned that specialist off.',
  [`${PREFIX}unusable`]: 'That specialist\'s file cannot be used.',
  [`${PREFIX}read_only`]: 'That specialist only reads. Start it without write mode.',
  [`${PREFIX}copy`]: 'That specialist starts with a copy of the chat, which is not available here.',
  [`${PREFIX}nested`]: 'An older Jenny let another helper start this one. Start it again from the chat.',
  [`${PREFIX}no_tools`]: 'Nothing that specialist asks for is available in this chat.',
});
const MAX_OFFERED = 16;
const MAX_OFFERED_CHARS = 160;

function fail(code) {
  throw Object.assign(new Error(`${PREFIX}${code}`), { code: `${PREFIX}${code}` });
}

function createSpecialistService({ service, registry }) {
  const enabled = () => turnRootsEnabled(service) && service.featureFlags?.subagent_specialists === true;
  const summaryOf = (id) => { try { return service.sessionStore.getSessionSummary(id); } catch (_error) { return null; } };

  function skillsFor(authority) {
    try {
      const state = service.skillsService?.getState?.({ authority });
      return (state?.featureEnabled ? state.scopes : []).flatMap((scope) => scope.entries
        .map((entry) => ({ id: entry.id, enabled: scope.enabled && !scope.blocked && entry.enabled })));
    } catch (_error) { return []; }
  }
  function serversFor() {
    try {
      const running = new Set((service.mcpDiscoveryService?.getSidecarConfig?.()?.mcp_servers || []).map((row) => row.name));
      return (service.mcpDiscoveryService?.getState?.()?.servers || []).filter((row) => row.builtin !== true)
        .map((row) => ({ name: row.name, enabled: running.has(row.name) }));
    } catch (_error) { return []; }
  }
  const lockedDown = (session) => isSessionOfflineLockdownActive(service.featureFlags, session);

  // Where this specialist keeps notes for this chat, or null when it keeps none. A project's own specialist never
  // gets a memory that spans projects.
  function memoryFor({ definition, origin, id, sha256 }, projectId, chat, route) {
    const settings = readMemorySettings(service);
    if (!definition.memoryScope || lockedDown(chat) || !settings.useInChats) return null;
    const scope = origin === 'project' && definition.memoryScope === 'user' ? 'project' : definition.memoryScope;
    if (scope !== 'user' && !projectId) return null;
    return { origin, specialist_id: id, project_id: scope === 'user' ? '' : projectId, scope, definition_sha256: sha256,
      resource_class: route.resource_class, capture: captureIn(settings, chat) };
  }
  function captureIn(settings, chat) {
    if (settings.pauseSaving || chat?.context_preferences?.memory_opt_out === true) return 'off';
    return settings.askBeforeSaving || service.configService?.getChatUiState?.()?.specialistMemoryReview === true ? 'ask' : 'auto';
  }

  /** What a definition gets in this chat now: the launch, the Settings page and the launcher show the same answer. */
  function accessIn({ definition, authority, preferences, writes = false, memory = false }) {
    return specialistAccess({ definition, writes, preferences, memory, peers: peerMessagesEnabled(service), toolsStatus: service.currentStatus?.tools_status,
      servers: definition.mcpServers?.length ? serversFor() : [], skills: definition.skills?.length ? skillsFor(authority) : [] });
  }

  /**
   * The record for a helper of `parent` (the context its chat's turn runs under). The file is read here, once: the
   * digest that is checked and the text that is used are of the same bytes. `options`: the model and effort the
   * definition asks for, where the caller picked none. Throws a coded refusal.
   */
  function issue({ pick, parent, chatId, writes = false }) {
    if (!enabled()) fail('disabled');
    const projectId = parent.authority?.project_id || '';
    const found = registry.resolve(pick, projectId);
    if (!found.ok) fail(found.code);
    const { definition } = found;
    if (writes && definition.mode === 'read') fail('read_only');
    if (definition.context === 'fork' && !forkEnabled(service)) fail('copy');
    const memory = memoryFor(found, projectId, summaryOf(chatId), parent.route);
    const access = accessIn({ definition, authority: parent.authority, preferences: parent.request.toolPreferences, writes,
      memory: Boolean(memory) });
    if (!access.tools.length) fail('no_tools');
    const record = { schema_version: 1, ref: found.ref, name: definition.name, sha256: found.sha256, project_id: projectId,
      chat_id: chatId, instructions: definition.instructions, tools: access.tools, skills: access.skills,
      hidden_skills: access.hiddenSkills, max_turns: definition.maxTurns || null,
      memory: access.tools.includes('memory') ? memory : null,
      // Wave 6: its hooks as approved, with the hash of every script they list. The app runs them; the sidecar is told nothing.
      ...(definition.hooks.length ? { hooks: { list: definition.hooks, files: found.hookFiles || {} } } : {}) };
    return { record, options: defaults(definition, parent) };
  }

  /** Whether the specialist a helper is to run as starts with a copy of the chat (Wave 6). */
  function asksForCopy(pick, projectId) {
    const found = enabled() ? registry.resolve(pick, projectId || '') : null;
    return found?.ok === true && found.definition.context === 'fork';
  }

  /** The last look before the helper's work is written: the same file, still approved, still on. */
  function recheck(record) {
    if (!record) return;
    if (!enabled()) fail('disabled');
    const now = registry.resolve(record.ref, record.project_id);
    if (!now.ok) fail(now.code);
    if (now.sha256 !== record.sha256) fail('changed');
  }

  // A model is used only when this chat's own provider offers it: a specialist never moves work to another provider,
  // and a local chat keeps its loaded model.
  function defaults({ model, effort }, parent) {
    const offered = () => {
      const catalogs = require('../feature-settings-service').buildSubagentModelCatalogs(service);
      return Object.values(catalogs).some((row) => row.models.some((entry) => entry.id === model && entry.available)
        && row.models.some((entry) => entry.id === parent.request.runtimePreferredModel));
    };
    const usable = model && model !== parent.request.runtimePreferredModel && parent.route.resource_class !== 'local' && offered();
    return { ...(usable ? { model } : {}), ...(effort ? { effort } : {}) };
  }

  /**
   * The check on every call of a helper that runs as a specialist: '' when it may, else the reason. The static tool
   * list is already in the request's preferences; this is what the owner can change while the helper runs.
   */
  function gateFor(record) {
    return (toolName, args) => {
      if (!enabled() || !registry.isOn(record.ref, record.project_id)) return 'The owner turned this specialist off. Finish with what you have.';
      const chat = summaryOf(record.chat_id);
      if (!chat) return 'The chat this specialist works for is gone.';
      if (!isToolAvailableDuringSessionLockdown(toolName, lockedDown(chat))
        || resolveSessionToolDenyList(chat, service.currentStatus?.tools_status).includes(toolName)) {
        return 'The chat this specialist works for no longer has this tool.';
      }
      if (toolName === 'load_skill' && !skillCallAllowed(args, record.skills || [], skillsFor(authorityFor(record.project_id)))) {
        return 'This specialist may not use that skill. Use one of the skills it was given.';
      }
      return toolName === 'memory' ? noteRefusal(record, chat, args) : '';
    };
  }
  // The memory settings may have changed since it started; what it was told about saving must still hold.
  function noteRefusal(record, chat, args) {
    const settings = readMemorySettings(service);
    const reads = ['recall', 'list'].includes(args?.action);
    if (record.memory && !lockedDown(chat) && settings.useInChats && (reads || captureIn(settings, chat) === record.memory.capture)) return '';
    return 'The owner changed the chat or memory settings, so your notes cannot be used that way in this run.';
  }
  function authorityFor(projectId) {
    try { return projectId ? service.projectAuthority.captureProject(projectId) : { project_id: '', root_path: '' }; }
    catch (_error) { return { project_id: '', root_path: '' }; }
  }

  /** The approved specialists Jenny may pick from in this project: names and short descriptions, never instructions.
   * The model and effort a definition asks for go along: the sidecar holds them to the owner's helper settings. */
  function offered(projectId, preferences = null) {
    if (!enabled() || !delegates(preferences)) return [];
    const { project, personal, builtin } = registry.list(projectId || '', { quick: true });
    return [...project.rows, ...personal.rows, ...builtin.rows].filter((row) => row.applies
      && !(row.definition.context === 'fork' && !forkEnabled(service))).slice(0, MAX_OFFERED)
      .map((row) => ({ name: row.id, mode: row.definition.mode === 'write' ? 'write' : 'read',
        model: row.definition.model, effort: row.definition.effort,
        description: Array.from(row.definition.description).slice(0, MAX_OFFERED_CHARS).join('') }));
  }

  /** The skills and MCP servers a definition can name in this project, for the editor. */
  const choices = (authority) => ({ skills: skillsFor(authority).filter((row) => row.enabled).map((row) => row.id),
    servers: serversFor().map((row) => ({ name: row.name, on: row.enabled })) });

  return Object.freeze({ accessIn, asksForCopy, authorityFor, choices, enabled, gateFor, issue, offered, recheck, registry });
}

/**
 * The one specialists owner of the desktop app. Personal files live in Jenny's profile folder; approvals live in the
 * project trust store. `service.discardFile` (the recycle bin) is set by the desktop shell; without it nothing is deleted.
 */
function attachSpecialists(service, { userDataPath }) {
  const registry = createSpecialistRegistry({
    getTrust: () => service.workspaceToolchain?.projectTrust?.() || null,
    personalFolder: () => path.join(userDataPath, AGENTS_DIR),
    projectOf: (projectId) => service.projectAuthority.captureProject(projectId),
    discardFile: (target) => {
      if (typeof service.discardFile !== 'function') throw Object.assign(new Error('unavailable'), { code: 'unavailable' });
      return service.discardFile(target);
    },
    logger: (level, event, fields) => service._emitServiceLog?.(level, event, fields),
  });
  return createSpecialistService({ service, registry });
}

// JB-348: for one day helpers could start helpers, held to the tools of the specialist above them. Nothing checks that
// any more, so such a helper that was saved while it waited does not go on.
function assertNotNested(request) {
  if (request?.runtimeHelperAncestors || request?.runtimeHelperToolLimit) fail('nested');
}

/** Refuses to start a queued helper whose specialist the owner has turned off since it was launched. */
function assertSpecialistOn(service, record) {
  if (!record) return;
  if (!service.specialists?.enabled()) fail('disabled');
  if (!service.specialists.registry.isOn(record.ref, record.project_id)) fail('off');
}

// Every helper may read its own cut-off output (the same line in helper_request_context.py).
const OUTPUT_TOOL = 'recall_tool_output';
const unavailable = () => 'Specialists are unavailable.';
// Wave 6: what another helper wrote never becomes a note, so once its words may have reached a run nothing more is saved.
const peerNoteGate = (service, sessionId) => (toolName, args) => {
  if (toolName !== 'memory' || ['recall', 'list'].includes(args?.action)) return '';
  let reached = true;
  try { reached = reachedByPeer(service, sessionId); } catch (_error) { /* unreadable: nothing is saved */ }
  return reached ? 'A message from another helper reached this run, so nothing more can be saved in your notes. Put it in your answer.' : '';
};
/** The gate for a helper's request, from its specialist. A record with no live service behind it may call nothing; no record, no gate. */
function helperGate(service, request) {
  const own = request?.runtimeHelperSpecialist;
  if (!own) return null;
  const gate = service.specialists?.gateFor?.(own) || unavailable;
  const notes = peerNoteGate(service, request.sessionId);
  return (toolName, args) => gate(toolName, args) || notes(toolName, args);
}

/** Whether these tool preferences leave `delegate` on: a chat with helpers turned off is told of no specialist. */
const delegates = (preferences) => !preferences?.disabled_tools?.includes('delegate')
  && (!preferences?.enabled_tools?.length || preferences.enabled_tools.includes('delegate'));

/**
 * The hooks of the specialist a helper runs as (Wave 6), as a list of none or one. Only for the call's own request.
 * @returns {{ label: string, root: string, projectRoot: string, hooks: object[], files: object }[]}
 */
function specialistHooks(service, request, projectRoot) {
  const own = request?.runtimeHelperSpecialist;
  return own?.hooks?.list.length ? [{ label: own.ref.slice(own.ref.indexOf('.') + 1),
    root: service.specialists?.registry.hooksRoot(own.ref, own.project_id) || '', projectRoot, hooks: own.hooks.list, files: own.hooks.files }] : [];
}

/**
 * The request's tool preferences with its specialist's list on top: names only ever leave. `opened`: what
 * row 286 gives a built-in one (helper-web.js, helper-commands.js), which its stored list does not name.
 */
function narrowSpecialistPreferences(preferences, record, opened = []) {
  return record ? { ...preferences, enabled_tools: [...record.tools, OUTPUT_TOOL, ...opened] } : preferences;
}

module.exports = { SPECIALIST_MESSAGES, assertNotNested, assertSpecialistOn, attachSpecialists, helperGate,
  narrowSpecialistPreferences, specialistHooks };
