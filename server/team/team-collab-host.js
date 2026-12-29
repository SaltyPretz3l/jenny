'use strict';

// Row 223 Phase 3 on a team host: the pieces that tie `@Jenny` in channels, project settings and the milestone pulse
// to the rest of the host, built once in team-main.js so that file does not grow.
//
// - Settings (project-settings-store.js, project-settings.js): one document per project on this profile; the team
//   commands route `team.project.settings.get` / `.set` to it; dropped with the project (the deleter) and pruned of
//   dead projects once at start.
// - The milestone pulse (milestone-pulse.js): hears the approvals' milestones (plan, upload, approval) and the
//   router's new conversations (`teamCollab.conversationCreated`), and posts through the chat commands' host post.
// - `@Jenny` in channels (channel-jenny.js): the pool, the one authorization function, the channel's audience, the
//   chat store and its host post, the guide bundled with Jenny, and the project files' reader view bound to the
//   asking member's own device (`readerView`, which checks the operation's parameters and the asker's row before the
//   reader view checks both again after its own awaits).
// - `teamCollab` for the host core's router: what `team.chat.promote_to_conversation` and the pulse need.
// - Row 223 Phase 4, the shared project brain (project-brain-store.js, project-brain.js): one document per project,
//   dropped and pruned with the settings; its operations, the settings' and `team.project.catch_up` share one owner
//   for the team commands (`settings`); the brain block reaches Project Chat turns through the turn context built
//   here (`turnContext`, turn-context.js) and project-channel replies through the coordinator (`brain`). Catch me up
//   on a Project Chat goes through `conversations`: the one function's `conversation.catch_up` row, the conversation's
//   readers as the serving filter, and its transcript (catch-up-context.js).
// - Row 223 Phase 6, the project Changes (project-changes.js, built in review-wiring.js): its operations join the
//   same owner; the single-file route (`routes`); its snapshots go with a deleted project and are pruned at start, when
//   the write leftovers of the projects root are swept too.
// - Row 226, daily channel briefs (channel-briefs.js, channel-brief-store.js): one store file on this profile, the
//   pool, the one authorization function, the channel audience, the host post, the member audit log (through the chat
//   host's `chatAuditWriter`), the Project Chats' readers and transcripts (`conversations`) and the brain's decisions.
//   The chat commands reach it as `jenny().brief`; its timer arms at `start` and stops at `dispose`.
//
// - Row 145 E1, execution (execution/execution-wiring.js, optional): the settings get the host switch, the mode-change
//   note and the dependency report as ports; its command family joins the same owner; its volumes go with a deleted
//   project; it starts with `start` and stops with `dispose`.
//
// - Row 272, project tickets (tickets/ticket-host.js): their operations join the same owner; a chat started from a ticket and an ask about
//   tickets in a project's own channel get their section; a completed reply is read for suggestions; a deleted project's tickets go with it.
//
// Names here come from the member store (display names, flattened by the readers); no log line carries one.

const { hostFailure, validParams } = require('../api-contract');
const { channelKind, channelProject } = require('../../services/host/team-chat-schema');
const { getAppGuideService } = require('../../services/app-guide-service');
const { isFeatureEnabledByDefault } = require('../../services/feature-flags');
const { conversationTranscript } = require('./catch-up-context');
const { createChannelBriefStore } = require('./channel-brief-store');
const { briefsEnabled, createChannelBriefs } = require('./channel-briefs');
const { createChannelJenny } = require('./channel-jenny');
const { chatAuditWriter } = require('../../services/host/team-chat-host');
const { createProjectBrain, projectBrainEnabled } = require('./project-brain');
const { createProjectBrainStore } = require('./project-brain-store');
const { createMilestonePulse } = require('./milestone-pulse');
const { createProjectSettings } = require('./project-settings');
const { createProjectSettingsStore } = require('./project-settings-store');
const { activeProjectRole, effectiveProjectRole, roleAtLeast } = require('./project-visibility');
const { createTicketHost } = require('./tickets/ticket-host');
const { createTeamTurnContext } = require('./turn-context');
const { createUnifiedSearch } = require('./unified-search');
const { createProjectFileSingleRoute } = require('./project-file-single-route');
const { createReviewWiring } = require('./review-wiring');

const READER_ACTION = 'project.files.read';
const READER_OPERATIONS = Object.freeze({ list: 'team.project.files.list', read: 'team.project.files.read' });
const CATCH_UP_OPERATION = 'team.project.catch_up';
const CATCH_UP_CANCEL = 'team.project.catch_up_cancel';
const APPROVALS_COUNTED_MAX = 256;
let readerSeq = 0;

const attempt = (read, fallback = null) => { try { return read(); } catch { return fallback; } };

// The project files' reader view as `actor`'s own device: the same parameters the wire takes and the same row.
function readerView({ files, authorize }) {
  return (actor) => {
    const commands = attempt(() => files()?.commands);
    if (!commands || typeof commands.dispatch !== 'function') return null;
    const run = async (operation, params) => {
      if (!validParams(operation, params)) return hostFailure('invalid', 'invalid_command_parameters');
      const verdict = attempt(() => authorize({ device_id: actor.device_id }, READER_ACTION,
        { kind: 'project', id: params.project_id }));
      if (verdict?.ok !== true) return verdict?.ok === false ? verdict : hostFailure('forbidden', 'role_forbidden');
      readerSeq = (readerSeq + 1) % 1_000_000;
      return commands.dispatch({ operation, params, request_id: `jenny_read_${readerSeq}` },
        { params, publish: () => {}, actor: { member_id: actor.member_id, owner: false, device_id: actor.device_id } });
    };
    return Object.freeze({ list: (params) => run(READER_OPERATIONS.list, params), read: (params) => run(READER_OPERATIONS.read, params) });
  };
}

/**
 * config: the host config (userDataPath, team.fileTools). store: the member store. authorize: the one authorization
 * function. approvals: team-approvals.js (onMilestone, append). chat(), files(), pool(), backend(), folders: read lazily
 * (built later). sessionAudience(sessionId): the members who may read a conversation (authorize.js sessionScope).
 */
function createTeamCollabHost({
  config, store, authorize, approvals, chat, files, pool, folders, publish, logger = null, clock = Date.now,
  guide = () => attempt(getAppGuideService), env = process.env, backend = () => null, sessionAudience = () => new Set(),
  execution = null, diskRoots = null, statfs = null,
}) {
  const directory = store.directory;
  const settingsStore = createProjectSettingsStore({ userDataPath: config.userDataPath, logger });
  // The active members who hold at least the writer role in a project (a lookup that throws counts as not a writer).
  const writerIn = (projectId, memberId) => attempt(() => roleAtLeast(effectiveProjectRole(directory, directory.memberActor(memberId), projectId), 'writer'), false);
  const writersOf = (projectId) => attempt(() => directory.activeMemberIds(), []).filter((memberId) => writerIn(projectId, memberId)).length;
  // Whether a member is active now and holds at least the writer role in the project (a stored Allow is re-checked).
  const isWriter = (projectId, memberId) => attempt(() => directory.activeMemberIds().includes(memberId), false) && writerIn(projectId, memberId);
  const settings = createProjectSettings({ store: settingsStore, directory, logger, clock, writersOf,
    audit: (entry) => approvals.append(entry), executionEnabled: () => execution?.enabled() === true,
    onModeChanged: (id, mode) => execution?.noteProjectMode(id, mode), depsOf: execution ? (id) => execution.depsOf(id) : null });
  const brainStore = createProjectBrainStore({ userDataPath: config.userDataPath, logger });
  const brainOn = projectBrainEnabled(env);
  const nameOf = (memberId) => attempt(() => store.getMember(memberId)?.display_name ?? null);
  const hostPost = async (input) => {
    const commands = attempt(() => chat()?.commands);
    return typeof commands?.hostPost === 'function' ? commands.hostPost(input) : hostFailure('unavailable', 'team_chat_store_failed');
  };
  const pulse = createMilestonePulse({ settings, post: hostPost, logger, clock });
  const stopMilestones = approvals.onMilestone(pulse.note);
  const roleOf = (live, projectId) => activeProjectRole(directory, live, projectId);
  const tickets = createTicketHost({ userDataPath: config.userDataPath, members: store, audit: (entry) => approvals.append(entry), authorize, publish,
    chat: () => chat()?.store ?? null, backend, channelAudience: (channelId) => chat()?.channelAudience?.(channelId) ?? new Set(), sessionAudience,
    nameOf, logger, clock, env, storage: config.team?.storage ?? null, diskRoots, statfs });
  // Row 223 Phase 5: review policies and the durable approval wait (review-wiring.js).
  const reviewWiring = createReviewWiring({ config, settings, writersOf, isWriter, approvals, nameOf, folders, pool, backend, publish, clock,
    logger, env, directory, authorize, single: () => attempt(() => files()?.single ?? null), onChangeRecorded: tickets.noteChange });
  const changes = reviewWiring.changes;
  const singleRoute = createProjectFileSingleRoute({ single: () => attempt(() => files()?.single ?? null), changes: () => changes, logger });

  // memberId -> { name, role } for one channel: a project channel's speakers carry their project role.
  function speakers(channelId) {
    const projectId = channelProject(channelId);
    const members = new Map((attempt(() => store.snapshot()?.members, []) || [])
      .filter((member) => member.state === 'active').map((member) => [member.member_id, member]));
    return (memberId) => {
      const member = members.get(memberId);
      if (!member) return null;
      const role = projectId ? attempt(() => effectiveProjectRole(directory, directory.memberActor?.(memberId) ?? null, projectId)) : member.role;
      return { name: member.display_name, role: role || member.role };
    };
  }

  function channelLabel(channelId) {
    const kind = channelKind(channelId);
    if (kind === 'team') return '#team';
    const projectId = channelProject(channelId);
    const project = projectId ? attempt(() => store.getProject(projectId)) : null;
    const header = kind === 'project' ? null : attempt(() => chat()?.store?.channelHeader(channelId));
    const own = header?.ok ? `#${header.name}` : null;
    if (project) return own ? `${own}, a channel of the project ${project.name}` : `the project channel of ${project.name}`;
    return own || 'a team channel';
  }

  function facts({ channelId, askerId, servedBy }) {
    const nameOf = speakers(channelId);
    return [
      `Team: ${attempt(() => store.teamName(), null) || 'a Jenny team'}`,
      `Channel: ${channelLabel(channelId)}`,
      `Asked by: ${nameOf(askerId)?.name || 'a teammate'}`,
      ...(servedBy ? [`The model runs on the computer of: ${nameOf(servedBy)?.name || 'a teammate'}`] : []),
      `Today: ${new Date(clock()).toISOString().slice(0, 10)}`,
    ];
  }

  const fileTools = (projectId) => config.team?.fileTools === true && attempt(() => folders.locate(projectId)?.ok === true, false);
  const brain = createProjectBrain({ store: brainStore, directory, audit: (entry) => approvals.append(entry), chat: () => chat()?.store ?? null,
    backend, authorize, folders, fileTools, nameOf, logger, clock, enabled: brainOn });
  const turnContext = createTeamTurnContext({ store, brain: (projectId) => brain.blockFor(projectId), ticket: tickets.forChat });

  // Catch me up on a Project Chat: the row as of now, the conversation's readers, its transcript.
  const conversations = Object.freeze({
    allowed: (deviceId, sessionId) => attempt(() => authorize({ device_id: deviceId }, 'conversation.catch_up',
      { kind: 'session', id: sessionId })?.ok === true, false),
    audience: (sessionId) => attempt(() => sessionAudience(sessionId), null) ?? new Set(),
    transcript: async (sessionId, { since = null } = {}) => {
      const host = backend();
      const sessions = host?.sessionStore;
      const projectId = attempt(() => sessions?.peekSessionSummary?.(sessionId)?.project_id ?? null);
      const rows = attempt(() => sessions?.peekSessionMessages?.(sessionId));
      let approvalsWaiting = 0;
      for (const entry of attempt(() => [...(host?.pendingToolApprovals?.values?.() ?? [])].slice(0, APPROVALS_COUNTED_MAX), [])) {
        if (entry?.sessionId === sessionId) approvalsWaiting += 1;
      }
      const running = attempt(() => Boolean(host?.sessionTurnActors?.hasActiveLifecycle?.(sessionId)
        || sessions?.getActiveTurn?.(sessionId)), false);
      return conversationTranscript({ rows, speakers: turnContext.speakers(projectId), running, approvals: approvalsWaiting, since });
    },
  });

  const jenny = createChannelJenny({
    store: () => chat()?.store ?? null, authorize, audience: (channelId) => chat()?.channelAudience?.(channelId) ?? new Set(),
    pool, post: hostPost, files: readerView({ files, authorize }), guide: guide(), fileTools, speakers, facts, publish, logger, clock,
    enabled: require('./channel-jenny').channelJennyEnabled(env), brain: (projectId) => brain.blockFor(projectId),
    conversations, recapEnabled: brainOn,
    // Row 223 Phase 7 C5: the board ports the board host hands the backend (boards/board-turn-ports.js), read lazily.
    boards: () => attempt(() => backend()?.channelBoards ?? null), projectTickets: tickets.channel,
    // Row 226: the models a channel may pick, offered by a connected PC now (the pool's own list, read per check).
    offered: () => attempt(() => pool()?.turnRoute?.offeredModels?.(), null) ?? [],
  });

  // Row 226: daily channel briefs. A project's chats newest first (at most what one brief may read), its decisions, names.
  const projectNames = () => new Map((attempt(() => backend()?.projectApplicationService?.listProjects?.())?.projects ?? [])
    .map((record) => [record?.id, typeof record?.name === 'string' ? record.name : null]));
  const briefs = createChannelBriefs({
    store: createChannelBriefStore({ userDataPath: config.userDataPath, logger }), chat: () => chat()?.store ?? null, authorize, directory,
    deviceOf: (memberId) => attempt(() => store.listDevices(memberId).find((device) => device.state === 'active')?.device_id ?? null),
    audience: (channelId) => chat()?.channelAudience?.(channelId) ?? new Set(), pool, post: hostPost, audit: chatAuditWriter(store),
    projects: () => {
      const names = projectNames();
      return (attempt(() => store.snapshot()?.projects, []) || []).filter((row) => row.state === 'active')
        .map((row) => ({ project_id: row.project_id, name: names.get(row.project_id) ?? row.project_id }));
    },
    sessions: Object.freeze({
      list: (projectId) => (attempt(() => backend()?.sessionStore?.listSessions?.(), []) || [])
        .filter((summary) => summary?.project_id === projectId && typeof summary.id === 'string')
        .sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? ''))).map((summary) => summary.id),
      audience: conversations.audience, transcript: conversations.transcript,
    }),
    decisions: (projectId) => (brainOn ? attempt(() => brainStore.read(projectId))?.brain?.decisions ?? null : null),
    speakers, labelOf: (id) => (channelKind(id) ? channelLabel(id) : `the project ${projectNames().get(id) ?? 'with no name'}`),
    facts: ({ channelId, setBy, servedBy }) => {
      const nameOf = speakers(channelId);
      return [`Team: ${attempt(() => store.teamName(), null) || 'a Jenny team'}`, `Channel: ${channelLabel(channelId)}`,
        `Set up by: ${nameOf(setBy)?.name || 'a teammate'}`,
        ...(servedBy ? [`The model runs on the computer of: ${nameOf(servedBy)?.name || 'a teammate'}`] : []),
        `Today: ${new Date(clock()).toISOString().slice(0, 10)}`];
    },
    offers: (model) => jenny.offers(model), logger, clock, enabled: briefsEnabled(env),
  });
  // The coordinator the chat commands hold, with the brief port beside it.
  const jennyPort = Object.freeze({ ...jenny, brief: briefs });

  // `team.project.catch_up` behind the router's `conversation.catch_up` row: the params name the envelope's
  // conversation, in the named project (else it reads as not existing), then the coordinator admits it.
  const catchUp = Object.freeze({
    handles: (operation) => operation === CATCH_UP_OPERATION || operation === CATCH_UP_CANCEL,
    isRead: () => true,
    dispatch: async (command, call) => {
      const { project_id: projectId, session_id: sessionId } = call.params;
      const inProject = attempt(() => backend()?.sessionStore?.peekSessionSummary?.(sessionId)?.project_id) === projectId;
      if (sessionId !== command.session_id || !inProject) return hostFailure('forbidden', 'team_not_found');
      // The cancel passed the same row and the same check: it ends the asker's own recap of this conversation, no other.
      if (command.operation === CATCH_UP_CANCEL) return jenny.cancelRecap({ live: { member_id: call.actor.member_id }, catchUpId: call.params.catch_up_id, sessionId });
      return jenny.recap({ live: { member_id: call.actor.member_id }, deviceId: call.actor.device_id, sessionId });
    },
  });

  // Row 223 Phase 7: one search over channels, Project Chats, decisions and briefs, and file names (off with the collab switch).
  const search = isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_COLLAB, true) ? createUnifiedSearch({ authorize, directory, logger, clock,
    chat: () => chat()?.store ?? null, sessions: () => backend()?.sessionStore ?? null, brainOf: (projectId) => (brainOn ? brainStore.read(projectId) : null),
    projects: () => store.snapshot()?.projects ?? [], fileNames: async (projectId) => (await files()?.single?.names?.(projectId)) ?? null }) : null;

  const teamCollab = Object.freeze({
    chat: () => chat()?.store ?? null,
    hostPost,
    speakers,
    ticketWork: tickets.work,
    conversationCreated: ({ sessionId, projectId, memberId }) => {
      if (projectId) pulse.note({ event: 'conversation', projectId, actorMemberId: memberId, sessionId });
    },
  });

  const isLive = (projectId) => {
    if (store.open().ok !== true) throw new Error('member_store_closed'); // a throw keeps the file
    const row = store.getProject(projectId);
    return Boolean(row) && row.state !== 'deleted';
  };

  return Object.freeze({
    // The families the team commands route to (createTeamCommands `settings`), in order: the settings, the brain, the
    // conversation recap, the Changes and, when on, the search.
    settings: [settings, brain, catchUp, changes, search, tickets.commands, execution?.commands].filter(Boolean), roleOf, teamCollab, turnContext, projectWriters: writersOf,
    routes: singleRoute, filesPlaced: changes.placed,
    // Row 225 wave 4: the sensitive names a project carries, for the folders, the upload and the projects list.
    carriedOf: (projectId) => settings.carriedOf(projectId),
    carriedNames: (projectId) => settings.carriedNamesOf(projectId),
    // Row 223 Phase 5: the router's approvals gain `review`; the backend gets the turn context, review and parking ports.
    withReview: reviewWiring.withReview,
    attach: (host) => [turnContext.attach(host), tickets.attach(host), ...reviewWiring.attach(host)],
    jenny: () => jennyPort,
    // The deleter's step: a deleted project's settings, brain and change copies go with it; true when all are gone.
    removeProject: (projectId) => [settingsStore.remove(projectId), brainStore.remove(projectId), changes.removeProject(projectId),
      tickets.removeProject(projectId),
      execution ? execution.removeProject(projectId) : true].every(Boolean),
    // Row 145 E1: what the execution wiring reads (modes, names) and its dependency report's announce.
    executionOf: (projectId) => settings.executionOf(projectId), projectNames,
    announceSettings: (projectId) => settings.notify(projectId, publish),
    // Once at start: settings, brains and change copies of projects that no longer exist; write leftovers.
    start: () => {
      attempt(() => folders?.sweepWrites?.());
      attempt(() => briefs.start());
      attempt(() => execution?.start());
      return settingsStore.prune(isLive) + brainStore.prune(isLive) + changes.prune(isLive) + tickets.start(isLive);
    },
    dispose() {
      attempt(stopMilestones);
      jenny.dispose();
      briefs.dispose();
      pulse.dispose();
      tickets.dispose();
      return execution?.dispose();
    },
  });
}

module.exports = { createTeamCollabHost, readerView };
