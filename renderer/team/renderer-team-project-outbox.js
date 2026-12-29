/* Team tab: your own message in a Project Chat while the host has not answered. It shows in the log at once and the box
 * empties; the host's answer, or the snapshot that holds it, takes its place. Kept in memory only, per conversation
 * (`memory`, at most 8 each), so leaving the chat and coming back keeps a message still on its way. Nothing is ever sent
 * again on its own, and a refused one is in one place: a post stays a row with the reason, Retry (the same client id, so
 * the host answers a repeat with the first post) and Delete, which puts the words back in an empty box; an ask, which may
 * need a board or a file put right first, goes back to an empty box with the reason, else it stays a row too.
 *
 * An entry: { key, kind ('post' | 'ask'), id (a post's client message id), raw (the box's text), text (what was sent),
 * state ('sending' | 'sent' | 'failed'), quiet (an ask bound for Next up: no row unless it fails), files, refs (the chips
 * it carries: hidden while it is out, gone once the host took it), landed (the log holds it), applied (the view has acted
 * on the answer) }.
 *
 * `createOutbox(o)`: `o.memory` (a Map the conversation module owns), `o.key`, and the view's parts: field(), call(method,
 * payload) (the store's, with the conversation's ids), run(key, method, payload) (the view's one-at-a-time call), me(),
 * clock(), s (the view's state), messages(), staged, refsUi, nextUp, names() / setNames(map), stagedHost(), saveDraft(now),
 * dropKept(), pin(), draw(), drawBox(), errorText(error), tell(text) (said once to a screen reader); and for a send: projectId, board, mayWrite(), connection(),
 * held(), running(), queued(), sendPayload(prompt), againWhy(), writes(), freshId(), clean(value, max), promptMax. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamProjectOutbox = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  const CAP = 8;
  const CONVERSATIONS = 16;
  const CLAIMED = 64;
  const STALE_MS = 60_000; // a taken message the newest page never showed
  const TEAM = 'team_message';
  // services/team/team-errors.js: the host's own no, or refused before it was sent. An answer this Jenny cannot read
  // (`team_answer_invalid`) may have been a yes.
  const hostSaidNo = (error) => /^(?:CMP-HOST-\d{4}|invalid_request)$/.test(String(error.code || '')) && error.reason !== 'team_answer_invalid';
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const MESSAGE_MAX = 16_000; // a teammate's message (services/team/ipc-methods.js)
  let seq = 0;

  function createOutbox(o) {
    let box = o.memory.get(o.key);
    if (!box) box = { list: [], claimed: new Set(), listeners: new Set(), version: 0 };
    o.memory.delete(o.key);
    o.memory.set(o.key, box);
    while (o.memory.size > CONVERSATIONS) o.memory.delete(o.memory.keys().next().value);
    const changed = () => { box.version += 1; for (const fn of [...box.listeners]) fn(); };

    function drop(entry) {
      const at = box.list.indexOf(entry);
      if (at >= 0) box.list.splice(at, 1);
    }
    function add(entry) {
      box.list.push({ key: 'outbox_' + (seq += 1), state: 'sending', quiet: false, files: [], refs: [], mentions: [], landed: false, applied: false,
        at: o.clock(), known: new Set(o.messages().map((m) => m.id)), ...entry });
      while (box.list.length > CAP) drop(box.list.find((e) => e.landed || e.state !== 'sending') || box.list[0]);
      return box.list[box.list.length - 1];
    }
    const sending = () => box.list.filter((e) => e.state === 'sending');
    const rows = () => box.list.filter((e) => !e.landed && !(e.quiet && e.state !== 'failed'));

    // Which held message is which entry: its client id, the id the answer named, else the first new own one with its words.
    function reconcile(messages) {
      const me = o.me();
      const mine = messages.filter((m) => m.author && m.author.member_id === me && m.role !== 'assistant');
      let moved = false;
      for (const e of [...box.list]) {
        if (!e.landed) {
          // By its words only after everything held when it was sent: an older page may hold the same words.
          const after = messages.findLastIndex((m) => e.known.has(m.id));
          const found = mine.find((m) => !box.claimed.has(m.id) && (m.kind === TEAM) === (e.kind === 'post')
            && ((e.id && m.client_message_id === e.id) || (e.messageId && m.id === e.messageId) || (e.turnId && m.turn_id === e.turnId)
              || (e.state === 'sending' && messages.indexOf(m) > after && m.content === e.text && !(e.id && m.client_message_id))));
          if (found) {
            e.landed = true;
            e.byWords = !(e.id || e.messageId || e.turnId) && found.id;
            box.claimed.add(found.id);
            while (box.claimed.size > CLAIMED) box.claimed.delete(box.claimed.values().next().value);
            moved = true;
          }
        }
        const stale = e.state === 'sent' && o.clock() - e.sentAt > STALE_MS;
        if (e.applied && (e.landed || stale)) { drop(e); moved = true; }
      }
      if (moved) box.version += 1;
    }

    // ------------------------------------------------------------ the chips a message carries

    // The chips of a message on its way are out of the box; they come back with it if the host refuses.
    function hideChips() {
      const host = o.stagedHost();
      if (!host) return;
      const out = sending();
      const files = new Set(out.flatMap((e) => e.chips || []));
      const refs = out.flatMap((e) => e.refs);
      const mark = (el, on) => { if (el) el.toggleAttribute('data-in-flight', on); };
      for (const chip of host.querySelectorAll('.attachment-chip[data-team-upload]')) mark(chip, files.has(chip.getAttribute('data-team-upload')));
      const staged = o.refsUi.refs();
      for (const button of host.querySelectorAll('[data-ref-remove]')) {
        const ref = staged[Number(button.getAttribute('data-ref-remove'))];
        mark(button.parentElement, Boolean(ref) && refs.some((one) => same(one, ref)));
      }
      const tray = host.querySelector('.attachment-tray');
      if (tray) mark(tray, !tray.querySelector('.attachment-chip:not([data-in-flight])'));
    }
    const inFlightFiles = () => sending().flatMap((e) => e.files);
    const freeFiles = () => { const out = new Set(inFlightFiles()); return o.staged.ids().filter((id) => !out.has(id)); };
    const freeRefs = () => { const out = sending().flatMap((e) => e.refs); return o.refsUi.refs().filter((ref) => !out.some((one) => same(one, ref))); };
    const stagedCount = () => Math.max(0, o.staged.count() - inFlightFiles().length);

    // ------------------------------------------------------------ the answer

    // What the view does with each answer, once: also the view that opened after the one that sent.
    function apply() {
      for (const e of [...box.list]) {
        if (e.applied || e.state === 'sending') continue;
        e.applied = true;
        if (e.state === 'failed' && !e.landed) { refused(e); continue; } // the log holding it means the host took it
        if (e.files.length) o.staged.clearSent(e.files);
        if (e.kind === 'post') o.refsUi.sent(e.refs);
        if (e.kind === 'ask') {
          if (e.queued) o.nextUp.mine(e.queueId); else o.s.asked = true;
          o.refsUi.askedWithChips(); // an ask takes no links: they wait for the next team message
        }
        if (e.queued) drop(e);
      }
    }
    function refused(e) {
      const reason = o.errorText(e.error);
      if (e.kind === 'ask') {
        o.staged.refused(e.error);
        const said = o.refsUi.refused(e.error); // a board gone: the chip says why
        if (!o.field().value.trim()) {
          drop(e);
          o.field().value = e.raw;
          o.setNames(e.names);
          o.s.note = said ? '' : reason;
          o.saveDraft(true);
          return;
        }
      }
      o.tell(jt('team.out.notSent', 'Not sent. {reason}', { reason }));
    }

    async function send(e) {
      const payload = e.kind === 'post'
        ? { ...e.payload, client_message_id: e.id }
        : { ...e.payload, ...(e.files.length ? { attachment_ids: e.files } : {}) };
      o.pin();
      o.drawBox();
      changed();
      let answer;
      try { answer = await o.call(e.kind === 'post' ? 'conversationMessagePost' : 'conversationSend', payload); } catch (_error) { answer = null; }
      const ok = Boolean(answer && answer.ok);
      Object.assign(e, ok ? { state: 'sent', sentAt: o.clock(), messageId: answer.message_id, turnId: answer.turn_id, queued: answer.queued === true, queueId: answer.queue_id }
        : { state: 'failed', error: (answer && answer.error) || {}, quiet: false });
      // The host said no, so the row matched by its words alone is the same words from another device (JB-372). With no
      // answer that row may well be this ask: it stays, since asking again would run Jenny twice.
      if (!ok && e.byWords && hostSaidNo(e.error)) {
        box.claimed.delete(e.byWords);
        e.landed = false;
      }
      changed();
      return ok;
    }

    // The box empties into a new row.
    function fromBox(entry) {
      const free = entry.files && entry.files.length ? o.stagedHost().querySelectorAll('.attachment-chip[data-team-upload]:not([data-in-flight])') : [];
      const e = add({ ...entry, chips: Array.from(free, (el) => el.getAttribute('data-team-upload')), names: o.names() });
      o.field().value = '';
      o.setNames(new Map());
      o.dropKept();
      o.saveDraft(true);
      o.s.note = '';
      o.s.noteWait = false;
      return send(e);
    }

    function retry(key) {
      const e = box.list.find((one) => one.key === key && one.state === 'failed');
      if (!e) return null;
      // Its files wait in the box, where one may have been marked up or removed since: the old picture never goes (row 279).
      const waiting = o.staged.ids();
      if (e.files.some((id) => !waiting.includes(id))) {
        say(jt('team.out.filesChanged', 'Not sent: its files have changed. Delete that message, then ask again.'));
        return null;
      }
      Object.assign(e, { state: 'sending', applied: false, error: null });
      o.s.note = '';
      return send(e);
    }
    function remove(key) {
      const e = box.list.find((one) => one.key === key && one.state === 'failed');
      if (!e) return;
      if (!o.field().value.trim()) { o.field().value = e.raw; o.setNames(e.names); o.saveDraft(true); }
      drop(e);
      o.s.note = '';
      changed();
    }

    // ------------------------------------------------------------ what the box sends

    const say = (text) => { o.s.note = text; o.drawBox(); };
    const tooLong = () => say(jt('team.conv.tooLong', 'That message is too long to send.'));

    // Enter: a message to the team (row 223 C2). Mentions are the teammates picked from the @ list whose names are still in the text.
    function post() {
      const text = o.field().value;
      if (!text.trim() || o.connection() || stagedCount() || !o.mayWrite()) return null;
      const writes = o.writes();
      const wire = writes ? writes.toWire(text.trim(), o.names()) : text.trim();
      if (wire.length > MESSAGE_MAX) return tooLong();
      const mentions = writes ? writes.tokenIds(wire).filter((id) => id.startsWith('member_')).slice(0, 16) : [];
      const refs = freeRefs();
      return fromBox({ kind: 'post', id: o.freshId(), raw: text, text: wire, mentions, refs,
        payload: { project_id: o.projectId, text: wire, ...(mentions.length ? { mentions } : {}), ...(refs.length ? { refs } : {}) } });
    }

    // Ask Jenny: the box's text, with the staged files, or `prompt` (a failed turn's, Build it's); while she runs it joins
    // Next up (a full one is said, the text stays). Row 249 D3: Send again carries the failed prompt's own files (`again`,
    // its saved attachment records) by id, never the box's.
    async function ask(prompt, boxed = true, again = []) {
      const text = boxed ? o.field().value : String(prompt || '');
      const trimmed = text.trim();
      if (!trimmed || !o.mayWrite()) return;
      if (o.held()) { if (!boxed) { o.s.noteWait = true; say(o.againWhy()); } return; }
      if (trimmed.length > o.promptMax) { tooLong(); return; }
      const waits = o.running() || o.queued() > 0;
      if (waits && o.nextUp.waitsTooLong(trimmed)) { say(o.nextUp.tooLongText()); return; }
      const uploads = boxed && !o.board ? o.staged.release() : null; // pictures held until now (JB-662)
      if (uploads) {
        // Everything above is asked again: the wait may have been long.
        if (await uploads && o.field().value === text) await ask();
        else o.drawBox();
        return;
      }
      if (boxed && !o.board && o.staged.blockReason()) { say(o.staged.blockReason()); return; }
      if (boxed) {
        await fromBox({ kind: 'ask', raw: text, text: trimmed, quiet: waits, files: o.board ? [] : freeFiles(), payload: o.sendPayload(trimmed) });
        return;
      }
      const files = again.map((f) => f.id);
      const answer = await o.run('box', 'conversationSend', { ...o.sendPayload(trimmed), ...(files.length ? { attachment_ids: files } : {}) });
      if (!answer || !answer.ok) {
        if (answer && again.length && /^attachment_/.test(String((answer.error || {}).reason || ''))) { filesGone(text, again); return; }
        if (answer && o.refsUi.refused(answer.error)) say(''); // a board gone: the chip says why
        return;
      }
      if (answer.queued) o.nextUp.mine(answer.queue_id); else o.s.asked = true;
      o.pin();
      o.draw();
    }
    // Row 249 D3: the host no longer has a failed prompt's files for this device (expired after a day, or sent from another
    // PC). Nothing is sent without them: the prompt goes into an empty box (never over a draft) and the note names them.
    function filesGone(text, files) {
      if (!o.field().value.trim()) { o.field().value = text; o.saveDraft(true); }
      const names = files.map((f) => o.clean(f.display_name, 120)).filter(Boolean).join(', ') || jt('team.conv.againFilesSome', 'its files');
      o.s.noteWait = false;
      say(jt('team.conv.againFiles', 'Not sent: {files} can no longer be sent from here. Attach them again, then send.', { files: names }));
    }

    // ------------------------------------------------------------ the rows

    // The rows' items, as the log's own member items.
    const items = () => rows().map((e) => ({ kind: 'member', outbox: e, message: { id: e.key, role: 'user', kind: e.kind === 'post' ? TEAM : 'message', content: e.text, mentions: e.mentions,
      ...(e.kind === 'post' && e.refs.length ? { refs: e.refs } : {}), author: { kind: 'member', member_id: o.me() }, timestamp: new Date(e.at).toISOString() } }));
    // The channel's own words under a waiting or failed post.
    function footOf(item) {
      const e = item.outbox;
      if (!e) return '';
      if (e.state !== 'failed') return '<span class="team-queued">' + escapeHtml(jt('team.chat.sending', 'Sending')) + '</span>';
      const button = (label, action) => actionButton({ label, size: 'sm', variant: 'ghost', className: 'team-foot-btn', dataset: { 'project-action': action, 'outbox-key': e.key } });
      return '<span class="team-failed">' + escapeHtml(jt('team.out.notSent', 'Not sent. {reason}', { reason: o.errorText(e.error) })) + '</span>'
        + button(jt('team.out.retry', 'Retry'), 'outbox-retry') + button(jt('team.out.delete', 'Delete'), 'outbox-delete');
    }
    // A waiting row is not yet a message: it has no id to act on.
    const pendingHtml = (html) => html.replace(/ data-message-id="(outbox_\d+)"(?=[^>]* tabindex="-1">)/g, ' data-pending="true" data-outbox="$1"');

    return {
      post, ask, retry, remove, reconcile, apply, hideChips, items, footOf, pendingHtml,
      rows, stagedCount,
      version: () => box.version,
      forget() { box.list.length = 0; changed(); },
      listen(fn) { box.listeners.add(fn); return () => box.listeners.delete(fn); },
    };
  }

  return { createOutbox, CAP };
});
