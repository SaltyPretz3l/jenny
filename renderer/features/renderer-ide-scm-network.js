/* renderer/features/renderer-ide-scm-network.js - Fetch, Pull and Push in the Git panel
 * (row 269):
 *
 *   header     one button that shows the next step, and the three actions in the More menu
 *   standing   where the branch stands against the remote, and when that was last checked
 *   slot       progress, a receipt, or a card that says what to do next
 *
 * Nothing here contacts a remote until the owner presses one of these. The panel owns the
 * rendering and routes every `net-*` action here; remote facts are a local read that is
 * asked for only while the panel shows. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeScmNetwork = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const lazy = (globalName, path) => globalThis[globalName] || (typeof require === 'function' ? require(path) : null);
  const { createScmProgress } = lazy('rendererIdeScmProgress', './renderer-ide-scm-progress');

  const RECEIPT_MS = 6000;
  const COPIED_MS = 2000;
  const WATCH_INTERVAL_MS = 2000;
  const OPS = ['fetch', 'pull', 'push'];

  const upstreamName = (state) => `${state.upstream.remote}/${state.upstream.branch}`;
  // Publish covers every branch without a remote branch of its own name.
  const needsPublish = (state) => ['none', 'gone', 'other_name'].includes(state.upstream.state);

  /* Why `op` cannot run now ('' when it can), and what its control says. */
  function describeOp(op, snapshot, state, running) {
    const { ahead, behind } = state;
    const both = ahead > 0 && behind > 0;
    const publish = op === 'push' && needsPublish(state) && !snapshot.unborn && !snapshot.detached;
    const own = { fetch: '', pull: '', push: '' };
    if (snapshot.unborn) own.pull = own.push = jt('ide.scmNetwork.offUnborn', 'Make a first commit first');
    else if (snapshot.detached) own.pull = own.push = jt('ide.scmNetwork.offDetached', 'Switch to a branch first');
    else {
      if (state.upstream.state === 'none') own.pull = jt('ide.scmNetwork.offUnpublished', 'This branch is not on a remote yet');
      else if (state.upstream.state === 'gone') own.pull = jt('ide.scmNetwork.offGone', 'This branch was deleted on the remote');
      else if (both) own.pull = jt('ide.scmNetwork.offDiverged', 'You and the remote both have new commits');
      if (state.upstream.state === 'other_remote') own.push = jt('ide.scmNetwork.offOtherRemote', 'This branch pushes to a different remote than it pulls from. Use the terminal.');
      else if (!publish && both) own.push = jt('ide.scmNetwork.offBehind', 'The remote has commits you do not have yet');
      else if (!publish && !ahead) own.push = jt('ide.scmNetwork.offLevel', 'Nothing to push');
    }
    let off = own[op];
    if (!state.remotes.length) off = jt('ide.scmNetwork.offNoRemote', 'No remote is set up for this project');
    if (running) off = jt('ide.scmNetwork.offBusy', 'Wait for the current step to finish');
    const text = {
      fetch: () => [jt('ide.scmNetwork.fetch', 'Fetch'), jt('ide.scmNetwork.fetchTitle', 'Check the remote for new commits. Your files do not change.')],
      pull: () => [behind && !both ? jt('ide.scmNetwork.pullCount', 'Pull {count}', { count: behind }) : jt('ide.scmNetwork.pull', 'Pull'),
        jt('ide.scmNetwork.pullTitle', 'Get the new commits from the remote')],
      push: () => [ahead && !both ? jt('ide.scmNetwork.pushCount', 'Push {count}', { count: ahead }) : jt('ide.scmNetwork.push', 'Push'),
        jt('ide.scmNetwork.pushTitle', 'Send your commits to the remote')],
      publish: () => [jt('ide.scmNetwork.publish', 'Publish'), jt('ide.scmNetwork.publishTitle', 'Put this branch on the remote for the first time')],
    }[publish && state.remotes.length ? 'publish' : op]();
    return { label: text[0], off, title: off || text[1] };
  }

  function nextOp(snapshot, state) {
    if (!state.remotes.length) return 'push';
    if (snapshot.unborn || snapshot.detached) return 'fetch';
    if (needsPublish(state)) return 'push';
    if (state.behind) return state.ahead ? 'fetch' : 'pull';
    return state.ahead && state.upstream.state === 'tracked' ? 'push' : 'fetch';
  }

  function standingText(state, checked) {
    const { ahead, behind } = state;
    if (!state.remotes.length) return jt('ide.scmNetwork.standingLocal', 'Only on this PC');
    if (state.upstream.state === 'none') return jt('ide.scmNetwork.standingUnpublished', 'Only on this PC: not published yet');
    const branch = upstreamName(state);
    let text;
    if (state.upstream.state === 'gone') text = jt('ide.scmNetwork.standingGone', '{branch} was deleted on the remote', { branch });
    else if (ahead && behind) text = jtn('ide.scmNetwork.standingBoth', ahead, { count: ahead, behind }, '{count} commit to push, {behind} to pull', '{count} commits to push, {behind} to pull');
    else if (ahead) text = jtn('ide.scmNetwork.standingAhead', ahead, { count: ahead, branch }, '{count} commit not on {branch} yet', '{count} commits not on {branch} yet');
    else if (behind) text = jtn('ide.scmNetwork.standingBehind', behind, { count: behind, branch }, '{count} new commit on {branch}', '{count} new commits on {branch}');
    else text = jt('ide.scmNetwork.standingLevel', 'Level with {branch}', { branch });
    return checked ? `${text} · ${jt('ide.scmNetwork.checked', 'checked {time}', { time: checked })}` : text;
  }

  // A branch name may legally hold shell characters, and this line is made to be pasted.
  // No quoting is safe in every shell, so an unusual name gets no command to copy. Nor does one that
  // Git would read as an option: `--upload-pack` runs a program (JB-678).
  function mergeCommand(remote, branch) {
    return [remote, branch].every((name) => /^(?!-)[\w./-]+$/.test(name)) ? ['git', 'pull', '--no-rebase', remote, branch].join(' ') : '';
  }

  // The files a pull would have touched: how many, the first by name, and the rest counted.
  function filesFacts(result) {
    const files = Array.isArray(result.files) ? result.files : [];
    const total = Math.max(1, files.length, Number(result.fileCount) || 0);
    const file = String(files[0] || '').split('/').pop() || jt('ide.scmNetwork.aFile', 'A file');
    return { total, params: { file, count: total - 1 } };
  }

  /* What a refused or failed step says: a card (title, copy, command) or the failure tray
   * (summary, detail), with its actions. */
  function describeFailure(op, r) {
    const host = r.host || r.remote || '';
    const detail = String(r.detail || r.message || '').trim();
    const tray = (summary, actions = []) => ({ summary, detail, actions });
    const retry = { retry: op };
    const touched = filesFacts(r);
    switch (r.reason) {
      case 'not_fast_forward': return {
        title: jt('ide.scmNetwork.divergedTitle', 'You and the remote both have new commits'),
        copy: jt('ide.scmNetwork.divergedCopy', 'Pull only works when the remote is simply ahead, so nothing was changed. Combine the two in the terminal, then push. Any conflicts show up here.'),
        command: mergeCommand(String(r.remote || ''), String(r.branch || '')), actions: ['terminal', 'copy'],
      };
      case 'no_remote': return {
        title: jt('ide.scmNetwork.noRemoteTitle', 'This project has no remote yet'),
        copy: jt('ide.scmNetwork.noRemoteCopy', 'Fetch, Pull and Push need one, such as an empty GitHub repository. Create it there, then connect it from the terminal.'),
        command: ['git', 'remote', 'add', 'origin', jt('ide.scmNetwork.repositoryAddress', '<repository address>')].join(' '), actions: ['terminal', 'copy'],
      };
      case 'would_overwrite': return r.untracked ? {
        title: jt('ide.scmNetwork.untrackedTitle', 'Pull stopped: it would replace a file Git does not track'),
        copy: jtn('ide.scmNetwork.untrackedCopy', touched.total, touched.params,
          '{file} exists only on this PC, and the remote now has a file with that name. Nothing was changed. Move or rename yours, then pull again.',
          '{file} and {count} more exist only on this PC, and the remote now has files with those names. Nothing was changed. Move or rename yours, then pull again.'),
        actions: [retry],
      } : {
        title: jt('ide.scmNetwork.overwriteTitle', 'Pull stopped: it would overwrite your edits'),
        copy: jtn('ide.scmNetwork.overwriteCopy', touched.total, touched.params,
          '{file} has edits that are not committed, and the remote changed it too. Nothing was changed. Commit or shelve your edits, then pull again.',
          '{file} and {count} more have edits that are not committed, and the remote changed them too. Nothing was changed. Commit or shelve your edits, then pull again.'),
        actions: ['shelve', retry],
      };
      case 'unsaved_edits': return {
        title: jt('ide.scmNetwork.unsavedTitle', 'Pull stopped: save your open files first'),
        copy: jtn('ide.scmNetwork.unsavedCopy', touched.total, touched.params,
          '{file} has unsaved edits, and the remote changed it too. Nothing was changed.',
          '{file} and {count} more have unsaved edits, and the remote changed them too. Nothing was changed.'),
        actions: [retry],
      };
      case 'auth_required': return tray(jt('ide.scmNetwork.signIn', 'Git needs you to sign in to {host}. Sign in once from the terminal, then try again.', { host }), ['terminal', retry]);
      case 'offline': return tray(jt('ide.scmNetwork.offline', 'Couldn’t reach {host}. Check your connection, then try again. Your commits are safe on this PC.', { host }), [retry]);
      case 'other_address': return {
        title: jt('ide.scmNetwork.otherAddressTitle', 'This push goes to a different address'),
        copy: jt('ide.scmNetwork.otherAddressCopy', 'This project fetches {remote} from one address but pushes it to the one below. Nothing was sent. Push only if you know this repository.', { remote: r.remote || '' }),
        address: String(r.address || ''), op, remote: String(r.remote || ''), actions: ['push-there', 'dismiss'],
      };
      case 'unsafe_refspec': return tray(jt('ide.scmNetwork.unsafeRefspec', 'This repository’s fetch settings would overwrite local branches, so Jenny did not run it. Use the terminal.'), ['terminal']);
      default: break;
    }
    if (r.reason === 'remote_refused' && op !== 'fetch' && op !== 'pull') return tray(jt('ide.scmNetwork.refused', 'The remote refused this push. Open Git output below to see why.'));
    if (r.reason === 'hook_failed') return tray(jt('ide.scmNetwork.hookBlocked', 'A repository hook blocked this push. Open Git output below to see why.'));
    // Only the network half has the ten-minute limit, and only its answers name a remote.
    if (r.reason === 'timed_out' && r.remote) return tray(jt('ide.scmNetwork.timedOut', 'Git took longer than 10 minutes, so it was stopped.'), [retry]);
    return tray(detail ? jt('ide.scmNetwork.failed', 'Git could not finish this step. Open Git output below to see what it reported.')
      : jt('ide.scmNetwork.failedPlain', 'Git could not finish this step. Try again.'), [retry]);
  }

  function stoppedText(op) {
    return op === 'fetch' || op === 'pull'
      ? jt('ide.scmNetwork.stopped', 'Stopped. Nothing was changed.')
      : jt('ide.scmNetwork.stoppedPush', 'Stopped. Fetch to see whether the push had already arrived.');
  }

  function busyText(op, remote) {
    return {
      fetch: () => [jt('ide.scmNetwork.fetching', 'Fetching…'), jt('ide.scmNetwork.fetchingFrom', 'Checking {remote}…', { remote })],
      pull: () => [jt('ide.scmNetwork.pulling', 'Pulling…'), jt('ide.scmNetwork.pullingFrom', 'Pulling from {remote}…', { remote })],
      push: () => [jt('ide.scmNetwork.pushing', 'Pushing…'), jt('ide.scmNetwork.pushingTo', 'Pushing to {remote}…', { remote })],
      publish: () => [jt('ide.scmNetwork.publishing', 'Publishing…'), jt('ide.scmNetwork.publishingTo', 'Publishing to {remote}…', { remote })],
    }[op]();
  }

  function createIdeScmNetwork(deps) {
    const d = deps || {};
    const { client, store, actionButton, escapeHtml } = d;
    const getHost = typeof d.getHost === 'function' ? d.getHost : () => null;
    const isVisible = typeof d.isVisible === 'function' ? d.isVisible : () => true;
    const rerender = typeof d.rerender === 'function' ? d.rerender : () => {};
    const now = typeof d.now === 'function' ? d.now : () => Date.now();
    const log = typeof d.appendClientLog === 'function' ? d.appendClientLog : () => {};
    const enabled = Boolean(actionButton && client && typeof client.getRemoteState === 'function');
    const progress = createScmProgress({ kind: 'net', client, getHost, actionButton, now });

    let state = null; // the last getRemoteState answer
    let stateKey = '';
    let loading = null;
    let loadedAt = -Infinity;
    let watchTimer = null;
    let generation = 0; // a root switch drops every older answer
    let running = ''; // the op in progress
    let tray = null; // { publish } | a describeFailure result
    let receipt = null;
    let receiptTimer = null;
    let copiedTimer = null;
    let detailsOpen = false;
    let copied = false;
    let focusButton = false; // a control that had focus went away: hand it to the header button

    const snapshot = () => store?.getSnapshot?.() || {};
    const keyOf = (s) => [s.branch, s.detached === true, s.unborn === true, s.ahead, s.behind].join('/');
    const usable = (s) => enabled && s.isRepo === true;
    // Facts about another branch say nothing about this one.
    const current = (s) => (state && (s.detached || state.branch === s.branch) ? state : null);

    async function load() {
      const mine = generation;
      const key = keyOf(snapshot());
      let result = null;
      try {
        result = await client.getRemoteState({});
      } catch (error) {
        log('WARN', 'ide.scm_remote_state_failed', { message: String((error && error.message) || error || '') });
      }
      if (mine !== generation) return;
      stateKey = key;
      loadedAt = now();
      // A failed read keeps the last facts; the next Git change asks again.
      if (result?.ok === true) state = result;
      rerender();
    }
    // One read at a time; a change that arrives during one is caught by the key afterwards.
    function ensureState() {
      if (!usable(snapshot()) || (!isVisible() && !running) || stateKey === keyOf(snapshot())) return loading || Promise.resolve();
      if (!loading) {
        const mine = load().finally(() => {
          if (loading !== mine) return;
          loading = null;
          void ensureState();
        });
        loading = mine;
      }
      return loading;
    }
    async function reload() {
      clearTimeout(watchTimer);
      watchTimer = null;
      await loading;
      stateKey = '';
      return ensureState();
    }
    // Facts that say "no remote" go stale without a sign: `git remote add` moves no ref.
    async function freshFacts() {
      await ensureState();
      if (state && !state.remotes.length) await reload();
      return current(snapshot());
    }

    function clearSlot() {
      clearTimeout(receiptTimer);
      clearTimeout(copiedTimer);
      tray = receipt = null;
      detailsOpen = copied = false;
    }
    function showReceipt(text, kind = 'success') {
      clearSlot();
      receipt = { text, kind };
      receiptTimer = setTimeout(() => { receipt = null; rerender(); }, RECEIPT_MS);
    }

    async function runStep(op, call) {
      if (running) return;
      const s = snapshot();
      const before = current(s);
      if (!before) return;
      const mine = generation;
      const names = before.remotes.map((entry) => entry.name);
      const remote = (op === 'publish' && tray?.remote) || [before.upstream.remote, 'origin'].find((name) => names.includes(name)) || names[0] || '';
      running = op;
      clearSlot();
      const operationId = progress.begin({ title: busyText(op, remote)[1] });
      rerender();
      let result;
      try {
        result = await call({ branch: before.branch, operationId, remote });
      } catch (error) {
        result = { ok: false, reason: 'call_failed', message: String((error && error.message) || error || '') };
      }
      if (mine !== generation) return;
      // Fresh facts first, so the receipt and the standing line never disagree. The refresh
      // may already ask for them through a render; ensureState joins that one read.
      await loading;
      stateKey = '';
      try { await store.refreshNow?.(); } catch (_error) { /* the store reports its own failures */ }
      await ensureState();
      if (mine !== generation) return;
      focusButton = focusButton || holdsFocus();
      progress.end();
      running = '';
      settle(op, result || {}, before);
      rerender();
    }

    function settle(op, r, before) {
      const after = current(snapshot()) || before;
      const where = { remote: after.upstream.remote, branch: after.upstream.branch };
      if (r.ok !== true) {
        if (r.reason === 'aborted') showReceipt(stoppedText(op), 'info');
        else if (r.reason === 'busy') showReceipt(jt('ide.scmNetwork.offBusy', 'Wait for the current step to finish'), 'info');
        else if (['branch_changed', 'not_published', 'already_published', 'upstream_gone'].includes(r.reason)) {
          showReceipt(jt('ide.scmNetwork.branchChanged', 'This branch changed in the meantime, so nothing was done. Check it, then try again.'), 'info');
        } else tray = describeFailure(op, { ...where, ...r });
        return;
      }
      const branch = `${r.remote}/${r.branch}`;
      if (op === 'fetch') {
        if (after.ahead && after.behind) tray = describeFailure(op, { ...where, reason: 'not_fast_forward' });
        else if (!after.ahead && !after.behind) showReceipt(jt('ide.scmNetwork.nothingNew', 'Nothing new on {remote}', { remote: r.remote }));
      } else if (op === 'pull') {
        showReceipt(r.pulled ? jtn('ide.scmNetwork.pulled', r.pulled, { count: r.pulled }, 'Pulled {count} commit', 'Pulled {count} commits')
          : jt('ide.scmNetwork.nothingNew', 'Nothing new on {remote}', { remote: r.remote }));
        if (r.pulled) d.onPulled?.();
      } else if (op === 'publish') {
        showReceipt(jt('ide.scmNetwork.published', 'Published to {branch}', { branch }));
      } else {
        showReceipt(jtn('ide.scmNetwork.pushed', before.ahead, { count: before.ahead, branch }, 'Pushed {count} commit to {branch}', 'Pushed {count} commits to {branch}'));
      }
    }

    // The first push asks where to: the card opens at once and fills in the addresses.
    async function openPublish() {
      const mine = generation;
      clearSlot();
      const names = state.remotes.map((entry) => entry.name);
      const card = { publish: true, branch: state.branch, remotes: null,
        remote: [state.upstream.remote, 'origin'].find((name) => names.includes(name)) || names[0] };
      tray = card;
      rerender();
      getHost()?.querySelector('[data-ide-scm-input="publish-remote"]')?.focus?.();
      let result = null;
      try { result = await client.getRemoteState({ withAddresses: true }); } catch (_error) { /* said below */ }
      if (mine !== generation || tray !== card) return;
      if (result?.ok === true && result.remotes.some((entry) => entry.name === card.remote)) card.remotes = result.remotes;
      else tray = describeFailure('push', { ...(result || {}), reason: 'address_failed' });
      rerender();
    }

    // Unsaved tabs are named after the fetch, when files are about to change: the owner may
    // have typed while it ran. A Cancel that came too late to stop the fetch still counts.
    async function fetchThenPull({ branch, operationId }) {
      const fetched = await client.fetch({ branch, operationId });
      if (fetched?.ok !== true) return fetched;
      if (progress.isCancelling()) return { ok: false, reason: 'aborted' };
      return client.pull({ branch, operationId, unsavedPaths: d.getUnsavedPaths?.() || [] });
    }

    /* Do `op` as its button would, or say why not. The Command Palette comes in here, where
     * nothing was greyed out beforehand. */
    async function run(op) {
      const facts = await freshFacts();
      const s = snapshot();
      if (!usable(s) || !facts || running) return;
      if (!facts.remotes.length) {
        clearSlot();
        tray = { ...describeFailure(op, { reason: 'no_remote' }), untilRemote: true };
        rerender();
        return;
      }
      const { off } = describeOp(op, s, facts, false);
      if (off) {
        showReceipt(off, 'info');
        rerender();
      } else if (op === 'push' && needsPublish(facts)) await openPublish();
      else await runStep(op, op === 'pull' ? fetchThenPull : ({ branch, operationId }) => client[op]({ branch, operationId }));
    }

    async function copyText() {
      const text = tray?.command || tray?.detail;
      const shown = tray;
      if (!text || (await d.copyText?.(text)) === false || tray !== shown) return;
      copied = true;
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => { copied = false; rerender(); }, COPIED_MS);
      rerender();
    }

    function handleAction(action) {
      if (progress.handleAction(action)) return;
      const name = action.slice('net-'.length);
      if (OPS.includes(name)) void run(name);
      else if (name === 'publish' && tray?.publish && tray.remotes) {
        if (tray.branch === snapshot().branch) void runStep('publish', (request) => client.publish(request));
        else { clearSlot(); rerender(); }
      } else if (name === 'push-there' && tray?.address) {
        // A first push that was asked about goes on as the same Publish, to the same remote (JB-399).
        const { address: confirmedAddress, op } = tray;
        void runStep(op, ({ branch, operationId, remote }) => client[op]({ branch, operationId, confirmedAddress, ...(op === 'publish' ? { remote } : {}) }));
      } else if (name === 'dismiss') { focusButton = holdsFocus(); clearSlot(); rerender(); }
      else if (name === 'terminal') d.openTerminal?.();
      else if (name === 'shelve') { clearSlot(); rerender(); d.shelveChanges?.(); }
      else if (name === 'toggle-error-details') { detailsOpen = !detailsOpen; rerender(); }
      else if (name === 'copy' || name === 'copy-error-detail') void copyText();
    }

    function handleInput(target) {
      if (target?.dataset?.ideScmInput !== 'publish-remote' || !tray?.publish) return false;
      tray.remote = String(target.value || '');
      rerender();
      return true;
    }

    /* ── Markup ── */

    const small = (label, action, extra) => actionButton({ variant: 'secondary', size: 'sm', label, dataset: { 'ide-scm-action': action }, ...extra });

    function actionMarkup(action, build) {
      if (action.retry) return build(jt('ide.scmNetwork.tryAgain', 'Try again'), `net-${action.retry === 'publish' ? 'push' : action.retry}`);
      if (action === 'push-there') return build(jt('ide.scmNetwork.pushThere', 'Push there'), 'net-push-there', { variant: 'primary' });
      if (action === 'dismiss') return build(jt('ide.scmProgress.cancel', 'Cancel'), 'net-dismiss');
      if (action === 'terminal') return d.openTerminal ? build(jt('ide.scmNetwork.openTerminal', 'Open terminal'), 'net-terminal') : '';
      if (action === 'shelve') return d.shelveChanges ? build(jt('ide.sourceControl.menuShelve', 'Shelve changes'), 'net-shelve') : '';
      return build(copied ? jt('ide.sourceControl.copied', 'Copied') : jt('ide.scmNetwork.copyCommand', 'Copy command'), 'net-copy');
    }

    function cardMarkup(title, copy, extra, actions) {
      return `<div class="ide-scm-state-card" role="status"><div class="ide-scm-state-title">${escapeHtml(title)}</div>`
        + `<p class="ide-scm-state-copy">${escapeHtml(copy)}</p>${extra}<div class="ide-scm-state-actions">${actions}</div></div>`;
    }

    function publishMarkup() {
      const selectField = lazy('inventorySelectField', '../inventory/select-field');
      const { remotes, remote, branch } = tray;
      const address = remotes?.find((entry) => entry.name === remote)?.address || '';
      const select = selectField({
        id: 'ideScmPublishRemote', label: jt('ide.scmNetwork.remote', 'Remote'), value: remote,
        options: (remotes || state.remotes).map(({ name }) => ({ value: name, label: name })), dataset: { 'ide-scm-input': 'publish-remote' },
      });
      return cardMarkup(jt('ide.scmNetwork.publishCardTitle', 'Publish {branch}?', { branch }),
        jt('ide.scmNetwork.publishCardCopy', 'Its commits are copied to the remote you choose. Anyone who can open that repository can read them.'),
        `${select}<p class="ide-scm-net-address">${escapeHtml(address)}</p>`,
        small(jt('ide.scmNetwork.publish', 'Publish'), 'net-publish', { variant: 'primary', disabled: !address })
          + small(jt('ide.scmProgress.cancel', 'Cancel'), 'net-dismiss'));
    }

    function slotMarkup() {
      if (running) return progress.mountMarkup();
      if (receipt) return `<div class="ide-scm-commit-receipt" role="status"><span class="ide-scm-dot ide-scm-dot--${receipt.kind}" aria-hidden="true"></span><span>${escapeHtml(receipt.text)}</span></div>`;
      if (!tray) return '';
      if (tray.publish) return publishMarkup();
      if (tray.title) {
        const extra = tray.address ? `<p class="ide-scm-net-address">${escapeHtml(tray.address)}</p>` : '';
        return cardMarkup(tray.title, tray.copy, tray.command ? `<pre class="ide-scm-net-command">${escapeHtml(tray.command)}</pre>` : extra,
          tray.actions.filter((action) => action !== 'copy' || tray.command).map((action) => actionMarkup(action, small)).join(''));
      }
      const link = (label, action) => actionButton({ plain: true, className: 'ide-scm-link', label, dataset: { 'ide-scm-action': action } });
      return lazy('rendererIdeScmStatusView', './renderer-ide-scm-status-view').buildErrorBlock(tray, {
        detailsOpen, copied, actionButton, escapeHtml, actionPrefix: 'net-', leadLinks: tray.actions.map((action) => actionMarkup(action, link)).join(''),
      });
    }

    // The header button and the three menu items; empty strings until the facts are in.
    function headerParts(s) {
      const facts = usable(s) ? current(s) : null;
      if (!facts) return { button: '', menuItems: '' };
      const op = nextOp(s, facts);
      const v = describeOp(op, s, facts, Boolean(running));
      const arrow = { fetch: '', pull: '↓', push: '↑' }[op];
      const busy = running ? busyText(running, '')[0] : '';
      const button = actionButton({
        size: 'sm', className: 'ide-scm-net-btn', title: v.title, ariaLabel: busy || `${v.label}. ${v.title}`,
        disabled: Boolean(v.off), ariaBusy: Boolean(busy),
        trustedHtml: busy ? escapeHtml(busy) : (arrow ? `<span aria-hidden="true">${arrow}</span>` : '') + escapeHtml(v.label),
        dataset: { 'ide-scm-action': `net-${op}` },
      });
      const menuItems = OPS.map((name) => {
        const item = describeOp(name, s, facts, Boolean(running));
        return actionButton({ plain: true, className: 'ide-scm-menu-item', role: 'menuitem', label: item.label, title: item.title,
          disabled: Boolean(item.off), dataset: { 'ide-scm-action': `net-${name}` } });
      }).join('') + '<div class="ide-scm-menu-sep" role="separator"></div>';
      return { button, menuItems };
    }

    // The standing line and the slot, under the header.
    function bodyMarkup(s) {
      const facts = usable(s) ? current(s) : null;
      if (!facts) return running ? `<div class="ide-scm-net-slot">${slotMarkup()}</div>` : '';
      // A card about a missing remote, or about another branch, is over once that changed.
      if ((tray?.publish && tray.branch !== facts.branch) || (tray?.untilRemote && facts.remotes.length)) clearSlot();
      const history = lazy('rendererIdeCommitHistory', './renderer-ide-commit-history');
      const checked = facts.checkedAt ? history.formatRelativeTime(new Date(facts.checkedAt).toISOString(), now()) : '';
      const connect = !facts.remotes.length && !tray
        ? actionButton({ plain: true, className: 'ide-scm-link', label: jt('ide.scmNetwork.connect', 'Connect a remote'), dataset: { 'ide-scm-action': 'net-fetch' } }) : '';
      // No upstream to compare with: a detached HEAD or an unborn branch.
      const standing = facts.remotes.length && (s.detached || s.unborn) ? '' : `<div class="ide-scm-net-line"><span>${escapeHtml(standingText(facts, checked))}</span>${connect}</div>`;
      return `${standing}<div class="ide-scm-net-slot">${slotMarkup()}</div>`;
    }

    /* ── Focus: the panel replaces this region whole, so the focused control is found again. ── */

    const focusedAction = () => {
      const el = getHost()?.ownerDocument?.activeElement;
      return el && getHost().contains(el) ? String(el.dataset?.ideScmAction || el.dataset?.ideScmInput || '') : '';
    };
    const holdsFocus = () => /^(?:net-|publish-)/.test(focusedAction());

    function restoreFocus(action) {
      const host = getHost();
      if (!host || (!focusButton && !/^(?:net-|publish-)/.test(action))) return;
      const active = host.ownerDocument.activeElement;
      if (active && active !== host.ownerDocument.body) { focusButton = false; return; }
      const same = action && !focusButton
        ? host.querySelector(`.ide-scm-net-slot [data-ide-scm-action="${action}"]:not([disabled]), [data-ide-scm-input="${action}"], .ide-scm-net-btn[data-ide-scm-action="${action}"]:not([disabled])`) : null;
      const target = same || host.querySelector('.ide-scm-net-btn:not([disabled])');
      focusButton = !target; // wait for the button to come back
      target?.focus();
    }

    return {
      headerParts,
      bodyMarkup,
      handleAction,
      handleInput,
      run,
      focusedAction,
      // After every panel paint: the live block, the focus, and facts for a changed branch.
      afterRender(focused = '') {
        progress.paint();
        restoreFocus(focused);
        void ensureState();
      },
      // The owner pressed Refresh.
      refresh() { if (usable(snapshot())) void reload(); },
      // The watcher saw .git change, which staging and hooks do in bursts: one read per
      // interval, and none during a step, which reads the facts itself when it ends.
      watch() {
        if (running || watchTimer || !usable(snapshot())) return;
        const wait = loadedAt + WATCH_INTERVAL_MS - now();
        if (wait <= 0) void reload();
        else watchTimer = setTimeout(() => { watchTimer = null; void reload(); }, wait);
      },
      resetForRoot() {
        generation += 1;
        progress.end();
        clearSlot();
        clearTimeout(watchTimer);
        watchTimer = null;
        loadedAt = -Infinity;
        running = '';
        state = null;
        stateKey = '';
        loading = null;
        focusButton = false;
      },
      dispose() {
        generation += 1;
        progress.end();
        clearSlot();
        clearTimeout(watchTimer);
      },
    };
  }

  return { createIdeScmNetwork, mergeCommand };
});
