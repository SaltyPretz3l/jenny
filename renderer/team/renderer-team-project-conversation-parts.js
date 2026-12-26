/* Team tab: the small controllers a shared conversation's view is made of (row 169, taken out of
 * renderer-team-project-conversation.js so that file stays readable). Each keeps its own state, is handed what it needs
 * and nothing else, and never reaches the conversation's state:
 *
 * - channelShellHtml: the view's fixed markup, written once (the channel's scroller, the popover's host, the jump pill,
 *   the box; row 171).
 * - createHistory: the messages held (the newest page of each snapshot joined to them, at most `cap`) and the older
 *   page "Show earlier messages" reads with the host's cursor.
 * - (the approvals, with their dock, are renderer-team-project-approvals.js since row 221.)
 * - createQuestions: a question card answered or skipped (`conversationAnswer` / `conversationDecline`), its lock while
 *   it is sent, and a refusal written into the card as it stands so what was picked and typed stays.
 * - createTitle: the conversation's title in the head, with its pen and the field that renames it.
 * - createCopy: a message's text to the clipboard, said on the button for a moment.
 * - createPainter: a stream event's paint (one per frame; the words and a reasoning-only change at most every 100 ms).
 * - headHtml: the head's markup (back and title, the project; row 223 C11: the project only, no driver words).
 * (The right-hand column, which holds the work panel, is renderer-team-project-side.js.)
 *
 * Text from the host is escaped where it enters markup; a refusal is `errorText`'s sentence. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-timeline'));
    return;
  }
  root.rendererTeamProjectConversationParts = factory(root.rendererTeamProjectTimeline);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (tl) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const SVG = (paths) => '<svg viewBox="0 0 16 16" aria-hidden="true">' + paths + '</svg>';
  const PEN = SVG('<path d="M10.6 3.2l2.2 2.2L6 12.2l-2.7.5.5-2.7z"/>');
  const CHECK = SVG('<path d="M3.5 8.5l3 3 6-7"/>');
  const COPIED_MS = 1500;
  const REMEMBERED = 64;
  const RENAME_ID = 'teamConversationTitle';
  const BACK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 3.5L5 8l4.5 4.5"/></svg>';
  const PROJECT_CHEVRON = SVG('<path d="M6.5 4.5L10 8l-3.5 3.5"/>');

  const inv = () => globalThis.inventory || {};
  const logView = () => globalThis.rendererTeamLogView || require('./renderer-team-log-view');
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);
  const remember = (map, key, value, cap = REMEMBERED) => { map.delete(key); map.set(key, value); while (map.size > cap) map.delete(map.keys().next().value); };
  const noteLine = (text) => (text ? '<p class="team-note-line" role="status">' + escapeHtml(text) + '</p>' : '');
  // The team's GPU list as the team store has read it, or null while it is unread.
  function poolNodes(stores, teamId) {
    const pools = stores && stores.getTeamStore ? stores.getTeamStore().snapshot().pools : null;
    const list = pools && Object.hasOwn(pools, teamId) ? pools[teamId] : null;
    return list && Array.isArray(list.nodes) ? list.nodes : null;
  }
  // The team's GPU list as one read ({ nodes, team_model, automatic_model }), or null while it is unread (row 172: the model picker).
  function poolRead(stores, teamId) {
    const pools = stores && stores.getTeamStore ? stores.getTeamStore().snapshot().pools : null;
    const pool = pools && Object.hasOwn(pools, teamId) ? pools[teamId] : null;
    return pool && Array.isArray(pool.nodes) ? { nodes: pool.nodes, team_model: pool.team_model, automatic_model: pool.automatic_model } : null;
  }
  // The model the team answers with (Settings > Team), or '' while the team store has not read it.
  function teamModel(stores, teamId) {
    const pools = stores && stores.getTeamStore ? stores.getTeamStore().snapshot().pools : null;
    const pool = pools && Object.hasOwn(pools, teamId) ? pools[teamId] : null;
    return pool && typeof pool.team_model === 'string' ? pool.team_model : '';
  }
  // The one model the shared GPUs offer, or '' when they offer none or several.
  function oneModel(nodes) {
    const offered = new Set();
    for (const node of nodes || []) for (const model of Array.isArray(node.models) ? node.models : []) if (model && typeof model.name === 'string') offered.add(model.name);
    return offered.size === 1 ? [...offered][0] : '';
  }

  // T2: why a failed turn's Send again does nothing now: the team is not online (`connection`: 'offline' or 'reconnecting'; audit X1: no
  // promise that it goes later), else the picked model's own line (`aboveHtml`: the controls' line above the box).
  function sendAgainWhy(doc, connection, aboveHtml) {
    let why = '';
    if (connection) why = connection === 'offline' ? jt('team.conv.againOffline', 'The team is offline. Try again when it reconnects.') : jt('team.conv.againReconnecting', 'Reconnecting. Try again when the team is back.');
    else if (aboveHtml) { const el = doc.createElement('div'); el.innerHTML = aboveHtml; why = ((el.querySelector('span') || {}).textContent || '').trim(); }
    return jt('team.conv.sendAgainBlocked', 'Cannot send again yet.') + (why ? ' ' + why : '');
  }

  // ------------------------------------------------------------ the shell

  // The view's fixed markup (row 171, the channel): the log and the running turn's row are the #team
  // scroller's content; the transcript popover mounts in `pop`, inside the stage, so it ends above the box; `announce`
  // says a turn's state changes (not its clock); the box is the #team composer, with #team's typing line above it (its height
  // kept, so nothing jumps; row 223 C7), the Next up tray above both (`next`, C8) and the files staged for Jenny above the
  // field; `standing` is the readers' line (E68),
  // under the box here, and in the head on the Board's column, which has no room there. Composer spec C4 (D1 A): outside the Board the
  // footer under the box holds the rule (`hintId`, the field's description, written by `paintRule`) and the readers' line beside it; the
  // bar's two groups are the left (insert icons, Jenny's chips) and the right (model, Ask Jenny, Send). `keysHtml`: the field's second description (X3).
  // The log is no live region: `arrivals` says each new message once (renderer-team-log-view.js).
  function channelShellHtml({ board, fieldHtml, standing, hintId = '', keysHtml = '' }) {
    const jump = jt('team.conv.latest', 'Jump to the latest message');
    // Row 221 C5: the work panel's host is a column of the conversation (beside the chat, the dock and the box), not a box over the stage.
    return '<div class="team-conv team-conv--channel" data-board="' + Boolean(board) + '"><div data-conv-region="head"></div><div class="team-conv__stage">'
      + '<div class="team-conv__scroll team-scroll" role="log" aria-live="off"><div data-conv-region="log"></div><div data-conv-region="live"></div></div>'
      + inv().actionButton({ plain: true, className: 'chat-jump-latest', ariaLabel: jump, title: jump, dataset: { 'project-action': 'latest', visible: 'false' }, trustedHtml: logView().jumpHtml() })
      + '</div><div class="sr-only" aria-live="polite" data-conv-region="announce"></div><div class="sr-only" aria-live="polite" data-conv-region="arrivals"></div>' + keysHtml
      + '<div class="team-conv__box" data-conv-region="box"><div data-conv-box="recap" aria-live="polite"></div><div data-conv-box="above"></div><div data-conv-box="next"></div><div class="team-composer-root">'
      + '<div class="team-typing" aria-live="polite" data-conv-box="typing"></div>'
      + '<div class="team-composer" data-conv-box="shell" data-send-lifecycle="idle" hidden><div data-conv-box="staged"></div>'
      + '<div class="team-conv__locked" data-conv-box="locked" role="status" hidden></div>'
      + '<div class="team-composer__field" data-conv-box="composer" hidden>' + fieldHtml + '</div>'
      + '<div class="team-composer__bar" data-conv-box="toolbar" hidden><div class="team-composer__left-group" data-conv-box="left"></div><div class="team-composer__right-group" data-conv-box="bar"></div></div></div>'
      + (board ? '' : '<div class="team-composer__meta-foot"><span class="team-composer__foot-rule"' + (hintId ? ' id="' + escapeHtml(hintId) + '"' : '') + ' role="status" dir="auto" data-conv-box="rule"></span>'
        + '<p class="team-conv__standing" data-standing="true" dir="auto">' + escapeHtml(standing) + '</p></div>')
      + '</div><div data-conv-box="below"></div></div>'
      + '<div class="team-turn-pop-host" data-conv-region="pop"></div></div>';
  }

  // ------------------------------------------------------------ the messages held

  // `read(cursor)`: conversationOpen before that message, null when the view is gone.
  function createHistory({ cap, read, errorText }) {
    const h = { messages: [], more: false, cursor: '', capped: false, note: '', busy: false };
    const oldest = () => (h.messages[0] && h.messages[0].id) || '';
    function hold(messages) {
      h.messages = messages;
    }
    return {
      messages: () => h.messages,
      more: () => h.more,
      // Older messages exist but this view cannot hold them (the cap): find says its count covers the newest only.
      hidden: () => h.capped,
      // What stands above the messages: the button that reads an older page, a read that failed, the cap reached.
      topHtml: () => tl.earlierHtml({ more: h.more, busy: h.busy }) + noteLine(h.note)
        + noteLine(h.capped ? jt('team.conv.earlierCap', 'This view holds {count} messages. The ones before them are not shown here.', { count: cap }) : ''),
      // A snapshot is the newest page. It joins what is held when they overlap; with a gap between them it replaces it.
      take(page) {
        const merged = tl.mergeMessages(h.messages, page.messages, cap);
        const pageOnly = merged.messages.length <= page.messages.length;
        // The cap cut the oldest held messages: the host still has them, one page before the oldest kept.
        const cut = merged.dropped && merged.messages.length === cap && (!pageOnly || page.messages.length > cap);
        hold(merged.messages);
        if (cut) { h.more = false; h.capped = true; h.cursor = oldest(); } else if (pageOnly) {
          h.capped = page.has_more === true && h.messages.length >= cap;
          h.more = page.has_more === true && !h.capped;
          h.cursor = page.next_before_message_id || oldest();
          h.note = '';
        }
      },
      // One older page, put before what is held. Null when there is none to read; else a promise of whether the view
      // still stands (the button says it is loading from this call on).
      earlier() {
        if (h.busy || !h.more || !h.cursor) return null;
        h.busy = true;
        h.note = '';
        const first = oldest();
        return read(h.cursor).then((answer) => {
          if (!answer) return false;
          h.busy = false;
          if (!answer.ok) { h.note = errorText(answer.error); return true; }
          if (oldest() !== first) return true; // a gap snapshot replaced what was held: this page no longer joins it
          const known = new Set(h.messages.map((m) => m.id));
          const older = answer.snapshot.messages.filter((m) => !known.has(m.id));
          const room = Math.max(0, cap - h.messages.length);
          h.capped = older.length > room;
          hold((room ? older.slice(-room) : []).concat(h.messages));
          h.more = !h.capped && answer.snapshot.has_more === true && older.length > 0;
          h.cursor = answer.snapshot.next_before_message_id || oldest();
          return true;
        });
      },
    };
  }

  // ------------------------------------------------------------ questions

  // `log`: the region the cards are drawn in; `asking()`: the pending questions shown; `send(method, payload)`: null
  // when the view is gone; `answered(ref)` runs when the host took an answer or a skip.
  function createQuestions({ log, asking, send, mayAnswer, errorText, answered }) {
    const busy = new Set();
    const cardOf = (target) => (target && target.closest ? target.closest('.team-conv__question .user-questions-block') : null);

    async function answer(wrap, decline) {
      const ref = wrap.dataset.questionRef;
      const p = asking().find((one) => one.question_ref === ref);
      if (!p || !mayAnswer() || busy.has(ref)) return;
      const card = wrap.querySelector('.user-questions-block');
      const payload = { stream_id: p.stream_id, question_ref: ref, ...(decline ? {} : { answers: tl.collectAnswers(card, p) }) };
      busy.add(ref);
      // The card shows in the channel and in the popover: answering in either locks both.
      for (const one of log.querySelectorAll('.team-conv__question')) if (one.dataset.questionRef === ref) tl.lockQuestion(one.querySelector('.user-questions-block'), true);
      const result = await send(decline ? 'conversationDecline' : 'conversationAnswer', payload);
      busy.delete(ref);
      if (!result) return;
      if (result.ok) { answered(ref); return; }
      // Refused: the log is not redrawn, so what was picked and typed stays for another try. A redraw while the
      // answer was out left a new card, locked: that one is opened again and gets the sentence.
      const shown = wrap.isConnected ? wrap : Array.from(log.querySelectorAll('.team-conv__question')).find((one) => one.dataset.questionRef === ref);
      if (!shown) return;
      // Every copy (the channel's and the popover's) opens again for another try.
      for (const one of log.querySelectorAll('.team-conv__question')) if (one.dataset.questionRef === ref) tl.lockQuestion(one.querySelector('.user-questions-block'), !mayAnswer());
      const note = shown.querySelector('[data-question-note]') || shown.appendChild(Object.assign(shown.ownerDocument.createElement('p'), { className: 'team-set-note' }));
      note.setAttribute('data-question-note', 'true');
      note.setAttribute('role', 'status');
      note.textContent = errorText(result.error);
    }

    return {
      // After the log was written: Submit follows what is answered; a reader's card, and one being sent, is locked.
      sync() {
        for (const wrap of log.querySelectorAll('.team-conv__question')) tl.lockQuestion(wrap.querySelector('.user-questions-block'), !mayAnswer() || busy.has(wrap.dataset.questionRef));
      },
      // Each answers true when the event was a card's.
      click(event) {
        const button = event.target && event.target.closest ? event.target.closest('.user-questions-submit-btn, .user-questions-decline-btn') : null;
        const wrap = button && !button.disabled ? button.closest('.team-conv__question') : null;
        if (!wrap || !log.contains(wrap)) return false;
        void answer(wrap, button.classList.contains('user-questions-decline-btn'));
        return true;
      },
      edit(event) {
        const card = cardOf(event.target);
        if (!card) return false;
        // Typing an answer of one's own picks it, as the local card does.
        const own = event.target.matches('[data-user-question-other-input]') && event.target.value ? event.target.closest('.user-questions-other-option') : null;
        const toggle = own ? own.querySelector('[data-user-question-other-toggle]') : null;
        if (toggle) toggle.checked = true;
        tl.syncQuestion(card);
        return true;
      },
      // Enter in a card submits it, as the local card does (row 243): Shift+Enter, IME composition, Alt or Meta and a
      // button are left alone, and a typed-answer box keeps plain Enter for a new line and submits on Ctrl+Enter.
      key(event) {
        const card = cardOf(event.target);
        if (!card) return false;
        const plainEnter = event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey && !event.isComposing;
        const inBox = event.target.tagName === 'TEXTAREA';
        const submit = plainEnter && event.target.tagName !== 'BUTTON' && (!inBox || event.ctrlKey) ? card.querySelector('.user-questions-submit-btn') : null;
        if (submit && !submit.disabled) { event.preventDefault(); submit.click(); }
        return true;
      },
    };
  }

  // ------------------------------------------------------------ the title

  // `head`: the region the head is drawn in; `named()`: the title as the host has it ('' when untitled); `shown()`: the
  // title to draw; `reason()`: why this member cannot rename now, or ''; `rename(title)`: conversationRename, null when
  // the view is gone; `renamed(title)` runs on success; `redraw()` draws the head again; `maxLength`: the title's;
  // `idPrefix`: the conversation's, so two conversations in one document keep their own field and modal ids.
  function createTitle({ head, named, shown, reason, rename, renamed, errorText, redraw, maxLength, idPrefix = '' }) {
    let editing = null; // { value, busy, note }
    let modal = null;
    const fieldId = idPrefix + RENAME_ID;
    const modalId = idPrefix + 'team-conversation-rename';
    const renameButton = () => {
      const el = head.querySelector('[data-project-action="rename"]');
      return el && el.isConnected !== false && !el.disabled ? el : null;
    };
    function end(restore) {
      editing = null;
      if (modal && modal.isOpen()) modal.close({ restore, reason: 'done' });
    }
    function buildSpec() {
      const r = editing;
      const label = jt('team.projects.convNameLabel', 'Conversation name');
      return {
        id: modalId, key: 'title:' + fieldId, title: jt('team.conv.rename', 'Rename this conversation'),
        bodyHtml: '<div class="team-modal-form">'
          + globalThis.inventoryTextField({ id: fieldId, label, value: r.value, ariaLabel: label, maxLength, disabled: r.busy })
          + (r.note ? '<p class="team-set-note" role="status">' + escapeHtml(r.note) + '</p>' : '') + '</div>',
        selectText: true, submitAction: 'save', initialFocus: 'field', canClose: () => !editing || !editing.busy,
        actions: [{ id: 'cancel', label: jt('team.projects.cancel', 'Cancel'), disabled: r.busy },
          { id: 'save', label: jt('team.projects.save', 'Save'), variant: 'primary', disabled: r.busy }],
      };
    }
    function syncModal() {
      if (!editing) { end(false); return; }
      if (!modal) {
        const mod = teamModal();
        if (!mod || !head || !head.ownerDocument) return;
        modal = mod.createModalHost({
          id: modalId, doc: () => head.ownerDocument,
          onInput: (event) => { if (editing && event.target && event.target.id === fieldId) editing.value = event.target.value; },
          onAction: (actionId) => { if (actionId === 'save') { void save(); return true; } },
          onClose: () => { editing = null; },
          restoreFocus: () => renameButton(),
        });
      }
      modal.open(buildSpec());
    }
    async function save() {
      const r = editing;
      if (!r || r.busy) return;
      if (reason()) { end(false); return; }
      const next = r.value.trim();
      if (!next || next === named()) { end(true); return; }
      r.busy = true;
      r.note = '';
      syncModal();
      const answer = await rename(next);
      if (!answer || editing !== r) return;
      if (!answer.ok) {
        editing = { value: r.value, busy: false, note: errorText(answer.error) };
        syncModal();
        const el = modal && modal.mount() ? modal.mount().querySelector('[id="' + fieldId + '"]') : null;
        if (el) el.focus({ preventScroll: true });
        return;
      }
      renamed(next);
      redraw();
      end(true);
    }
    return {
      // The title with its pen (greyed with its reason); stays in place while the rename modal is open.
      html() {
        const why = reason();
        if (editing && !editing.busy && why) end(false);
        const label = jt('team.conv.rename', 'Rename this conversation');
        return '<h2 class="team-head__name" dir="auto" title="' + escapeHtml(shown()) + '">' + escapeHtml(shown()) + '</h2>'
          + inv().actionButton({ plain: true, className: 'team-icon-btn team-head__rename', ariaLabel: label, title: why || label, disabled: Boolean(why), dataset: { 'project-action': 'rename' }, trustedHtml: PEN });
      },
      start() {
        if (editing || reason()) return;
        editing = { value: named(), busy: false, note: '' };
        syncModal();
      },
      close() {
        editing = null;
        if (modal) { modal.dispose(); modal = null; }
      },
      handle() { return false; },
    };
  }

  // ------------------------------------------------------------ copy

  // `say(text)`: where a failed copy is also said (the box's note), besides the button's own label.
  function createCopy({ timers, view, say }) {
    const shown = new Map(); // button -> { label, icon, timer }: what it was before it said anything (kept across quick clicks)
    let stopped = false;
    return {
      // Said on the button itself for a moment; a redraw of the log puts the plain button back.
      async copy(target, text) {
        if (typeof text !== 'string') return;
        const clipboard = view && view.jennyShell && view.jennyShell.clipboard;
        let ok = false;
        try { if (clipboard && typeof clipboard.writeText === 'function') { await clipboard.writeText(text); ok = true; } } catch (_error) { ok = false; }
        if (stopped || !target.isConnected) return;
        const was = shown.get(target) || { label: target.getAttribute('aria-label'), icon: target.innerHTML, timer: null };
        if (was.timer !== null) timers.clear(was.timer);
        const said = ok ? jt('team.conv.copied', 'Copied') : jt('team.message.copyFailed', 'The message could not be copied.');
        target.innerHTML = ok ? CHECK : was.icon;
        target.setAttribute('aria-label', said);
        if (!ok && typeof say === 'function') say(said);
        was.timer = timers.set(() => { shown.delete(target); if (target.isConnected) { target.innerHTML = was.icon; target.setAttribute('aria-label', was.label); } }, COPIED_MS);
        shown.set(target, was);
      },
      stop() { stopped = true; for (const one of shown.values()) timers.clear(one.timer); shown.clear(); },
    };
  }

  // ------------------------------------------------------------ the paint loop & text fast lane

  // Fast lane for pure streaming text deltas (C5): patches only changed Markdown units in `.team-msg__text`
  // on a ~32 ms RAF cadence without rebuilding `regions.live` or calling full `draw()`. Structural transitions
  // (first post-tool word, tools, resets, approvals, stream end) fall back cleanly to full `writeLive` / `draw()`.
  function createLiveFastLane({ s, ch, live, regions, pop, follow, clock, timers, frames, liveMarkdown, every }) {
    let api = typeof globalThis !== 'undefined' && globalThis.rendererTeamStreamMarkdown ? globalThis.rendererTeamStreamMarkdown : null;
    if (!api && typeof require === 'function') { try { api = require('./renderer-team-stream-markdown'); } catch (_err) { api = null; } }
    let popTimer = null;
    const clearPop = () => { if (popTimer !== null) { timers.clear(popTimer); popTimer = null; } };
    const md = api && typeof api.createStreamMarkdown === 'function'
      ? api.createStreamMarkdown({ clock, frames, timers, fallbackRender: (t) => liveMarkdown(t), onPatch: () => { if (!s.disposed) follow(); } })
      : null;

    const streamKey = () => (md && s.stream && !s.stream.ended && s.stream.text ? String(s.stream.id || s.liveTurn || 'live') + ':' + (s.streamEpoch || 0) : '');
    const liveFinalOf = (v) => {
      if (!v.live || !s.stream || s.stream.ended || !s.stream.text || v.live.id !== s.liveTurn) return '';
      if (Array.isArray(s.stream.tools) && s.stream.tools.some((t) => t && t.state === 'running')) return '';
      const words = tl.liveWords(v.live.text, s.stream.text, v.live.messages);
      if (v.live.leadIn && words === v.live.leadIn) return '';
      if (v.live.leadIn && words.startsWith(v.live.leadIn + '\n\n')) return words.slice(v.live.leadIn.length + 2);
      if (v.live.tools > 0 && v.live.text && words === v.live.text) return '';
      if (v.live.tools > 0 && v.live.text && words.startsWith(v.live.text + '\n\n')) return words.slice(v.live.text.length + 2);
      return words;
    };
    const targetEl = () => {
      const sk = streamKey();
      if (!sk || !regions.live) return null;
      const want = 'stream:' + sk;
      return Array.from(regions.live.querySelectorAll('.team-msg__text[data-keep]')).find((el) => el.getAttribute('data-keep') === want) || null;
    };
    const schedulePop = () => {
      if (!s.popTurn || s.popTurn !== s.liveTurn || popTimer !== null || s.disposed) return;
      popTimer = timers.set(() => { popTimer = null; if (!s.disposed && s.popTurn) pop.paint(ch.view()); }, every);
    };
    return {
      key: streamKey,
      syncAfterWrite(v) {
        if (!md) return;
        const sk = streamKey();
        const finalText = sk ? liveFinalOf(v) : '';
        const el = finalText ? targetEl() : null;
        if (!el) { if (md.state().streamId) md.reset(); return; }
        const hasUnits = Array.from(el.children || []).some((child) => child.hasAttribute && child.hasAttribute('data-stream-unit-index'));
        if (!hasUnits || md.state().streamId !== sk || md.state().lastText !== finalText) md.patchNow(el, finalText, sk);
      },
      tryDelta() {
        if (!md) return false;
        const sk = streamKey();
        const el = sk ? targetEl() : null;
        if (!el) return false;
        const finalText = liveFinalOf(ch.view());
        if (!finalText) return false;
        live.text = s.stream.text;
        live.at = clock();
        md.schedule(targetEl, finalText, sk);
        schedulePop();
        return true;
      },
      reset() { clearPop(); if (md) md.reset(); },
      pending: () => Boolean((md && md.pending()) || popTimer !== null),
      dispose() { clearPop(); if (md) md.dispose(); },
    };
  }

  // A stream event paints on the next animation frame; several in one frame paint once. Pure text deltas on an active
  // writing turn route through `fastLane` (~32 ms incremental unit patch); structural changes and reasoning-only updates
  // keep the `every` ms cadence through `draw()`.
  function createPainter({ s, live, timers, frames, clock, draw, every, fastLane = null }) {
    let frame = null;
    let timer = null;
    let seen = [];
    let paintedAt = -Infinity;
    const later = (wait) => { if (timer === null) timer = timers.set(() => { timer = null; soon(); }, wait); };
    function tryFastText() {
      if (!fastLane || frame !== null || timer !== null) return false;
      const stream = s.stream;
      if (!stream || stream.ended || !stream.text) return false;
      const next = [stream.id, stream.text, stream.ended, stream.status, stream.tools, s.popTurn ? stream.reasoning : null];
      if (seen.length !== next.length) return false;
      for (let i = 0; i < next.length; i += 1) if (i !== 1 && next[i] !== seen[i]) return false;
      if (!fastLane.tryDelta()) return false;
      seen = next;
      return true;
    }
    function paint() {
      const stream = s.stream;
      const now = clock();
      const wait = live.at + every - now;
      if (stream && stream.text && live.text && stream.text !== live.text && wait > 0) { later(wait); return; }
      // An event that changes nothing drawn (a reasoning delta while the popover is closed) paints nothing.
      const next = stream ? [stream.id, stream.text, stream.ended, stream.status, stream.tools, s.popTurn ? stream.reasoning : null] : [];
      if (next.length === seen.length && next.every((k, i) => k === seen[i])) return;
      if (next.length === seen.length && now < paintedAt + every && next.every((k, i) => i === next.length - 1 || k === seen[i])) { later(paintedAt + every - now); return; }
      seen = next;
      paintedAt = now;
      draw();
    }
    function soon() {
      if (frame !== null || s.disposed) return;
      frame = frames.request(() => { frame = null; if (!s.disposed) paint(); });
    }
    function stop() {
      if (timer !== null) timers.clear(timer);
      if (frame !== null) frames.cancel(frame);
      timer = null;
      frame = null;
    }
    return { soon, tryFastText, stop, pending: () => frame !== null || timer !== null || Boolean(fastLane && fastLane.pending()) };
  }

  // ------------------------------------------------------------ the head

  // Back and the title (the Team tab only) and the project (row 223 C11: the project only, no driver words); in the Board's
  // column one line of who views, and the readers' line (E68: nothing dismisses it; the Team tab draws it under the box).
  // `find` (row 175 item 8): { open, html } from renderer-team-project-find.js: the magnifier, or the field's slot.
  // `files` (item 1): the Files button's markup from renderer-team-project-paths.js ('' on the Board), before the magnifier;
  // `acts` (F13): Ask a teammate from renderer-team-project-actions.js ('' on the Board), before it.
  // `list`: "Show the list" while the Team tab's list is hidden (row 221), after Back.
  function headHtml({ board, projectId, projectName, titleHtml, standing, find = { open: false, html: '' }, files = '', acts = '', list = '', ticket = '' }) {
    const back = jt('team.chat.back', 'Back to the list');
    const sub = board ? (typeof board.viewers === 'function' ? String(board.viewers() || '') : '') : projectName;
    const lead = board ? '' : inv().actionButton({ plain: true, className: 'team-icon-btn team-back', ariaLabel: back, title: back, dataset: { 'team-tab-action': 'back' }, trustedHtml: BACK }) + list + titleHtml();
    const subHtml = !board && projectName && projectId
      ? inv().actionButton({
          plain: true,
          className: 'team-head__project-link',
          ariaLabel: jt('team.conv.openProject', 'Open {project} home', { project: projectName }),
          title: jt('team.conv.openProject', 'Open {project} home', { project: projectName }),
          dataset: { 'team-tab-action': 'project-open', 'project-id': projectId },
          trustedHtml: '<span dir="auto">' + escapeHtml(projectName) + '</span>' + PROJECT_CHEVRON,
        })
      : (sub ? '<span class="team-head__sub" dir="auto">' + escapeHtml(sub) + '</span>' : '');
    const actsHtml = acts ? '<div class="team-head__actions">' + acts + '</div>' : '';
    return '<header class="team-head"' + (find.open ? ' data-find-open' : '') + '>' + lead + subHtml + ticket
      + actsHtml + files + (board ? '<span class="team-head__sub" data-standing="true" dir="auto">' + escapeHtml(standing) + '</span>' : find.html) + '</header>';
  }

  // The parts of the box written as text or state, not markup (C4, C5): the footer rule (`rule`: '' on the Board, which has none) and the
  // @Jenny cue on the box (`asking`). The field is never touched.
  function paintRule(els, made) {
    if (els.rule && els.rule.textContent !== (made.rule || '')) els.rule.textContent = made.rule || '';
    const shell = els.shell;
    if (shell.classList.contains('team-composer--asking') !== Boolean(made.asking)) shell.classList.toggle('team-composer--asking', Boolean(made.asking));
    if (made.asking) { if (shell.dataset.askingJenny !== 'true') shell.dataset.askingJenny = 'true'; } else if (shell.hasAttribute('data-asking-jenny')) shell.removeAttribute('data-asking-jenny');
  }

  return { RENAME_ID, remember, noteLine, sendAgainWhy, paintRule, poolNodes, poolRead, oneModel, teamModel, channelShellHtml, createHistory, createQuestions, createTitle, createCopy, createLiveFastLane, createPainter, headHtml };
});
