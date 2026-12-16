'use strict';

// new-test-file: audit R1 and R3 (2026-12-14): the paperclip's stable name with its reason beside it, the middle-ellipsized chip names, the
// visible Failed line and its one announcement. renderer-team-attachments.test.js is at 570 of its 600 lines, and the name helper
// (renderer-team-attach-chip.js) is a new module.

const test = require('node:test');
const assert = require('node:assert/strict');
const { flush, memberTeam, openChat, type } = require('./helpers/team-settings-harness');

const chip = () => require('../renderer/team/renderer-team-attach-chip');
const fake = (name, size = 2048, kind = 'application/pdf') => ({ name, type: kind, size, arrayBuffer: async () => new ArrayBuffer(4) });
const refused = (reason) => ({ ok: false, error: { code: '', reason } });
let ids = 0;
const uploaded = (p) => ({ ok: true, attachment: { id: 'att_' + String(ids += 1).padStart(26, '0'), name: p.name, mime: p.type, size_bytes: 2048, kind: 'file' } });
const input = (h) => h.view.q('[data-team-region="composer"] .team-composer__input');
const paste = (h, files) => {
  const event = new h.window.Event('paste', { bubbles: true, cancelable: true });
  event.clipboardData = { files };
  input(h).dispatchEvent(event);
};
const offline = async (h) => { h.listeners.state({ teams: [memberTeam({ state: 'offline', since: 5 })] }); await flush(); };
const live = (h) => h.view.q('[data-team-region="composer"] .team-staged__live');
const clip = (h) => h.view.q('[data-team-composer="attach"]');
const reasonOf = (h) => h.view.q('#' + clip(h).getAttribute('aria-describedby'));

// ------------------------------------------------------------------ the names

test('shortName keeps a short name, and cuts a long one in the middle with the extension and the last characters kept', () => {
  assert.equal(chip().shortName('notes.pdf'), 'notes.pdf');
  const long = 'very-long-report-name-for-the-quarterly-board-review-final.pdf';
  const short = chip().shortName(long);
  assert.ok(short.length < long.length && short.length <= 28, short);
  assert.match(short, /^very-long.*…final\.pdf$/);
  assert.notEqual(chip().shortName('quarterly-budget-forecast-assumptions-v2.xlsx'), chip().shortName('quarterly-budget-forecast-assumptions-v2.xls'));
  assert.match(chip().shortName('quarterly-budget-forecast-assumptions-v2.xlsx'), /v2\.xlsx$/);
  const bare = chip().shortName('a'.repeat(60) + 'END');
  assert.ok(bare.includes('…') && bare.endsWith('aaaaEND'), 'no extension: the last characters stay');
  assert.equal(Array.from(chip().shortName('😀'.repeat(40) + '.png')).includes('\ud83d'), false, 'a code point is never split');
});

test('a long file name shows its start and end on the chip, the whole name to a screen reader, and two names differing by extension stay apart', async (t) => {
  const { h } = await openChat({ answers: { chatUpload: uploaded } });
  t.after(h.restore);
  const a = 'quarterly-budget-forecast-assumptions-v2.xlsx';
  const b = 'quarterly-budget-forecast-assumptions-v2.xls';
  paste(h, [fake(a), fake(b), fake('short.pdf')]);
  await flush();
  const names = [...h.view.qa('.team-staged .attachment-chip-name')];
  const shown = names.map((el) => el.querySelector('[aria-hidden="true"]') ? el.querySelector('[aria-hidden="true"]').textContent : el.textContent);
  assert.ok(shown[0].includes('…') && shown[0].endsWith('.xlsx'), shown[0]);
  assert.ok(shown[1].includes('…') && shown[1].endsWith('.xls'), shown[1]);
  assert.notEqual(shown[0], shown[1]);
  assert.equal(shown[2], 'short.pdf');
  assert.equal(names[0].querySelector('.team-staged__sr').textContent, a, 'the accessible name is the whole name');
  assert.equal(names[0].title, a);
  assert.equal(names[2].textContent, 'short.pdf', 'a short name is plain text');
});

// ------------------------------------------------------------------ failure and its announcement

test('a refused upload says why on the chip, and the live region says it once, even when the composer is drawn again', async (t) => {
  const { h } = await openChat({ answers: { chatUpload: () => refused('team_upload_limit') } });
  t.after(h.restore);
  assert.ok(live(h), 'the tray has a live region');
  paste(h, [fake('report.pdf')]);
  await flush();
  const meta = h.view.q('.team-staged .attachment-chip-meta');
  assert.match(meta.firstChild.textContent, /^Not uploaded\. You have 16 files waiting/);
  const said = live(h).textContent;
  assert.match(said, /^report\.pdf: Not uploaded/);
  const writes = [];
  new h.window.MutationObserver((list) => writes.push(...list)).observe(live(h), { childList: true, characterData: true, subtree: true });
  type(h, 'x');
  type(h, 'xy');
  h.listeners.state({ teams: [memberTeam()] });
  await flush();
  await Promise.resolve();
  assert.equal(live(h).textContent, said, 'nothing new to say');
  assert.equal(writes.length, 0, 'not written again');
});

test('Retry says it is trying again once, and a second failure is said again', async (t) => {
  const { h } = await openChat({ answers: { chatUpload: () => refused('team_upload_limit') } });
  t.after(h.restore);
  paste(h, [fake('report.pdf')]);
  await flush();
  assert.equal(live(h).textContent.split('Not uploaded').length, 2);
  h.view.q('[data-team-composer="attach-retry"]').click();
  await flush();
  assert.match(live(h).textContent, /^report\.pdf: Not uploaded/, 'the retry failed again, and that is said');
  assert.equal(h.sent('chatUpload').length, 2);
});

// ------------------------------------------------------------------ the paperclip

test('the paperclip keeps its name while offline; its reason is text in the page it is described by, and a press does nothing', async (t) => {
  const { h } = await openChat({ answers: { chatAttachPick: { ok: true, files: [], not_added: 0 } } });
  t.after(h.restore);
  assert.equal(clip(h).getAttribute('aria-describedby') === null || reasonOf(h).textContent === '', true, 'no reason while it works');
  await offline(h);
  assert.equal(clip(h).getAttribute('aria-label'), 'Attach files');
  assert.equal(clip(h).getAttribute('aria-disabled'), 'true');
  assert.equal(clip(h).disabled, false, 'still reachable by Tab');
  assert.equal(reasonOf(h).textContent, 'Files need the team online.');
  assert.equal(clip(h).getAttribute('title'), null, 'the reason is not only a tooltip');
  clip(h).click();
  await flush();
  assert.equal(h.sent('chatAttachPick').length, 0, 'the guarded handler does nothing');
  h.listeners.state({ teams: [memberTeam()] });
  await flush();
  assert.equal(clip(h).getAttribute('aria-disabled'), null);
  assert.equal(clip(h).getAttribute('aria-label'), 'Attach files');
  assert.equal(clip(h).title, 'Attach files (up to 8, 4 MB each)');
  assert.equal(reasonOf(h) ? reasonOf(h).textContent : '', '');
});

test('a full tray gives the paperclip its reason too, and the name does not change', async (t) => {
  const { h } = await openChat({ answers: { chatUpload: uploaded } });
  t.after(h.restore);
  paste(h, Array.from({ length: 8 }, (_, i) => fake(`f${i}.pdf`)));
  await flush();
  assert.equal(clip(h).getAttribute('aria-label'), 'Attach files');
  assert.equal(clip(h).getAttribute('aria-disabled'), 'true');
  assert.equal(reasonOf(h).textContent, 'A message can carry up to 8 files.');
});
