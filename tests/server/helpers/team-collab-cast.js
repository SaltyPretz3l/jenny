'use strict';

// The shared multi-member team cast for rows 223 and 145 (team collaboration and shared execution). Every phase's
// authorization tests run these same ten personas over the same two projects, so a verdict means the same thing in
// every file. It is a team directory fixture (team-directory-fixture.js) with extra members, an authorizer over it and
// small helpers; nothing here changes production code.
//
// Personas (member id in brackets) and what each is for:
// - owner [member_owner]: the team owner, admin of project_alpha. The owner-only rows, and the owner's no-row
//   behaviour in project_beta and the deleting project.
// - admin [member_admin]: an ordinary member who is admin of project_alpha. Admin-only rows (settings, brain admin,
//   dependency prepare, runner presets) pass for this persona without being the owner.
// - writer [member_a]: writer of project_alpha. The ordinary author of messages, decisions and edits.
// - writer2 [member_b]: a second writer of project_alpha. Second Eyes review (a writer other than the author) and
//   any two-person rule.
// - reader [member_reader]: a full member who is only a reader of project_alpha. Refused every write by the project
//   role (team_project_read_only) while still passing the team-level rows.
// - read_only [member_ro]: a team read-only member with a reader row in project_alpha. Refused every OM row by its
//   team column (role_forbidden) before the project role is asked.
// - pending [member_pending]: not yet admitted (member_pending on every row).
// - revoked [member_revoked]: cut off (member_revoked on every row).
// - invite [no member id, device invite_1]: the invite principal (role_forbidden on every reserved row).
// - outsider [member_out]: an active member with no row in project_alpha and writer of project_beta. Cross-project
//   isolation: not found in alpha, a writer in beta.
//
// Projects: project_alpha and project_beta are active; project_gone is deleting. Conversations: sess_alpha_1 is in
// alpha and sess_beta_1 in beta (the `sessionProject` lookup); any other id is unknown, which reads as General, the
// owner's alone. Channels: chan_team, chan_project_alpha, chan_project_beta, the custom chan_c_abcdefghijklmnop, and
// `dm_writer_writer2`, the direct conversation between writer and writer2 (its real id is built with dmChannelId and
// its participants are served through `dmParticipants`).

const { createAuthorizer, getSingleOwnerAuthorizer, singleOwnerActor } = require('../../../server/team/authorize');
const { dmChannelId } = require('../../../services/host/team-chat-schema');
const { createTeamDirectoryFixture } = require('./team-directory-fixture');

// Ordered; cast.PERSONAS and every expected table use this order.
const PERSONAS = Object.freeze(['owner', 'admin', 'writer', 'writer2', 'reader', 'read_only', 'pending', 'revoked',
  'invite', 'outsider']);

const EXTRA_ACTORS = Object.freeze({
  admin: { member_id: 'member_admin', device_id: 'device_admin', role: 'member', state: 'active' },
  reader: { member_id: 'member_reader', device_id: 'device_reader', role: 'member', state: 'active' },
  outsider: { member_id: 'member_out', device_id: 'device_out', role: 'member', state: 'active' },
});

// Persona -> the seed (or extra) actor name in the fixture.
const FIXTURE_NAMES = Object.freeze({
  owner: 'owner', admin: 'admin', writer: 'member', writer2: 'otherMember', reader: 'reader', read_only: 'read_only',
  pending: 'pending', revoked: 'revoked', invite: 'invite', outsider: 'outsider',
});

const PROJECTS = Object.freeze({
  project_alpha: { members: {
    member_owner: 'admin', member_admin: 'admin', member_a: 'writer', member_b: 'writer', member_reader: 'reader',
    member_ro: 'reader',
  } },
  project_beta: { members: { member_out: 'writer' } },
  project_gone: { state: 'deleting', members: { member_owner: 'admin', member_admin: 'admin', member_a: 'writer' } },
});

const SESSION_PROJECTS = Object.freeze({ sess_alpha_1: 'project_alpha', sess_beta_1: 'project_beta' });
const DM_PARTICIPANTS = ['member_a', 'member_b'];
const DM_ID = dmChannelId(DM_PARTICIPANTS);
const CHANNELS = Object.freeze({
  chan_team: 'chan_team',
  chan_project_alpha: 'chan_project_alpha',
  chan_project_beta: 'chan_project_beta',
  chan_c_abcdefghijklmnop: 'chan_c_abcdefghijklmnop',
  dm_writer_writer2: DM_ID,
});

// A resource name is a known channel name or the id itself (a test may name any other channel).
const resources = Object.freeze({
  session: (name) => ({ kind: 'session', id: name }),
  project: (name) => ({ kind: 'project', id: name }),
  channel: (name) => ({ kind: 'channel', id: Object.hasOwn(CHANNELS, name) ? CHANNELS[name] : name }),
  team: () => ({ kind: 'team', id: '' }),
});

// One cast per call: a test that changes the directory (revoke, demote, degrade) never leaks into another.
function createCollabCast() {
  const fixture = createTeamDirectoryFixture({ projects: PROJECTS, extraActors: EXTRA_ACTORS });
  const actors = Object.fromEntries(PERSONAS.map((persona) => [persona, fixture.actors[FIXTURE_NAMES[persona]]]));
  const { authorize } = createAuthorizer({
    directory: fixture.directory,
    sessionProject: (sessionId) => SESSION_PROJECTS[sessionId] ?? null,
    dmParticipants: (channelId) => (channelId === DM_ID ? [...DM_PARTICIPANTS] : null),
  });
  // 'ok', or the failure's reason word.
  function verdict(persona, action, resource) {
    if (!Object.hasOwn(actors, persona)) throw new Error(`unknown persona: ${persona}`);
    const result = authorize(actors[persona], action, resource);
    return result.ok === true ? 'ok' : result.error.reason;
  }
  // The single-owner host: the one constant owner, for the "unaffected" checks.
  const singleOwner = () => ({ authorize: getSingleOwnerAuthorizer().authorize, actor: singleOwnerActor('device_single') });
  return { PERSONAS, actors, authorize, fixture, resources, singleOwner, verdict };
}

module.exports = { PERSONAS, createCollabCast };
