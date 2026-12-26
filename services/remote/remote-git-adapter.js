'use strict';

// Git from a phone with Full control (row 277, G19), over the service behind the desktop's Git panel, for the folder of
// a chat or a project. The boundary is the one of remote-files-place.js, and here too a private file is only named: its
// change is never shown, and a phone cannot stage or discard it.
//
// - A path counts only while it is in the folder's current status, as on the desktop.
// - Sending says where first: the phone names the branch it showed, and an address other than the one Fetch reads is
//   refused with that address until the owner agrees to it. Nothing here can force a push.
// - What may take long (fetch, pull, push, commit with its hooks) answers at once and is followed through `git.status`.
const { remoteError } = require('./remote-errors');
const { REMOTE_LIMITS } = require('./remote-limits');
const { cleanText, word } = require('./remote-snapshot-projector');
const { commitDiff, hiddenDiff } = require('./remote-files-changes');
const { isPrivatePath, noFile, privateFile } = require('./remote-files-place');
const { createWorkspaceGitChangeSummary } = require('../workspace-git-change-summary');
const { singleFilePathspecs } = require('../workspace-git-executor');

const STATUS_MAX = 500;
const BRANCHES_MAX = 200;
const LOG_MAX = 50;
const COMMIT_FILES_MAX = 200;
// How often a running step asks whether its chat and the owner's switch are still open.
const WATCH_MS = 1000;
const NAMES_MAX = 20;
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv'];
const COMMIT_STATES = Object.freeze({ A: 'added', D: 'deleted', R: 'renamed', C: 'added' });
// Why Git cannot be used here at all, so the phone shows one sentence instead of a screen.
const CLOSED_REASONS = new Set(['feature_disabled', 'not_repo_toplevel']);

const hiddenRow = (row) => isPrivatePath(row.path) || Boolean(row.origPath && isPrivatePath(row.origPath));

function createRemoteGitAdapter({
  backendService, files, onChanged = () => {}, onRightsLost = () => () => {}, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  if (!backendService || !files) throw new TypeError('the Git adapter needs the backend and the files');
  const summary = createWorkspaceGitChangeSummary();
  // The newest long step: { root, action, state, reason, ... }. One at a time.
  let job = null;
  let stop = null;
  let startedBy = '';
  // JB-514: a step stops with the right of the phone that started it.
  const unsubscribe = onRightsLost(({ deviceId }) => { if (deviceId === null || deviceId === startedBy) stop?.abort(); });

  function gitOf(folder) {
    const service = backendService.resolveProjectWorkspaceServices(folder.authority, { sessionId: folder.sessionId })?.workspaceGitService;
    if (!service) throw remoteError('not_reachable', 'git');
    return service;
  }

  // An answer that is not ok, as one word: no message of Git's own reaches a phone.
  function reasonOf(answer) {
    if (answer?.isRepo === false) return 'not_a_repository';
    return word(answer?.reason) || 'git_failed';
  }

  function need(answer) {
    if (answer?.ok === true) return answer;
    throw remoteError('invalid_request', reasonOf(answer).slice(0, 48));
  }

  const nameOf = (value) => cleanText(value, REMOTE_LIMITS.FILE_PATH_MAX);

  function fileRow(row) {
    return {
      path: row.path, state: word(row.state), staged: row.staged === true, unstaged: row.worktree !== ' ',
      ...(row.origPath ? { from: row.origPath } : {}), ...(hiddenRow(row) ? { private: true } : {}),
    };
  }

  function jobFor(folder) {
    if (!job || job.root !== folder.root) return null;
    const { root: _root, ...seen } = job;
    return seen;
  }

  async function status(folder) {
    const git = gitOf(folder);
    const [state, remote] = await Promise.all([git.getStatus(), git.getRemoteState({ withAddresses: true })]);
    if (state?.ok !== true) {
      const reason = reasonOf(state);
      if (reason === 'not_a_repository' || CLOSED_REASONS.has(reason)) return { available: false, reason, job: null };
      need(state);
    }
    const known = remote?.ok === true ? remote : null;
    return {
      available: true,
      branch: nameOf(state.branch), detached: state.detached === true, unborn: state.unborn === true,
      operation: word(state.operation),
      files: state.files.slice(0, STATUS_MAX).map(fileRow),
      truncated: state.truncated === true || state.files.length > STATUS_MAX,
      ahead: known ? known.ahead : 0, behind: known ? known.behind : 0,
      upstream: known ? { state: word(known.upstream.state), remote: nameOf(known.upstream.remote), branch: nameOf(known.upstream.branch) } : { state: 'none', remote: '', branch: '' },
      remotes: known ? known.remotes.map((entry) => ({ name: nameOf(entry.name), address: cleanText(entry.address, 300) })) : [],
      checked_at: known?.checkedAt ?? null,
      job: jobFor(folder),
    };
  }

  // One file's change since the last commit, staged or not, in the shape every other diff of the phone has.
  async function diff(folder, params) {
    const git = gitOf(folder);
    const row = (await rowsOf(git, [params.path]))[0];
    const closed = () => ({ path: row.path, diff: hiddenDiff(row.path) });
    if (hiddenRow(row) || (await files.lookAt(folder, row.path)).hidden) return closed();
    const answer = await summary.getChangeDiff({ gitService: git, root: folder.root, path: row.path });
    if (answer?.ok !== true) throw answer?.reason === 'path_not_changed' ? noFile() : remoteError('not_reachable', 'git');
    if (isPrivatePath(answer.path) || (answer.orig_path && isPrivatePath(answer.orig_path))) return closed();
    // It may have become a link to a private file while it was read.
    if ((await files.lookAt(folder, row.path)).hidden) return closed();
    const { state, staged, unstaged } = fileRow(row);
    if (answer.binary === true) return { path: row.path, state, staged, unstaged, kind: 'other' };
    return { path: row.path, state, staged, unstaged, diff: commitDiff(row.path, answer) };
  }

  // The status rows of these paths, in the order asked; one that is not there now is refused.
  async function rowsOf(git, paths, known = null) {
    const state = known || need(await git.getStatus());
    const byPath = new Map(state.files.map((row) => [row.path, row]));
    return paths.map((path) => {
      const row = byPath.get(path);
      if (!row) throw noFile();
      return row;
    });
  }

  // The rows a phone may change. Git takes a name with everything under it, so where a file became a folder, a private
  // file in there counts as asked for too. Letter case is left out of it: on Windows `sub` is `Sub` too.
  async function openRows(git, paths) {
    const state = need(await git.getStatus());
    // A list that was cut short cannot say what lies under a name, so nothing is changed from here (JB-547).
    if (state.truncated === true) throw privateFile();
    const rows = await rowsOf(git, paths, state);
    const folders = paths.map((path) => `${path}/`.toLowerCase());
    const under = (row) => [row.path, row.origPath].some((name) => name && folders.some((folder) => name.toLowerCase().startsWith(folder)));
    if (rows.some(hiddenRow) || state.files.some((row) => hiddenRow(row) && under(row))) throw privateFile();
    return rows;
  }

  // Both names of a renamed file, or only half of the rename would move.
  async function bothNames(git, paths) {
    const rows = await openRows(git, paths);
    return [...new Set(rows.flatMap((row) => (row.origPath && row.staged ? [row.path, row.origPath] : [row.path])))];
  }

  async function stage(folder, params) {
    const git = gitOf(folder);
    requireIdle();
    const rows = await openRows(git, params.paths);
    need(await git.stage({ paths: rows.map((row) => row.path) }));
    return status(folder);
  }

  async function unstage(folder, params) {
    const git = gitOf(folder);
    requireIdle();
    need(await git.unstage({ paths: await bothNames(git, params.paths) }));
    return status(folder);
  }

  // Tracked files go back to what is staged or committed; new ones go to the recycle bin.
  async function discard(folder, params) {
    const git = gitOf(folder);
    requireIdle();
    const rows = await openRows(git, params.paths);
    const answer = need(await git.discardFiles({ paths: rows.map((row) => row.path) }));
    onChanged();
    return { ...(await status(folder)), failed: answer.failed.slice(0, NAMES_MAX).map((entry) => nameOf(entry.path)) };
  }

  async function log(folder) {
    const answer = need(await gitOf(folder).getLog({ limit: LOG_MAX }));
    return {
      commits: answer.commits.map((entry) => ({
        hash: entry.sha, short: entry.shortSha, author: cleanText(entry.author, 120), at: cleanText(entry.dateISO, 40), subject: cleanText(entry.subject, 300),
      })),
    };
  }

  async function commitFiles(git, hash) {
    const answer = need(await git.getCommitFiles({ hash }));
    return answer.files.map((row) => ({ path: row.path, origPath: row.origPath || null, state: COMMIT_STATES[row.status] || 'modified' }));
  }

  async function commitView(folder, params) {
    const git = gitOf(folder);
    const rows = await commitFiles(git, params.hash);
    if (params.path === undefined) {
      return {
        files: rows.slice(0, COMMIT_FILES_MAX).map((row) => ({ path: row.path, state: row.state, ...(hiddenRow(row) ? { private: true } : {}) })),
        truncated: rows.length > COMMIT_FILES_MAX,
      };
    }
    const row = rows.find((entry) => entry.path === params.path);
    if (!row) throw noFile();
    if (hiddenRow(row)) return { path: row.path, diff: hiddenDiff(row.path) };
    // Of one file only, so no other file of the commit is ever in the text.
    const answer = await git.readWithExec('remoteCommitDiff', async ({ exec }) => {
      const read = await exec(['show', ...DIFF_FLAGS, '-M', '--format=', params.hash, '--', ...singleFilePathspecs(row.path, row.origPath || '')]);
      return read.success ? { ok: true, text: String(read.stdout || '') } : { ok: false, reason: 'git_failed' };
    });
    const { text } = need(answer);
    if (/^Binary files /mu.test(text)) return { path: row.path, kind: 'other' };
    return { path: row.path, diff: commitDiff(row.path, { diff: text, truncated: false }) };
  }

  async function branches(folder) {
    const answer = need(await gitOf(folder).getBranches());
    return { branches: answer.branches.slice(0, BRANCHES_MAX).map(nameOf), current: nameOf(answer.current || ''), detached: answer.detached === true, truncated: answer.branches.length > BRANCHES_MAX };
  }

  async function switchTo(folder, params) {
    const git = gitOf(folder);
    requireIdle();
    const listed = need(await git.getBranches()).branches.includes(params.branch);
    // Only a branch of this list, never a commit or a file that happens to have the name.
    if (params.create === true ? listed : !listed) throw remoteError('invalid_request', params.create === true ? 'branch_exists' : 'no_branch');
    let answer;
    try {
      answer = await git.checkout({ ref: params.branch, createBranch: params.create === true });
    } catch { throw remoteError('invalid_request', 'bad_name'); }
    need(/would be overwritten/i.test(`${answer?.detail || ''} ${answer?.message || ''}`) ? { ok: false, reason: 'would_overwrite' } : answer);
    onChanged();
    return status(folder);
  }

  function requireIdle() {
    if (job?.state === 'running') throw remoteError('session_busy', 'git_busy');
  }

  function isOpen(params) {
    try { files.requireOpen(params); return true; } catch { return false; }
  }

  // Stops a step whose chat was locked down, or whose files were turned off, while it ran (JB-514).
  function watch(params, controller) {
    let timer = null;
    const look = () => {
      if (!isOpen(params)) { controller.abort(); return; }
      timer = setTimer(look, WATCH_MS);
      timer?.unref?.();
    };
    timer = setTimer(look, WATCH_MS);
    timer?.unref?.();
    return () => clearTimer(timer);
  }

  // Runs one long step beside the answer. What it left is kept until the next one starts.
  function start(folder, { params, actor }, action, run) {
    requireIdle();
    const controller = new AbortController();
    const mine = { root: folder.root, action, state: 'running', reason: '' };
    job = mine;
    stop = controller;
    startedBy = actor.device_id;
    const unwatch = watch(params, controller);
    const end = (fields) => {
      unwatch();
      if (stop === controller) stop = null;
      if (job === mine) job = { ...mine, ...fields };
      onChanged();
    };
    void Promise.resolve().then(() => run(controller.signal)).then((answer) => {
      if (answer?.ok === true) { end({ state: 'done', ...(answer.pulled !== undefined ? { pulled: answer.pulled } : {}) }); return; }
      const names = Array.isArray(answer?.files) ? answer.files.filter((path) => !isPrivatePath(path)).slice(0, NAMES_MAX).map(nameOf) : [];
      end({
        state: 'failed', reason: reasonOf(answer),
        ...(answer?.address ? { address: cleanText(answer.address, 300) } : {}),
        ...(names.length ? { files: names } : {}),
      });
    }, (err) => end({ state: 'failed', reason: word(err?.details?.reason) || 'git_failed' }));
    return { job: jobFor(folder) };
  }

  function commit(folder, params, context) {
    const message = params.message.trim();
    if (!message) throw remoteError('invalid_request', 'no_message');
    const git = gitOf(folder);
    return start(folder, { params, actor: context.actor }, 'commit', async (signal) => {
      const answer = await git.commit({ message, signal });
      return answer?.ok === true && answer.committed === false ? { ok: false, reason: answer.reason || 'nothing_to_commit' } : answer;
    });
  }

  function fetch(folder, params, { actor }) {
    const git = gitOf(folder);
    return start(folder, { params, actor }, 'fetch', (signal) => git.fetch({ signal }));
  }

  // As the desktop's Pull: ask the server, then take only what follows on. Both on the branch the phone showed.
  function pull(folder, params, { actor }) {
    const git = gitOf(folder);
    return start(folder, { params, actor }, 'pull', async (signal) => {
      const asked = await git.fetch({ branch: params.branch, signal });
      if (asked?.ok !== true) return asked;
      // The fetch may have taken long: asked again before any file changes (JB-514).
      return signal.aborted || !isOpen(params) ? { ok: false, reason: 'aborted' } : git.pull({ branch: params.branch, signal });
    });
  }

  function push(folder, params, { actor }) {
    const git = gitOf(folder);
    const agreed = params.confirmed_address === undefined ? {} : { confirmedAddress: params.confirmed_address };
    return start(folder, { params, actor }, 'push', (signal) => (params.remote === undefined
      ? git.push({ branch: params.branch, signal, ...agreed })
      : git.publish({ branch: params.branch, remote: params.remote, signal, ...agreed })));
  }

  function stopJob(folder) {
    if (job?.root === folder.root) stop?.abort();
    return { job: jobFor(folder) };
  }

  const { within } = files;
  return Object.freeze({
    handlers: Object.freeze({
      'git.status': within(status),
      'git.diff': within(diff),
      'git.log': within(log),
      'git.commit_view': within(commitView),
      'git.branches': within(branches),
      'git.stage': within(stage),
      'git.unstage': within(unstage),
      'git.discard': within(discard),
      'git.switch': within(switchTo),
      'git.commit': within(commit),
      'git.fetch': within(fetch),
      'git.pull': within(pull),
      'git.push': within(push),
      'git.stop': within(stopJob),
    }),
    // A step a phone started ends with Remote Control; Git leaves the folder as it was, or finished.
    dispose() {
      unsubscribe();
      stop?.abort();
    },
  });
}

module.exports = { createRemoteGitAdapter };
