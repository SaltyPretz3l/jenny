'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const createDOMPurify = require('dompurify');
const { createProjectRecapRail } = require('../renderer/features/renderer-project-recap-rail');
const { projectHeadHtml } = require('../renderer/features/renderer-task-rail-render');

function sampleFacts(overrides = {}) {
  return {
    projectId: 'project_alpha',
    projectName: 'budget-tracker',
    isGeneral: false,
    assembledAt: '2026-12-27T06:55:00.000Z',
    folder: { hasFolder: true, folderMissing: false },
    waiting: [{ kind: 'approval', count: 1, sessionId: 's1', sessionTitle: 'Add Q3 rollover check' }],
    changes: { available: true, branch: 'main', fileCount: 3, additions: 40, deletions: 10, files: ['a.py'] },
    checks: { configsCount: 1, latestRuns: [{ runId: 'r1', configId: 'pytest', configName: 'pytest', status: 'failed', exitCode: 1, passedCount: 42, failedCount: 1, finishedAt: '2026-12-27T06:40:00.000Z' }] },
    snags: { totalCount: 2, items: [{ kind: 'exit', toolName: 'run_command', exitCode: 1, errorCode: null, testCounts: null, at: '2026-12-27T06:40:00.000Z', sessionId: 's1', sessionTitle: 'Add Q3 rollover check' }] },
    tasks: { openCount: 1, doneCount: 0, open: [{ id: 't1', title: 'Fix DST boundary', isDue: true, createdAt: '2026-12-26T10:00:00.000Z' }], recentDone: [] },
    recentChats: [{ id: 's1', title: 'Add Q3 rollover check', updatedAt: '2026-12-27T06:45:00.000Z', hasActiveTurn: false }],
    totalChats: 1,
    lockedChatCount: 0,
    notes: { hasContent: true, updatedAt: '2026-12-27T05:00:00.000Z' },
    isEmpty: false,
    summaryAvailability: { available: true, reason: null, model: 'Qwen4-35B-A3B', excludedLockedChats: 0 },
    ...overrides,
  };
}

function mountRecap(t, options = {}) {
  const prevPurify = globalThis.DOMPurify;
  globalThis.DOMPurify = createDOMPurify;
  const dom = new JSDOM('<!doctype html><html><body><div id="artifactReviewPanel"><div class="preview"></div></div></body></html>', { url: 'http://localhost/' });
  const win = dom.window;
  // Simulate markdown-utils attaching safe-markdown's hardenAttributes hook
  // (which strips every `class` attribute) to window.DOMPurify!
  win.DOMPurify = createDOMPurify(win);
  win.DOMPurify.addHook('afterSanitizeAttributes', (node) => { node.removeAttribute?.('class'); });
  const panelEl = win.document.getElementById('artifactReviewPanel');
  const preview = panelEl.querySelector('.preview');
  const calls = { getFacts: [], summarize: [], cancel: [], openChat: [], openMode: [], notes: 0, views: [], revealedViews: [], located: [] };
  win.rendererIdeWorkbenchWiring = {
    getActive: () => ({ workbench: { revealView: (id) => calls.revealedViews.push(id) } }),
  };

  win.jennyShell = {
    projectRecap: {
      getFacts: (pid) => {
        calls.getFacts.push(pid);
        return options.getFacts ? options.getFacts(pid) : Promise.resolve({ ok: true, facts: sampleFacts({ projectId: pid }) });
      },
      summarize: (pid, opts) => {
        calls.summarize.push({ pid, opts });
        return options.summarize ? options.summarize(pid, opts) : Promise.resolve({
          ok: true,
          model: 'Qwen4-35B-A3B',
          summary: { markdown: '## Goal\n- Fix dates', sections: { goal: ['Fix dates'], decisions: ['Keep `<b>UTC</b>`'], next_up: ['Run tests'] } },
          scope: { excludedLockedChats: 0 },
        });
      },
      cancelSummary: (reqId) => { calls.cancel.push(reqId); return Promise.resolve({ ok: true, cancelled: true }); },
    },
    clipboard: { writeText: async () => {} },
  };

  const state = {
    currentSessionId: options.currentSessionId !== undefined ? options.currentSessionId : 's1',
    sessions: [
      { id: 's1', project_id: 'project_alpha', title: 'Add Q3 rollover check' },
      { id: 's2', project_id: 'project_general', title: 'General chat' },
    ],
    ui: { artifactReview: { mode: 'project_recap', enabled: true, collapsed: false } },
    features: { featureFlags: { project_recap: true } },
    companion: { openLoopsBoard: {} },
  };

  const rail = createProjectRecapRail({
    state,
    windowRef: win,
    dom: { artifactReviewPanel: panelEl },
    openArtifactRail: (mode) => { calls.openMode.push(mode); state.ui.artifactReview.mode = mode; },
    renderArtifactReviewPanel: () => { if (state.ui.artifactReview.mode === 'project_recap') rail.renderRailContent(preview); },
    openNotes: () => { calls.notes += 1; state.ui.artifactReview.mode = 'notes'; },
    activateWorkspaceSession: (sid) => calls.openChat.push(sid),
    setActiveView: (v) => calls.views.push(v),
    getProjectSwitcher: () => ({ locateProjectFolder: async (pid) => { calls.located.push(pid); return { ok: true }; } }),
  });
  rail.bind();
  t.after(() => {
    rail.dispose();
    if (prevPurify === undefined) delete globalThis.DOMPurify;
    else globalThis.DOMPurify = prevPurify;
  });
  return { win, panelEl, preview, state, rail, calls };
}

test('Recap rail renders instant observed facts, keeps classes with hooked DOMPurify, and preserves snags & focus', async (t) => {
  const ctx = mountRecap(t);
  ctx.rail.open();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.calls.getFacts.length, 1);
  assert.equal(ctx.calls.summarize.length, 0, 'zero inference on open (D2 A)');
  assert.ok(ctx.panelEl.querySelector('.pr-rail'), 'CSS classes survive hooked window.DOMPurify');
  assert.ok(ctx.panelEl.querySelector('.inv-segmented-option'), 'segmented control classes survive');
  assert.ok(ctx.panelEl.querySelector('.status-dot'), 'status-dot classes survive');
  assert.match(ctx.panelEl.textContent, /Waiting on you/);
  assert.match(ctx.panelEl.textContent, /Recent snags · 2/);
  const details = ctx.panelEl.querySelector('details[data-recap-snags="1"]');
  assert.ok(details);
  assert.equal(details.open, false, 'snags folded by default (D3 A)');
  details.open = true;
  details.dispatchEvent(new ctx.win.Event('toggle'));
  const recapSeg = ctx.panelEl.querySelector('[data-inv-segmented="project-tab-side"] [data-value="project_recap"]');
  recapSeg.focus();
  ctx.panelEl.querySelector('[data-action="recap-refresh"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.panelEl.querySelector('details[data-recap-snags="1"]').open, true, 'open state survives repaint');
  assert.equal(ctx.win.document.activeElement?.dataset?.value, 'project_recap', 'keyboard focus survives repaint');
  ctx.panelEl.querySelector('[data-action="recap-summarize"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.panelEl.querySelector('.pr-summary__list code')?.textContent, '<b>UTC</b>', 'backticks become code, the rest stays text');
});

test('Recap rail disables Summarize with reason when no model loaded and supports Stop cancellation', async (t) => {
  const noModelCtx = mountRecap(t, {
    getFacts: async () => ({
      ok: true,
      facts: sampleFacts({
        isGeneral: true,
        projectName: 'General',
        folder: { hasFolder: false, folderMissing: false },
        changes: null,
        checks: null,
        snags: { totalCount: 0, items: [] },
        summaryAvailability: { available: false, reason: 'no_model_loaded' },
      }),
    }),
  });
  noModelCtx.rail.open();
  await new Promise((r) => setTimeout(r, 10));
  const btn = noModelCtx.panelEl.querySelector('[data-action="recap-summarize"]');
  assert.equal(btn.disabled, true);
  assert.match(noModelCtx.panelEl.textContent, /Load a local or cloud model/);
  assert.equal(noModelCtx.panelEl.querySelector('details[data-recap-snags="1"]'), null, 'snags omitted when zero');
  assert.match(noModelCtx.panelEl.textContent, /General has no folder/);

  let resolveSummary;
  const liveCtx = mountRecap(t, {
    summarize: () => new Promise((resolve) => { resolveSummary = resolve; }),
  });
  liveCtx.rail.open();
  await new Promise((r) => setTimeout(r, 10));
  liveCtx.panelEl.querySelector('[data-action="recap-summarize"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.match(liveCtx.panelEl.textContent, /Jenny is writing a summary/);
  liveCtx.panelEl.querySelector('[data-action="recap-stop-summary"]').click();
  assert.equal(liveCtx.calls.cancel.length, 1);
  resolveSummary({ ok: false, reason: 'cancelled' });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(liveCtx.panelEl.querySelector('[data-action="recap-summarize"]'), 'returns cleanly to idle');
});

test('Recap rail drops stale facts after project switch and handles click-throughs', async (t) => {
  const resolvers = {};
  const ctx = mountRecap(t, {
    getFacts: (pid) => new Promise((resolve) => { resolvers[pid] = resolve; }),
  });
  ctx.rail.open('project_alpha');
  ctx.rail.open('project_general');
  await new Promise((r) => setTimeout(r, 10));
  resolvers.project_general({ ok: true, facts: sampleFacts({ projectId: 'project_general', projectName: 'General', recentChats: [{ id: 's2', title: 'General chat', updatedAt: '2026-12-27T06:00:00.000Z' }] }) });
  await new Promise((r) => setTimeout(r, 10));
  resolvers.project_alpha({ ok: true, facts: sampleFacts({ projectId: 'project_alpha', projectName: 'budget-tracker' }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.match(ctx.panelEl.querySelector('.project-tab-name').textContent, /General/);

  ctx.panelEl.querySelector('[data-action="recap-open-chat"][data-recap-session="s2"]').click();
  assert.deepEqual(ctx.calls.openChat, ['s2']);

  ctx.panelEl.querySelector('[data-action="recap-open-tests"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ctx.calls.views, ['ide']);
  assert.deepEqual(ctx.calls.revealedViews, ['test-runner']);
});

test('Recap rail cancels prior summary on project switch, clears no-chat override, shows refresh errors, and wires task/Locate clicks', async (t) => {
  let failRefresh = false;
  const ctx = mountRecap(t, {
    currentSessionId: '',
    getFacts: async (pid) => {
      if (failRefresh) return { ok: false, reason: 'facts_failed' };
      return { ok: true, facts: sampleFacts({ projectId: pid, folder: { hasFolder: true, folderMissing: true }, changes: null, checks: null }) };
    },
    summarize: () => new Promise(() => {}),
  });
  ctx.rail.open('project_general');
  await new Promise((r) => setTimeout(r, 10));
  ctx.panelEl.querySelector('[data-action="recap-summarize"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.calls.summarize.length, 1);

  // Switching to another project cancels the previous project's in-flight summary.
  ctx.rail.open('project_alpha');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.calls.cancel.length, 1, 'prior project summary cancelled on switch');

  // Missing folder exposes Locate button wired to project switcher.
  ctx.panelEl.querySelector('[data-action="recap-locate-folder"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ctx.calls.located, ['project_alpha']);

  // Refresh failure after loaded facts surfaces an alert banner without hiding last snapshot.
  failRefresh = true;
  ctx.panelEl.querySelector('[data-action="recap-refresh"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(ctx.panelEl.querySelector('[role="alert"]'), 'refresh failure is visible');
  assert.match(ctx.panelEl.textContent, /Fix DST boundary/, 'last loaded snapshot remains visible');

  // Clicking a task row sets taskRail scope + expandedTaskId.
  ctx.panelEl.querySelector('[data-action="recap-open-tasks"][data-recap-task="t1"]').click();
  assert.equal(ctx.state.ui.taskRail.scope, 'project_alpha');
  assert.equal(ctx.state.ui.taskRail.expandedTaskId, 't1');

  // Opening a chat after opening Recap with no active chat clears overrideProjectId.
  ctx.state.ui.artifactReview.mode = 'project_recap';
  ctx.rail.open('project_general');
  ctx.state.currentSessionId = 's1';
  ctx.rail.renderRailContent(ctx.preview);
  assert.equal(ctx.calls.getFacts[ctx.calls.getFacts.length - 1], 'project_alpha');
});

test('projectHeadHtml renders 3 segments by default and falls back to 2 when showRecap is false', () => {
  const three = projectHeadHtml({ projectName: 'jenny', side: 'project_recap', openCount: 2, showRecap: true });
  assert.match(three, /data-value="tasks"[\s\S]*data-value="notes"[\s\S]*data-value="project_recap"/);
  const two = projectHeadHtml({ projectName: 'jenny', side: 'tasks', openCount: 2, showRecap: false });
  assert.doesNotMatch(two, /data-value="project_recap"/);
});

test('JB-665: the prompt names the model and says when it is a cloud model, and a changed model is named anew', async (t) => {
  let model = 'Qwen4-35B-A3B';
  const ctx = mountRecap(t, {
    getFacts: async () => ({ ok: true, facts: sampleFacts({ summaryAvailability: { available: true, reason: null, model, isLocal: model !== 'claude-sonnet', excludedLockedChats: 0 } }) }),
    summarize: async () => ({ ok: false, reason: 'model_changed' }),
  });
  const settle = () => new Promise((r) => setTimeout(r, 10));
  ctx.rail.open();
  await settle();
  assert.match(ctx.panelEl.textContent, /Qwen4-35B-A3B writes it with your local engine/);
  model = 'claude-sonnet';
  ctx.panelEl.querySelector('[data-action="recap-summarize"]').click();
  await settle();
  assert.equal(ctx.calls.summarize[0].opts.expectedModel, 'Qwen4-35B-A3B');
  assert.equal(ctx.calls.summarize[0].opts.expectedLocal, true);
  assert.match(ctx.panelEl.textContent, /claude-sonnet is a cloud model: .* is sent to it/);
});

test('JB-670, JB-672: a summary that a chat pushed aside, or that does not fit, says so', async (t) => {
  for (const [reason, said] of [['preempted', /A chat message needed the model/], ['context_too_small', /context is too small/]]) {
    const ctx = mountRecap(t, { summarize: async () => ({ ok: false, reason }) });
    ctx.rail.open();
    await new Promise((r) => setTimeout(r, 10));
    ctx.panelEl.querySelector('[data-action="recap-summarize"]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.match(ctx.panelEl.querySelector('[role="alert"]').textContent, said);
  }
});
