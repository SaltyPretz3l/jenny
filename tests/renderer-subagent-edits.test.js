'use strict';
// new-test-file: a writing helper's edits and its waiting approval in the renderer (row 257 Wave 4) are a new surface; the monitor test files are at their line caps

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createHelperEdits, refusalCopy } = require('../renderer/chat/renderer-subagent-edits');
const helperCard = require('../renderer/chat/renderer-helper-approval-card');
const detail = require('../renderer/chat/renderer-subagent-session-detail');
const list = require('../renderer/chat/renderer-subagent-helpers-list');
const inbox = require('../renderer/shell/renderer-attention-inbox-model');
const receipts = require('../renderer/chat/renderer-approval-receipts');
const { createApprovalDock } = require('../renderer/chat/renderer-approval-dock');
const { promptHelperEditsBeforeDelete } = require('../renderer/shell/renderer-lifecycle-session-actions');

const WORKTREE = { kind: 'worktree', branch: 'jenny-helper/a1', parentDirty: false, confirmed: false, files: 2, outcome: '', needsAttention: true };
const FILES = [
  { path: 'src/<b>a.js', status: 'modified', hidden: false, binary: false, additions: 1, deletions: 1, truncated: false,
    hunks: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ['-old line', '+new line'] }] },
  { path: '.env', status: 'created', hidden: true, binary: false, additions: 0, deletions: 0, truncated: false, hunks: [] },
];
const REVIEW = { ok: true, live: false, branch: 'jenny-helper/a1', parentDirty: false, files: FILES, total: 2, truncated: false, merge: { ready: true, diverged: [], conflicts: [], digest: 'd1', unseen: { hidden: [], partial: [], unlisted: 0 }, reason: '' } };
const settle = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

function rig({ write = WORKTREE, terminal = true, review = REVIEW, answers = {}, confirm = async () => true } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const doc = dom.window.document;
  const root = doc.getElementById('root');
  const child = { key: 'k', helperSessionId: 'helper-1', terminal, write };
  const calls = [];
  const said = [];
  const api = {};
  for (const method of ['reviewHelperEdits', 'mergeHelperEdits', 'keepHelperEdits', 'discardHelperEdits']) {
    api[method] = async (request) => { calls.push([method, request]); return method === 'reviewHelperEdits' ? review : answers[method] || { ok: true, files: 2 }; };
  }
  dom.window.jennyShell = { subagentControl: api };
  const model = { selected: child };
  const views = new Map([['k', 'diff']]);
  const render = () => { root.innerHTML = edits.markup(child); edits.sync(model); };
  const edits = createHelperEdits({ windowRef: dom.window, documentRef: doc, views, root: () => root, sessionId: () => 'chat-a', model: () => model, render, announce: (words) => said.push(words), confirm });
  const click = (selector) => edits.handleClick({ target: root.querySelector(selector), preventDefault() {} });
  return { child, calls, said, root, views, edits, render, click, $: (selector) => root.querySelector(selector) };
}

test('the Diff tab lists the edits once, escapes paths, hides a secret file and opens one file at a time', async () => {
  const r = rig();
  r.render(); await settle();
  assert.deepEqual(r.calls, [['reviewHelperEdits', { sessionId: 'chat-a', helperSessionId: 'helper-1' }]], 'read once, not on every paint');
  assert.match(r.root.textContent, /2 files changed on its own copy, branch jenny-helper\/a1/);
  assert.equal(r.$('b'), null);
  assert.match(r.root.textContent, /may hold secrets, not shown/);
  assert.equal(r.root.querySelectorAll('[data-file-diff-toggle]').length, 1, 'only a file with text opens');
  r.click('[data-file-diff-toggle]');
  assert.match(r.root.textContent, /new line/);
  assert.equal(r.$('.diff-line-add') !== null, true);
});

test('Merge, Keep and Discard send one request each; Discard asks first and Cancel sends nothing', async () => {
  for (const [kind, method, words] of [['merge', 'mergeHelperEdits', /Merged 2 files/], ['keep', 'keepHelperEdits', /Kept as a worktree on branch jenny-helper\/a1/], ['discard', 'discardHelperEdits', /Edits discarded/]]) {
    const r = rig();
    r.render(); await settle();
    r.click(`[data-subagent-edits="${kind}"]`); await settle();
    const sent = r.calls.filter(([name]) => name !== 'reviewHelperEdits');
    assert.deepEqual(sent, [[method, { sessionId: 'chat-a', helperSessionId: 'helper-1', ...(kind === 'discard' ? { confirmed: true } : {}), ...(kind === 'merge' ? { reviewed: 'd1' } : {}) }]]);
    assert.match(r.said.at(-1), words);
  }
  const r = rig({ confirm: async () => false });
  r.render(); await settle();
  r.click('[data-subagent-edits="discard"]'); await settle();
  assert.equal(r.calls.length, 1);
  assert.equal(r.$('[data-subagent-edits="discard"]').getAttribute('aria-disabled') === 'true', false, 'the button works again');
});

test('a live helper, a conflict and a refusal each keep Merge off or say why nothing was written', async () => {
  const live = rig({ terminal: false, write: { ...WORKTREE, needsAttention: false }, review: { ...REVIEW, live: true, merge: null } });
  live.render(); await settle();
  for (const kind of ['merge', 'keep', 'discard']) assert.equal(live.$(`[data-subagent-edits="${kind}"]`).getAttribute('aria-disabled'), 'true', kind);
  live.click('[data-subagent-edits="merge"]'); await settle();
  assert.equal(live.calls.length, 1);
  assert.equal(live.said[0], 'Available when this helper finishes.');

  const conflict = rig({ review: { ...REVIEW, merge: { ready: false, conflicts: ['src/a.js'], diverged: ['src/a.js'], reason: 'conflict' } } });
  conflict.render(); await settle();
  assert.equal(conflict.$('[data-subagent-edits="merge"]').getAttribute('aria-disabled'), 'true');
  assert.notEqual(conflict.$('[data-subagent-edits="keep"]').getAttribute('aria-disabled'), 'true');
  assert.match(conflict.root.textContent, /Can't merge.*src\/a\.js/);

  const refused = rig({ answers: { mergeHelperEdits: { ok: false, reason: 'conflict', conflicts: ['src/a.js'] } } });
  refused.render(); await settle();
  refused.click('[data-subagent-edits="merge"]'); await settle();
  assert.equal(refused.said.at(-1), refusalCopy('conflict'));
  assert.equal(refused.calls.filter(([name]) => name === 'reviewHelperEdits').length, 2, 'what changed is read again');
});

test('a re-read that finds nothing new does not repaint, and files Git ignores are named before a Merge drops them', async () => {
  const r = rig({ terminal: false, write: { ...WORKTREE, needsAttention: false }, review: { ...REVIEW, live: true, merge: null, ignored: 2 } });
  r.render(); await settle();
  assert.match(r.root.textContent, /files that Git ignores/);
  const painted = r.edits.version();
  r.edits.refresh(); await settle();
  assert.equal(r.calls.length, 2);
  assert.equal(r.edits.version(), painted);
});

test('settled edits and a shared folder have no actions and read nothing', async () => {
  for (const [write, words] of [[{ ...WORKTREE, outcome: 'merged' }, /Merged into the project/], [{ ...WORKTREE, outcome: 'taken_over' }, /follow-up goes on/], [{ kind: 'shared', branch: '', outcome: '' }, /edits the project folder itself/]]) {
    const r = rig({ write });
    r.render(); await settle();
    assert.match(r.root.textContent, words);
    assert.equal(r.$('[data-subagent-edits]'), null);
    assert.equal(r.calls.length, 0);
  }
});

const VIEW = { parked_id: 'p1', status: 'parked', session_id: 'helper-1', call_id: 'c1', tool_name: 'write_file', preview: 'notes.md', parked_at: 1, expires_at: 2,
  exact_approval: { schema_version: 1, sha256: 'a'.repeat(64), fields: [{ name: 'path', text: 'notes.md' }, { name: 'content', text: 'hello' }] },
  helper: { parent_session_id: 'chat-a', title: '<i>Editor', write: 'shared', branch: '', reason: 'This helper edits the project folder itself (C:\\notes).' } };
const stateWith = (...views) => ({ parkedToolApprovals: new Map(views.map((view) => [view.parked_id, view])) });

test('a helper\'s waiting card is drawn in its parent chat\'s dock with its name, folder and exact input', () => {
  const state = stateWith(VIEW, { ...VIEW, parked_id: 'p2', call_id: 'c2', helper: { ...VIEW.helper, parent_session_id: 'chat-b' } });
  const doc = new JSDOM('<!doctype html><body><div class="t"></div><div class="composer-wrap"><textarea></textarea></div></body>').window.document;
  const dock = createApprovalDock({ chatTimeline: doc.querySelector('.t'), doc, composerWrap: doc.querySelector('.composer-wrap'), extraCards: () => helperCard.dockCards(state, 'chat-a') });
  const cards = dock.element.querySelectorAll('.approval-gap-row');
  assert.equal(cards.length, 1, 'another chat\'s helper is not shown here');
  assert.match(cards[0].textContent, /Helper “<i>Editor” is waiting for you/);
  assert.match(cards[0].textContent, /edits the project folder itself \(C:\\notes\)/);
  assert.equal(cards[0].querySelector('[data-action="approve-parked"]').dataset.parkedId, 'p1');
  assert.match(cards[0].querySelector('[data-action="deny-parked"]').title, /goes on without it/);
  assert.equal(cards[0].querySelector('[data-approval-scope]'), null, 'no Always allow');
  assert.notEqual(receipts.approvalCardStateKey(state, 'chat-a'), '', 'the pane repaints when it changes');
  receipts.applyParkedAnswer(state, { parkedId: 'p1', callId: 'c1' }, 'approve');
  dock.sync();
  assert.equal(dock.element.hidden, true, 'answered: it leaves');
});

test('a card whose exact text is missing has no Allow, and an answer from the detail is sent once', async () => {
  const doc = new JSDOM('<!doctype html><body></body>').window.document;
  doc.body.innerHTML = helperCard.cardMarkup({ ...VIEW, exact_approval: null });
  assert.equal(doc.querySelector('[data-action="approve-parked"]'), null);
  doc.body.innerHTML = helperCard.cardMarkup(VIEW);
  const sent = [];
  const dropped = [];
  const ctx = { windowRef: { jennyShell: { tools: { answerParked: async (request) => { sent.push(request); return { ok: true }; } } } }, announce() {},
    state: { ...stateWith(VIEW), attentionInboxController: { dropParked: (row, decision) => dropped.push([row, decision]) } } };
  const event = { target: doc.querySelector('[data-action="deny-parked"]'), preventDefault() {} };
  assert.equal(helperCard.handleClick(event, ctx), true);
  helperCard.handleClick(event, ctx);
  await settle();
  assert.deepEqual(sent, [{ parked_id: 'p1', decision: 'deny' }]);
  assert.deepEqual(dropped, [[{ parkedId: 'p1', callId: 'c1' }, 'deny']]);
});

test('Needs you lists a helper\'s request under its parent chat and says who asked and where it writes', () => {
  const { rows } = inbox.buildAttentionInbox({ sessions: [{ id: 'chat-a', title: 'Notes' }], parkedToolApprovals: stateWith(VIEW).parkedToolApprovals });
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].sessionId, rows[0].sessionTitle, rows[0].canAllow], ['chat-a', 'Notes', true]);
  assert.match(inbox.policyLine(rows[0]), /helper “<i>Editor”.*edits the project folder/);
});

test('the Helpers list puts a waiting approval and unreviewed edits under Needs you; only the first counts as running', () => {
  const row = (id, extra) => ({ helperSessionId: id, workId: '', state: 'queued', title: id, startedAt: 1, ...extra });
  const projection = list.projectHelpers({ runtimeRows: [row('a', { approval: { parkedId: 'p1', tool: 'write_file' } }), row('b', { state: 'completed', endedAt: 2, write: WORKTREE }), row('c', { state: 'completed', endedAt: 2, write: { ...WORKTREE, outcome: 'merged', needsAttention: false } })] });
  assert.deepEqual(projection.needsYou.map((entry) => [entry.helperSessionId, entry.live, entry.statusLabel]).sort(), [['a', true, 'Waiting for you'], ['b', false, 'Edits to review']]);
  assert.deepEqual(projection.finished.map((entry) => entry.helperSessionId), ['c']);
  assert.match(list.renderProjection(projection), /1 running/);
});

test('the detail of a waiting helper says so and carries where it writes', () => {
  const child = detail.childFromSession({ helperSessionId: 'h', state: 'queued', title: 'Editor', write: WORKTREE, approval: { parkedId: 'p1', tool: 'write_file' } });
  assert.deepEqual([child.statusLabel, child.access, child.write.kind, child.approval.parkedId], ['Waiting for you', 'write', 'worktree', 'p1']);
  assert.equal(detail.childFromSession({ helperSessionId: 'h', state: 'completed', write: null }).access, undefined);
});

test('deleting a chat asks about unmerged helper edits; Cancel deletes nothing', async () => {
  const run = async (helpers, choice) => {
    const asked = [];
    const proceeded = [];
    const windowRef = { document: {}, inventoryHelpOverlay: { createHelpOverlay: () => ({}) }, jennyShell: { subagentControl: { listHelpers: async () => ({ ok: true, helpers }) } },
      rendererIdeConfirmDialog: { createIdeConfirmDialog: () => ({ choose: async (spec) => { asked.push(spec); return choice; } }) } };
    const fill = (key, text, params) => text.replace(/\{(\w+)\}/g, (match, name) => params?.[name] ?? match);
    assert.equal(promptHelperEditsBeforeDelete({ sessionId: 'chat-a', state: {}, windowRef, jt: fill, jtn: (key, count, params, one, other) => fill(key, count === 1 ? one : other, params),
      appendClientLog() {}, proceedDelete: (options) => proceeded.push(options) }), true);
    await settle();
    return { asked, proceeded };
  };
  const none = await run([{ write: { ...WORKTREE, outcome: 'merged' } }], 'keep');
  assert.deepEqual([none.asked.length, none.proceeded], [0, [{ helperWorktrees: 'ask' }]], 'the delete still refuses late edits');
  assert.deepEqual((await run([{ write: WORKTREE }], 'cancel')).proceeded, []);
  assert.deepEqual((await run([{ write: WORKTREE }], 'keep')).proceeded, [{ helperWorktrees: 'keep' }]);
  const discard = await run([{ write: WORKTREE }, { write: WORKTREE }], 'discard');
  assert.deepEqual(discard.proceeded, [{ helperWorktrees: 'discard' }]);
  assert.deepEqual(discard.asked[0].choices.map((item) => item.label), ['Keep worktrees on disk', 'Discard edits and delete']);
  assert.match(discard.asked[0].message, /^2 helpers/);
});

test('JB-338: files the review did not show are named, and Merge sends nothing until the owner says yes', async () => {
  const review = { ...REVIEW, merge: { ...REVIEW.merge, unseen: { hidden: ['.env'], partial: ['a.bin'], unlisted: 3 } } };
  for (const yes of [false, true]) {
    const asked = [];
    const r = rig({ review, confirm: async (options) => { asked.push(options); return yes; } });
    r.render(); await settle();
    r.click('[data-subagent-edits="merge"]'); await settle();
    assert.match(asked[0].message, /\.env.*Not shown in full: a\.bin.*3 more files are not in the list/);
    assert.deepEqual(r.calls.filter(([name]) => name === 'mergeHelperEdits').map(([, request]) => request),
      yes ? [{ sessionId: 'chat-a', helperSessionId: 'helper-1', reviewed: 'd1', confirmedUnseen: true }] : []);
  }
  const said = [];
  const left = rig({ review: { ...REVIEW, merge: { ...REVIEW.merge, unseen: { hidden: [], partial: [], unlisted: 0, left: true } } },
    confirm: async (options) => { said.push(options); return true; } });
  left.render(); await settle();
  left.click('[data-subagent-edits="merge"]'); await settle();
  assert.match(`${said[0].title} ${said[0].message}`, /^Merge without these files\?.*deleted with its copy\. To save them, choose Keep/);
  assert.equal(left.calls.find(([name]) => name === 'mergeHelperEdits')[1].confirmedUnseen, true);
  const spoken = [];
  const gone = rig({ review: { ok: false, reason: 'worktree_missing' }, confirm: async (options) => { spoken.push(options.message); return false; } });
  gone.render(); await settle();
  gone.click('[data-subagent-edits="discard"]'); await settle();
  assert.match(spoken[0], /nothing on disk is deleted/, 'JB-346');
  assert.match(refusalCopy('review_outdated'), /changed after you read them/);
});
