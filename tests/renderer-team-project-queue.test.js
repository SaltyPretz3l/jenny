'use strict';

// new-test-file: the room around a shared conversation's box (row 223 Phase 1, C7 and C8; it replaced row 171's local send
// queue in renderer-team-project-queue.js): the Next up tray, the typing line and the files staged for Jenny, pure.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const room = require('../renderer/team/renderer-team-project-queue');

const HOSTILE = '<img src=x onerror=alert(1)>"\'&';
const DOT = 'member_dot';
const MAYA = 'member_maya';
const LENA = 'member_lena';
const NAMES = { [DOT]: 'Dot', [MAYA]: 'Maya', [LENA]: 'Lena' };
const nameOf = (id) => NAMES[id] || '';
const parse = (html) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  dom.window.document.body.innerHTML = html;
  return dom.window.document.body;
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
const ask = (n, member_id, prompt) => ({ queue_id: 'q_' + String(n).padStart(26, '0'), member_id, prompt, position: n, queued_at: 1 });

// ------------------------------------------------------------ Next up

test('Next up: hidden when nothing waits; a list of asks with position, who and the first line', () => {
  assert.equal(room.nextUpHtml({ queue: [], me: DOT, admin: false, nameOf }), '');
  assert.equal(room.nextUpHtml({ queue: null, me: DOT, admin: false, nameOf }), '');
  const tray = parse(room.nextUpHtml({ queue: [ask(1, MAYA, 'Check the footer\nand the header'), ask(2, DOT, 'Then the logo')], me: DOT, admin: false, nameOf }));
  const section = tray.querySelector('section.team-next');
  assert.equal(section.getAttribute('aria-label'), 'Next up for Jenny');
  assert.equal(section.querySelector('.team-next__title').textContent, 'Next up');
  assert.equal(section.querySelector('.team-next__note').textContent, 'Jenny answers these in order when her turn ends');
  const rows = [...section.querySelectorAll('ol.team-next__list > li.team-next__row')];
  assert.deepEqual(rows.map((li) => [li.querySelector('.team-next__n').textContent, li.querySelector('.team-next__who').textContent, li.querySelector('.team-next__text').textContent]),
    [['1', 'Maya', 'Check the footer…'], ['2', 'Dot (you)', 'Then the logo']]);
  assert.equal(rows[0].querySelector('.team-next__text').title, 'Check the footer\nand the header', 'the whole ask on hover');
});

test('Next up: Edit only on your own asks; Cancel on your own, or on any for a project admin; each says what it does', () => {
  const queue = [ask(1, MAYA, 'Theirs'), ask(2, DOT, 'Mine')];
  const acts = (o) => [...parse(room.nextUpHtml({ queue, nameOf, ...o })).querySelectorAll('li')].map((li) => [...li.querySelectorAll('button')].map((b) => b.dataset.projectAction));
  assert.deepEqual(acts({ me: DOT, admin: false }), [[], ['queue-edit', 'queue-cancel']]);
  assert.deepEqual(acts({ me: DOT, admin: true }), [['queue-cancel'], ['queue-edit', 'queue-cancel']]);
  const mine = parse(room.nextUpHtml({ queue, nameOf, me: DOT, admin: false })).querySelectorAll('li')[1];
  const [edit, cancel] = mine.querySelectorAll('button');
  assert.deepEqual([edit.textContent, edit.getAttribute('aria-label'), edit.dataset.queueId], ['Edit', 'Edit question 2', queue[1].queue_id]);
  assert.deepEqual([cancel.textContent, cancel.getAttribute('aria-label'), cancel.title], ['Cancel', 'Cancel question 2', 'Take this question out of Next up. Jenny will not answer it.']);
  const busy = parse(room.nextUpHtml({ queue, nameOf, me: DOT, admin: false, busy: new Set([queue[1].queue_id]) })).querySelectorAll('li')[1];
  assert.deepEqual([...busy.querySelectorAll('button')].map((b) => b.disabled), [true, true], 'a call out greys its line');
});

test('Next up: an ask being edited holds the #team edit field in its line, with Cancel and Save; a note under it', () => {
  const queue = [ask(1, DOT, 'Mine')];
  const li = parse(room.nextUpHtml({ queue, nameOf, me: DOT, admin: false, editing: { id: queue[0].queue_id, value: 'Mine', busy: false, note: 'Too long.' } })).querySelector('li');
  const field = li.querySelector('textarea.team-edit__input[data-queue-edit]');
  assert.deepEqual([field.getAttribute('aria-label'), field.getAttribute('maxlength')], ['Edit your question', '16000']);
  assert.deepEqual([...li.querySelectorAll('button')].map((b) => b.dataset.projectAction), ['queue-edit-cancel', 'queue-edit-save']);
  assert.equal(li.querySelector('[role="status"]').textContent, 'Too long.');
  const someone = parse(room.nextUpHtml({ queue: [ask(1, MAYA, 'Theirs')], nameOf, me: DOT, admin: true, editing: { id: ask(1, MAYA, '').queue_id, value: '' } }));
  assert.equal(someone.querySelector('textarea'), null, 'only the author edits');
});

test('Next up: host text is text; a former member is named so; at most eight lines; firstLine trims and marks the rest', () => {
  const tray = parse(room.nextUpHtml({ queue: [ask(1, 'member_gone', HOSTILE)], nameOf, me: DOT, admin: false }));
  assert.equal(tray.querySelector('img'), null);
  assert.equal(tray.querySelector('.team-next__text').textContent, HOSTILE);
  assert.equal(tray.querySelector('.team-next__who').textContent, 'Former member');
  const many = Array.from({ length: 10 }, (_, i) => ask(i + 1, MAYA, 'Ask ' + i));
  assert.equal(parse(room.nextUpHtml({ queue: many, nameOf, me: DOT, admin: false })).querySelectorAll('li').length, room.QUEUE_MAX);
  assert.equal(room.firstLine('\n  one  \ntwo'), 'one…');
  const long = room.firstLine('x'.repeat(300) + '\nmore');
  assert.deepEqual([long.length, long.endsWith('x…')], [200, true], 'cut once, one ellipsis');
  assert.equal(room.firstLine(null), '');
});

// ------------------------------------------------------------ typing

function fakeTimers() {
  let now = 0;
  const due = new Map();
  let next = 1;
  return {
    clock: () => now,
    timers: { set: (fn, ms) => { const id = next++; due.set(id, { fn, at: now + ms }); return id; }, clear: (id) => due.delete(id) },
    advance(ms) { now += ms; for (const [id, x] of [...due].sort((a, b) => a[1].at - b[1].at)) if (x.at <= now) { due.delete(id); x.fn(); } },
    pending: () => due.size,
  };
}

test('Next up: an ask the host dropped at its turn is told to its asker alone, with its first line; the length rule is the host\'s', () => {
  const said = [];
  const queue = [ask(1, MAYA, 'Rename the module\nthen run the tests'), ask(2, DOT, 'Dot asks')];
  const make = (me) => room.createNextUp({ queue: () => queue, me: () => me, admin: () => false, nameOf, errorText: () => '', host: () => null,
    call: async () => ({ ok: true }), redraw() {}, focusBox() {}, say: (text) => said.push(text) });
  make(DOT).dropped([queue[0].queue_id]);
  assert.deepEqual(said, [], 'not the viewer\'s ask');
  make(MAYA).dropped([queue[0].queue_id, 'q_unknown']);
  assert.equal(said.length, 1);
  assert.match(said[0], /Rename the module/u);
  const next = make(MAYA);
  assert.equal(next.waitsTooLong('x'.repeat(16000)), false);
  assert.equal(next.waitsTooLong('\u{1F600}'.repeat(16001)), true, 'counted in code points, as the host does');
  assert.match(next.tooLongText(), /16,000/u);
});

test('typing: #team\'s words, names isolated; one, two, several', () => {
  assert.equal(room.typingText([]), '');
  assert.equal(room.typingText(['Maya']), '⁨Maya⁩ is typing');
  assert.equal(room.typingText(['Maya', 'Lena']), '⁨Maya⁩ and ⁨Lena⁩ are typing');
  assert.equal(room.typingText(['Maya', 'Lena', 'Dot']), 'Several people are typing');
});

test('typing: another member shows for 6 s, renewed by a new event; the viewer never; a landed message ends it; stop clears the timer', () => {
  const clock = fakeTimers();
  let changed = 0;
  const typing = room.createTyping({ timers: clock.timers, clock: clock.clock, me: () => DOT, send: () => null, changed: () => { changed += 1; } });
  typing.heard(DOT);
  assert.deepEqual([typing.text(nameOf), changed], ['', 0], 'never the viewer themself');
  typing.heard(MAYA);
  assert.deepEqual([typing.text(nameOf), changed, typing.armed()], ['⁨Maya⁩ is typing', 1, true]);
  clock.advance(4_000);
  typing.heard(MAYA);
  assert.equal(changed, 1, 'still typing: the words did not change');
  clock.advance(4_000);
  assert.equal(typing.text(nameOf), '⁨Maya⁩ is typing', 'renewed at 4 s, so still shown at 8 s');
  clock.advance(2_000);
  assert.deepEqual([typing.text(nameOf), changed, typing.armed()], ['', 2, false]);
  typing.heard(LENA);
  typing.done(LENA);
  assert.deepEqual([typing.text(nameOf), changed], ['', 4]);
  typing.heard(MAYA);
  typing.stop();
  assert.deepEqual([typing.text(nameOf), clock.pending()], ['', 0]);
  typing.heard(MAYA);
  assert.equal(typing.text(nameOf), '', 'stopped: deaf');
});

test('typing: this member\'s own hint goes at most once every 3 s', () => {
  const clock = fakeTimers();
  let sent = 0;
  const typing = room.createTyping({ timers: clock.timers, clock: clock.clock, me: () => DOT, send: () => { sent += 1; }, changed() {} });
  assert.equal(typing.typed(), true);
  clock.advance(1_000);
  assert.equal(typing.typed(), false);
  clock.advance(1_999);
  assert.equal(typing.typed(), false);
  clock.advance(1);
  assert.equal(typing.typed(), true);
  assert.equal(sent, 2);
});

// ------------------------------------------------------------ files for Jenny

// #team's attach module runs at most three uploads at once across the app: a test's uploads that never answer are let go after it.
const everyUpload = [];
function staged(over = {}) {
  const uploads = [];
  everyUpload.push(uploads);
  const cancelled = [];
  let changed = 0;
  const s = room.createStaged({
    pick: async () => ({ ok: true, files: [] }),
    upload: (file) => new Promise((resolve) => { uploads.push({ file, resolve }); }),
    cancel: async (id) => { cancelled.push(id); return { ok: true }; },
    changed: () => { changed += 1; },
    ...over,
  });
  return { s, uploads, cancelled, changed: () => changed };
}
const bytes = (n) => new Uint8Array(n);

test('staged: a file uploads, waits with #team\'s words, then is ready and goes as an attachment id; the ask clears only what it carried', async () => {
  const { s, uploads } = staged();
  s.add([{ name: 'shot.png', type: 'image/png', bytes: bytes(10) }]);
  await flush(); // a picture's bytes are read back from the Blob its thumbnail shows
  assert.equal(s.count(), 1);
  assert.equal(s.blockReason(), 'Waiting for 1 file to finish uploading');
  assert.deepEqual(uploads.map((u) => [u.file.name, u.file.type, u.file.bytes.byteLength, /^[A-Za-z0-9_-]{1,64}$/.test(u.file.upload_id)]), [['shot.png', 'image/png', 10, true]]);
  const tray = parse(s.trayHtml());
  assert.equal(tray.querySelector('.attachment-tray.team-staged').getAttribute('aria-label'), 'Files for Jenny');
  assert.equal(tray.querySelector('.attachment-chip-meta').textContent, 'Uploading…');
  uploads[0].resolve({ ok: true, attachment: { id: 'att_1' } });
  await flush();
  assert.deepEqual([s.blockReason(), s.ids()], ['', ['att_1']]);
  s.add([{ name: 'notes.txt', type: 'text/plain', bytes: bytes(5) }]);
  await flush();
  s.clearSent(['att_1']);
  assert.equal(s.count(), 1, 'the file added while the ask was out stays');
});

test('staged: refused before an upload (type, empty, too large), a failed upload says why; Remove cancels one still going; eight at most', async () => {
  const { s, uploads, cancelled } = staged();
  s.add([{ name: 'a.pdf', type: 'application/pdf', bytes: bytes(4) }, { name: 'e.txt', type: 'text/plain', bytes: bytes(0) }, { name: 'big.png', type: 'image/png', size: 5 * 1024 * 1024, bytes: bytes(1) }]);
  assert.equal(uploads.length, 0, 'nothing refused is uploaded');
  assert.equal(s.blockReason(), 'Remove the files that did not upload');
  const metas = [...parse(s.trayHtml()).querySelectorAll('.attachment-chip-meta')];
  assert.ok(metas.every((m) => m.dataset.tone === 'danger' && m.textContent.length > 0));
  for (const id of [...parse(s.trayHtml()).querySelectorAll('[data-team-upload].attachment-chip')].map((el) => el.dataset.teamUpload)) s.remove(id);
  assert.equal(s.count(), 0);
  s.add([{ name: HOSTILE, type: 'image/webp', bytes: bytes(3) }]);
  await flush();
  const chip = parse(s.trayHtml());
  assert.deepEqual([...chip.querySelectorAll('img')].map((el) => [el.className, el.getAttribute('src').startsWith('blob:'), el.getAttribute('onerror')]), [['attachment-chip-preview', true, null]], 'only its own thumbnail: the name is text');
  assert.equal(chip.querySelector('.attachment-chip-name .team-staged__sr').textContent, HOSTILE, 'the whole name is the accessible text (the shown one is cut in the middle)');
  assert.equal(chip.querySelector('.attachment-chip-remove').getAttribute('aria-label'), 'Remove ' + HOSTILE);
  s.remove(uploads[0].file.upload_id);
  assert.deepEqual(cancelled, [uploads[0].file.upload_id]);
  uploads[0].resolve({ ok: true, attachment: { id: 'att_late' } });
  await flush();
  assert.equal(s.count(), 0, 'an answer for a removed file adds nothing');
  s.add(Array.from({ length: 10 }, (_, i) => ({ name: i + '.png', type: 'image/png', bytes: bytes(1) })));
  await flush();
  assert.equal(s.count(), 8);
  s.stop();
  for (const u of uploads) u.resolve(null); // #team's attach module runs three uploads at once across the app: let these go
  await flush();
  const failed = staged();
  failed.s.add([{ name: 'x.png', type: 'image/png', bytes: bytes(1) }]);
  await flush();
  failed.uploads[0].resolve({ ok: false, error: { code: 'CMP-TEAM-0001', reason: 'attachment_size_limit' } });
  await flush();
  assert.equal(parse(failed.s.trayHtml()).querySelector('.attachment-chip-meta').dataset.tone, 'danger');
  assert.deepEqual(failed.s.ids(), []);
});

test('staged: pick asks #team\'s dialog for the room left and adds its answer; stop cancels what is still going', async () => {
  const rooms = [];
  const { s, uploads, cancelled } = staged({ pick: async (space) => { rooms.push(space); return { ok: true, files: [{ name: 'a.png', type: 'image/png', size: 2, bytes: [1, 2] }] }; } });
  await s.pick();
  await flush();
  assert.deepEqual([rooms, s.count(), uploads[0].file.bytes instanceof Uint8Array], [[8], 1, true]);
  await s.pick();
  assert.deepEqual(rooms, [8, 7]);
  s.stop();
  assert.deepEqual([s.count(), cancelled.length], [0, 2]);
});

// ------------------------------------------------------------ row 223 closeout (G3)

const attach = require('../renderer/team/renderer-team-attach');
test.afterEach(async () => { for (const list of everyUpload.splice(0)) for (const u of list) u.resolve(null); await flush(); });
const makeNext = (queue, over = {}) => room.createNextUp({ queue: () => queue(), me: () => DOT, admin: () => false, nameOf, errorText: () => '', host: () => ({ querySelector: () => null, querySelectorAll: () => [] }),
  call: async () => ({ ok: true }), redraw() {}, focusBox() {}, say() {}, ...over });

test('Next up: the tray is built only when the queue, the role, the viewer or a name changed; the box redrawing for each key builds nothing', () => {
  let built = 0;
  const saved = globalThis.inventory;
  const button = require('../renderer/inventory/action-button');
  globalThis.inventory = { actionButton: (o) => { built += 1; return button(o); } };
  try {
    let queue = [ask(1, MAYA, 'Theirs'), ask(2, DOT, 'Mine')];
    let admin = false;
    const next = makeNext(() => queue, { admin: () => admin });
    const first = next.html();
    const made = built;
    assert.ok(made > 0 && first.includes('Mine'));
    for (let i = 0; i < 5; i += 1) assert.equal(next.html(), first);
    assert.equal(built, made, 'the same inputs build nothing again');
    admin = true;
    next.html();
    assert.ok(built > made, 'a role change builds it again');
    const adminMade = built;
    queue = [queue[1]];
    assert.doesNotMatch(next.html(), /Theirs/u);
    assert.ok(built > adminMade, 'a new queue builds it again');
  } finally { if (saved === undefined) delete globalThis.inventory; else globalThis.inventory = saved; }
});

test('Next up: an ask this member queued is known as started once it left the queue; cancelled or dropped, it is not', async () => {
  let queue = [ask(1, MAYA, 'Theirs'), ask(2, DOT, 'Mine'), ask(3, DOT, 'Mine too')];
  const next = makeNext(() => queue);
  const [, mine, other] = queue;
  next.mine(mine.queue_id);
  next.mine(other.queue_id);
  assert.equal(next.taken(), false, 'not seen in a snapshot yet: a snapshot from before it joined is no start');
  assert.equal(next.taken(), false, 'seen, still waiting');
  queue = [queue[0], other];
  assert.equal(next.taken(), true, 'it left the queue and was not cancelled: it started');
  assert.equal(next.taken(), false, 'told once');
  await next.click('queue-cancel', other.queue_id);
  await flush();
  queue = [queue[0]];
  assert.equal(next.taken(), false, 'a cancelled ask did not start');
  const dropped = makeNext(() => queue);
  dropped.mine(queue[0].queue_id);
  dropped.taken();
  dropped.dropped([queue[0].queue_id]);
  queue = [];
  assert.equal(dropped.taken(), false, 'a dropped ask did not start');
});

test('staged: a conversation\'s files outlive its view; an upload under way finishes into the next view; Remove, sent and discard end them', async (t) => {
  t.after(() => attach.forgetTeam('team_h'));
  const first = staged({ teamId: 'team_h', key: 'sess_1' });
  first.s.add([{ name: 'a.png', type: 'image/png', bytes: bytes(2) }, { name: 'b.txt', type: 'text/plain', bytes: bytes(2) }]);
  await flush();
  const uploadOf = (name) => first.uploads.find((u) => u.file.name === name); // the text file goes first: a picture is read from its Blob
  uploadOf('a.png').resolve({ ok: true, attachment: { id: 'att_a' } });
  await flush();
  first.s.stop();
  assert.deepEqual([first.cancelled, first.s.count()], [[], 0], 'closing the view cancels nothing; the closed view shows nothing');
  const second = staged({ teamId: 'team_h', key: 'sess_1' });
  assert.deepEqual([second.s.count(), second.s.ids(), parse(second.s.trayHtml()).querySelectorAll('.attachment-chip').length], [2, ['att_a'], 2]);
  const seen = [first.changed(), second.changed()];
  uploadOf('b.txt').resolve({ ok: true, attachment: { id: 'att_b' } });
  await flush();
  assert.deepEqual([second.s.ids(), first.changed() === seen[0], second.changed() > seen[1]], [['att_a', 'att_b'], true, true], 'the upload finished into the open view');
  assert.equal(staged({ teamId: 'team_h', key: 'sess_2' }).s.count(), 0, 'another conversation has its own list');
  second.s.clearSent(['att_a']);
  assert.deepEqual(second.s.ids(), ['att_b'], 'sent: those files go');
  second.s.add([{ name: 'c.png', type: 'image/png', bytes: bytes(1) }]);
  await flush();
  second.s.discard();
  assert.deepEqual([second.s.count(), second.cancelled.length], [0, 1], 'discarded: an upload still going is cancelled');
  second.s.stop();
  assert.equal(staged({ teamId: 'team_h', key: 'sess_1' }).s.count(), 0);
});

test('staged: Mark up on a held file swaps the upload, keeps the marks for the next view, and ends with the file', async (t) => {
  t.after(() => attach.forgetTeam('team_h'));
  const asked = [];
  const made = [];
  const revoked = [];
  const saved = { controller: globalThis.rendererPictureMarkupController, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  globalThis.rendererPictureMarkupController = { markUpBlob: (request) => { asked.push(request); return Promise.resolve(true); } };
  URL.createObjectURL = () => { made.push('blob:jenny/' + (made.length + 1)); return made.at(-1); };
  URL.revokeObjectURL = (url) => revoked.push(url);
  t.after(() => { globalThis.rendererPictureMarkupController = saved.controller; URL.createObjectURL = saved.create; URL.revokeObjectURL = saved.revoke; });
  const view = staged({ teamId: 'team_h', key: 'sess_mark' });
  const chip = () => parse(view.s.trayHtml());
  const control = () => chip().querySelector('[data-project-action="attach-markup"]');
  const uploadId = () => chip().querySelector('.attachment-chip').dataset.teamUpload;
  const done = { blob: new Blob([bytes(3)], { type: 'image/jpeg' }), name: 'Picture.jpg', mimeType: 'image/jpeg', marks: [{ type: 'cover' }] };
  view.s.add([{ name: 'shot.png', type: 'image/png', bytes: bytes(2) }]);
  await flush();
  assert.equal(control().getAttribute('aria-label'), 'Mark up shot.png');
  view.s.markUp(uploadId(), control());
  const first = uploadId();
  const original = asked[0].blob;
  assert.equal(view.uploads.length, 0, 'JB-662: held until the ask');
  const early = view.s.release();
  await flush();
  await asked[0].onDone(done); // the first upload is still under way
  await flush();
  assert.equal(await early, false, 'the ask that was waiting for it does not go');
  assert.deepEqual([view.cancelled, view.s.blockReason(), view.s.ids()], [[first], '', []]);
  const ready = view.s.release();
  assert.equal(view.s.blockReason(), 'Waiting for 1 file to finish uploading');
  view.uploads[0].resolve({ ok: true, attachment: { id: 'att_bare' } }); // the old one finishes late
  await flush();
  assert.deepEqual([view.uploads[1].file.name, view.uploads[1].file.type, view.uploads[1].file.bytes.byteLength, view.uploads[1].file.upload_id === first], ['Picture.jpg', 'image/jpeg', 3, false]);
  view.uploads[1].resolve({ ok: true, attachment: { id: 'att_covered' } });
  assert.equal(await ready, true);
  assert.deepEqual([view.s.ids(), view.s.release()], [['att_covered'], null]);
  view.s.stop();
  const next = staged({ teamId: 'team_h', key: 'sess_mark' });
  const again = parse(next.s.trayHtml());
  next.s.markUp(again.querySelector('.attachment-chip').dataset.teamUpload, again.querySelector('[data-project-action="attach-markup"]'));
  assert.deepEqual([asked[1].blob === original, asked[1].name, asked[1].marks], [true, 'shot.png', [{ type: 'cover' }]]);
  await asked[1].onDone(null); // every mark removed
  await flush();
  const back = parse(next.s.trayHtml());
  assert.deepEqual([back.querySelector('.attachment-chip-name').textContent, back.querySelector('[data-project-action="attach-start-over"]'), next.s.ids()], ['shot.png', null, []]);
  void next.s.release();
  await flush();
  assert.equal(view.uploads.at(-1).file.name, 'shot.png'); // a held file keeps the upload call it was added with
  attach.forgetTeam('team_h');
  assert.deepEqual([asked[1].isShown(), revoked.length], [false, made.length]);
});

test('staged: a chip has a pencil only where its view asks for it (the reply box in a side thread does not)', () => {
  const saved = globalThis.rendererPictureMarkupController;
  globalThis.rendererPictureMarkupController = { markUpBlob: async () => true };
  const file = { uploadId: 'up1', name: 'a.png', type: 'image/png', size: 2, blob: new Blob([bytes(2)]), url: '', state: 'ready' };
  try {
    assert.equal(attach.chipHtml(file, { attr: 'thread-action' }).includes('attach-markup'), false);
    assert.equal(attach.chipHtml(file, { markUp: true }).includes('attach-markup'), true);
  } finally { globalThis.rendererPictureMarkupController = saved; }
});

test('staged: at most eight conversations are kept; the oldest goes with its uploads cancelled; a team let go drops its lists', async (t) => {
  t.after(() => attach.forgetTeam('team_h'));
  const views = [];
  for (let i = 0; i < 9; i += 1) {
    const view = staged({ teamId: 'team_h', key: 'sess_c' + i });
    view.s.add([{ name: 'x.png', type: 'image/png', bytes: bytes(1) }]);
    view.s.stop();
    views.push(view);
  }
  assert.deepEqual([views[0].cancelled.length, staged({ teamId: 'team_h', key: 'sess_c0' }).s.count(), staged({ teamId: 'team_h', key: 'sess_c8' }).s.count()], [1, 0, 1]);
  attach.forgetTeam('team_h');
  assert.equal(staged({ teamId: 'team_h', key: 'sess_c8' }).s.count(), 0);
});

test('staged: an ask refused because the host no longer holds the upload takes the uploaded chips away; another refusal changes nothing', async (t) => {
  t.after(() => attach.forgetTeam('team_h'));
  const view = staged({ teamId: 'team_h', key: 'sess_gone' });
  view.s.add([{ name: 'a.png', type: 'image/png', bytes: bytes(2) }, { name: 'b.png', type: 'image/png', bytes: bytes(2) }]);
  await flush();
  view.uploads[0].resolve({ ok: true, attachment: { id: 'att_a' } });
  await flush();
  assert.equal(view.s.refused({ reason: 'team_rate_limit' }), false);
  assert.equal(view.s.count(), 2);
  assert.equal(view.s.refused({ reason: 'attachment_not_owned' }), true);
  assert.deepEqual([view.s.count(), view.s.ids()], [1, []], 'the ready file is gone; the one still uploading stays');
});

test('staged: a picture shows its own thumbnail like #team and lets the object URL go when removed; other files keep the file glyph', (t) => {
  const revoked = [];
  const real = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => { revoked.push(url); real.call(URL, url); };
  t.after(() => { URL.revokeObjectURL = real; });
  const { s, uploads } = staged();
  t.after(() => s.discard());
  s.add([{ name: 'shot.png', type: 'image/png', bytes: bytes(10) }, { name: 'note.txt', type: 'text/plain', bytes: bytes(4) }]);
  const chips = [...parse(s.trayHtml()).querySelectorAll('.attachment-chip')];
  const img = chips[0].querySelector('img.attachment-chip-preview');
  assert.ok(img, 'the picture is shown');
  assert.match(img.getAttribute('src'), /^blob:/);
  assert.ok(chips[1].querySelector('.team-staged__glyph'));
  assert.equal(chips[1].querySelector('img'), null);
  s.remove(chips[0].dataset.teamUpload);
  assert.deepEqual(revoked, [img.getAttribute('src')]);
  assert.ok(uploads.length >= 1);
});
