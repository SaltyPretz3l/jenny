'use strict';

// Git on the phone (row 277, Wave 4): the status page, one change, the history, one commit and the sheets that change
// something.
// new-test-file: views/git-view.js and views/git-log-view.js are a new phone surface with their own fake transport.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createGitView, createGitChangeView } = require('../../renderer/remote/views/git-view');
const { createGitLogView, createGitCommitView } = require('../../renderer/remote/views/git-log-view');
const { createRunScreen } = require('../../renderer/remote/views/run-parts');

const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refusal = (reason, detail) => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };
const HOSTILE = '<img src=x onerror=alert(1)>';
const HASH = 'a'.repeat(40);

const file = (path, over) => ({ path, state: 'modified', staged: false, unstaged: true, ...over });
const status = (over) => ({
  available: true, branch: 'main', detached: false, unborn: false, operation: '',
  files: [file('src/app.js'), file('notes/new.txt', { state: 'untracked' }), file('both.js', { staged: true }),
    file('.env', { private: true, staged: false })],
  truncated: false, ahead: 3, behind: 2,
  upstream: { state: 'tracked', remote: 'origin', branch: 'main' },
  remotes: [{ name: 'origin', address: 'https://example.test/r.git' }],
  checked_at: null, job: null, ...over,
});

// The page's store, as far as a value kept for one sign-in needs it.
const signedIn = () => ({ get: () => ({ session: 1 }), subscribe() {} });

const TARGETS = [['a chat', { session_id: 's1' }], ['a project', { project_id: 'p1' }]];
const BACK = { route: 'project-files', params: {} };

async function open(t, {
  state = signedIn(), createView = createGitView, params = {}, target = { project_id: 'p1' }, answer = status(), handlers = {},
} = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const calls = [];
  const gone = [];
  const headers = [];
  const timers = [];
  const world = { status: answer };
  const transport = {
    async command(operation, given) {
      calls.push({ operation, params: given });
      if (handlers[operation]) return handlers[operation](given, world);
      if (operation === 'git.status') return JSON.parse(JSON.stringify(world.status));
      return {};
    },
  };
  const nav = { go: (...args) => gone.push(args), back: () => gone.push(['back']), setHeader: (header) => headers.push(header) };
  const env = { setTimer: (fn) => timers.push(fn), clearTimer() {} };
  const view = createView({ transport, nav, jt, state, env });
  const routeParams = { ...target, name: 'Garden', backTo: BACK, ...params };
  view.mount(doc.getElementById('host'), routeParams);
  t.after(() => view.unmount());
  await settle();
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => all('[data-key]').find((node) => node.getAttribute('data-key') === name);
  const tap = async (name) => {
    const node = key(name);
    assert.ok(node, `a control ${name}`);
    node.click();
    await settle();
  };
  const sheet = () => all('[data-role="sheet"]').filter((node) => !node.parentElement.hasAttribute('data-leaving')).at(-1);
  const sent = (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params);
  const type = (value) => {
    const input = sheet().querySelector('.inv-text-field-control');
    input.value = value;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  const tick = async () => { for (const fn of timers.splice(0)) fn(); await settle(); };
  return { view, doc, dom, q, all, key, tap, sheet, sent, type, tick, calls, gone, headers, world, routeParams, text: () => q('#host').textContent };
}

// A step the PC starts: it answers at once and the status carries how it goes.
const job = (action, state, over) => ({ action, state, reason: '', ...over });
const starts = (action, end) => (params, world) => {
  world.status = { ...world.status, job: job(action, 'running') };
  world.end = () => { world.status = { ...world.status, job: job(action, ...end) }; };
  return { job: job(action, 'running') };
};

test('the page shows the branch, what goes to and from the server, and both groups of changes', async (t) => {
  const page = await open(t, { answer: status({ checked_at: Date.now() - 5 * 60000 }) });
  assert.deepEqual([page.headers.at(-1).title, page.headers.at(-1).sub], ['Git', 'Garden']);
  assert.match(page.key('branch').textContent, /main/);
  assert.match(page.key('get').textContent, /Get new commits.*2 new/);
  assert.match(page.key('send').textContent, /Send commits.*3 to send/);
  assert.match(page.key('check').textContent, /Check the server.*Checked 5 minutes ago/);
  assert.deepEqual(page.all('.rp-subhead').map((node) => node.textContent), ['Ready to commit', 'Changes']);
  assert.ok(page.key('change:staged:both.js'));
  assert.ok(page.key('change:unstaged:both.js'), 'a file that is both shows in both');
  assert.match(page.key('change:unstaged:src/app.js').textContent, /app\.js.*src.*Changed/);
  assert.match(page.key('change:unstaged:notes/new.txt').textContent, /New/);
  const hidden = page.key('change:unstaged:.env');
  assert.equal(hidden.disabled, true);
  assert.match(hidden.textContent, /Private\. Opens only on your PC\./);
  assert.equal(page.key('stage:.env'), undefined, 'a private row has no button');
  assert.equal(page.key('stage:src/app.js').getAttribute('aria-label'), 'Add app.js to the commit');
  assert.equal(page.key('unstage:both.js').getAttribute('aria-label'), 'Take both.js out of the commit');
  assert.equal(page.key('commit').disabled, false);
  await page.tap('change:unstaged:src/app.js');
  assert.deepEqual(page.gone.at(-1), ['git-change', {
    project_id: 'p1', path: 'src/app.js', name: 'Garden', backTo: { route: 'git', params: page.routeParams },
  }]);
  await page.tap('history');
  assert.equal(page.gone.at(-1)[0], 'git-log');
});

for (const [label, target] of TARGETS) {
  test(`staging, unstaging, All and switching send exact params for ${label}`, async (t) => {
    const page = await open(t, { target, handlers: { 'git.branches': () => ({ branches: ['main', 'dev'], current: 'main', detached: false, truncated: false }) } });
    await page.tap('stage:src/app.js');
    await page.tap('unstage:both.js');
    await page.tap('all:unstaged');
    await page.tap('all:staged');
    assert.deepEqual(page.sent('git.stage'), [{ ...target, paths: ['src/app.js'] }, { ...target, paths: ['src/app.js', 'notes/new.txt', 'both.js'] }]);
    assert.deepEqual(page.sent('git.unstage'), [{ ...target, paths: ['both.js'] }, { ...target, paths: ['both.js'] }]);
    await page.tap('branch');
    assert.deepEqual(page.sent('git.branches'), [target]);
    assert.equal(page.key('branch:main').getAttribute('aria-pressed'), 'true');
    await page.tap('branch:dev');
    assert.deepEqual(page.sent('git.switch'), [{ ...target, branch: 'dev' }]);
    assert.equal(page.sheet(), undefined);
  });

  test(`commit, get, check, stop and send sent exact params for ${label}`, async (t) => {
    const handlers = {
      'git.commit': starts('commit', ['done']),
      'git.pull': starts('pull', ['done', { pulled: 2 }]),
      'git.fetch': starts('fetch', ['done']),
      'git.push': starts('push', ['done']),
    };
    const page = await open(t, { target, handlers });
    const finish = async () => { page.world.end(); await page.tick(); };
    await page.tap('commit');
    assert.match(page.sheet().textContent, /1 file goes in/);
    page.type('  Water the beds ');
    await page.tap('do-commit');
    assert.deepEqual(page.sent('git.commit'), [{ ...target, message: 'Water the beds' }]);
    assert.equal(page.sheet(), undefined);
    assert.match(page.text(), /Committing/);
    assert.equal(page.key('commit').disabled, true);
    assert.equal(page.key('get').disabled, true);
    await page.tap('stop');
    assert.deepEqual(page.sent('git.stop'), [target]);
    await finish();
    assert.equal(page.q('[data-role="toast"]').textContent, 'Committed.');
    await page.tap('commit');
    assert.equal(page.sheet().querySelector('textarea').value, '', 'cleared after the commit is made');
    page.q('[data-action="sheet-close"]').click();
    await page.tap('get');
    await finish();
    assert.equal(page.q('[data-role="toast"]').textContent, 'Got 2 commits.');
    await page.tap('check');
    await finish();
    await page.tap('send');
    assert.match(page.sheet().textContent, /main.*origin.*https:\/\/example\.test\/r\.git.*3 commits/);
    await page.tap('do-send');
    await finish();
    assert.equal(page.q('[data-role="toast"]').textContent, 'Sent.');
    assert.deepEqual(page.sent('git.pull'), [{ ...target, branch: 'main' }]);
    assert.deepEqual(page.sent('git.fetch'), [target]);
    assert.deepEqual(page.sent('git.push'), [{ ...target, branch: 'main' }]);
  });
}

test('the commit text is kept when the sheet closes, on a refusal and after a failed commit', async (t) => {
  let answer = refuse('invalid_request', 'no_message');
  const page = await open(t, { handlers: { 'git.commit': (params, world) => answer(params, world) } });
  await page.tap('commit');
  assert.equal(page.key('do-commit').disabled, true);
  page.type('Beds');
  await page.tap('do-commit');
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, 'Say what you changed first.');
  assert.equal(page.sheet().querySelector('textarea').value, 'Beds');
  page.q('[data-action="sheet-close"]').click();
  await page.tap('commit');
  assert.equal(page.sheet().querySelector('textarea').value, 'Beds');
  answer = starts('commit', ['failed', { reason: 'hook_failed' }]);
  await page.tap('do-commit');
  page.world.end();
  await page.tick();
  assert.match(page.text(), /A check in this project refused the commit\./);
  await page.tap('commit');
  assert.equal(page.sheet().querySelector('textarea').value, 'Beds');
});

test('a half-written commit text is there again after looking at a change, and only in its own folder', async (t) => {
  const state = signedIn();
  const first = await open(t, { state });
  await first.tap('commit');
  first.type('Beds');
  const again = await open(t, { state });
  await again.tap('commit');
  assert.equal(again.sheet().querySelector('textarea').value, 'Beds');
  assert.equal(again.key('do-commit').disabled, false);
  const other = await open(t, { state, target: { project_id: 'p2' } });
  await other.tap('commit');
  assert.equal(other.sheet().querySelector('textarea').value, '');
});

test('a double tap sends once', async (t) => {
  let done;
  const page = await open(t, { handlers: { 'git.push': () => new Promise((resolve) => { done = resolve; }), 'git.stage': () => new Promise(() => {}) } });
  page.key('stage:src/app.js').click();
  page.key('stage:src/app.js').click();
  await page.tap('send');
  const send = page.key('do-send');
  send.click();
  send.click();
  await settle();
  assert.equal(page.sent('git.stage').length, 1);
  assert.equal(page.sent('git.push').length, 1);
  done({ job: job('push', 'running') });
  await settle();
  assert.equal(page.sheet(), undefined);
});

test('a first send lets the person pick a server and sends it', async (t) => {
  const page = await open(t, {
    answer: status({ upstream: { state: 'none', remote: '', branch: '' }, ahead: 0, behind: 0, remotes: [{ name: 'origin', address: 'one' }, { name: 'backup', address: 'two' }] }),
    handlers: { 'git.push': starts('push', ['done']) },
  });
  assert.match(page.key('send').textContent, /Send this branch for the first time/);
  assert.equal(page.key('get').disabled, true);
  await page.tap('send');
  assert.equal(page.key('do-send').disabled, true);
  await page.tap('remote:backup');
  await page.tap('do-send');
  assert.deepEqual(page.sent('git.push'), [{ project_id: 'p1', branch: 'main', remote: 'backup' }]);
});

test('another address opens a sheet at once; only Send there confirms it, and nothing forces', async (t) => {
  const other = 'https://elsewhere.test/r.git';
  const page = await open(t, { handlers: { 'git.push': starts('push', ['failed', { reason: 'other_address', address: other }]) } });
  const fail = async () => { page.world.end(); await page.tick(); };
  await page.tap('send');
  await page.tap('do-send');
  await fail();
  assert.match(page.sheet().textContent, /This goes to another address than the one Jenny gets commits from\./);
  assert.equal(page.sheet().querySelector('.rp-path').textContent, other);
  await page.tap('do-not-send');
  assert.equal(page.sheet(), undefined);
  assert.equal(page.sent('git.push').length, 1);
  // The same failure again, with an identical status, opens it again.
  await page.tap('send');
  await page.tap('do-send');
  await fail();
  await page.tap('send-there');
  assert.deepEqual(page.sent('git.push').at(-1), { project_id: 'p1', branch: 'main', confirmed_address: other });
  assert.ok(page.sent('git.push').every((params) => !('force' in params)));
});

test('an old failed send opens no sheet on arrival, and words say why', async (t) => {
  const page = await open(t, { answer: status({ job: job('push', 'failed', { reason: 'other_address', address: 'x' }) }) });
  assert.equal(page.sheet(), undefined);
  assert.match(page.text(), /another address/);
});

test('failed steps and refused switches say plain words', async (t) => {
  const cases = [
    ['auth_required', 'Your PC has to sign in to the server first. Do it once on your PC.'],
    ['diverged', 'The server has commits you do not have. Get them first.'],
    ['branch_changed', 'Your PC is on another branch now.'],
    ['aborted', 'Stopped.'],
    ['something_new', 'Git on your PC could not do that.'],
  ];
  for (const [reason, words] of cases) {
    const page = await open(t, { answer: status({ job: job('pull', 'failed', { reason }) }) });
    assert.ok(page.text().includes(words), reason);
  }
  const overwrite = await open(t, { answer: status({ job: job('pull', 'failed', { reason: 'would_overwrite', files: ['a.js', HOSTILE] }) }) });
  assert.ok(overwrite.text().includes(`a.js, ${HOSTILE}`));
  assert.equal(overwrite.q('#host img'), null);
  const page = await open(t, {
    handlers: {
      'git.branches': () => ({ branches: ['main', 'dev'], current: 'main', detached: false, truncated: false }),
      'git.switch': (params) => { throw refusal(params.create ? 'invalid_request' : 'invalid_request', params.create ? 'branch_exists' : 'would_overwrite'); },
    },
  });
  await page.tap('branch');
  await page.tap('branch:dev');
  const line = () => page.sheet().querySelector('[role="status"]').textContent;
  assert.equal(line(), 'You have changes that this branch would replace. Commit or discard them first.');
  await page.tap('new-branch');
  page.type('dev');
  await page.tap('create-branch');
  assert.equal(line(), 'A branch with that name is already there.');
  assert.equal(page.sheet().querySelector('input').value, 'dev');
  assert.deepEqual(page.sent('git.switch').at(-1), { project_id: 'p1', branch: 'dev', create: true });
});

test('a closed passkey check says nothing and keeps the sheet', async (t) => {
  const page = await open(t, { handlers: { 'git.push': refuse('check_needed', '') } });
  await page.tap('send');
  await page.tap('do-send');
  assert.ok(page.sheet());
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, '');
});

test('holding a row asks once before discarding; a private row offers nothing', async (t) => {
  const page = await open(t, { handlers: { 'git.discard': (params, world) => ({ ...world.status, failed: [] }) } });
  const hold = async (name) => { page.key(name).dispatchEvent(new page.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })); await settle(); };
  await hold('change:unstaged:.env');
  assert.equal(page.sheet(), undefined);
  await hold('change:unstaged:notes/new.txt');
  assert.match(page.sheet().textContent, /It goes to the Recycle Bin on your PC\./);
  await page.tap('keep');
  assert.equal(page.sent('git.discard').length, 0);
  await hold('change:unstaged:src/app.js');
  assert.match(page.sheet().textContent, /What changed in it since the last commit is lost\./);
  await page.tap('confirm-discard');
  assert.deepEqual(page.sent('git.discard'), [{ project_id: 'p1', paths: ['src/app.js'] }]);
  assert.equal(page.sheet(), undefined);
});

test('nothing changed, a merge, a detached head, no server and Git off each say so', async (t) => {
  const clean = await open(t, { answer: status({ files: [] }) });
  assert.match(clean.text(), /Nothing has changed\./);
  assert.equal(clean.key('commit').disabled, true);
  assert.match(clean.q('.rp-foot').textContent, /Nothing is ready to commit\./);
  const merging = await open(t, { answer: status({ operation: 'merge', truncated: true }) });
  assert.match(merging.text(), /A merge is not finished\. Finish it on your PC\./);
  assert.match(merging.text(), /Showing the first 4\./);
  for (const name of ['commit', 'branch', 'get', 'send']) assert.equal(merging.key(name).disabled, true, name);
  const detached = await open(t, { answer: status({ detached: true, branch: '' }) });
  assert.match(detached.key('branch').textContent, /Not on a branch/);
  assert.equal(detached.key('branch').disabled, true);
  const alone = await open(t, { answer: status({ remotes: [], upstream: { state: 'none', remote: '', branch: '' } }) });
  assert.match(alone.text(), /This project has no server to send to\./);
  assert.equal(alone.key('send'), undefined);
  assert.equal(alone.key('check'), undefined);
  for (const [reason, words] of [
    ['not_a_repository', 'This folder is not a Git repository.'],
    ['feature_disabled', 'Git is turned off on your PC.'],
    ['not_repo_toplevel', 'This project is a folder inside a larger Git repository. Use your PC.'],
  ]) {
    const page = await open(t, { answer: { available: false, reason, job: null } });
    assert.equal(page.text(), words);
    assert.equal(page.q('.rp-foot'), null);
  }
});

test('untrusted branch, path and address stay text', async (t) => {
  const page = await open(t, {
    answer: status({ branch: HOSTILE, files: [file(`${HOSTILE}/${HOSTILE}`)], remotes: [{ name: 'origin', address: HOSTILE }] }),
  });
  assert.equal(page.q('#host img'), null);
  await page.tap('send');
  assert.equal(page.q('.rp-app img'), null);
  assert.ok(page.sheet().textContent.includes(HOSTILE));
});

const diffAnswer = (path, over) => ({ path, state: 'modified', staged: false, unstaged: true, ...over, diff: { path_label: path, unified: '@@ -1 +1 @@\n-old\n+new', added: 1, removed: 1, truncated: false } });

test('one change shows the diff and opens the whole file, and more discards it', async (t) => {
  const page = await open(t, {
    createView: createGitChangeView,
    params: { path: 'src/app.js' },
    handlers: { 'git.diff': (params) => diffAnswer(params.path), 'git.discard': (params, world) => ({ ...world.status, failed: [] }) },
  });
  assert.deepEqual(page.sent('git.diff'), [{ project_id: 'p1', path: 'src/app.js' }]);
  assert.ok(page.q('[data-role="diff"]'));
  await page.tap('open-file');
  assert.deepEqual(page.gone.at(-1), ['file', {
    project_id: 'p1', path: 'src/app.js', name: 'Garden', backTo: { route: 'git-change', params: page.routeParams },
  }]);
  page.headers.at(-1).trailing.click();
  await settle();
  // The header is not part of the fake page, so its button is tapped where it was given.
  assert.match(page.sheet().textContent, /since the last commit is lost/);
  await page.tap('confirm-discard');
  assert.deepEqual(page.sent('git.discard'), [{ project_id: 'p1', paths: ['src/app.js'] }]);
  assert.deepEqual(page.gone.at(-1), ['back']);
  assert.equal(page.sent('git.status').length, 0, 'the diff says how the file stands');
});

test('Discard says what is lost, and is closed with its reason while all of it is in the commit', async (t) => {
  for (const [over, words, off] of [
    [{ staged: true, unstaged: true }, /after adding it to the commit is lost/, false],
    [{ staged: true, unstaged: false }, /Take it out of the commit first/, true],
  ]) {
    const page = await open(t, { createView: createGitChangeView, params: { path: 'a.js' }, handlers: { 'git.diff': () => diffAnswer('a.js', over) } });
    page.headers.at(-1).trailing.click();
    await settle();
    assert.match(page.sheet().textContent, words);
    assert.equal(page.key('confirm-discard').disabled, off);
  }
});

test('a late answer to Discard does not take a person back who has gone on', async (t) => {
  let answer;
  const page = await open(t, {
    createView: createGitChangeView, params: { path: 'a.js' },
    handlers: { 'git.diff': () => diffAnswer('a.js'), 'git.discard': () => new Promise((resolve) => { answer = resolve; }) },
  });
  page.headers.at(-1).trailing.click();
  await settle();
  await page.tap('confirm-discard');
  page.view.unmount();
  answer({ available: true, failed: [] });
  await settle();
  assert.deepEqual(page.gone, []);
});

test('one change that is not text, is private or was deleted offers no more than it can', async (t) => {
  const other = await open(t, { createView: createGitChangeView, params: { path: 'src/app.js' }, handlers: { 'git.diff': () => ({ path: 'src/app.js', kind: 'other' }) } });
  assert.match(other.text(), /This is not a text file\./);
  const secret = await open(t, {
    createView: createGitChangeView,
    params: { path: '.env' },
    handlers: { 'git.diff': () => ({ path: '.env', diff: { path_label: '.env', unified: '', truncated: true, sensitive: true } }) },
  });
  assert.equal(secret.key('open-file'), undefined);
  assert.equal(secret.headers.at(-1).trailing.disabled, true);
  const gone = await open(t, {
    createView: createGitChangeView,
    params: { path: 'old.js' },
    handlers: { 'git.diff': (params) => diffAnswer(params.path, { state: 'deleted' }) },
  });
  assert.equal(gone.key('open-file'), undefined);
});

for (const [label, target] of TARGETS) {
  test(`history and one commit read with exact params for ${label}`, async (t) => {
    const commits = [{ hash: HASH, short: 'aaaaaaa', author: 'Ann', at: new Date(Date.now() - 3 * 3600000).toISOString(), subject: HOSTILE }];
    const log = await open(t, { createView: createGitLogView, target, handlers: { 'git.log': () => ({ commits }) } });
    assert.deepEqual(log.sent('git.log'), [target]);
    assert.match(log.key(`commit:${HASH}`).textContent, /Ann, 3 hours ago/);
    assert.equal(log.q('#host img'), null);
    await log.tap(`commit:${HASH}`);
    const [route, params] = log.gone.at(-1);
    assert.equal(route, 'git-commit');
    assert.deepEqual(params, { ...target, hash: HASH, subject: HOSTILE, name: 'Garden', backTo: { route: 'git-log', params: log.routeParams } });

    const handlers = {
      'git.commit_view': (given) => (given.path
        ? diffAnswer(given.path)
        : { files: [{ path: 'a/b.js', state: 'added' }, { path: '.env', state: 'modified', private: true }], truncated: true }),
    };
    const list = await open(t, { createView: createGitCommitView, target, params: { hash: HASH, subject: 'Beds' }, handlers });
    assert.deepEqual(list.sent('git.commit_view'), [{ ...target, hash: HASH }]);
    assert.equal(list.key('file:.env').disabled, true);
    assert.match(list.text(), /Showing the first 2\./);
    await list.tap('file:a/b.js');
    assert.deepEqual(list.gone.at(-1), ['git-commit', { ...list.routeParams, path: 'a/b.js', backTo: { route: 'git-commit', params: list.routeParams } }]);
    const one = await open(t, { createView: createGitCommitView, target, params: { hash: HASH, subject: 'Beds', path: 'a/b.js' }, handlers });
    assert.deepEqual(one.sent('git.commit_view'), [{ ...target, hash: HASH, path: 'a/b.js' }]);
    assert.ok(one.q('[data-role="diff"]'));
  });
}

// The frame every Full control screen is drawn in (views/run-parts.js).
test('a press let go outside the page does not stop the screen from drawing again (JB-486)', async (t) => {
  const dom = new JSDOM('<!doctype html><body><header></header><div id="host"></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  let answer = 'one';
  let screen = null;
  const create = createRunScreen({ operation: 'x.read', draw: (d, data, own) => { screen = own; return [d.createTextNode(data.word)]; } });
  const view = create({ transport: { command: async () => ({ word: answer }) }, nav: { setHeader() {} }, jt, state: signedIn(), env: {} });
  view.mount(doc.getElementById('host'), {});
  t.after(() => view.unmount());
  await settle();
  const page = doc.querySelector('.rp-body');
  const ends = [
    () => doc.querySelector('header').dispatchEvent(new dom.window.Event('pointerup', { bubbles: true })),
    () => doc.body.dispatchEvent(new dom.window.Event('pointercancel', { bubbles: true })),
    () => dom.window.dispatchEvent(new dom.window.Event('blur')),
  ];
  for (const [index, end] of ends.entries()) {
    page.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    answer = `word${index}`;
    await screen.reload();
    assert.doesNotMatch(page.textContent, new RegExp(answer), 'not under the finger');
    end();
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    assert.match(page.textContent, new RegExp(answer));
  }
});
