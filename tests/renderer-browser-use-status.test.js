'use strict';

// What the browser panel says (row 117): the status line, refused addresses and the stand-in for a missing page.

const test = require('node:test');
const assert = require('node:assert/strict');

const { addressParts, cueLabels, noteText, pageMessage, problemText, stageTone, statusFor } = require('../renderer/chat/renderer-browser-use-status');

const page = (extra = {}) => ({ open: true, mode: 'model', url: 'https://a.example/', title: 'A', ...extra });

test('a person holding the page outranks everything but a refused address', () => {
  assert.deepEqual(statusFor(page({ mode: 'user' })), { tone: 'user', text: 'You have the page.', end: 'back' });
  assert.equal(statusFor(page({ mode: 'user', waiting: true })).text, 'You have the page. Jenny is waiting.');
  assert.equal(statusFor(page({ mode: 'user' }), { problem: 'No' }).text, 'No');
});

test('a sign-in is warned about before the page goes back', () => {
  assert.match(statusFor(page({ mode: 'user', signed_in: true })).text, /Jenny can act as you/u);
  assert.match(statusFor(page({ signed_in: true }), { doneOffer: true }).text, /Jenny can act as you/u);
});

test('Tell Jenny to continue is offered once the turn is over and the page was used by hand', () => {
  const offered = statusFor(page(), { doneOffer: true });
  assert.equal(offered.end, 'continue');
  assert.equal(offered.text, 'Done with this page?');
  assert.equal(statusFor(page(), {}).end, '');
});

test('a thinking model keeps the last step; a finished one drops to the page title', () => {
  assert.deepEqual(statusFor(page(), { streaming: true, lastStep: 'Scrolling' }), { tone: 'work', text: 'Scrolling', end: 'take' });
  assert.equal(statusFor(page(), { streaming: false }).text, 'A');
});

test('a note names what happened, and only a saved file offers Show', () => {
  const blocked = statusFor(page({ note: { kind: 'blocked_site', host: 'b.example' } }));
  assert.match(blocked.text, /b\.example/u);
  assert.equal(blocked.end, '');
  assert.equal(statusFor(page({ note: { kind: 'saved', file: 'x.pdf' } })).end, 'show');
  for (const what of ['location', 'camera', 'notifications']) assert.ok(noteText({ kind: 'permission', what }));
});

test('a refused address gets words a person can act on', () => {
  assert.equal(problemText('not_address'), 'Type a full web address.');
  assert.match(problemText('private_address'), /device on your network/u);
  assert.match(problemText('too_many_pages'), /Two pages/u);
  assert.match(problemText('anything_else'), /can't open that address/u);
});

test('the missing page is explained, and every closed page can be opened again', () => {
  assert.equal(pageMessage(page()), null);
  assert.match(pageMessage(page({ failed: 'https://gone.example/' })).title, /gone\.example/u);
  assert.equal(pageMessage(page({ crashed: true })).actionLabel, 'Reload');
  for (const closed_reason of ['idle', 'evicted', 'crash', 'user']) {
    const message = pageMessage({ open: false, closed_reason });
    assert.equal(message.action, 'retry');
    assert.match(message.body, /signed in/u);
  }
  assert.equal(pageMessage({ open: false }).action, '');
});

test('the address stands out by site and admits when it is not encrypted', () => {
  assert.deepEqual(addressParts('https://www.a.example/p?q=1'), { secure: true, host: 'a.example', rest: '/p?q=1', full: 'https://www.a.example/p?q=1' });
  assert.equal(addressParts('http://a.example/').secure, false);
  assert.equal(addressParts('about:blank').host, '');
});

test('ad blocking being off is the quietest thing the line says, and names who turned it off', () => {
  assert.equal(statusFor(page({ ad_block: true })).text, 'A');
  assert.equal(statusFor(page()).text, 'A', 'a page that does not say reads as on');
  const byUser = statusFor(page({ ad_block: false, ad_block_by: 'user' }));
  assert.equal(byUser.text, 'Ad blocking is off for this chat.');
  assert.equal(byUser.quiet, true);
  const byJenny = statusFor(page({ ad_block: false, ad_block_by: 'model' }));
  assert.deepEqual(byJenny, { tone: 'note', text: 'Jenny turned ad blocking off for this chat.', end: '' });
});

test('ad blocking being off never hides an approval, a step, a hold, a note, a failure or the done offer', () => {
  const off = { ad_block: false, ad_block_by: 'model' };
  assert.equal(statusFor(page({ ...off, asking: true })).tone, 'ask');
  assert.equal(statusFor(page({ ...off, busy: true, action: 'scroll' })).text, 'Scrolling');
  assert.equal(statusFor(page({ ...off, mode: 'user' })).text, 'You have the page.');
  assert.equal(statusFor(page(off), { streaming: true, lastStep: 'Scrolling' }).text, 'Scrolling');
  assert.match(statusFor(page({ ...off, note: { kind: 'blocked_link' } })).text, /can't be opened/u);
  assert.equal(statusFor(page(off), { doneOffer: true }).text, 'Done with this page?');
  assert.equal(statusFor(page(off), { problem: 'No' }).text, 'No');
  assert.equal(statusFor(page({ ...off, failed: 'https://gone.example/' })).text, '');
});

test('the stage frame is cyan while Jenny works, amber while a step waits on the user or the user holds the page, and clear otherwise', () => {
  assert.equal(stageTone(page({ busy: true })), 'active');
  assert.equal(stageTone(page(), { streaming: true, lastStep: 'Scrolling' }), 'active', 'between steps the frame stays lit');
  assert.equal(stageTone(page(), { streaming: true, lastStep: '' }), '');
  assert.equal(stageTone(page(), { streaming: false, lastStep: 'Scrolling' }), '');
  assert.equal(stageTone(page({ asking: true })), 'amber');
  assert.equal(stageTone(page({ mode: 'user' })), 'amber');
  assert.equal(stageTone(page({ mode: 'user', busy: true })), 'amber', 'the hold outranks a step');
  assert.equal(stageTone(page()), '');
  assert.equal(stageTone(page({ open: false, busy: true })), '');
  assert.equal(stageTone(page({ failed: 'https://gone.example/', busy: true })), '');
  assert.equal(stageTone(page({ crashed: true, asking: true })), '');
  assert.equal(stageTone(undefined), '');
});

test('the page overlay words are the fixed set, each short enough for the main process to accept', () => {
  const labels = cueLabels();
  assert.deepEqual(Object.keys(labels).sort(), ['choosing', 'clicking', 'jenny', 'looking', 'opening', 'reading', 'scrollingDown', 'scrollingUp', 'searching', 'selected', 'typing', 'waitingForApproval', 'watching']);
  for (const [key, value] of Object.entries(labels)) {
    assert.equal(typeof value, 'string', key);
    assert.ok(value.length > 0 && value.length <= 60, `${key} is ${value.length} characters`);
  }
  assert.equal(labels.opening, 'Opening {host}…', 'the host is filled in by the main process');
});

test('row 285: a page only the owner can use says so before anything Jenny was doing, and never offers Take over', () => {
  const mine = { only_me: true };
  const said = { quiet: true, tone: '', text: 'Only you can use this page', end: 'let' };
  for (const extra of [{}, { asking: true }, { busy: true, action: 'scroll' }, { mode: 'user' }, { ad_block: false, ad_block_by: 'model' }]) {
    assert.deepEqual(statusFor(page({ ...mine, ...extra }), { streaming: true, lastStep: 'Scrolling', doneOffer: true }), said, JSON.stringify(extra));
    assert.equal(stageTone(page({ ...mine, ...extra }), { streaming: true, lastStep: 'Scrolling' }), '', JSON.stringify(extra));
  }
  assert.equal(statusFor(page(mine), { problem: 'No' }).text, 'No');
  assert.equal(statusFor(page({ ...mine, note: { kind: 'saved', file: 'a.pdf' } })).end, 'show');
  for (const gone of [{ open: false }, { failed: 'http://localhost:1/' }, { crashed: true }]) assert.equal(statusFor(page({ ...mine, ...gone })).end, '');
});

test('row 285: a local page Jenny can use says so only when there is nothing else to say; a website never does', () => {
  const shared = { only_me: false };
  assert.deepEqual(statusFor(page(shared)), { quiet: true, tone: '', text: 'Jenny can use this page', end: 'keep' });
  assert.equal(statusFor(page({ ...shared, busy: true, action: 'scroll' })).end, 'take');
  assert.equal(statusFor(page({ ...shared, mode: 'user' })).end, 'back');
  assert.equal(statusFor(page(shared), { doneOffer: true }).end, 'continue');
  assert.match(statusFor(page({ ...shared, ad_block: false })).text, /Ad blocking is off/u);
  assert.equal(statusFor(page({ only_me: null })).text, 'A');
});

test('row 285: a stopped link to a page only the owner can use names that page', () => {
  assert.equal(noteText({ kind: 'blocked_only_me', host: 'localhost:8738' }), 'This page tried to open localhost:8738, which only you can use.');
});
