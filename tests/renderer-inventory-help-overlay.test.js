const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createHelpOverlay } = require('../renderer/inventory/help-overlay');

function buildOverlay(body) {
  const dom = new JSDOM('<!DOCTYPE html><html><body>'
    + (body || '<button id="trigger" type="button">Open</button>')
    + '</body></html>');
  const overlay = createHelpOverlay({ document: dom.window.document, hostId: 'test-overlay' });
  return { dom, overlay };
}

test('opens and exposes dialog with proper ARIA scaffolding (E7)', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({
    title: 'Test Help',
    titleId: 'testHelpTitle',
    bodyHtml: '<p class="overlay-body-marker">body content</p>',
    closeLabel: 'Close',
  });

  const host = dom.window.document.getElementById('test-overlay');
  assert.ok(host, 'host element should be appended to body');
  assert.equal(host.hidden, false, 'host should be visible after open');
  const dialog = host.querySelector('.inv-help-overlay-dialog');
  assert.ok(dialog, 'dialog element should be rendered');
  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  assert.equal(dialog.getAttribute('aria-labelledby'), 'testHelpTitle');
  const title = host.querySelector('#testHelpTitle');
  assert.ok(title);
  assert.equal(title.textContent, 'Test Help');
  assert.ok(host.querySelector('.overlay-body-marker'), 'body content rendered');
  assert.equal(overlay.isOpen(), true);
});

test('Esc keydown closes the overlay and restores focus (E7)', () => {
  const { dom, overlay } = buildOverlay();
  const trigger = dom.window.document.getElementById('trigger');
  trigger.focus();
  assert.equal(dom.window.document.activeElement, trigger);

  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });
  assert.equal(overlay.isOpen(), true);

  const escEvent = new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  dom.window.document.dispatchEvent(escEvent);

  assert.equal(overlay.isOpen(), false, 'Esc should close the overlay');
  assert.equal(dom.window.document.activeElement, trigger, 'focus should return to the original trigger');
});

// A press is a mousedown then a mouseup, each on its own element.
function press(dom, down, up, button = 0) {
  down.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button }));
  (up || down).dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true, cancelable: true, button }));
}

test('a primary press that starts and ends on the scrim closes the overlay (E7)', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });

  const host = dom.window.document.getElementById('test-overlay');
  host.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
  assert.equal(overlay.isOpen(), true, 'the mousedown alone does not close');
  host.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true }));
  assert.equal(overlay.isOpen(), false);
});

test('a press that starts or ends inside the dialog, or uses another button, leaves the overlay open', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });
  const host = dom.window.document.getElementById('test-overlay');
  const dialog = host.querySelector('.inv-help-overlay-dialog');
  press(dom, dialog, host);
  assert.equal(overlay.isOpen(), true, 'a selection drag that ends on the scrim');
  press(dom, host, dialog);
  assert.equal(overlay.isOpen(), true, 'a press that starts on the scrim and ends inside');
  press(dom, host, host, 2);
  assert.equal(overlay.isOpen(), true, 'the right button');
  host.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true }));
  assert.equal(overlay.isOpen(), true, 'a mouseup with no mousedown on the scrim');
  press(dom, host, host);
  assert.equal(overlay.isOpen(), false, 'a clean primary press still closes');
});

test('a pending scrim press does not survive a close and reopen', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });
  let host = dom.window.document.getElementById('test-overlay');
  host.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
  overlay.close();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });
  host = dom.window.document.getElementById('test-overlay');
  host.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true }));
  assert.equal(overlay.isOpen(), true);
});

test('open() appends the host to the body again so the last opened overlay is last', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });
  overlay.close();
  const other = doc.createElement('div');
  other.id = 'other-overlay';
  doc.body.appendChild(other);
  assert.notEqual(doc.body.lastElementChild, doc.getElementById('test-overlay'));
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });
  assert.equal(doc.body.lastElementChild, doc.getElementById('test-overlay'));
  doc.body.appendChild(other);
  overlay.open({ title: 'Again', bodyHtml: '<p>body</p>' });
  assert.equal(doc.body.lastElementChild, doc.getElementById('test-overlay'), 'also on an idempotent reopen');
  assert.equal(doc.querySelectorAll('#test-overlay').length, 1);
});

test('clicking the close button closes the overlay (E7)', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', closeLabel: 'Close shortcuts' });

  const host = dom.window.document.getElementById('test-overlay');
  const closeBtn = host.querySelector('[data-help-overlay-close]');
  assert.ok(closeBtn);
  assert.equal(closeBtn.getAttribute('aria-label'), 'Close shortcuts');
  assert.equal(closeBtn.getAttribute('title'), 'Close shortcuts');

  closeBtn.click();
  assert.equal(overlay.isOpen(), false);
});

test('focus traps inside the dialog on open (E7)', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });
  const host = dom.window.document.getElementById('test-overlay');
  const closeBtn = host.querySelector('[data-help-overlay-close]');
  assert.equal(dom.window.document.activeElement, closeBtn, 'close button should receive focus on open');
});

test('destroy removes the host element from the DOM (E7)', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });
  overlay.destroy();
  assert.equal(dom.window.document.getElementById('test-overlay'), null);
  assert.equal(overlay.isOpen(), false);
});

test('onClose callback fires when overlay closes (E7)', () => {
  const { overlay } = buildOverlay();
  let closeCount = 0;
  overlay.open({
    title: 'Help',
    bodyHtml: '<p>body</p>',
    onClose: () => { closeCount += 1; },
  });
  overlay.close();
  assert.equal(closeCount, 1);
  // Second close is a no-op (already closed).
  overlay.close();
  assert.equal(closeCount, 1);
});

test('headerHtml, size, initialFocusSelector and onRender extend the dialog (wide variant)', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  const rendered = [];
  overlay.open({
    title: 'Wide',
    titleId: 'wideTitle',
    headerHtml: '<input id="extraField" type="text" aria-label="Extra">',
    size: 'wide',
    initialFocusSelector: '#extraField',
    bodyHtml: '<p>body</p>',
    onRender: (dialog) => { rendered.push(dialog); },
  });
  const dialog = doc.querySelector('.inv-help-overlay-dialog');
  assert.ok(dialog.classList.contains('inv-help-overlay-dialog--wide'));
  const header = dialog.querySelector('.inv-help-overlay-header');
  const children = Array.from(header.children);
  assert.deepEqual(children.map((el) => el.className), [
    'inv-help-overlay-title',
    'inv-help-overlay-header-extra',
    'inv-help-overlay-close',
  ]);
  assert.ok(children[1].querySelector('#extraField'));
  assert.equal(doc.activeElement, doc.getElementById('extraField'));
  assert.deepEqual(rendered, [dialog], 'onRender is called once with the dialog');
});

test('an unmatched initialFocusSelector falls back to the close button and a throwing onRender is swallowed', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({
    title: 'Help',
    bodyHtml: '<p>body</p>',
    size: 'huge',
    initialFocusSelector: '#nope',
    onRender: () => { throw new Error('boom'); },
  });
  const doc = dom.window.document;
  assert.equal(overlay.isOpen(), true);
  assert.equal(doc.activeElement, doc.querySelector('[data-help-overlay-close]'));
  assert.equal(doc.querySelector('.inv-help-overlay-dialog--wide'), null, 'unknown sizes are ignored');
  assert.equal(doc.querySelector('.inv-help-overlay-header-extra'), null, 'no header extra without headerHtml');
});

test('open() with only title and bodyHtml behaves as before the extensions', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({ title: 'Plain', bodyHtml: '<p>body</p>' });
  const doc = dom.window.document;
  assert.equal(doc.querySelector('.inv-help-overlay-dialog').className, 'inv-help-overlay-dialog');
  assert.equal(doc.activeElement, doc.querySelector('[data-help-overlay-close]'));
  assert.equal(doc.querySelector('.inv-help-overlay-header').children.length, 2);
});

test('subtitle is drawn escaped under the title and described by aria-describedby', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({ title: 'Sub', titleId: 'subTitle', subtitle: '<b>quiet</b> words', bodyHtml: '<p>body</p>' });
  const doc = dom.window.document;
  const dialog = doc.querySelector('.inv-help-overlay-dialog');
  const subtitle = dialog.querySelector('.inv-help-overlay-subtitle');
  assert.equal(subtitle.tagName, 'P');
  assert.equal(subtitle.textContent, '<b>quiet</b> words');
  assert.equal(dialog.querySelector('.inv-help-overlay-subtitle b'), null);
  assert.equal(dialog.getAttribute('aria-describedby'), subtitle.id);
  assert.ok(dialog.querySelector('.inv-help-overlay-header').contains(subtitle));
  assert.equal(dialog.querySelector('#subTitle').textContent, 'Sub');
  overlay.close();
  overlay.open({ title: 'Plain', bodyHtml: '<p>body</p>' });
  assert.equal(doc.querySelector('.inv-help-overlay-subtitle'), null);
  assert.equal(doc.querySelector('.inv-help-overlay-dialog').hasAttribute('aria-describedby'), false);
});

test('inertTargets are inert while open on the local path and restored on close', () => {
  const { dom, overlay } = buildOverlay('<div id="shell"><button id="trigger" type="button">Open</button></div><div id="side" inert></div>');
  const doc = dom.window.document;
  const shell = doc.getElementById('shell');
  const side = doc.getElementById('side');
  const trigger = doc.getElementById('trigger');
  trigger.focus();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', inertTargets: () => [shell, side, null] });
  assert.equal(shell.hasAttribute('inert'), true);
  assert.equal(side.hasAttribute('inert'), true);
  overlay.close();
  assert.equal(shell.hasAttribute('inert'), false);
  assert.equal(side.hasAttribute('inert'), true, 'a target that was inert before stays inert');
  assert.equal(doc.activeElement, trigger, 'focus returns once the opener is no longer inert');
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', inertTargets: shell });
  assert.equal(shell.hasAttribute('inert'), true);
  overlay.close();
  assert.equal(shell.hasAttribute('inert'), false);
});

test('inertTargets and fallbackFocusTo are forwarded to an overlay manager', () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="shell"></div><h2 id="fb" tabindex="-1">x</h2></body></html>');
  const doc = dom.window.document;
  const entries = [];
  const manager = {
    open: (entry) => { entries.push(entry); return true; },
    close: () => true,
  };
  const overlay = createHelpOverlay({ document: doc, hostId: 'mgr-overlay', overlayManager: manager });
  const shell = doc.getElementById('shell');
  const fallback = doc.getElementById('fb');
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', inertTargets: [shell], fallbackFocusTo: fallback });
  assert.deepEqual(entries[0].inertTargets, [shell]);
  assert.equal(entries[0].fallbackFocusTo, fallback);
  assert.equal(shell.hasAttribute('inert'), false, 'the manager owns inert on the managed path');
  entries[0].onRequestClose('escape');
  assert.equal(overlay.isOpen(), false);
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>' });
  assert.equal(entries[1].inertTargets, undefined);
  assert.equal(entries[1].fallbackFocusTo, undefined);
});

test('fallbackFocusTo takes focus on the local path when the opener is gone', () => {
  const { dom, overlay } = buildOverlay('<button id="trigger" type="button">Open</button><h2 id="fb" tabindex="-1">x</h2>');
  const doc = dom.window.document;
  doc.getElementById('trigger').focus();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', fallbackFocusTo: doc.getElementById('fb') });
  doc.getElementById('trigger').remove();
  overlay.close();
  assert.equal(doc.activeElement, doc.getElementById('fb'));
});

test('beforeClose can keep the overlay open on Escape, an outside press and the close button, never on close() or destroy()', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  const reasons = [];
  let allow = false;
  const config = { title: 'Help', bodyHtml: '<p>body</p>', beforeClose: (reason) => { reasons.push(reason); return allow; } };
  overlay.open(config);
  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(overlay.isOpen(), true);
  const host = doc.getElementById('test-overlay');
  press(dom, host, host);
  assert.equal(overlay.isOpen(), true);
  doc.querySelector('[data-help-overlay-close]').click();
  assert.equal(overlay.isOpen(), true, 'the close button asks too');
  assert.deepEqual(reasons, ['escape', 'outside', 'close']);
  allow = true;
  press(dom, host, host);
  assert.equal(overlay.isOpen(), false);
  allow = false;
  overlay.open(config);
  overlay.close();
  assert.equal(overlay.isOpen(), false);
  overlay.open(config);
  overlay.destroy();
  assert.equal(overlay.isOpen(), false);
  assert.deepEqual(reasons, ['escape', 'outside', 'close', 'outside'], 'close() and destroy() never consult it');
});

test('the close button closes when beforeClose allows it or throws', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', beforeClose: () => true });
  doc.querySelector('[data-help-overlay-close]').click();
  assert.equal(overlay.isOpen(), false);
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', beforeClose: () => { throw new Error('boom'); } });
  doc.querySelector('[data-help-overlay-close]').click();
  assert.equal(overlay.isOpen(), false, 'a throwing beforeClose closes, as Escape does');
});

test("initialFocus: 'dialog' puts focus on the dialog container, on the local path and under a manager", () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', initialFocus: 'dialog' });
  assert.equal(doc.activeElement, doc.querySelector('[role="dialog"]'));
  overlay.close();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', initialFocus: 'close' });
  assert.equal(doc.activeElement, doc.querySelector('[data-help-overlay-close]'), 'any other value is the default');
  overlay.close();

  const mgrDom = new JSDOM('<!DOCTYPE html><html><body><button id="trigger" type="button">Open</button></body></html>');
  const manager = { open: () => true, close: () => true };
  const managed = createHelpOverlay({ document: mgrDom.window.document, hostId: 'mgr-overlay', overlayManager: manager });
  managed.open({ title: 'Help', bodyHtml: '<p>body</p>', initialFocus: 'dialog' });
  assert.equal(mgrDom.window.document.activeElement, mgrDom.window.document.querySelector('[role="dialog"]'));
});

test("initialFocus: 'dialog' wins over initialFocusSelector; Shift+Tab from the dialog wraps to the last control locally", () => {
  // jsdom has no layout (offsetParent is null), so the close button is the only control the local trap sees.
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  overlay.open({ title: 'Help', bodyHtml: '<button id="inner" type="button">x</button>', initialFocus: 'dialog', initialFocusSelector: '#inner' });
  const dialog = doc.querySelector('[role="dialog"]');
  assert.equal(doc.activeElement, dialog);
  const event = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
  doc.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(doc.activeElement, doc.querySelector('[data-help-overlay-close]'));
});

test('the close button draws an SVG mark, not a typed times sign, and keeps its name', () => {
  const { dom, overlay } = buildOverlay();
  overlay.open({ title: 'Help', bodyHtml: '<p>body</p>', closeLabel: 'Close help' });
  const button = dom.window.document.querySelector('[data-help-overlay-close]');
  assert.equal(button.textContent.trim(), '', 'no typed glyph');
  assert.equal(button.getAttribute('title'), 'Close help');
  assert.equal(button.getAttribute('aria-label'), 'Close help');
  const svg = button.querySelector('svg');
  assert.ok(svg);
  assert.equal(svg.getAttribute('viewBox'), '0 0 16 16');
  assert.equal(svg.getAttribute('width'), '14');
  assert.equal(svg.getAttribute('aria-hidden'), 'true');
  assert.equal(svg.getAttribute('fill'), 'none');
  assert.equal(svg.getAttribute('stroke'), 'currentColor');
  assert.equal(svg.getAttribute('stroke-width'), '1.5');
  assert.equal(svg.getAttribute('stroke-linecap'), 'round');
  const paths = svg.querySelectorAll('path');
  assert.equal(paths.length, 1);
  assert.equal(paths[0].getAttribute('d'), 'M3.5 3.5l9 9m0-9l-9 9');
});

const SWITCHER = () => ({
  label: 'Show',
  options: [{ value: 'instructions', label: 'Instructions' }, { value: 'memory', label: 'Memory' }],
  value: 'instructions',
});
const radios = (doc) => Array.from(doc.querySelectorAll('.inv-help-overlay-switcher [role="radio"]'));
const checkedValue = (doc) => (radios(doc).find((el) => el.getAttribute('aria-checked') === 'true') || {}).textContent;

test('a switcher is drawn in the header before the heading, the title stays for screen readers', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  overlay.open({ title: 'Chat dialogs', titleId: 'swTitle', subtitle: 'This chat', bodyHtml: '<p>b</p>', switcher: SWITCHER() });
  const header = doc.querySelector('.inv-help-overlay-header');
  assert.ok(header.classList.contains('inv-help-overlay-header--switcher'));
  const wrap = header.querySelector('.inv-help-overlay-switcher');
  assert.ok(wrap);
  assert.equal(wrap.nextElementSibling, header.querySelector('.inv-help-overlay-heading'), 'switcher comes before the heading block');
  const group = wrap.querySelector('[role="radiogroup"]');
  assert.equal(group.getAttribute('aria-label'), 'Show');
  assert.ok(group.classList.contains('inv-segmented--compact'));
  assert.deepEqual(radios(doc).map((el) => el.textContent), ['Instructions', 'Memory']);
  assert.equal(checkedValue(doc), 'Instructions');
  const title = doc.getElementById('swTitle');
  assert.equal(title.textContent, 'Chat dialogs');
  assert.ok(title.classList.contains('sr-only'), 'visually hidden with the app pattern');
  assert.equal(doc.querySelector('[role="dialog"]').getAttribute('aria-labelledby'), 'swTitle');
  assert.equal(doc.querySelector('.inv-help-overlay-subtitle').textContent, 'This chat');
});

test('without a switcher, or with fewer than two options, the header is as before', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  for (const switcher of [undefined, { label: 'Show', options: [{ value: 'a', label: 'A' }], value: 'a' }]) {
    overlay.open({ title: 'Help', bodyHtml: '<p>b</p>', switcher });
    assert.equal(doc.querySelector('.inv-help-overlay-switcher'), null);
    assert.equal(doc.querySelector('.inv-help-overlay-header--switcher'), null);
    assert.equal(doc.querySelector('.inv-help-overlay-title').classList.contains('sr-only'), false);
    overlay.close();
  }
});

test('choosing another option calls onChange once and leaves the shown selection on the old value', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  const seen = [];
  overlay.open({ title: 'T', bodyHtml: '<p>b</p>', switcher: { ...SWITCHER(), onChange: (value) => seen.push(value) } });
  radios(doc)[0].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(seen, [], 'the current option is not a choice');
  radios(doc)[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(seen, ['memory']);
  assert.equal(checkedValue(doc), 'Instructions', 'the caller did not act, so the old value shows');
  assert.equal(radios(doc)[0].getAttribute('tabindex'), '0');
  assert.equal(overlay.isOpen(), true);
});

test('an arrow key in the switcher counts as choosing once, and focus stays on the shown option', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  const seen = [];
  overlay.open({ title: 'T', bodyHtml: '<p>b</p>', switcher: { ...SWITCHER(), onChange: (value) => seen.push(value) } });
  radios(doc)[0].focus();
  radios(doc)[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.deepEqual(seen, ['memory']);
  assert.equal(checkedValue(doc), 'Instructions');
  assert.equal(doc.activeElement, radios(doc)[0]);
});

test('when the caller closes the overlay from onChange nothing is put back and nothing throws', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  overlay.open({ title: 'T', bodyHtml: '<p>b</p>', switcher: { ...SWITCHER(), onChange: () => overlay.close() } });
  radios(doc)[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(overlay.isOpen(), false);
});

test("initialFocus: 'switcher' focuses the selected option; instant adds the host class and a reopen drops it", () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  overlay.open({ title: 'T', bodyHtml: '<p>b</p>', switcher: { ...SWITCHER(), value: 'memory' }, initialFocus: 'switcher', instant: true });
  assert.equal(doc.activeElement, radios(doc)[1]);
  const host = doc.getElementById('test-overlay');
  assert.ok(host.classList.contains('inv-help-overlay-host--instant'));
  overlay.open({ title: 'T', bodyHtml: '<p>b</p>' });
  assert.equal(host.classList.contains('inv-help-overlay-host--instant'), false);
  assert.equal(doc.activeElement, doc.querySelector('[data-help-overlay-close]'), "'switcher' without a switcher falls back");
  overlay.open({ title: 'T', bodyHtml: '<p>b</p>', switcher: SWITCHER(), initialFocus: 'switcher' });
  assert.equal(doc.activeElement, radios(doc)[0]);
});

test('the switcher listens only while open: a second open does not double the call', () => {
  const { dom, overlay } = buildOverlay();
  const doc = dom.window.document;
  const seen = [];
  const switcher = { ...SWITCHER(), onChange: (value) => seen.push(value) };
  overlay.open({ title: 'T', bodyHtml: '<p>b</p>', switcher });
  overlay.open({ title: 'T', bodyHtml: '<p>b</p>', switcher });
  radios(doc)[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(seen, ['memory']);
});
