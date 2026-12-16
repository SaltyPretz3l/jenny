'use strict';

// new-test-file: the Team start page's Restore link asks Settings > Team to land on its Restore button (audit J3);
// renderer-settings-team-section.test.js (591 lines) and renderer-settings-team-pairing.test.js (560) have no room.

const test = require('node:test');
const assert = require('node:assert/strict');
const { flush, harness } = require('./helpers/team-settings-harness');

const LANDING = 'jennyTeamSettingsLanding';
const ask = (over = {}) => { globalThis[LANDING] = { part: 'restore', at: Date.now(), ...over }; };

function scrolled(h) {
  const calls = [];
  h.window.Element.prototype.scrollIntoView = function scrollIntoView(options) { calls.push({ el: this, options }); };
  return calls;
}

test('J3: Settings > Team opened by the start page lands on Restore with the button focused, scrolled to, and no file dialog', async (t) => {
  t.after(() => { delete globalThis[LANDING]; });
  ask();
  const h = harness({ show: false });
  t.after(h.restore);
  const calls = scrolled(h);
  h.section.showTeamSection({ container: h.container });
  await flush();
  const restore = h.q('[data-team-action="restore-open"]');
  assert.ok(restore, 'the Restore row is on the page');
  assert.equal(h.window.document.activeElement, restore);
  assert.ok(calls.some((call) => call.el === restore && call.options.block === 'center'));
  assert.equal(h.q('[data-team-action="restore-pick"]'), null, 'the row is not opened');
  assert.equal(globalThis[LANDING], undefined, 'the request is used once');
  assert.deepEqual(h.calls.filter((call) => /restore/i.test(call.method)), [], 'no file dialog or call');
});

test('J3: Settings opened any other way does not move the focus, and an old request is ignored', async (t) => {
  t.after(() => { delete globalThis[LANDING]; });
  const plain = harness();
  t.after(plain.restore);
  await flush();
  assert.notEqual(plain.window.document.activeElement, plain.q('[data-team-action="restore-open"]'));
  plain.restore();

  ask({ at: Date.now() - 60_000 });
  const h = harness();
  t.after(h.restore);
  await flush();
  assert.notEqual(h.window.document.activeElement, h.q('[data-team-action="restore-open"]'), 'a stale request does nothing');
});

test('J4: the start page\'s picture link lands Settings > Team on Use a picture…, focused, with no file dialog', async (t) => {
  t.after(() => { delete globalThis[LANDING]; });
  ask({ part: 'join-picture' });
  const h = harness({ show: false });
  t.after(h.restore);
  scrolled(h);
  h.section.showTeamSection({ container: h.container });
  await flush();
  const picture = h.q('[data-team-action="join-picture"]');
  assert.ok(picture, 'the picture button is on the page');
  assert.equal(h.window.document.activeElement, picture);
  assert.equal(globalThis[LANDING], undefined);
  assert.deepEqual(h.calls.filter((call) => /pick|picture/i.test(call.method)), [], 'nothing opened');
});
