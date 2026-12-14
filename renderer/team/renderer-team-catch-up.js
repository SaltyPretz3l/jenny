/* Catch me up (row 223 Phase 4, renderer): a private recap of a chat, asked from a header button and held in memory only.
 *
 * - `buttonHtml`: the header's `.team-icon-btn` (icon and label), first in the header's actions. Greyed, never hidden, with
 *   the reason as its title: a project reader, a read-only member, a direct message, an archived channel, an offline team.
 *   `channelButton(vm)` is the channel header's (the view model of renderer-team-tab-view.js).
 * - `createCatchUp`: one scope's controller (a Project Chat, a channel's main timeline, a channel thread). A press calls
 *   `projectCatchUp` or `chatCatchUp`; while it waits a `.team-live-line` above the box says where it stands (Dismiss on it);
 *   on `done` the private card (`.team-recap`) stands in the same slot, directly above the box. Frames come on the chat push
 *   channel (`type: 'catch_up'`); only this controller's own `catch_up_id` is read and the listener exists only while a recap
 *   is held. One recap per scope: a new press replaces it; Dismiss, leaving the scope or a reload drops it. Nothing is stored:
 *   no draft, no local storage, no log line. The recap's words are model output: they go through the team markdown
 *   sanitizer (renderer-team-message-row.js), never into markup as they are.
 * - Dismiss on a recap that is still being written also stops it on the host (`chatCatchUpCancel` / `projectCatchUpCancel`, once,
 *   its answer ignored; a Dismiss before the id arrived stops it when the id does). A recap the host ended as cancelled leaves
 *   no card and no sentence. A recap whose end never came (a stream that was lost) ends itself with a sentence at the host's time
 *   bound and ten seconds, and at once when the team is no longer online.
 * - The channel's main timeline has no controller of its own in the tab (its frame and click routing are other files): its
 *   header button carries its ids, and the pane the button is drawn in (`.team-main`) gets one click listener, once, which finds
 *   the scope's controller from the button; no listener is added to the document. A controller whose frame was written again
 *   (the channel was left) drops itself at the next look.
 * Other renderer modules are found at call time (the app's global, else the file under Node). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-common'));
    return;
  }
  root.rendererTeamCatchUp = factory(root.rendererTeamCommon);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (common) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const actionButton = (o) => {
    const primitive = (globalThis.inventory || 0).actionButton || require('../inventory/action-button');
    return (primitive.actionButton || primitive)(o);
  };

  const ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4h10M3 8h7M3 12h5"></path><path d="M12 10.5l1.5 1.5 2-2.5"></path></svg>';
  // The host's LIMITS.CATCH_UP_MAX_CHARS (server/team/collab-contract.js), in code points as the host counts them.
  const TEXT_MAX_CHARS = 4000;
  // The host's LIMITS.JENNY_TURN_MAX_MS (five minutes: a recap's wall clock) and ten seconds: past it no frame can still come.
  const RECAP_BOUND_MS = 5 * 60_000 + 10_000;
  const EARLY_MAX = 8; // frames that come before the call's answer names their id
  const SOURCES = new Set(['conversation', 'thread', 'window']);
  const SEP = '\u0000';
  const titleText = () => jt('team.catchUp.title', 'Catch me up: a private recap of this chat, written on a shared GPU');

  const { load, isolate, ordinal } = common;
  // At most `max` code points: a surrogate pair is never cut in two.
  function cutPoints(text, max) {
    if (text.length <= max) return text;
    const chars = Array.from(text);
    return chars.length > max ? chars.slice(0, max).join('') : text;
  }
  const failedText = () => jt('team.catchUp.failed', 'Jenny couldn’t finish this recap. Nothing was saved.');
  const interruptedText = () => jt('team.catchUp.interrupted', 'The recap was interrupted. Ask again.');
  function errorText(error) {
    if (error && error.reason === 'team_jenny_failed') return failedText();
    if (error && error.reason === 'team_jenny_busy') return jt('team.catchUp.busy', 'Your last recap here is still being written. Try again when it is done.');
    // The shared table leaves this reason to each surface (the GPU use page words it as the server not reached).
    if (error && error.reason === 'team_pool_unavailable') return jt('team.catchUp.poolUnavailable', 'No shared GPU is running on this team right now. Try again when a teammate’s PC is on.');
    const pool = common.poolFailText(error && error.reason);
    if (pool) return pool;
    const words = load('rendererSettingsTeamStrings', '../shell/renderer-settings-team-strings');
    if (!words) return '';
    // A reason with no sentence of its own reads as the recap's failure, never as "unknown".
    const known = error && (error.code || (Array.isArray(words._reasons) && words._reasons.includes(error.reason)));
    return known ? words.errorText(error) : failedText();
  }

  // ------------------------------------------------------------------ rights and the button

  /** Why the button is greyed, or ''. `c`: { direct, archived, project: null | { name, mayAsk }, readOnly, online, modelWhy }.
   * `modelWhy` (row 226): the sentence while the channel's model cannot answer (renderer-team-channel-controls.js `modelWhy`); it comes last. */
  function reasonFor(c) {
    if (c.direct) return jt('team.catchUp.whyDirect', 'Catch me up isn’t available in direct messages.');
    if (c.archived) return jt('team.catchUp.whyArchived', 'This channel is archived.');
    if (c.project) {
      if (!c.project.mayAsk) return jt('team.catchUp.whyProject', 'Only {project}’s writers and admins can ask for a recap.', { project: isolate(c.project.name) });
    } else if (c.readOnly) return jt('team.catchUp.whyReadOnly', 'Read-only members can’t ask for a recap.');
    if (!c.online) return jt('team.catchUp.whyOffline', 'Available when the team is online.');
    return typeof c.modelWhy === 'string' ? c.modelWhy : '';
  }

  const isProjectKind = (c) => c.kind === 'project' || c.kind === 'project_sub';
  /** `reasonFor`'s input from a channel frame's context (renderer-team-channels.js `frameContext`). */
  function rightsOf(c) {
    const role = c.project && c.project.role;
    return { direct: Boolean(c.direct), archived: Boolean(c.archived), readOnly: !c.canWrite, online: Boolean(c.online),
      project: isProjectKind(c) ? { name: (c.project && c.project.name) || c.channelName, mayAsk: role === 'writer' || role === 'admin' } : null,
      modelWhy: typeof c.modelWhy === 'string' ? c.modelWhy : '' };
  }

  /** The header button. `data`: extra data attributes (the channel header's ids). */
  function buttonHtml({ reason = '', busy = false, data = {} } = {}) {
    return actionButton({ plain: true, className: 'team-icon-btn', disabled: Boolean(reason), ariaBusy: busy ? true : undefined, ariaDescription: reason || undefined,
      title: reason || titleText(), dataset: { 'catch-up': 'press', ...data },
      trustedHtml: ICON + '<span>' + escapeHtml(jt('team.catchUp.label', 'Catch me up')) + '</span>' });
  }

  // ------------------------------------------------------------------ one scope's controller

  /** `o`: { doc, teamId, kind: 'conversation' | 'channel' | 'thread', channelId, rootId, projectId, sessionId, data, call(method, payload),
   * slot(create) -> the element the line and card stand in (null while there is none), button() -> the header button,
   * root (the element whose clicks are this scope's; the channel's main timeline uses the page's listener instead),
   * toastHost(), rights() or reason(), online() (default: `rights().online`), nameOf(memberId), channelName(), alive(), subscribe(fn) -> off,
   * timers { set, clear } (tests), release() }. */
  function createCatchUp(o) {
    const s = { seq: 0, id: '', pending: false, live: null, card: null, token: null };
    const clock = o.timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) };
    let bound = null;
    const written = new WeakMap();
    let early = [];
    let off = null;
    let detach = null;
    let disposed = false;
    const reason = () => (typeof o.reason === 'function' ? o.reason() : reasonFor(o.rights()));
    const busy = () => s.pending || Boolean(s.live);
    const online = () => (typeof o.online === 'function' ? Boolean(o.online()) : !o.rights || o.rights().online !== false);

    function markdown(text) {
      const rows = load('rendererTeamMessageRow', './renderer-team-message-row');
      return rows ? rows.bodyHtml(text, [], null, o.doc, { cachePolicy: 'bypass' }) : '<p>' + escapeHtml(text) + '</p>';
    }

    // ---------------------------------------------------------------- markup

    // On the live line Dismiss also stops the recap on the host, and says so.
    function dismissButton(plain) {
      const label = jt('team.catchUp.dismiss', 'Dismiss');
      return actionButton(plain ? { plain: true, className: 'team-steps__more', label, title: jt('team.catchUp.stopDismiss', 'Stop and dismiss'), dataset: { 'catch-up': 'dismiss' } }
        : { variant: 'ghost', size: 'sm', label, dataset: { 'catch-up': 'dismiss' } });
    }

    function liveHtml() {
      const l = s.live;
      const label = l.state === 'writing' ? jt('team.catchUp.writing', 'Catch me up · Writing your recap')
        : Number.isSafeInteger(l.position) && l.position > 0 ? jt('team.catchUp.waitingAt', 'Catch me up · Waiting for a shared GPU · {ordinal} in line', { ordinal: ordinal(l.position) })
          : jt('team.catchUp.waiting', 'Catch me up · Waiting for a shared GPU');
      return common.liveLineHtml({ state: 'live', label, tail: dismissButton(true) });
    }

    // What was read and whose PC wrote it; an empty name says a shared GPU. A recap of a longer chat than it could read says "the latest".
    function footText(card) {
      const n = card.scope && Number.isSafeInteger(card.scope.messages) && card.scope.messages > 0 ? card.scope.messages : 0;
      const source = card.scope && card.scope.source;
      const p = { name: isolate(card.name), channel: o.channelName ? o.channelName() : '' };
      const tail = card.name ? jt('team.catchUp.writtenOn', 'Written on {name}’s PC', p) : jt('team.catchUp.writtenShared', 'Written on a shared GPU');
      if (!n || !SOURCES.has(source)) return tail;
      const latest = card.scope.partial === true;
      let read;
      if (source === 'conversation') {
        read = latest ? jtn('team.catchUp.footChatLatest', n, p, 'Read the latest {count} message of this chat', 'Read the latest {count} messages of this chat')
          : jtn('team.catchUp.footChat', n, p, 'Read {count} message of this chat', 'Read {count} messages of this chat');
      } else if (source === 'thread') {
        read = latest ? jtn('team.catchUp.footThreadLatest', n, p, 'Read the latest {count} message of this thread', 'Read the latest {count} messages of this thread')
          : jtn('team.catchUp.footThread', n, p, 'Read {count} message of this thread', 'Read {count} messages of this thread');
      } else {
        read = latest ? jtn('team.catchUp.footWindowLatest', n, p, 'Read the latest {count} message in #{channel}', 'Read the latest {count} messages in #{channel}')
          : jtn('team.catchUp.footWindow', n, p, 'Read {count} recent message in #{channel}', 'Read {count} recent messages in #{channel}');
      }
      return read + ' · ' + tail;
    }

    function cardHtml() {
      const card = s.card;
      const copy = card.html ? actionButton({ variant: 'ghost', size: 'sm', label: jt('team.catchUp.copy', 'Copy'), dataset: { 'catch-up': 'copy' } }) : '';
      const body = card.html ? '<div class="team-recap__body chat-bubble-markdown" dir="auto">' + card.html + '</div>'
        : '<p class="team-recap__body" role="alert" dir="auto">' + escapeHtml(card.message) + '</p>';
      const title = jt('team.catchUp.label', 'Catch me up');
      return '<section class="team-recap" role="region" aria-label="' + escapeHtml(title) + '" data-state="' + (card.html ? 'done' : 'failed') + '">'
        + '<header class="team-recap__head"><span class="team-recap__title">' + escapeHtml(title) + '</span><span class="team-recap__note">'
        + escapeHtml(jt('team.catchUp.note', 'Only you see this. It is not saved.')) + '</span><span class="team-recap__acts">' + copy + dismissButton(false) + '</span></header>'
        + body + (card.html ? '<p class="team-recap__foot" dir="auto">' + escapeHtml(footText(card)) + '</p>' : '') + '</section>';
    }

    // ---------------------------------------------------------------- drawing: only this controller's own nodes

    function paint() {
      if (disposed) return;
      const html = s.live ? liveHtml() : s.card ? cardHtml() : '';
      const el = o.slot(Boolean(html));
      if (!el || written.get(el) === html) return;
      written.set(el, html);
      el.innerHTML = html;
      const msgRow = load('rendererTeamMessageRow', './renderer-team-message-row');
      if (msgRow && typeof msgRow.hydrateRichBlocks === 'function') msgRow.hydrateRichBlocks(el);
    }
    function patchButton() {
      const b = o.button();
      if (!b) return;
      const why = reason();
      const set = (name, value) => { if (value === null) b.removeAttribute(name); else if (b.getAttribute(name) !== value) b.setAttribute(name, value); };
      if (b.disabled !== Boolean(why)) b.disabled = Boolean(why);
      set('title', why || titleText());
      set('aria-busy', busy() ? 'true' : null);
      set('aria-description', why || null);
    }
    const draw = () => { paint(); patchButton(); };

    // ---------------------------------------------------------------- a stream that ended unseen

    // Frames are live-only: when the stream was lost its end is lost with it. The recap then ends itself, by the clock or by the link.
    function disarm() { if (bound !== null) { clock.clear(bound); bound = null; } }
    function arm() {
      disarm();
      bound = clock.set(() => { bound = null; if (!disposed && s.live) { interrupt(); draw(); } }, RECAP_BOUND_MS);
      if (bound && typeof bound.unref === 'function') bound.unref();
    }
    function interrupt() {
      s.live = null;
      s.card = { html: '', message: interruptedText() };
      unlisten();
    }
    // True when the recap was running with the team no longer online (a call still out answers for itself first).
    function linkLost() {
      if (disposed || !s.live || s.pending || online()) return false;
      interrupt();
      return true;
    }

    // ---------------------------------------------------------------- frames

    function subscribeDefault(fn) {
      const view = o.doc.defaultView;
      const api = view && view.jennyShell && view.jennyShell.team;
      return api && typeof api.onChat === 'function' ? api.onChat(fn) : null;
    }
    function listen() {
      if (off) return;
      const result = o.subscribe ? o.subscribe(onFrame) : subscribeDefault(onFrame);
      off = typeof result === 'function' ? result : () => {};
    }
    function unlisten() {
      early = [];
      disarm();
      if (!off) return;
      try { off(); } catch (_error) { /* best effort */ }
      off = null;
    }

    function apply(frame) {
      if (frame.state === 'waiting') s.live = { state: 'waiting', position: Number.isSafeInteger(frame.position) ? frame.position : null };
      else if (frame.state === 'writing') s.live = { state: 'writing', position: null };
      else if (frame.state === 'done') {
        const text = typeof frame.text === 'string' ? cutPoints(frame.text, TEXT_MAX_CHARS) : '';
        const by = typeof frame.served_by === 'string' && frame.served_by && o.nameOf ? String(o.nameOf(frame.served_by) || '') : '';
        s.live = null;
        s.card = text.trim() ? { html: markdown(text), text, scope: frame.scope && typeof frame.scope === 'object' ? frame.scope : null, name: by }
          : { html: '', message: failedText() };
        unlisten();
      } else if (frame.state === 'failed' && frame.reason === 'team_catch_up_cancelled') {
        // Stopped by the one who asked (here or on another window): there is nothing to tell.
        s.live = null;
        s.card = null;
        unlisten();
      } else if (frame.state === 'failed') {
        s.live = null;
        s.card = { html: '', message: errorText({ code: '', reason: typeof frame.reason === 'string' && frame.reason ? frame.reason : 'team_jenny_failed' }) };
        unlisten();
      }
    }

    function onFrame(frame) {
      if (disposed || !frame || frame.type !== 'catch_up' || frame.team_id !== o.teamId || typeof frame.catch_up_id !== 'string') return;
      if (o.alive && !o.alive()) { dispose(); return; }
      if (!s.id) { if (s.pending && early.length < EARLY_MAX) early.push(frame); return; }
      if (frame.catch_up_id !== s.id || !s.live) return;
      apply(frame);
      if (s.live) arm();
      draw();
    }

    // ---------------------------------------------------------------- actions

    function request() {
      const base = { team_id: o.teamId };
      if (o.kind === 'conversation') return ['projectCatchUp', { ...base, project_id: o.projectId, session_id: o.sessionId }];
      return ['chatCatchUp', o.kind === 'thread' ? { ...base, channel_id: o.channelId, root_id: o.rootId } : { ...base, channel_id: o.channelId }];
    }

    function cancelRequest(id) {
      const base = { team_id: o.teamId };
      if (o.kind === 'conversation') return ['projectCatchUpCancel', { ...base, project_id: o.projectId, session_id: o.sessionId, catch_up_id: id }];
      return ['chatCatchUpCancel', { ...base, channel_id: o.channelId, catch_up_id: id }];
    }
    // Asks the host to stop a recap that is still being written. Once, and its answer is ignored: a host that cannot cancel
    // (`unsupported_operation`) or a recap that ended meanwhile changes nothing here.
    function cancelRecap(id) {
      const [method, body] = cancelRequest(id);
      try { Promise.resolve(o.call(method, body)).catch(() => {}); } catch (_error) { /* nothing to tell */ }
    }

    async function press() {
      if (disposed || busy()) return;
      if (reason()) { patchButton(); return; }
      s.seq += 1;
      const mine = s.seq;
      const token = { cancel: false }; // a Dismiss before the id came: stop the recap when it does
      Object.assign(s, { id: '', card: null, pending: true, live: { state: 'waiting', position: null }, token });
      early = [];
      listen();
      arm();
      draw();
      let answer;
      const [method, body] = request();
      try { answer = await o.call(method, body); } catch (_error) { answer = null; }
      const started = Boolean(answer && answer.ok === true && typeof answer.catch_up_id === 'string' && answer.catch_up_id);
      if (disposed || mine !== s.seq) {
        if (!disposed && token.cancel && started) cancelRecap(answer.catch_up_id);
        return;
      }
      s.pending = false;
      if (started) {
        s.id = answer.catch_up_id;
        const held = early.filter((frame) => frame.catch_up_id === s.id);
        early = [];
        for (const frame of held) if (s.live) apply(frame);
      } else {
        s.live = null;
        s.card = { html: '', message: errorText((answer && answer.error) || { code: '', reason: 'team_chat_answer_invalid' }) };
        unlisten();
      }
      linkLost();
      draw();
    }

    function dismiss() {
      if (s.live) { if (s.id) cancelRecap(s.id); else if (s.pending) s.token.cancel = true; }
      s.seq += 1; // an answer still on its way is ignored
      Object.assign(s, { id: '', pending: false, live: null, card: null });
      unlisten();
      draw();
    }

    async function copy() {
      const text = s.card && s.card.text;
      const files = load('rendererTeamProjectFiles', './renderer-team-project-files');
      const host = o.toastHost ? o.toastHost() : null;
      if (text && files && typeof files.copyText === 'function' && host) await files.copyText(host, text, jt('team.catchUp.copied', 'Copied'));
    }

    /** A click on one of this controller's buttons (the header's or the slot's): true when it was one. */
    function handleClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-catch-up]') : null;
      if (!target || target.disabled || disposed) return false;
      const act = target.dataset.catchUp;
      if (act === 'press') void press(); else if (act === 'copy') void copy(); else if (act === 'dismiss') dismiss(); else return false;
      return true;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      // Leaving the place ends the recap on the host too, as Dismiss does: its GPU lease and the member's slot are freed.
      if (s.live) { if (s.id) cancelRecap(s.id); else if (s.pending && s.token) s.token.cancel = true; }
      s.seq += 1;
      Object.assign(s, { live: null, card: null });
      unlisten();
      if (detach) { detach(); detach = null; }
      if (typeof o.release === 'function') o.release();
    }

    // Clicks inside `o.root` (the scope's own element): the header's button and the slot's.
    if (o.root) {
      const onClick = (event) => { if (handleClick(event)) event.stopPropagation(); };
      o.root.addEventListener('click', onClick);
      detach = () => o.root.removeEventListener('click', onClick);
    }

    return {
      buttonHtml: () => { if (linkLost()) paint(); return buttonHtml({ reason: reason(), busy: busy(), data: o.data || {} }); },
      /** Brings the header button's rights and busy state up to date (rights change while a chat stays open), and ends a recap
       * whose team is no longer online. */
      sync() { if (disposed) return; linkLost(); draw(); },
      busy, press, dismiss, handleClick, dispose,
    };
  }

  // ------------------------------------------------------------------ the channel's main timeline

  const ambient = new Map(); // 'team \0 channel' -> { main, ctrl }
  const slots = new WeakMap(); // slot element -> controller
  const wired = new WeakSet(); // the panes that hold the click listener
  const defaults = { call: null, subscribe: null, nameOf: null, timers: null };

  const teamCall = (method, body) => load('rendererTeamStore', './renderer-team-store').getTeamStore().call(method, body);
  function memberName(teamId, id) {
    const chat = load('rendererTeamChatStore', './renderer-team-chat-store');
    const state = chat ? chat.getChatStore().team(teamId) : null;
    const member = state && Array.isArray(state.members) ? state.members.find((m) => m && m.member_id === id) : null;
    return member && typeof member.display_name === 'string' ? member.display_name : '';
  }

  /** The element a thread's or a conversation's line and card stand in: made before `anchor`. */
  function makeSlot(doc, scope) {
    const el = doc.createElement('div');
    el.setAttribute('data-team-recap', '');
    el.setAttribute('data-catch-up-scope', scope);
    el.setAttribute('aria-live', 'polite');
    return el;
  }

  // This channel's header button in `main` (the main pane stays across channel switches), or null.
  const pressIn = (main, channelId) => [...main.querySelectorAll('[data-catch-up="press"][data-catch-up-scope="channel"]')]
    .find((b) => b.dataset.catchUpChannel === channelId) || null;
  // Controllers whose channel is no longer shown (left, or another channel in the same pane) drop here, with their card.
  function sweep() {
    for (const [key, entry] of ambient) {
      if (!entry.main.isConnected || !pressIn(entry.main, entry.channelId)) { entry.ctrl.dispose(); ambient.delete(key); }
    }
  }

  function ambientFor(button) {
    const doc = button.ownerDocument;
    const main = button.closest('.team-main');
    const teamId = button.dataset.catchUpTeam;
    const channelId = button.dataset.catchUpChannel;
    if (!main || !teamId || !channelId) return null;
    sweep();
    const key = teamId + SEP + channelId;
    const held = ambient.get(key);
    if (held && held.main === main) return held.ctrl;
    if (held) { held.ctrl.dispose(); ambient.delete(key); }
    let slot = null;
    const find = () => pressIn(main, channelId);
    const ctrl = createCatchUp({ doc, teamId, kind: 'channel', channelId, button: find, toastHost: () => main, alive: () => main.isConnected && Boolean(find()),
      call: (method, body) => (defaults.call || teamCall)(method, body), subscribe: defaults.subscribe, timers: defaults.timers,
      online: () => { const b = find(); return !b || b.dataset.catchUpOnline !== 'false'; },
      nameOf: (id) => (defaults.nameOf ? defaults.nameOf(teamId, id) : memberName(teamId, id)), channelName: () => (find() || button).dataset.catchUpName || '',
      reason: () => { const b = find(); return b ? (b.disabled ? b.title || ' ' : '') : ' '; },
      slot(create) {
        if (slot && slot.isConnected) return slot;
        if (!create) return null;
        slot = makeSlot(doc, 'channel');
        const anchor = main.querySelector('[data-team-region="composer"]');
        if (anchor) anchor.before(slot); else main.append(slot);
        slots.set(slot, ctrl);
        return slot;
      },
      release() { if (slot) { slot.remove(); slots.delete(slot); slot = null; } } });
    ambient.set(key, { main, ctrl, channelId });
    return ctrl;
  }

  // A press on the header's button or in the slot, heard on the pane the button is drawn in.
  function onPaneClick(event) {
    const target = event.target && event.target.closest ? event.target.closest('[data-catch-up]') : null;
    if (!target) return;
    const slot = target.closest('[data-team-recap][data-catch-up-scope="channel"]');
    const ctrl = target.dataset.catchUp === 'press' && target.dataset.catchUpScope === 'channel' ? ambientFor(target) : slot && slots.get(slot);
    if (ctrl) ctrl.handleClick(event);
  }
  // The one listener of a pane (once per element: it goes with the element when the pane is dropped), after its header is drawn.
  function wirePanes() {
    sweep();
    const doc = globalThis.document;
    if (doc) {
      for (const button of doc.querySelectorAll('[data-catch-up="press"][data-catch-up-scope="channel"]')) {
        const main = button.closest('.team-main');
        if (main && !wired.has(main)) { wired.add(main); main.addEventListener('click', onPaneClick); }
      }
    }
    for (const entry of ambient.values()) entry.ctrl.sync();
  }

  /** Test overrides for the channels' controllers: { call, subscribe, nameOf(teamId, id), timers: { set, clear } }. Answers the function that takes them back. */
  function configure(overrides) {
    if (overrides) Object.assign(defaults, overrides);
    return function reset() { Object.assign(defaults, { call: null, subscribe: null, nameOf: null, timers: null }); };
  }

  /** The channel header's button for a view model of renderer-team-tab-view.js; busy while this channel's recap is held. */
  function channelButton(vm) {
    sweep();
    queueMicrotask(wirePanes); // after the header is drawn: its pane is wired, and a recap of the channel just left goes with it
    const team = vm.team || {};
    const row = vm.row || null;
    const entry = ambient.get(String(team.team_id) + SEP + String(vm.channelId));
    const name = vm.channelName(vm.channelId);
    // Row 226: the channel's own model (`vm.pool` is the GPU list when a caller holds it, else the team store's).
    const box = row && !vm.direct ? load('rendererTeamChannelControls', './renderer-team-channel-controls') : null;
    const modelWhy = box ? box.modelWhy({ row, pool: Object.hasOwn(vm, 'pool') ? vm.pool : box.poolRead(team.team_id) }) : '';
    const reason = reasonFor(rightsOf({ direct: Boolean(vm.direct), archived: Boolean(row && row.archived), kind: row ? row.kind : null, project: vm.channelProject,
      channelName: name, canWrite: team.role === 'owner' || team.role === 'member', online: team.state === 'online', modelWhy }));
    return buttonHtml({ reason, busy: Boolean(entry && entry.ctrl.busy()),
      data: { 'catch-up-scope': 'channel', 'catch-up-team': team.team_id, 'catch-up-channel': vm.channelId, 'catch-up-name': name, 'catch-up-online': String(team.state === 'online') } });
  }

  return { createCatchUp, buttonHtml, channelButton, reasonFor, rightsOf, configure, makeSlot, TEXT_MAX_CHARS, RECAP_BOUND_MS };
});
