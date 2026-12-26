'use strict';

// Every saved permission rule, for a phone with Full control to read and take away (row 277, G17). Five stores keep them
// (always-allows, file access, one project's tool rules, and the Jenny chat's own rules and launch permissions); here
// they are one list of plain rows. Nothing is made or widened: rules for a project are still made only in the PC's
// Settings, and what was left out of a readable folder is only read here, since taking that away gives a file away. `loosens` says that removing this one makes Jenny less careful.
const { remoteError } = require('./remote-errors');
const { cleanText, word } = require('./remote-snapshot-projector');

const ROWS_MAX = 500;
const SUBJECT_MAX = 1024;
// The tool stores say auto, the Jenny chat's rules say allow.
const EFFECTS = Object.freeze({
  auto: 'allow', allow: 'allow', ask: 'ask', deny: 'deny',
});
// A rule of the Jenny chat that is about less than everything, where its name may not say so.
const REACH = Object.freeze({ chat: 'one_chat', project: 'one_project', linked_children: 'started_chats' });
const effectOf = (value) => EFFECTS[value] || 'ask';

// What a rule is about: its command, path or tool, whole enough to be told from its neighbour.
function subjectOf(match = {}, toolName = '') {
  const said = match.command_exact || match.command_prefix || match.path_prefix || '';
  return { subject: cleanText(said || toolName, SUBJECT_MAX), tool: cleanText(match.tool_id || toolName, 128), any_ending: Boolean(match.command_prefix) };
}

function createRemoteRulesAdapter({ backendService, sessionAccess } = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the rules adapter needs the backend and session access');
  const store = () => backendService.toolPermissionStore || null;

  function projects() {
    try { return backendService.projectService?.list?.() || []; } catch { return []; }
  }

  // Without blocking: one project may be on a disk that sleeps.
  async function authorityOf(project) {
    try { return await backendService.projectAuthority.captureProjectRecordAsync(project); } catch { return null; }
  }

  const base = (kind, id, effect, fields = {}) => ({
    kind, id: String(id), project_id: '', project: '', reach: '', effect, subject: '', tool: '', any_ending: false, state: 'ok',
    loosens: effect !== 'allow', ...fields,
  });

  function savedRows(names) {
    const saved = store()?.listStoredDecisions?.();
    if (!saved) return [];
    const named = (id) => ({ project_id: String(id || ''), project: cleanText(names.get(id) || '', 120) });
    return [
      ...Object.entries(saved.policies || {}).map(([tool, decision]) => base('policy', tool, effectOf(decision), subjectOf({}, tool))),
      ...(saved.rules || []).map((rule) => base('rule', rule.id, effectOf(rule.decision), subjectOf(rule.match))),
      ...(saved.scoped_grants || []).map((grant) => base('grant', grant.id, 'allow', {
        ...subjectOf({ path_prefix: grant.path_prefix, ...(grant.match || {}) }, grant.tool_name), ...named(grant.authority?.project_id),
      })),
    ];
  }

  async function fileRows(authority, name) {
    const files = store()?.fileAccessRules;
    if (!files || !authority?.root_id) return [];
    let rules;
    try { rules = await files.listAsync(authority.project_id, { rootPaths: [authority.root_path], rootId: authority.root_id }); } catch { return []; }
    return rules.flatMap((rule) => {
      const where = { project_id: authority.project_id, project: name };
      return [
        base('file', rule.id, 'allow', { ...where, subject: cleanText(rule.path, SUBJECT_MAX), tool: word(rule.kind), state: word(rule.status) || 'ok' }),
        // Left out of a folder that may be read: taking it away lets Jenny read it.
        ...(rule.exclusions || []).map((item) => base('file_exclusion', item.id, 'deny', {
          ...where, subject: cleanText(item.path || item.name, SUBJECT_MAX), tool: word(item.kind),
        })),
      ];
    });
  }

  function projectToolRows(authority, name) {
    let rules;
    try { rules = store()?.projectToolRules?.list?.(authority) || []; } catch { return []; }
    return rules.map((rule) => base('project_tool', rule.id, effectOf(rule.decision), {
      project_id: authority.project_id, project: name, subject: cleanText(rule.command || rule.tool, SUBJECT_MAX),
      tool: cleanText(rule.kind === 'command' ? 'run_command' : rule.tool, 128), any_ending: rule.kind === 'command' && rule.decision !== 'auto',
      state: word(rule.status) || 'ok',
    }));
  }

  // Who a rule of the Jenny chat is about; a chat phones may not see is not named.
  function targetName(target, names) {
    if (target?.kind === 'project') return names.get(target.id) || '';
    if (!target?.id || !sessionAccess.isVisible(target.id)) return '';
    try { return sessionAccess.requireVisible(target.id).title || ''; } catch { return ''; }
  }

  // The Jenny chat's own rules, or null while phones may not see that chat: then none is listed and none is removed.
  function jennyState() {
    let state;
    try { state = backendService.primaryChatControls?.getState?.(); } catch { return null; }
    return state?.ok === true && sessionAccess.isVisible(state.session_id) ? state : null;
  }

  function jennyRows(names) {
    const state = jennyState();
    if (!state) return [];
    return [
      ...state.rules.filter((rule) => !rule.revoked_at).map((rule) => base('jenny_rule', rule.rule_id, effectOf(rule.effect), {
        subject: word(rule.action), project: cleanText(targetName(rule.target, names), 120), reach: REACH[rule.target?.kind] || '',
      })),
      ...state.permissions.filter((entry) => !entry.revoked_at).map((entry) => base('jenny_launch', entry.permission_id, 'allow', {
        subject: 'start_chats', project_id: entry.project_id === '*' ? '' : String(entry.project_id || ''), project: cleanText(entry.project?.name || '', 120),
      })),
    ];
  }

  async function list() {
    const known = projects();
    const names = new Map(known.map((project) => [project.id, String(project.name || '')]));
    const rows = [...savedRows(names), ...jennyRows(names)];
    for (const project of known) {
      const authority = await authorityOf(project);
      if (!authority) continue;
      const name = cleanText(project.name, 120);
      rows.push(...await fileRows(authority, name), ...projectToolRows(authority, name));
      if (rows.length > ROWS_MAX) break;
    }
    return { rules: rows.slice(0, ROWS_MAX), truncated: rows.length > ROWS_MAX };
  }

  // The running engine holds the always-allows it was started with.
  function applyNow() {
    void Promise.resolve().then(() => backendService.refreshManagedConfig?.('tool_permission_updated')).catch(() => null);
  }

  const REMOVERS = {
    policy: ({ id }) => { const { cleared } = store().clearPolicy(id); applyNow(); return cleared; },
    rule: ({ id }) => { const { removed } = store().removeRule(id); applyNow(); return removed; },
    file: ({ id }) => { const files = store().fileAccessRules; files.remove({ id, expectedRevision: files.revision }); return true; },
    project_tool: ({ id, project_id: projectId }) => {
      const rules = store().projectToolRules;
      rules.remove({ projectId, id, expectedRevision: rules.revision });
      return true;
    },
    jenny_rule: ({ id }) => jennyState() !== null && backendService.primaryChatControls.revokeActionRule({ rule_id: id })?.ok === true,
    jenny_launch: ({ id }) => jennyState() !== null && backendService.primaryChatControls.revokeLaunch({ permission_id: id })?.ok === true,
  };
  REMOVERS.grant = REMOVERS.rule;

  function remove(_actor, params) {
    if (!Object.hasOwn(REMOVERS, params.kind)) throw remoteError('desktop_only');
    let gone;
    try {
      gone = REMOVERS[params.kind](params);
    } catch (err) {
      if (err?.code === 'not_found' || err?.code === 'permission_rule_id_invalid') throw remoteError('not_found');
      throw remoteError('invalid_request', 'rule_not_removed');
    }
    if (!gone) throw remoteError('not_found');
    return { removed: true };
  }

  return Object.freeze({ handlers: Object.freeze({ 'rules.list': list, 'rules.remove': remove }) });
}

module.exports = { createRemoteRulesAdapter };
