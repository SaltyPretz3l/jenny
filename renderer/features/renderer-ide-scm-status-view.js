/* renderer/features/renderer-ide-scm-status-view.js - the Source Control panel's
 * status chrome, split out of renderer-ide-source-control-panel.js at its size
 * ceiling:
 *
 *   header     the clickable branch button, the next network step's button (built by
 *              renderer-ide-scm-network.js), Refresh and the "More" menu
 *   states     Checking, subfolder-of-a-repo, unverified config and status-read
 *              failures, instead of "Source control isn't available"
 *   banner     an in-progress merge / rebase / cherry-pick / revert
 *   commit     the typed commit-failure diagnosis with its collapsed Git output,
 *              the success receipt and the stage cue; the "Write message" run
 *
 * Markup builders plus three small controllers (menu, commit feedback, message writer); the panel owns state and
 * routes the data-ide-scm-action clicks. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeScmStatusView = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  const BRANCH_ICON = '<svg class="ide-scm-branch-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"'
    + ' focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">'
    + '<circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="5.5" r="1.6"/>'
    + '<path d="M4.5 5.1v5.8M11.5 7.1c0 2.4-2 3.2-5.4 4"/></svg>';
  const REFRESH_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"'
    + ' fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.5v3h-3"/></svg>';
  const MORE_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"'
    + ' fill="currentColor"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></svg>';

  const dot = (kind) => `<span class="ide-scm-dot ide-scm-dot--${kind}" aria-hidden="true"></span>`;

  function branchLabelMarkup(snapshot, escapeHtml) {
    if (snapshot.detached === true) {
      return { cls: ' ide-scm-branch--detached', head: 'detached',
        title: jt('ide.sourceControl.detachedHeadTitle', 'Detached HEAD — new commits aren’t on any branch and can be lost. Create a branch to keep your work.'),
        text: jt('ide.sourceControl.detachedHead', '⚠ Detached HEAD') };
    }
    if (snapshot.unborn === true) {
      return { cls: ' ide-scm-branch--unborn', head: 'unborn',
        title: jt('ide.sourceControl.noCommitsTitle', 'No commits yet — your first commit will start the history.'),
        text: jt('ide.sourceControl.noCommitsOnBranch', 'No commits yet on {branch}', { branch: snapshot.branch || jt('ide.sourceControl.thisBranch', 'this branch') }) };
    }
    return { cls: '', head: 'branch', title: jt('ide.sourceControl.switchBranchTitle', 'Current branch — switch or create a branch'),
      text: snapshot.branch || jt('ide.sourceControl.noBranch', '(no branch)') };
  }

  // The header: branch button on the left, Refresh and More on the right. With no
  // header actions wired the branch stays plain text (graceful degrade).
  function buildHeaderMarkup(snapshot, opts) {
    const o = opts || {};
    const escapeHtml = o.escapeHtml;
    const actionButton = o.actionButton;
    const label = branchLabelMarkup(snapshot, escapeHtml);
    const inner = BRANCH_ICON + `<span class="ide-scm-branch-name">${escapeHtml(label.text)}</span>`;
    const actions = o.actions || {};
    if (!actionButton || !actions.switchBranch) {
      return `<div class="ide-scm-header"><div class="ide-scm-branch${label.cls}" data-git-head="${label.head}" title="${escapeHtml(label.title)}">${inner}</div></div>`;
    }
    const branchBtn = actionButton({
      plain: true,
      className: `ide-scm-branch ide-scm-branch-btn${label.cls}`,
      title: label.title,
      ariaHaspopup: 'dialog',
      attrs: { 'data-git-head': label.head },
      dataset: { 'ide-scm-action': 'open-branches' },
      trustedHtml: inner + '<span class="inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span>',
    });
    const refreshLabel = jt('ide.sourceControl.refreshStatus', 'Refresh Git status');
    const refresh = actionButton({
      plain: true, className: 'ide-scm-icon-btn', title: refreshLabel, ariaLabel: refreshLabel,
      dataset: { 'ide-scm-action': 'refresh-scm' }, trustedHtml: REFRESH_ICON,
    });
    return `<div class="ide-scm-header">${branchBtn}${o.network?.button || ''}<div class="ide-scm-header-actions">${refresh}${buildMenuMarkup(snapshot, o)}</div></div>`;
  }

  function buildMenuMarkup(snapshot, o) {
    const actionButton = o.actionButton;
    const actions = o.actions || {};
    const moreLabel = jt('ide.sourceControl.moreActions', 'More Git actions');
    const trigger = actionButton({
      plain: true, className: 'ide-scm-icon-btn ide-scm-more', title: moreLabel, ariaLabel: moreLabel,
      ariaHaspopup: 'menu', ariaExpanded: o.menuOpen ? 'true' : 'false',
      dataset: { 'ide-scm-action': 'toggle-scm-menu' }, trustedHtml: MORE_ICON,
    });
    if (!o.menuOpen) return `<div class="ide-scm-more-wrap">${trigger}</div>`;
    const item = (key, action, text, extra) => (actions[key] ? actionButton(Object.assign({
      plain: true, className: 'ide-scm-menu-item', role: 'menuitem', label: text,
      dataset: { 'ide-scm-action': action },
    }, extra || {})) : '');
    const unborn = snapshot.unborn === true;
    const items = item('switchBranch', 'open-branches', jt('ide.sourceControl.menuSwitchBranch', 'Switch or create branch…'))
      + item('undoLastCommit', 'scm-undo-commit', jt('ide.sourceControl.menuUndoCommit', 'Undo last commit'),
        unborn ? { disabled: true, title: jt('ide.sourceControl.noCommitToUndo', 'No commit to undo yet') } : null)
      + item('shelve', 'scm-shelve', jt('ide.sourceControl.menuShelve', 'Shelve changes'))
      + item('restoreShelved', 'scm-restore-shelved', jt('ide.sourceControl.menuRestoreShelved', 'Restore shelved changes'))
      + item('deleteBranch', 'scm-delete-branch', jt('ide.sourceControl.menuDeleteBranch', 'Delete branch…'));
    return `<div class="ide-scm-more-wrap">${trigger}<div class="ide-scm-menu" role="menu" aria-label="${o.escapeHtml(moreLabel)}">${o.network?.menuItems || ''}${items}</div></div>`;
  }

  // F4: an in-progress operation, above the file groups.
  function buildOperationBanner(snapshot, conflictCount, escapeHtml) {
    const op = snapshot && snapshot.operation;
    let text = '';
    if (op === 'merge') {
      text = conflictCount > 0
        ? jt('ide.sourceControl.opMergeConflicts', 'Merge in progress — resolve the conflicted files below, then commit.')
        : jt('ide.sourceControl.opMergeResolved', 'Merge in progress — all conflicts resolved. Commit to finish the merge.');
    } else if (op === 'rebase') {
      text = jt('ide.sourceControl.opRebase', 'Rebase in progress — resolve conflicts below, then continue in the terminal.');
    } else if (op === 'cherry-pick') {
      text = jt('ide.sourceControl.opCherryPick', 'Cherry-pick in progress — resolve conflicts or commit to finish.');
    } else if (op === 'revert') {
      text = jt('ide.sourceControl.opRevert', 'Revert in progress — resolve conflicts or commit to finish.');
    }
    return text ? `<div class="ide-scm-op-banner" role="status" data-git-operation="${escapeHtml(op)}">${dot('info')}<span>${escapeHtml(text)}</span></div>` : '';
  }

  function retryButton(actionButton, label) {
    return actionButton ? actionButton({
      variant: 'secondary', size: 'sm', className: 'ide-scm-retry',
      label: label || jt('ide.sourceControl.retryCheck', 'Retry check'),
      dataset: { 'ide-scm-action': 'retry-status' },
    }) : '';
  }

  function stateCard(kind, title, copy, opts) {
    const escapeHtml = opts.escapeHtml;
    return `<div class="ide-scm-state-card" role="status" data-ide-scm-state="${kind}">`
      + `<div class="ide-scm-state-title">${escapeHtml(title)}</div>`
      + (copy ? `<p class="ide-scm-state-copy">${escapeHtml(copy)}</p>` : '')
      + `<div class="ide-scm-state-actions">${retryButton(opts.actionButton)}</div></div>`;
  }

  // F3: the panel-wide state shown instead of the file list, or '' when the
  // snapshot is a usable repo status (a refresh failure over a prior list is the
  // separate buildRefreshFailedBanner).
  function buildStateCard(snapshot, opts) {
    const o = opts || {};
    const escapeHtml = o.escapeHtml;
    const s = snapshot || {};
    if (s.loading === true && s.loadedOnce !== true) {
      return `<div class="ide-scm-checking" role="status" data-ide-scm-state="checking">${dot('busy')}<span>${escapeHtml(jt('ide.sourceControl.checking', 'Checking Git status…'))}</span></div>`;
    }
    if (s.errorReason === 'not_repo_toplevel') {
      return stateCard('subfolder', jt('ide.sourceControl.subfolderTitle', 'Open the repository root to use Git'),
        jt('ide.sourceControl.subfolderCopy', 'This folder is inside a Git repository, but Jenny only runs Git actions from the top-level folder so changes stay scoped.'), o);
    }
    if (s.errorReason === 'config_unverified') {
      return stateCard('config', jt('ide.sourceControl.configTitle', 'Git configuration could not be verified'), s.errorMessage || '', o);
    }
    if (s.errorReason === 'status_failed' && s.isRepo !== true) {
      return stateCard('status-failed', jt('ide.sourceControl.statusFailedTitle', 'Couldn’t read Git status'), s.errorMessage || '', o);
    }
    return '';
  }

  // A refresh that failed while an earlier list is still shown: never pretend clean.
  function buildRefreshFailedBanner(snapshot, opts) {
    const o = opts || {};
    if (!snapshot || snapshot.errorReason !== 'status_failed' || snapshot.isRepo !== true) return '';
    const retry = o.actionButton ? o.actionButton({
      plain: true, className: 'ide-scm-link', label: jt('ide.sourceControl.retry', 'Retry'),
      dataset: { 'ide-scm-action': 'retry-status' },
    }) : '';
    return `<div class="ide-scm-partial-notice ide-scm-refresh-failed" role="status"><span>${o.escapeHtml(jt('ide.sourceControl.refreshFailed', 'Git status could not be refreshed — showing the last known state.'))}</span> ${retry}</div>`;
  }

  const FAILURE_COPY = {
    nothing_to_commit: () => jt('ide.sourceControl.nothingStaged', 'Nothing staged to commit yet.'),
    nothing_to_amend: () => jt('ide.sourceControl.nothingToAmend', 'There’s no previous commit to amend yet.'),
    timed_out: () => jt('ide.sourceControl.commitTimedOut', 'Commit timed out after 15 minutes — a repository hook (like pre-commit) is still running or stuck.'),
    hook_failed: () => jt('ide.sourceControl.commitHookFailed', 'A repository hook blocked this commit. Open Git output below to see why, then try again.'),
    identity_missing: () => jt('ide.sourceControl.commitIdentityMissing', 'Git needs your name and email before committing. Run: git config --global user.name "Your Name" and git config --global user.email "you@example.com".'),
    lock_held: () => jt('ide.sourceControl.commitLockHeld', 'Another Git process is using this repository (.git/index.lock exists). Wait a moment and try again.'),
    signing_failed: () => jt('ide.sourceControl.commitSigningFailed', 'Commit signing failed. Check your GPG/SSH signing setup or commit from the terminal.'),
    not_repo_toplevel: () => jt('ide.sourceControl.commitNotToplevel', 'Open the repository root folder before committing.'),
    message_too_long: () => jt('ide.sourceControl.commitMessageTooLong', 'Commit message is too long (10,000-character limit).'),
  };

  // F1: a failed commit result -> { reason, summary, detail }. detail is the
  // masked Git output (multi-line) when the backend sent one, else its message.
  function describeCommitFailure(result) {
    const r = result || {};
    const reason = typeof r.reason === 'string' ? r.reason : '';
    const copy = FAILURE_COPY[reason];
    const summary = copy ? copy() : jt('ide.sourceControl.commitFailedGeneric', 'Commit failed. Open Git output below to see what Git reported.');
    const detail = String((typeof r.detail === 'string' && r.detail) || (typeof r.message === 'string' && r.message) || '').trim();
    return { reason, summary, detail };
  }

  // D1 A: one soft tray: a danger dot + the plain-English summary, then a
  // collapsed "Show Git output" toggle and "Copy output" when there is output.
  // The network slot shows its own with an action prefix and its next steps first.
  function buildErrorBlock(errorState, opts) {
    const o = opts || {};
    const escapeHtml = o.escapeHtml;
    if (!errorState || !errorState.summary) return '';
    const detail = String(errorState.detail || '');
    const prefix = o.actionPrefix || '';
    let foot = o.leadLinks ? `<div class="ide-scm-error-foot">${o.leadLinks}</div>` : '';
    if (detail && o.actionButton) {
      const toggleLabel = o.detailsOpen ? jt('ide.sourceControl.hideGitOutput', 'Hide Git output') : jt('ide.sourceControl.showGitOutput', 'Show Git output');
      const toggle = o.actionButton({
        plain: true, className: 'ide-scm-link', ariaExpanded: o.detailsOpen ? 'true' : 'false',
        label: toggleLabel, // no title: a tooltip repeating the label covers the failure sentence above
        trustedHtml: escapeHtml(toggleLabel)
          + '<span class="inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span>',
        dataset: { 'ide-scm-action': `${prefix}toggle-error-details` },
      });
      const copy = o.actionButton({
        plain: true, className: 'ide-scm-link',
        label: o.copied ? jt('ide.sourceControl.copied', 'Copied') : jt('ide.sourceControl.copyOutput', 'Copy output'),
        dataset: { 'ide-scm-action': `${prefix}copy-error-detail` },
      });
      foot = `<div class="ide-scm-error-foot">${o.leadLinks || ''}${toggle}${copy}</div>`
        + (o.detailsOpen ? `<pre class="ide-scm-error-log">${escapeHtml(detail)}</pre>` : '');
    }
    return `<div class="ide-scm-error-block" role="status"><div class="ide-scm-error-head">${dot('danger')}<span class="ide-scm-error-summary">${escapeHtml(errorState.summary)}</span></div>${foot}</div>`;
  }

  // F6: the success receipt.
  function buildSuccessReceipt(success, escapeHtml) {
    if (!success) return '';
    if (success.stopped) {
      return `<div class="ide-scm-commit-receipt" role="status">${dot('info')}<span>${escapeHtml(jt('ide.sourceControl.commitStopped', 'Commit stopped. Your message and staged files are kept.'))}</span></div>`;
    }
    const sha = String(success.shortSha || '');
    let text;
    if (success.amended) {
      text = sha ? jt('ide.sourceControl.amendedSha', 'Amended {sha}', { sha }) : jt('ide.sourceControl.amendedPlain', 'Last commit amended');
    } else {
      text = sha ? jt('ide.sourceControl.committedSha', 'Committed {sha}', { sha }) : jt('ide.sourceControl.committedPlain', 'Committed');
    }
    return `<div class="ide-scm-commit-receipt" role="status">${dot('success')}<span>${escapeHtml(text)}</span></div>`;
  }

  // D2 A: nothing staged yet but there are changes.
  function buildStageCue(opts) {
    const o = opts || {};
    const stageAll = o.actionButton ? o.actionButton({
      plain: true, className: 'ide-scm-link', label: jt('ide.sourceControl.stageAllLink', 'Stage all'),
      dataset: { 'ide-scm-action': 'stage-all' },
    }) : '';
    return `<div class="ide-scm-stage-cue"><span>${o.escapeHtml(jt('ide.sourceControl.stageToCommit', 'Stage files to commit'))}</span>${stageAll}</div>`;
  }

  // The commit box's one feedback region, between the options and the buttons:
  // the progress block's mount while committing, else the error tray, a hint, the
  // receipt and the stage cue. It holds no input, so the panel may replace it whole.
  function buildCommitFeedback(state, opts) {
    const s = state || {};
    const o = opts || {};
    if (s.committing) return o.progressMarkup || '';
    return buildErrorBlock(s.error, { detailsOpen: s.detailsOpen, copied: s.copied, actionButton: o.actionButton, escapeHtml: o.escapeHtml })
      + (s.hint ? `<div class="ide-scm-commit-hint" role="status">${o.escapeHtml(s.hint)}</div>` : '')
      + buildSuccessReceipt(s.success, o.escapeHtml)
      + (s.stageCue ? buildStageCue(o) : '');
  }

  // Backend truncation and panel-list capping show persistent notices so
  // partial data is never presented as complete.
  function buildPartialNotices(snapshot, omitted, escapeHtml) {
    const notice = (text) => `<div class="ide-scm-partial-notice" role="status">${escapeHtml(text)}</div>`;
    return (snapshot.truncated === true ? notice(jt('ide.sourceControl.statusTruncated', 'Status was truncated for a very large working tree — some files may be missing until it’s resolved.')) : '')
      + (omitted ? notice(jtn('ide.sourceControl.omittedChangedFiles', omitted, { count: omitted }, '{count} more changed file not shown — stage or commit some changes to see the rest.', '{count} more changed files not shown — stage or commit some changes to see the rest.')) : '');
  }

  // "Write message": onWriteMessage may resolve a plain string or a { ok, message }
  // shape; a non-ok shape (model unavailable / failure) yields no message.
  function extractGeneratedMessage(result) {
    if (typeof result === 'string') return result.trim();
    if (result && typeof result.message === 'string' && result.ok !== false) return result.message.trim();
    return '';
  }

  // When the staged diff overflowed the model's input cap, the backend forwards a
  // deterministic truncation summary: the message was written from a partial view.
  function writeTruncationNotice(result) {
    if (!result || result.truncated !== true) return '';
    const omitted = Number(result.omittedFiles) || 0;
    if (omitted > 0) {
      return jtn('ide.sourceControl.stagedDiffOmittedFiles', omitted, { count: omitted }, 'Heads up: the staged diff was large — {count} file not shown to the model. Review the generated message.', 'Heads up: the staged diff was large — {count} files not shown to the model. Review the generated message.');
    }
    return jt('ide.sourceControl.stagedDiffTruncated', 'Heads up: the staged diff was large and was truncated before the model saw it. Review the generated message.');
  }

  // A no-message outcome -> a hint the user can act on. An empty model response
  // is NOT the same as an unloaded model, so they get distinct guidance.
  function writeFailureHint(result) {
    const reason = result && typeof result.reason === 'string' ? result.reason : '';
    if (reason === 'empty_message') return jt('ide.sourceControl.emptyGeneratedMessage', 'The model returned an empty message — try again.');
    if (reason === 'model_not_loaded' || reason === 'sidecar_not_ready' || reason === 'sidecar_unavailable') {
      return jt('ide.sourceControl.modelUnavailable', 'Could not write a message — is the local model loaded?');
    }
    return jt('ide.sourceControl.writeMessageFailed', 'Could not write a message — please try again.');
  }

  /* The "Write message" run: the staged diff, one off-transcript generation, then the message
   * or a hint. One at a time; reset() (a root switch) drops an answer still on its way. */
  function createScmMessageWriter(deps) {
    const { getDiff, writeMessage, rerender, onMessage, onHint, appendClientLog } = deps;
    let writing = false;
    let epoch = 0;

    async function attempt(event, call) {
      try {
        return await call();
      } catch (error) {
        appendClientLog('WARN', event, { message: String((error && error.message) || error || '') });
        return null;
      }
    }
    async function run() {
      if (writing || !getDiff || !writeMessage) return;
      writing = true;
      onHint('');
      const mine = epoch;
      rerender();
      const diffResult = await attempt('ide.scm_write_message_diff_failed', getDiff);
      if (mine !== epoch) return;
      const diff = diffResult && typeof diffResult.diff === 'string' ? diffResult.diff : '';
      if (diff.trim()) {
        const result = await attempt('ide.scm_write_message_failed', () => writeMessage(diff));
        if (mine !== epoch) return;
        const generated = extractGeneratedMessage(result);
        // Intentional overwrite: the click is an explicit request to generate, so a
        // SUCCESSFUL result replaces whatever was typed; a failure keeps the draft.
        if (generated) onMessage(generated);
        onHint(generated ? writeTruncationNotice(result) : writeFailureHint(result));
      } else {
        onHint(jt('ide.sourceControl.noStagedChangesToSummarize', 'No staged changes to summarize — stage some files first.'));
      }
      writing = false;
      rerender();
    }
    return { run, isWriting: () => writing, reset() { epoch += 1; writing = false; } };
  }

  // F6/F7: the primary button's idle or busy label.
  function commitButtonLabel(state) {
    const s = state || {};
    if (s.committing) return jt('ide.sourceControl.committing', 'Committing…');
    if (s.amend) {
      return s.stagedCount > 0
        ? jt('ide.sourceControl.amendCommitCount', 'Amend commit ({count})', { count: s.stagedCount })
        : jt('ide.sourceControl.amendCommit', 'Amend commit');
    }
    if (s.mergeInProgress && !s.stagedCount) return jt('ide.sourceControl.commitMerge', 'Commit merge');
    if (s.stagedCount > 0) return jt('ide.sourceControl.commitCount', 'Commit ({count})', { count: s.stagedCount });
    return jt('ide.sourceControl.commit', 'Commit');
  }

  // The commit box's failure / receipt state (spec C6) and its two timers: the
  // receipt clears after 6 s, "Copied" after 2 s; both are cancelled by clear().
  function createCommitFeedback(deps) {
    const d = deps || {};
    const rerender = typeof d.rerender === 'function' ? d.rerender : () => {};
    const focusAction = (action) => (typeof d.getHost === 'function' ? d.getHost() : null)?.querySelector(`[data-ide-scm-action="${action}"]`)?.focus?.();
    let error = null;
    let detailsOpen = false;
    let copied = false;
    let success = null;
    let successTimer = null;
    let copiedTimer = null;
    let epoch = 0;

    function clearSuccess() {
      clearTimeout(successTimer);
      successTimer = null;
      success = null;
    }
    function clear() {
      clearSuccess();
      clearTimeout(copiedTimer);
      copiedTimer = null;
      error = null;
      detailsOpen = false;
      copied = false;
      epoch += 1;
    }
    // A commit the owner stopped is not a failure: it leaves a receipt, not a tray.
    function fail(result) {
      if (result?.reason === 'aborted') {
        showReceipt({ stopped: true });
        return;
      }
      clear();
      error = describeCommitFailure(result);
    }
    function succeed(result) {
      showReceipt({ amended: result && result.amended === true, shortSha: String((result && result.shortSha) || '') });
    }
    function showReceipt(next) {
      clear();
      success = next;
      successTimer = setTimeout(() => { successTimer = null; success = null; rerender(); }, 6000);
    }
    function toggleDetails() {
      detailsOpen = !detailsOpen;
      rerender();
      focusAction('toggle-error-details');
    }
    async function copy() {
      const text = error && (error.detail || error.summary);
      if (!text || typeof d.copyText !== 'function') return;
      const token = epoch;
      let ok = false;
      try {
        ok = (await d.copyText(text)) !== false;
      } catch (err) {
        d.appendClientLog?.('WARN', 'ide.scm_copy_output_failed', { message: String((err && err.message) || err || '') });
      }
      if (!ok || token !== epoch) return;
      copied = true;
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => { copiedTimer = null; copied = false; rerender(); }, 2000);
      rerender();
      focusAction('copy-error-detail');
    }
    return {
      fail,
      succeed,
      clear,
      clearSuccess,
      toggleDetails,
      copy,
      hasSuccess: () => Boolean(success),
      state: () => ({ error, detailsOpen, copied, success }),
    };
  }

  // The "More" menu's dismissal: outside click and Escape close it, and focus
  // goes back to the trigger. Listeners exist only while the menu is open.
  function createScmMenuController(deps) {
    const d = deps || {};
    const getHost = typeof d.getHost === 'function' ? d.getHost : () => null;
    const rerender = typeof d.rerender === 'function' ? d.rerender : () => {};
    let open = false;
    let doc = null;

    function onDocPointer(event) {
      const host = getHost();
      const target = event && event.target;
      if (host && target && typeof target.closest === 'function' && target.closest('.ide-scm-more-wrap') && host.contains(target)) return;
      close();
    }
    // Escape closes (and stops there, so no outer pane also handles it); the
    // arrow keys, Home and End move between the enabled items.
    function onDocKey(event) {
      if (!event) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        close({ focusTrigger: true });
        return;
      }
      const items = Array.from(getHost()?.querySelectorAll('.ide-scm-menu-item:not([disabled])') || []);
      const index = items.indexOf(getHost()?.ownerDocument?.activeElement);
      const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
      if (next === undefined || !items.length) return;
      event.preventDefault();
      items[(next + items.length) % items.length].focus();
    }
    function detach() {
      if (!doc) return;
      doc.removeEventListener('pointerdown', onDocPointer, true);
      doc.removeEventListener('keydown', onDocKey, true);
      doc = null;
    }
    function attach() {
      const host = getHost();
      doc = host && host.ownerDocument ? host.ownerDocument : null;
      if (!doc) return;
      doc.addEventListener('pointerdown', onDocPointer, true);
      doc.addEventListener('keydown', onDocKey, true);
    }
    function close(opts) {
      if (!open) return;
      open = false;
      detach();
      rerender();
      if (opts && opts.focusTrigger) getHost()?.querySelector('[data-ide-scm-action="toggle-scm-menu"]')?.focus?.();
    }
    function toggle() {
      if (open) {
        close({ focusTrigger: true });
        return;
      }
      open = true;
      attach();
      rerender();
      getHost()?.querySelector('.ide-scm-menu-item:not([disabled])')?.focus?.();
    }
    return {
      isOpen: () => open,
      toggle,
      close,
      dispose() { open = false; detach(); },
    };
  }

  return {
    buildHeaderMarkup,
    buildOperationBanner,
    buildStateCard,
    buildRefreshFailedBanner,
    describeCommitFailure,
    buildErrorBlock,
    createScmMessageWriter,
    buildSuccessReceipt,
    buildStageCue,
    buildCommitFeedback,
    buildPartialNotices,
    extractGeneratedMessage,
    writeTruncationNotice,
    writeFailureHint,
    commitButtonLabel,
    createScmMenuController,
    createCommitFeedback,
  };
});
