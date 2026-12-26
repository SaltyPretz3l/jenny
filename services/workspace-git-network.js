'use strict';

/* services/workspace-git-network.js - the Git panel's remote steps (row 269). Only the owner's press starts one:
 * no model tool, no timer and no background fetch reaches this file.
 *
 *   getRemoteState   remotes, how the branch relates to its upstream, last contact (local read)
 *   fetch            `fetch --prune` of one named remote
 *   push             the current branch to its own upstream branch, by explicit refspec
 *   publish          the first push of a branch, to the remote the owner chose
 *   pull             the local half of Pull: `merge --ff-only` to what the last fetch brought,
 *                    through the service's _runWrite. The panel fetches first, so it can
 *                    name the tabs that are unsaved at the moment files change
 *
 * The network part runs under a READ lease (a project switch stops it) and never in the
 * write queue, which staging and Jenny's restore points share. Never a force push: no force
 * flag is ever built, and the explicit refspec makes git ignore a `+` refspec in the
 * repository's own config. Sign-in is git's credential helper or the ssh agent; every
 * password prompt path (terminal, askpass) is closed. */

const { WORKSPACE_GIT_ERROR_CODES } = require('./workspace-git-errors');
const { WORKSPACE_GIT_COMMIT_TIMEOUT_MS } = require('./workspace-git-executor');
const { redactUrlCredentials } = require('./workspace-git-progress');

const NETWORK_TIMEOUT_MS = 10 * 60_000;
// Pull's merge accepts nothing from the repository's config: not a squash
// (branch.<name>.mergeOptions) and not an auto-stash over uncommitted edits. Without
// --no-overwrite-ignore git silently replaces an ignored file, such as .env, that the
// remote started to track.
const FAST_FORWARD_ARGS = Object.freeze(['merge', '--ff-only', '--no-squash', '--no-autostash', '--no-overwrite-ignore']);
const REMOTE_NAME_RE = /^(?!-)[^\s:\\~^?*[\]\u0000-\u001f\u007f]{1,200}$/; // eslint-disable-line no-control-regex
const MAX_REMOTES = 50;
const MAX_UNSAVED_PATHS = 1000;
const MAX_REPORTED_FILES = 20;
const FORBIDDEN_ARG_RE = /^(?:-f|--force.*|--mirror|--delete|-d|--all|--tags|--no-verify|\+.*|:.*)$/;

const FAILURES = [
  ['remote_refused', /\[remote rejected\]|returned error: 403|pre-receive hook declined|protected branch/i],
  ['not_fast_forward', /\[rejected\]|non-fast-forward|\(fetch first\)/i],
  ['auth_required', /terminal prompts disabled|could not read (?:username|password)|authentication failed|invalid username or (?:password|token)|returned error: 401|permission denied \(|host key verification failed/i],
  ['offline', /could not resolve (?:host|hostname|proxy)|failed to connect|couldn't connect|connection (?:timed out|refused|reset|closed)|network is unreachable|no route to host|operation timed out|recv failure/i],
];
const ERROR_CODES = {
  auth_required: WORKSPACE_GIT_ERROR_CODES.AUTH_REQUIRED,
  not_fast_forward: WORKSPACE_GIT_ERROR_CODES.NOT_FAST_FORWARD,
  no_remote: WORKSPACE_GIT_ERROR_CODES.NO_REMOTE,
};

const textOf = (result) => `${result?.stdout || ''}\n${result?.stderr || ''}`;
const linesOf = (text) => String(text || '').split(/\r?\n/).filter(Boolean);

// GIT_TERMINAL_PROMPT and an empty core.askPass stop git asking; the ssh pair stops ssh
// asking. A credential helper's own window is not a prompt of git's and still opens.
function networkEnv() {
  return {
    GIT_TERMINAL_PROMPT: '0',
    SSH_ASKPASS: null,
    SSH_ASKPASS_REQUIRE: 'never',
    // Names where Git Credential Manager keeps sign-ins; it only looks like a credential.
    ...(process.env.GCM_CREDENTIAL_STORE ? { GCM_CREDENTIAL_STORE: process.env.GCM_CREDENTIAL_STORE } : {}),
  };
}

function networkArgs(verb, args) {
  if ((verb !== 'fetch' && verb !== 'push') || args.some((arg) => FORBIDDEN_ARG_RE.test(arg))) {
    throw new Error(`workspace-git network guard: refused "${verb}"`);
  }
  // `ext::<command>` addresses run a program; no repository setting turns them on here (JB-339).
  return ['-c', 'core.askPass=', '-c', 'protocol.ext.allow=never', verb, ...args];
}

// What the owner recognizes: "github.com/owner/repo", never a user name or token.
function displayAddress(url) {
  return redactUrlCredentials(String(url || '').trim())
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^[^\s/@:]+@(?=[^\s/]+:)/, '')
    .replace(/\.git\/?$/, '');
}

// One repository can be reached over HTTPS and SSH: the same place. Anything else (plain http, a folder, a program)
// is only itself, so it never passes for a host of the same name.
function placeOf(url) {
  const web = /^(https|ssh):\/\/(?:[^\s/@]*@)?([^\s/:]+)(?::(\d+))?\/(.+)$/i.exec(url);
  const scp = web ? null : /^(?:[^\s/@:]+@)?([^\s/:]{2,}):(?!\/\/|:)\/?(.+)$/.exec(url);
  if (!web && !scp) return url;
  const usual = { https: '443', ssh: '22' };
  const port = web?.[3] && web[3] !== usual[web[1].toLowerCase()] ? `:${web[3]}` : '';
  return `//${(web ? web[2] : scp[1]).toLowerCase()}${port}/${(web ? web[4] : scp[2]).replace(/\/+$/, '').replace(/\.git$/, '')}`;
}

function hostOf(url) {
  const match = /^(?:https?|ssh|git):\/\/(?:[^\s/@]*@)?([^\s/:]+)/i.exec(url) || /^(?:[^\s/@:]+@)([^\s/:]+):/.exec(url);
  return match ? match[1] : '';
}

function failureReason(result, { push }) {
  if (result.reason === 'aborted' || result.reason === 'timed_out') return result.reason;
  const text = textOf(result);
  // A push that never reached "To <address>", with no fatal connection error, was stopped here
  // by the pre-push hook. Asked first: a hook's own output may say anything.
  if (push && /failed to push some refs/i.test(text) && !/^(?:To |fatal: )|remote end hung up/m.test(text)) return 'hook_failed';
  return FAILURES.find(([, pattern]) => pattern.test(text))?.[0] || 'git_failed';
}

// The files git names between "would be overwritten by merge:" and its advice.
function overwrittenFiles(text) {
  return linesOf(text).filter((line) => /^\t\S/.test(line)).map((line) => line.trim());
}

function normalizeUnsavedPaths(paths) {
  return (Array.isArray(paths) ? paths : [])
    .filter((value) => typeof value === 'string' && value)
    .slice(0, MAX_UNSAVED_PATHS)
    .map((value) => value.replace(/\\/g, '/').replace(/^\.\//, ''));
}

function createWorkspaceGitNetwork(svc) {
  const read = (root, args, signal) => svc._exec(root, args, { signal });
  const lastContact = new Map(); // root -> ms, this session's successful steps
  const fetchHeads = new Map(); // root -> FETCH_HEAD's path, which never changes
  let running = false;

  const ok = (op, fields) => ({ ok: true, available: true, isRepo: true, op, ...fields });
  function fail(op, reason, fields = {}) {
    return {
      ok: false, available: true, isRepo: true, op, reason, message: '',
      ...(ERROR_CODES[reason] ? { error_code: ERROR_CODES[reason] } : {}), ...fields,
    };
  }

  async function remoteNames(root, signal) {
    const r = await read(root, ['remote'], signal);
    if (!r.success) return { failure: r };
    return { names: linesOf(r.stdout).filter((name) => REMOTE_NAME_RE.test(name)).slice(0, MAX_REMOTES) };
  }

  // The current branch against its upstream, from local refs only.
  async function branchState(root, signal) {
    const head = await read(root, ['symbolic-ref', '--quiet', 'HEAD'], signal);
    const ref = head.success ? String(head.stdout || '').trim() : '';
    const none = { branch: '', upstream: { state: 'none', remote: '', branch: '', ref: '' }, pushRemote: '', ahead: 0, behind: 0 };
    if (!ref.startsWith('refs/heads/')) return none;
    const branch = ref.slice('refs/heads/'.length);
    const format = ['%(refname)', '%(upstream)', '%(upstream:remotename)', '%(upstream:remoteref)', '%(upstream:track,nobracket)', '%(push:remotename)'].join('%09');
    const r = await read(root, ['for-each-ref', `--format=${format}`, ref], signal);
    if (!r.success) return { failure: r };
    const row = linesOf(r.stdout).map((line) => line.split('\t')).find((fields) => fields[0] === ref);
    // An unborn branch has no ref yet.
    if (!row) return { ...none, branch };
    const [, trackingRef, remote, remoteRef, track, pushRemote] = row;
    if (!trackingRef || !remote || remote === '.' || !trackingRef.startsWith('refs/remotes/')) return { ...none, branch, pushRemote };
    const upstreamBranch = String(remoteRef || '').replace(/^refs\/heads\//, '');
    let state = 'tracked';
    if (track === 'gone') state = 'gone';
    else if (pushRemote && pushRemote !== remote) state = 'other_remote';
    else if (upstreamBranch !== branch) state = 'other_name';
    const count = (word) => Number(new RegExp(`\\b${word} (\\d+)`).exec(track || '')?.[1]) || 0;
    return { branch, upstream: { state, remote, branch: upstreamBranch, ref: trackingRef }, pushRemote, ahead: count('ahead'), behind: count('behind') };
  }

  // A failed fetch empties FETCH_HEAD but still touches it, so an empty file proves nothing.
  async function lastCheckedAt(root, signal) {
    if (lastContact.has(root)) return lastContact.get(root);
    if (!fetchHeads.has(root)) {
      const r = await read(root, ['rev-parse', '--git-path', 'FETCH_HEAD'], signal);
      if (!r.success) return null;
      fetchHeads.set(root, svc._path.resolve(root, String(r.stdout || '').trim()));
    }
    try {
      const stat = await svc._fs.stat(fetchHeads.get(root));
      return stat.size > 0 ? Math.round(stat.mtimeMs) : null;
    } catch (_error) {
      return null;
    }
  }

  async function remoteUrl(root, name, signal, { push = true } = {}) {
    const r = await read(root, ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', name], signal);
    return r.success ? linesOf(r.stdout) : [];
  }

  function getRemoteState({ withAddresses = false, signal = null } = {}) {
    return svc._withRepo('getRemoteState', async (root, operationSignal) => {
      const [remotes, state, checkedAt] = await Promise.all([
        remoteNames(root, operationSignal), branchState(root, operationSignal), lastCheckedAt(root, operationSignal),
      ]);
      const failure = remotes.failure || state.failure;
      if (failure) return svc._execFailure('getRemoteState', failure);
      const list = await Promise.all(remotes.names.map(async (name) => ({
        name, address: withAddresses === true ? (await remoteUrl(root, name, operationSignal)).map(displayAddress).join(', ') : '',
      })));
      return ok('getRemoteState', { ...state, remotes: list, checkedAt });
    }, { signal });
  }

  async function runNetwork(root, op, verb, args, { signal, onOutput, remote }) {
    const result = await svc._writeExec(root, networkArgs(verb, args), {
      signal, onOutput, endTreeOnOverflow: true, timeoutMs: NETWORK_TIMEOUT_MS, extraEnv: networkEnv(),
    });
    if (result.success) {
      lastContact.set(root, Date.now());
      return {};
    }
    const reason = failureReason(result, { push: verb === 'push' });
    const host = hostOf((await remoteUrl(root, remote, null, { push: verb === 'push' }))[0] || '') || remote;
    return {
      failure: fail(op, reason, {
        host, remote, message: redactUrlCredentials(result.message), detail: redactUrlCredentials(result.detail || result.message),
      }),
    };
  }

  // A mirror-style refspec would let Fetch overwrite local branches.
  async function refspecsAreSafe(root, remote, signal) {
    const r = await read(root, ['config', '--get-all', `remote.${remote}.fetch`], signal);
    return linesOf(r.stdout).every((spec) => spec.startsWith('^') || !spec.includes(':')
      || spec.slice(spec.indexOf(':') + 1).startsWith('refs/remotes/'));
  }

  async function fetchRemote(root, op, remote, options) {
    if (!(await refspecsAreSafe(root, remote, options.signal))) return { failure: fail(op, 'unsafe_refspec', { remote }) };
    return runNetwork(root, op, 'fetch',
      ['--progress', '--prune', '--no-prune-tags', '--no-recurse-submodules', remote], { ...options, remote });
  }

  /* The shared envelope of the network steps: one at a time, a usable remote, and the branch the
   * panel was showing when the button was pressed. `handler` gets the fresh local state. */
  async function step(op, { branch = null, signal = null, onOutput = null, onPhase = null }, handler) {
    if (running) return fail(op, 'busy');
    running = true;
    try {
      return await svc._withRepo(op, async (root, operationSignal) => {
        const [remotes, state] = await Promise.all([remoteNames(root, operationSignal), branchState(root, operationSignal)]);
        const failure = remotes.failure || state.failure;
        if (failure) return svc._execFailure(op, failure);
        if (!remotes.names.length) return fail(op, 'no_remote');
        if (branch !== null && branch !== state.branch) return fail(op, 'branch_changed');
        onPhase?.('network');
        return handler({ root, state, names: remotes.names, options: { signal: operationSignal, onOutput } });
      }, { signal });
    } finally {
      running = false;
    }
  }

  function defaultRemote(state, names) {
    return [state.upstream.remote, state.pushRemote, 'origin'].find((name) => name && names.includes(name)) || names[0];
  }

  function fetch(request = {}) {
    return step('fetch', request, async ({ root, state, names, options }) => {
      const remote = defaultRemote(state, names);
      const { failure } = await fetchRemote(root, 'fetch', remote, options);
      return failure || ok('fetch', { remote });
    });
  }

  async function sendBranch(op, { root, options }, { remote, source, target, setUpstream }) {
    const { failure } = await runNetwork(root, op, 'push', [
      '--progress', '--porcelain', '--no-follow-tags', '--no-recurse-submodules', ...(setUpstream ? ['--set-upstream'] : []),
      remote, `refs/heads/${source}:refs/heads/${target}`,
    ], { ...options, remote });
    // The remote moved since the last look: refresh the counts the panel is about to show.
    if (failure?.reason === 'not_fast_forward') await fetchRemote(root, op, remote, { signal: options.signal, onOutput: null });
    return failure ? { ...failure, branch: target } : ok(op, { remote, branch: target });
  }

  // JB-339: `pushurl` and `pushInsteadOf` can send a push somewhere other than where Fetch reads. The owner is shown
  // the address and says yes to that address; '' when a push goes where they expect, null when git does not say where.
  async function otherPushAddress(root, remote, signal) {
    const [to, from] = await Promise.all([remoteUrl(root, remote, signal), remoteUrl(root, remote, signal, { push: false })]);
    if (!to.length) return null;
    const known = new Set(from.map(placeOf));
    return to.every((url) => known.has(placeOf(url))) ? '' : to.map((url) => redactUrlCredentials(url)).join(', ');
  }

  async function sendConfirmed(op, request, context, refs) {
    const { remote, target } = refs;
    const address = await otherPushAddress(context.root, remote, context.options.signal);
    if (address === null) return fail(op, 'git_failed', { remote });
    if (address && request.confirmedAddress !== address) return fail(op, 'other_address', { remote, branch: target, address });
    return sendBranch(op, context, refs);
  }

  function push(request = {}) {
    return step('push', request, (context) => {
      const { state } = context;
      if (state.upstream.state !== 'tracked') return fail('push', 'not_published');
      return sendConfirmed('push', request, context, { remote: state.upstream.remote, source: state.branch, target: state.upstream.branch });
    });
  }

  function publish(request = {}) {
    return step('publish', request, (context) => {
      const { state, names } = context;
      if (!state.branch || !names.includes(request.remote)) return fail('publish', 'no_remote');
      if (state.upstream.state === 'tracked') return fail('publish', 'already_published');
      return sendConfirmed('publish', request, context, { remote: request.remote, source: state.branch, target: state.branch, setUpstream: true });
    });
  }

  /* Inside the write queue, with every fact read there. Once files start to change there is
   * no Cancel: a checkout stopped midway would leave half of them changed. */
  async function pull({ branch = null, unsavedPaths = [], signal = null, onOutput = null, onPhase = null } = {}) {
    let where = {};
    let pulled = 0;
    const settle = (result) => ({ skipExec: true, result });
    const refuse = (reason, fields) => settle(fail('pull', reason, { ...where, ...fields }));
    const r = await svc._runWrite('pull', {
      buildArgs: async ({ root }) => {
        if (signal?.aborted) return refuse('aborted');
        const state = await branchState(root, null);
        if (state.failure) return settle(svc._execFailure('pull', state.failure));
        const { ref, state: relation, remote, branch: upstreamBranch } = state.upstream;
        if (branch !== null && branch !== state.branch) return refuse('branch_changed');
        if (!ref) return refuse('not_published');
        where = { remote, branch: upstreamBranch };
        if (relation === 'gone') return refuse('upstream_gone');
        if (state.behind && state.ahead) return refuse('not_fast_forward');
        if (!state.behind) return settle(ok('pull', { ...where, pulled }));
        const unsaved = normalizeUnsavedPaths(unsavedPaths);
        if (unsaved.length) {
          const diff = await read(root, ['diff', '--name-only', '--no-renames', '-z', 'HEAD', ref], null);
          if (!diff.success) return settle(svc._execFailure('pull', diff));
          const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
          const incoming = new Set(String(diff.stdout || '').split('\0').filter(Boolean).map(fold));
          const files = unsaved.filter((file) => incoming.has(fold(file)));
          if (files.length) return refuse('unsaved_edits', { files: files.slice(0, MAX_REPORTED_FILES), fileCount: files.length });
        }
        pulled = state.behind;
        onPhase?.('applying');
        return [...FAST_FORWARD_ARGS, ref];
      },
      timeoutMs: WORKSPACE_GIT_COMMIT_TIMEOUT_MS,
      onOutput,
    });
    if (r.ok) return { ...r, ...where, pulled };
    const text = `${r.detail || ''}\n${r.message || ''}`;
    if (!/would be overwritten by merge/i.test(text)) return r;
    const files = overwrittenFiles(r.detail);
    return {
      ...r, reason: 'would_overwrite', untracked: /untracked working tree files/i.test(text),
      files: files.slice(0, MAX_REPORTED_FILES), fileCount: files.length,
    };
  }

  return { getRemoteState, fetch, pull, push, publish };
}

module.exports = {
  FAST_FORWARD_ARGS,
  createWorkspaceGitNetwork,
  displayAddress,
};
