'use strict';

// Running a team from a phone with Full control (row 277, G22 and G23): members and invites, projects and who is in
// them, their chats, the "Always allowed" rules, and a reaction in a Project Chat. The host decides each one by the
// owner's own role there. An invite is a key, shown once to whoever makes it, so making one stays on the PC.
const { remoteError } = require('./remote-errors');
const { ids, isRecord, list, count, line, token, TEAM_ROLES, PROJECT_ROLES } = require('./remote-team-projection');

const REACTION_MAX = 32;

function createRemoteTeamAdmin({ door }) {
  const { callFull, op, assertMayWrite, forget, forgetSlot, identityOf, namesOf, projectsOf } = door;
  const inTeam = (params, more = {}) => ({ team_id: params.team_id, ...more });
  const inProject = (params, more = {}) => ({ team_id: params.team_id, project_id: params.project_id, ...more });
  const inChat = (params, more = {}) => inProject(params, { session_id: params.session_id, ...more });
  const nameIn = (names, id) => names.get(id) || '';

  /* ---- members and invites ---- */

  async function memberRows(teamId) {
    const me = (await identityOf(teamId))?.member_id || '';
    return list((await callFull('members', { team_id: teamId })).members, 64).map((row) => {
      const id = isRecord(row) ? ids.member(row.member_id) : '';
      return id ? { member_id: id, name: line(row.display_name, 80), role: TEAM_ROLES.has(row.role) ? row.role : '', state: token(row.state), me: id === me } : null;
    }).filter(Boolean);
  }

  async function members(_actor, params) {
    const owner = (await identityOf(params.team_id))?.role === 'owner';
    const rows = await memberRows(params.team_id);
    const invites = owner ? list((await callFull('inviteList', inTeam(params))).invites, 64) : [];
    return {
      can_manage: owner,
      members: rows.filter((row) => row.state !== 'revoked'),
      invites: invites.filter((row) => isRecord(row) && row.kind === 'new_member').map((row) => ({
        invite_id: line(row.invite_id, 80), role: TEAM_ROLES.has(row.role) ? row.role : '', created_at: count(row.created_at), expires_at: count(row.expires_at),
      })),
    };
  }

  // Each change is answered with the list as it is now.
  const changed = (method, valueOf) => async (actor, params) => {
    await callFull(method, inTeam(params, valueOf(params)));
    forget('overview', params.team_id);
    return members(actor, params);
  };

  /* ---- projects ---- */

  async function projectCreate(_actor, params) {
    assertMayWrite(params.team_id, '');
    const answer = await callFull('projectCreate', inTeam(params, { name: params.name }));
    forget('projects', params.team_id);
    return { project_id: ids.project(answer.project_id) };
  }

  const project = (method, valueOf = () => ({})) => async (_actor, params) => {
    await callFull(method, inProject(params, valueOf(params)));
    forget('projects', params.team_id);
    return { done: true };
  };

  async function projectMembers(_actor, params) {
    const [answer, everyone] = await Promise.all([callFull('projectMembers', inProject(params)), memberRows(params.team_id)]);
    const roles = new Map(list(answer.members, 64).filter(isRecord).map((row) => [ids.member(row.member_id), PROJECT_ROLES.has(row.role) ? row.role : '']));
    const active = everyone.filter((row) => row.state === 'active' || roles.has(row.member_id));
    return { members: active.map((row) => ({ member_id: row.member_id, name: row.name, me: row.me, read_only: row.role === 'read_only', role: roles.get(row.member_id) || 'none' })) };
  }

  async function projectMemberSet(actor, params) {
    const now = (await projectMembers(actor, params)).members.find((row) => row.member_id === params.member_id);
    if (!now) throw remoteError('not_found');
    if (params.role === 'none') {
      if (now.role !== 'none') await callFull('projectRemoveMember', inProject(params, { member_id: params.member_id }));
    } else if (now.role !== params.role) {
      await callFull(now.role === 'none' ? 'projectAddMember' : 'projectSetMember', inProject(params, { member_id: params.member_id, role: params.role }));
    }
    forget('projects', params.team_id);
    return projectMembers(actor, params);
  }

  /* ---- the chats of a project ---- */

  async function chatCreate(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    const answer = await callFull('conversationCreate', inProject(params, { title: params.title }));
    forget('projects', params.team_id);
    return { session_id: ids.session(answer.session?.session_id) };
  }

  // The host decides by the project a chat is in, so the one that is named has to be that one.
  async function requireChat(params) {
    const { conversations } = await projectsOf(params.team_id, true);
    if (!conversations.some((row) => row.session_id === params.session_id && row.project_id === params.project_id)) throw remoteError('not_found', 'chat');
  }

  async function chatRename(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    await requireChat(params);
    await callFull('conversationRename', inTeam(params, { session_id: params.session_id, title: params.title }));
    forget('projects', params.team_id);
    return { done: true };
  }

  async function chatDelete(_actor, params) {
    await requireChat(params);
    await callFull('conversationDelete', inTeam(params, { session_id: params.session_id }));
    forgetSlot(params.team_id, params.session_id);
    forget('projects', params.team_id);
    return { done: true };
  }

  async function messageReact(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    await callFull('conversationMessageReact', inChat(params, { message_id: params.message_id, key: params.emoji.slice(0, REACTION_MAX), on: params.on }));
    return { done: true };
  }

  /* ---- the "Always allowed" rules ---- */

  async function rules(_actor, params) {
    const answer = await callFull('projectRules', inProject(params));
    const names = await namesOf(params.team_id);
    const folder = (value) => (typeof value === 'string' ? line(value, 255) : '');
    return {
      paused: token(answer.paused),
      rules: list(answer.rules, 64).filter(isRecord).map((row) => ({
        rule: count(row.rule_seq), tool: line(row.tool_name, 64), folder: folder(row.folder), set_by: nameIn(names, row.set_by),
        uses: count(row.use_count), last_used_at: count(row.last_used_at),
        // A rule from a restored team waits for an admin before it counts.
        waiting: row.confirmed_at === null,
      })),
      requests: list(answer.requests, 64).filter((row) => isRecord(row) && row.state === 'open').map((row) => ({
        request: count(row.request_seq), tool: line(row.tool_name, 64), asked_by: nameIn(names, row.asker_member_id), asked_at: count(row.asked_at),
      })),
    };
  }

  const rule = (method, valueOf) => async (actor, params) => {
    await callFull(method, inProject(params, valueOf(params)));
    return rules(actor, params);
  };

  function answerOf(params) {
    if (params.allow && params.reason !== undefined) throw remoteError('invalid_request', 'bad_params');
    if (!params.allow && params.reason === undefined) throw remoteError('invalid_request', 'reason_required');
    return { request_seq: params.request, ...(params.allow ? { outcome: 'allow' } : { outcome: 'decline', reason: params.reason }) };
  }

  return Object.freeze({
    'team.members.list': op(members),
    'team.member.admit': op(changed('memberAdmit', (params) => ({ member_id: params.member_id }))),
    'team.member.set_role': op(changed('memberSetRole', (params) => ({ member_id: params.member_id, role: params.role }))),
    'team.member.remove': op(changed('memberRevoke', (params) => ({ member_id: params.member_id }))),
    'team.invite.cancel': op(changed('inviteRevoke', (params) => ({ invite_id: params.invite_id }))),
    'team.project.create': op(projectCreate),
    'team.project.rename': op(project('projectRename', (params) => ({ name: params.name }))),
    'team.project.delete': op(project('projectDelete')),
    'team.project.members': op(projectMembers),
    'team.project.member_set': op(projectMemberSet),
    'team.project.conversation.create': op(chatCreate),
    'team.project.conversation.rename': op(chatRename),
    'team.project.conversation.delete': op(chatDelete),
    'team.project.message.react': op(messageReact),
    'team.project.rules.list': op(rules),
    'team.project.rules.add': op(rule('projectRuleAdd', (params) => ({ tool_name: params.tool, folder: params.folder }))),
    'team.project.rules.remove': op(rule('projectRuleRemove', (params) => ({ rule_seq: params.rule }))),
    'team.project.rules.answer': op(rule('projectRuleAnswer', answerOf)),
  });
}

module.exports = { createRemoteTeamAdmin };
