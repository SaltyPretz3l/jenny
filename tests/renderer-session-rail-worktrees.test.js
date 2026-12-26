'use strict';

// Row 237 Slice 3 (owner picks D1 A, D2 B, D3 A): Session column branch/worktree
// row markup, folded worktree pill, missing-worktree recovery, detached HEAD,
// disabled states, lazy picker menu, switch + Undo toast, keyboard, and teardown.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const sections = require('../renderer/chat/renderer-session-rail-sections');
const model = require('../renderer/chat/renderer-session-rail-model');
const render = require('../renderer/chat/renderer-session-rail-render');
const railMod = require('../renderer/chat/renderer-session-rail');
const worktreesMod = require('../renderer/chat/renderer-session-rail-worktrees');
const actionButton = require('../renderer/inventory/action-button');
const stringUtils = require('../shared/string-utils');

const jt = (key, fallback, params) => (params
  ? String(fallback).replace(/\{(\w+)\}/g, (m, n) => (Object.prototype.hasOwnProperty.call(params, n) ? String(params[n]) : m))
  : String(fallback));
const wrap = (data, state = 'available') => ({ state, sampled_at: null, reason: null, data });
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };

function parse(html) {
  return new JSDOM(`<body>${html}</body>`).window.document;
}

describe('Session Rail worktree model & markup (Row 237 Slice 3)', () => {
  test('D1 A: branch row places caret immediately after branch name and right-aligns worktree tag', () => {
    const env = sections.buildEnvironment({
      project_name: 'Jenny',
      display_path: 'D:\\scratch\\jenny-wt\\row236-int',
      branch: 'wt/row236-int',
      worktree_id: 'linked',
      execution_environment: 'local',
      run_mode: 'auto',
    }, jt, { hub: { seams: { move: true, runMode: true, worktreeSwitch: true } } });

    const branchRow = env.rows.find((row) => row.key === 'branch');
    assert.equal(branchRow.kind, 'branch');
    assert.equal(branchRow.disabled, false);
    assert.equal(branchRow.tag, 'worktree');
    assert.equal(branchRow.meta, 'worktree');

    const doc = parse(render.bodyHtml(env));
    const btn = doc.querySelector('[data-rail-worktree="switch"]');
    assert.ok(btn);
    assert.equal(btn.getAttribute('aria-haspopup'), 'menu');
    assert.equal(btn.disabled, false);
    const children = Array.from(btn.children);
    assert.equal(children[0].textContent, 'wt/row236-int');
    assert.ok(children[1].classList.contains('session-hub-caret'), 'caret sits directly after branch label');
    assert.ok(children[1].classList.contains('inv-disclosure-chevron--trailing') && btn.querySelector('svg') === null, 'the caret is the shared trailing chevron');
    assert.ok(children[2].classList.contains('session-hub-branch-tag'), 'worktree tag sits at trailing edge');
    assert.equal(children[2].textContent, 'worktree');
  });

  test('D2 B + F1: missing worktree keeps Environment open with amber dot, caret after label, and right-aligned Switch', () => {
    const env = sections.buildEnvironment({
      project_name: 'Jenny',
      display_path: null,
      branch: null,
      worktree_id: null,
      worktree_status: 'missing',
      worktree_folder_name: 'row236-int',
      execution_environment: 'local',
      run_mode: 'auto',
    }, jt, { hub: { seams: { move: true, runMode: true, worktreeSwitch: true } } });

    assert.deepEqual(env.rows.map((r) => r.key), ['project', 'path', 'branch', 'context', 'runmode']);
    const doc = parse(render.bodyHtml(env));
    const folder = doc.querySelector('[data-row-key="path"]');
    assert.equal(folder.tagName, 'DIV', 'missing folder row is non-interactive muted text');
    assert.match(folder.textContent, /row236-int.*missing/);
    const branchBtn = doc.querySelector('[data-rail-worktree="switch"]');
    assert.ok(branchBtn.classList.contains('session-hub-branch--missing'));
    const children = Array.from(branchBtn.children);
    assert.equal(children[0].textContent, 'Worktree missing');
    assert.ok(children[1].classList.contains('session-hub-caret'));
    assert.equal(children[2].textContent, 'Switch');
    assert.ok(doc.querySelector('.session-hub-row--branch .status-dot--warn'));
  });

  test('F3 + F7: detached HEAD renders HEAD (<sha>) and folded Environment keeps non-shrinking worktree pill', () => {
    const summary = {
      session_id: 's1',
      environment: wrap({
        project_name: 'Jenny',
        display_path: 'D:\\scratch\\jenny-wt\\bisect',
        branch: null,
        detached: true,
        head: 'a1b2c3d999',
        worktree_id: 'linked',
        execution_environment: 'local',
        run_mode: 'auto',
      }),
      context: wrap({ used_tokens: 10, capacity_tokens: 100, scope: 'request' }),
    };
    const openVm = model.buildRailViewModel({
      summary, sessionId: 's1', jt, hub: { seams: { worktreeSwitch: true } },
    });
    const openEnv = openVm.sections.find((s) => s.key === 'this_chat');
    assert.equal(openEnv.rows.find((r) => r.key === 'branch').text, 'HEAD (a1b2c3d)');

    const foldedVm = model.buildRailViewModel({
      summary, sessionId: 's1', jt, overrides: { this_chat: false }, hub: { seams: { worktreeSwitch: true } },
    });
    const foldedEnv = foldedVm.sections.find((s) => s.key === 'this_chat');
    const headDoc = parse(render.valueHtml(foldedEnv));
    assert.equal(headDoc.querySelector('.session-rail-value-text').textContent, 'Jenny · HEAD (a1b2c3d)');
    assert.equal(headDoc.querySelector('.session-hub-branch-tag').textContent, 'worktree');
  });

  test('F5: busy, hosted, and sandbox states disable the branch row with a visible one-line reason', () => {
    const busyEnv = sections.buildEnvironment({
      project_name: 'Jenny', display_path: 'D:\\Work\\jenny', branch: 'main',
      worktree_id: null, execution_environment: 'local', run_mode: 'auto',
    }, jt, { hub: { streaming: true, seams: { worktreeSwitch: true } } });
    const busyDoc = parse(render.bodyHtml(busyEnv));
    assert.equal(busyDoc.querySelector('[data-rail-worktree]').disabled, true);
    assert.equal(busyDoc.querySelector('.session-hub-branch-note').textContent, 'Wait for this chat to finish first.');

    const hostedEnv = sections.buildEnvironment({
      project_name: 'Jenny', display_path: '/app/jenny', branch: 'main',
      worktree_id: null, execution_environment: 'hosted', run_mode: 'auto',
    }, jt, { hub: { seams: { worktreeSwitch: true } } });
    assert.equal(parse(render.bodyHtml(hostedEnv)).querySelector('.session-hub-branch-note').textContent, 'Not available on a hosted chat.');

    const sandboxEnv = sections.buildEnvironment({
      project_name: 'Jenny', display_path: 'D:\\Work\\jenny', branch: 'main',
      worktree_id: null, execution_environment: 'sandbox', run_mode: 'auto',
    }, jt, { hub: { seams: { worktreeSwitch: true } } });
    assert.equal(parse(render.bodyHtml(sandboxEnv)).querySelector('.session-hub-branch-note').textContent, 'Not available in sandbox mode.');
  });
});

describe('Session Rail lazy worktree picker & Undo toast (Row 237 Slice 3)', () => {
  test('clicking branch opens D3 A menu lazily, switches worktree, fires Undo toast, and disposes cleanly', async (t) => {
    const dom = new JSDOM('<!doctype html><body><div id="host"></div><div id="pane" data-pane-id="0"><div class="chat-thread-stage"></div></div></body>');
    const win = dom.window;
    win.inventoryActionButton = actionButton;
    win.stringUtils = stringUtils;
    win.rendererSessionRailSections = sections;
    win.rendererSessionRailWorktrees = worktreesMod;

    let sessionId = 'sess_wt_1';
    let listCount = 0;
    const selectCalls = [];
    const toasts = [];
    let current = 'git_8e4f91a2';

    const bridge = {
      getSummary: async () => ({
        schema_version: 1,
        ok: true,
        coordination_revision: 1,
        workspace_view: { disclosures: {} },
        summary: {
          session_id: sessionId,
          revision: 1,
          environment: wrap({
            project_name: 'Jenny',
            display_path: current === 'main' ? 'D:\\Work\\jenny' : 'D:\\scratch\\jenny-wt\\row236-int',
            branch: current === 'main' ? 'main' : 'wt/row236-int',
            worktree_id: current === 'main' ? null : 'linked',
            execution_environment: 'local',
            run_mode: 'auto',
          }),
          context: wrap({ used_tokens: 100, capacity_tokens: 1000, scope: 'request' }),
        },
      }),
      setView: async () => ({ schema_version: 1, ok: true, workspace_view: { disclosures: {} }, coordination_revision: 1 }),
      listWorktrees: async () => {
        listCount += 1;
        return {
          schema_version: 1,
          ok: true,
          worktree_missing: false,
          worktrees: [
            { select_id: 'main', branch: 'main', kind: 'main', folder_name: 'jenny', source: 'primary', current: current === 'main', selectable: true, status: 'available', display_path: 'D:\\Work\\jenny' },
            { select_id: 'git_8e4f91a2', branch: 'wt/row236-int', kind: 'linked', folder_name: 'row236-int', source: 'external', current: current === 'git_8e4f91a2', selectable: true, status: 'available', display_path: 'D:\\scratch\\jenny-wt\\row236-int' },
            { select_id: 'wt_1', branch: 'wt/sidebar', kind: 'linked', folder_name: 'sidebar', source: 'jenny', current: false, selectable: true, status: 'available', display_path: 'D:\\Work\\jenny-worktrees\\sidebar' },
            { select_id: 'wt_2', branch: 'wt/gone', kind: 'linked', folder_name: 'gone', source: 'jenny', current: false, selectable: false, status: 'missing', display_path: 'D:\\Work\\jenny-worktrees\\gone' },
          ],
        };
      },
      selectWorktree: async (req) => {
        selectCalls.push(req);
        const prev = current;
        current = req.worktree_id;
        return {
          schema_version: 1,
          ok: true,
          unchanged: false,
          active_select_id: current,
          previous_select_id: prev,
          branch: current === 'main' ? 'main' : 'wt/row236-int',
          kind: current === 'main' ? 'main' : 'linked',
          folder_name: current === 'main' ? 'jenny' : 'row236-int',
        };
      },
      onChanged: () => () => {},
    };

    const host = dom.window.document.getElementById('host');
    const pane = dom.window.document.getElementById('pane');
    railMod.configure({ getHost: () => host, isShown: () => true });
    const rail = railMod.mountSessionRail({
      pane,
      windowRef: win,
      getSessionId: () => sessionId,
      bridge,
      jt,
      showToast: (msg, opts) => toasts.push({ msg, opts }),
    });
    t.after(() => {
      rail.dispose();
      railMod.configure({ getHost: null, isShown: null });
    });

    await flush();
    assert.equal(listCount, 0, 'mounting the rail does not call listWorktrees eagerly');

    const branchBtn = host.querySelector('[data-rail-worktree="switch"]');
    assert.ok(branchBtn);
    branchBtn.click();
    await flush();

    assert.equal(listCount, 1);
    const menu = dom.window.document.getElementById('sessionWorktreeMenu');
    assert.ok(menu, 'worktree menu opened');
    const items = Array.from(menu.querySelectorAll('[data-worktree-menu-item]'));
    assert.equal(items.length, 4);
    assert.equal(items[0].querySelector('.project-menu-detail').textContent, 'Main folder');
    assert.equal(items[1].querySelector('.project-menu-detail').textContent, 'row236-int · External');
    assert.equal(items[1].getAttribute('aria-checked'), 'true');
    assert.equal(items[2].querySelector('.project-menu-detail').textContent, 'sidebar · Jenny');
    assert.equal(items[3].querySelector('.project-menu-detail').textContent, 'Folder missing · gone');
    assert.equal(items[3].getAttribute('aria-disabled'), 'true');
    assert.equal(menu.querySelector('.project-menu-footnote').textContent, 'Applies to this chat only. Your Workspace folder stays unchanged.');

    // Pick main -> switches, closes menu, shows toast with Undo
    items[0].click();
    await flush();
    assert.equal(dom.window.document.getElementById('sessionWorktreeMenu'), null);
    assert.deepEqual(selectCalls[0], { schema_version: 1, session_id: 'sess_wt_1', worktree_id: 'main' });
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].msg, 'Returned this chat to main. Workspace folder unchanged.');
    assert.equal(toasts[0].opts.actions[0].label, 'Undo');

    // Click Undo -> restores git_8e4f91a2 without stacking another Undo action
    toasts[0].opts.actions[0].onClick();
    await flush();
    assert.deepEqual(selectCalls[1], { schema_version: 1, session_id: 'sess_wt_1', worktree_id: 'git_8e4f91a2' });
    assert.equal(toasts.length, 2);
    assert.equal(toasts[1].msg, 'Switched this chat to wt/row236-int. Workspace folder unchanged.');
    assert.equal(toasts[1].opts.actions, undefined);

    // Escape closes an open menu cleanly
    host.querySelector('[data-rail-worktree="switch"]').click();
    await flush();
    assert.ok(dom.window.document.getElementById('sessionWorktreeMenu'));
    dom.window.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(dom.window.document.getElementById('sessionWorktreeMenu'), null);

    // Switching sessions closes any open menu
    host.querySelector('[data-rail-worktree="switch"]').click();
    await flush();
    assert.ok(dom.window.document.getElementById('sessionWorktreeMenu'));
    sessionId = 'sess_wt_2';
    rail.syncSession();
    assert.equal(dom.window.document.getElementById('sessionWorktreeMenu'), null);
  });

  test('in-flight cancel, hide close, single-checkout empty state, error retry, ArrowDown/Tab, and refusal toast (Review #2, #3, #7)', async (t) => {
    const dom = new JSDOM('<!doctype html><body><div id="host"></div><div id="pane" data-pane-id="0"><div class="chat-thread-stage"></div></div></body>');
    const win = dom.window;
    win.inventoryActionButton = actionButton;
    win.stringUtils = stringUtils;
    win.rendererSessionRailSections = sections;
    win.rendererSessionRailWorktrees = worktreesMod;

    let shown = true;
    let mode = 'pending';
    let releasePending = null;
    const toasts = [];
    const bridge = {
      getSummary: async () => ({
        schema_version: 1, ok: true, coordination_revision: 1, workspace_view: { disclosures: {} },
        summary: {
          session_id: 's_edge', revision: 1,
          environment: wrap({ project_name: 'Jenny', display_path: 'D:\\Work\\jenny', branch: 'main', worktree_id: null, execution_environment: 'local', run_mode: 'auto' }),
          context: wrap({ used_tokens: 10, capacity_tokens: 100, scope: 'request' }),
        },
      }),
      setView: async () => ({ schema_version: 1, ok: true, workspace_view: { disclosures: {} }, coordination_revision: 1 }),
      listWorktrees: async () => {
        if (mode === 'pending') return new Promise((resolve) => { releasePending = resolve; });
        if (mode === 'error') return { schema_version: 1, ok: false, reason: 'git_list_failed' };
        return {
          schema_version: 1, ok: true, worktree_missing: false,
          worktrees: [{ select_id: 'main', branch: 'main', kind: 'main', folder_name: 'jenny', source: 'primary', current: true, selectable: true, status: 'available', display_path: 'D:\\Work\\jenny' }],
        };
      },
      selectWorktree: async () => ({ schema_version: 1, ok: false, reason: 'worktree_stale' }),
      onChanged: () => () => {},
    };

    const host = dom.window.document.getElementById('host');
    const pane = dom.window.document.getElementById('pane');
    railMod.configure({ getHost: () => host, isShown: () => shown });
    const rail = railMod.mountSessionRail({
      pane, windowRef: win, getSessionId: () => 's_edge', bridge, jt,
      showToast: (msg, opts) => toasts.push({ msg, opts }),
    });
    t.after(() => {
      rail.dispose();
      railMod.configure({ getHost: null, isShown: null });
    });
    await flush();

    // 1. Clicking twice while listWorktrees is still in flight cancels cleanly (never pops back open!)
    const btn = host.querySelector('[data-rail-worktree="switch"]');
    btn.click();
    assert.ok(releasePending);
    btn.click(); // cancel while pending
    releasePending({ schema_version: 1, ok: true, worktree_missing: false, worktrees: [{ select_id: 'main', branch: 'main', kind: 'main', folder_name: 'jenny', source: 'primary', current: true, selectable: true, status: 'available' }] });
    await flush();
    assert.equal(dom.window.document.getElementById('sessionWorktreeMenu'), null, 'cancelled in-flight fetch never pops menu open');

    // 2. Load error shows Try again; clicking Try again reloads into single-checkout empty state
    mode = 'error';
    btn.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flush();
    const errMenu = dom.window.document.getElementById('sessionWorktreeMenu');
    assert.ok(errMenu);
    assert.match(errMenu.querySelector('.project-menu-note').textContent, /Couldn't read Git worktrees/);
    mode = 'single';
    errMenu.querySelector('[data-worktree-menu-item]').click();
    await flush();
    const singleMenu = dom.window.document.getElementById('sessionWorktreeMenu');
    assert.ok(singleMenu);
    assert.equal(singleMenu.querySelector('.worktree-menu-empty').textContent, 'No other Git worktrees in this project yet.');

    // 3. Tab inside menu closes and restores focus to Branch button
    singleMenu.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    assert.equal(dom.window.document.getElementById('sessionWorktreeMenu'), null);
    assert.equal(dom.window.document.activeElement, btn);

    // 4. Hiding the rail (e.g., view switch / drawer collapse) closes an open menu cleanly
    btn.click();
    await flush();
    assert.ok(dom.window.document.getElementById('sessionWorktreeMenu'));
    shown = false;
    rail.syncHost();
    assert.equal(dom.window.document.getElementById('sessionWorktreeMenu'), null);

    // 5. Refusal copy handles worktree_stale cleanly
    assert.equal(worktreesMod.refusalMessage('worktree_stale', jt), 'That worktree folder is no longer available.');
  });
});

describe('A helper copy in the worktree menu (owner, 2026-12-25)', () => {
  async function openMenu(t, { files, ignored = 0, answer = 'delete', result = { ok: true } }) {
    const dom = new JSDOM('<body><button id="anchor"></button></body>', { pretendToBeVisual: true });
    const win = dom.window;
    const asked = []; const deleted = []; const toasts = [];
    win.inventoryHelpOverlay = { createHelpOverlay: () => ({}) };
    win.rendererIdeConfirmDialog = { createIdeConfirmDialog: () => ({ choose: async (payload) => { asked.push(payload); return answer; } }) };
    const menu = worktreesMod.createWorktreeMenu({ win, doc: win.document, tray: win.document.body, jt, getSessionId: () => 's1',
      scheduleFetch: () => {}, getShowToast: () => (msg) => toasts.push(msg),
      bridge: {
        listWorktrees: async () => ({ ok: true, worktrees: [
          { select_id: 'main', branch: 'main', kind: 'main', current: true, selectable: true },
          { select_id: 'wt_1', branch: 'jenny-helper/tidy', folder_name: 'tidy', source: 'jenny', selectable: true, helper_copy: { files, ignored, digest: 'd1' } }] }),
        selectWorktree: async () => assert.fail('a delete never switches the chat'),
        deleteHelperWorktree: async (request) => { deleted.push(request); return result; },
      } });
    t.after(() => { menu.dispose(); win.close(); });
    menu.toggle(win.document.getElementById('anchor'));
    await flush();
    const el = win.document.getElementById('sessionWorktreeMenu');
    return { win, el, asked, deleted, toasts, bin: el.querySelector('[data-worktree-delete]') };
  }

  test('says what is in it, asks first, and deletes what was shown', async (t) => {
    const f = await openMenu(t, { files: 4 });
    assert.equal(f.el.querySelectorAll('[data-worktree-delete]').length, 1, 'only the copy has a bin');
    assert.equal(f.el.querySelector('.worktree-menu-line .project-menu-detail').textContent, 'Left by a helper · 4 files changed');
    assert.equal(f.bin.getAttribute('aria-label'), 'Delete the copy jenny-helper/tidy');
    f.bin.click();
    await flush();
    assert.match(f.asked[0].message, /jenny-helper\/tidy .*\(4 files changed\).*cannot be undone/);
    assert.deepEqual(f.deleted, [{ schema_version: 1, session_id: 's1', worktree_id: 'wt_1', digest: 'd1' }]);
    assert.deepEqual(f.toasts, ['Copy deleted.']);
  });

  test('Cancel deletes nothing; a refusal says why; an empty copy says so', async (t) => {
    const kept = await openMenu(t, { files: 0, answer: 'cancel' });
    assert.match(kept.el.textContent, /Left by a helper · no changes/);
    kept.bin.click();
    await flush();
    assert.match(kept.asked[0].message, /It has no changes\./);
    assert.deepEqual([kept.deleted, kept.toasts], [[], []]);
    const refused = await openMenu(t, { files: null, result: { ok: false, reason: 'copy_in_use' } });
    refused.bin.click();
    await flush();
    assert.deepEqual(refused.toasts, ['A chat still works in that copy, so it was not deleted.']);
    const half = await openMenu(t, { files: 1, ignored: 2, result: { ok: false, reason: 'copy_half_deleted' } });
    half.bin.click();
    await flush();
    assert.match(half.asked[0].message, /\(1 file changed\).*Files in it that Git ignores go too\.$/);
    assert.match(half.toasts[0], /Its changes may be gone already\./);
    const ignored = await openMenu(t, { files: 0, ignored: 1, answer: 'cancel' });
    assert.match(ignored.el.textContent, /Left by a helper · only files Git ignores/);
  });
});
