'use strict';

const { checkLiveCall, proposalFailure, publishProposal } = require('./propose-tool-support');
const { manifestSchema } = require('./tool-result');

const NAME = 'propose_helper_merge';
const MAX_LISTED = 30;
const MAX_WAITING = 5;
const PANEL = 'The user can deal with them in the Helpers panel; tell them so.';
const REFUSALS = Object.freeze({
  still_running: 'That helper is still working. Its report comes when it finishes; propose the merge then.',
  no_edits: 'That helper changed no file, so there is nothing to merge.',
  shared_folder: 'That helper edited the project folder itself, so its changes are already in the project.',
  too_large: `Its edits are too large to merge here. ${PANEL}`,
  too_many_files: `It changed too many files to merge here. ${PANEL}`,
  unsupported_file: `One of its files (a link or a submodule) cannot be merged here. ${PANEL}`,
  project_unavailable: "The chat's project folder cannot be reached.",
  worktree_missing: "The helper's copy of the project cannot be found. Tell the user.",
});
const SETTLED = Object.freeze({
  merged: 'Those edits are already in the project.',
  kept: 'The user kept those edits on their own branch.',
  discarded: 'The user discarded those edits.',
  unchanged: REFUSALS.no_edits,
  taken_over: 'A follow-up of that helper works on those edits now. Use its session id when it has finished.',
  missing: "The helper's copy of the project is gone.",
});

const refuse = (cause, text) => ({ ...proposalFailure(NAME, 'unavailable', { cause }), content: `${NAME} did not record a proposal. ${text}` });

function unknownHelper(helpers) {
  const waiting = helpers.slice(0, MAX_WAITING).map(({ id, title }) => `${id} ("${title.slice(0, 80)}")`).join(', ');
  return refuse('not_found', `No helper of this chat has that session id. ${waiting ? `Helpers whose edits wait: ${waiting}.` : "No helper's edits are waiting."}`);
}

function describeFile(file) {
  if (file.hidden) return '- a file that may hold secrets (the user is not shown its contents either)';
  const counts = file.binary ? 'binary' : `+${file.additions ?? 0} -${file.deletions ?? 0}`;
  return `- ${file.path} (${file.status === 'modified' ? '' : `${file.status}, `}${counts})`;
}

function content({ files, total, merge }) {
  const more = total - Math.min(files.length, MAX_LISTED);
  const { hidden = [], partial = [], unlisted = 0, left = false } = merge.unseen || {};
  const look = merge.conflicts?.length ? 'The user changed some of the same lines, so the card asks them to review the edits first.'
    : hidden.length || partial.length || unlisted ? 'Some files cannot be shown in full, so the card asks the user to review the edits first.'
      : left ? 'The helper may have written files that a merge leaves out (Git ignores them, or they are in .jenny), so the card asks the user to review the edits first.' : '';
  return [`The user now sees a card for these edits under your answer. ${look || 'It has a Merge button.'} The edits are not in the project until `
    + 'the user merges them: do not say they are, and do not copy them yourself. Continue your answer.',
  `${total} changed ${total === 1 ? 'file' : 'files'}:`, ...files.slice(0, MAX_LISTED).map(describeFile), ...(more > 0 ? [`- and ${more} more`] : [])].join('\n');
}

// Puts a card in the chat for a finished helper's edits; it never merges, and no rule or run mode answers the card.
module.exports = {
  name: NAME,
  ...manifestSchema(NAME),
  category: 'builtin',
  readOnly: true,
  sideEffecting: false,
  workspaceRequired: true,

  summarize() { return "Offer to merge a helper's edits"; },

  async execute(input, context = {}) {
    const { normalizeHelperMergeInput } = require('../../backend/chat-proposal-helper-merge-records');
    const { captureHelperMergeBinding, waitingHelpers } = require('../../chat-proposal-helper-merge');
    const { mergeProposalsOffered } = require('../../backend/helper-merge-tool-gate');
    const validated = normalizeHelperMergeInput(input);
    if (!validated.ok) return proposalFailure(NAME, 'invalid_request', { cause: validated.cause_code });
    const live = checkLiveCall(context);
    if (!live.ok) return proposalFailure(NAME, 'authority_changed');
    const service = context.backendService;
    const { sessionId, trusted } = live;
    if (trusted.readOnly === true || trusted.mode === 'plan'
      || !mergeProposalsOffered(service, { sessionId, session: service.sessionStore.getSessionSummary(sessionId) })) return proposalFailure(NAME, 'unsupported_capability');
    try {
      const captured = await captureHelperMergeBinding({ backendService: service, sessionId, trusted, helperSessionId: validated.value.helper_session_id });
      if (!captured.ok) {
        if (captured.reason === 'binding') return proposalFailure(NAME, captured.binding.reason, { cause: captured.binding.cause_code });
        if (captured.reason === 'not_found') return unknownHelper(waitingHelpers(service, sessionId));
        const text = captured.reason === 'already_settled' ? SETTLED[captured.outcome] : REFUSALS[captured.reason];
        return refuse(captured.reason, text || `Its edits cannot be read right now. ${PANEL}`);
      }
      // Reading the edits awaits Git; the call must still be the live one when it publishes.
      if (!checkLiveCall(context).ok) return proposalFailure(NAME, 'authority_changed');
      const spec = { kind: 'helper_merge', resultKind: 'helper_merge_proposal', summary: "Offered to merge a helper's edits", content: content(captured.review) };
      return await publishProposal(NAME, spec, validated.value, captured.binding, live, context);
    } catch (_error) {
      return proposalFailure(NAME, 'unavailable');
    }
  },
};
