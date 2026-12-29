'use strict';

// new-test-file: Mark up on a picture waiting in a Team message box (row 279); renderer-team-attachments.test.js and
// renderer-team-project-attachments.test.js are at their 600-line cap. The held files of a Project Chat are covered in
// renderer-team-project-queue.test.js, the editor in renderer-picture-markup.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { flush, msgId, openChat, heldAnswers, type } = require('./helpers/team-settings-harness');
const attach = require('../renderer/team/renderer-team-attach');
const thread = require('../renderer/team/renderer-team-project-thread');

const MiB = 1024 * 1024;
const ATT = (n) => 'att_' + String(n).padStart(26, '0');
const refused = (reason) => ({ ok: false, error: { code: '', reason } });
const fake = (name, size = 2048, type = 'application/pdf') => ({ name, type, size, arrayBuffer: async () => new ArrayBuffer(4) });
let ids = 0;
const uploaded = (p) => ({ ok: true, attachment: { id: ATT((ids += 1)), name: p.name, mime: p.type, size_bytes: 2048, kind: 'file' } });
// Held calls still waiting at the end are answered, so the store's call bounds (90 s) do not keep the process alive.
function held(t) {
  const gate = heldAnswers();
  // A release may start the next queued call, so answer until a round finds none waiting.
  t.after(async () => {
    for (let found = true; found;) {
      found = false;
      for (;;) { try { gate.release(refused('team_not_connected')); found = true; } catch { break; } }
      await flush();
    }
  });
  return gate;
}
const input = (h, scope = h.view.q('[data-team-region="composer"]')) => scope.querySelector('.team-composer__input');
const sendButton = (h) => h.view.q('[data-team-region="composer"] [data-team-composer="send"]');
const chips = (h, scope = h.view.q('[data-team-region="composer"]')) => [...scope.querySelectorAll('.team-staged .attachment-chip')]
  .map((chip) => [(chip.querySelector('.attachment-chip-name .team-staged__sr') || chip.querySelector('.attachment-chip-name')).textContent, chip.querySelector('.attachment-chip-meta').firstChild.textContent]);
const paste = (h, files, target = input(h)) => {
  const event = new h.window.Event('paste', { bubbles: true, cancelable: true });
  event.clipboardData = { files };
  target.dispatchEvent(event);
  return event;
};
function stubUrls(t) {
  const made = [];
  const revoked = [];
  const saved = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  URL.createObjectURL = () => { const url = 'blob:jenny/' + (made.length + 1); made.push(url); return url; };
  URL.revokeObjectURL = (url) => { revoked.push(url); };
  t.after(() => { URL.createObjectURL = saved.create; URL.revokeObjectURL = saved.revoke; });
  return { made, revoked };
}

const shot = (name = 'shot.png', type = 'image/png') => new File([new Uint8Array([1, 2, 3, 4])], name, { type });
const covered = () => ({ blob: new Blob([new Uint8Array([9, 9])], { type: 'image/png' }), name: 'Picture.png', mimeType: 'image/png', marks: [{ type: 'cover' }] });
function stubMarkup(t) {
  const asked = [];
  const toasts = [];
  const saved = [globalThis.rendererPictureMarkupController, globalThis.rendererSuggestedChangesHost];
  globalThis.rendererPictureMarkupController = { markUpBlob: (request) => { asked.push(request); return Promise.resolve(true); } };
  globalThis.rendererSuggestedChangesHost = { showToastMessage: (text) => toasts.push(text) };
  t.after(() => { [globalThis.rendererPictureMarkupController, globalThis.rendererSuggestedChangesHost] = saved; });
  return { asked, toasts };
}
const pencils = (h) => [...h.view.qa('.team-staged [data-team-composer="attach-markup"]')];

test('a waiting PNG, JPEG or WebP has a pencil; a GIF, a PDF, a refused picture and a build without Mark up have none', async (t) => {
  stubUrls(t);
  stubMarkup(t);
  const { h } = await openChat({ answers: { chatUpload: uploaded } });
  t.after(h.restore);
  paste(h, [shot(), shot('b.jpg', 'image/jpeg'), shot('c.webp', 'image/webp'), shot('d.gif', 'image/gif'), fake('e.pdf'), fake('huge.png', 5 * MiB, 'image/png')]);
  await flush();
  assert.deepEqual(pencils(h).map((p) => p.getAttribute('aria-label')), ['Mark up shot.png', 'Mark up b.jpg', 'Mark up c.webp']);
  assert.equal(pencils(h)[0].title, 'Mark up shot.png');
  assert.equal(pencils(h)[0].nextElementSibling.dataset.teamComposer, 'attach-remove', 'before Remove');
  delete globalThis.rendererPictureMarkupController;
  paste(h, [shot('f.png')]);
  await flush();
  assert.equal(pencils(h).length, 0);
});

test('Done swaps the picture in place under a new upload, Send carries only the new id, focus returns to the pencil, and Start over puts the original back', async (t) => {
  const urls = stubUrls(t);
  const markup = stubMarkup(t);
  const { h } = await openChat({ answers: { chatUpload: uploaded, chatPost: { ok: true, message_id: msgId(9) } } });
  t.after(h.restore);
  ids = 0;
  const original = shot();
  paste(h, [original, fake('after.pdf')]);
  await flush();
  pencils(h)[0].click();
  assert.deepEqual([markup.asked[0].blob, markup.asked[0].name, markup.asked[0].mimeType, markup.asked[0].marks, markup.asked[0].maxBytes], [original, 'shot.png', 'image/png', [], 4 * MiB]);
  assert.deepEqual(chips(h).map(([, line]) => line), ['Uploads when you send', 'PDF · 2 KB']);
  await markup.asked[0].onDone(covered());
  markup.asked[0].onClose('done');
  assert.equal(h.window.document.activeElement, pencils(h)[0], 'the new chip\'s pencil');
  await flush();
  assert.equal(h.window.document.activeElement, pencils(h)[0], 'and it keeps focus');
  assert.deepEqual(chips(h).map(([name]) => name), ['Picture.png', 'after.pdf'], 'same place');
  assert.deepEqual([pencils(h)[0].getAttribute('aria-label'), pencils(h)[0].dataset.changed], ['Marked up. Change Picture.png', 'true']);
  assert.deepEqual(h.sent('chatUpload').map((c) => c.payload.name), ['after.pdf'], 'JB-662: no picture leaves before Send');
  assert.equal(urls.revoked.length, 1, 'the old thumbnail is let go');
  pencils(h)[0].click();
  assert.deepEqual([markup.asked[1].blob, markup.asked[1].name, markup.asked[1].marks], [original, 'shot.png', [{ type: 'cover' }]], 'the original with its marks');
  h.view.q('[data-team-composer="attach-start-over"]').click();
  await flush();
  assert.deepEqual(chips(h).map(([name]) => name), ['shot.png', 'after.pdf']);
  assert.equal(h.view.q('[data-team-composer="attach-start-over"]'), null);
  type(h, 'here');
  sendButton(h).click();
  await flush();
  assert.deepEqual(h.sent('chatUpload').slice(1).map((c) => [c.payload.name, ...c.payload.bytes]), [['shot.png', 1, 2, 3, 4]], 'the covered copy never left');
  assert.deepEqual(h.sent('chatPost')[0].payload.attachment_ids, [ATT(2), ATT(1)]);
  assert.equal(urls.revoked.length, urls.made.length);
});

test('a picture sent or removed while the editor is open takes no marks and says so; a post still out drops the late copy', async (t) => {
  stubUrls(t);
  const markup = stubMarkup(t);
  const gate = held(t);
  const { h } = await openChat({ answers: { chatUpload: uploaded, chatPost: gate.answer } });
  t.after(h.restore);
  const gone = 'That picture is no longer attached, so your marks were not used.';
  paste(h, [shot()]);
  await flush();
  pencils(h)[0].click();
  h.view.q('.team-staged [data-team-composer="attach-remove"]').click();
  await markup.asked[0].onDone(covered());
  assert.deepEqual([chips(h), markup.toasts, markup.asked[0].isShown()], [[], [gone], false]);
  paste(h, [shot()]);
  await flush();
  pencils(h)[0].click();
  type(h, 'sending');
  sendButton(h).click();
  await flush();
  await markup.asked[1].onDone(covered()); // the post carrying the first upload has not answered
  await flush();
  pencils(h)[0].click();
  await markup.asked[2].onDone(covered()); // and changed once more
  await flush();
  gate.release({ ok: true, message_id: msgId(9) });
  await flush();
  assert.deepEqual([chips(h), markup.toasts], [[], [gone, 'That picture had already been sent without your marks.']]);
});

test('a side-thread reply box marks its picture up in place, and Start over puts it back', async (t) => {
  stubUrls(t);
  const markup = stubMarkup(t);
  const { document } = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true }).window;
  const host = document.getElementById('host');
  const uploads = [];
  const posted = [];
  const stage = { teamId: 'team_t', key: 'sess_markup', pick: async () => ({ ok: true, files: [{ name: 'a.png', type: 'image/png', size: 3, bytes: [1, 2, 3] }] }),
    upload: async (file) => { uploads.push(file.name); return { ok: true, attachment: { id: 'att_' + uploads.length } }; }, cancel: async () => ({ ok: true }) };
  const panel = thread.createThreadPanel({ host, doc: document, stage, counts: thread.createThreadCounts(), me: () => 'member_dot', mayWrite: () => true, online: () => true,
    call: async (method, payload) => { if (method === 'conversationThreadPost') posted.push(payload); return { ok: true, rev: 1, thread: { root_id: 'm_root', root_kind: 'message', reply_count: 0, replies: [] }, replies: [] }; }, nameOf: () => 'Dot', roleOf: () => '', timeText: () => '',
    markdown: (text) => text, errorText: () => '', rootInfo: () => ({ what: '', text: 'Root' }), onBring: () => {}, createReactions: null });
  t.after(() => { panel.dispose(); attach.disposeAll(); });
  panel.open('m_root', 'message');
  await flush();
  const press = (name) => host.querySelector('[data-thread-action="' + name + '"]').click();
  const name = () => host.querySelector('.attachment-chip-name').textContent;
  press('attach');
  await flush();
  press('attach-markup');
  await markup.asked[0].onDone(covered());
  await flush();
  assert.deepEqual([name(), uploads], ['Picture.png', []]);
  press('attach-start-over');
  await flush();
  assert.deepEqual([name(), uploads], ['a.png', []]);
  press('attach-markup');
  await markup.asked[1].onDone(covered());
  const field = host.querySelector('.team-composer__input');
  field.value = 'see this';
  field.dispatchEvent(new document.defaultView.Event('input', { bubbles: true }));
  field.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  assert.deepEqual([uploads, posted.map((p) => p.attachment_ids)], [['Picture.png'], [['att_1']]], 'JB-662: only the covered copy ever left');
});

test('JB-662: Send uploads the held pictures and then goes by itself; a failed upload, changed words or a late mark-up sends nothing', async (t) => {
  stubUrls(t);
  const markup = stubMarkup(t);
  const gate = held(t);
  const { h } = await openChat({ answers: { chatUpload: gate.answer, chatPost: { ok: true, message_id: msgId(9) } } });
  t.after(h.restore);
  const posts = () => h.sent('chatPost').length;
  const lines = () => chips(h).map(([, line]) => line);
  const ok = () => uploaded({ name: 'shot.png', type: 'image/png' });
  const press = async () => { sendButton(h).click(); await flush(); };
  paste(h, [shot()]);
  type(h, 'look');
  await flush();
  assert.deepEqual([lines(), h.sent('chatUpload').length, sendButton(h).disabled], [['Uploads when you send'], 0, false]);
  await press();
  await press(); // greyed while it uploads
  assert.deepEqual([h.sent('chatUpload').length, posts()], [1, 0]);
  gate.release(refused('team_not_connected'));
  await flush();
  assert.equal(posts(), 0, 'a failed upload sends nothing');
  h.view.q('[data-team-composer="attach-remove"]').click();
  paste(h, [shot()]);
  await press();
  type(h, 'look here');
  gate.release(ok());
  await flush();
  assert.equal(posts(), 0, 'the words are not those Send was pressed on');
  h.view.q('[data-team-composer="attach-remove"]').click();
  paste(h, [shot()]);
  await press();
  pencils(h)[0].click();
  await markup.asked[0].onDone(covered());
  await flush();
  assert.deepEqual([posts(), lines()], [0, ['Uploads when you send']]);
  gate.release(ok()); // the upload that was let go
  await press();
  gate.release(ok());
  await flush();
  assert.deepEqual([posts(), chips(h), input(h).value], [1, [], '']);
});
