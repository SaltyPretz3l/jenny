'use strict';

// What the page hears from the browser around it: how much room the on-screen keyboard leaves, and coming back to it.

// Keeps the page's box as tall as what the on-screen keyboard leaves free, and says when that keyboard is open.
const KEYBOARD_MIN_PX = 120;
// Away longer than this and the event stream may be dead without the browser having noticed.
const STALE_AFTER_MS = 25000;

// Returns the function that stops it.
function bindViewport(win, root) {
  const vv = win && win.visualViewport;
  if (!vv || typeof vv.addEventListener !== 'function') return () => {};
  const sync = () => {
    if (!root) return;
    if (vv.height > 0) root.style.setProperty('--rp-vh', `${Math.round(vv.height)}px`);
    const top = Number.isFinite(vv.offsetTop) ? Math.max(0, Math.round(vv.offsetTop)) : 0;
    root.style.setProperty('--rp-vtop', `${top}px`);
    const kbOpen = win.innerHeight > 0 && vv.height > 0 && (win.innerHeight - vv.height) > KEYBOARD_MIN_PX;
    if (kbOpen) root.setAttribute('data-rp-kb', 'open');
    else root.removeAttribute('data-rp-kb');
    if (!kbOpen && top === 0 && (win.scrollY > 0 || win.scrollX > 0) && typeof win.scrollTo === 'function') {
      win.scrollTo(0, 0);
    }
  };
  sync();
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  return () => {
    vv.removeEventListener('resize', sync);
    vv.removeEventListener('scroll', sync);
  };
}

// Coming back to the page (unlocking the phone, switching apps, a new network) reconnects at once instead of waiting
// out the retry delay, and re-reads what may have changed meanwhile. Returns the function that stops it.
function bindWake(doc, wake) {
  const win = doc.defaultView;
  if (!win || typeof win.addEventListener !== 'function') return () => {};
  let hiddenAt = 0;
  const onVisibility = () => {
    if (doc.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    wake(hiddenAt > 0 && Date.now() - hiddenAt > STALE_AFTER_MS);
    hiddenAt = 0;
  };
  const onOnline = () => wake(true);
  doc.addEventListener('visibilitychange', onVisibility);
  win.addEventListener('online', onOnline);
  return () => {
    doc.removeEventListener('visibilitychange', onVisibility);
    win.removeEventListener('online', onOnline);
  };
}

module.exports = { bindViewport, bindWake };
