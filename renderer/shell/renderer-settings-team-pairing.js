/* Settings > Team (row 218): the owner's pairing code, the invite as a picture, and the join box (a code, an invite or
 * a picture). State is in memory only: the code (a ten-minute password) goes when its pairing ends or the page is left. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-settings-team-strings'), require('./renderer-settings-team-view'));
    return;
  }
  root.rendererSettingsTeamPairing = factory(root.rendererSettingsTeamStrings, root.rendererSettingsTeamView);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, view) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const OPEN = new Set(['open', 'handed_over']);
  const DIGITS = 15;
  const CODE = /^\d{15}$/;
  const INVITE = /^jteam\d+_/;
  const PREVIEW_MS = 300;
  const COPIED_MS = 1500;
  const QR_SRC = 'renderer/team/renderer-team-qr.js';

  const fresh = () => ({ held: null, modalOpen: false, dropped: '', revealing: '', timer: 0, vis: null, preview: null, previewTimer: 0, read: null, picture: null, copiedTimer: 0 });
  let st = fresh();
  let qrLoad = null;

  function inv() { return globalThis.inventory || {}; }
  function hidden() { return Boolean(globalThis.document && globalThis.document.hidden); }

  // ----------------------------------------------------------------- pattern

  // Sixteen cells in a 4 x 4 grid; the timing of each comes from its value, so two PCs that agree on the code show one pattern.
  function patternHtml(pattern) {
    if (!Array.isArray(pattern) || pattern.length !== 16 || !pattern.every((v) => Number.isInteger(v) && v >= 0 && v <= 15)) return '';
    return '<div class="team-pair__pattern" aria-hidden="true" title="' + escapeHtml(jt('settings.team.pair.pattern', 'The same pattern shows on both PCs')) + '">'
      + pattern.map((v) => '<i style="animation-delay:-' + (v * 0.22).toFixed(2) + 's;--pair-hue:' + (v % 4) + '"></i>').join('') + '</div>';
  }

  // ------------------------------------------------------- the owner's code

  // The pairing shown now: the held code with the host's record of it (the record may be a push behind the answer that
  // made the code), or the record alone while the code is fetched again. The code goes when its pairing leaves 'open'.
  function current(host) {
    const record = (host && host.pairing) || null;
    if (st.held && (!host || host.state !== 'running' || (record && record.pair_id === st.held.pairId && !OPEN.has(record.state)))) {
      st.held = null;
      st.modalOpen = false;
    }
    const held = st.held;
    const mine = held && record && record.pair_id === held.pairId ? record : null;
    const open = held ? (mine || { state: 'open', expires_at: held.expiresAt, refused: 0, network: held.network })
      : record && OPEN.has(record.state) && record.pair_id !== st.dropped ? record : null;
    if (!open) st.modalOpen = false;
    return { held, open, ended: !held && !open && record ? record.state : '' };
  }

  function leftText(expiresAt) {
    const secs = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    return jt('settings.team.pair.left', '{time} left', { time: Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') });
  }

  function countText(n) {
    return n === 1 ? jt('settings.team.pair.once', 'once') : n === 2 ? jt('settings.team.pair.twice', 'twice') : jt('settings.team.pair.times', '{count} times', { count: n });
  }

  function blockHtml(now) {
    const { held, open } = now;
    const refused = open.refused > 0
      ? '<p class="team-pair__warn" role="status"><span class="status-dot status-dot--warn" aria-hidden="true"></span>'
        + escapeHtml(jt('settings.team.pair.refused', 'A PC without the code tried to connect, {count}. The code still works. If nobody near you is trying to join, press Cancel.', { count: countText(open.refused) })) + '</p>'
      : '';
    return '<div class="team-pair" data-team-pair>' + patternHtml(held.pattern) + '<div class="team-pair__main">'
      + '<output class="team-pair__code" aria-label="' + escapeHtml(jt('settings.team.pair.codeLabel', 'Pairing code')) + '">' + grouped(held.code).split(' ').map((g) => '<span>' + escapeHtml(g) + '</span>').join('') + '</output>'
      + '<p class="team-pair__note">' + escapeHtml(jt('settings.team.pair.read', 'Read these digits to them. They type them under “Join a team”.'))
      // The time is filled in after the page is written (`after`), so a ticking clock never makes the page differ.
      + (Number.isFinite(open.expires_at) ? ' <span class="team-pair__left"></span>' : '') + '</p>'
      + (open.network ? '<p class="team-pair__note">' + escapeHtml(jt('settings.team.pair.network', 'This code is for the network at {address}.', { address: open.network })) + '</p>' : '')
      + refused + '</div></div>';
  }

  // The row "Someone on this network" (fixed height): Show code + Cancel while open, else Show a code and any end note.
  // `team`: the hosted team; the row works only on the PC that runs it, while it runs.
  function pairRows(vm, team) {
    const here = Boolean(vm.hosting && vm.host && vm.host.team_id === team.team_id);
    const now = current(here ? vm.host : null);
    const control = now.open
      ? '<div class="team-set-inline">' + view.button(vm, 'pair-show', jt('settings.team.pair.showAgain', 'Show code'))
        + view.button(vm, 'pair-cancel', jt('settings.team.pair.cancel', 'Cancel')) + '</div>'
      : view.button(vm, 'pair-open', jt('settings.team.pair.open', 'Show a code'), { variant: 'primary', disabled: !here });
    const row = inv().settingsField({ id: 'teamPairRow', variant: 'row', label: jt('settings.team.pair.row', 'Someone on this network'),
      help: jt('settings.team.pair.help', 'Read them a code. It works once, for ten minutes.'),
      ...(here ? {} : { reason: jt('settings.team.pair.elsewhere', 'Only on the PC that runs the team.') }), controlHtml: control });
    const ended = now.ended === 'used' ? jt('settings.team.pair.used', 'The code was used. Admit them below when their key matches.')
      : now.ended === 'expired' ? jt('settings.team.pair.expired', 'The code ran out. Show a new one if they still need it.') : '';
    return row + view.note(ended);
  }

  function modalSpec(vm, _data, ctx, m) {
    if (!st.modalOpen || !vm.hosting || !vm.online || !vm.hosted || !vm.hosted.owner || !vm.host || vm.host.team_id !== vm.hosted.team.team_id) {
      st.modalOpen = false;
      return null;
    }
    const now = current(vm.host);
    if (!st.modalOpen || !now.held || !now.open) return null;
    return {
      key: 'pair:' + now.held.pairId,
      title: jt('settings.team.pair.codeLabel', 'Pairing code'),
      bodyHtml: blockHtml(now),
      actions: [
        m.action('pair-cancel', jt('settings.team.pair.cancelPairing', 'Cancel pairing'), { variant: 'secondary', busyKey: 'pair-cancel' }),
        { id: 'close', label: jt('common.close', 'Close'), variant: 'primary' },
      ],
      initialFocus: 'close',
      onAction: (id) => { if (id === 'pair-cancel') { void cancel(ctx); return true; } },
      onClose: () => { st.modalOpen = false; ctx.render(); },
      restoreFocus: m.focusAny(['[data-team-action="pair-show"]', '[data-team-action="pair-open"]', '#teamGroup-invite']),
    };
  }

  async function open(ctx) {
    const s = st;
    const role = ctx.drafts().inviteRole === 'read_only' ? 'read_only' : 'member';
    st.dropped = '';
    await ctx.run('pair-open', 'invite', async () => {
      const answer = await ctx.call('hostPairOpen', { role });
      if (!answer.ok) return { ...answer, error: { ...answer.error, host: true } };
      const p = answer.pairing || {};
      if (s === st && CODE.test(p.code)) {
        st.held = { pairId: p.pair_id, code: p.code, pattern: p.pattern, network: p.network, expiresAt: p.expires_at };
        st.modalOpen = true;
      }
      return answer;
    });
  }

  async function cancel(ctx) {
    const now = current(ctx.data().host);
    const pairId = now.held ? now.held.pairId : now.open ? now.open.pair_id : '';
    if (!pairId) return;
    st.dropped = pairId;
    st.held = null;
    st.modalOpen = false;
    await ctx.run('pair-cancel', 'invite', () => ctx.call('hostPairCancel', { pair_id: pairId }));
  }

  // The user asked to show an already-open pairing whose code this page does not hold: fetch it from the host once.
  function reveal(pairId, ctx) {
    const s = st;
    st.revealing = pairId;
    void ctx.call('hostPairReveal', { pair_id: pairId }).then((answer) => {
      if (s !== st) return;
      st.revealing = '';
      const record = ctx.data().host && ctx.data().host.pairing;
      if (!st.modalOpen || st.dropped === pairId || !answer || !answer.ok || !CODE.test(answer.code) || !record || record.pair_id !== pairId || !OPEN.has(record.state)) {
        st.modalOpen = false;
        return;
      }
      st.held = { pairId, code: answer.code, pattern: answer.pattern, network: record.network, expiresAt: record.expires_at };
      ctx.render();
    }, () => { if (s === st) { st.revealing = ''; st.modalOpen = false; } });
  }

  // ---------------------------------------------------------------- countdown

  function leftEl(ctx) {
    const mount = ctx.modalMount && ctx.modalMount();
    return (mount && mount.querySelector('.team-pair__left')) || (ctx.body() && ctx.body().querySelector('.team-pair__left')) || null;
  }

  function stopTick() {
    clearInterval(st.timer);
    st.timer = 0;
  }

  function tick(ctx) {
    const left = leftEl(ctx);
    const now = current(ctx.data().host);
    if (!left || !now.open || hidden()) { stopTick(); return; }
    left.textContent = leftText(now.open.expires_at);
    if (now.open.expires_at <= Date.now()) stopTick();
  }

  // After each page write: fetch a code requested by Show code if not yet held; tick the countdown once a second while
  // its modal is on screen and the page is visible.
  function after(ctx) {
    const host = ctx.data().host;
    const record = host && host.pairing;
    if (st.modalOpen && host && host.state === 'running' && record && OPEN.has(record.state) && !st.held && st.dropped !== record.pair_id && st.revealing !== record.pair_id) reveal(record.pair_id, ctx);
    if (!st.vis && globalThis.document) {
      const s = st;
      st.vis = () => { if (s === st && !hidden()) after(ctx); };
      globalThis.document.addEventListener('visibilitychange', st.vis);
    }
    if (!leftEl(ctx)) { stopTick(); return; }
    tick(ctx);
    if (!st.timer && !hidden()) st.timer = setInterval(() => tick(ctx), 1000);
  }

  // ------------------------------------------------------------------ picture

  function loadQr() {
    if (!qrLoad) {
      const g = globalThis;
      const ready = () => Boolean(g.jennyTeamQr);
      const loader = g.scriptLoaderUtils;
      const loaded = ready() ? Promise.resolve(true) : Promise.resolve(loader && typeof loader.ensureScript === 'function' ? loader.ensureScript({ src: QR_SRC, isReady: ready }) : false);
      qrLoad = loaded.then((ok) => (ok && ready() ? g.jennyTeamQr.ensure() : false)).then((ok) => (ok ? g.jennyTeamQr : null)).catch(() => null)
        .then((qr) => { if (!qr) qrLoad = null; return qr; });
    }
    return qrLoad;
  }

  const pictureOf = (reveal) => (reveal && st.picture && st.picture.code === reveal.code ? st.picture : null);

  // "Show as picture" after Copy on a revealed invite; where the picture could not be made, that sentence instead.
  function pictureButton(vm, reveal) {
    const p = pictureOf(reveal);
    if (p && p.state === 'failed') return '<span class="team-set-person__fact" role="status">' + escapeHtml(jt('settings.team.pair.pictureFailed', 'The picture could not be made.')) + '</span>';
    return view.button(vm, 'pair-picture', p && p.open ? jt('settings.team.pair.hidePicture', 'Hide picture') : jt('settings.team.pair.showPicture', 'Show as picture'),
      { ariaExpanded: Boolean(p && p.open), disabled: Boolean(p && p.state === 'loading') });
  }

  function pictureBlock(vm, reveal) {
    const p = pictureOf(reveal);
    if (!p || !p.open || p.state !== 'ready') return '';
    return '<div class="team-qr">' + p.svg + '<div class="team-qr__side"><p class="team-qr__note">'
      + escapeHtml(jt('settings.team.pair.pictureNote', 'The same invite as a picture. Send it like a photo; they drop it on “Join a team”. A screenshot of it works too.')) + '</p>'
      + '<div class="team-set-inline">' + view.button(vm, 'pair-copy-picture', p.copied ? jt('common.copied', 'Copied') : jt('settings.team.pair.copyPicture', 'Copy picture'))
      + view.button(vm, 'pair-save-picture', jt('settings.team.pair.savePicture', 'Save picture…')) + '</div>' + view.note(p.said) + '</div></div>';
  }

  async function togglePicture(ctx) {
    const reveal = ctx.reveal();
    if (!reveal || reveal.kind !== 'invite') return;
    const was = pictureOf(reveal);
    if (was && was.state === 'ready') { was.open = !was.open; ctx.render(); return; }
    const s = st;
    const p = { code: reveal.code, open: true, state: 'loading', svg: '', png: null, said: '', copied: false };
    st.picture = p;
    ctx.render();
    try {
      const qr = await loadQr();
      p.svg = qr.drawInvite(reveal.code, { label: jt('settings.team.pair.pictureLabel', 'The invite as a QR code') }).svg;
      p.state = 'ready';
    } catch (_error) {
      p.state = 'failed';
    }
    if (s === st) ctx.render();
  }

  function toBase64(bytes) {
    let text = '';
    for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(at, at + 0x8000));
    return globalThis.btoa(text);
  }

  // Copy picture and Save picture…: both start from the same PNG, made once.
  async function sharePicture(kind, ctx) {
    const p = pictureOf(ctx.reveal());
    if (!p || p.state !== 'ready') return;
    const s = st;
    const w = globalThis.window || globalThis;
    p.said = '';
    try {
      if (!p.png) p.png = await (await loadQr()).toPngBlob(p.svg, 640);
      if (kind === 'copy') {
        await w.navigator.clipboard.write([new w.ClipboardItem({ 'image/png': p.png })]);
        p.copied = true;
        clearTimeout(st.copiedTimer);
        st.copiedTimer = setTimeout(() => { p.copied = false; if (s === st) ctx.render(); }, COPIED_MS);
      } else {
        await w.jennyShell.dialog.saveFile({ defaultName: 'jenny-team-invite.png', title: jt('settings.team.pair.saveTitle', 'Save invite picture'), format: 'plain',
          filters: [{ name: jt('board.export.filterPng', 'PNG image'), extensions: ['png'] }], content: toBase64(new Uint8Array(await p.png.arrayBuffer())), encoding: 'base64' });
      }
    } catch (_error) {
      p.said = kind === 'copy' ? jt('settings.team.pair.copyFailed', 'The picture could not be copied.') : jt('settings.team.pair.saveFailed', 'The picture could not be saved.');
    }
    if (s === st) ctx.render();
  }

  // ----------------------------------------------------------------- join box

  const digitsOf = (text) => { const d = String(text).replace(/[\s-]/g, ''); return /^\d+$/.test(d) ? d : ''; };
  // Digits are shown in threes as they are typed, at most fifteen; anything else is left as it is.
  const grouped = (text) => { const d = digitsOf(text); return d ? d.slice(0, DIGITS).replace(/(\d{3})(?=\d)/g, '$1 ') : text; };

  function readText(reason) {
    switch (reason) {
      case 'too_large': return jt('settings.team.pair.pictureTooLarge', 'That picture is too large.');
      case 'no_code': return jt('settings.team.pair.pictureNoCode', 'No code found in that picture.');
      case 'not_invite': return jt('settings.team.pair.pictureNotInvite', 'That picture holds a code, but not a team invite.');
      default: return jt('settings.team.pair.pictureNotImage', 'That file is not a picture Jenny can read.');
    }
  }

  // The line under the box: what it recognised, with the pattern beside a full code once the host-side check answered.
  function seenInner(text) {
    const say = (line, pattern = '') => pattern + '<p class="team-set-person__hint" role="status">' + escapeHtml(line) + '</p>';
    const value = String(text || '').trim();
    if (st.read && !st.read.ok) return say(readText(st.read.reason));
    if (st.read && st.read.text === value) return say(jt('settings.team.pair.seenPicture', 'Invite found in the picture. Jenny asks that team to let you in.'));
    if (INVITE.test(value)) return say(jt('settings.team.pair.seenInvite', 'Invite. Jenny asks that team to let you in.'));
    const digits = digitsOf(value);
    if (!digits) return '';
    if (digits.length < DIGITS) return say(jtn('settings.team.pair.more', DIGITS - digits.length, {}, '{count} more digit.', '{count} more digits.'));
    const p = st.preview && st.preview.digits === digits.slice(0, DIGITS) ? st.preview : null;
    return p && p.error ? say(words.errorText(p.error)) : say(jt('settings.team.pair.seenCode', 'Pairing code. Jenny looks for the team on this network.'), p ? patternHtml(p.pattern) : '');
  }

  const joinSeen = (text) => '<div class="team-join__seen" data-team-join-seen>' + seenInner(text) + '</div>';

  // What Join sends: `{ code }` (digits only) or `{ invite }`; else `{ reason }`, said in the box's group.
  function joinArg(text) {
    const value = String(text || '').trim();
    if (!value || value.length > 512) return { reason: 'team_invite_malformed' };
    const digits = digitsOf(value);
    if (!digits) return { invite: value };
    return digits.length === DIGITS ? { code: digits } : { reason: 'team_pair_code_invalid' };
  }

  async function preview(digits, ctx, s) {
    const answer = await ctx.call('pairPreview', { code: digits });
    if (s !== st) return;
    st.preview = answer.ok ? { digits, pattern: answer.pattern } : { digits, error: answer.error };
    ctx.render();
  }

  // Typing in the box: group the digits, say what was recognised (in place: a redraw would cost the field its caret),
  // and ask for the pattern once a full code has rested for a moment. The page's draft takes the grouped text after this.
  function onInput(event, ctx) {
    const el = event.target;
    if (!el || el.id !== 'teamInviteCode') return;
    const text = grouped(el.value);
    if (text !== el.value) el.value = text;
    st.read = null;
    clearTimeout(st.previewTimer);
    const digits = digitsOf(text);
    if (digits.length === DIGITS && !(st.preview && st.preview.digits === digits)) {
      const s = st;
      st.previewTimer = setTimeout(() => { void preview(digits, ctx, s); }, PREVIEW_MS);
    }
    const seen = el.closest('[data-team-group="join"]') && el.closest('[data-team-group="join"]').querySelector('[data-team-join-seen]');
    if (seen) seen.innerHTML = seenInner(text);
  }

  async function readFile(file, ctx) {
    const s = st;
    const qr = await loadQr();
    const result = qr ? await qr.readPicture(file) : { ok: false, reason: 'not_image' };
    if (s !== st) return;
    st.read = result.ok ? { ok: true, text: result.text } : { reason: result.reason };
    if (result.ok) ctx.drafts().invite = result.text;
    ctx.render(result.ok); // forced: the box was typed in place, so the last page written may already read this invite
  }

  async function choose(ctx) {
    const g = globalThis;
    const ready = () => typeof g.inventoryFileInput === 'function';
    if (!ready() && g.scriptLoaderUtils && typeof g.scriptLoaderUtils.ensureScript === 'function') {
      await g.scriptLoaderUtils.ensureScript({ src: 'renderer/inventory/file-input.js', isReady: ready });
    }
    const make = ready() ? g.inventoryFileInput : typeof require === 'function' ? require('../inventory/file-input') : null;
    if (typeof make !== 'function') return;
    const input = make(ctx.body().ownerDocument, { accept: 'image/*' });
    input.addEventListener('change', () => { if (input.files && input.files[0]) void readFile(input.files[0], ctx); });
    input.click();
  }

  // A picture pasted or dropped on the join group is read like one chosen.
  function onFile(event, ctx) {
    if (!event.target.closest || !event.target.closest('[data-team-group="join"]')) return;
    const transfer = event.type === 'paste' ? event.clipboardData : event.dataTransfer;
    if (event.type === 'dragover') { if (transfer && Array.from(transfer.types || []).includes('Files')) event.preventDefault(); return; }
    const files = transfer && transfer.files ? Array.from(transfer.files) : [];
    const file = files.find((item) => /^image\//.test(item.type)) || (event.type === 'drop' ? files[0] : null);
    if (!file) return;
    event.preventDefault();
    void readFile(file, ctx);
  }

  // ------------------------------------------------------------------- events

  function onClick(event, ctx) {
    const button = event.target.closest && event.target.closest('[data-team-action]');
    if (!button || button.disabled) return false;
    switch (button.dataset.teamAction) {
      case 'pair-open': void open(ctx); return true;
      case 'pair-show': st.modalOpen = true; ctx.render(); return true;
      case 'pair-cancel': void cancel(ctx); return true;
      case 'pair-picture': void togglePicture(ctx); return true;
      case 'pair-copy-picture': void sharePicture('copy', ctx); return true;
      case 'pair-save-picture': void sharePicture('save', ctx); return true;
      case 'join-picture': void choose(ctx); return true;
      default: return false;
    }
  }

  // Leaving the page drops the code, the picture and every timer.
  function reset() {
    stopTick();
    clearTimeout(st.previewTimer);
    clearTimeout(st.copiedTimer);
    if (st.vis && globalThis.document) globalThis.document.removeEventListener('visibilitychange', st.vis);
    st = fresh();
  }

  return { pairRows, modalSpec, pictureButton, pictureBlock, joinSeen, joinArg, onClick, onInput, onFile, after, reset };
});
