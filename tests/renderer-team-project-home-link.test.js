'use strict';
// new-test-file: renderer-team-project-home.test.js is at 578 of 600 lines
// Row 256: the linked-folder card's head line and status line, Home's status reads, and the update preview's file lists and room.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTransferMarkup } = require('../renderer/team/renderer-team-project-home-transfer');

const { P1, P2, OTHER, MAYA, LENA, listAnswer, openProjects, projectRow, pageSection, region, flush, memberTeam } = require('./helpers/team-project-renderer-host');

const MB = 1024 * 1024;
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const act = (h, action) => region(h).querySelector(`[data-project-action="${action}"]`);
const modalAct = (h, id) => h.modal(`[data-step-modal-action="${id}"]`);
const home = (h) => pageSection(h, 'home-actions');
const stateLine = (h) => home(h).querySelector('.team-link-line__state');
const statusWrap = (h) => stateLine(h)?.querySelector('.team-link-line__status') || null;
const whenSpan = (h) => stateLine(h)?.querySelector('.team-link-line__when') || null;
const dotOf = (h) => [...statusWrap(h).querySelector('.status-dot').classList].find((c) => c.startsWith('status-dot--'));
const sentence = (h) => statusWrap(h).querySelector('span:not(.status-dot)').textContent;

// The one-minute throttle is module state: every test starts a clock minute later than the last.
const realNow = Date.now;
let skew = 0;
const later = (seconds = 120) => { skew += seconds * 1000; };
Date.now = () => realNow() + skew;
test.after(() => { Date.now = realNow; });

const LINK = { ok: true, linked: true, path: 'D:/Work/jenny', folder: 'jenny', leave_out: true, updated_at: Date.now() - 60_000 };
const link = (over = {}) => ({ ...LINK, ...over });
const status = (over = {}) => ({ ok: true, linked: true, missing: false, here: 0, team: 0, both: 0, team_by: [], capped: false, team_known: true, ...over });
const plan = (over = {}) => ({ ok: true, started: false, token: 'b'.repeat(32), folder: 'jenny', path: 'D:/Work/jenny', add: 0, replace: 0, later: 0, team_changed: 0, conflict: 0, gone: 0,
  same: 10, protected_files: 0, bytes: 1, ...over });
const paths = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}/file-${i}.txt`);

async function openPage(answers, options = {}) {
  later();
  const opened = await openProjects({ ...options, answers });
  projectRow(opened.h, P1).click();
  await flush();
  await flush();
  return opened;
}
const open = async (t, answers, options) => {
  const opened = await openPage(answers, options);
  t.after(opened.h.restore);
  return opened;
};

test('the status line: every state shows its dot and its sentence, and Download a copy only on both sides', async (t) => {
  const CASES = [
    [status(), 'ok', 'Matches the team'],
    [status({ here: 1 }), 'pending', '1 file changed here'],
    [status({ here: 12 }), 'pending', '12 files changed here'],
    [status({ here: 12, team: 3, team_by: [MAYA] }), 'pending', '12 files changed here · 3 changed on the team by Maya'],
    [status({ here: 2, team: 3, team_by: [MAYA, 'jenny'] }), 'pending', '2 files changed here · 3 changed on the team by Maya and Jenny'],
    [status({ here: 2, team: 4, team_by: [MAYA, 'jenny', LENA] }), 'pending', '2 files changed here · 4 changed on the team by Maya, Jenny and others'],
    [status({ here: 2, team: 2 }), 'pending', '2 files changed here · 2 changed on the team'],
    [status({ here: 1, team: 5, team_by: [MAYA], capped: true }), 'pending', '1 file changed here · more than 5 changed on the team by Maya'],
    [status({ team: 3, team_by: ['jenny'] }), 'pending', '3 changed on the team by Jenny'],
    [status({ here: 4, team: 2, both: 1, team_by: [MAYA] }), 'warn', '4 files changed here · 2 changed on the team by Maya · 1 changed on both sides'],
    [status({ here: 3, team_known: false }), 'pending', '3 files changed here · the team’s side could not be read'],
    [status({ team_known: false }), 'pending', 'No changes here · the team’s side could not be read'],
    [{ ok: true, linked: true, missing: true }, 'error', 'The linked folder is no longer there, or it was renamed. Move it back to its old place and name, then open this project again. If you cannot, unlink it and import a folder with a different name; the team keeps the files it has.'],
  ];
  let answer;
  for (const [given, dot, words] of CASES) {
    answer = given;
    const { h } = await open(t, { projectLink: LINK, projectLinkStatus: () => answer });
    assert.equal(dotOf(h), 'status-dot--' + dot, words);
    assert.equal(sentence(h), words);
    assert.equal(stateLine(h).querySelector('.status-dot').getAttribute('aria-hidden'), 'true');
    assert.equal(stateLine(h).getAttribute('aria-live'), null, 'not a live region');
    assert.equal(stateLine(h).closest('[role="status"], [aria-live]'), null);
    const download = statusWrap(h).querySelector('[data-project-action="link-download"]');
    assert.equal(Boolean(download), given.both > 0, 'Download a copy only when something changed on both sides: ' + words);
    if (download) {
      assert.equal(download.textContent.trim(), 'Download a copy');
      assert.equal(download.classList.contains('btn--ghost'), true);
      assert.equal(download.title, 'Save the team’s version of jenny-site to a folder you pick, to compare by hand');
    }
    const update = act(h, 'link-update');
    assert.equal(update.disabled, given.missing === true, 'Update is disabled only when the folder is gone');
    if (given.missing) assert.equal(update.title, words, 'the reason is the tooltip');
    assert.equal(home(h).querySelectorAll('.inv-recessed-card').length, 1, 'one tray, no box inside it');
  }
});

test('the status line: comparing while the first check runs, then the answer; the old sentence stays while a later check runs', async (t) => {
  const held = [];
  const { h } = await open(t, { projectLink: LINK, projectLinkStatus: () => new Promise((resolve) => held.push(resolve)) });
  assert.equal(held.length, 1);
  assert.equal(dotOf(h), 'status-dot--active');
  assert.equal(sentence(h), 'Comparing jenny with the team…');
  held[0](status({ here: 2 }));
  await flush();
  assert.equal(sentence(h), '2 files changed here');
  later();
  h.window.dispatchEvent(new h.window.Event('focus'));
  await flush();
  assert.equal(held.length, 2, 'a later check was asked');
  assert.equal(sentence(h), '2 files changed here', 'the last answer stays on screen meanwhile');
  held[1]({ ok: false, error: { reason: 'team_transfer_busy' } });
  await flush();
  assert.equal(sentence(h), '2 files changed here', 'a busy answer leaves the previous status');
});

test('the status line: the team offline says so; timestamp stays on row 2 without status or while a transfer runs', async (t) => {
  const { h, push } = await open(t, { projectLink: LINK, projectLinkStatus: status({ here: 2, team_known: false }) });
  assert.equal(sentence(h), '2 files changed here · the team’s side could not be read', 'online but unreadable');
  h.store.seed({ teams: [memberTeam({ state: 'offline' })] });
  push({ kind: 'projects', ...listAnswer() });
  await flush();
  assert.equal(sentence(h), '2 files changed here · the team’s side shows when the team is online');
  assert.equal(act(h, 'link-update').title, 'Update works when the team is online.');
  // A transfer of this team hides the line; its end brings it back after a new check (forced, so inside the minute).
  const asked = h.sent('projectLinkStatus').length;
  push({ kind: 'transfer', direction: 'download', project_id: P2, state: 'running', files_total: 3, files_done: 1, bytes_total: 10, bytes_done: 2 });
  await flush();
  assert.equal(statusWrap(h), null, 'no status chip while a transfer runs');
  assert.match(whenSpan(h).textContent, /^on this PC · updated /, 'timestamp stays on row 2 with no leading middot');
  push({ kind: 'transfer', direction: 'download', project_id: P2, state: 'done', files: 3, bytes: 10, path: 'D:/x' });
  await flush();
  assert.equal(statusWrap(h) === null, false);
  assert.ok(h.sent('projectLinkStatus').length >= asked);
  // No answer at all (the host said nothing useful): no status chip, timestamp still shown on row 2.
  const none = await open(t, { projectLink: LINK, projectLinkStatus: { ok: false, error: { reason: 'team_transfer_busy' } } });
  assert.equal(statusWrap(none.h), null);
  assert.match(whenSpan(none.h).textContent, /^on this PC · updated /);
});

test('the head line: the folder name with the full path as its title, the last-update tooltip and the Git note', async (t) => {
  const RAW = 'D:/Work/<b>jenny</b> & "more"';
  const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
  const read = async (over) => {
    const { h } = await open(t, { projectLink: link({ path: RAW, folder: 'jen<i>ny</i>', ...over }), projectLinkStatus: status() });
    return h;
  };
  let h = await read({ last: { added: 8, replaced: 3 }, git: { branch: 'main', commit: SHA } });
  const head = () => home(h).querySelector('.team-link-line__head');
  assert.equal(home(h).querySelector('.team-link-line').tagName, 'DIV');
  assert.deepEqual([...home(h).querySelector('.team-link-line').children].map((el) => el.className), ['team-link-line__head', 'team-link-line__state']);
  assert.deepEqual([...head().children].map((el) => el.className), ['team-link-line__info', 'team-link-line__actions']);
  const path = head().querySelector('.team-link-line__info .team-link-line__path');
  assert.equal(path.textContent, 'jen<i>ny</i>', 'the folder name, as text');
  assert.equal(path.getAttribute('title'), RAW, 'the full path is the tooltip');
  assert.equal(path.getAttribute('dir'), 'auto');
  assert.equal(head().querySelector('i, b'), null, 'no element is made from host text');
  assert.equal(head().querySelector('.team-link-line__when'), null, 'timestamp moved to row 2');
  const when = whenSpan(h);
  assert.match(when.textContent, /^on this PC · updated .+ · main at abcdef0$/);
  assert.match(when.getAttribute('title'), /^Last update, .+: 8 added, 3 replaced\.$/);
  assert.equal(head().querySelector('.team-link-line__actions [data-project-action="link-update"]') !== null, true);
  assert.equal(head().querySelector('[data-project-action="link-menu"] svg').getAttribute('fill'), 'currentColor');
  h = await read({ last: { imported: 1 }, git: { branch: null, commit: SHA } });
  assert.match(whenSpan(h).textContent, /^on this PC · updated .+ · at abcdef0$/, 'a detached HEAD has no branch');
  assert.match(whenSpan(h).getAttribute('title'), /^Imported, .+: 1 file\.$/);
  h = await read({ last: { imported: 12 }, git: { branch: 'x'.repeat(3) + '\u202e', commit: SHA } });
  assert.match(whenSpan(h).getAttribute('title'), /^Imported, .+: 12 files\.$/);
  assert.match(whenSpan(h).textContent, / · xxx at abcdef0$/, 'the branch goes through the name cleaner');
  h = await read({});
  assert.equal(whenSpan(h).hasAttribute('title'), false, 'no tooltip without a last record');
  assert.match(whenSpan(h).textContent, /^on this PC · updated [^·]+$/, 'no Git note without git');
});

test('readStatus: asked after the link is read, once a minute, forced when a transfer ends; a late answer is dropped; the focus listener goes with Home', async (t) => {
  const held = [];
  let current = LINK;
  later();
  const opened = await openProjects({ show: false, answers: { projectLink: (p) => (p.project_id === P1 ? current : { ok: true, linked: false }),
    projectLinkStatus: () => new Promise((resolve) => held.push(resolve)) } });
  const { h, push } = opened;
  t.after(h.restore);
  const focusAdded = [];
  const focusRemoved = [];
  const add = h.window.addEventListener.bind(h.window);
  const remove = h.window.removeEventListener.bind(h.window);
  h.window.addEventListener = (type, fn, ...rest) => { if (type === 'focus') focusAdded.push(fn); return add(type, fn, ...rest); };
  h.window.removeEventListener = (type, fn, ...rest) => { if (type === 'focus') focusRemoved.push(fn); return remove(type, fn, ...rest); };
  h.showTab();
  await flush();
  projectRow(h, P1).click();
  await flush();
  await flush();
  const asked = () => h.sent('projectLinkStatus');
  assert.deepEqual(asked().map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }], 'asked once, after the link was read');
  const homes = () => focusAdded.filter((fn) => fn.name === 'onFocus');
  assert.equal(homes().length >= 1, true, 'Home listens for the window’s focus');
  const focus = () => h.window.dispatchEvent(new h.window.Event('focus'));
  focus();
  await flush();
  assert.equal(asked().length, 1, 'a check is in flight: no second');
  held[0](status({ here: 1 }));
  await flush();
  focus();
  await flush();
  assert.equal(asked().length, 1, 'inside the minute: not asked again');
  later(61);
  focus();
  await flush();
  assert.equal(asked().length, 2, 'a minute later: asked');
  held[1](status({ here: 1 }));
  await flush();
  // A transfer of this project ends: the link is read again and the check is forced inside the minute.
  current = link({ updated_at: Date.now() });
  push({ kind: 'transfer', direction: 'upload', project_id: P1, updated: true, folder: 'jenny', state: 'running', files_total: 2, files_done: 1, bytes_total: 10, bytes_done: 5 });
  await flush();
  push({ kind: 'transfer', direction: 'upload', project_id: P1, updated: true, folder: 'jenny', state: 'done', files: 2, bytes: 10, added: 1, replaced: 1 });
  await flush();
  assert.equal(asked().length, 3, 'forced when the transfer ended');
  // The link moves on while a check runs: its answer is dropped and a new check follows.
  current = link({ updated_at: Date.now() + 5000 });
  push({ kind: 'transfer', direction: 'upload', project_id: P1, updated: true, folder: 'jenny', state: 'done', files: 3, bytes: 11, added: 2, replaced: 1 });
  await flush();
  assert.equal(asked().length, 3, 'one in flight: the new one waits for it');
  held[2](status({ here: 5 }));
  await flush();
  assert.equal(asked().length, 4, 'the old answer is dropped and a new check is asked');
  assert.equal(text(home(h)).includes('5 files changed here'), false, 'a stale answer is not shown');
  held[3](status());
  await flush();
  assert.equal(sentence(h), 'Matches the team');
  // Leaving the project disposes Home: its listener goes, and a late answer lands nowhere.
  later();
  focus();
  await flush();
  const pending = asked().length;
  const mine = homes();
  projectRow(h, P2).click();
  await flush();
  assert.equal(mine.every((fn) => focusRemoved.includes(fn)), true, 'the focus listener was removed');
  focus();
  await flush();
  assert.equal(asked().length, pending, 'no check after Home is gone');
  held[held.length - 1](status({ here: 9 }));
  await flush();
  assert.equal(text(region(h)).includes('9 files changed here'), false, 'a late answer after dispose is dropped');
  projectRow(h, P1).click();
  await flush();
  await flush();
  assert.equal(asked().length, pending + 1);
  held.at(-1)(status());
  await flush();
  assert.equal(sentence(h), 'Matches the team');
});

test('readStatus: an answer that arrives after Unlink is dropped', async (t) => {
  let release;
  let linked = true;
  const { h } = await open(t, { projectLink: () => (linked ? LINK : { ok: true, linked: false }), projectLinkStatus: () => new Promise((resolve) => { release = resolve; }),
    projectUnlink: () => { linked = false; return { ok: true, linked: false }; } });
  act(h, 'link-unlink').click();
  await flush();
  release(status({ here: 7 }));
  await flush();
  assert.equal(home(h).querySelector('.team-link-line'), null);
  assert.equal(text(home(h)).includes('7 files'), false);
});

test('Download a copy on the card runs what the Upload files menu runs, and keeps its reasons', async (t) => {
  const { h } = await open(t, { projectLink: LINK, projectLinkStatus: status({ here: 1, team: 1, both: 1, team_by: [MAYA] }), downloadProject: { ok: true } });
  const button = () => act(h, 'link-download');
  assert.equal(button().disabled, false);
  button().click();
  await flush();
  assert.deepEqual(h.sent('downloadProject').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  const refused = await open(t, { projectLink: LINK, projectLinkStatus: status({ both: 1, team: 1, team_by: [MAYA] }) }, { list: listAnswer({ files_supported: false }) });
  const off = act(refused.h, 'link-download');
  assert.equal(off.disabled, true);
  assert.match(off.title, /cannot give Jenny confined access to files yet/);
  assert.equal(off.getAttribute('aria-description'), off.title);
});

test('the update preview: closed disclosures name the files (50 at most, then the rest counted), on the shared chevron and escaped', async (t) => {
  const EVIL = '<img src=x onerror=alert(1)>.txt';
  const body = plan({ add: 120, replace: 3, team_changed: 2, conflict: 1, gone: 0, add_paths: paths('src', 50), replace_paths: ['a.js', EVIL, 'c.js'], team_paths: ['t1', 't2'], conflict_paths: ['both.tsx'], gone_paths: [] });
  const { h } = await open(t, { projectLink: LINK, projectLinkStatus: status(), updatePlan: body });
  act(h, 'link-update').click();
  await flush();
  const dialog = h.modal('[role="dialog"][aria-modal="true"].inv-step-modal--wide');
  const block = dialog.querySelector('.team-import');
  assert.equal(home(h).querySelector('.team-import'), null);
  assert.equal(dialog.querySelector('.inv-step-modal-title').textContent, 'Update from my folder');
  const rows = [...block.querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling]);
  assert.deepEqual(rows.map(([n]) => n), ['120', '3', '2', '1', '0']);
  const open5 = rows.map(([, dd]) => dd.querySelector('details'));
  assert.deepEqual(open5.map(Boolean), [true, true, true, true, false], 'a zero count has no list');
  for (const details of open5.filter(Boolean)) {
    assert.equal(details.className, 'team-import__files inv-disclosure');
    assert.equal(details.hasAttribute('open'), false, 'closed at first');
    assert.equal(details.querySelector('summary').children.length, 0, 'the summary is only its text: the chevron is the shared CSS');
  }
  assert.equal(block.querySelectorAll('svg, img, .inv-disclosure-chevron, [class*="caret"], [class*="chevron"]').length, 0, 'no caret markup of its own');
  assert.equal(rows[4][1].textContent, 'deleted on this PC: kept on the team');
  assert.equal(open5[0].querySelector('summary').textContent, 'new on this PC: added');
  const items = [...open5[0].querySelectorAll('li')];
  assert.equal(items.length, 51, 'fifty paths and the rest counted');
  assert.equal(items[0].textContent, 'src/file-0.txt');
  assert.equal(items[50].textContent, 'and 70 more');
  assert.equal(open5[1].querySelectorAll('li').length, 3, 'a list that is all there has no "and more"');
  assert.equal(open5[1].querySelector('img'), null, 'a path stays text');
  assert.equal(open5[1].querySelectorAll('li')[1].textContent, EVIL);
  assert.equal(open5[1].querySelector('li').getAttribute('dir'), 'auto');
  const summary = dialog.querySelector('.inv-step-modal-summary');
  assert.match(text(summary), /^Update jenny-site from jenny\. Nothing on this PC is changed, and nothing on the team is deleted\./);
  assert.equal(summary.getAttribute('title'), 'D:/Work/jenny', 'the full path is the first sentence’s tooltip');
});

test('the update preview: the room line, the both-sides hint with its button, and an answer without the new fields reads as before', async (t) => {
  const room = { files: 1252, bytes: 391 * MB, cap_files: 10000, cap_bytes: 2 * 1024 * MB };
  const { h } = await open(t, { projectLink: LINK, projectLinkStatus: status(), updatePlan: plan({ add: 8, conflict: 1, conflict_paths: ['x'], add_paths: ['y'], room }), downloadProject: { ok: true } });
  act(h, 'link-update').click();
  await flush();
  const block = () => h.modal('.team-import');
  const roomLine = block().querySelector('.team-import__room');
  assert.equal(roomLine.className, 'team-set-note team-import__room');
  assert.equal(roomLine.textContent, 'After this update jenny-site holds 1,252 of 10,000 files and 391 MB of 2 GB.');
  const hint = [...block().querySelectorAll('.team-set-note')].find((el) => el.textContent.includes('left alone'));
  assert.match(hint.textContent, /^1 file changed on both sides is left alone\./);
  assert.equal(hint.querySelector('[data-project-action="link-download"]').classList.contains('btn--ghost'), true);
  hint.querySelector('[data-project-action="link-download"]').click();
  await flush();
  assert.equal(h.sent('downloadProject').length, 1);
  modalAct(h, 'cancel').click();
  await flush();
  // Several files on both sides, and an older main that sends neither lists nor room.
  const old = await open(t, { projectLink: LINK, projectLinkStatus: status(), updatePlan: plan({ add: 2, team_changed: 1, conflict: 3 }) });
  act(old.h, 'link-update').click();
  await flush();
  const plain = old.h.modal('.team-import');
  assert.equal(plain.querySelectorAll('details, .team-import__room').length, 0);
  assert.deepEqual([...plain.querySelectorAll('dt')].map((dt) => dt.textContent + ' ' + dt.nextElementSibling.textContent), ['2 new on this PC: added',
    '0 changed on this PC: replaced (the old version is kept in Changes)', '1 changed on the team only: left alone', '3 changed on both sides: left alone', '0 deleted on this PC: kept on the team']);
  assert.match(text(plain), /3 files changed on both sides are left alone\./);
  assert.equal(plain.querySelector('[data-project-action="link-download"]') !== null, true);
  // Nothing on both sides: no hint, no button.
  const quiet = await open(t, { projectLink: LINK, projectLinkStatus: status(), updatePlan: plan({ add: 2 }) });
  act(quiet.h, 'link-update').click();
  await flush();
  assert.equal(quiet.h.modal('.team-import [data-project-action="link-download"]'), null);
});

test('reader can use Download a copy on the linked folder card (C3)', async (t) => {
  const { project } = require('./helpers/team-project-renderer-host');
  const { h } = await open(t, { projectLink: LINK, projectLinkStatus: status({ here: 1, team: 1, both: 1, team_by: [MAYA] }), downloadProject: { ok: true } },
    { list: listAnswer({ projects: [project(P1, 'jenny-site', 'reader'), project(P2, 'palette-tools', 'admin')] }) });
  const button = act(h, 'link-download');
  assert.equal(button.disabled, false);
  button.click();
  await flush();
  assert.deepEqual(h.sent('downloadProject').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
});

test('linked folder actions menu: Copy path, Reveal in File Explorer (fail-soft and wired), and Refresh status', async (t) => {
  const copied = [];
  const revealed = [];
  const { h } = await open(t, { projectLink: LINK, projectLinkStatus: status({ here: 1 }) });
  h.window.jennyShell.clipboard = { writeText: async (v) => { copied.push(v); } };
  const menuItems = () => [...h.window.document.querySelectorAll('.inv-context-menu-item')];
  const byVal = (v) => menuItems().find((el) => el.dataset.value === v);

  act(h, 'link-menu').click();
  assert.deepEqual(menuItems().map((el) => [el.dataset.value, el.disabled]), [['copy-path', false], ['reveal', true], ['refresh', false]]);
  assert.match(byVal('reveal').querySelector('.inv-context-menu-description').textContent, /Copy the path/);
  byVal('copy-path').click();
  await flush();
  assert.deepEqual(copied, ['D:/Work/jenny']);
  assert.match(text(home(h)), /Folder path copied\./);

  const beforeStatus = h.sent('projectLinkStatus').length;
  act(h, 'link-menu').click();
  byVal('refresh').click();
  await flush();
  assert.equal(h.sent('projectLinkStatus').length, beforeStatus + 1, 'Refresh forces a check inside the 1-minute throttle');

  h.window.jennyShell.openPath = async (p) => { revealed.push(p); return { ok: true }; };
  act(h, 'link-menu').click();
  assert.equal(byVal('reveal').disabled, false);
  byVal('reveal').click();
  await flush();
  assert.deepEqual(revealed, ['D:/Work/jenny']);
});

test('preview modal: blocks Escape while start is in flight, restores focus on finish, and auto-closes when write access is lost', async (t) => {
  const { project } = require('./helpers/team-project-renderer-host');
  let finish;
  let finishDownload;
  const { h, push } = await open(t, { projectLink: LINK, projectLinkStatus: status(),
    updatePlan: plan({ add: 1, add_paths: ['a.js'], conflict: 1, conflict_paths: ['b.js'] }),
    updateStart: () => new Promise((resolve) => { finish = resolve; }),
    downloadProject: () => new Promise((resolve) => { finishDownload = resolve; }) });
  act(h, 'link-update').click();
  await flush();
  const esc = () => h.window.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  // Starting a download disables Download a copy in place while keeping an open disclosure expanded.
  h.modal('details').open = true;
  h.modal('[data-project-action="link-download"]').click();
  assert.equal(h.modal('[data-project-action="link-download"]').disabled, true);
  assert.equal(h.modal('details').open, true, 'open disclosure survives in-place update');
  finishDownload({ ok: true });
  await flush();
  assert.equal(h.modal('[data-project-action="link-download"]').disabled, false);
  // Starting the update disables footer actions and blocks Escape until main answers, then closes and restores focus.
  modalAct(h, 'update-start').click();
  assert.deepEqual([modalAct(h, 'update-start').disabled, modalAct(h, 'cancel').disabled], [true, true]);
  esc();
  assert.notEqual(h.modal(), null, 'Escape cannot close while updateStart is in flight');
  finish({ ok: true, started: true, folder: 'jenny', files: 1 });
  await flush();
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.activeElement, act(h, 'link-update'));
  // Escape closes when idle and restores focus; dropping the member to reader auto-closes an open preview.
  act(h, 'link-update').click();
  await flush();
  esc();
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.activeElement, act(h, 'link-update'));
  act(h, 'link-update').click();
  await flush();
  assert.notEqual(h.modal(), null);
  push({ kind: 'projects', ...listAnswer({ projects: [project(P1, 'jenny-site', 'reader'), project(P2, 'palette-tools', 'admin')] }) });
  await flush();
  assert.equal(h.modal(), null, 'stale preview closes when write permission is removed');
});

test('import: a folder too large to read whole says so, and no tick lets it go', () => {
  const read = { files: 300, bytes: 300, ok: false, reason: 'team_import_file_limit', truncated: true, more: null, parts: [{ name: 'src', files: 300, bytes: 300 }] };
  const plan = { on: read, off: read, leaveOut: true, skip: new Set() };
  const { importChoice } = createTransferMarkup({ live: { plan } });
  assert.deepEqual([importChoice(plan).reason, importChoice(plan).ok], ['unread', false]);
  assert.equal(importChoice({ ...plan, on: { ...read, truncated: false, ok: true, reason: null } }).ok, true);
});
