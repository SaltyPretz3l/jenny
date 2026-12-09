'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { JSDOM } = require('jsdom');

const {
  CHANGES_VIEW_SCRIPTS,
  WORKING_TREE_SCRIPTS,
  CHANGE_PICTURES_SCRIPTS,
  createCodeReviewRail,
  loadChangesViewModules,
  loadChangePictures,
} = require('../renderer/features/renderer-code-review-rail');
const changesViewModule = require('../renderer/features/renderer-changes-view');
const workingTreeModule = require('../renderer/features/renderer-changes-working-tree');

function change(overrides = {}) {
  return {
    changeId: `c-${overrides.path || 'a.js'}`,
    turnId: 't1',
    toolCallId: 'call_1',
    toolName: 'edit_file',
    path: 'a.js',
    fileKey: `default:${overrides.path || 'a.js'}`,
    status: 'modified',
    callOutcome: 'succeeded',
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' x', '+y'] }],
    ...overrides,
  };
}

const TURNS = [
  { turnId: 't1', rootMessageIds: { user: 'u1' }, user: { content: 'Fix the cap' }, toolCalls: [] },
  { turnId: 't2', rootMessageIds: { user: 'u2' }, user: { content: 'Round prices' }, toolCalls: [] },
];

function buildHarness(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body>'
    + '<button id="opener">Review changes</button>'
    + '<div id="chatPane"><article class="chat-entry" tabindex="0">Row 1</article></div>'
    + '<aside id="artifactReviewPanel"><div class="artifact-review-detail-panel"></div><div class="context-empty-state"></div></aside>'
    + '</body></html>');
  const { document } = dom.window;
  const artifactReviewPanel = document.getElementById('artifactReviewPanel');
  const detailPanel = artifactReviewPanel.querySelector('.artifact-review-detail-panel');
  const detailEmpty = artifactReviewPanel.querySelector('.context-empty-state');
  const state = { ui: { artifactReview: { mode: 'artifact' } } };
  const log = [];
  const errors = [];
  const opened = [];
  const changes = options.changes || [change(), change({ path: 'b.js' }), change({ turnId: 't2', path: 'c.js' })];

  function renderRail() {
    if (state.ui.artifactReview.mode !== 'code_review') {
      detailPanel.innerHTML = '';
      return;
    }
    rail.renderRailContent({ key: 'split', detailPanel, detailEmpty });
  }

  const rail = createCodeReviewRail({
    state,
    dom: { artifactReviewPanel },
    loadChangesView: options.loadChangesView || (async () => changesViewModule),
    buildJennyChangeLedgerFromTurnViewModels: () => ({ changes, notices: [] }),
    renderDiffBody: (item) => `<div class="diff-line diff-line-add">${item.path}</div>`,
    getTurnViewModelsForActiveSession: () => TURNS,
    getActiveSessionId: () => 'sess_1',
    getWorkspaceId: () => 'default',
    getSessionMessages: () => options.messages || [],
    openInWorkspace: (changeId) => opened.push(changeId),
    setArtifactRailMode: (mode) => {
      state.ui.artifactReview.mode = mode === 'code_review' ? 'code_review' : 'artifact';
    },
    openArtifactRail: options.openArtifactRail || null,
    ...(options.railDeps || {}),
    renderArtifactReviewPanel: renderRail,
    appendClientLog: (level, code, payload) => log.push({ level, code, payload }),
    showComposerActionError: (error, title) => errors.push({ message: error.message, title }),
  });
  rail.bind();
  return { dom, document, rail, artifactReviewPanel, detailPanel, state, log, errors, opened, renderRail };
}

// openCodeReviewTarget loads the view asynchronously; let the chain settle.
const settle = () => new Promise((resolve) => setImmediate(resolve));

function keydown(h, target, key) {
  const event = new h.dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

test('CHANGES_VIEW_SCRIPTS loads in order and stops at the first failure', async () => {
  const windowRef = {};
  const loaded = [];
  const ALL = [...CHANGES_VIEW_SCRIPTS, ...WORKING_TREE_SCRIPTS, ...CHANGE_PICTURES_SCRIPTS];
  const ensureScript = async ({ src }) => {
    loaded.push(src);
    const entry = ALL.find(([path]) => path === src);
    windowRef[entry[1]] = entry[1] === 'rendererChangesView' ? changesViewModule : {};
    return true;
  };
  assert.equal(await loadChangesViewModules({ ensureScript, windowRef }), changesViewModule);
  assert.deepEqual(loaded, ALL.map(([src]) => src), 'the Working tree page, then the pictures, load after the view');
  loaded.length = 0;
  assert.equal(await loadChangesViewModules({ ensureScript, windowRef }), changesViewModule);
  assert.deepEqual(loaded, [], 'already-loaded modules are not fetched again');
  assert.equal(await loadChangesViewModules({ ensureScript: async () => false, windowRef: {} }), null);
  // The Working tree page and the pictures are best effort: a failure there still returns the view.
  const partial = {};
  const failExtras = async ({ src }) => {
    const entry = CHANGES_VIEW_SCRIPTS.find(([path]) => path === src);
    if (!entry) return false;
    partial[entry[1]] = entry[1] === 'rendererChangesView' ? changesViewModule : {};
    return true;
  };
  assert.equal(await loadChangesViewModules({ ensureScript: failExtras, windowRef: partial }), changesViewModule);
});

test('the pictures modules load on their own for the transcript and answer nothing on a failure', async () => {
  const windowRef = { scriptLoaderUtils: { ensureScript: async ({ src }) => {
    windowRef[CHANGE_PICTURES_SCRIPTS.find(([path]) => path === src)[1]] = { src };
    return true;
  } } };
  const module = await loadChangePictures({ windowRef });
  assert.deepEqual(module, { src: 'renderer/features/renderer-change-pictures.js' }, 'the page loader is the default');
  assert.equal(await loadChangePictures({ windowRef: {}, ensureScript: async () => false }), null);
  assert.equal(await loadChangePictures({ windowRef: {} }), null, 'no loader, no pictures');
});

test('the page hands its picture slots to the pictures module once and lets go on dispose', async () => {
  const attached = [];
  let disposals = 0;
  const h = buildHarness({ railDeps: { getChangePicturesModule: () => ({
    attachPanel(rootEl, deps) { attached.push({ rootEl, deps }); return { dispose() { disposals += 1; } }; },
  }) } });
  h.rail.openCodeReviewTarget({ scope: 'turn', turnId: 't1' });
  await settle();
  h.renderRail();
  assert.equal(attached.length, 1, 'a re-render does not attach again');
  const { rootEl, deps } = attached[0];
  assert.equal(rootEl, h.detailPanel.querySelector('.changes-detail-page'));
  assert.deepEqual([deps.getSessionId(), deps.getWorkspaceId(), deps.getTurnViewModels('sess_1')], ['sess_1', 'default', TURNS]);
  assert.deepEqual([...rootEl.querySelectorAll('.cp-slot[data-cp-turn]')].map((slot) => slot.dataset.cpTurn).sort(), ['t1', 't2']);
  h.rail.dispose();
  assert.equal(disposals, 1);
});

test('a pictures module that throws on attach leaves the Changes page working', async () => {
  const h = buildHarness({ railDeps: { getChangePicturesModule: () => ({ attachPanel() { throw new Error('boom'); } }) } });
  h.rail.openCodeReviewTarget({ scope: 'turn', turnId: 't1' });
  await settle();
  assert.ok(h.detailPanel.querySelector('.changes-view-host .changes-view'));
  assert.ok(h.log.some((entry) => entry.code === 'code_review.change_pictures_attach_failed'));
});

test('the IDE script manifest lists the same Changes view files', () => {
  const manifest = require('../renderer/shell/renderer-ide-script-manifest');
  const srcs = manifest.map(([src]) => src);
  const positions = CHANGES_VIEW_SCRIPTS.map(([src]) => srcs.indexOf(src));
  assert.ok(positions.every((index) => index >= 0), 'each Changes view file is in the IDE manifest');
  assert.deepEqual(positions.slice().sort((a, b) => a - b), positions, 'in load order');
});

test('the Changes page mounts beside the shared artifact body instead of clearing it', async () => {
  const h = buildHarness();
  const shell = h.document.createElement('div');
  shell.id = 'artifactReviewPreviewShell';
  h.detailPanel.appendChild(shell);
  assert.equal(h.rail.openCodeReviewTarget({ scope: 'turn', turnId: 't1' }), true);
  await settle();
  assert.equal(shell.isConnected, true, 'the file preview and artifact renders keep a live host');
  const page = h.detailPanel.querySelector('.changes-detail-page');
  assert.equal(page.parentElement, h.detailPanel);
  h.rail.renderRailContent({ key: 'split', detailPanel: h.detailPanel, detailEmpty: null });
  assert.equal(h.detailPanel.querySelectorAll('.changes-detail-page').length, 1, 'a re-render reuses the page');
});

test('opening a turn mounts the Changes view in the side panel and reveals that turn', async () => {
  const h = buildHarness();
  assert.equal(h.rail.openCodeReviewTarget({ scope: 'turn', turnId: 't1' }), true);
  assert.equal(h.state.ui.artifactReview.mode, 'code_review');
  await settle();
  const view = h.detailPanel.querySelector('.changes-view-host .changes-view');
  assert.ok(view);
  assert.equal(view.getAttribute('data-changes-view'), 'panel');
  assert.equal(view.getAttribute('data-changes-mode'), 'history');
  assert.equal(h.document.activeElement.getAttribute('data-changes-item'), 't1::default:a.js');
});

test('opening a file goes straight to its detail page; Open in Workspace passes the change id', async () => {
  const h = buildHarness();
  h.rail.openCodeReviewTarget({ scope: 'file', turnId: 't1', fileKey: 'default:b.js' });
  await settle();
  const view = h.detailPanel.querySelector('.changes-view');
  assert.equal(view.getAttribute('data-changes-mode'), 'detail');
  assert.match(h.detailPanel.querySelector('.changes-detail-diff').textContent, /b\.js/);
  h.detailPanel.querySelector('[data-changes-open-workspace]')
    .dispatchEvent(new h.dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(h.opened, ['c-b.js']);
});

test('the page text actions attach once per page element, read the ledger detail and dispose with the rail', async () => {
  const created = [];
  const attached = [];
  const disposed = [];
  const h = buildHarness({
    railDeps: {
      getPageActionsModule: () => ({
        createChangesPageActions: (actionDeps) => {
          created.push(actionDeps);
          return { attach: (el) => attached.push(el), dispose: () => disposed.push(created.length) };
        },
      }),
    },
  });
  h.rail.openCodeReviewTarget({ scope: 'file', turnId: 't1', fileKey: 'default:b.js' });
  await settle();
  h.rail.renderRailContent({ key: 'split', detailPanel: h.detailPanel, detailEmpty: null });
  assert.equal(created.length, 1);
  assert.deepEqual(attached, [h.detailPanel.querySelector('.changes-detail-page')]);
  assert.equal(created[0].getLedgerDetail().path, 'b.js');
  created[0].openLedgerChange('c-b.js');
  assert.deepEqual(h.opened, ['c-b.js']);
  assert.equal(created[0].getWorkingTreeHunks('b.js'), null, 'no Working tree page, no hunks');
  h.rail.dispose();
  assert.equal(disposed.length, 1);
});

test('turn times come from the session messages', async () => {
  const h = buildHarness({ messages: [{ id: 'u1', timestamp: '2026-10-05T14:41:00Z' }] });
  h.rail.openCodeReviewTarget({ scope: 'session' });
  await settle();
  const t1 = h.detailPanel.querySelector('[data-changes-turn-block="t1"] .changes-history-time');
  const t2 = h.detailPanel.querySelector('[data-changes-turn-block="t2"] .changes-history-time');
  assert.ok(t1 && t1.textContent.trim(), 't1 shows its time');
  assert.ok(!t2 || !t2.textContent.trim(), 't2 has no message time');
});

test('an invalid scope is refused and logged', () => {
  const h = buildHarness();
  assert.equal(h.rail.openCodeReviewTarget({ scope: 'bogus' }), false);
  assert.equal(h.state.ui.artifactReview.mode, 'artifact');
  assert.equal(h.log[0].code, 'code_review.open_invalid_scope');
});

test('a load failure shows an error instead of a blank panel', async () => {
  const h = buildHarness({ loadChangesView: async () => null });
  h.rail.openCodeReviewTarget({ scope: 'session' });
  await settle();
  assert.equal(h.errors.length, 1);
  assert.equal(h.detailPanel.querySelector('.changes-view'), null);
});

test('Escape leaves the detail page first, then closes and restores the opener', async () => {
  const h = buildHarness();
  const opener = h.document.getElementById('opener');
  opener.focus();
  h.rail.openCodeReviewTarget({ scope: 'file', turnId: 't1', fileKey: 'default:a.js' });
  await settle();
  const first = keydown(h, h.document.activeElement, 'Escape');
  assert.equal(first.defaultPrevented, true);
  assert.equal(h.state.ui.artifactReview.mode, 'code_review', 'the view handled Escape');
  assert.equal(h.detailPanel.querySelector('.changes-view').getAttribute('data-changes-mode'), 'history');
  keydown(h, h.document.activeElement, 'Escape');
  assert.equal(h.state.ui.artifactReview.mode, 'artifact');
  assert.equal(h.document.activeElement, opener);
});

test('Escape is ignored outside code_review mode', () => {
  const h = buildHarness();
  const event = keydown(h, h.artifactReviewPanel, 'Escape');
  assert.equal(event.defaultPrevented, false);
});

test('close falls back to the first chat entry when the opener detached', async () => {
  const h = buildHarness();
  const opener = h.document.getElementById('opener');
  opener.focus();
  h.rail.openCodeReviewTarget({ scope: 'session' });
  await settle();
  opener.remove();
  h.rail.closeCodeReview();
  assert.equal(h.document.activeElement, h.document.querySelector('.chat-entry'));
});

test('dispose tears the view down and stops a pending load from mounting', async () => {
  const h = buildHarness();
  h.rail.openCodeReviewTarget({ scope: 'session' });
  h.rail.dispose();
  await settle();
  assert.equal(h.rail.getView(), null);
  assert.equal(h.detailPanel.querySelector('.changes-view'), null);
});

test('a review from a closed side panel opens the panel through the shared rail open', async () => {
  // Chat's Review buttons only changed the rail mode, so with the panel closed
  // nothing showed (row 35 live gate 2026-10-14).
  const opens = [];
  let h = null;
  h = buildHarness({
    openArtifactRail: (mode) => {
      opens.push(mode);
      h.state.ui.artifactReview.mode = mode;
      h.state.ui.artifactReview.enabled = true;
    },
  });
  assert.equal(h.rail.openCodeReviewTarget({ scope: 'suggested', turnId: 't1', toolCallId: 'call_1' }), true);
  assert.deepEqual(opens, ['code_review']);
  assert.equal(h.state.ui.artifactReview.enabled, true);
  await settle();
  assert.ok(h.detailPanel.querySelector('.changes-view-host .changes-view'));
});

/* ── Working tree page (row 59 checkpoint 2) ── */

function wtListing(files) {
  return { schema_version: 1, ok: true, state: 'available', reason: null, sampled_at: null, data: { workspace_id: 'w', scope: 'working_tree', ref: 'main', head: 'abc', branch: 'main', files, file_count: files.length, additions: 1, deletions: 0, truncated: false } };
}

function wtHarness(options = {}) {
  const calls = { claim: [], list: [], branch: [], diff: [], git: 0, workspace: [] };
  // The panel's session, as the shell bridge's sidePanel.getSessionId() gives it: the claimed owner (split view).
  const panel = { sessionId: null };
  const bridge = {
    listChanges: async (request) => {
      // A Whole branch read carries scope "branch"; this chat has no comparison unless a test brings one.
      if (request.scope === 'branch') {
        calls.branch.push(request);
        return options.branchListing || { schema_version: 1, ok: true, state: 'not_applicable', reason: 'no_base', sampled_at: null, data: null };
      }
      calls.list.push(request);
      return wtListing(options.workingFiles || [{ path: 'src/a.js', change: 'modified', binary: false, additions: 1, deletions: 0 }]);
    },
    getChangeDiff: async (request) => { calls.diff.push(request); return { ok: true, binary: false, diff: '@@ -1 +1 @@\n-a\n+b\n' }; },
    onChanged: () => () => {},
  };
  const h = buildHarness({
    ...options,
    railDeps: {
      claimOwner: (id) => { calls.claim.push(id); panel.sessionId = id; },
      getActiveSessionId: () => panel.sessionId || 'sess_1',
      getChatWorkspace: () => bridge,
      getWorkingTreeModule: () => (options.noModule ? null : workingTreeModule),
      openWorkingTreeFile: (path) => calls.workspace.push(path),
      openInGit: () => { calls.git += 1; },
    },
  });
  return { ...h, calls, bridge, panel };
}

test('the session rail opens the Working tree page for its explicit owner, not the active session', async () => {
  const h = wtHarness();
  const opener = h.document.getElementById('opener');
  assert.equal(h.rail.openWorkingTree({ ownerSessionId: 'sess_pane_b', opener }), true);
  assert.deepEqual(h.calls.claim, ['sess_pane_b']);
  assert.equal(h.state.ui.artifactReview.mode, 'code_review');
  await settle();
  await settle();
  assert.equal(h.calls.list[0].session_id, 'sess_pane_b', 'the active session in this harness is sess_1');
  const page = h.detailPanel.querySelector('.changes-detail-page');
  assert.equal(page.dataset.changesScope, 'working_tree');
  assert.ok(page.querySelector('.changes-wt .file-diff'));
  assert.equal(page.querySelector('.changes-view-host').hidden, true);
  assert.equal(h.calls.diff[0].session_id, 'sess_pane_b');
  assert.equal(h.document.activeElement.getAttribute('data-changes-scope-menu'), 'working_tree', 'focus lands on the scope menu');
});

test('the Working tree / This chat switch swaps the page for the existing ledger view in place', async () => {
  const h = wtHarness();
  h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener: h.document.getElementById('opener') });
  await settle();
  await settle();
  const click = (value) => { h.detailPanel.querySelector('[data-changes-scope-menu]').click();
    h.document.querySelector(`.inv-context-menu-item[data-value="${value}"]`).click(); };
  click('this_chat');
  const host = h.detailPanel.querySelector('.changes-view-host');
  assert.equal(host.hidden, false);
  assert.equal(h.detailPanel.querySelector('.changes-wt-scroll').hidden, true);
  assert.equal(host.querySelector('.changes-view').getAttribute('data-changes-mode'), 'history', 'This chat is the unchanged ledger');
  click('working_tree');
  assert.equal(host.hidden, true);
  assert.equal(h.detailPanel.querySelector('.changes-wt-scroll').hidden, false);
  assert.equal(h.detailPanel.querySelector('[data-changes-scope-menu]').getAttribute('data-changes-scope-menu'), 'working_tree');
});

test('a scope of this_chat opens the page on This chat; no scope or findings open the working tree', async () => {
  const scopeOf = async (extra) => {
    const h = wtHarness(); h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener: null, ...extra });
    for (let pass = 0; pass < 4; pass += 1) await settle();
    return h.detailPanel.querySelector('.changes-detail-page').dataset.changesScope;
  };
  assert.equal(await scopeOf({ scope: 'this_chat' }), 'this_chat');
  assert.equal(await scopeOf({}), 'working_tree');
  assert.equal(await scopeOf({ scope: 'this_chat', reviewFindings: { sessionId: 'sess_a', findings: [] } }), 'working_tree', 'findings win');
});

test('a transcript Review changes keeps the ledger as its scope and clears the rail owner', async () => {
  const h = wtHarness();
  h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener: h.document.getElementById('opener') });
  await settle();
  await settle();
  h.rail.openCodeReviewTarget({ scope: 'session' });
  await settle();
  await settle();
  assert.equal(h.detailPanel.querySelector('.changes-detail-page').dataset.changesScope, 'this_chat');
  assert.equal(h.detailPanel.querySelector('.changes-view-host').hidden, false);
  assert.ok(h.detailPanel.querySelector('.changes-view-host .changes-view'));
  const checked = h.detailPanel.querySelector('[data-changes-scope-menu]');
  assert.equal(checked.getAttribute('data-changes-scope-menu'), 'this_chat');
});

test('Escape closes the Working tree page and returns focus to the row that opened it', async () => {
  const h = wtHarness();
  const opener = h.document.getElementById('opener');
  h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener });
  await settle();
  await settle();
  assert.notEqual(h.document.activeElement, opener);
  keydown(h, h.document.activeElement, 'Escape');
  assert.equal(h.state.ui.artifactReview.mode, 'artifact');
  assert.equal(h.document.activeElement, opener);
});

test('re-rendering the panel never lists the working tree again', async () => {
  const h = wtHarness();
  h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener: h.document.getElementById('opener') });
  await settle();
  await settle();
  const listed = h.calls.list.length;
  for (let i = 0; i < 4; i += 1) h.renderRail();
  await settle();
  assert.equal(h.calls.list.length, listed);
});

test('Open in Workspace and Open in Git go to the injected hand-offs', async () => {
  const h = wtHarness();
  h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener: h.document.getElementById('opener') });
  await settle();
  await settle();
  const click = (selector) => h.detailPanel.querySelector(selector).dispatchEvent(new h.dom.window.MouseEvent('click', { bubbles: true }));
  click('[data-changes-wt-open]');
  click('[data-changes-wt-open-git]');
  assert.deepEqual(h.calls.workspace, ['src/a.js']);
  assert.equal(h.calls.git, 1);
});

test('without the Working tree modules the rail entry still opens Changes and falls back to the ledger', async () => {
  const h = wtHarness({ noModule: true });
  assert.equal(h.rail.openWorkingTree({ ownerSessionId: '', opener: null }), false, 'no owner, no panel');
  assert.equal(h.state.ui.artifactReview.mode, 'artifact');
  // The page module loads lazily with the Changes view; it is not a precondition of the open.
  assert.equal(h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener: null }), true);
  assert.equal(h.state.ui.artifactReview.mode, 'code_review');
  await settle();
  await settle();
  assert.ok(h.detailPanel.querySelector('.changes-view-host .changes-view'));
  assert.equal(h.detailPanel.querySelector('.changes-detail-page').dataset.changesScope, 'this_chat');
  assert.equal(h.detailPanel.querySelector('[data-changes-scope-menu]'), null, 'no scope menu without the page');
});

test('the Working tree page follows the panel session, the one the owner line names', async () => {
  const h = wtHarness();
  h.rail.openWorkingTree({ ownerSessionId: 'sess_b', opener: h.document.getElementById('opener') });
  await settle();
  await settle();
  assert.equal(h.calls.list.at(-1).session_id, 'sess_b');
  h.panel.sessionId = 'sess_c'; // the pane that owned the panel switched chats
  h.renderRail();
  await settle();
  await settle();
  assert.equal(h.calls.list.at(-1).session_id, 'sess_c', 'the page never lists one chat under another chat\'s name');
});

test('dispose stops the Working tree page too', async () => {
  const h = wtHarness();
  h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener: h.document.getElementById('opener') });
  await settle();
  await settle();
  assert.ok(h.rail.getWorkingTree());
  h.rail.dispose();
  assert.equal(h.rail.getWorkingTree(), null);
  assert.equal(h.detailPanel.querySelector('.changes-wt .file-diff'), null);
});

test('a chat findings list opens the Working tree page with its findings on their lines', async () => {
  const h = wtHarness();
  const opener = h.document.getElementById('opener');
  const reviewFindings = {
    sessionId: 'sess_a', toolCallId: 'call_7', focusIndex: 1,
    findings: [{ index: 1, severity: 'high', title: 'b is wrong', body: 'Keep a.', file: 'src/a.js', line: 1, endLine: 1 }],
  };
  assert.equal(h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener, reviewFindings }), true);
  // The listing, then the open file's diff.
  for (let pass = 0; pass < 6; pass += 1) await settle();
  const page = h.detailPanel.querySelector('.changes-detail-page');
  assert.equal(page.dataset.changesScope, 'working_tree');
  const marked = page.querySelector('.diff-line-add[data-review-severity="high"]');
  assert.ok(marked, 'the added line carries the finding dot');
  const comment = marked.nextElementSibling.querySelector('.review-diff-comment');
  assert.equal(comment.getAttribute('data-review-focus'), 'true');
  assert.equal(comment.getAttribute('data-tool-call-id'), 'call_7');
  assert.notEqual(h.document.activeElement.getAttribute('data-changes-scope-menu'), 'working_tree', 'the page scrolls to the comment instead of focusing the scope menu');
});

test('Whole branch is a git page in the host: the ledger view steps aside and the page keeps the dataset scope', async () => {
  const branchListing = { ...wtListing([{ path: 'docs/plan.md', change: 'added', binary: false, additions: 4, deletions: 0 }]) };
  branchListing.data = { ...branchListing.data, scope: 'branch', base_ref: 'main', merge_base: 'def5678', commit_count: 2 };
  const h = wtHarness({ branchListing });
  h.rail.openWorkingTree({ ownerSessionId: 'sess_a', opener: h.document.getElementById('opener') });
  await settle();
  await settle();
  const option = (value) => h.document.querySelector(`.inv-context-menu-item[data-value="${value}"]`) || (h.detailPanel.querySelector('[data-changes-scope-menu]').click(), h.document.querySelector(`.inv-context-menu-item[data-value="${value}"]`));
  const click = (value) => option(value).click();
  assert.ok(option('branch'), 'the scope menu offers it once the branch probe answered');
  assert.equal(h.calls.branch[0].session_id, 'sess_a');
  click('branch');
  await settle();
  const page = h.detailPanel.querySelector('.changes-detail-page');
  const host = h.detailPanel.querySelector('.changes-view-host');
  assert.equal(page.dataset.changesScope, 'branch');
  assert.equal(host.hidden, true, 'the ledger is not shown for Whole branch');
  assert.equal(h.detailPanel.querySelector('.changes-wt-scroll').hidden, false);
  assert.equal(h.detailPanel.querySelector('[data-changes-scope-menu]').getAttribute('title'), '2 commits since main, plus uncommitted work');
  assert.ok(h.detailPanel.querySelector('.file-diff[data-diff-id="wt:docs/plan.md"]'));
  click('this_chat');
  assert.equal(page.dataset.changesScope, 'this_chat');
  assert.equal(host.hidden, false);
  assert.equal(h.detailPanel.querySelector('[data-changes-scope-menu]').getAttribute('title'), 'What this chat changed');
});

// A rail with the ledger and suggestion deps this chat's changed paths come from, over the harness's panel and bridge.
function chatPathsRail(h, deps) {
  const rail = createCodeReviewRail({
    state: h.state,
    dom: { artifactReviewPanel: h.artifactReviewPanel },
    loadChangesView: async () => changesViewModule,
    getActiveSessionId: () => 'sess_1',
    getWorkspaceId: () => 'default',
    getChatWorkspace: () => h.bridge,
    getWorkingTreeModule: () => workingTreeModule,
    setArtifactRailMode: () => {},
    renderArtifactReviewPanel: () => rail.renderRailContent({ key: 'split', detailPanel: h.detailPanel, detailEmpty: null }),
    ...deps,
  });
  return rail;
}

const THREE_FILES = ['src/a.js', 'src/b.js', 'src/c.js'].map((path) => ({ path, change: 'modified', binary: false, additions: 1, deletions: 0 }));

test('the Working tree page learns this chat\'s changed paths from the ledger and the applied suggestions', async () => {
  const model = { buildAppliedHistory: (list) => ({ changes: list.applied ? [{ path: 'src/c.js' }] : [] }) };
  const ledger = { changes: [{ path: 'src/a.js' }], skipped: [], notices: [] };
  for (const [applied, expected] of [[false, /^2 of these files were not changed by this chat\./], [true, /^1 of these files was not changed by this chat\./]]) {
    const h = wtHarness({ workingFiles: THREE_FILES });
    h.rail.dispose();
    const list = { entries: [], applied };
    const rail = chatPathsRail(h, {
      buildJennyChangeLedgerFromTurnViewModels: () => ledger,
      getTurnViewModelsForActiveSession: () => TURNS,
      getSuggestedClient: () => ({ get: () => list, subscribe: () => () => {} }),
      getSuggestedModel: () => model,
    });
    rail.openWorkingTree({ ownerSessionId: 'sess_1', opener: null });
    await settle();
    await settle();
    assert.match(h.detailPanel.querySelector('[data-changes-wt-not-chat]')?.textContent || '', expected, `applied suggestions: ${applied}`);
    rail.dispose();
  }
});

test('an unknown chat list shows no note: no turns, suggestions still loading, omitted paths, unreadable paths', async () => {
  const files = THREE_FILES.slice(0, 2);
  const none = { changes: [], skipped: [], notices: [] };
  const cases = [
    { name: 'no turns loaded', turns: [], list: { entries: [] }, ledger: none },
    { name: 'suggestions still loading', turns: TURNS, list: null, ledger: none },
    { name: 'a run that omitted paths', turns: TURNS, list: { entries: [] }, ledger: { ...none, notices: [{ omittedCount: 3, state: 'available', reason: null }] } },
    { name: 'a change with no readable path', turns: TURNS, list: { entries: [] }, ledger: { ...none, skipped: [{ reason: 'invalid_path' }] } },
  ];
  for (const item of cases) {
    const h = wtHarness({ workingFiles: files });
    h.rail.dispose();
    const rail = chatPathsRail(h, {
      buildJennyChangeLedgerFromTurnViewModels: () => item.ledger,
      getTurnViewModelsForActiveSession: () => item.turns,
      getSuggestedClient: () => ({ get: () => item.list, subscribe: () => () => {} }),
      getSuggestedModel: () => ({ buildAppliedHistory: () => ({ changes: [] }) }),
    });
    rail.openWorkingTree({ ownerSessionId: 'sess_1', opener: null });
    await settle();
    await settle();
    assert.equal(h.detailPanel.querySelectorAll('.file-diff').length, 2, `${item.name}: the list shows`);
    assert.equal(h.detailPanel.querySelector('[data-changes-wt-not-chat]'), null, item.name);
    rail.dispose();
  }
});
