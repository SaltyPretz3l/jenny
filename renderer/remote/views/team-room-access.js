'use strict';

// What a Team room knows about the team it belongs to (audit R6, R8): whether this device may still write (read live from
// the team row the page keeps, so a team_state push reaches an open room), whether the team is still joined, and the
// words that name where a message goes (the placeholder, the line under the header and the direct-message notice).
const READ_ROLES = new Set(['reader', 'read_only', 'viewer']);

function teamRows(state) {
  const now = state.get();
  if (Array.isArray(now.teams)) return now.teams;
  return now.bootstrap && Array.isArray(now.bootstrap.teams_summary) ? now.bootstrap.teams_summary : null;
}

function teamRow(state, teamId) {
  const rows = teamRows(state);
  return (rows && rows.find((row) => row.team_id === teamId)) || null;
}

// A page that has not heard the team list yet cannot say the team is gone.
function teamAccessible(state, teamId) {
  const rows = teamRows(state);
  return rows === null || rows.some((row) => row.team_id === teamId);
}

function isReadRow(row) {
  return row.can_write === false || READ_ROLES.has(row.role);
}

// () => can this device write here now. A room handed over read-only for a reason the team row does not show (a project
// role) stays read-only; otherwise the live team row decides, so a downgrade and a return both reach the open room.
function createWriteAccess(state, teamId, canWriteParam) {
  const first = teamRow(state, teamId);
  const sticky = canWriteParam === false && !(first && isReadRow(first));
  return () => {
    if (sticky) return false;
    const row = teamRow(state, teamId);
    return row ? !isReadRow(row) : canWriteParam !== false;
  };
}

// Team, custom, project or project sub-channel; the list says which, and the id says it when a caller did not.
function channelKind(params) {
  if (params.channel_kind) return params.channel_kind;
  const id = String(params.channel_id || '');
  if (id === 'chan_team') return 'team';
  if (id.startsWith('chan_project_')) return 'project';
  if (id.startsWith('chan_psub_')) return 'project_sub';
  return 'channel';
}

function placeholderFor(params, jt) {
  if (params.kind === 'dm') return jt('remote.pwa.team.messageDm', 'Message {name}', { name: params.name || '' });
  if (params.kind === 'project') return jt('remote.pwa.team.messageProject', 'Message the project, or @Jenny');
  const kind = channelKind(params);
  if (kind === 'team') return jt('remote.pwa.team.messageTeamChannel', 'Message #team, or @Jenny');
  if (kind === 'project') return jt('remote.pwa.team.messageNamed', 'Message {name}, or @Jenny', { name: params.name || '' });
  return jt('remote.pwa.team.messageChannel', 'Message #{name}, or @Jenny', { name: params.name || '' });
}

// The line under the room's name: the team, and who a channel reaches. A project chat names itself and needs none.
function subLineFor(params, team, jt) {
  if (params.kind === 'project') return '';
  const name = (team && team.name) || jt('remote.pwa.team.team', 'Team');
  if (params.kind === 'dm') return name;
  const kind = channelKind(params);
  if (kind === 'team') return jt('remote.pwa.team.subEveryone', '{team} · everyone', { team: name });
  if (kind === 'project' || kind === 'project_sub') return jt('remote.pwa.team.subProject', '{team} · project members', { team: name });
  return name;
}

function dmHostNote(jt) {
  return jt('remote.pwa.team.dmHostReads', 'The team’s host can read direct messages.');
}

module.exports = {
  teamRow, teamAccessible, createWriteAccess, channelKind, placeholderFor, subLineFor, dmHostNote,
};
