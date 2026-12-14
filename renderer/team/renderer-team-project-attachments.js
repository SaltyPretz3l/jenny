/* Team tab: the files of a sent ask and of a side-thread reply, drawn in a Project Chat (row 223 ledger L73 and L74.2).
 *
 * `createAttachments({ teamId, projectId, sessionId, call, online, changed })` -> `{ html(ownerKey, attachments), hydrate(rootEl), dispose() }`,
 * one per conversation: the log's rows and the thread panel (the Board's column too) share it, so a file is fetched and kept once.
 * - `html`: the markup for one row's files, at most 4 (a record that fails its shape is skipped; an id must match
 *   `[A-Za-z0-9_-]{1,128}`): pictures first in a wrapping row, each a fixed frame (one 220 px tall, several 140 px: styles/team-chat-reactions-files.css
 *   `.team-img`, so nothing moves when one arrives), then a line per text file (glyph, name, "{type} . {size}") with a three-line
 *   peek for a file of at most 64 KiB. A name is one line, cut, escaped, `dir="auto"`. The markup holds no bytes and no state: the
 *   wrapper carries `data-keep`, so the log's patch leaves what `hydrate` painted inside it alone, and a row's cached markup
 *   stays the same while a picture arrives.
 * - `hydrate(rootEl)`, called after each draw (and without an argument to look at every root again, as on reconnect): finds the
 *   frames in `rootEl`, fetches those within the scroll container's viewport plus one screen (`conversationAttachmentImage`;
 *   `conversationAttachmentText` with `peek` for a text file), at most 3 at once, each id once, and paints each frame from what is
 *   known: the picture (its `src` set after the patch), a quiet frame while it is not here, or in words "Could not show this
 *   picture." with Try again, "This file is no longer available.", "Offline. It will show when you are back online.". A picture main
 *   refuses as not an image becomes a file line (and `changed()` says the row's markup differs now). The cache holds 24 MiB of
 *   data: URL characters and 64 peeks; room is made by dropping what has been out of view longest (it is fetched again when it
 *   is near again). One scroll listener per scroll container, rAF-throttled, and one click listener per root; `dispose` removes
 *   them, empties the cache and ignores every answer still on its way (a generation counter).
 * - A picture is a button that opens the app's image viewer (`rendererImageViewerController`) on the row's pictures, with no
 *   save or copy: the member client has no method to save these. Without the viewer it is a plain picture named by its `alt`.
 * Everything from the host is untrusted: names are escaped text, the data: URL must be a PNG, JPEG or WebP, a peek is text. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-files'));
    return;
  }
  root.rendererTeamProjectAttachments = factory(root.rendererTeamFiles);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (teamFiles) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);

  const ID = /^[A-Za-z0-9_-]{1,128}$/;
  const DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
  const ROW_MAX = 4;
  const PEEK_MAX_BYTES = 65536;
  const CACHE_MAX = 24 * 1024 * 1024; // characters of data: URL
  const PEEKS_MAX = 64;
  const AT_ONCE = 3; // main caps its reads at 3 as well
  const KNOWN_MAX = 1024;
  const NAME_SHOWN_MAX = 80;
  const GONE = 'attachment_reference_not_found';
  const NOT_IMAGE = 'team_attachment_not_image';
  const NOT_PEEKABLE = new Set(['team_attachment_not_text', 'team_attachment_too_large_for_peek']);
  const LINE_BREAKS = new RegExp('[' + String.fromCharCode(0x85, 0x2028, 0x2029) + ']', 'g');
  const SCROLLERS = '.team-conv__scroll, .team-col-thread__scroll';

  // ------------------------------------------------------------ shapes and words

  // A name as one cut line: the save dialog's rule (`shownName`: no path, control or bidi characters), line separators out.
  function labelOf(name) {
    const chars = [...teamFiles.shownName(String(name).replace(LINE_BREAKS, ' '))];
    return chars.length > NAME_SHOWN_MAX ? chars.slice(0, NAME_SHOWN_MAX - 1).join('') + '…' : chars.join('');
  }
  // A record of the host's `attachments[]`, or null when its shape is wrong.
  function shape(r) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !ID.test(r.id)) return null;
    if (r.kind !== 'image' && r.kind !== 'text') return null;
    if (typeof r.display_name !== 'string' || !Number.isSafeInteger(r.size_bytes) || r.size_bytes < 0) return null;
    return { id: r.id, kind: r.kind, label: labelOf(r.display_name), file: teamFiles.shownName(r.display_name.replace(LINE_BREAKS, ' ')).slice(0, 200),
      mime: typeof r.mime_type === 'string' ? r.mime_type.slice(0, 100) : '', size: r.size_bytes };
  }
  // A peek's line as text: line separators become spaces, other control characters go.
  function peekLine(line) {
    let out = '';
    for (const ch of String(line)) {
      const code = ch.codePointAt(0);
      if (code === 10 || code === 13 || code === 0x85 || code === 0x2028 || code === 0x2029) out += ' ';
      else if ((code >= 32 && code !== 127) || code === 9) out += ch;
    }
    return out;
  }
  const meta = (rec) => jt('team.attach.meta', '{type} · {size}', { type: teamFiles.typeWord(rec.mime, rec.file), size: teamFiles.sizeText(rec.size) });
  const peekable = (rec) => rec.kind === 'text' && rec.size <= PEEK_MAX_BYTES;
  const viewerOf = () => { const v = globalThis.rendererImageViewerController; return v && typeof v.open === 'function' ? v : null; };

  function lineHtml(rec) {
    const id = escapeHtml(rec.id);
    const peek = peekable(rec) ? '<div class="team-peek" role="group" data-att-peek="' + id + '" data-att-sig="" aria-label="'
      + escapeHtml(jt('team.files.previewLabel', 'Preview {name}', { name: rec.label })) + '"></div>' : '';
    return '<div class="team-file" data-att-file="' + id + '"><span class="team-file__glyph" aria-hidden="true">' + teamFiles.FILE_GLYPH + '</span>'
      + '<span class="team-file__text"><span class="team-file__name" dir="auto" title="' + escapeHtml(rec.label) + '">' + escapeHtml(rec.label) + '</span>'
      + '<span class="team-file__meta">' + escapeHtml(meta(rec)) + '</span></span></div>' + peek;
  }
  function swap(el, html) {
    const holder = el.ownerDocument.createElement('template');
    holder.innerHTML = html;
    const node = holder.content.firstElementChild;
    if (node) el.replaceWith(node);
    return node;
  }

  // ------------------------------------------------------------ one conversation's files

  function createAttachments({ teamId, projectId, sessionId, call, online = () => true, changed = null } = {}) {
    const known = new Map(); // id -> shaped record, for every id html() has drawn (bounded)
    const status = new Map(); // picture id -> { state: 'loading' | 'shown' | 'failed' | 'gone' | 'file' }
    const cache = new Map(); // picture id -> data: URL
    const peeks = new Map(); // text id -> { state: 'loading' | 'shown' | 'failed' | 'gone' | 'notext', lines }
    const seen = new Map(); // id -> tick it was last near a viewport
    const views = new Map(); // root element -> { near: Set, scroll, frame, onScroll, onClick }
    const queue = [];
    let total = 0;
    let tick = 0;
    let running = 0;
    let gen = 0;
    let disposed = false;
    const isOnline = () => { try { return online() !== false; } catch { return false; } };
    const isPicture = (rec) => rec.kind === 'image' && (status.get(rec.id) || {}).state !== 'file';
    const isNear = (id) => { for (const v of views.values()) if (v.near.has(id)) return true; return false; };

    function remember(rec) {
      known.delete(rec.id);
      known.set(rec.id, rec);
      while (known.size > KNOWN_MAX) { const old = known.keys().next().value; known.delete(old); seen.delete(old); }
    }
    function html(ownerKey, attachments) {
      if (disposed || !Array.isArray(attachments)) return '';
      const rows = [];
      const ids = new Set();
      for (const item of attachments) {
        const rec = shape(item);
        if (!rec || ids.has(rec.id)) continue;
        ids.add(rec.id);
        rows.push(rec);
        if (rows.length === ROW_MAX) break;
      }
      if (!rows.length) return '';
      rows.forEach(remember);
      const pictures = rows.filter(isPicture);
      const owner = String(ownerKey);
      const keep = owner + '|' + rows.map((r) => r.id + (isPicture(r) ? 'p' : 'f')).join(',');
      return '<div class="team-files" role="group" aria-label="' + escapeHtml(jt('team.convFiles.label', 'Files')) + '" data-keep="' + escapeHtml(keep) + '" data-att-owner="' + escapeHtml(owner) + '">'
        + (pictures.length ? '<div class="team-imgs" data-many="' + (pictures.length > 1) + '">' + pictures.map((r) => '<div class="team-img" data-state="idle" data-att-frame="' + escapeHtml(r.id)
          + '" data-att-sig="idle"><span class="team-img__words"></span></div>').join('') + '</div>' : '')
        + rows.filter((r) => !isPicture(r)).map(lineHtml).join('') + '</div>';
    }

    // ---------------------------------------------------------- the cache

    function dropPicture(id) {
      if (cache.has(id)) { total -= cache.get(id).length; cache.delete(id); }
      status.delete(id);
    }
    // Keeps `url` under the bound by dropping pictures out of view, the one longest out of view first; false when it cannot.
    function put(id, url) {
      if (cache.has(id)) { total -= cache.get(id).length; cache.delete(id); }
      while (total + url.length > CACHE_MAX) {
        const victim = [...cache.keys()].filter((other) => !isNear(other)).sort((a, b) => (seen.get(a) || 0) - (seen.get(b) || 0))[0];
        if (victim === undefined) return false;
        dropPicture(victim);
      }
      cache.set(id, url);
      total += url.length;
      return true;
    }
    function trimPeeks() {
      while (peeks.size > PEEKS_MAX) {
        const victim = [...peeks.keys()].filter((id) => !isNear(id) && peeks.get(id).state !== 'loading').sort((a, b) => (seen.get(a) || 0) - (seen.get(b) || 0))[0];
        if (victim === undefined) return;
        peeks.delete(victim);
      }
    }

    // ---------------------------------------------------------- fetching

    function settle(job, answer) {
      const id = job.id;
      const reason = answer && answer.error && typeof answer.error.reason === 'string' ? answer.error.reason : '';
      const ok = Boolean(answer) && answer.ok === true;
      let notify = false;
      if (job.peek) {
        if (ok && Array.isArray(answer.lines)) { peeks.set(id, { state: 'shown', lines: answer.lines.filter((l) => typeof l === 'string').slice(0, 3).map(peekLine) }); trimPeeks(); }
        else if (reason === GONE) peeks.set(id, { state: 'gone' });
        else if (NOT_PEEKABLE.has(reason)) peeks.set(id, { state: 'notext' });
        else if (!isOnline()) peeks.delete(id); // asked again when back online
        else peeks.set(id, { state: 'failed' });
      } else if (ok && typeof answer.data_url === 'string' && answer.data_url.length <= CACHE_MAX && DATA_URL.test(answer.data_url) && put(id, answer.data_url)) status.set(id, { state: 'shown' });
      else if (reason === NOT_IMAGE) { status.set(id, { state: 'file' }); notify = true; }
      else if (reason === GONE) status.set(id, { state: 'gone' });
      else if (!isOnline()) status.delete(id);
      else status.set(id, { state: 'failed' });
      paintAll();
      if (notify && typeof changed === 'function') changed();
    }
    async function run(job) {
      running += 1;
      const rec = known.get(job.id);
      let answer;
      try {
        const payload = { team_id: teamId, project_id: projectId, session_id: sessionId, attachment_id: job.id };
        answer = await call(job.peek ? 'conversationAttachmentText' : 'conversationAttachmentImage', job.peek ? { ...payload, peek: true, name: rec ? rec.file : '' } : payload);
      } catch { answer = null; }
      running -= 1;
      if (!disposed && job.gen === gen) settle(job, answer);
      if (!disposed) pump();
    }
    function pump() {
      while (!disposed && running < AT_ONCE && queue.length) {
        const job = queue.shift();
        if (job.gen !== gen) continue;
        if (!isNear(job.id)) { (job.peek ? peeks : status).delete(job.id); continue; } // scrolled away while waiting: asked again when near
        void run(job);
      }
    }
    function ask(id) {
      const rec = known.get(id);
      if (!rec || typeof call !== 'function') return;
      if (rec.kind === 'image') {
        if (!isPicture(rec) || status.has(id) || cache.has(id)) return;
        status.set(id, { state: 'loading' });
        queue.push({ id, peek: false, gen });
      } else {
        if (!peekable(rec) || peeks.has(id)) return;
        peeks.set(id, { state: 'loading' });
        queue.push({ id, peek: true, gen });
      }
      pump();
    }

    // ---------------------------------------------------------- painting (inside the wrapper: the log's patch leaves it alone)

    function frameState(id) {
      if (cache.has(id)) return 'shown';
      const held = status.get(id);
      if (held && (held.state === 'gone' || held.state === 'failed')) return held.state;
      return isOnline() ? 'idle' : 'offline';
    }
    function frameHtml(rec, state, viewer, sig) {
      const id = escapeHtml(rec.id);
      if (state === 'shown') {
        if (viewer) {
          return actionButton({ plain: true, className: 'team-img', title: rec.label, dataset: { 'att-frame': rec.id, 'att-sig': sig, 'att-act': 'open' },
            ariaLabel: jt('team.files.pictureLabel', '{name}, picture, {size}. Open larger', { name: rec.label, size: teamFiles.sizeText(rec.size) }),
            trustedHtml: '<img alt="" decoding="async">' });
        }
        return '<div class="team-img" data-att-frame="' + id + '" data-att-sig="' + escapeHtml(sig) + '"><img alt="' + escapeHtml(rec.label) + '" decoding="async"></div>';
      }
      let words = '';
      let retry = '';
      if (state === 'failed') {
        words = jt('team.convFiles.failed', 'Could not show this picture.');
        const label = jt('team.convFiles.retryFor', 'Try again: {name}', { name: rec.label });
        retry = actionButton({ label: jt('team.chat.tryAgain', 'Try again'), variant: 'ghost', size: 'sm', ariaLabel: label, title: label, dataset: { 'att-act': 'retry', 'att-id': rec.id } });
      } else if (state === 'gone') words = jt('team.convFiles.gone', 'This file is no longer available.');
      else if (state === 'offline') words = jt('team.convFiles.offline', 'Offline. It will show when you are back online.');
      return '<div class="team-img" data-state="' + state + '" data-att-frame="' + id + '" data-att-sig="' + escapeHtml(sig) + '"' + (words ? ' role="group" aria-label="' + escapeHtml(rec.label) + '"' : '')
        + '><span class="team-img__words">' + escapeHtml(words) + retry + '</span></div>';
    }
    function paintFrame(el) {
      const id = el.dataset.attFrame;
      const rec = known.get(id);
      if (!rec) return;
      if ((status.get(id) || {}).state === 'file') { swap(el, lineHtml(rec)); return; } // main said it is not a picture
      const state = frameState(id);
      const viewer = state === 'shown' && viewerOf();
      const sig = state + (state === 'shown' ? (viewer ? ':open' : ':plain') : '');
      const node = el.dataset.attSig === sig ? el : swap(el, frameHtml(rec, state, viewer, sig));
      const img = state === 'shown' && node ? node.querySelector('img') : null;
      if (img && !img.getAttribute('src')) img.src = cache.get(id);
    }
    function paintPeek(el) {
      const held = peeks.get(el.dataset.attPeek);
      const hide = held ? held.state === 'failed' || held.state === 'notext' || held.state === 'gone' : !isOnline(); // offline: only a peek already read stays
      const text = held && held.state === 'shown' ? held.lines.join('\n') : '';
      const sig = (hide ? 'h' : 's') + text;
      if (el.dataset.attSig === sig) return;
      el.dataset.attSig = sig;
      el.hidden = hide;
      el.textContent = text;
    }
    function paint(rootEl) {
      for (const el of [...rootEl.querySelectorAll('[data-att-frame]')]) paintFrame(el);
      for (const el of rootEl.querySelectorAll('[data-att-peek]')) paintPeek(el);
    }
    function paintAll() { for (const el of views.keys()) if (el.isConnected) paint(el); }

    // ---------------------------------------------------------- roots: what is near, scrolling, clicks

    const frames = (rootEl, fn) => { const win = rootEl.ownerDocument.defaultView; return win && win.requestAnimationFrame ? win.requestAnimationFrame(fn) : setTimeout(fn, 16); };
    const unframe = (rootEl, id) => { const win = rootEl.ownerDocument.defaultView; if (win && win.cancelAnimationFrame) win.cancelAnimationFrame(id); else clearTimeout(id); };
    const scrollOf = (rootEl) => rootEl.closest(SCROLLERS) || rootEl.querySelector(SCROLLERS) || rootEl;

    function scan(rootEl) {
      const view = views.get(rootEl);
      if (disposed || !view || !rootEl.isConnected) return;
      const near = new Set();
      if (!rootEl.closest('[hidden]') && rootEl.querySelector('[data-att-frame], [data-att-peek]')) { // no layout read where there is nothing to show
        const box = view.scroll.getBoundingClientRect();
        const span = box.height || box.bottom - box.top || 0; // the viewport and one screen more, above and below
        for (const el of rootEl.querySelectorAll('[data-att-frame], [data-att-peek]')) {
          const r = el.getBoundingClientRect();
          if (r.bottom < box.top - span || r.top > box.bottom + span) continue;
          near.add(el.dataset.attFrame || el.dataset.attPeek);
        }
      }
      view.near = near;
      for (const id of near) seen.set(id, (tick += 1));
      if (isOnline()) for (const id of near) ask(id);
      paint(rootEl);
    }
    function open(button) {
      const viewer = viewerOf();
      if (!viewer) return;
      const owner = button.closest('[data-att-owner]');
      const items = [];
      let index = 0;
      for (const one of owner ? owner.querySelectorAll('[data-att-act="open"]') : [button]) {
        const rec = known.get(one.dataset.attFrame);
        const src = cache.get(one.dataset.attFrame);
        if (!rec || !src) continue;
        if (one === button) index = items.length;
        items.push({ kind: 'source', src, title: rec.label, caption: teamFiles.sizeText(rec.size), actions: {} }); // no save, no copy: nothing here can do them
      }
      if (items.length) Promise.resolve(viewer.open({ items, index, contextNode: button })).catch(() => false);
    }
    function click(rootEl, event) {
      const control = event.target && event.target.closest ? event.target.closest('[data-att-act]') : null;
      if (!control || !rootEl.contains(control) || control.disabled) return;
      if (control.dataset.attAct === 'open') open(control);
      else if (control.dataset.attAct === 'retry' && ID.test(control.dataset.attId || '')) {
        if ((status.get(control.dataset.attId) || {}).state === 'failed') status.delete(control.dataset.attId);
        for (const el of [...views.keys()]) scan(el);
      }
    }
    function release(rootEl, view) {
      rootEl.removeEventListener('click', view.onClick);
      if (view.scroll) view.scroll.removeEventListener('scroll', view.onScroll);
      if (view.frame) unframe(rootEl, view.frame);
      views.delete(rootEl);
    }
    function viewOf(rootEl) {
      let view = views.get(rootEl);
      if (!view) {
        view = { near: new Set(), scroll: null, frame: 0 };
        view.onScroll = () => { if (!view.frame && !disposed) view.frame = frames(rootEl, () => { view.frame = 0; scan(rootEl); }); };
        view.onClick = (event) => click(rootEl, event);
        rootEl.addEventListener('click', view.onClick);
        views.set(rootEl, view);
      }
      const scroll = scrollOf(rootEl);
      if (view.scroll !== scroll) {
        if (view.scroll) view.scroll.removeEventListener('scroll', view.onScroll);
        scroll.addEventListener('scroll', view.onScroll, { passive: true });
        view.scroll = scroll;
      }
      return view;
    }
    // After each draw of `rootEl`; with no argument, every root again (the team came back online).
    function hydrate(rootEl) {
      if (disposed) return;
      for (const [el, view] of [...views]) if (!el.isConnected) release(el, view);
      if (rootEl && typeof rootEl.querySelectorAll === 'function') { viewOf(rootEl); scan(rootEl); return; }
      for (const el of [...views.keys()]) { viewOf(el); scan(el); }
    }
    function dispose() {
      if (disposed) return;
      disposed = true;
      gen += 1;
      queue.length = 0;
      for (const [el, view] of [...views]) release(el, view);
      for (const map of [known, status, cache, peeks, seen]) map.clear();
      total = 0;
    }

    return { html, hydrate, dispose, _state: () => ({ cached: [...cache.keys()], total, running, queued: queue.length, peeks: peeks.size, views: views.size }) };
  }

  return { createAttachments, shape, CACHE_MAX, PEEKS_MAX, AT_ONCE, ROW_MAX, PEEK_MAX_BYTES };
});
