'use strict';

// Row 223 Phase 5 on the desktop client: collaborative approvals. The methods that answer or hand on an approval and
// the widened project settings, each one host operation, checked in main before anything is sent (the host's own
// bounds, server/team/collab-contract.js LIMITS, in code points as the host counts them):
//   conversationDecide { ..., approved, always?, plan_decision?, feedback?, guidance? } -> approval.resolve
//     `guidance` (Deny only, never with always, plan_decision or feedback): a note for Jenny, 1 to 800 code points
//   projectAskTeammate { project_id, session_id, member_id, approval_id?, note?, tag_approval? } -> team.project.ask
//     `note`: one line, 0 to 200; `tag_approval` (a boolean) only together with an approval_id
//   conversationResume { project_id, session_id, approval_id, decision_revision } -> team.project.approval.resume
//     (Resume now: the host retries an Allow that waited for a team GPU; the conversation is on the envelope)
//   projectSettingsSet { project_id, expected_rev, pulse?, review_mode?, protected_paths?, approval_ttl_ms?, default_model? }
//     -> team.project.settings.set, at least one of the five
// Row 145 E1: projectExecutionSet { project_id, expected_rev, mode } -> team.project.execution.set ('off', 'copy' or 'synced'; the
// answer is the settings, as projectSettingsSet's) and projectEnvPrepare { project_id } -> team.project.env.prepare (answers `deps`).
// A string is well-formed and never trimmed: one that fails is refused. The host decides who may do what.

const { EXECUTION_MODES, LIMITS, REVIEW_MODES } = require('../../server/team/collab-contract');
const { validateProtectedPaths } = require('../../server/team/protected-paths');
const { isCarriedNames } = require('../../server/team/path-segments');
const { askNoteValid, guidanceValid } = require('../../server/team/review-text');

const MODEL_MAX = 200;
const LINE_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

const wellFormed = (value) => typeof value.isWellFormed !== 'function' || value.isWellFormed();
// Code points, never spreading a string past twice its bound.
const within = (value, max) => value.length <= max * 2 && [...value].length <= max;
// One line: no control character and no line or paragraph separator.
const lineText = (min, max) => (value) => typeof value === 'string' && wellFormed(value) && !LINE_CONTROL.test(value)
  && within(value, max) && (min === 0 || value.length >= min);
const defaultModel = (value) => value === null || (lineText(1, MODEL_MAX)(value) && value.trim() === value);
const approvalWait = (value) => Number.isSafeInteger(value) && value >= LIMITS.APPROVAL_TTL_MIN_MS && value <= LIMITS.APPROVAL_TTL_MAX_MS;
const SETTING_KEYS = ['pulse', 'review_mode', 'protected_paths', 'approval_ttl_ms', 'default_model', 'carried_names']; // carried_names: row 225 wave 4

/** The IPC tables, over the shared field groups and checks of ipc-methods.js. */
function approvalTables({ PROJECT, ROOM, CONVERSATION, COUNT, hostId, approvalId, boolean, planDecision, pulseSetting, memberId }) {
  return {
    methods: {
      conversationDecide: { fields: { ...CONVERSATION, stream_id: hostId, approval_id: approvalId, decision_revision: hostId,
        approved: boolean, always: (value) => value === 'rule' || value === 'ask', plan_decision: planDecision,
        feedback: (value) => typeof value === 'string' && value.length <= 800, guidance: guidanceValid },
      optional: ['always', 'plan_decision', 'feedback', 'guidance'],
      refine: (value) => (value.always === undefined || value.approved === true) && (value.feedback === undefined
        || value.plan_decision !== undefined) && (value.plan_decision === undefined || (value.approved === true && !value.always))
        && (value.guidance === undefined || (value.approved === false && value.always === undefined
          && value.plan_decision === undefined && value.feedback === undefined)) },
      projectAskTeammate: { fields: { ...PROJECT, session_id: CONVERSATION.session_id, member_id: memberId, approval_id: approvalId,
        note: askNoteValid, tag_approval: boolean }, optional: ['approval_id', 'note', 'tag_approval'],
      refine: (value) => value.tag_approval === undefined || value.approval_id !== undefined },
      conversationResume: { fields: { ...ROOM, approval_id: approvalId, decision_revision: hostId } },
      projectSettingsSet: { fields: { ...PROJECT, expected_rev: COUNT, pulse: pulseSetting, review_mode: (value) => REVIEW_MODES.includes(value),
        protected_paths: (value) => validateProtectedPaths(value).ok, approval_ttl_ms: approvalWait, default_model: defaultModel, carried_names: isCarriedNames },
      optional: SETTING_KEYS, refine: (value) => SETTING_KEYS.some((key) => Object.hasOwn(value, key)) },
      projectExecutionSet: { fields: { ...PROJECT, expected_rev: COUNT, mode: (value) => EXECUTION_MODES.includes(value) } },
      projectEnvPrepare: { fields: { ...PROJECT } },
    },
    operations: Object.freeze({
      conversationDecide: 'approval.resolve',
      projectAskTeammate: 'team.project.ask',
      conversationResume: 'team.project.approval.resume',
      projectSettingsSet: 'team.project.settings.set',
      projectExecutionSet: 'team.project.execution.set',
      projectEnvPrepare: 'team.project.env.prepare',
    }),
  };
}

module.exports = { approvalTables };
