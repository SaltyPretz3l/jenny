/* Team tab: the files of a sent ask and of a side-thread reply, drawn in a Project Chat (row 223 L73/L74.2; row 259 C4).
 *
 * `createAttachments({ teamId, projectId, sessionId, call, online, changed })` -> `{ html(ownerKey, attachments), hydrate(rootEl), dispose() }`,
 * shared by the log and the thread panel. Pictures render in fixed frames (at most 4 per row, lazy-fetched within 1 screen,
 * 24 MiB cache, max 3 in flight) and open `rendererImageViewerController` with Save as and (non-GIF) Copy actions. Text files
 * render clickable preview buttons (with 3-line peek up to 64 KiB, inline full preview on click or `team:project-attachment-preview`
 * event), Copy, Download, and right-click context menus. Host text is untrusted: names are escaped, data URLs are validated. */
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
  const DATA_URL_PARTS = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;
  const ROW_MAX = 4;
  const PEEK_MAX_BYTES = 65536;
  const CACHE_MAX = 24 * 1024 * 1024; // characters of data: URL
  const PEEKS_MAX = 64;
  const TEXT_CACHE_MAX = 16;
  const AT_ONCE = 3; // main caps its reads at 3 as well
  const KNOWN_MAX = 1024;
  const NAME_SHOWN_MAX = 80;
  const GONE = 'attachment_reference_not_found';
  const NOT_IMAGE = 'team_attachment_not_image';
  const NOT_PEEKABLE = new Set(['team_attachment_not_text', 'team_attachment_too_large_for_peek']);
  const LINE_BREAKS = new RegExp('[' + String.fromCharCode(0x85, 0x2028, 0x2029) + ']', 'g');
  const SCROLLERS = '.team-conv__scroll, .team-col-thread__scroll';
  const DL_GLYPH = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v8M4.8 7.4 8 10.6l3.2-3.2M3 13.5h10"/></svg>';
  const IMAGE_TYPES = { 'image/png': ['png', () => jt('team.files.filterPng', 'PNG image')], 'image/jpeg': ['jpg', () => jt('team.files.filterJpeg', 'JPEG image')], 'image/webp': ['webp', () => jt('team.files.filterWebp', 'WebP image')] };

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
  const menuApi = () => (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null;
  const shellOf = (win) => (win && win.jennyShell) || (globalThis.window && globalThis.window.jennyShell) || globalThis.jennyShell || null;
  const toast = (text, tone = 'info') => { try { globalThis.rendererShellToast?.show?.(text, { tone }); } catch (_error) { /* best effort */ } };

  async function writeClipboardText(text, win) {
    const shell = shellOf(win);
    const navClip = (win && win.navigator && win.navigator.clipboard) || (globalThis.navigator && globalThis.navigator.clipboard);
    const write = (shell && shell.clipboard && typeof shell.clipboard.writeText === 'function' && shell.clipboard.writeText)
      || (navClip && typeof navClip.writeText === 'function' && ((v) => navClip.writeText(v))) || null;
    if (!write) return false;
    try { await write(String(text)); return true; } catch (_error) { return false; }
  }
  async function saveImage(rec, src, win) {
    const match = DATA_URL_PARTS.exec(String(src || ''));
    const shell = shellOf(win);
    if (!match || !shell || !shell.dialog || typeof shell.dialog.saveFile !== 'function') return { ok: false };
    const [ext, filterLabel] = IMAGE_TYPES[match[1]] || IMAGE_TYPES['image/png'];
    const filterName = filterLabel();
    try {
      const res = await shell.dialog.saveFile({ defaultName: rec.file || (rec.id + '.' + ext), title: jt('team.files.saveImageTitle', 'Save picture'),
        format: 'plain', filters: [{ name: filterName, extensions: [ext] }], content: match[2], encoding: 'base64' });
      return !res || res.canceled ? { ok: true, canceled: true } : { ok: true, path: String(res.path || '') };
    } catch (_error) { return { ok: false }; }
  }
  function decodeBase64Blob(mime, b64, win) {
    const BlobCtor = (win && win.Blob) || globalThis.Blob;
    if (!BlobCtor) return null;
    const bytes = typeof Buffer === 'function' ? Uint8Array.from(Buffer.from(b64, 'base64')) : Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    return new BlobCtor([bytes], { type: mime });
  }
  async function toPngBlob(src, mime, b64, win) {
    const raw = decodeBase64Blob(mime, b64, win);
    if (!raw || mime === 'image/png' || !win || !win.document || typeof win.Image !== 'function') return raw;
    return new Promise((resolve) => {
      const img = new win.Image();
      img.onload = () => {
        try {
          const canvas = win.document.createElement('canvas');
          canvas.width = img.naturalWidth || img.width || 1;
          canvas.height = img.naturalHeight || img.height || 1;
          const ctx = canvas.getContext && canvas.getContext('2d');
          if (!ctx || typeof canvas.toBlob !== 'function') { resolve(raw); return; }
          ctx.drawImage(img, 0, 0);
          canvas.toBlob((png) => resolve(png || raw), 'image/png');
        } catch (_error) { resolve(raw); }
      };
      img.onerror = () => resolve(raw);
      img.src = src;
    });
  }
  async function copyImage(rec, src, win) {
    const match = DATA_URL_PARTS.exec(String(src || ''));
    const clip = (win && win.navigator && win.navigator.clipboard) || (globalThis.navigator && globalThis.navigator.clipboard) || null;
    const ItemCtor = (win && win.ClipboardItem) || globalThis.ClipboardItem || null;
    if (!match || !clip || typeof clip.write !== 'function' || typeof ItemCtor !== 'function') return { ok: false };
    try {
      const blob = await toPngBlob(src, match[1], match[2], win);
      if (!blob) return { ok: false };
      await clip.write([new ItemCtor({ [blob.type || 'image/png']: blob })]);
      return { ok: true };
    } catch (_error) { return { ok: false }; }
  }
  function lineHtml(rec) {
    const id = escapeHtml(rec.id);
    const previewLabel = jt('team.files.previewLabel', 'Preview {name}', { name: rec.label });
    const copyLabel = jt('team.files.copy', 'Copy');
    const dlLabel = jt('team.files.download', 'Download');
    const openBtn = actionButton({ plain: true, className: 'team-file__open', ariaLabel: previewLabel, title: previewLabel, dataset: { 'att-act': 'preview', 'att-id': rec.id },
      trustedHtml: '<span class="team-file__name" dir="auto" title="' + escapeHtml(rec.label) + '">' + escapeHtml(rec.label) + '</span>' });
    const copyBtn = actionButton({ variant: 'ghost', size: 'sm', className: 'team-file__copy-btn', label: copyLabel, ariaLabel: copyLabel + ' ' + rec.label,
      title: jt('team.files.copyTitle', 'Copy text of {name}', { name: rec.label }), dataset: { 'att-act': 'copy-text', 'att-id': rec.id } });
    const dlBtn = actionButton({ variant: 'ghost', size: 'sm', className: 'team-file__dl-btn', ariaLabel: dlLabel + ' ' + rec.label,
      title: jt('team.files.downloadTitle', 'Download {name}. Jenny does not check what is inside a file.', { name: rec.label }),
      dataset: { 'att-act': 'download-text', 'att-id': rec.id }, trustedHtml: DL_GLYPH + escapeHtml(dlLabel) });
    const peek = peekable(rec) ? actionButton({ plain: true, className: 'team-peek', ariaLabel: previewLabel, title: previewLabel,
      dataset: { 'att-peek': rec.id, 'att-act': 'preview', 'att-id': rec.id, 'att-sig': '' }, trustedHtml: '' }) : '';
    return '<div class="team-file" data-att-file="' + id + '"><span class="team-file__glyph" aria-hidden="true">' + teamFiles.fileIcon(rec.label) + '</span>'
      + '<span class="team-file__text">' + openBtn + '<span class="team-file__meta">' + escapeHtml(meta(rec)) + '</span></span>'
      + '<span class="team-file__dl">' + copyBtn + dlBtn + '</span></div>' + peek + '<div class="team-att-preview" data-att-full="' + id + '" hidden></div>';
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
    const fullTexts = new Map(); // text id -> { state: 'loading' | 'shown' | 'failed' | 'gone' | 'notext', text, truncated, total_bytes }
    const fullInflight = new Map();
    const expanded = new Set();
    const seen = new Map(); // id -> tick it was last near a viewport
    const views = new Map(); // root element -> { near: Set, scroll, frame, onScroll, onClick, onContextMenu }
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
      const id = el.dataset.attPeek;
      const held = peeks.get(id);
      const hide = expanded.has(id) || (held ? held.state === 'failed' || held.state === 'notext' || held.state === 'gone' : !isOnline()); // offline: only a peek already read stays
      const text = held && held.state === 'shown' ? held.lines.join('\n') : '';
      const sig = (hide ? 'h' : 's') + text;
      if (el.dataset.attSig === sig) return;
      el.dataset.attSig = sig;
      el.hidden = hide;
      el.textContent = text;
    }
    function metaNote(doc, text, isStatus) {
      const p = doc.createElement('p');
      p.className = 'team-file__meta';
      if (isStatus) p.setAttribute('role', 'status');
      p.textContent = text;
      return p;
    }
    function paintFull(el) {
      const id = el.dataset.attFull;
      const openNow = expanded.has(id);
      const held = fullTexts.get(id);
      const sig = openNow ? (held ? held.state + ':' + (held.text ? held.text.length : 0) : 'idle') : 'closed';
      if (el.dataset.attFullSig === sig) return;
      el.dataset.attFullSig = sig;
      el.hidden = !openNow;
      el.textContent = '';
      if (!openNow) return;
      const doc = el.ownerDocument;
      if (!held || held.state === 'loading') { el.appendChild(metaNote(doc, jt('team.files.loadingPreview', 'Loading preview…'), true)); return; }
      if (held.state === 'shown') {
        const pre = doc.createElement('pre');
        pre.className = 'team-att-preview__body';
        pre.setAttribute('dir', 'auto');
        pre.textContent = held.text;
        el.appendChild(pre);
        if (held.truncated) el.appendChild(metaNote(doc, jt('team.files.previewTruncated', 'Showing the first part of this file. Download to view all of it.'), false));
        return;
      }
      const msg = held.state === 'gone' ? jt('team.convFiles.gone', 'This file is no longer available.')
        : held.state === 'notext' ? jt('team.files.notText', 'This file cannot be previewed as text.')
        : !isOnline() ? jt('team.convFiles.offline', 'Offline. It will show when you are back online.')
        : jt('team.files.previewFailed', 'Could not load this file.');
      el.appendChild(metaNote(doc, msg, true));
    }
    function paint(rootEl) {
      for (const el of [...rootEl.querySelectorAll('[data-att-frame]')]) paintFrame(el);
      for (const el of rootEl.querySelectorAll('[data-att-peek]')) paintPeek(el);
      for (const el of rootEl.querySelectorAll('[data-att-full]')) paintFull(el);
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
    function fetchFullText(id) {
      const rec = known.get(id);
      if (!rec || typeof call !== 'function') return Promise.resolve({ ok: false });
      const held = fullTexts.get(id);
      if (held && held.state === 'shown') return Promise.resolve({ ok: true, text: held.text, truncated: held.truncated, total_bytes: held.total_bytes });
      if (fullInflight.has(id)) return fullInflight.get(id);
      const mine = gen;
      fullTexts.set(id, { state: 'loading', text: '', truncated: false, total_bytes: rec.size });
      paintAll();
      const promise = Promise.resolve().then(() => call('conversationAttachmentText', { team_id: teamId, project_id: projectId, session_id: sessionId, attachment_id: id, name: rec.file }))
        .catch(() => null)
        .then((answer) => {
          fullInflight.delete(id);
          if (disposed || mine !== gen) return { ok: false };
          const reason = answer && answer.error && typeof answer.error.reason === 'string' ? answer.error.reason : '';
          if (answer && answer.ok === true && typeof answer.text === 'string') {
            fullTexts.delete(id);
            fullTexts.set(id, { state: 'shown', text: answer.text, truncated: Boolean(answer.truncated), total_bytes: Number(answer.total_bytes) || rec.size });
            while (fullTexts.size > TEXT_CACHE_MAX) fullTexts.delete(fullTexts.keys().next().value);
            paintAll();
            return { ok: true, text: answer.text, truncated: Boolean(answer.truncated), total_bytes: Number(answer.total_bytes) || rec.size };
          }
          if (reason === GONE) fullTexts.set(id, { state: 'gone' });
          else if (reason === 'team_attachment_not_text') fullTexts.set(id, { state: 'notext' });
          else if (!isOnline()) fullTexts.delete(id);
          else fullTexts.set(id, { state: 'failed' });
          paintAll();
          return { ok: false, reason };
        });
      fullInflight.set(id, promise);
      return promise;
    }

    async function copyText(id, win) {
      const res = await fetchFullText(id);
      if (!res.ok) { toast(jt('team.files.copyFailed', 'Could not copy this file.'), 'warning'); return false; }
      const ok = await writeClipboardText(res.text, win);
      toast(ok ? jt('team.preview.copied', 'Copied') : jt('team.preview.copyFailed', 'Could not copy'), ok ? 'info' : 'warning');
      return ok;
    }
    async function downloadText(id, win) {
      const rec = known.get(id);
      const shell = shellOf(win);
      if (!rec || !shell || !shell.dialog || typeof shell.dialog.saveFile !== 'function') {
        toast(jt('team.files.saveFailed', 'Could not download this file.'), 'warning');
        return { ok: false };
      }
      const res = await fetchFullText(id);
      if (!res.ok) { toast(jt('team.files.saveFailed', 'Could not download this file.'), 'warning'); return { ok: false }; }
      try {
        const saved = await shell.dialog.saveFile({ defaultName: rec.file || (rec.id + '.txt'), title: jt('team.files.download', 'Download'), format: 'plain', content: res.text });
        return !saved || saved.canceled ? { ok: true, canceled: true } : { ok: true, path: String(saved.path || '') };
      } catch (_error) { toast(jt('team.files.saveFailed', 'Could not download this file.'), 'warning'); return { ok: false }; }
    }
    function togglePreview(control, id) {
      const rec = known.get(id);
      if (!rec) return;
      const win = control && control.ownerDocument ? control.ownerDocument.defaultView : globalThis;
      const Ev = (win && win.CustomEvent) || globalThis.CustomEvent;
      if (control && typeof Ev === 'function') {
        const ev = new Ev('team:project-attachment-preview', { bubbles: true, cancelable: true, detail: { teamId, projectId, sessionId, attachment: rec, fetchText: () => fetchFullText(id) } });
        if (control.dispatchEvent(ev) === false) return;
      }
      if (expanded.has(id)) { expanded.delete(id); paintAll(); return; }
      expanded.add(id);
      paintAll();
      void fetchFullText(id);
    }
    function open(button) {
      const viewer = viewerOf();
      if (!viewer) return;
      const win = button && button.ownerDocument ? button.ownerDocument.defaultView : globalThis;
      const owner = button.closest('[data-att-owner]');
      const items = [];
      let index = 0;
      for (const one of owner ? owner.querySelectorAll('[data-att-act="open"]') : [button]) {
        const rec = known.get(one.dataset.attFrame);
        const src = cache.get(one.dataset.attFrame);
        if (!rec || !src) continue;
        if (one === button) index = items.length;
        const isGif = String(rec.mime || '').toLowerCase() === 'image/gif';
        items.push({ kind: 'source', src, title: rec.label, caption: teamFiles.sizeText(rec.size),
          actions: { 'save-as': () => saveImage(rec, src, win), ...(isGif ? {} : { copy: () => copyImage(rec, src, win) }) } });
      }
      if (items.length) Promise.resolve(viewer.open({ items, index, contextNode: button })).catch(() => false);
    }
    function click(rootEl, event) {
      const control = event.target && event.target.closest ? event.target.closest('[data-att-act]') : null;
      if (!control || !rootEl.contains(control) || control.disabled) return;
      const win = rootEl.ownerDocument ? rootEl.ownerDocument.defaultView : globalThis;
      const act = control.dataset.attAct;
      const id = control.dataset.attId || '';
      if (act === 'open') open(control);
      else if (act === 'preview' && ID.test(id)) togglePreview(control, id);
      else if (act === 'copy-text' && ID.test(id)) void copyText(id, win);
      else if (act === 'download-text' && ID.test(id)) void downloadText(id, win);
      else if (act === 'retry' && ID.test(id)) {
        if ((status.get(id) || {}).state === 'failed') status.delete(id);
        for (const el of [...views.keys()]) scan(el);
      }
    }
    function onContextMenu(rootEl, event) {
      const menu = menuApi();
      const target = event.target && event.target.closest ? event.target : null;
      if (disposed || !menu || typeof menu.show !== 'function' || !target || !rootEl.contains(target)) return;
      const win = rootEl.ownerDocument ? rootEl.ownerDocument.defaultView : globalThis;
      const frameEl = target.closest('[data-att-frame]');
      if (frameEl && rootEl.contains(frameEl)) {
        const id = frameEl.dataset.attFrame;
        const rec = known.get(id);
        const src = cache.get(id);
        if (!rec || !src) return;
        event.preventDefault();
        event.stopPropagation();
        const isGif = String(rec.mime || '').toLowerCase() === 'image/gif';
        const items = [
          { value: 'view', label: jt('team.files.viewImage', 'View image'), disabled: !viewerOf(), action: () => open(frameEl) },
          ...(isGif ? [] : [{ value: 'copy', label: jt('team.files.copyImage', 'Copy'), action: () => void copyImage(rec, src, win).then((r) => toast(r.ok ? jt('imageViewer.copied', 'Image copied') : jt('shell.runtime.artifactCopyFailed', 'Could not copy the image.'), r.ok ? 'info' : 'warning')) }]),
          { value: 'download', label: jt('team.files.download', 'Download'), action: () => void saveImage(rec, src, win) },
        ];
        menu.show({ anchorX: event.clientX, anchorY: event.clientY, rootEl, ariaLabel: rec.label, restoreFocusTo: frameEl, items });
        return;
      }
      const fileEl = target.closest('[data-att-file], [data-att-peek], [data-att-full]');
      if (!fileEl || !rootEl.contains(fileEl)) return;
      const id = fileEl.dataset.attFile || fileEl.dataset.attPeek || fileEl.dataset.attFull || '';
      const rec = known.get(id);
      if (!rec) return;
      if (fileEl.hasAttribute('data-att-full') && win && typeof win.getSelection === 'function' && String(win.getSelection() || '').trim()) return;
      event.preventDefault();
      event.stopPropagation();
      const openNow = expanded.has(id);
      menu.show({ anchorX: event.clientX, anchorY: event.clientY, rootEl, ariaLabel: rec.label, restoreFocusTo: fileEl, items: [
        { value: 'preview', label: openNow ? jt('team.files.hidePreview', 'Hide preview') : jt('team.files.openPreview', 'Open preview'), action: () => togglePreview(fileEl, id) },
        { value: 'copy', label: jt('team.files.copy', 'Copy'), action: () => void copyText(id, win) },
        { value: 'download', label: jt('team.files.download', 'Download'), action: () => void downloadText(id, win) },
      ] });
    }
    function release(rootEl, view) {
      rootEl.removeEventListener('click', view.onClick);
      rootEl.removeEventListener('contextmenu', view.onContextMenu);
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
        view.onContextMenu = (event) => onContextMenu(rootEl, event);
        rootEl.addEventListener('click', view.onClick);
        rootEl.addEventListener('contextmenu', view.onContextMenu);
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
      for (const map of [known, status, cache, peeks, fullTexts, fullInflight, seen]) map.clear();
      expanded.clear();
      total = 0;
    }

    return { html, hydrate, dispose, _state: () => ({ cached: [...cache.keys()], total, running, queued: queue.length, peeks: peeks.size, views: views.size }) };
  }

  return { createAttachments, shape, CACHE_MAX, PEEKS_MAX, AT_ONCE, ROW_MAX, PEEK_MAX_BYTES };
});
