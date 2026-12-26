'use strict';

// The Source Control panel's status chrome (renderer-ide-scm-status-view.js) and
// its wiring in the panel: docs/plans/WORKSPACE_GIT_PANEL_SPEC_2026-12-15.md C5-C7.
// Typed commit failures with collapsed Git output, progress and receipt, the stage
// cue, Ctrl+Enter, the header (branch, sync pill, Refresh, More menu), the
// Checking / subfolder / refresh-failed states, the operation banner, and the
// unborn-repo Amend guard.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const statusView = require('../renderer/features/renderer-ide-scm-status-view');
const { createIdeSourceControlPanel } = require('../renderer/features/renderer-ide-source-control-panel');
const actionButton = require('../renderer/inventory/action-button');
const textField = require('../renderer/inventory/text-field');
const { escapeHtml } = require('../shared/string-utils');

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function repo(overrides) {
  return Object.assign({
    available: true, isRepo: true, branch: 'main', ahead: 0, behind: 0, operation: '',
    loading: false, loadedOnce: true, errorReason: '', errorMessage: '',
    files: [
      { path: 'src/a.js', state: 'modified', staged: false, worktree: 'M', index: ' ' },
      { path: 'staged.js', state: 'modified', staged: true, worktree: ' ', index: 'M' },
    ],
  }, overrides || {});
}

function setup(snapshot, opts = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="outside"></div><div id="host"></div></body>');
  const doc = dom.window.document;
  const host = doc.getElementById('host');
  const calls = { commit: [], header: [], stageAll: [], copied: [] };
  const state = { snapshot };
  const panel = createIdeSourceControlPanel({
    getMountEl: () => host,
    getIde: () => ({ railPanel: 'source-control' }),
    actionButton,
    textField,
    store: { getSnapshot: () => state.snapshot },
    onStageAll: (paths) => calls.stageAll.push(paths),
    onCommit: async (message, options) => {
      calls.commit.push({ message, options });
      return typeof opts.commit === 'function' ? opts.commit() : (opts.commitResult || { ok: true, committed: true, shortSha: 'abc1234' });
    },
    gitActions: { copyText: async (text) => { calls.copied.push(text); return true; } },
    gitClient: opts.gitClient,
    headerActions: opts.noHeader ? undefined : {
      refresh: () => calls.header.push('refresh'),
      switchBranch: () => calls.header.push('switch'),
      undoLastCommit: () => calls.header.push('undo'),
      shelve: () => calls.header.push('shelve'),
      restoreShelved: () => calls.header.push('restore'),
      deleteBranch: () => calls.header.push('delete'),
    },
  });
  panel.bindEvents();
  panel.renderSourceControlPanel();
  const typeMessage = (text) => {
    const input = host.querySelector('[data-ide-scm-input="commit"]');
    input.value = text;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return input;
  };
  const click = (action) => host.querySelector(`[data-ide-scm-action="${action}"]`).click();
  return { dom, doc, host, panel, calls, state, typeMessage, click };
}

test('describeCommitFailure maps every typed reason and keeps the raw output', () => {
  const reasons = ['nothing_to_commit', 'nothing_to_amend', 'timed_out', 'hook_failed', 'identity_missing',
    'lock_held', 'signing_failed', 'not_repo_toplevel', 'message_too_long'];
  const summaries = new Set(reasons.map((reason) => statusView.describeCommitFailure({ reason }).summary));
  assert.equal(summaries.size, reasons.length, 'each reason has its own copy');
  assert.match(statusView.describeCommitFailure({ reason: 'timed_out' }).summary, /15 minutes/);
  assert.match(statusView.describeCommitFailure({ reason: 'identity_missing' }).summary, /git config --global user\.email/);
  const unknown = statusView.describeCommitFailure({ reason: 'git_failed', message: 'one line', detail: 'line 1\nline 2' });
  assert.match(unknown.summary, /Commit failed/);
  assert.equal(unknown.detail, 'line 1\nline 2', 'detail wins over the clipped message');
  assert.equal(statusView.describeCommitFailure({ message: 'only message' }).detail, 'only message');
});

test('a hook failure shows its diagnosis, Git output collapsed until asked, and Copy output', async () => {
  const { host, calls, typeMessage, click } = setup(repo(), {
    commitResult: { ok: false, reason: 'hook_failed', message: 'pre-commit failed', detail: 'pre-commit\nlint: 2 errors' },
  });
  typeMessage('wip');
  click('commit');
  await settle();
  assert.match(host.textContent, /A repository hook blocked this commit/);
  assert.doesNotMatch(host.textContent, /git identity/, 'never the old identity guess');
  assert.equal(host.querySelector('.ide-scm-error-log'), null, 'collapsed by default (D1 A)');
  const toggle = host.querySelector('[data-ide-scm-action="toggle-error-details"]');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.textContent.trim(), 'Show Git output', 'the label carries no triangle glyph');
  assert.equal(toggle.hasAttribute('title'), false, 'no tooltip repeats the label over the failure sentence');
  assert.equal(host.querySelector('[data-ide-scm-input="commit"]').value, 'wip', 'draft kept');
  click('toggle-error-details');
  assert.equal(host.querySelector('.ide-scm-error-log').textContent, 'pre-commit\nlint: 2 errors');
  assert.equal(host.querySelector('[data-ide-scm-action="toggle-error-details"]').getAttribute('aria-expanded'), 'true');
  assert.equal(host.querySelector('[data-ide-scm-action="toggle-error-details"]').textContent.trim(), 'Hide Git output');
  const chevron = host.querySelector('[data-ide-scm-action="toggle-error-details"] > .inv-disclosure-chevron--trailing');
  assert.ok(chevron, 'the toggle keeps a visual open/closed cue: a trailing chevron its aria-expanded turns');
  click('copy-error-detail');
  await settle();
  assert.deepEqual(calls.copied, ['pre-commit\nlint: 2 errors']);
  assert.match(host.querySelector('[data-ide-scm-action="copy-error-detail"]').textContent, /Copied/);
  typeMessage('wip 2');
  assert.ok(host.querySelector('.ide-scm-error-block'), 'typing keeps the error (only hints and the receipt clear)');
});

test('committing shows the busy label and the progress block, then the receipt, which clears on typing and dispose', async () => {
  let release;
  const { host, panel, typeMessage, click } = setup(repo(), {
    commit: () => new Promise((resolve) => { release = () => resolve({ ok: true, committed: true, shortSha: 'abc1234' }); }),
  });
  typeMessage('ship it');
  const input = host.querySelector('[data-ide-scm-input="commit"]');
  click('commit');
  const button = host.querySelector('[data-ide-scm-action="commit"]');
  assert.equal(button.textContent, 'Committing…');
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.equal(button.disabled, true);
  assert.equal(host.querySelector('.ide-scm-commit .ide-scm-progress-title').textContent, 'Running commit checks');
  release();
  await settle();
  assert.equal(host.querySelector('[data-ide-scm-input="commit"]'), input, 'the textarea survived the whole commit');
  assert.equal(host.querySelector('[data-ide-scm-action="commit"]').getAttribute('aria-busy'), null);
  assert.match(host.querySelector('.ide-scm-commit-receipt').textContent, /Committed abc1234/);
  typeMessage('n');
  assert.equal(host.querySelector('.ide-scm-commit-receipt'), null, 'typing clears the receipt at once');
  panel.dispose();
});

test('Cancel stops the running commit and keeps the message; it is a receipt, not a failure', async () => {
  let resolveCommit;
  const cancelled = [];
  const { host, calls, typeMessage, click } = setup(repo(), {
    commit: () => new Promise((resolve) => { resolveCommit = resolve; }),
    gitClient: { cancelOperation: async ({ operationId }) => { cancelled.push(operationId); return { ok: true, cancelled: true }; } },
  });
  typeMessage('slow hooks');
  click('commit');
  click('commit-cancel');
  assert.deepEqual(cancelled, [calls.commit[0].options.operationId]);
  resolveCommit({ ok: false, reason: 'aborted' });
  await settle();
  assert.match(host.querySelector('.ide-scm-commit-receipt').textContent, /Commit stopped\. Your message and staged files are kept/);
  assert.equal(host.querySelector('.ide-scm-error-block'), null);
  assert.equal(host.querySelector('[data-ide-scm-input="commit"]').value, 'slow hooks');
  assert.equal(host.querySelector('.ide-scm-progress'), null);
});

test('the receipt clears itself after 6 seconds, and dispose cancels the timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { host, panel, typeMessage, click } = setup(repo(), { commitResult: { ok: true, committed: true, amended: true, shortSha: 'def5678' } });
  typeMessage('reword');
  click('commit');
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  assert.match(host.textContent, /Amended def5678/);
  t.mock.timers.tick(6000);
  assert.equal(host.querySelector('.ide-scm-commit-receipt'), null);
  typeMessage('again');
  click('commit');
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  panel.dispose();
  t.mock.timers.tick(6000); // no throw, no paint after dispose
});

test('typing clears a validation hint in the DOM immediately (F5)', () => {
  const { host, typeMessage, click } = setup(repo());
  click('commit');
  assert.match(host.textContent, /Enter a commit message first/);
  typeMessage('x');
  assert.doesNotMatch(host.textContent, /Enter a commit message first/);
});

test('button labels follow amend, merge and the staged count', () => {
  const label = statusView.commitButtonLabel;
  assert.equal(label({ committing: true, stagedCount: 3 }), 'Committing…');
  assert.equal(label({ amend: true, stagedCount: 0 }), 'Amend commit');
  assert.equal(label({ amend: true, stagedCount: 2 }), 'Amend commit (2)');
  assert.equal(label({ mergeInProgress: true, stagedCount: 0 }), 'Commit merge');
  assert.equal(label({ stagedCount: 4 }), 'Commit (4)');
  assert.equal(label({ stagedCount: 0 }), 'Commit');
});

test('unstaged-only changes show the stage cue, whose Stage all stages them (D2 A)', () => {
  const { host, calls, click } = setup(repo({ files: [{ path: 'src/a.js', state: 'modified', staged: false, worktree: 'M', index: ' ' }] }));
  const cue = host.querySelector('.ide-scm-stage-cue');
  assert.match(cue.textContent, /Stage files to commit/);
  assert.equal(host.querySelector('[data-ide-scm-action="commit"]').disabled, true);
  cue.querySelector('[data-ide-scm-action="stage-all"]').click();
  assert.deepEqual(calls.stageAll, [['src/a.js']]);
  const staged = setup(repo());
  assert.equal(staged.host.querySelector('.ide-scm-stage-cue'), null, 'no cue once something is staged');
  void click;
});

test('Ctrl+Enter commits from the message box only when Commit is enabled (F7)', async () => {
  const { dom, host, calls, typeMessage } = setup(repo());
  const input = typeMessage('keyboard');
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
  await settle();
  assert.equal(calls.commit.length, 1);
  const none = setup(repo({ files: [{ path: 'src/a.js', state: 'modified', staged: false, worktree: 'M', index: ' ' }] }));
  const other = none.typeMessage('nothing staged');
  other.dispatchEvent(new none.dom.window.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
  await settle();
  assert.equal(none.calls.commit.length, 0);
  void host;
});

test('an unborn repo disables Amend with its reason and never sends --amend (C7)', async () => {
  const { host, calls, typeMessage, click } = setup(repo({ unborn: true, branch: 'main' }));
  const amend = host.querySelector('[data-ide-scm-action="commit-amend"]');
  assert.equal(amend.disabled, true);
  assert.equal(amend.closest('.ide-scm-commit-option-wrap').getAttribute('title'), 'No commit to amend yet');
  assert.match(host.textContent, /No commits yet on main/);
  typeMessage('first');
  click('commit');
  await settle();
  assert.equal(calls.commit[0].options.amend, false);
});

test('the header: branch button, Refresh and the More menu (D3 A)', async () => {
  const { doc, dom, host, calls, click } = setup(repo({ ahead: 2, behind: 1 }));
  const branch = host.querySelector('.ide-scm-branch-btn');
  assert.match(branch.textContent, /main/);
  assert.equal(branch.querySelectorAll('.inv-disclosure-chevron--trailing').length, 1, 'the picker button ends in one trailing chevron');
  assert.equal(branch.querySelector('svg.icon-mirror-rtl, path[d="M4 6l4 4 4-4z"]'), null, 'no filled triangle');
  branch.click();
  click('refresh-scm');
  assert.deepEqual(calls.header, ['switch', 'refresh']);
  const trigger = host.querySelector('[data-ide-scm-action="toggle-scm-menu"]');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
  trigger.click();
  assert.equal(host.querySelector('[data-ide-scm-action="toggle-scm-menu"]').getAttribute('aria-expanded'), 'true');
  const items = [...host.querySelectorAll('.ide-scm-menu [role="menuitem"]')].map((el) => el.textContent);
  assert.deepEqual(items, ['Switch or create branch…', 'Undo last commit', 'Shelve changes', 'Restore shelved changes', 'Delete branch…']);
  assert.equal(doc.activeElement.textContent, 'Switch or create branch…', 'focus moves into the menu');
  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(doc.activeElement.textContent, 'Undo last commit', 'arrow keys move between items');
  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  assert.equal(doc.activeElement.textContent, 'Delete branch…');
  click('scm-shelve');
  assert.equal(host.querySelector('.ide-scm-menu'), null, 'choosing an item closes the menu');
  assert.deepEqual(calls.header.slice(-1), ['shelve']);
  host.querySelector('[data-ide-scm-action="toggle-scm-menu"]').click();
  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(host.querySelector('.ide-scm-menu'), null, 'Escape closes');
  assert.equal(doc.activeElement.dataset.ideScmAction, 'toggle-scm-menu', 'focus back on the trigger');
  host.querySelector('[data-ide-scm-action="toggle-scm-menu"]').click();
  doc.getElementById('outside').dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
  assert.equal(host.querySelector('.ide-scm-menu'), null, 'an outside click closes');
});

test('Undo last commit is disabled with its reason on an unborn repo', () => {
  const { host, click } = setup(repo({ unborn: true }));
  click('toggle-scm-menu');
  const undo = host.querySelector('[data-ide-scm-action="scm-undo-commit"]');
  assert.equal(undo.disabled, true);
  assert.equal(undo.title, 'No commit to undo yet');
});

test('a detached HEAD keeps its warning on the branch button; no header actions keeps plain text', () => {
  const { host } = setup(repo({ detached: true }));
  assert.ok(host.querySelector('.ide-scm-branch-btn.ide-scm-branch--detached'));
  const plain = setup(repo(), { noHeader: true });
  assert.equal(plain.host.querySelector('.ide-scm-branch-btn'), null);
  assert.ok(plain.host.querySelector('.ide-scm-branch'));
});

test('Checking, subfolder, unverified config and unreadable status states (F3)', () => {
  const empty = { available: false, isRepo: false, files: [] };
  const checking = setup(Object.assign({}, empty, { loading: true, loadedOnce: false }));
  assert.match(checking.host.textContent, /Checking Git status…/);
  assert.doesNotMatch(checking.host.textContent, /isn.t available/);
  const subfolder = setup(Object.assign({}, empty, { available: true, errorReason: 'not_repo_toplevel' }));
  assert.match(subfolder.host.textContent, /Open the repository root to use Git/);
  subfolder.click('retry-status');
  assert.deepEqual(subfolder.calls.header, ['refresh']);
  const config = setup(Object.assign({}, empty, { available: true, errorReason: 'config_unverified', errorMessage: 'The config could not be verified.' }));
  assert.match(config.host.textContent, /Git configuration could not be verified/);
  assert.match(config.host.textContent, /The config could not be verified\./);
  const failed = setup(Object.assign({}, empty, { available: true, errorReason: 'status_failed', errorMessage: 'boom' }));
  assert.match(failed.host.textContent, /Couldn’t read Git status/);
});

test('a refresh failure over a known list keeps the list with a Retry banner', () => {
  const { host, calls, click } = setup(repo({ errorReason: 'status_failed', errorMessage: 'boom' }));
  assert.match(host.textContent, /showing the last known state/);
  assert.ok(host.querySelector('[data-ide-scm-path="src/a.js"]'), 'the prior list stays');
  click('retry-status');
  assert.deepEqual(calls.header, ['refresh']);
});

test('an in-progress operation shows its banner, and a resolved merge never reads as clean (F4)', () => {
  const merge = setup(repo({ operation: 'merge', files: [] }));
  assert.match(merge.host.textContent, /Merge in progress — all conflicts resolved/);
  assert.doesNotMatch(merge.host.textContent, /working tree is clean/);
  assert.equal(merge.host.querySelector('[data-ide-scm-action="commit"]').textContent, 'Commit merge');
  const conflicted = setup(repo({ operation: 'merge', files: [{ path: 'c.txt', state: 'conflicted', staged: false, worktree: 'U', index: 'U' }] }));
  assert.match(conflicted.host.textContent, /resolve the conflicted files below/);
  for (const [op, text] of [['rebase', /continue in the terminal/], ['cherry-pick', /Cherry-pick in progress/], ['revert', /Revert in progress/]]) {
    assert.match(statusView.buildOperationBanner({ operation: op }, 0, escapeHtml), text);
  }
  assert.equal(statusView.buildOperationBanner({ operation: '' }, 0, escapeHtml), '');
});
