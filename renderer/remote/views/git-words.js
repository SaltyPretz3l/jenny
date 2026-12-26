'use strict';

// The words of the Git screens: a file's state, why something did not happen, and how long ago. No message of Git's own
// reaches the phone, so each reason the PC sends is put in plain words here.
const { problemText } = require('./files-parts');

const STATES = Object.freeze({
  modified: (jt) => jt('remote.pwa.git.stateChanged', 'Changed'),
  added: (jt) => jt('remote.pwa.git.stateNew', 'New'),
  untracked: (jt) => jt('remote.pwa.git.stateNew', 'New'),
  copied: (jt) => jt('remote.pwa.git.stateNew', 'New'),
  deleted: (jt) => jt('remote.pwa.git.stateDeleted', 'Deleted'),
  renamed: (jt) => jt('remote.pwa.git.stateRenamed', 'Renamed'),
  conflicted: (jt) => jt('remote.pwa.git.stateConflicted', 'Changed on both sides'),
});

const serverAhead = (jt) => jt('remote.pwa.git.getFirst', 'The server has commits you do not have. Get them first.');

const REASONS = Object.freeze({
  auth_required: (jt) => jt('remote.pwa.git.signIn', 'Your PC has to sign in to the server first. Do it once on your PC.'),
  not_fast_forward: serverAhead,
  diverged: serverAhead,
  remote_refused: (jt) => jt('remote.pwa.git.serverRefused', 'The server refused it.'),
  offline: (jt) => jt('remote.pwa.git.offline', 'Your PC could not reach the server.'),
  hook_failed: (jt) => jt('remote.pwa.git.hookFailed', 'A check in this project refused the commit.'),
  busy: (jt) => jt('remote.pwa.git.busy', 'Git is still busy. Try again in a moment.'),
  git_busy: (jt) => jt('remote.pwa.git.busy', 'Git is still busy. Try again in a moment.'),
  session_busy: (jt) => jt('remote.pwa.git.sessionBusy', 'Jenny is working in this folder. Try again when she is done.'),
  no_remote: (jt) => jt('remote.pwa.git.noRemote', 'This project has no server to send to.'),
  branch_changed: (jt) => jt('remote.pwa.git.branchChanged', 'Your PC is on another branch now.'),
  not_published: (jt) => jt('remote.pwa.git.notPublished', 'This branch is not on the server yet. Send it first.'),
  already_published: (jt) => jt('remote.pwa.git.alreadyPublished', 'This branch is on the server already.'),
  upstream_gone: (jt) => jt('remote.pwa.git.upstreamGone', 'This branch is not on the server any more.'),
  other_address: (jt) => jt('remote.pwa.git.otherAddress', 'This goes to another address than the one Jenny gets commits from.'),
  would_overwrite: (jt) => jt('remote.pwa.git.wouldOverwrite', 'It would replace changes you have not committed.'),
  unsaved_edits: (jt) => jt('remote.pwa.git.unsaved', 'Your PC has edits in these files that are not saved.'),
  timed_out: (jt) => jt('remote.pwa.git.timedOut', 'It took too long and was stopped.'),
  nothing_to_commit: (jt) => jt('remote.pwa.git.nothingReady', 'Nothing is ready to commit.'),
  message_too_long: (jt) => jt('remote.pwa.git.tooLong', 'That text is too long.'),
  aborted: (jt) => jt('remote.pwa.git.stopped', 'Stopped.'),
  no_message: (jt) => jt('remote.pwa.git.noMessage', 'Say what you changed first.'),
  git_off: (jt) => jt('remote.pwa.git.off', 'Git is turned off on your PC.'),
  branch_exists: (jt) => jt('remote.pwa.git.branchExists', 'A branch with that name is already there.'),
  no_branch: (jt) => jt('remote.pwa.git.noBranch', 'That branch is not there any more.'),
  bad_name: (jt) => jt('remote.pwa.git.badName', 'That name cannot be used.'),
  not_a_repository: (jt) => jt('remote.pwa.git.notRepository', 'This folder is not a Git repository.'),
  feature_disabled: (jt) => jt('remote.pwa.git.off', 'Git is turned off on your PC.'),
  not_repo_toplevel: (jt) => jt('remote.pwa.git.insideRepository', 'This project is a folder inside a larger Git repository. Use your PC.'),
});

const couldNot = (jt) => jt('remote.pwa.git.couldNot', 'Git on your PC could not do that.');

const reasonText = (reason, jt) => (Object.hasOwn(REASONS, reason) ? REASONS[reason](jt) : couldNot(jt));

// The file refusals are the file screens' own; '' is a closed passkey check, after which nothing is said.
function gitProblem(error, jt) {
  const { reason, detail } = error || {};
  if (reason === 'check_needed') return '';
  if (Object.hasOwn(REASONS, detail)) return REASONS[detail](jt);
  const fileRefusal = ['no_file', 'private_file', 'no_folder', 'folder', 'files_off'].includes(detail);
  return !fileRefusal && ['invalid_request', 'not_reachable'].includes(reason) ? couldNot(jt) : problemText(error, jt);
}

// The same words in the shape the shared run screen takes for a failed read.
const readWords = (jt) => Object.fromEntries(Object.keys(REASONS).map((name) => [name, () => REASONS[name](jt)]));

function stateText(state, jt) {
  return (STATES[state] || STATES.modified)(jt);
}

// "5 minutes ago", or '' for a time that cannot be read.
function agoText(at, jt) {
  const seconds = Math.round((Date.now() - new Date(at).getTime()) / 1000);
  if (at === null || at === undefined || !Number.isFinite(seconds)) return '';
  if (seconds < 60) return jt('remote.pwa.git.justNow', 'just now');
  const [size, unit] = [[86400, 'day'], [3600, 'hour'], [60, 'minute']].find(([length]) => seconds >= length);
  return new Intl.RelativeTimeFormat(globalThis.jennyI18n?.tag?.()).format(-Math.floor(seconds / size), unit);
}

module.exports = {
  gitProblem, reasonText, readWords, stateText, agoText,
};
