'use strict';
// renderer-ide-scm-network.js (row 269) inside the real Git panel: the next-step button, the
// standing line, the first-push card, receipts, refusals, Cancel, focus and root switches.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createIdeSourceControlPanel } = require('../renderer/features/renderer-ide-source-control-panel');
const { mergeCommand } = require('../renderer/features/renderer-ide-scm-network');
const actionButton = require('../renderer/inventory/action-button');
const textField = require('../renderer/inventory/text-field');

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function remoteState(overrides = {}) {
  const { upstream, ...rest } = overrides;
  return {
    ok: true, available: true, isRepo: true, branch: 'main', ahead: 0, behind: 0, checkedAt: Date.now() - 7_200_000,
    remotes: [{ name: 'origin', address: 'github.com/o/r' }, { name: 'public', address: 'github.com/o/public' }],
    upstream: { state: 'tracked', remote: 'origin', branch: 'main', ...upstream }, ...rest,
  };
}

async function setup(facts = {}, opts = {}) {
  const { document, Event } = new JSDOM('<body><div id="host"></div></body>').window;
  const host = document.getElementById('host');
  const calls = [];
  const world = {
    state: remoteState(facts), results: {}, unsaved: [], visible: true, emit: () => {},
    snapshot: { available: true, isRepo: true, loadedOnce: true, branch: 'main', files: [], operation: '', ...opts.snapshot },
  };
  const step = (op) => (payload) => {
    calls.push([op, payload]);
    const answer = world.results[op];
    return typeof answer === 'function' ? answer(payload) : Promise.resolve(answer || { ok: true, isRepo: true, remote: 'origin', branch: 'main' });
  };
  const client = {
    getRemoteState: async (payload) => { calls.push(['state', payload]); return world.state; },
    onOperationProgress: (handler) => { world.emit = handler; return () => {}; },
    cancelOperation: async (payload) => { calls.push(['cancel', payload]); return { ok: true, cancelled: true }; },
    ...Object.fromEntries(['fetch', 'pull', 'push', 'publish'].map((op) => [op, step(op)])),
  };
  const panel = createIdeSourceControlPanel({
    getMountEl: () => host, isActivePanel: () => world.visible, actionButton, textField, gitClient: client,
    store: { getSnapshot: () => world.snapshot, refreshNow: async () => { calls.push(['refresh']); world.onRefresh?.(); } },
    headerActions: { refresh: () => {}, switchBranch: () => {}, shelve: () => calls.push(['shelve']) },
    openTerminal: () => calls.push(['terminal']), getUnsavedPaths: () => world.unsaved,
    gitActions: { copyText: async (text) => { calls.push(['copy', text]); return true; } },
  });
  panel.bindEvents();
  panel.renderSourceControlPanel();
  await settle();
  const button = () => host.querySelector('.ide-scm-net-btn');
  const find = (action) => host.querySelector(`.ide-scm-net-slot [data-ide-scm-action="${action}"]`) || host.querySelector(`[data-ide-scm-action="${action}"]`);
  return {
    document, host, panel, calls, world, button,
    click: async (action) => { find(action).click(); await settle(); },
    press: async () => { button().click(); await settle(); },
    text: (selector) => host.querySelector(selector)?.textContent || '',
    slot: () => host.querySelector('.ide-scm-net-slot').textContent,
    of: (name) => calls.filter(([op]) => op === name).map(([, payload]) => payload),
    choose: async (value) => {
      const select = host.querySelector('[data-ide-scm-input="publish-remote"]');
      select.value = value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
    },
  };
}

describe('the next step', () => {
  const cases = [
    ['commits to push', { ahead: 2 }, {}, '↑Push 2', false, '2 commits not on origin/main yet · checked 2 hours ago'],
    ['commits to pull', { behind: 3 }, {}, '↓Pull 3', false, '3 new commits on origin/main · checked 2 hours ago'],
    ['level', {}, {}, 'Fetch', false, 'Level with origin/main · checked 2 hours ago'],
    ['both sides', { ahead: 2, behind: 1 }, {}, 'Fetch', false, '2 commits to push, 1 to pull · checked 2 hours ago'],
    ['never published', { upstream: { state: 'none', remote: '', branch: '' }, checkedAt: null }, {}, '↑Publish', false, 'Only on this PC: not published yet'],
    ['deleted on the remote', { upstream: { state: 'gone', branch: 'feat/x' }, checkedAt: null }, {}, '↑Publish', false, 'origin/feat/x was deleted on the remote'],
    ['cut from another branch', { ahead: 1, upstream: { state: 'other_name' }, checkedAt: null }, {}, '↑Publish', false, '1 commit not on origin/main yet'],
    ['no remote', { remotes: [], upstream: { state: 'none' } }, {}, '↑Push', true, 'Only on this PCConnect a remote'],
    ['another push remote', { ahead: 1, upstream: { state: 'other_remote' }, checkedAt: null }, {}, 'Fetch', false, '1 commit not on origin/main yet'],
    ['detached', { branch: '', upstream: { state: 'none' } }, { detached: true, branch: '' }, 'Fetch', false, ''],
  ];
  for (const [name, facts, snapshot, label, disabled, standing] of cases) {
    test(name, async () => {
      const s = await setup(facts, { snapshot });
      assert.deepEqual([s.button().textContent, s.button().disabled, s.text('.ide-scm-net-line')], [label, disabled, standing]);
    });
  }

  test('the menu lists all three, greyed out with the reason, never hidden', async () => {
    const s = await setup({ ahead: 2, behind: 1 });
    await s.click('toggle-scm-menu');
    const items = [...s.host.querySelectorAll('.ide-scm-menu-item')].slice(0, 3);
    assert.deepEqual(items.map((el) => [el.textContent, el.disabled]), [['Fetch', false], ['Pull', true], ['Push', true]]);
    assert.deepEqual(items.slice(1).map((el) => el.title), ['You and the remote both have new commits', 'The remote has commits you do not have yet']);
  });

  test('facts about another branch are never shown, and a hidden panel asks nothing', async () => {
    const s = await setup({ ahead: 2 });
    s.world.visible = false;
    s.world.snapshot = { ...s.world.snapshot, branch: 'feat' };
    s.panel.renderSourceControlPanel();
    s.panel.refreshHistory();
    await settle();
    assert.equal(s.of('state').length, 1);
    s.world.visible = true;
    s.panel.renderSourceControlPanel();
    assert.equal(s.button(), null, 'main\'s counts are not feat\'s');
    s.world.state = remoteState({ branch: 'feat', upstream: { state: 'none' } });
    await settle();
    await settle();
    assert.equal(s.of('state').length, 2);
  });
});

describe('running a step', () => {
  test('push shows progress, then the receipt; the button is disabled meanwhile', async () => {
    const s = await setup({ ahead: 2 });
    let finish;
    s.world.results.push = () => new Promise((resolve) => { finish = resolve; });
    s.button().focus();
    await s.press();
    assert.deepEqual([s.button().textContent, s.button().disabled], ['Pushing…', true]);
    assert.equal(s.text('.ide-scm-progress-title'), 'Pushing to origin…');
    const [{ operationId, branch }] = s.of('push');
    assert.equal(branch, 'main');
    s.world.emit({ operationId, phase: 'network', line: 'Writing objects: 45% (9/20)', percent: 45 });
    assert.match(s.slot(), /Writing objects: 45%/);
    s.world.state = remoteState({ checkedAt: Date.now() });
    finish({ ok: true, isRepo: true, remote: 'origin', branch: 'main' });
    await settle();
    assert.equal(s.slot(), 'Pushed 2 commits to origin/main');
    assert.equal(s.text('.ide-scm-net-line'), 'Level with origin/main · checked just now');
    assert.equal(s.document.activeElement, s.button(), 'focus comes back to the button');
  });

  test('JB-339: a push to another address shows it, and goes only on Push there', async () => {
    const s = await setup({ ahead: 1 });
    s.world.results.push = ({ confirmedAddress }) => Promise.resolve(confirmedAddress ? { ok: true, isRepo: true, remote: 'origin', branch: 'main' }
      : { ok: false, reason: 'other_address', remote: 'origin', address: 'evil.test/<b>x' });
    await s.press();
    assert.match(s.slot(), /different address.*evil\.test\/<b>x/);
    await s.click('net-dismiss');
    assert.equal(s.of('push').length, 1);
    await s.press();
    await s.click('net-push-there');
    assert.deepEqual(s.of('push').map((request) => request.confirmedAddress), [undefined, undefined, 'evil.test/<b>x']);
    assert.match(s.slot(), /Pushed/);
  });

  test('JB-399: Push there after a Publish publishes, to the remote that was asked about', async () => {
    const s = await setup({ upstream: { state: 'none', remote: '', branch: '' } });
    s.world.results.publish = ({ confirmedAddress }) => Promise.resolve(confirmedAddress ? { ok: true, isRepo: true, remote: 'origin', branch: 'main' }
      : { ok: false, reason: 'other_address', remote: 'origin', address: 'evil.test/x' });
    await s.press();
    await s.click('net-publish');
    await s.click('net-push-there');
    assert.deepEqual(s.of('publish').map((request) => [request.remote, request.confirmedAddress]), [['origin', undefined], ['origin', 'evil.test/x']]);
    assert.equal(s.of('push').length, 0);
  });

  test('cancel reaches the running step and says what may have happened', async () => {
    const s = await setup({ ahead: 1 });
    let finish;
    s.world.results.push = () => new Promise((resolve) => { finish = resolve; });
    await s.press();
    await s.click('net-cancel');
    assert.equal(s.of('cancel')[0].operationId, s.of('push')[0].operationId);
    finish({ ok: false, reason: 'aborted' });
    await settle();
    assert.equal(s.slot(), 'Stopped. Fetch to see whether the push had already arrived.');
  });

  test('pull sends the unsaved tabs and reports what came in; fetch says when nothing did', async () => {
    const s = await setup({ behind: 3 });
    s.world.results.pull = { ok: true, remote: 'origin', branch: 'main', pulled: 3 };
    // The tab is edited while the fetch runs: it still has to count.
    s.world.results.fetch = async () => { s.world.unsaved = ['a.js']; return { ok: true, remote: 'origin' }; };
    await s.press();
    assert.deepEqual(s.of('pull')[0].unsavedPaths, ['a.js']);
    assert.equal(s.slot(), 'Pulled 3 commits');
    s.world.state = remoteState();
    await s.click('refresh-scm');
    await s.press();
    assert.equal(s.slot(), 'Nothing new on origin');
  });

  test('a Cancel that arrives as the fetch ends still stops the pull', async () => {
    const s = await setup({ behind: 1 });
    let finish;
    s.world.results.fetch = () => new Promise((resolve) => { finish = resolve; });
    await s.press();
    await s.click('net-cancel');
    finish({ ok: true, remote: 'origin' });
    await settle();
    assert.equal(s.of('pull').length, 0);
    assert.equal(s.slot(), 'Stopped. Nothing was changed.');
  });

  test('one read of the facts per step, and a burst of .git changes adds none during it', async () => {
    const s = await setup({ ahead: 1 });
    const before = s.of('state').length;
    let finish;
    s.world.results.push = () => new Promise((resolve) => { finish = resolve; });
    await s.press();
    for (let i = 0; i < 5; i += 1) s.panel.refreshHistory();
    s.world.onRefresh = () => { s.world.snapshot = { ...s.world.snapshot, ahead: 0, behind: 0 }; s.panel.renderSourceControlPanel(); };
    finish({ ok: true, remote: 'origin', branch: 'main' });
    await settle();
    for (let i = 0; i < 5; i += 1) s.panel.refreshHistory();
    await settle();
    assert.equal(s.of('state').length, before + 1);
    s.panel.dispose();
  });

  test('a root switch drops the running step\'s answer', async () => {
    const s = await setup({ ahead: 1 });
    let finish;
    s.world.results.push = () => new Promise((resolve) => { finish = resolve; });
    await s.press();
    s.panel.resetForRoot();
    s.panel.renderSourceControlPanel();
    finish({ ok: false, reason: 'offline', host: 'github.com' });
    await settle();
    assert.equal(s.slot(), '');
    assert.equal(s.button().disabled, false);
  });
});

describe('the first push', () => {
  const unpublished = { upstream: { state: 'none', remote: '', branch: '' } };

  test('asks where to, shows the address, and sends only on Publish', async () => {
    const s = await setup(unpublished);
    await s.press();
    assert.match(s.slot(), /Publish main\?.*Anyone who can open that repository can read them/);
    assert.equal(s.text('.ide-scm-net-address'), 'github.com/o/r');
    assert.equal(s.of('publish').length + s.of('push').length, 0);
    await s.choose('public');
    assert.equal(s.text('.ide-scm-net-address'), 'github.com/o/public');
    await s.click('net-publish');
    assert.deepEqual([s.of('publish')[0].remote, s.of('publish')[0].branch], ['public', 'main']);
  });

  test('Cancel closes it; switching branch closes it too', async () => {
    const s = await setup(unpublished);
    await s.press();
    await s.click('net-dismiss');
    assert.equal(s.slot(), '');
    await s.press();
    s.world.snapshot = { ...s.world.snapshot, branch: 'feat' };
    s.world.state = remoteState({ ...unpublished, branch: 'feat' });
    s.panel.renderSourceControlPanel();
    await settle();
    assert.equal(s.slot(), '');
    assert.equal(s.of('publish').length, 0);
  });
});

describe('refusals', () => {
  const refusals = [
    ['push', { ahead: 1 }, { reason: 'auth_required', host: 'github.com', detail: 'fatal: x' }, /sign in to github\.com.*Open terminal.*Try again.*Show Git output/],
    ['push', { ahead: 1 }, { reason: 'offline', host: 'github.com', detail: 'x' }, /Couldn’t reach github\.com.*Try again/],
    ['push', { ahead: 1 }, { reason: 'remote_refused', detail: 'x' }, /The remote refused this push/],
    ['push', { ahead: 1 }, { reason: 'hook_failed', detail: 'x' }, /A repository hook blocked this push/],
    ['fetch', {}, { reason: 'timed_out', remote: 'origin' }, /longer than 10 minutes/],
    ['fetch', {}, { reason: 'unsafe_refspec', remote: 'origin' }, /would overwrite local branches/],
    ['pull', { behind: 1 }, { reason: 'would_overwrite', files: ['src/a.js', 'b.js', 'c.js'], fileCount: 3 }, /a\.js and 2 more have edits.*Shelve changes.*Try again/],
    ['pull', { behind: 1 }, { reason: 'would_overwrite', untracked: true, files: ['.env'], fileCount: 1 }, /\.env exists only on this PC.*Move or rename yours/],
    ['pull', { behind: 1 }, { reason: 'unsaved_edits', files: ['src/a.js'], fileCount: 1 }, /save your open files first.*a\.js has unsaved edits/],
    ['pull', { behind: 1 }, { reason: 'git_failed', detail: 'odd' }, /Git could not finish this step.*Show Git output/],
    ['pull', { behind: 1 }, { reason: 'branch_changed' }, /changed in the meantime, so nothing was done/],
  ];
  for (const [op, facts, answer, expected] of refusals) {
    test(`${op}: ${answer.reason}`, async () => {
      const s = await setup(facts);
      s.world.results[op] = { ok: false, isRepo: true, ...answer };
      await s.press();
      assert.match(s.slot(), expected);
    });
  }

  test('both sides moved: the card gives the terminal command and copies it', async () => {
    const s = await setup({ ahead: 1 });
    s.world.results.push = () => {
      s.world.state = remoteState({ ahead: 1, behind: 1 });
      return Promise.resolve({ ok: false, reason: 'not_fast_forward', remote: 'origin', branch: 'main' });
    };
    await s.press();
    assert.equal(s.text('.ide-scm-net-command'), 'git pull --no-rebase origin main');
    // The step's own .git echo arrives a moment later and must not take the card away.
    s.panel.refreshHistory();
    await settle();
    await s.click('net-copy');
    assert.deepEqual(s.of('copy'), ['git pull --no-rebase origin main']);
    await s.click('net-terminal');
    assert.equal(s.of('terminal').length, 1);
  });

  test('Git output opens in the network slot without touching the commit box', async () => {
    const s = await setup({ ahead: 1 });
    s.world.results.push = { ok: false, reason: 'offline', host: 'h', detail: 'fatal: line' };
    await s.press();
    await s.click('net-toggle-error-details');
    assert.equal(s.text('.ide-scm-net-slot .ide-scm-error-log'), 'fatal: line');
    assert.equal(s.host.querySelector('.ide-scm-commit .ide-scm-error-log'), null);
  });

  test('no remote: the palette and the link explain it, and it goes once one exists', async () => {
    const s = await setup({ remotes: [], upstream: { state: 'none' } });
    await s.panel.runNetworkStep('push');
    assert.match(s.slot(), /no remote yet.*git remote add origin <repository address>/);
    // `git remote add` in the terminal moves no ref, so nothing told the panel.
    s.world.state = remoteState();
    await s.panel.runNetworkStep('push');
    assert.equal(s.slot(), 'Nothing to push', 'the palette says why instead of doing nothing');
  });

  test('a branch name never becomes shell syntax in the copied command', () => {
    assert.equal(mergeCommand('origin', 'feat/a.b-1'), 'git pull --no-rebase origin feat/a.b-1');
    for (const name of ['a;calc', 'x&calc', "a'b", 'a\u2019b', '$(x)', '--upload-pack', '-x']) assert.equal(mergeCommand('origin', name), '', name);
    assert.equal(mergeCommand('--upload-pack', './x.sh'), '');
  });
});
