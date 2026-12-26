'use strict';
// new-test-file: computer-use-service.test.js is at 570 lines and these cases would take it past 600

const test = require('node:test');
const assert = require('node:assert/strict');
const { CLICK, GAME, focused, makeFinder, setup, win } = require('./helpers/computer-use-world');

const ADMIN = 'That program runs as administrator and cannot be used.';
const PAINT = 'C:\\Apps\\Paint\\paint.exe';
const dialog = (hwnd, pid, extra = {}) => win(hwnd, pid, 'Open', { class: '#32770', ...extra });

test('a window whose program runs as administrator is never offered, focused or pictured (JB-456)', async () => {
  const s = setup();
  s.world.elevated.add(101);
  const focus = await s.run({ action: 'focus', name: 'game' });
  assert.deepEqual([focus.status, focus.message, focus.refusal], ['refused', ADMIN, 'elevated']);
  assert.equal(s.asks.length, 0, 'no card is shown for it');
  assert.deepEqual(s.world.names().filter((op) => ['window.show', 'input.focus', 'capture'].includes(op)), []);

  // A window that turns out to be elevated after it became the target is not pictured.
  const t = setup();
  await focused(t);
  t.world.elevated.add(101);
  t.world.reset();
  const shot = await t.run({ action: 'screenshot' });
  assert.deepEqual([shot.status, shot.message, shot.image], ['refused', ADMIN, undefined]);
  assert.equal(t.world.ops('capture').length, 0);
  assert.equal((await t.run({ action: 'windows' })).message.includes('Game'), false, 'it is not listed');

  // Another window of the same name that is not elevated still wins.
  const two = setup();
  two.world.windows.unshift(win(111, 21, 'Game (admin)'));
  two.world.programs[111] = GAME;
  two.world.elevated.add(111);
  assert.equal((await two.run({ action: 'focus', name: 'game' })).status, 'done');
  assert.equal(two.world.ops('input.focus')[0].args.expect.hwnd, 101);
});

test('open refuses a program that comes up as administrator (JB-456)', async () => {
  const finder = makeFinder({ game: [{ name: 'Game', program: GAME, source: 'start' }] });
  const s = setup({ finder });
  s.world.elevated.add(101);
  const outcome = await s.run({ action: 'open', name: 'game' });
  assert.deepEqual([outcome.status, outcome.message], ['refused', ADMIN]);
  assert.deepEqual(s.world.names().filter((op) => ['window.show', 'input.focus', 'capture'].includes(op)), []);
});

test('no input goes to a console window, whatever program runs in it, nor beside an open macro editor (JB-574, JB-575)', async () => {
  const s = setup();
  await focused(s);
  const game = s.world.windows.find((item) => item.hwnd === 101);
  game.class = 'ConsoleWindowClass';
  for (const step of [CLICK, { action: 'type', text: 'del *' }, { action: 'key', chord: 'enter' }]) {
    const outcome = await s.run(step);
    assert.deepEqual([outcome.status, outcome.refusal], ['refused', 'view_only']);
  }
  assert.equal((await s.run({ action: 'screenshot' })).status, 'done', 'it may still be looked at');
  delete game.class;

  const editor = win(170, 11, 'Microsoft Visual Basic for Applications', { class: 'wndclass_desked_gsk' });
  s.world.windows.push(editor);
  assert.match((await s.run({ action: 'type', text: 'Shell' })).message, /macro editor/);
  assert.deepEqual(s.world.names().filter((op) => ['input.click', 'input.type', 'input.key'].includes(op)), []);
  editor.pid = 99; // another program's
  assert.equal((await s.run(CLICK)).status, 'done');
});

async function clickWithDialog(item, program, extra) {
  const s = setup();
  await focused(s);
  s.world.windows.push(item);
  if (program !== undefined) s.world.programs[item.hwnd] = program;
  extra?.(s);
  s.world.reset();
  const outcome = await s.run(CLICK);
  return { s, outcome, kinds: s.asks.map((ask) => ask.kind) };
}

test('an Open or Save window of the same program in another process asks a person (JB-457)', async () => {
  const same = await clickWithDialog(dialog(150, 99), GAME.toUpperCase());
  assert.deepEqual(same.kinds, ['grant', 'file_dialog']);

  const other = await clickWithDialog(dialog(150, 99), PAINT);
  assert.deepEqual(other.kinds, ['grant']);
  assert.equal(other.outcome.status, 'done');

  const unknown = await clickWithDialog(dialog(150, 99));
  assert.deepEqual(unknown.kinds, ['grant', 'file_dialog'], 'a dialog that cannot be identified is treated as the target\'s');

  const hidden = await clickWithDialog(dialog(150, 99, { cloaked: true }), GAME);
  assert.deepEqual(hidden.kinds, ['grant']);

  // A dialog of the target's own process needs no second look.
  const own = await clickWithDialog(dialog(150, 11), PAINT);
  assert.deepEqual(own.kinds, ['grant', 'file_dialog']);
  assert.equal(own.s.world.ops('program.identify').some((call) => call.args.hwnd === 150), false);
});
