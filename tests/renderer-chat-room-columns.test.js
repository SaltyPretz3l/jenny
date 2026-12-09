'use strict';

// new-test-file: row 206 wave 3 (C16, C17) makes Session a column of its own beside the detail pane: the fit rule,
// Back, Close, Maximize and the waiting notice are a new surface, and tests/renderer-chat-right-rail.test.js is near
// its line cap. The binding in JSDOM with the real workbench (tests/helpers/chat-workbench-rig.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { solveRoom, SESSION_WIDTH } = require('../renderer/chat/renderer-chat-right-drawer');
const { setup } = require('./helpers/chat-workbench-rig');

const key = (rig, name) => rig.doc.activeElement.dispatchEvent(new rig.win.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
const action = (rig, name) => rig.q(`.chat-right-drawer [data-drawer-action="${name}"]`);

test('the fit rule: both columns while the room holds them, then the pane takes Session\'s place, then it folds', () => {
  assert.equal(SESSION_WIDTH, 280);
  const at = (room, cls, open = {}) => solveRoom({
    room, rail: 38, centreMin: 360, chatsStrip: 32, sessionWidth: 280, sessionOpen: open.session !== false, detailOpen: open.detail !== false,
    wanted: cls === 'wide' ? 480 : 340, min: cls === 'wide' ? 320 : 280,
  });
  assert.deepEqual(at(1180, 'wide'), { session: 'inline', detail: { mode: 'inline', width: 470, max: 470 } }, '1180: the pane gets 470 and the chat sits at 360');
  assert.deepEqual(at(1600, 'wide'), { session: 'inline', detail: { mode: 'inline', width: 480, max: 890 } });
  // Both fit from 990 for a compact view and 1030 for a wide one.
  assert.deepEqual(at(990, 'compact'), { session: 'inline', detail: { mode: 'inline', width: 280, max: 280 } });
  assert.deepEqual(at(989, 'compact'), { session: 'covered', detail: { mode: 'inline', width: 340, max: 559 } }, 'below it the pane has Session\'s place');
  assert.equal(at(1030, 'wide').session, 'inline');
  assert.equal(at(1029, 'wide').session, 'covered');
  // One column holds down to 710 and 750; below that nothing is docked.
  assert.deepEqual(at(710, 'compact'), { session: 'covered', detail: { mode: 'inline', width: 280, max: 280 } });
  assert.deepEqual(at(709, 'compact'), { session: 'folded', detail: { mode: 'folded', width: 0, max: 279 } });
  assert.deepEqual(at(750, 'wide'), { session: 'covered', detail: { mode: 'inline', width: 320, max: 320 } });
  assert.deepEqual(at(749, 'wide'), { session: 'inline', detail: { mode: 'folded', width: 0, max: 319 } }, 'Session alone still fits');
  // Each alone.
  assert.deepEqual(at(710, 'wide', { detail: false }), { session: 'inline', detail: { mode: 'closed', width: 0, max: 280 } });
  assert.equal(at(709, 'wide', { detail: false }).session, 'folded');
  assert.deepEqual(at(750, 'wide', { session: false }), { session: 'closed', detail: { mode: 'inline', width: 320, max: 320 } });
  assert.equal(at(1180, 'wide', { session: false }).detail.width, 480);
});

test('1180px: Session and the detail pane are both docked; narrower, the pane takes Session\'s place with Back', async () => {
  let shown = 0;
  const rig = setup({ width: 1180, onSessionShown: () => { shown += 1; } });
  rig.bench.mount();
  const session = rig.q('#chatSessionColumn');
  rig.icon('session').click();
  assert.equal(shown, 1, 'Session came on screen');
  rig.icon('changes').click();
  assert.deepEqual(Array.from(rig.q('#chatWorkbench').children).map((c) => c.className.split(' ').pop()),
    ['chat-workbench-split', 'chat-session-column', 'chat-right-sash', 'chat-right-drawer', 'chat-right-rail'], 'Chats | Chat | Session | Detail | Rail');
  assert.equal(session.style.flex, '0 0 280px');
  assert.equal(rig.basis(), 470, 'the pane gets what is left above the chat\'s 360px floor');
  assert.equal(rig.q('.chat-workbench-split').getBoundingClientRect().width, 392, 'the folded Chats strip and the chat at its floor');
  assert.deepEqual([rig.bench.isViewVisible('session'), rig.bench.isViewVisible('changes')], [true, true]);
  assert.deepEqual(rig.controls(), ['wide', 'maximize', 'close'], 'no Back while both show');
  assert.equal(session.querySelector('[data-drawer-action]'), null, 'Session has no header');
  assert.deepEqual([rig.saved().session.open, rig.saved().rightDrawer.open, rig.saved().rightDrawer.activeView], [true, true, 'changes']);

  await rig.resize(1000);
  assert.equal(session.hidden, true, 'a wide view and Session need 1030px');
  assert.deepEqual([rig.bench.getDrawerState().sessionMode, rig.bench.getDrawerState().mode], ['covered', 'inline']);
  assert.equal(rig.icon('session').getAttribute('aria-pressed'), 'false');
  assert.equal(rig.saved().session.open, true, 'Session stays open underneath');
  assert.deepEqual(rig.controls(), ['back', 'wide', 'maximize', 'close']);
  assert.equal(action(rig, 'back').getAttribute('aria-label'), 'Back to Session');
  assert.equal(rig.rail.visible, true, 'the panel stays with its pane');
  action(rig, 'back').click();
  assert.deepEqual([rig.bench.isViewVisible('session'), rig.bench.isViewVisible('changes')], [true, false], 'Back shows Session in the pane\'s place');
  assert.equal(rig.doc.activeElement, rig.bench.hostFor('session'), 'and takes the keyboard there');
  assert.equal(shown, 2);
  assert.equal(rig.rail.visible, false, 'the pane closed, and its panel with it');

  rig.icon('changes').click();
  assert.deepEqual([rig.bench.isViewVisible('session'), rig.bench.isViewVisible('changes')], [false, true], 'a view opened beside a Session that cannot stay takes its place');
  rig.icon('session').click();
  assert.deepEqual([rig.bench.isViewVisible('session'), rig.bench.isViewVisible('changes')], [true, false], 'the Session icon is Back too');

  await rig.resize(1180);
  rig.icon('project').click();
  await rig.resize(990);
  assert.deepEqual([rig.bench.isViewVisible('session'), rig.bench.isViewVisible('project'), rig.basis()], [true, true, 280], 'a compact view and Session fit from 990px');
  await rig.resize(989);
  assert.equal(rig.bench.getDrawerState().sessionMode, 'covered');
  assert.equal(shown, 3, 'a covered Session is not on screen again until it shows');
});

test('narrower than one column: Session folds and stays open; its icon opens it over the chat', async () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  const session = rig.q('#chatSessionColumn');
  rig.icon('session').click();
  await rig.resize(700);
  assert.equal(session.hidden, true, 'folded to 0px');
  assert.deepEqual([rig.bench.getDrawerState().sessionMode, rig.saved().session.open], ['folded', true]);
  await rig.resize(1600);
  assert.equal(rig.bench.isViewVisible('session'), true, 'room again: it comes back');
  rig.icon('session').click();
  await rig.resize(600);
  rig.icon('session').focus();
  rig.icon('session').click();
  assert.deepEqual([session.hidden, session.dataset.overlay, session.style.inlineSize], [false, 'true', '280px'], 'over the chat, as the panel does today');
  assert.equal(rig.bench.isViewVisible('session'), true);
  rig.bench.hostFor('session').focus();
  key(rig, 'Escape');
  assert.equal(rig.bench.getDrawerState().sessionOpen, false, 'Escape closes it');
  assert.equal(rig.doc.activeElement, rig.icon('session'), 'focus goes back to the icon that opened it');
  rig.icon('session').click();
  rig.icon('changes').click();
  assert.deepEqual([session.hidden, rig.q('.chat-right-drawer').dataset.overlay], [true, 'true'], 'one panel over the chat at a time');
  rig.q('#chatPane0').dispatchEvent(new rig.win.MouseEvent('pointerdown', { bubbles: true }));
  assert.equal(rig.bench.getDrawerState().open, false, 'a pointer down outside closes it');
});

test('Close hides any detail pane; only Browser, File and Activity lose their icon with it', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  rig.icon('session').click();
  for (const id of ['artifacts', 'changes', 'project', 'runs', 'terminal', 'live-view']) {
    rig.icon(id).click();
    assert.equal(rig.bench.isViewVisible(id), true, id);
    assert.match(action(rig, 'close').getAttribute('aria-label'), /^Close /, id);
    action(rig, 'close').click();
    assert.equal(rig.q('.chat-right-drawer').hidden, true, `${id}: Close hides the pane`);
    assert.ok(rig.icon(id), `${id}: its icon stays`);
    assert.equal(rig.doc.activeElement, rig.icon(id), `${id}: the keyboard goes to its icon`);
    assert.equal(rig.bench.isViewVisible('session'), true, 'Session is its own column');
  }
  assert.equal(rig.q('.chat-right-drawer [data-drawer-action="collapse"]'), null, 'Collapse is gone');
  for (const [mode, id] of [['browser', 'browser'], ['file_preview', 'preview']]) {
    rig.rail.open(mode);
    assert.equal(rig.bench.isViewVisible(id), true, id);
    action(rig, 'close').click();
    assert.equal(rig.icon(id), null, `${id}: Close removes the icon`);
    assert.equal(rig.q('.chat-right-drawer').hidden, true);
  }
});

test('Maximize lays the pane over the chat and Session until Restore, Escape, Close or another chat; nothing is stored', async () => {
  const room = { width: 1600, centreLeft: 240 };
  const rig = setup(room);
  rig.bench.mount();
  const drawer = rig.q('.chat-right-drawer');
  const centre = rig.q('.chat-workbench-centre');
  rig.icon('session').click();
  rig.icon('changes').click();
  const maximized = () => rig.bench.getDrawerState().maximized;
  action(rig, 'maximize').focus();
  action(rig, 'maximize').click();
  assert.equal(maximized(), true);
  assert.equal(drawer.dataset.maximized, 'true');
  assert.equal(drawer.style.getPropertyValue('--chat-detail-start'), '240px', 'from the chat\'s start edge: Chats stays');
  room.centreLeft = 32;
  rig.bench.toggle('chats');
  assert.equal(drawer.style.getPropertyValue('--chat-detail-start'), '32px', 'Chats folded: the pane starts where the chat now does');
  room.centreLeft = 240;
  rig.bench.toggle('chats');
  assert.equal(drawer.style.getPropertyValue('--chat-detail-start'), '240px');
  const spacer = rig.q('.chat-right-drawer-spacer');
  assert.ok(spacer && spacer.nextSibling === drawer && spacer.style.flex === '0 0 480px', 'a spacer keeps the pane\'s place in the row');
  assert.equal(rig.q('.chat-workbench-split').getBoundingClientRect().width, 1600 - 38 - 480 - 280, 'nothing underneath is laid out again');
  assert.deepEqual([centre.hasAttribute('inert'), rig.q('#chatSessionColumn').hasAttribute('inert')], [true, true], 'what it covers takes no input');
  assert.equal(rig.bench.isViewVisible('session'), false, 'a covered Session is not on screen');
  assert.equal(rig.q('.chat-right-sash'), null, 'no sash while maximized');
  assert.deepEqual(rig.controls(), ['maximize', 'close']);
  assert.deepEqual([action(rig, 'maximize').getAttribute('aria-label'), action(rig, 'maximize').getAttribute('aria-pressed')], ['Restore', 'true']);
  assert.equal(rig.doc.activeElement, action(rig, 'maximize'), 'the button keeps the keyboard across its repaint');
  assert.equal(rig.rail.visible, true, 'the panel is untouched');
  assert.equal(JSON.stringify(rig.saved()).includes('maximized'), false, 'Maximize is not stored');

  action(rig, 'maximize').click();
  assert.equal(maximized(), false, 'the same button restores');
  assert.deepEqual([drawer.dataset.maximized, rig.q('.chat-right-drawer-spacer'), centre.hasAttribute('inert')], [undefined, null, false]);
  assert.equal(action(rig, 'maximize').getAttribute('aria-label'), 'Maximize');
  assert.ok(rig.q('.chat-right-sash'), 'the sash is back');
  assert.equal(rig.bench.isViewVisible('session'), true);

  action(rig, 'maximize').click();
  rig.bench.hostFor('changes').focus();
  key(rig, 'Escape');
  assert.equal(maximized(), false, 'Escape with the focus in the pane restores');
  assert.equal(rig.bench.isViewVisible('changes'), true, 'and closes nothing');

  action(rig, 'maximize').click();
  rig.q('[data-chat-node="chatInput"]').focus();
  key(rig, 'Escape');
  assert.equal(maximized(), true, 'Escape elsewhere does not');
  assert.equal(rig.bench.restoreDetail(), true, 'another chat: the pane goes back to its column');
  assert.equal(maximized(), false);
  assert.equal(rig.bench.restoreDetail(), false);

  action(rig, 'maximize').click();
  action(rig, 'close').click();
  assert.deepEqual([maximized(), centre.hasAttribute('inert'), rig.q('.chat-right-drawer-spacer')], [false, false, null], 'Close ends it');
  rig.icon('changes').click();
  assert.equal(maximized(), false, 'and it does not come back maximized');

  action(rig, 'maximize').click();
  await rig.resize(700);
  assert.deepEqual([maximized(), centre.hasAttribute('inert')], [false, false], 'a pane that is no longer docked is not maximized');
  rig.bench.unmount();
  assert.equal(rig.q('#chatSessionColumn'), null, 'the Session column leaves with the room');
});

test('a maximized pane says when Jenny is waiting, with Back to chat; nothing moves on its own', async () => {
  let waiting = false;
  const rig = setup({ width: 1600, isWaiting: () => waiting });
  rig.bench.mount();
  rig.icon('changes').click();
  const notice = () => rig.q('.chat-right-drawer .chat-right-drawer-waiting');
  waiting = true;
  await rig.resize(1600);
  assert.equal(notice(), null, 'a docked pane covers nothing: no notice');
  waiting = false;
  action(rig, 'maximize').click();
  assert.equal(notice(), null);
  waiting = true;
  await rig.resize(1600); // the dock's signal ends in a render
  assert.equal(notice().textContent, 'Jenny is waiting for you');
  assert.equal(notice().getAttribute('role'), 'status');
  assert.deepEqual(rig.controls(), ['back-to-chat', 'maximize', 'close']);
  assert.equal(action(rig, 'back-to-chat').textContent, 'Back to chat');
  assert.equal(rig.bench.getDrawerState().maximized, true, 'the pane stays where it is until asked');
  action(rig, 'back-to-chat').click();
  assert.equal(rig.bench.getDrawerState().maximized, false);
  assert.equal(rig.bench.isViewVisible('changes'), true, 'the pane is docked again, still open');
  assert.equal(rig.doc.activeElement, rig.q('[data-chat-node="chatInput"]'), 'the keyboard is in the message box');
  assert.equal(notice(), null);
});

test('Ctrl+Alt+B hides Session and the detail pane together and brings back what was open', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  const visible = () => [rig.bench.isViewVisible('session'), rig.bench.isViewVisible('project')];
  rig.bench.toggle('right');
  assert.deepEqual(visible(), [true, false], 'a fresh room opens Session');
  rig.icon('project').click();
  rig.bench.hostFor('session').focus();
  rig.bench.toggle('right');
  assert.deepEqual(visible(), [false, false]);
  assert.equal(rig.doc.activeElement, rig.q('[data-chat-node="chatInput"]'), 'closing from inside moves the keyboard to the message box');
  rig.bench.toggle('right');
  assert.deepEqual(visible(), [true, true], 'both come back');
  rig.icon('session').click();
  rig.bench.toggle('right');
  rig.bench.toggle('right');
  assert.deepEqual(visible(), [false, true], 'only the pane was open: only the pane comes back');
});
