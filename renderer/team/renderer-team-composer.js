/* The team channel's composer (row 123, slices 2a-5b and 2a-6a): one per shown
 * channel, inside the composer region the Team tab creates once for that
 * channel and never replaces, so a push never touches the text, the caret or
 * the focus. A thread column has its own, with `threadRootId`: it posts,
 * keeps its draft and sends typing for that thread, reads "Reply in thread",
 * and Up edits your last reply there.
 *
 * - A text area CSS sizes to its text (`dir="auto"`), Mention (@Jenny first in a channel, then the team's people and
 *   @channel; row 223 Phase 3), Code block, a hint and Send. Enter sends, Shift+Enter
 *   is a new line, Enter during IME composition does nothing, and blank text
 *   is not sent. Up in an empty composer edits your last message.
 * - The hint: "Markdown · Enter to send", "Sends when reconnected" while
 *   reconnecting, "Sends when the host is back" while the host is offline.
 *   The composer stays usable in both: posts queue in the outbox. A refusal
 *   (too large, the draft limit) is said in the hint by its words and the
 *   text stays.
 * - Drafts: read once when the channel opens (an answer that comes after
 *   typing is ignored); saved 500 ms after the last input, one call in flight
 *   with the latest text after it, and once on leaving (not when the team
 *   locked). Leaving write mode (the role changed) keeps the text for a save
 *   still owed; coming back reads the draft again as a fresh composer does.
 *   An empty composer clears the draft.
 * - Your own typing goes out at most once every 3 s per channel, never for an
 *   empty composer. The typing line above the composer has a fixed height
 *   and shows who is typing, never you.
 * - A read-only member sees one sentence naming the owner instead (and saying they can download files).
 * - Row 173: in an archived channel nobody can post, so the composer is one line saying so with an Unarchive button (greyed
 *   with its reason for anyone but the owner). It follows the channel's row: archiving or unarchiving swaps it in place.
 * - Files (slice 2c renderer): renderer-team-attach.js owns the paperclip, paste, the drop, the chips and why Send
 *   is greyed; here the hint and Send's tooltip say that reason, Enter does nothing while it applies, and a post
 *   carries the files' ids in chip order. A message with files is never queued: offline it waits greyed.
 * - The mention list opens from its button or when an `@` that starts a word is typed; typing on filters it by the start of a
 *   name (any word of it), a pick replaces what was typed, and a space, no match or Esc closes it. In a direct conversation it
 *   lists only that conversation's other people, never @channel. A press on it keeps the focus in the text area (its default
 *   is prevented, so no blur follows), and Esc closes it from anywhere in the composer.
 * - @Jenny (renderer-team-channel-jenny.js): the first mention option in a channel, greyed with its reason for anyone who may not ask
 *   (never picked, skipped by the arrows), never in a direct conversation. While the draft holds her token one `.team-composer__scope`
 *   line says what she reads (in a project's channel its brief and decisions only as the host holds them, read once per project:
 *   `createBrain`). After an ask posts from the main timeline `onAsked({ entryId, messageId })` opens its thread. A member whose
 *   name is "Jenny" (or "channel") is shown as "@Jenny (member)", so the two mentions never share a name in the text.
 * - Links (row 223 Phase 7, renderer-team-composer-refs.js): typing `#` at a word start, or the `#` button, opens the list of chats, boards and
 *   decisions; a pick is a chip above the text (at most 8, kept per channel for this run, never in the draft) and the post carries them as `refs`. In a
 *   project's channel a Board chip of that project is what @Jenny reads: the scope line says so. Chips alone are not a message.
 * - Row 226 (renderer-team-channel-controls.js): where the frame hands the composer the team's GPU list (`pool`), a channel's bar is a left group
 *   (mention, link, code, attach, a divider, the Tools chip) and a right group (the model pill, Ask Jenny and Send; the Jenny parts never in a direct
 *   conversation): the Project Chat's own chip, pill and line above the box, acting on the channel's settings (renderer-team-composer-bar.js).
 *   The hint is the footer rule under the box (audit C1: its words wrap, never cut), and the box wears an accent while the draft asks. The hint reads "Enter sends · Ctrl+Enter asks Jenny", "Enter asks
 *   Jenny" while the draft asks, "Pick a model to ask Jenny" while the team default is offered by no ready PC and the channel has no pick.
 *   A draft asks when it holds her token or `@Jenny` typed by hand (`asksJenny`; the post then carries her token in its place); then Send
 *   reads Ask Jenny and the separate button goes. Ask Jenny and Ctrl+Enter (Cmd+Enter) send the draft as an ask, token first. Where she
 *   cannot answer (a reader, no model) both are greyed with the reason; a message that asks nothing still goes.
 * Names are text: escaped in markup, set through textContent elsewhere, and a
 * picked name is inserted as text, never as markup. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-chat-store'), require('./renderer-team-chat-writes'), require('./renderer-team-attach'), require('./renderer-team-channel-menu'), require('./renderer-team-composer-refs'), require('./renderer-team-composer-bar'));
    return;
  }
  root.rendererTeamComposer = factory(root.rendererTeamChatStore, root.rendererTeamChatWrites, root.rendererTeamAttach, root.rendererTeamChannelMenu, root.rendererTeamComposerRefs, root.rendererTeamComposerBar);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (chatStore, chatWrites, attachModule, channelMenu, composerRefs, barModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const DRAFT_PAUSE_MS = 500;
  const TYPING_EVERY_MS = 3_000;
  const AT = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.6"/><path d="M10.6 8v1.1a1.7 1.7 0 0 0 3.4 0V8a6 6 0 1 0-2.4 4.8"/></svg>';
  const CODE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"/></svg>';
  // The @Jenny module (resolved when used: it loads after the writes and before the rows).
  function jenny() { return globalThis.rendererTeamChannelJenny || (typeof require === 'function' ? require('./renderer-team-channel-jenny') : null); }
  const TAKEN = new Set(['jenny', 'channel']); // the names of the two options that are not people
  const lastTyping = new Map(); // team|channel -> when your typing last went out (kept across composers)
  let seq = 0;

  function inv() { return globalThis.inventory || {}; }

  function typingText(names) {
    const shown = names.map((name) => chatStore.isolate(name));
    if (!shown.length) return '';
    if (shown.length === 1) return jt('team.typing.one', '{name} is typing', { name: shown[0] });
    if (shown.length === 2) return jt('team.typing.two', '{first} and {second} are typing', { first: shown[0], second: shown[1] });
    return jt('team.typing.many', 'Several people are typing');
  }

  // `ctx()` is the tab's context for this frame's team: { state, me, canWrite, ownerName,
  // people: [{ member_id, display_name }], nameOf(id), knownName(id), locked, channelName }.
  // `listen(fn) -> off`: the project store's `subscribe` for the scope line's brain state (default: the app's).
  // `pool()`: the team's GPU list (renderer-team-channel-controls.js `poolRead`); given, a channel's box has the Tools chip, model pill and Ask Jenny.
  function createComposer({ root, chat, teamId, channelId, ctx, writes, onEditLast, onAsked = null, threadRootId = null, listen = null, pool = null }) {
    const id = 'teamComposer' + (seq += 1);
    const hintId = id + '-hint'; // the rule under the box: one per composer, and what the text area is described by
    let mode = '';
    let input = null;
    let error = '';
    let needsOnline = false; // the hint says files need the team online
    let disposed = false;
    let touched = false;
    const where = threadRootId ? { channel_id: channelId, thread_root_id: threadRootId } : { channel_id: channelId };
    let names = new Map();
    const draft = { saved: null, timer: null, busy: false, again: false, final: null };
    let menu = { open: false, index: 0, options: [], at: null }; // `at`: the typed `@query` a pick replaces ({ start, end }), null from the button
    const attach = attachModule.createAttach({ root, teamId, channelId, threadRootId, ctx, onChange: () => refresh() });
    // What the project's brief and decisions hold, for the @Jenny scope line: asked only when she is asked in a project's channel.
    const refsBox = composerRefs.createComposerRefs({ teamId, channelId, threadRootId, ctx, input: () => input, host: () => root.closest('.team-thread') || root.closest('.team-main') || root,
      say: (text) => { error = text; refresh(); }, changed: () => { if (!disposed && mode === 'write') refresh(); }, edited: () => onInput() });
    let box = null; // the channel's Tools chip, model pill and line above the box (renderer-team-channel-controls.js), made when first drawn
    const bar = barModule.createBar(root);
    const brain = jenny() ? jenny().createBrain({ call: (method, payload) => writes.call(method, payload), listen, onChange: () => { if (!disposed && mode === 'write') refresh(); } }) : null;

    const q = (selector) => root.querySelector(selector);
    // The text a draft save sends: the composer's, or once it is gone (write mode left, disposed) the text
    // kept then; null sends nothing.
    const wire = () => (mode === 'write' && !disposed && input ? chatWrites.toWire(input.value, names) : draft.final);

    // ------------------------------------------------------------ the channel box (row 226)

    function boxOf(c) {
      if (typeof pool !== 'function' || !jenny() || !jenny().mentionOption(c)) return null;
      const controls = globalThis.rendererTeamChannelControls || (typeof require === 'function' ? require('./renderer-team-channel-controls') : null);
      if (!controls) return null;
      if (!box) {
        box = controls.createChannelBox({ root, idPrefix: id + '-', teamId, channelId, ctx, row: () => (typeof chat.channel === 'function' ? chat.channel(teamId, channelId) : null), pool,
          call: (method, payload) => writes.call(method, payload), redraw: () => { if (!disposed && mode === 'write') refresh(); }, timeText: () => '',
          fail: (text) => { if (disposed) return; error = text; refresh(); } });
      }
      return box;
    }
    // Ask Jenny's button (nothing is drawn while the draft asks: Send reads Ask Jenny then). `why`: the reason it is greyed, or ''.
    const askHtml = (why) => barModule.askHtml(jt('team.channelBox.ask', 'Ask Jenny'), { why,
      title: why ? jt('team.channelBox.askBlocked', 'Ask Jenny. {reason}', { reason: why }) : jt('team.channelBox.askTitle', 'Ask Jenny (Ctrl+Enter)') });
    function dropBox() { if (box) box.dispose(); box = null; bar.reset(); }
    // ------------------------------------------------------------ markup

    // Dictation mic button paired with this composer's `[data-dictation-target]` (matches Project Chat).
    function micHtml() {
      const on = globalThis.rendererDictationLive?.isEnabled?.() === true;
      const base = globalThis.rendererDictationController?.micButtonOptions?.() || {};
      return inv().actionButton({ ...base, plain: true, className: 'team-icon-btn', ariaLabel: jt('team.box.dictate', 'Dictate'), disabled: !on, dataset: { 'dictation-button': 'true' },
        title: on ? base.title : jt('team.box.dictateOff', 'Turn on dictation in Settings to use it here.') });
    }

    function writeHtml(c) {
      const label = threadRootId ? jt('team.composer.threadLabel', 'Reply in thread')
        : c.direct ? jt('team.dm.composerLabel', 'Message {names}', { names: c.channelTitle }) : jt('team.composer.label', 'Message #{channel}', { channel: c.channelName });
      const mention = jt('team.composer.mention', 'Mention someone');
      const code = jt('team.composer.code', 'Code block');
      const dictTarget = threadRootId ? 'team-thread' : 'team-channel';
      return '<div class="team-typing" aria-live="polite"></div><p class="team-composer__scope" role="status" hidden></p><div class="team-composer">' + refsBox.html() + attach.trayHtml()
        + '<textarea class="team-composer__input" rows="1" dir="auto" spellcheck="true" data-composer-image-paste="true" data-dictation-target="' + dictTarget + '" aria-label="' + escapeHtml(label) + '" placeholder="' + escapeHtml(label)
        + '" aria-autocomplete="list" aria-controls="' + id + '-list" aria-describedby="' + hintId + '"></textarea>'
        + '<div class="team-menu team-menu--mention" id="' + id + '-list" role="listbox" aria-label="' + escapeHtml(jt('team.composer.mentionList', 'People to mention')) + '" hidden></div>'
        + '<div class="team-composer__bar">' + barModule.groupsHtml(
          inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: mention, title: mention, ariaHaspopup: 'listbox', ariaExpanded: false, dataset: { 'team-composer': 'mention' }, trustedHtml: AT })
          + refsBox.buttonHtml()
          + inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: code, title: code, dataset: { 'team-composer': 'code' }, trustedHtml: CODE })
          + attach.buttonHtml(c)
          + micHtml(),
          barModule.sendHtml(jt('team.composer.send', 'Send'))) + '</div></div>' + barModule.footHtml(hintId);
    }

    function readText(c) {
      return c.ownerName
        ? jt('team.composer.readOnlyFiles', 'You can read this team’s channels and download its files. Ask {owner} for write access to post or attach files.', { owner: chatStore.isolate(c.ownerName) })
        : jt('team.composer.readOnlyFilesNoOwner', 'You can read this team’s channels and download its files. Ask the owner for write access to post or attach files.');
    }
    function readHtml(c) {
      return '<div class="team-typing" aria-live="polite"></div><p class="team-composer team-composer--closed">' + escapeHtml(readText(c)) + '</p>';
    }

    const archivedText = (c) => jt('team.channels.composer.archived', '#{channel} is archived. Its messages stay readable; nobody can post in it.', { channel: c.channelName });
    function archivedHtml(c) {
      return '<div class="team-typing" aria-live="polite"></div><div class="team-composer team-composer--closed"><div class="team-closed__row"><span class="team-closed__text" dir="auto">'
        + escapeHtml(archivedText(c)) + '</span>' + inv().actionButton({ label: jt('team.channels.composer.unarchive', 'Unarchive'), size: 'sm', dataset: { 'chan-composer': 'unarchive' },
          disabled: Boolean(c.unarchiveWhy), title: c.unarchiveWhy || '' }) + '</div><p class="team-closed__error team-set-note" role="alert" hidden></p></div>';
    }
    // Unarchive: the row's push swaps this line for the composer; a refusal is said under the line.
    async function unarchive() {
      const answer = await chat.manageChannel('chatChannelArchive', { team_id: teamId, channel_id: channelId, on: false });
      const note = disposed ? null : q('.team-closed__error');
      if (note) { note.textContent = answer.ok ? '' : channelMenu.failText(answer); note.hidden = Boolean(answer.ok); }
    }

    // ------------------------------------------------------------ state lines

    // `shown`: the channel box's parts and whether the draft asks, or null for a box with no controls.
    function hintText(c, shown) {
      if (error) return error;
      if (c.state === 'offline') return jt('team.composer.hintOffline', 'Sends when the host is back');
      if (c.state === 'reconnecting' || c.state === 'connecting') return jt('team.composer.hintReconnecting', 'Sends when reconnected');
      if (shown) {
        if (shown.parts.down) return jt('team.channelBox.hintPick', 'Pick a model to ask Jenny');
        return shown.asks ? jt('team.channelBox.hintAsks', 'Enter asks Jenny') : jt('team.channelBox.hintRule', 'Enter sends · Ctrl+Enter asks Jenny');
      }
      return jt('team.composer.hint', 'Markdown · Enter to send');
    }
    function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }
    function refresh() {
      const c = ctx();
      if (mode === 'archived') {
        setText(q('.team-closed__text'), archivedText(c));
        const button = q('[data-chan-composer="unarchive"]');
        if (button) { button.disabled = Boolean(c.unarchiveWhy); button.title = c.unarchiveWhy || ''; }
      } else if (mode === 'read') setText(q('.team-composer--closed'), readText(c));
      else {
        const reason = blocked();
        const hint = q('.team-composer__hint');
        const scope = q('.team-composer__scope');
        // Only where she may be asked: a token typed by hand in a direct conversation or by a reader says nothing.
        // Cheap first: the draft is turned into its wire form only when it names her at all (this runs on every store change).
        const asks = Boolean(jenny() && /@jenny/i.test(input.value) && jenny().asksJenny(input.value, names, c));
        const channelBox = boxOf(c);
        bar.ensureSlots(Boolean(channelBox));
        const parts = channelBox ? channelBox.parts(c) : null;
        setText(hint, error || reason || hintText(c, parts ? { parts, asks } : null));
        if (hint) { if (reason && !error) hint.dataset.tone = 'blocked'; else delete hint.dataset.tone; }
        if (scope) {
          const readFiles = parts ? parts.readFiles : true;
          setText(scope, asks ? jenny().scopeText(c, { thread: Boolean(threadRootId), brain: brain ? brain.forChannel(teamId, c) : null, readFiles }) + refsBox.scopeSuffix(c) : '');
          scope.hidden = !asks;
        }
        const empty = input.value.trim() ? '' : jt('team.composer.sendEmpty', 'Type a message first.');
        const button = q('[data-team-composer="send"]');
        if (button) {
          // Nothing to send greys Send with its reason, as the desktop composer does; a files reason comes first.
          const why = reason || empty;
          if (parts && asks) {
            // The draft asks: Send reads Ask Jenny, and waits for a model that answers.
            const stop = why || parts.hold;
            button.disabled = Boolean(stop);
            button.title = stop ? jt('team.channelBox.askBlocked', 'Ask Jenny. {reason}', { reason: stop }) : jt('team.channelBox.askSendTitle', 'Ask Jenny (Enter)');
          } else {
            button.disabled = Boolean(why);
            button.title = why ? jt('team.attach.sendTitle', 'Send. {reason}', { reason: why }) : jt('team.composer.sendTitle', 'Send (Enter)');
          }
          bar.setSend(button, parts && asks ? jt('team.channelBox.ask', 'Ask Jenny') : jt('team.composer.send', 'Send'), Boolean(parts && asks));
        }
        bar.setAsking(q('.team-composer'), Boolean(parts && asks));
        if (parts) {
          bar.drawSlot('tools', parts.tools, channelBox.writeSlot);
          bar.drawSlot('model', parts.model, channelBox.writeSlot);
          bar.drawSlot('above', parts.above);
          bar.drawSlot('ask', asks ? '' : askHtml(reason || parts.whyNot || empty || parts.hold));
        }
        const mic = q('[data-dictation-button]');
        if (mic) {
          const on = globalThis.rendererDictationLive?.isEnabled?.() === true;
          const base = globalThis.rendererDictationController?.micButtonOptions?.() || {};
          mic.disabled = !on;
          mic.title = on ? (base.title || jt('composer.dictation.buttonTitle', 'Dictate: hold, or press Ctrl+Space')) : jt('team.box.dictateOff', 'Turn on dictation in Settings to use it here.');
        }
        attach.refresh();
      }
      setText(q('.team-typing'), typingText(chat.typing(teamId, channelId, threadRootId).filter((who) => who !== c.me).map((who) => c.nameOf(who))));
    }

    // ------------------------------------------------------------ drafts

    function loadDraft() {
      void writes.call('chatDraftGet', where).then((answer) => {
        if (disposed || mode !== 'write' || !answer || !answer.ok || typeof answer.text !== 'string') return;
        if (touched) return; // typed text wins over a late answer
        draft.saved = answer.text;
        if (answer.text) { input.value = chatWrites.toDisplay(answer.text, ctx().knownName, names); refresh(); }
      });
    }
    function scheduleDraft() {
      clearTimeout(draft.timer);
      draft.timer = setTimeout(saveDraft, DRAFT_PAUSE_MS);
    }
    async function saveDraft() {
      clearTimeout(draft.timer);
      draft.timer = null;
      if (draft.busy) { draft.again = true; return; }
      const text = wire();
      if (text === null || text === draft.saved || (draft.saved === null && !text)) return;
      draft.busy = true;
      const answer = await writes.call('chatDraftSet', { ...where, text });
      draft.busy = false;
      if (answer && answer.ok) draft.saved = text;
      else if (!disposed) { error = chatWrites.failText(answer); refresh(); }
      if (draft.again) { draft.again = false; void saveDraft(); }
    }

    // ------------------------------------------------------------ sending

    function typingOut() {
      if (!input.value.trim()) return;
      const key = teamId + '|' + channelId + '|' + (threadRootId || '');
      const now = Date.now();
      if (lastTyping.has(key) && now - lastTyping.get(key) < TYPING_EVERY_MS) return;
      lastTyping.set(key, now);
      void writes.call('chatTyping', where);
    }

    // Why Send is greyed now, or '' (renderer-team-attach.js `blockReason`).
    function blocked() { return mode === 'write' && input ? attach.blockReason(Boolean(input.value.trim())) : ''; }

    // `asking`: Ask Jenny or Ctrl+Enter, which send the draft as an ask (her token first when it does not name her).
    async function send(asking = false) {
      const raw = input.value;
      if (!raw.trim() || blocked()) return;
      const c = ctx();
      const channelBox = boxOf(c);
      const asks = Boolean(jenny()) && (jenny().asksJenny(raw, names, c) || (asking && Boolean(channelBox)));
      if (asks && channelBox) {
        // A draft that asks waits for a member who may ask and a model that answers; it says why, and a message that asks nothing is not held.
        const stop = channelBox.whyNot() || channelBox.parts().hold;
        if (stop) { error = stop; refresh(); return; }
      }
      const uploads = attach.release(); // pictures held until now (JB-662)
      // Words changed while they uploaded are not what was sent off: Send is there again.
      if (uploads && (!(await uploads) || disposed || input.value !== raw || blocked())) { if (!disposed) refresh(); return; }
      const ids = attach.ids();
      const text = asks ? jenny().askWire(chatWrites.toWire(raw, names), asking) : chatWrites.toWire(raw, names);
      const links = refsBox.refs();
      const answer = await writes.post(channelId, text, threadRootId, ids, ...(links.length ? [links] : []));
      if (answer === null || disposed) return;
      if (answer.ok) {
        // An ask from the main timeline: its thread opens for this member (the post's message id comes with the outbox's settle).
        if (onAsked && !threadRootId && jenny() && jenny().mentionsJenny(text)) onAsked({ entryId: answer.entry_id || null, messageId: answer.message_id || null });
        if (input.value === raw) { input.value = ''; names = new Map(); }
        if (ids.length) attach.clearSent(ids); // a file added while the post was out stays
        refsBox.clear(links); // so does a chip
        error = '';
        void saveDraft();
      } else {
        // A file the host no longer has (staged an hour ago, or a host restart): its chip says so and offers Retry.
        const expired = ids.length && answer.error && answer.error.reason === 'team_chat_not_found' && attach.markExpired();
        error = expired ? '' : chatWrites.failText(answer);
      }
      refresh();
    }

    function insert(text, caretBack = 0) {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      input.setRangeText(text, start, end, 'end');
      if (caretBack) input.setSelectionRange(input.selectionEnd - caretBack, input.selectionEnd - caretBack);
      input.focus();
      onInput();
    }

    function codeBlock() {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      const picked = input.value.slice(start, end);
      const lead = start > 0 && input.value[start - 1] !== '\n' ? '\n' : '';
      insert(lead + '```\n' + picked + '\n```\n', picked ? 0 : 5);
    }

    // ------------------------------------------------------------ mention list

    // The people a mention may name: in a direct conversation its other participants and no @channel; else the team and @channel.
    // `query`: what was typed after the `@`; a name matches when any word of it starts with it.
    function mentionOptions(query = '') {
      const c = ctx();
      const direct = c.direct ? new Set(c.othersOf(channelId) || []) : null;
      const people = c.people.filter((m) => m.member_id !== c.me && (!direct || direct.has(m.member_id)))
        .map((m) => {
          // A name that is another option's ("Jenny", "channel") is shown with a suffix and a note, so the text can tell the two apart.
          const clash = TAKEN.has(String(m.display_name).trim().toLowerCase());
          return { id: m.member_id, name: m.display_name, shown: '@' + m.display_name + (clash ? ' (' + jt('team.composer.memberSuffix', 'member') + ')' : ''),
            note: clash ? jt('team.composer.sameNameNote', 'teammate with this name') : '' };
        });
      const lead = jenny() ? jenny().mentionOption(c) : null;
      const rest = direct ? people : people.concat({ id: 'channel', name: '@channel', shown: '@channel', note: jt('team.composer.channelNote', 'everyone here') });
      const options = lead ? [lead].concat(rest) : rest;
      const typed = query.toLowerCase();
      return typed ? options.filter((o) => o.name.replace(/^@/, '').toLowerCase().split(/\s+/).some((word) => word.startsWith(typed))) : options;
    }
    function markMenu() {
      const list = q('.team-menu--mention');
      const items = [...list.querySelectorAll('[role="option"]')];
      items.forEach((el, i) => el.setAttribute('aria-selected', String(i === menu.index)));
      input.setAttribute('aria-activedescendant', id + '-opt' + menu.index);
      const current = items[menu.index];
      if (current && typeof current.scrollIntoView === 'function') current.scrollIntoView({ block: 'nearest' });
    }
    function drawMenu() {
      const list = q('.team-menu--mention');
      list.innerHTML = menu.options.map((o, i) => '<div class="team-row team-row--link" role="option" id="' + id + '-opt' + i + '" aria-selected="' + (i === menu.index) + '"'
        + (o.disabled ? ' aria-disabled="true" title="' + escapeHtml(o.why) + '"' : '') + '>'
        + '<span class="team-row__name" dir="auto">' + escapeHtml(o.name) + '</span>' + (o.note ? '<span class="team-row__note">' + escapeHtml(o.note) + '</span>' : '') + '</div>').join('');
      markMenu();
    }
    // The first entry that can be picked (a greyed @Jenny never is the first choice).
    const firstPickable = (options) => Math.max(0, options.findIndex((o) => !o.disabled));
    function openMentions(at = null, options = mentionOptions()) {
      menu = { open: true, index: firstPickable(options), options, at };
      drawMenu();
      q('.team-menu--mention').hidden = false;
      q('[data-team-composer="mention"]').setAttribute('aria-expanded', 'true');
      input.focus();
    }
    function closeMentions() {
      if (!menu.open) return;
      menu.open = false;
      q('.team-menu--mention').hidden = true;
      q('[data-team-composer="mention"]').setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }
    function pickMention(index) {
      const option = menu.options[index];
      if (option && option.disabled) return; // greyed: it stays in the list with its reason
      const at = menu.at;
      closeMentions();
      if (!option) return;
      const token = '<@' + option.id + '>';
      // Two people of one name: the second is told apart by a number, so one shown name never stands for two tokens.
      let shown = option.shown;
      for (let n = 2; names.has(shown) && names.get(shown) !== token; n += 1) shown = option.shown + ' (' + n + ')';
      names.set(shown, token);
      if (at) input.setSelectionRange(at.start, at.end); // the typed @query is what the name replaces
      insert(shown + ' ');
    }
    // An `@` that starts a word, just before the caret: the list follows what is typed after it.
    function syncMentions() {
      const caret = input.selectionStart ?? input.value.length;
      const typed = /(^|\s)@([^\s@]*)$/.exec(input.value.slice(0, caret));
      if (!typed) { if (menu.open && menu.at) closeMentions(); return; }
      const options = mentionOptions(typed[2]);
      if (!options.length) { closeMentions(); return; }
      const at = { start: caret - typed[2].length - 1, end: caret };
      if (menu.open) {
        const index = Math.min(menu.index, options.length - 1);
        menu = { open: true, index: options[index].disabled ? firstPickable(options) : index, options, at };
        drawMenu();
      } else openMentions(at, options);
    }

    // ------------------------------------------------------------ events

    function onInput() {
      touched = true;
      if (error) error = '';
      typingOut();
      scheduleDraft();
      refresh();
      syncMentions();
      refsBox.onInput(menu.open);
    }

    function onKeydown(event) {
      if (box && box.key(event)) return;
      if (menu.open && chatWrites.isCloseKey(event)) { event.preventDefault(); closeMentions(); return; }
      if (event.target !== input) return;
      if (refsBox.onKeydown(event)) return;
      if (menu.open) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const n = menu.options.length;
          for (let tries = 0; tries < n; tries += 1) {
            menu.index = (menu.index + (event.key === 'ArrowDown' ? 1 : -1) + n) % n;
            if (!menu.options[menu.index].disabled) break; // a greyed entry is skipped
          }
          markMenu();
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); pickMention(menu.index); return; }
      }
      if (chatWrites.isPlainEnter(event)) {
        event.preventDefault();
        void send((event.ctrlKey || event.metaKey) && Boolean(boxOf(ctx())));
        return;
      }
      if (event.key === 'ArrowUp' && !input.value && !event.shiftKey && onEditLast) {
        if (onEditLast()) event.preventDefault();
      }
    }

    function onClick(event) {
      if (refsBox.onClick(event)) return;
      if (box && box.click(event)) return;
      const option = event.target.closest && event.target.closest('[role="option"]');
      if (option && menu.open) { pickMention(Number(option.id.slice((id + '-opt').length))); return; }
      const control = event.target.closest && event.target.closest('[data-team-composer], [data-chan-composer]');
      if (!control || control.disabled) return;
      if (control.dataset.chanComposer === 'unarchive') { void unarchive(); return; }
      if (attach.onClick(control)) return;
      const action = control.dataset.teamComposer;
      if (action === 'send') void send();
      else if (action === 'ask') void send(true);
      else if (action === 'code') codeBlock();
      else if (action === 'mention') { if (menu.open) closeMentions(); else openMentions(); }
    }

    // A press on the list would blur the text area and close the list before its click lands.
    function onMouseDown(event) {
      if (event.target.closest && event.target.closest('.team-menu--mention')) event.preventDefault();
    }
    function onFocusOut(event) {
      if (menu.open && !root.contains(event.relatedTarget)) closeMentions();
    }
    function onPaste(event) {
      if (mode === 'write' && attach.onPaste(event) === 'offline') { error = jt('team.attach.dropOffline', 'Files need the team online'); needsOnline = true; refresh(); }
    }
    // A failed post's text back (message actions): only into an empty box, answered in `detail.done`.
    function onRestore(event) {
      const detail = event.detail;
      if (mode !== 'write' || !input || input.value.trim() || !detail || typeof detail.text !== 'string') return;
      if (detail.probe) { detail.done = true; return; } // asked only whether the box can take it
      names = new Map();
      input.value = chatWrites.toDisplay(detail.text, ctx().knownName, names);
      detail.done = true;
      onInput();
      input.focus();
    }

    // ------------------------------------------------------------ lifecycle

    function build() {
      const c = ctx();
      if (needsOnline && c.online) { needsOnline = false; error = ''; }
      const next = c.archived ? 'archived' : c.canWrite ? 'write' : 'read';
      if (next === mode) { refresh(); return; }
      if (mode === 'write') { draft.final = chatWrites.toWire(input.value, names); void saveDraft(); attach.unmount(); refsBox.unmount(); dropBox(); }
      mode = next;
      root.innerHTML = next === 'write' ? writeHtml(c) : next === 'archived' ? archivedHtml(c) : readHtml(c);
      input = q('.team-composer__input');
      if (input) { attach.mount(); refsBox.mount(root, input); }
      touched = false; // a composer entering write mode reads its draft as a fresh one does
      if (input) loadDraft();
      refresh();
    }

    root.addEventListener('input', onInput);
    root.addEventListener('keydown', onKeydown);
    root.addEventListener('click', onClick);
    root.addEventListener('mousedown', onMouseDown);
    root.addEventListener('focusout', onFocusOut);
    root.addEventListener('paste', onPaste);
    root.addEventListener('team-restore', onRestore);
    build();

    return {
      update: build,
      // The text area F6 and Esc land on (none for a read-only member).
      focusTarget: () => input,
      focus() { if (!input) return false; input.focus(); return true; },
      dispose() {
        if (disposed) return;
        disposed = true;
        root.removeEventListener('input', onInput);
        root.removeEventListener('keydown', onKeydown);
        root.removeEventListener('click', onClick);
        root.removeEventListener('mousedown', onMouseDown);
        root.removeEventListener('focusout', onFocusOut);
        root.removeEventListener('paste', onPaste);
        root.removeEventListener('team-restore', onRestore);
        attach.unmount();
        refsBox.dispose();
        dropBox();
        if (brain) brain.dispose();
        clearTimeout(draft.timer);
        draft.timer = null;
        // Leaving saves the draft once, unless this frame's team locked: then no chat call, not even one owed.
        if (ctx().locked) draft.final = null;
        else if (mode === 'write' && input) { draft.final = chatWrites.toWire(input.value, names); void saveDraft(); }
      },
    };
  }

  return { createComposer, typingText };
});
