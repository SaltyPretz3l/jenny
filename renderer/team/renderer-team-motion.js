/* Which rows of a Team log arrived live since its last draw (row 271). Motion is entry only and is driven by a mark
 * (`data-arrived`, styles/team-motion.css) that JavaScript puts on an element that really is new: a CSS animation on a
 * row or a list would replay at every redraw. Nothing here changes what is drawn or where a log scrolls.
 *
 * `createArrivals()` remembers one log:
 * - `draw(scope, rows, { ready, quiet, pinned })` answers the keys to animate. `rows`: { key, own, as, temp } in log
 *   order. The first loaded draw, another scope, rows above the first one already held (an older page), more than
 *   CATCH_UP new rows at once and `quiet` animate nothing. A row animates once; out of view (`pinned: false`) only
 *   your own. A `temp` row (a waiting post, her live row, a turn whose id may still change) that goes hands its place
 *   to the next new row of the same `as`, so a sent message is not new again.
 * - `chips(rowKey, emoji)` answers the reaction chips that appeared on a row already drawn.
 * `mark(el)` and `markHtml` put the mark on and take it off again. An element replaced while its mark is on is not
 * marked again. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamMotion = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ATTRIBUTE = 'data-arrived';
  const CATCH_UP = 3;
  const CAP = 600; // more than any log holds (400 rows)
  const HANDOFF_MS = 10_000; // how long a gone temporary row waits for the one that takes its place
  const MARK_MS = 700; // past the longest `--motion-duration-regular` (calm, 280 ms)
  let tokens = 0;

  const trim = (held, cap) => { while (held.size > cap) held.delete(held.keys().next().value); };

  function createArrivals({ enabled = true, cap = CAP, now = () => Date.now() } = {}) {
    const seen = new Set();
    const temps = new Map(); // key -> as, of the temporary rows drawn last
    const chipSets = new Map(); // row key -> Set(emoji)
    let gone = []; // { as, at }: temporary rows that went and have no successor yet
    let current = null;

    function reset() {
      seen.clear();
      temps.clear();
      chipSets.clear();
      gone = [];
      current = null;
    }

    function handOff(rows) {
      const present = new Set(rows.map((r) => r.key));
      const at = now();
      for (const [key, as] of temps) {
        if (present.has(key)) continue;
        temps.delete(key);
        seen.delete(key);
        if (as) gone.push({ as, at });
      }
      gone = gone.filter((g) => at - g.at < HANDOFF_MS);
    }

    // A new row that only takes a gone one's place. A new waiting post is never a successor.
    function succeeds(row) {
      if (row.temp && row.as !== 'turn') return false;
      const i = gone.findIndex((g) => g.as === row.as);
      if (i < 0) return false;
      gone.splice(i, 1);
      return true;
    }

    function remember(rows) {
      for (const r of rows) {
        seen.delete(r.key);
        seen.add(r.key);
        if (r.temp) temps.set(r.key, r.as || '');
      }
      trim(seen, cap);
    }

    function draw(scope, rows, { ready = true, quiet = false, pinned = true } = {}) {
      if (!enabled || !ready) { reset(); return []; }
      const first = current !== scope;
      if (first) { reset(); current = scope; }
      handOff(rows);
      const anchor = rows.findIndex((r) => seen.has(r.key));
      const fresh = rows.filter((r, i) => !seen.has(r.key) && !(i < anchor));
      remember(rows);
      if (first || quiet || fresh.length > CATCH_UP) {
        chipSets.clear(); // read again, without a pop
        gone = [];
        return [];
      }
      return fresh.filter((r) => !succeeds(r) && (pinned || r.own)).map((r) => r.key);
    }

    function chips(key, emoji) {
      const had = chipSets.get(key);
      chipSets.delete(key);
      chipSets.set(key, new Set(emoji));
      trim(chipSets, cap);
      return enabled && had ? emoji.filter((e) => !had.has(e)) : [];
    }

    return { draw, chips, reset, size: () => seen.size + chipSets.size };
  }

  // A timer, not `animationend` alone: a row that is not shown never ends its animation.
  function mark(el) {
    if (!el) return;
    let timer = null;
    const done = (event) => {
      if (event && event.target !== el) return;
      clearTimeout(timer);
      el.removeEventListener('animationend', done);
      el.removeAttribute(ATTRIBUTE);
    };
    el.setAttribute(ATTRIBUTE, 'true');
    el.addEventListener('animationend', done);
    timer = setTimeout(done, MARK_MS);
  }

  // A log drawn as nodes: `rows` are `draw`'s rows with their `el`; their chips are the `.team-react[data-emoji]` in it.
  function paint(arrivals, scope, rows, options = {}) {
    const fresh = new Set(arrivals.draw(scope, rows, options));
    if (options.ready === false) return;
    for (const r of rows) {
      if (!r.el) continue;
      if (fresh.has(r.key)) mark(r.el);
      const chips = [...r.el.querySelectorAll('.team-react[data-emoji]')];
      const popped = arrivals.chips(r.key, chips.map((c) => c.dataset.emoji));
      for (const chip of chips) if (popped.includes(chip.dataset.emoji)) mark(chip);
    }
  }

  const ROW_OPEN = '<div class="team-msg" ';
  const ROW_ID = /^<div class="team-msg" [^>]*?data-(?:message|turn)-id="([^"]*)"/;
  const CHIP = /<button\b[^>]*\bclass="[^"]*\bteam-react\b[^"]*"[^>]*>/g;
  const EMOJI = /\bdata-emoji="([^"]*)"/;

  // A log written as one string: the mark goes into the tags of the rows in `waiting` (taken out as they are used) and
  // of the chips that appeared. The caller writes it once; a timer takes the mark off the page's elements.
  function markHtml(arrivals, html, waiting) {
    const token = 'h' + (tokens += 1);
    let marked = false;
    const tagged = (tag) => { marked = true; return tag.replace(/^<(\w+)/, '<$1 ' + ATTRIBUTE + '="' + token + '"'); };
    const out = html.split(/(?=<div class="team-msg" )/).map((part) => {
      const row = part.startsWith(ROW_OPEN) && ROW_ID.exec(part);
      if (!row) return part;
      const emoji = [...part.matchAll(CHIP)].map((m) => (EMOJI.exec(m[0]) || [])[1]).filter(Boolean);
      const popped = new Set(arrivals.chips(row[1], emoji));
      const text = popped.size ? part.replace(CHIP, (tag) => (popped.has((EMOJI.exec(tag) || [])[1]) ? tagged(tag) : tag)) : part;
      return waiting.delete(row[1]) ? tagged(text) : text;
    }).join('');
    const doc = globalThis.document;
    if (marked && doc) setTimeout(() => { for (const el of doc.querySelectorAll('[' + ATTRIBUTE + '="' + token + '"]')) el.removeAttribute(ATTRIBUTE); }, MARK_MS);
    return out;
  }

  return { createArrivals, mark, paint, markHtml };
});
