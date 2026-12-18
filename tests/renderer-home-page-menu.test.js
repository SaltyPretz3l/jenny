/* Home hero page menu: the [⋯] trigger + popover that absorbed the strip's
 * focus/edit toggles. Split from renderer-dashboard-widgets.test.js to keep
 * that file under the 600-line test ratchet.
 *
 * What these tests pin:
 *  - The repainted chrome carries NO page controls and NO Home ask composer;
 *    the page menu mounts directly in #homeInfoStrip as a built-once flex
 *    sibling of .home-info-strip__chrome, surviving the 30s clock repaint.
 *  - Menu items keep the exact datasets the manager's strip delegation
 *    handles, and selecting one closes the menu.
 *  - The trigger stays lit (modifier class) while either mode is on, and a
 *    reopen rebuilds rows with fresh pressed state.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const widgetsCore = require('../renderer/features/renderer-dashboard-widgets-core.js');
const pageMenuModule = require('../renderer/features/renderer-dashboard-page-menu.js');
const inventoryActionButton = require('../renderer/inventory/action-button.js');
const inventoryPopover = require('../renderer/inventory/popover.js');

function mountMenu(t) {
  const dom = new JSDOM('<main><div id="homeInfoStrip" hidden></div></main>');
  const documentRef = dom.window.document;
  const infoStrip = documentRef.getElementById('homeInfoStrip');
  const renderer = widgetsCore.createInfoStripRenderer({
    nowProvider: () => new Date(2026, 5, 11, 8, 5),
  });
  const state = { homeConfig: { focusMode: false }, ui: { dashboardEditMode: false } };
  const repaint = () => renderer.render(infoStrip, { state });
  repaint();
  const controller = pageMenuModule.createPageMenuController({
    documentRef,
    getState: () => state,
    inventory: { popover: inventoryPopover },
    actionButton: inventoryActionButton,
  });
  t.after(() => controller.dispose());
  const click = (el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  return { documentRef, infoStrip, state, controller, click, repaint };
}

test('page menu: focus/edit controls fold into one trigger with labeled pressed rows', (t) => {
  const { documentRef, infoStrip, state, controller, click } = mountMenu(t);

  assert.equal(infoStrip.querySelector('.home-info-strip__chrome [data-dashboard-focus-toggle]'), null);
  assert.equal(infoStrip.querySelector('.home-info-strip__chrome [data-dashboard-edit-toggle]'), null);
  assert.equal(infoStrip.querySelector('.home-info-strip__ask'), null, 'Home composer is removed');
  assert.equal(documentRef.getElementById('homeAskPill'), null, 'Home ask input is removed');

  const trigger = controller.ensure(infoStrip);
  assert.ok(trigger, 'the controller mounts its trigger into the info strip');
  assert.equal(trigger.getAttribute('aria-label'), 'Page options');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.textContent.trim(), '', 'the trigger is icon-only');
  assert.ok(trigger.querySelector('.home-info-strip__action-icon svg'));

  click(trigger);
  const popover = documentRef.getElementById('homePageMenuPopover');
  assert.equal(popover.hidden, false);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');

  const focus = popover.querySelector('[data-dashboard-focus-toggle]');
  const edit = popover.querySelector('[data-dashboard-edit-toggle]');
  assert.ok(focus && edit, 'the items keep the datasets the manager delegation handles');
  assert.equal(focus.getAttribute('aria-pressed'), 'false');
  assert.match(focus.textContent, /Focus mode/);
  assert.match(focus.getAttribute('title'), /Ctrl\+Shift\+F/);
  assert.match(edit.textContent, /Edit layout/);
  assert.equal(focus.querySelector('.home-page-menu__item-check'), null, 'no check while off');

  // Selecting an item closes the menu (the manager owns the actual flip).
  click(focus);
  assert.equal(popover.hidden, true);

  // Active modes: the trigger stays lit and a reopened menu shows fresh state.
  state.homeConfig.focusMode = true;
  state.ui.dashboardEditMode = true;
  controller.sync();
  assert.ok(trigger.classList.contains('home-page-menu__trigger--active'));
  click(trigger);
  assert.equal(popover.querySelectorAll('.home-page-menu__item-check').length, 2);
  assert.equal(
    popover.querySelector('[data-dashboard-focus-toggle]').getAttribute('aria-pressed'),
    'true'
  );
  assert.match(
    popover.querySelector('[data-dashboard-edit-toggle]').getAttribute('title'),
    /Finish editing/
  );
});

test('page menu: ensure is idempotent, survives chrome repaint, and dispose detaches the trigger', (t) => {
  const { documentRef, infoStrip, controller, click, repaint } = mountMenu(t);
  const trigger = controller.ensure(infoStrip);
  assert.equal(controller.ensure(infoStrip), trigger, 'repeat ensure reuses the mounted trigger');
  assert.equal(infoStrip.querySelectorAll('.home-page-menu').length, 1);
  assert.deepEqual(
    [...infoStrip.children].map((child) => child.className),
    ['home-info-strip__chrome', 'home-page-menu']
  );
  assert.equal(infoStrip.querySelector('.home-info-strip__chrome').contains(trigger), false);

  click(trigger);
  const popover = documentRef.getElementById('homePageMenuPopover');
  assert.equal(controller.isOpen(), true);
  // The 30s chrome repaint leaves the built-once menu (and its open state) alone.
  repaint();
  assert.equal(documentRef.getElementById('homePageMenuTrigger'), trigger);
  assert.equal(documentRef.getElementById('homePageMenuPopover'), popover);
  assert.equal(popover.hidden, false, 'a repaint does not slam the menu shut');

  controller.dispose();
  assert.equal(infoStrip.querySelector('.home-page-menu'), null,
    'dispose removes the controller-owned trigger and popover host');
  click(trigger);
  assert.equal(trigger.isConnected, false, 'the detached trigger cannot affect the document');
  assert.equal(documentRef.getElementById('homePageMenuPopover'), null);
  assert.equal(controller.ensure(infoStrip), null, 'a disposed controller refuses to remount');
});

test('page menu: same-document rebootstrap replaces the disposed controller host', (t) => {
  const { documentRef, infoStrip, state, controller } = mountMenu(t);
  controller.ensure(infoStrip);
  controller.dispose();

  const replacement = pageMenuModule.createPageMenuController({
    documentRef,
    getState: () => state,
    inventory: { popover: inventoryPopover },
    actionButton: inventoryActionButton,
  });
  t.after(() => replacement.dispose());
  const trigger = replacement.ensure(infoStrip);

  assert.equal(infoStrip.querySelectorAll('.home-page-menu').length, 1);
  assert.equal(infoStrip.querySelectorAll('#homePageMenuTrigger').length, 1);
  assert.equal(infoStrip.querySelectorAll('#homePageMenuPopover').length, 1);
  assert.equal(trigger, infoStrip.querySelector('#homePageMenuTrigger'));
});
