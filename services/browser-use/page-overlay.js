'use strict';

/* global document, window, CSSStyleSheet */

/**
 * Page-side cue overlay for browser use: one closed-shadow-root host holding the Jenny cursor and
 * every step cue. Serialised with String(fn) and run in the page's isolated world after
 * installReaderActions; it may only touch page globals and S. Drawing happens inside the shadow
 * root, so the only document mutation is mounting the host, which goes through S.outOfSettle.
 * Pills show only the label and key strings the main process passes in.
 */
function installReaderOverlay(S) {
  const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MAX_TRANSIENT = 16;
  const HOST_STYLE = 'all:initial;position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;overflow:hidden;contain:strict;';
  const KEYS = new Map([
    ['Enter', '↵ Enter'], ['Escape', 'Esc'], ['Tab', '⇥ Tab'], ['Backspace', '⌫ Backspace'], ['Delete', 'Del'],
    [' ', 'Space'], ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowLeft', '←'], ['ArrowRight', '→'],
    ['PageUp', 'Page Up'], ['PageDown', 'Page Down'],
  ]);
  const CSS = [
    '*{box-sizing:border-box}',
    '.wrap{position:absolute;inset:0;--fade:180ms;--c:#4fc3d9;--h:rgba(79,195,217,.22);--pb:#0d141a;--pd:rgba(79,195,217,.55);--pt:#eaf7fa;'
      + 'font:600 11px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}',
    '.hidden{display:none !important}',
    '.amber{--c:#f0a830;--h:rgba(240,168,48,.24);--pb:#1b150b;--pd:rgba(240,168,48,.65);--pt:#fff3dc}',
    '.cur{position:absolute;left:0;top:0;width:0;height:0;opacity:0;transition:opacity var(--fade)}',
    '.cur.on{opacity:1}.cur.on.idle{opacity:.68}',
    '.arrow{position:absolute;left:0;top:0;width:20px;height:20px;overflow:visible;transform-origin:0 0;filter:drop-shadow(0 2px 6px rgba(0,0,0,.35));transition:transform 45ms}',
    '.arrow path{fill:var(--c);stroke:#0d141a;stroke-width:1.5;stroke-linejoin:round}.dip{transform:scale(.86)}',
    '.halo{position:absolute;left:-12px;top:-12px;width:24px;height:24px;border-radius:50%;background:var(--h);opacity:0}',
    '.idle .halo{opacity:1;animation:br 2.4s ease-in-out 4}@keyframes br{50%{transform:scale(1.5);opacity:.35}}',
    '.pill{display:block;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px 8px;border-radius:999px;'
      + 'background:var(--pb);border:1px solid var(--pd);color:var(--pt);box-shadow:0 1px 4px rgba(0,0,0,.45),0 0 0 1px rgba(0,0,0,.25)}',
    '.pill:empty{display:none}.cur .pill{position:absolute;left:14px;top:16px}.fl .pill{left:auto;right:14px}.fu .pill{top:auto;bottom:16px}',
    '.ring{position:absolute;border:2px solid var(--c);border-radius:6px;opacity:0;transition:opacity var(--fade);box-shadow:0 0 0 4px var(--h),0 0 6px 4px rgba(0,0,0,.35)}',
    '.ring.on{opacity:1}.glow{animation:gl 450ms ease-out}@keyframes gl{50%{box-shadow:0 0 0 8px var(--h),0 0 12px 7px var(--h)}}',
    '.col{position:absolute;top:12px;right:12px;display:flex;flex-direction:column;align-items:flex-end;gap:6px}',
    '.cp{animation:cp var(--d) both}@keyframes cp{0%{opacity:0}10%,75%{opacity:1}100%{opacity:0}}',
    '.in{animation:in .15s both}@keyframes in{from{opacity:0}}',
    '.ask,.sp,.kc.c{position:absolute;left:50%;translate:-50% 0}.ask{top:12px}.sp.d{bottom:16px}.sp.u{top:16px}.kc.c{bottom:24px}',
    '.kc{position:absolute;padding:3px 8px;border-radius:6px;background:#0d141a;color:#eaf7fa;border:1px solid rgba(79,195,217,.55);white-space:nowrap;'
      + 'font:600 12px/1.2 ui-monospace,SFMono-Regular,Consolas,Menlo,monospace;box-shadow:0 2px 6px rgba(0,0,0,.4);animation:kc 700ms both}',
    '@keyframes kc{0%{opacity:0;transform:scale(.85)}12%{opacity:1;transform:none}60%{opacity:1}100%{opacity:0}}',
    '.rip{position:absolute;width:28px;height:28px;border-radius:50%;border:2px solid #4fc3d9;background:rgba(79,195,217,.2);animation:rip 420ms ease-out both}',
    '@keyframes rip{from{transform:scale(.2);opacity:.85}to{transform:scale(1);opacity:0}}@keyframes dot{from{opacity:.85}to{opacity:0}}',
    '.tick{position:absolute;border:1.5px solid rgba(79,195,217,.7);border-radius:4px;box-shadow:0 0 0 1px rgba(13,20,26,.35);animation:cp 700ms both}',
    '.scan{position:absolute;left:0;top:0;width:100%;height:2px;opacity:.45;box-shadow:0 0 6px rgba(79,195,217,.6);'
      + 'background:linear-gradient(90deg,transparent,#4fc3d9 20%,#4fc3d9 80%,transparent);animation:sc 380ms linear both}',
    '@keyframes sc{from{transform:translateY(0)}to{transform:translateY(100vh)}}',
    '.brk{position:absolute;inset:6px;animation:cp 320ms both}',
    '.brk i{position:absolute;width:22px;height:22px;border:0 solid #4fc3d9;filter:drop-shadow(0 0 2px rgba(0,0,0,.7))}',
    '.brk i:nth-child(1){left:0;top:0;border-width:2px 0 0 2px}.brk i:nth-child(2){right:0;top:0;border-width:2px 2px 0 0}',
    '.brk i:nth-child(3){left:0;bottom:0;border-width:0 0 2px 2px}.brk i:nth-child(4){right:0;bottom:0;border-width:0 2px 2px 0}',
    '.wp{display:flex;align-items:center;gap:6px}.wp svg{width:14px;height:14px;flex:none}',
    '.wp circle{fill:none;stroke-width:2}.wp .tr{stroke:rgba(79,195,217,.3)}',
    '.wp .pg{stroke:#4fc3d9;stroke-dasharray:31.4;stroke-dashoffset:31.4;animation:fl var(--d) linear both}@keyframes fl{to{stroke-dashoffset:0}}',
    '.rd .rip{animation:dot 300ms both}.rd .kc{animation:cp 650ms both}.rd .brk{animation:cp 200ms both}',
    '.rd .halo,.rd .glow{animation:none}.rd .wp .pg{animation:none;stroke-dashoffset:0}',
  ].join('');

  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  const point = (v) => (v && finite(v.x) && finite(v.y) ? { x: v.x, y: v.y } : null);
  const textOf = (v) => String(v === undefined || v === null ? '' : v).slice(0, 80);
  const pillSide = (x, y, w, h) => ({ left: x > w - 140, up: y > h - 48 });

  function mk(tag, cls, parent, ns) {
    const el = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
    if (cls) el.setAttribute('class', cls);
    if (parent) parent.appendChild(el);
    return el;
  }
  function svgOf(parent, size, children) {
    const svg = mk('svg', '', parent, SVG_NS);
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    for (const [tag, cls, attrs] of children) {
      const node = mk(tag, cls, svg, SVG_NS);
      for (const key of Object.keys(attrs)) node.setAttribute(key, attrs[key]);
    }
    return svg;
  }

  function build() {
    const c = S.cue;
    const host = document.createElement('jenny-cues');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = HOST_STYLE;
    if (typeof host.attachShadow !== 'function') return false;
    const root = host.attachShadow({ mode: 'closed' });
    // A constructed sheet is CSSOM, which a page's style-src policy does not gate; a <style> element is the fallback.
    let adopted = false;
    try {
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in root) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(CSS);
        root.adoptedStyleSheets = [sheet];
        adopted = true;
      }
    } catch (error) {
      adopted = false;
    }
    if (!adopted) mk('style', '', root).textContent = CSS;
    const wrap = mk('div', S.cueMasked === true ? 'wrap hidden' : 'wrap', root);
    c.ring = mk('div', 'ring', wrap);
    c.col = mk('div', 'col', wrap);
    c.cursor = mk('div', 'cur', wrap);
    mk('div', 'halo', c.cursor);
    c.arrow = svgOf(c.cursor, 20, [['path', '', { d: 'M0 0L0 15L4 11.5L7 18L10 16.6L7 10.4L12.5 10.4Z' }]]);
    c.arrow.setAttribute('class', 'arrow');
    c.pill = mk('div', 'pill', c.cursor);
    Object.assign(c, { host, root, wrap });
    S.outOfSettle(() => document.documentElement.appendChild(host));
    return true;
  }
  function ensure() {
    const c = S.cue;
    if (c.failed) return null;
    try {
      if (!c.host) {
        if (!build()) c.failed = true;
      } else if (!c.host.isConnected) {
        S.outOfSettle(() => document.documentElement.appendChild(c.host));
      }
    } catch (error) {
      c.failed = true;
      c.host = null;
    }
    return c.failed ? null : c;
  }
  function begin(reduced, fadeMs) {
    const c = ensure();
    if (!c) return null;
    c.wrap.classList.toggle('rd', reduced === true);
    c.wrap.style.setProperty('--fade', `${fadeMs === undefined ? 180 : fadeMs}ms`);
    return c;
  }

  function named(c, key, fn, ms) {
    clearTimeout(c.t[key]);
    c.t[key] = setTimeout(fn, ms);
  }
  function drop(c, item) {
    clearTimeout(item.id);
    item.el.remove();
    const at = c.tr.indexOf(item);
    if (at >= 0) c.tr.splice(at, 1);
    for (const key of Object.keys(c.s)) if (c.s[key] === item) delete c.s[key];
  }
  // A short-lived element: removed by a timer, at most MAX_TRANSIENT at once (the oldest goes first).
  function transient(c, el, ms, parent) {
    (parent || c.wrap).appendChild(el);
    const item = { el, id: 0 };
    if (ms > 0) item.id = setTimeout(() => drop(c, item), ms);
    c.tr.push(item);
    while (c.tr.length > MAX_TRANSIENT) drop(c, c.tr[0]);
    return item;
  }
  // The element held in a named slot (corner pill, wait pill, ask pill, scroll pill) replaces the one before it.
  function put(c, key, el, ms, parent) {
    if (c.s[key]) drop(c, c.s[key]);
    c.s[key] = transient(c, el, ms, parent);
  }
  function release(c, key) {
    if (c.s[key]) drop(c, c.s[key]);
  }
  function pillEl(cls, label, ms) {
    const el = mk('div', `pill ${cls}`);
    el.style.setProperty('--d', `${ms}ms`);
    el.textContent = textOf(label);
    return el;
  }
  function corner(c, label, ms) {
    if (textOf(label)) put(c, 'corner', pillEl('cp', label, ms), ms, c.col);
  }
  function setPill(c, label) {
    c.base = textOf(label);
    c.pill.textContent = c.base;
    clearTimeout(c.t.pill);
  }
  // The cursor's own pill when the cursor is shown, else a corner pill.
  function flashLabel(c, label, ms) {
    if (!textOf(label)) return;
    if (c.pos === null) {
      corner(c, label, ms);
      return;
    }
    c.pill.textContent = textOf(label);
    named(c, 'pill', () => { c.pill.textContent = c.base; }, ms);
  }
  function setTone(c, tone) {
    c.cursor.classList.toggle('amber', tone === 'amber');
    c.ring.classList.toggle('amber', tone === 'amber');
  }

  function place(c, to, from, ms) {
    const cur = c.cursor;
    const at = `translate(${to.x}px,${to.y}px)`;
    cur.style.transform = at;
    if (from && ms > 0 && typeof cur.animate === 'function') {
      cur.animate([{ transform: `translate(${from.x}px,${from.y}px)` }, { transform: at }], { duration: ms, easing: EASE });
    }
    c.pos = { x: to.x, y: to.y };
    cur.classList.add('on');
    cur.classList.remove('idle');
    const side = c.pillSide(to.x, to.y, window.innerWidth, window.innerHeight);
    cur.classList.toggle('fl', side.left);
    cur.classList.toggle('fu', side.up);
  }
  function showRing(c, r, tone, glow) {
    clearTimeout(c.t.ring);
    const ring = c.ring;
    Object.assign(ring.style, { left: `${r.x - 3}px`, top: `${r.y - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
    ring.classList.toggle('amber', tone === 'amber');
    ring.classList.remove('glow');
    if (glow) {
      ring.getBoundingClientRect();
      ring.classList.add('glow');
    }
    ring.classList.add('on');
  }
  function hideRing(c) {
    clearTimeout(c.t.ring);
    c.ring.classList.remove('on', 'glow');
  }

  function cueMove(a) {
    let target;
    let rect = null;
    if (typeof a.ref === 'string' && a.ref) {
      const el = S.resolve(a.ref);
      if (!el) return { status: 'stale' };
      S.bringIntoView(el);
      rect = S.rectFacts(el);
      target = { x: Math.round(rect.centerX), y: Math.round(rect.centerY) };
    } else if (finite(a.x) && finite(a.y)) {
      target = { x: Math.round(a.x), y: Math.round(a.y) };
    } else {
      return { status: 'invalid' };
    }
    const reduced = a.reducedMotion === true;
    const from = S.cue.pos || point(a.from);
    const dist = from ? Math.hypot(from.x - target.x, from.y - target.y) : 0;
    const glideMs = reduced || !from ? 0 : Math.round(Math.min(240, Math.max(140, 140 + dist * 0.12)));
    try {
      const c = begin(reduced, reduced ? 0 : (S.cue.pos ? 180 : 120));
      if (c) {
        release(c, 'ask');
        place(c, target, from, glideMs);
        setTone(c, a.tone);
        setPill(c, a.label);
        if (a.ring === true && rect) showRing(c, rect, a.tone, false);
        else hideRing(c);
      }
    } catch (error) {
      // drawing is best effort
    }
    return { status: 'ok', x: target.x, y: target.y, glideMs };
  }

  function keyText(key) {
    const raw = typeof key === 'string' ? key : '';
    return KEYS.has(raw) ? KEYS.get(raw) : raw.slice(0, 16);
  }
  function keycap(c, a) {
    const text = keyText(a.key);
    if (!text) return;
    const el = mk('div', 'kc');
    el.textContent = text;
    const focused = S.activeElementDeep();
    if (focused && focused !== document.body && focused !== document.documentElement && focused.localName !== 'body') {
      const r = S.topRect(focused);
      const below = r.bottom + 6;
      el.style.left = `${Math.max(4, Math.round(r.left))}px`;
      el.style.top = `${Math.round(below + 30 <= window.innerHeight ? below : Math.max(4, r.top - 34))}px`;
    } else {
      el.classList.add('c');
    }
    transient(c, el, a.reducedMotion === true ? 650 : 700);
  }
  function scan(c, a) {
    if (a.reducedMotion !== true) transient(c, mk('div', 'scan'), 400);
    flashLabel(c, a.label, 700);
  }
  function findMatches(c, a) {
    const refs = Array.isArray(a.refs) ? a.refs.slice(0, 40) : [];
    let ticks = 0;
    for (const ref of refs) {
      if (ticks >= 8) break;
      const el = S.resolve(ref);
      if (!el) continue;
      const r = S.topRect(el);
      if (r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) continue;
      const tick = mk('div', 'tick');
      Object.assign(tick.style, { left: `${r.left - 2}px`, top: `${r.top - 2}px`, width: `${r.width + 4}px`, height: `${r.height + 4}px` });
      transient(c, tick, 720);
      ticks += 1;
    }
    corner(c, a.label, 700);
  }
  function shutter(c, a) {
    const ms = a.reducedMotion === true ? 200 : 320;
    const brk = mk('div', 'brk');
    for (let i = 0; i < 4; i += 1) mk('i', '', brk);
    transient(c, brk, ms + 20);
    corner(c, a.label, 600);
  }
  function waitStart(c, a) {
    const ms = Math.max(0, Math.min(15000, Number(a.durationMs) || 0));
    const el = mk('div', 'pill wp in');
    el.style.setProperty('--d', `${ms}ms`);
    const ring = { cx: '7', cy: '7', r: '5' };
    svgOf(el, 14, [['circle', 'tr', ring], ['circle', 'pg', Object.assign({ transform: 'rotate(-90 7 7)' }, ring)]]);
    mk('span', '', el).textContent = textOf(a.label);
    put(c, 'wait', el, ms + 1000, c.col);
  }
  function askPage(c, a) {
    const el = pillEl('ask amber in', a.label, 0);
    put(c, 'ask', el, 0);
  }
  function opening(c, a) {
    corner(c, a.label, 8000);
  }
  const ACTIONS = { keycap, scan, findMatches, shutter, waitStart, opening, askPage };

  function cueAction(a) {
    const kind = a.kind;
    try {
      if (kind === 'waitEnd') {
        if (S.cue.host) release(S.cue, 'wait');
      } else if (kind === 'openingEnd') {
        // The load settled: the "Opening host" pill goes now instead of on its 8 s timer.
        if (S.cue.host) release(S.cue, 'corner');
      } else if (kind === 'askEnd') {
        if (S.cue.host) {
          release(S.cue, 'ask');
          setTone(S.cue, 'cyan');
        }
      } else if (typeof kind === 'string' && Object.prototype.hasOwnProperty.call(ACTIONS, kind)) {
        const c = begin(a.reducedMotion === true, undefined);
        if (c) ACTIONS[kind](c, a);
      } else {
        return { status: 'invalid' };
      }
    } catch (error) {
      // drawing is best effort
    }
    return { status: 'ok' };
  }

  function cueIdle(a) {
    const c0 = S.cue;
    const at = point(a.at);
    if (c0.pos === null && !at) return { status: 'ok', shown: false };
    try {
      const c = begin(a.reducedMotion === true, c0.pos === null ? 120 : 180);
      if (!c) return { status: 'ok', shown: false };
      if (c.pos === null) place(c, { x: Math.round(at.x), y: Math.round(at.y) }, null, 0);
      c.cursor.classList.add('idle');
      setTone(c, 'cyan');
      setPill(c, a.label);
      hideRing(c);
    } catch (error) {
      // drawing is best effort
    }
    return { status: 'ok', shown: S.cue.pos !== null };
  }

  function cueClear(a) {
    const c = S.cue;
    if (!c.host) return { status: 'ok' };
    try {
      for (const key of Object.keys(c.t)) clearTimeout(c.t[key]);
      c.t = {};
      for (const item of c.tr.slice()) drop(c, item);
      c.wrap.style.setProperty('--fade', a.immediate === true ? '0ms' : '180ms');
      c.cursor.classList.remove('on', 'idle');
      hideRing(c);
      c.pos = null;
      c.base = '';
      c.pill.textContent = '';
    } catch (error) {
      // clearing is best effort
    }
    return { status: 'ok' };
  }

  // An overlay built while a screenshot is being taken is built hidden (build reads S.cueMasked).
  function cueHidden(on) {
    const c = S.cue;
    if (c.wrap) c.wrap.classList.toggle('hidden', on === true);
  }

  // Draws the snap, ripple, glow or "Selected" flash for the element an action is about to act on.
  function cueTarget(el, cue, kind) {
    try {
      const reduced = cue.reducedMotion === true;
      const c = begin(reduced, reduced ? 0 : (S.cue.pos ? 180 : 120));
      if (!c) return;
      const r = S.rectFacts(el);
      const tone = cue.tone === 'amber' ? 'amber' : 'cyan';
      if (kind === 'select') {
        showRing(c, r, tone, false);
        named(c, 'ring', () => hideRing(c), 500);
        flashLabel(c, cue.label, 500);
        return;
      }
      const to = { x: Math.round(r.centerX), y: Math.round(r.centerY) };
      const was = c.pos;
      place(c, to, was, kind === 'press' && !reduced ? 60 : 0);
      setTone(c, tone);
      setPill(c, cue.label);
      showRing(c, r, tone, kind === 'type');
      named(c, 'ring', () => hideRing(c), kind === 'press' ? 500 : 600);
      if (kind !== 'press') return;
      c.arrow.classList.add('dip');
      named(c, 'dip', () => c.arrow.classList.remove('dip'), 90);
      const rip = mk('div', 'rip');
      Object.assign(rip.style, { left: `${to.x - 14}px`, top: `${to.y - 14}px` });
      transient(c, rip, reduced ? 320 : 440);
    } catch (error) {
      // drawing is best effort
    }
  }

  // The scroll pill, and the cursor moving into the nested scroller when there is one.
  function cueScroll(cue, scroller) {
    try {
      const reduced = cue.reducedMotion === true;
      const c = begin(reduced, undefined);
      if (!c) return;
      const up = cue.direction === 'up';
      put(c, 'scroll', pillEl(`sp cp ${up ? 'u' : 'd'}`, cue.label, 730), 730);
      if (!scroller || c.pos === null) return;
      const mid = S.visibleCenter(S.topRect(scroller), window);
      place(c, { x: Math.round(mid.x), y: Math.round(mid.y) }, c.pos, reduced ? 0 : 120);
    } catch (error) {
      // drawing is best effort
    }
  }

  S.cue = { host: null, root: null, wrap: null, cursor: null, arrow: null, pill: null, ring: null, col: null, pos: null, base: '', t: {}, tr: [], s: {}, failed: false, pillSide };
  Object.assign(S, { cueHidden, cueTarget, cueScroll });
  Object.assign(S.ops, { cueMove, cueAction, cueIdle, cueClear });
}

module.exports = { installReaderOverlay };
