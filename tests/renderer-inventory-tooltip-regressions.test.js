const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const Tooltip = require('../renderer/inventory/tooltip');
const { waitForUiState } = require('./helpers/wait-for-ui-state');

test('refresh migrates a changed title and updates and repositions the visible tooltip', (t) => {
  const dom = new JSDOM('<button id="anchor" data-tooltip="Old">Go</button>');
  const { document } = dom.window;
  const anchor = document.getElementById('anchor');
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  let top = 100;
  anchor.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 100, width: 20, height: 20 });
  Tooltip.show(anchor, 'Old');
  const tooltip = document.querySelector('[role="tooltip"]');
  assert.equal(tooltip.classList.contains('inv-tooltip--below'), false);

  anchor.setAttribute('title', 'New');
  top = 0;
  Tooltip.refresh(anchor);

  assert.equal(anchor.hasAttribute('title'), false);
  assert.equal(anchor.getAttribute('data-tooltip'), 'New');
  assert.equal(tooltip.textContent, 'New');
  assert.equal(tooltip.getAttribute('aria-hidden'), 'false');
  assert.equal(tooltip.classList.contains('inv-tooltip--below'), true);
});

test('a label changed while the focus show timer runs is what the tooltip shows', async (t) => {
  // Gate F23: a keyboard view pick hides the menu, focus returns to the toggle
  // (focusin arms the 400 ms show with the old title), then the re-render
  // changes the title before the timer fires.
  const dom = new JSDOM('<button id="anchor" title="Transcript view: Answers">View</button>');
  const { document } = dom.window;
  const anchor = document.getElementById('anchor');
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);
  const matches = anchor.matches.bind(anchor);
  anchor.matches = (selector) => (selector === ':focus-visible' ? true : matches(selector));
  anchor.focus();
  anchor.setAttribute('title', 'Transcript view: Thinking');
  Tooltip.refresh(anchor);
  assert.equal(tooltipVisible(document), false, 'the show is still pending');
  await waitForUiState(dom.window, () => tooltipVisible(document), { timeoutMs: 2000 });
  assert.equal(document.getElementById('inv-tooltip-singleton').textContent, 'Transcript view: Thinking');
  anchor.removeAttribute('title');
  anchor.removeAttribute('data-tooltip');
  anchor.blur();
  anchor.focus();
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(tooltipVisible(document), false, 'a label removed before the timer fires shows nothing');
});

test('refresh of another anchor only migrates its title and never opens a tooltip', (t) => {
  const dom = new JSDOM('<button id="current">Current</button><button id="other" title="New" data-tooltip="Old">Other</button>');
  const { document } = dom.window;
  const current = document.getElementById('current');
  const other = document.getElementById('other');
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.show(current, 'Current');
  const tooltip = document.querySelector('[role="tooltip"]');

  Tooltip.refresh(other);

  assert.equal(other.hasAttribute('title'), false);
  assert.equal(other.getAttribute('data-tooltip'), 'New');
  assert.equal(other.hasAttribute('aria-describedby'), false);
  assert.equal(tooltip.textContent, 'Current');
  assert.equal(tooltip.getAttribute('aria-hidden'), 'false');
  Tooltip.hide();
  Tooltip.refresh(other);
  assert.equal(tooltip.getAttribute('aria-hidden'), 'true');
  assert.equal(tooltip.classList.contains('inv-tooltip--visible'), false);
});

for (const pinned of [false, true]) {
  test(`refresh hides a ${pinned ? 'pinned' : 'visible'} tooltip when its title is cleared`, (t) => {
    const dom = new JSDOM('<button id="anchor" title="Old" aria-pressed="false">Go</button>');
    const { document } = dom.window;
    const anchor = document.getElementById('anchor');
    t.after(() => {
      Tooltip.unpin();
      Tooltip.hide({ force: true });
      dom.window.close();
    });
    if (pinned) Tooltip.pin(anchor);
    else Tooltip.show(anchor, 'Old');
    const tooltip = document.querySelector('[role="tooltip"]');

    anchor.setAttribute('title', '');
    Tooltip.refresh(anchor);

    assert.equal(anchor.hasAttribute('title'), false);
    assert.equal(anchor.hasAttribute('data-tooltip'), false);
    assert.equal(tooltip.getAttribute('aria-hidden'), 'true');
    assert.equal(tooltip.classList.contains('inv-tooltip--visible'), false);
    assert.equal(anchor.hasAttribute('aria-describedby'), false);
    assert.equal(Tooltip.isPinned(), false);
    assert.equal(anchor.getAttribute('aria-pressed'), 'false');
    assert.equal(anchor.classList.contains('inv-tooltip-pinned'), false);
  });
}

test('tooltip show and hide preserve existing aria-describedby ids', () => {
  const dom = new JSDOM(
    '<span id="help">Help</span><span id="details">Details</span>'
      + '<button id="anchor" aria-describedby="help details">Go</button>',
  );
  const { document } = dom.window;
  const anchor = document.getElementById('anchor');

  Tooltip.show(anchor, 'Tip');
  const tooltip = document.querySelector('[role="tooltip"]');

  assert.equal(anchor.getAttribute('aria-describedby'), `help details ${tooltip.id}`);
  Tooltip.hide({ force: true });
  assert.equal(anchor.getAttribute('aria-describedby'), 'help details');
  dom.window.close();
});

test('tooltip migration refreshes data-tooltip when title changes', () => {
  const dom = new JSDOM('<a id="anchor" title="A">Link</a>');
  const { document, MouseEvent } = dom.window;
  const anchor = document.getElementById('anchor');
  Tooltip.initTooltipHandlers(document);

  anchor.dispatchEvent(new MouseEvent('mouseenter'));
  assert.equal(anchor.getAttribute('data-tooltip'), 'A');

  anchor.setAttribute('title', 'B');
  anchor.dispatchEvent(new MouseEvent('mouseenter'));
  assert.equal(anchor.getAttribute('data-tooltip'), 'B');
  assert.equal(anchor.hasAttribute('title'), false);
  Tooltip.hide({ force: true });
  dom.window.close();
});

test('tooltip migration treats an empty title as no tooltip', () => {
  const dom = new JSDOM('<a id="anchor" title="A">Link</a>');
  const { document, MouseEvent } = dom.window;
  const anchor = document.getElementById('anchor');
  Tooltip.initTooltipHandlers(document);

  anchor.dispatchEvent(new MouseEvent('mouseenter'));
  anchor.setAttribute('title', '');
  anchor.dispatchEvent(new MouseEvent('mouseenter'));

  assert.equal(anchor.hasAttribute('title'), false);
  assert.equal(anchor.hasAttribute('data-tooltip'), false);
  Tooltip.hide({ force: true });
  dom.window.close();
});

test('clearing a visible tooltip title hides it and cancels pending display', async (t) => {
  const dom = new JSDOM('<a id="anchor" title="Old">Link</a>');
  const { document, FocusEvent, MouseEvent } = dom.window;
  const anchor = document.getElementById('anchor');
  t.after(() => {
    Tooltip.unpin();
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);

  anchor.dispatchEvent(new MouseEvent('mouseenter'));
  await waitForUiState(dom.window, () => document.querySelector('[role="tooltip"]')?.getAttribute('aria-hidden') === 'false', {
    timeoutMs: 5000,
    message: 'the hover tooltip did not show',
  });
  const tooltip = document.querySelector('[role="tooltip"]');
  assert.equal(tooltip.textContent, 'Old');
  assert.equal(tooltip.getAttribute('aria-hidden'), 'false');

  anchor.setAttribute('title', '');
  anchor.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  anchor.dispatchEvent(new MouseEvent('mouseleave'));

  assert.equal(tooltip.getAttribute('aria-hidden'), 'true');
  assert.equal(tooltip.classList.contains('inv-tooltip--visible'), false);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(tooltip.getAttribute('aria-hidden'), 'true', 'a stale show timer must not redisplay the tooltip');
  assert.equal(tooltip.classList.contains('inv-tooltip--visible'), false);
});

test('clearing a pinned tooltip title unpins and hides it on renewed interaction', (t) => {
  const dom = new JSDOM('<a id="anchor" title="Old">Link</a>');
  const { document, FocusEvent, MouseEvent } = dom.window;
  const anchor = document.getElementById('anchor');
  t.after(() => {
    Tooltip.unpin();
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);

  Tooltip.pin(anchor);
  const tooltip = document.querySelector('[role="tooltip"]');
  assert.equal(Tooltip.isPinned(), true);
  assert.equal(tooltip.getAttribute('aria-hidden'), 'false');

  anchor.setAttribute('title', '');
  anchor.dispatchEvent(new MouseEvent('mouseenter'));
  anchor.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));

  assert.equal(Tooltip.isPinned(), false);
  assert.equal(tooltip.getAttribute('aria-hidden'), 'true');
  assert.equal(tooltip.classList.contains('inv-tooltip--visible'), false);
});

/* Gate N2 (2026-09-27): opening the collapsed composer's settings list
 * focused its first row, and the row's tooltip ("This chat is in ...")
 * covered the list's header. A suppressed container shows no delegated
 * tooltip; a show already pending when the suppression lands is dropped. */
test('an anchor inside [data-tooltip-suppressed] shows no tooltip on focus or hover; a pending show re-checks', async (t) => {
  const dom = new JSDOM('<div id="list"><button id="row" title="This chat is in jenny-ui-test">Project</button></div>'
    + '<button id="pill" title="Composer settings">Auto</button>');
  const { document, FocusEvent, MouseEvent } = dom.window;
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);
  const wait = () => new Promise((resolve) => setTimeout(resolve, 450));
  const visible = () => {
    const tooltip = document.querySelector('[role="tooltip"]');
    return Boolean(tooltip && tooltip.classList.contains('inv-tooltip--visible'));
  };

  document.getElementById('list').setAttribute('data-tooltip-suppressed', '');
  document.getElementById('row').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  document.getElementById('row').dispatchEvent(new MouseEvent('mouseenter'));
  await wait();
  assert.equal(visible(), false, 'no tooltip inside the suppressed list');

  const pill = document.getElementById('pill');
  pill.dispatchEvent(new MouseEvent('mouseenter'));
  pill.setAttribute('data-tooltip-suppressed', '');
  await wait();
  assert.equal(visible(), false, 'a show pending when the suppression lands is dropped');

  pill.removeAttribute('data-tooltip-suppressed');
  pill.dispatchEvent(new MouseEvent('mouseenter'));
  await waitForUiState(dom.window, visible, {
    timeoutMs: 5000,
    message: 'unsuppressed, the tooltip did not show again',
  });
  assert.equal(visible(), true, 'unsuppressed, the tooltip shows again');
});

test('an anchor that asks for below gets it while it fits; others stay above-first', (t) => {
  const dom = new JSDOM('<button id="below" data-tooltip-placement="below">?</button><button id="plain">Go</button>', { pretendToBeVisual: true });
  const { document } = dom.window;
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  const place = (id, top) => {
    const anchor = document.getElementById(id);
    anchor.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 100, right: 120, width: 20, height: 20 });
    Tooltip.show(anchor, 'Tip');
    const below = document.querySelector('[role="tooltip"]').classList.contains('inv-tooltip--below');
    Tooltip.hide({ force: true });
    return below;
  };
  const roomBelow = dom.window.innerHeight / 2;
  assert.equal(place('below', roomBelow), true);
  assert.equal(place('plain', roomBelow), false, 'no attribute keeps the above-first default');
  assert.equal(place('below', dom.window.innerHeight - 21), false, 'no room below falls back to above');
});

test('a tooltip that would end up under the window controls goes below its anchor', (t) => {
  const dom = new JSDOM('<div class="window-controls"></div><button id="rail">Session</button>');
  const { document } = dom.window;
  const rail = document.getElementById('rail');
  t.after(() => { Tooltip.hide({ force: true }); dom.window.close(); });
  document.querySelector('.window-controls').getBoundingClientRect = () => ({ left: 1320, right: 1455, top: 0, bottom: 40 });
  const at = (left, top) => {
    rail.getBoundingClientRect = () => ({ left, right: left + 36, top, bottom: top + 36, width: 36, height: 36 });
    Tooltip.show(rail, 'Session');
    return document.querySelector('[role="tooltip"]').classList.contains('inv-tooltip--below');
  };
  assert.equal(at(1410, 44), true);
  assert.equal(at(1410, 200), false, 'lower down it stays above');
  assert.equal(at(300, 44), false, 'clear of the controls it stays above');
});

test('a tooltip near the right window edge aligns to its anchor instead of covering what lies past it', (t) => {
  // The right drawer's Close button sits beside the drawer's scrollbar: a centred, window-clamped
  // tooltip ran over that scrollbar.
  const dom = new JSDOM('<button id="close">x</button>', { pretendToBeVisual: true });
  const { document } = dom.window;
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  const vw = dom.window.innerWidth;
  const anchor = document.getElementById('close');
  const rectAt = (left, width) => () => ({ top: 100, bottom: 124, left, right: left + width, width, height: 24 });
  anchor.getBoundingClientRect = rectAt(vw - 14 - 24, 24); // 14px of scrollbar gutter past the button
  Tooltip.show(anchor, 'Close Session');
  const tooltip = document.querySelector('[role="tooltip"]');
  tooltip.getBoundingClientRect = () => ({ width: 100, height: 24, top: 0, left: 0 });
  Tooltip.show(anchor, 'Close Session');
  assert.equal(parseInt(tooltip.style.left, 10) + 100, vw - 14, 'the tooltip ends where the button ends');

  anchor.getBoundingClientRect = rectAt(300, 24); // mid-window: still centred
  Tooltip.show(anchor, 'Close Session');
  assert.equal(parseInt(tooltip.style.left, 10), 300 + 12 - 50);

  anchor.getBoundingClientRect = rectAt(2, 24); // near the left edge: starts at the 4px inset
  Tooltip.show(anchor, 'Close Session');
  assert.equal(parseInt(tooltip.style.left, 10), 4);
});

test('pointer-driven focus does not open a tooltip; keyboard focus still does', async () => {
  // A Workspace drop focuses the moved view's tab (not :focus-visible); its
  // focus tooltip then stayed up over the editor until focus moved on.
  const dom = new JSDOM('<button id="anchor" title="Terminal 3">Terminal 3</button>');
  const { document } = dom.window;
  const anchor = document.getElementById('anchor');
  Tooltip.initTooltipHandlers(document);
  let focusVisible = false;
  const matches = anchor.matches.bind(anchor);
  anchor.matches = (selector) => (selector === ':focus-visible' ? focusVisible : matches(selector));
  const tooltipVisible = () => Boolean(document.querySelector('[role="tooltip"].inv-tooltip--visible'));

  anchor.focus();
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(tooltipVisible(), false, 'pointer-driven focus must not show the tooltip');

  anchor.blur();
  focusVisible = true;
  anchor.focus();
  await waitForUiState(dom.window, tooltipVisible, { timeoutMs: 2000 });
  assert.equal(tooltipVisible(), true, 'keyboard focus still shows the tooltip');
  Tooltip.hide({ force: true });
  dom.window.close();
});

function tooltipVisible(document) {
  const tooltip = document.getElementById('inv-tooltip-singleton');
  return Boolean(tooltip && tooltip.classList.contains('inv-tooltip--visible')
    && tooltip.getAttribute('aria-hidden') === 'false');
}

test('an anchor removed from the DOM before the show delay gets no tooltip', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dom = new JSDOM('<div id="panel"><button id="accept" data-tooltip="Accept and apply">Accept</button></div>');
  const { document, MouseEvent } = dom.window;
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);
  const anchor = document.getElementById('accept');

  anchor.dispatchEvent(new MouseEvent('mouseenter'));
  /* The click re-renders the panel: the anchor is gone and never sees mouseleave. */
  anchor.remove();
  t.mock.timers.tick(1000);

  assert.equal(tooltipVisible(document), false);
  assert.equal(anchor.hasAttribute('aria-describedby'), false);

  /* The imperative path refuses a detached anchor as well. */
  Tooltip.show(anchor, 'Accept and apply');
  assert.equal(tooltipVisible(document), false);
});

test('a visible tooltip whose anchor is removed hides on the next delegated event', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dom = new JSDOM(
    '<div id="panel"><button id="accept" data-tooltip="Accept and apply">Accept</button></div>'
      + '<p id="elsewhere">No tooltip here</p>',
  );
  const { document, MouseEvent } = dom.window;
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);
  const anchor = document.getElementById('accept');

  anchor.dispatchEvent(new MouseEvent('mouseenter'));
  t.mock.timers.tick(1000);
  assert.equal(tooltipVisible(document), true);

  anchor.remove();
  document.getElementById('elsewhere').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));

  assert.equal(tooltipVisible(document), false);
  assert.equal(anchor.hasAttribute('aria-describedby'), false);
});

test('a clicked anchor keeps its tooltip away until the pointer leaves it (audit M2)', async (t) => {
  const dom = new JSDOM('<div id="scroller"><button id="plus" title="New channel">+</button></div>');
  const { document, MouseEvent, Event } = dom.window;
  const plus = document.getElementById('plus');
  plus.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 100, right: 120, width: 20, height: 20 });
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);
  plus.dispatchEvent(new MouseEvent('mouseenter'));
  await waitForUiState(dom.window, () => tooltipVisible(document), { timeoutMs: 2000 });
  plus.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  assert.equal(tooltipVisible(document), false, 'activation hides the tooltip');
  plus.dispatchEvent(new MouseEvent('mouseenter'));
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(tooltipVisible(document), false, 'still over the clicked anchor: no tooltip');
  plus.dispatchEvent(new MouseEvent('mouseleave'));
  plus.dispatchEvent(new MouseEvent('mouseenter'));
  await waitForUiState(dom.window, () => tooltipVisible(document), { timeoutMs: 2000 });
  document.getElementById('scroller').dispatchEvent(new Event('scroll'));
  assert.equal(tooltipVisible(document), false, 'a scroll drops the unpinned tooltip');
});

test('child mouseenter/mouseleave inside a button never resets the timer or flickers an open tooltip (F3, F6)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dom = new JSDOM(
    '<button id="btn" title="Copy"><span class="wrap"><span class="inner"><svg><g><path id="deep" /></g></svg></span></span></button>'
  );
  const { document, MouseEvent } = dom.window;
  const btn = document.getElementById('btn');
  const deep = document.getElementById('deep');
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);

  /* Deep SVG path (> 4 hops) finds the button and arms the 400 ms timer. */
  deep.dispatchEvent(new MouseEvent('mouseenter'));
  t.mock.timers.tick(250);
  /* Moving onto/off a child node must not reset the pending timer. */
  deep.dispatchEvent(new MouseEvent('mouseleave'));
  btn.querySelector('.inner').dispatchEvent(new MouseEvent('mouseenter'));
  t.mock.timers.tick(200);
  assert.equal(tooltipVisible(document), true, 'tooltip appeared without timer reset');
  assert.equal(document.getElementById('inv-tooltip-singleton').textContent, 'Copy');

  /* Leaving a child while still inside the button must not hide the tooltip. */
  deep.dispatchEvent(new MouseEvent('mouseleave'));
  assert.equal(tooltipVisible(document), true, 'still inside button');

  /* Leaving the button itself hides it. */
  btn.dispatchEvent(new MouseEvent('mouseleave'));
  assert.equal(tooltipVisible(document), false);
});

test('toolbar hover warm-up switches immediately within 350 ms and resets after cooling down (F5, D3 A)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dom = new JSDOM('<button id="a" title="Session">A</button><button id="b" title="Artifacts">B</button><button id="c" title="Changes">C</button>');
  const { document, MouseEvent } = dom.window;
  const a = document.getElementById('a');
  const b = document.getElementById('b');
  const c = document.getElementById('c');
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);

  /* First hover waits the full 400 ms. */
  a.dispatchEvent(new MouseEvent('mouseenter'));
  t.mock.timers.tick(300);
  assert.equal(tooltipVisible(document), false);
  t.mock.timers.tick(150);
  assert.equal(tooltipVisible(document), true);
  assert.equal(document.getElementById('inv-tooltip-singleton').textContent, 'Session');

  /* Moving to a neighbouring icon within 350 ms shows immediately. */
  a.dispatchEvent(new MouseEvent('mouseleave'));
  t.mock.timers.tick(100);
  b.dispatchEvent(new MouseEvent('mouseenter'));
  assert.equal(tooltipVisible(document), true);
  assert.equal(document.getElementById('inv-tooltip-singleton').textContent, 'Artifacts');

  /* After > 350 ms idle, the next hover waits the full 400 ms again. */
  b.dispatchEvent(new MouseEvent('mouseleave'));
  t.mock.timers.tick(400);
  c.dispatchEvent(new MouseEvent('mouseenter'));
  assert.equal(tooltipVisible(document), false);
  t.mock.timers.tick(400);
  assert.equal(tooltipVisible(document), true);
  assert.equal(document.getElementById('inv-tooltip-singleton').textContent, 'Changes');
});

test('pinned tooltip repositions on scroll, unpins when scrolled off-screen, and stops Escape propagation (F4, F9)', (t) => {
  const dom = new JSDOM('<div id="scroller"><button id="help" class="inv-tooltip-pin" data-tooltip="Help text">?</button></div>');
  const { document, MouseEvent, KeyboardEvent, Event } = dom.window;
  Object.defineProperty(dom.window, 'innerWidth', { value: 800, configurable: true });
  Object.defineProperty(dom.window, 'innerHeight', { value: 600, configurable: true });
  const scroller = document.getElementById('scroller');
  const help = document.getElementById('help');
  let top = 200;
  help.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 100, right: 120, width: 20, height: 20 });
  t.after(() => {
    Tooltip.unpin();
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);

  help.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  assert.equal(Tooltip.isPinned(), true);
  const tip = document.getElementById('inv-tooltip-singleton');
  const initialTop = tip.style.top;

  /* Scrolling within the viewport moves the pinned tooltip with its anchor. */
  top = 320;
  scroller.dispatchEvent(new Event('scroll'));
  assert.equal(Tooltip.isPinned(), true);
  assert.notEqual(tip.style.top, initialTop);

  /* Escape unpins and stops propagation so an enclosing modal stays open. */
  let bubbled = false;
  document.body.addEventListener('keydown', () => { bubbled = true; });
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(Tooltip.isPinned(), false);
  assert.equal(bubbled, false, 'Escape should not reach modal listeners while unpinning');

  /* Re-pin and scroll the anchor completely off-screen: tooltip unpins cleanly. */
  top = 200;
  help.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  assert.equal(Tooltip.isPinned(), true);
  top = -40;
  scroller.dispatchEvent(new Event('scroll'));
  assert.equal(Tooltip.isPinned(), false);
  assert.equal(tooltipVisible(document), false);
});

test('window resize and blur dismiss unpinned tooltips (F4)', (t) => {
  const dom = new JSDOM('<button id="anchor" data-tooltip="Info">Info</button>');
  const { document, Event } = dom.window;
  const anchor = document.getElementById('anchor');
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  Tooltip.initTooltipHandlers(document);

  Tooltip.show(anchor, 'Info');
  assert.equal(tooltipVisible(document), true);
  dom.window.dispatchEvent(new Event('resize'));
  assert.equal(tooltipVisible(document), false, 'resize hides unpinned tooltip');

  Tooltip.show(anchor, 'Info');
  assert.equal(tooltipVisible(document), true);
  dom.window.dispatchEvent(new Event('blur'));
  assert.equal(tooltipVisible(document), false, 'blur hides unpinned tooltip');
});

test('a select whose chosen text is cut gets it as its tooltip, and loses it when it fits', (t) => {
  const selectField = require('../renderer/inventory/select-field');
  const options = [{ value: 'first', label: "Follow the chat's picker" }, { value: 'off', label: 'Off' }];
  const dom = new JSDOM(selectField({ id: 'role', value: 'first', options }));
  const { document, MouseEvent, Event } = dom.window;
  const select = document.getElementById('role');
  let room = 80;
  Object.defineProperty(select, 'clientWidth', { get: () => room });
  Object.defineProperty(select, 'scrollWidth', { get: () => select.selectedOptions[0].textContent.length * 8 });
  t.after(() => {
    Tooltip.hide({ force: true });
    dom.window.close();
  });
  selectField.initCutTooltipHandlers(document);
  const enter = () => select.dispatchEvent(new MouseEvent('mouseenter'));
  enter();
  assert.equal(select.getAttribute('data-tooltip'), "Follow the chat's picker");
  assert.equal(select.hasAttribute('title'), false);
  select.value = 'off';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  assert.equal(select.hasAttribute('data-tooltip'), false, 'the new choice fits');
  select.value = 'first';
  room = 400;
  enter();
  assert.equal(select.hasAttribute('data-tooltip'), false, 'nothing is cut in a wide select');
  room = 80;
  enter();
  select.querySelector('option').dispatchEvent(new MouseEvent('mouseenter'));
  assert.equal(select.hasAttribute('data-tooltip'), false, 'no tooltip over the open list');
  select.setAttribute('data-tooltip', 'Authored help');
  enter();
  assert.equal(select.getAttribute('data-tooltip'), 'Authored help', 'an authored tooltip is left alone');
});
