'use strict';

// Row 223 Phase 4 on the desktop client: the project brain (a brief and decisions) and Catch me up. Nine project methods
// and one chat method, each one host operation, checked in main before anything is sent (the host's own bounds, in
// code points as the host counts them, server/api-contract.js and server/team/collab-schemas.js):
//   projectBriefGet / projectDecisionsList { project_id }
//   projectBriefSet { project_id, expected_rev, text, include_jenny_md }
//   projectDecisionAdd { project_id, expected_rev, title, body, source_ref? }
//   projectDecisionUpdate { project_id, expected_rev, decision_id, title?, body? } (at least one of the two)
//   projectDecisionArchive / projectDecisionDelete / projectDecisionRestore { project_id, expected_rev, decision_id }
//   projectCatchUp { project_id, session_id } (the host reads the conversation off the envelope too: team-projects.js)
//   projectCatchUpCancel { project_id, session_id, catch_up_id } -> { ok, cancelled } (the same envelope as projectCatchUp)
//   chatCatchUp { channel_id, root_id? } and chatCatchUpCancel { channel_id, catch_up_id } (the chat client: chat-collab.js)
//   chatJennyPrefs { channel_id, model?, reasoning_effort?, read_files? } (row 226; at least one of the three; a model is
//     null for the team default or a name the host's model rule keeps as it is)
//   chatBriefGet / chatBriefRun { channel_id } and chatBriefSet { channel_id, expected_rev, on, time, days, covers, model,
//     runs_on, first_idle } (row 226, a channel's daily brief; the settings' shape is the host's own check,
//     server/team/channel-brief-store.js `isBriefSettings`)
// The text rules are shared with the answer checks (project-answers.js), so a decision this client may send is one
// it may read back. The host decides who may do what.

const { channelKind, channelProject, isMessageId } = require('../host/team-chat-schema');
const { isPlainObject } = require('../../server/team/member-schema');
const { isSessionId } = require('../../server/team/ids');
const { LIMITS } = require('../../server/team/collab-contract');
const { teamModelPick } = require('../backend/session-normalizers');
const { isBriefSettings } = require('../../server/team/channel-brief-store');

const BRIEF_MAX = LIMITS.BRIEF_MAX_CHARS;
const TITLE_MAX = LIMITS.DECISION_TITLE_MAX_CHARS;
const BODY_MAX = LIMITS.DECISION_BODY_MAX_CHARS;
const DECISIONS_MAX = LIMITS.DECISIONS_MAX;
const DECISION_ID = /^dec_[0-9A-HJKMNP-TV-Z]{26}$/u;
const CATCH_UP_ID = /^cu_[A-Za-z0-9_-]{16}$/u;
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/u;
const OTHER_CONTROL = /(?![\t\n\r])\p{Cc}/u;
const LINE_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

const wellFormed = (value) => typeof value.isWellFormed !== 'function' || value.isWellFormed();
// Code points, never spreading a string past twice its bound.
const within = (value, max) => value.length <= max * 2 && [...value].length <= max;
// Free text (the brief, a body): tab, line feed and carriage return are kept, every other control character refused.
const bodyText = (max) => (value) => typeof value === 'string' && wellFormed(value) && !OTHER_CONTROL.test(value) && within(value, max);
const briefText = bodyText(BRIEF_MAX);
const decisionBody = bodyText(BODY_MAX);
// A title is one line, not blank.
const decisionTitle = (value) => typeof value === 'string' && wellFormed(value) && !LINE_CONTROL.test(value) && value.trim().length > 0
  && within(value, TITLE_MAX);
const isDecisionId = (value) => typeof value === 'string' && DECISION_ID.test(value);
const isCatchUpId = (value) => typeof value === 'string' && CATCH_UP_ID.test(value);
// Row 226: a channel's model (null: the team default; else at most 256 printable characters the model rule keeps) and effort.
const isChannelModel = (value) => value === null || (typeof value === 'string' && value.length <= 256 && teamModelPick(value) === value);
const isChannelEffort = (value) => value === null || ['default', 'low', 'medium', 'high'].includes(value);
// Row 226: the brief's fields are checked together by `refine` (isBriefSettings); each alone only has to be present.
const isFlag = (value) => typeof value === 'boolean';
const isAny = (value) => value !== undefined;

const exactKeys = (value, keys) => isPlainObject(value) && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key));
/** A decision's source: null, a message of a channel, or a row of a conversation; nothing else, no other key. */
function isSourceRef(value) {
  if (value === null) return true;
  if (!isPlainObject(value)) return false;
  if (value.kind === 'message') {
    return exactKeys(value, ['kind', 'channel_id', 'message_id']) && channelKind(value.channel_id) !== null && isMessageId(value.message_id);
  }
  return value.kind === 'turn' && exactKeys(value, ['kind', 'session_id', 'message_id']) && isSessionId(value.session_id)
    && typeof value.message_id === 'string' && TOKEN.test(value.message_id);
}
/** Whether a decision's source is a channel of another project than `projectId`. */
function sourceOfOtherProject(decision, projectId) {
  if (decision.source_ref?.kind !== 'message') return false;
  const owner = channelProject(decision.source_ref.channel_id);
  return owner !== null && owner !== projectId;
}

/** The IPC tables, over the shared field groups of ipc-methods.js (`PROJECT`, `CHANNEL`) and its count check. */
function brainTables({ PROJECT, CHANNEL, COUNT }) {
  const change = { ...PROJECT, expected_rev: COUNT, decision_id: isDecisionId };
  return {
    methods: {
      projectBriefGet: { fields: { ...PROJECT } },
      projectDecisionsList: { fields: { ...PROJECT } },
      projectBriefSet: { fields: { ...PROJECT, expected_rev: COUNT, text: briefText, include_jenny_md: (value) => typeof value === 'boolean' } },
      projectDecisionAdd: { fields: { ...PROJECT, expected_rev: COUNT, title: decisionTitle, body: decisionBody, source_ref: (value) => value !== null && isSourceRef(value) },
        optional: ['source_ref'] },
      projectDecisionUpdate: { fields: { ...change, title: decisionTitle, body: decisionBody }, optional: ['title', 'body'],
        refine: (value) => value.title !== undefined || value.body !== undefined },
      projectDecisionArchive: { fields: { ...change } },
      projectDecisionDelete: { fields: { ...change } },
      projectDecisionRestore: { fields: { ...change } },
      projectCatchUp: { fields: { ...PROJECT, session_id: isSessionId } },
      projectCatchUpCancel: { fields: { ...PROJECT, session_id: isSessionId, catch_up_id: isCatchUpId } },
      chatCatchUp: { fields: { ...CHANNEL, root_id: isMessageId }, optional: ['root_id'] },
      chatCatchUpCancel: { fields: { ...CHANNEL, catch_up_id: isCatchUpId } },
      chatJennyPrefs: { fields: { ...CHANNEL, model: isChannelModel, reasoning_effort: isChannelEffort, read_files: (value) => typeof value === 'boolean' },
        optional: ['model', 'reasoning_effort', 'read_files'],
        refine: (value) => value.model !== undefined || value.reasoning_effort !== undefined || value.read_files !== undefined },
      chatBriefGet: { fields: { ...CHANNEL } },
      chatBriefRun: { fields: { ...CHANNEL } },
      chatBriefSet: { fields: { ...CHANNEL, expected_rev: COUNT, on: isFlag, time: isAny, days: isAny, covers: isAny, model: isAny,
        runs_on: isAny, first_idle: isFlag },
        refine: ({ team_id: _teamId, channel_id: _channelId, expected_rev: _rev, ...settings }) => isBriefSettings(settings) },
    },
    operations: Object.freeze({
      projectBriefGet: 'team.project.brief.get',
      projectDecisionsList: 'team.project.decisions.list',
      projectBriefSet: 'team.project.brief.set',
      projectDecisionAdd: 'team.project.decisions.add',
      projectDecisionUpdate: 'team.project.decisions.update',
      projectDecisionArchive: 'team.project.decisions.archive',
      projectDecisionDelete: 'team.project.decisions.delete',
      projectDecisionRestore: 'team.project.decisions.restore',
      projectCatchUp: 'team.project.catch_up',
      projectCatchUpCancel: 'team.project.catch_up_cancel',
    }),
    chatOperations: Object.freeze({ chatCatchUp: 'team.chat.catch_up', chatCatchUpCancel: 'team.chat.catch_up_cancel',
      chatJennyPrefs: 'team.chat.jenny_prefs', chatBriefGet: 'team.chat.brief_get', chatBriefSet: 'team.chat.brief_set',
      chatBriefRun: 'team.chat.brief_run' }),
  };
}

module.exports = {
  DECISIONS_MAX, brainTables, briefText, decisionBody, decisionTitle,
  isCatchUpId, isDecisionId, isSourceRef, sourceOfOtherProject,
};
