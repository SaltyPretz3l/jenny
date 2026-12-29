/* @Jenny in a team channel (row 223 Phase 3, renderer): everything the channel's composer, timeline and thread need to ask
 * Jenny, watch her answer and use it, kept out of those files.
 *
 * - The mention option (`mentionOption`): the first entry of the mention list in a team, custom, project or project
 *   sub-channel, never in a direct conversation. A member who may post and, in a project channel, writes or admins that
 *   project may ask; anyone else sees it greyed with the reason. `scopeText` is the line above the box while the draft
 *   asks her: what she will read and who sees her reply. In a project's channel it names the project's brief and decisions only
 *   where the host has them (`createBrain`: one read of each per project, read when she is asked, read again on a `brain` push of the
 *   project store); while the read is out, or when it says nothing, the sentence is the plain one.
 * - Her live line (`liveItem`): in the open thread, from the chat store's latest stream frame for it. Waiting with a place in
 *   line, reading, writing (her words so far as plain text, never markdown or markup), or the failure sentence.
 *   `afterFor` gives the main timeline's root its "Jenny is replying..." link while a frame is live, and gives her reply the
 *   quiet line (`replyLineHtml`): what she read (the brief and decisions among it when the note says they went in) and whose PC ran it.
 *   While her words arrive the thread changes only the live row's text (`patchLive`); a change of state draws it again.
 *   A failed reply offers its asker "Send again", on the thread's line and (`createChannelAgain`) under the message in the channel.
 * - `asksJenny(text, names, c)` (row 226): whether a draft asks her, by her token from the list or `@Jenny` typed by hand (any case, at a word start,
 *   ending at a word end; a member named Jenny, shown as "@Jenny (member)", never counts), for a member who may ask; `askWire` puts her token
 *   in the typed word's place (or first, for Ask Jenny and Ctrl+Enter). `scopeText` drops its files clause with `readFiles: false`.
 * - `createThreadJenny` is the thread column's part: Continue in Project Chat, the shared centered modal that names the new chat,
 *   and the promote call. One dialog is open at a time (keeping the link mounted behind it); Enter creates, Escape cancels.
 * - `pulseItem` draws a milestone record (a system author with a `pulse`) as a quiet centred note; `pulseClick` opens its chat.
 * - `followAsk` waits for the post of an ask to settle so its thread can open for the one who asked.
 * Names and words from the host or a model are text: escaped in markup, set as values elsewhere. Pure builders apart from the
 * thread part; other renderer modules are found at call time (the app's global, else the file under Node). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-common'));
    return;
  }
  root.rendererTeamChannelJenny = factory(root.rendererTeamCommon);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (common) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const CHANNEL_KINDS = new Set(['team', 'channel', 'project', 'project_sub']);
  const LIVE = new Set(['waiting', 'reading', 'writing']);
  const EVENTS = new Set(['plan', 'upload', 'conversation', 'approval']);
  const TOKEN = /<@jenny>/;
  const TITLE_MAX = 200;
  const ASK_WAIT_MS = 60_000;
  // A live frame older than the host's reply bound (5 minutes) and a margin: its end was missed (a resync drops live frames).
  const FRAME_STALE_MS = 6 * 60_000;
  // Stand-ins for the name and the chat inside a translated sentence: escaped with the rest, then swapped for their markup.
  const NAME_SLOT = '';
  const CHAT_SLOT = '';

  const { load, isolate, ordinal } = common;
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);
  function inv() { return globalThis.inventory || {}; }
  const failText = (error) => { const w = load('rendererSettingsTeamStrings', '../shell/renderer-settings-team-strings'); return w ? w.errorText(error) : ''; };
  // Why her reply failed: the pool's refusal in its own words, a reason the table knows, else the general sentence (never "unknown").
  function replyFailText(reason) {
    const pool = common.poolFailText(reason);
    if (pool) return pool;
    const w = load('rendererSettingsTeamStrings', '../shell/renderer-settings-team-strings');
    const known = Boolean(w && Array.isArray(w._reasons) && w._reasons.includes(reason));
    if (known) return failText({ code: '', reason });
    const tl = load('rendererTeamProjectTimeline', './renderer-team-project-timeline'); // the cause, in the Project Chat's words
    return [failText({ code: '', reason: 'team_jenny_failed' }), tl ? tl.reasonText(tl.failureReason({ reason })) : ''].filter(Boolean).join(' ');
  }

  // ------------------------------------------------------------------ asking

  const isProjectKind = (c) => c.kind === 'project' || c.kind === 'project_sub';
  const roleMayAsk = (c) => Boolean(c.project) && (c.project.role === 'writer' || c.project.role === 'admin');

  // The first entry of the mention list, or null where she is never offered (a direct conversation, a channel not known yet).
  // `disabled` entries carry the reason as `note` and `why` (the row's tooltip).
  function mentionOption(c) {
    if (!c || c.direct || !CHANNEL_KINDS.has(c.kind)) return null;
    const option = { id: 'jenny', name: '@Jenny', shown: '@Jenny', note: jt('team.jenny.mentionNote', 'asks Jenny here'), disabled: false, why: '' };
    if (c.canWrite && (!isProjectKind(c) || roleMayAsk(c))) return option;
    const why = isProjectKind(c)
      ? jt('team.jenny.onlyWriters', 'Only {project}’s writers and admins can ask Jenny here.', { project: isolate((c.project && c.project.name) || c.channelName) })
      : jt('team.jenny.readOnly', 'Read-only members can’t ask Jenny.');
    return { ...option, note: why, why, disabled: true };
  }
  const mentionsJenny = (wire) => TOKEN.test(String(wire || ''));

  // Row 226: her name typed by hand is an ask too. The word `@Jenny` in any case, at a word start (not after a letter, a digit, `_` or `@`) and
  // ending at a word end; a member named Jenny is shown as "@Jenny (member)", and that never counts. -> { index, length } of the first one, or null.
  const TYPED = /(?<![\p{L}\p{N}_@])@jenny(?![\p{L}\p{N}_])/giu;
  function typedAsk(wire) {
    const text = String(wire || '');
    const suffix = ' (' + jt('team.composer.memberSuffix', 'member') + ')';
    for (const hit of text.matchAll(TYPED)) {
      if (!text.startsWith(suffix, hit.index + hit[0].length)) return { index: hit.index, length: hit[0].length };
    }
    return null;
  }
  // The draft `text` (as shown; `names`: the composer's picked names, shown -> token) asks her: her token from the list or the typed word,
  // for a member who may ask here (a project reader, a read-only member, a direct conversation and a channel not known yet never ask).
  function asksJenny(text, names, c) {
    const option = mentionOption(c);
    if (!option || option.disabled) return false;
    const writes = load('rendererTeamChatWrites', './renderer-team-chat-writes');
    const wire = writes ? writes.toWire(String(text || ''), names || new Map()) : String(text || '');
    return mentionsJenny(wire) || typedAsk(wire) !== null;
  }
  // The wire text of an ask: the typed word becomes her token in its place (the first one); with `force` and no word, the token goes first.
  function askWire(wire, force = false) {
    const text = String(wire || '');
    if (mentionsJenny(text)) return text;
    const hit = typedAsk(text);
    if (hit) return text.slice(0, hit.index) + '<@jenny>' + text.slice(hit.index + hit.length);
    return force ? '<@jenny> ' + text : text;
  }

  // What the project's brain gives the line: `{ brief, decisions }` (true where the host holds words), or null where none is known.
  function brainWhat(params, brain) {
    if (!brain || (brain.brief !== true && brain.decisions !== true)) return '';
    if (brain.brief === true && brain.decisions === true) return jt('team.jenny.scopeWhatBoth', '{project}’s brief and decisions', params);
    return brain.brief === true ? jt('team.jenny.scopeWhatBrief', '{project}’s brief', params) : jt('team.jenny.scopeWhatDecisions', '{project}’s decisions', params);
  }

  // What the line above the box says while the draft asks her. The files clause only where the host can read the project's files;
  // in a project's channel or sub-channel the line also names its brief and/or decisions, only as far as `brain` says the host
  // holds them (`brain`: null while that is not known, or when the brain is off or empty: the plain sentence then).
  // `readFiles: false` (the channel's Read and search files switch is off) drops the files clause.
  function scopeText(c, { thread = false, brain = null, readFiles = true } = {}) {
    const files = Boolean(c.project && c.project.files) && readFiles !== false;
    const params = { channel: c.channelName, project: isolate(c.project && c.project.name) };
    const what = isProjectKind(c) && c.project ? brainWhat(params, brain) : '';
    if (what) {
      params.what = what;
      if (thread) {
        return files ? jt('team.jenny.scopeThreadBrainFiles', 'Jenny reads this thread and {what}, and can read {project}’s files. Everyone in #{channel} sees her reply.', params)
          : jt('team.jenny.scopeThreadBrain', 'Jenny reads this thread and {what}. Everyone in #{channel} sees her reply.', params);
      }
      return files ? jt('team.jenny.scopeMainBrainFiles', 'Jenny reads this message and up to 10 before it, and {what}, and can read {project}’s files. Everyone in #{channel} sees her reply.', params)
        : jt('team.jenny.scopeMainBrain', 'Jenny reads this message and up to 10 before it, and {what}. Everyone in #{channel} sees her reply.', params);
    }
    if (thread) {
      return files ? jt('team.jenny.scopeThreadFiles', 'Jenny reads this thread, and can read {project}’s files. Everyone in #{channel} sees her reply.', params)
        : jt('team.jenny.scopeThread', 'Jenny reads this thread. Everyone in #{channel} sees her reply.', params);
    }
    return files ? jt('team.jenny.scopeMainFiles', 'Jenny reads this message and up to 10 before it, and can read {project}’s files. Everyone in #{channel} sees her reply.', params)
      : jt('team.jenny.scopeMain', 'Jenny reads this message and up to 10 before it. Everyone in #{channel} sees her reply.', params);
  }

  // ------------------------------------------------------------------ what the project's brain holds (the scope line's state)

  const hasBrief = (answer) => Boolean(answer && answer.ok === true && answer.brief && typeof answer.brief === 'object' && typeof answer.brief.text === 'string' && answer.brief.text.trim());
  const hasDecisions = (answer) => Boolean(answer && answer.ok === true && Array.isArray(answer.decisions) && answer.decisions.some((d) => d && typeof d === 'object' && d.archived !== true));
  // The project store's `subscribe`, when the caller names none (looked up when first needed: a composer outside a project never asks).
  function projectStoreListen() {
    try {
      const holder = load('rendererTeamProjectStore', './renderer-team-project-store');
      const store = holder && typeof holder.getProjectStore === 'function' ? holder.getProjectStore() : null;
      return store && typeof store.subscribe === 'function' ? (fn) => store.subscribe(fn) : null;
    } catch (_error) { return null; }
  }

  // One per composer. `forChannel(teamId, c)` answers `{ brief, decisions }` for a project's channel (what the host holds, not what
  // is shown) or null while the read is out, for a channel that is not a project's, and where nothing can be named: a brain that
  // is off, an old host, any failure. The answer is kept until a `brain` push of the project store for that project says it
  // is outdated; the old answer stays while the new read is out. `onChange()` is told when the answer changed or must be asked again.
  // `call(method, ids)`: the team's call; `listen(fn) -> off`: the project store's `subscribe` (default: the app's).
  function createBrain({ call, listen = null, onChange = () => {} }) {
    const data = load('rendererTeamProjectData', './renderer-team-project-data');
    const reader = data ? data.createReader({ call }) : null;
    const held = new Map(); // 'team|project' -> { team, project, value: null | { brief, decisions }, stale, flight }
    let off = null;
    let disposed = false;

    function onPush(change) {
      if (disposed || !change || change.type !== 'brain' || typeof change.project_id !== 'string') return;
      reader.hear(change);
      let touched = false;
      for (const entry of held.values()) {
        if (entry.project === change.project_id && (!change.team_id || entry.team === change.team_id)) { entry.stale = true; touched = true; }
      }
      if (touched) onChange();
    }
    function start(entry) {
      entry.flight = true;
      entry.stale = false;
      const ids = { team_id: entry.team, project_id: entry.project };
      Promise.all([reader.read('brief', ids), reader.read('decisions', ids)]).catch(() => [null, null]).then(([brief, list]) => {
        entry.flight = false;
        if (disposed) return;
        if (entry.stale) { onChange(); return; } // a push came while it was out: the next look reads again
        const next = { brief: hasBrief(brief), decisions: hasDecisions(list) };
        const same = Boolean(entry.value) && entry.value.brief === next.brief && entry.value.decisions === next.decisions;
        entry.value = next;
        if (!same) onChange();
      });
    }
    return {
      forChannel(teamId, c) {
        if (disposed || !reader || !isProjectKind(c) || !c.project || typeof c.project.id !== 'string' || !c.project.id) return null;
        if (!off) { const subscribe = listen || projectStoreListen(); const result = typeof subscribe === 'function' ? subscribe(onPush) : null; off = typeof result === 'function' ? result : () => {}; }
        const key = teamId + '|' + c.project.id;
        let entry = held.get(key);
        if (!entry) { entry = { team: teamId, project: c.project.id, value: null, stale: true, flight: false }; held.set(key, entry); }
        if (entry.stale && !entry.flight) start(entry);
        return entry.value;
      },
      dispose() {
        disposed = true;
        if (typeof off === 'function') off();
        off = null;
        if (reader) reader.dispose();
        held.clear();
      },
    };
  }

  // After an ask posts from the main timeline: its thread opens for the one who asked, once the message exists. The post's answer
  // is `{ entry_id }`; the message id comes with the outbox's settle (or is already held when that came first).
  function followAsk({ chat, teamId, entryId, open, messageId = null }) {
    if (typeof messageId === 'string' && messageId) { open(messageId); return; }
    if (typeof entryId !== 'string' || !entryId) return;
    const landed = (chat.pending(teamId) || []).find((entry) => entry && entry.entry_id === entryId && typeof entry.message_id === 'string');
    if (landed) { open(landed.message_id); return; }
    let off = null;
    let timer = null;
    const stop = () => { if (off) off(); off = null; clearTimeout(timer); };
    off = chat.subscribe((change) => {
      if (!change || change.team_id !== teamId || change.type !== 'outbox') return;
      const done = (Array.isArray(change.settled) ? change.settled : []).find((item) => item && item.entry_id === entryId);
      if (!done) return;
      stop();
      if (done.ok === true && typeof done.message_id === 'string') open(done.message_id);
    });
    timer = setTimeout(stop, ASK_WAIT_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  // ------------------------------------------------------------------ her live line

  const heldFrame = (chat, teamId, channelId, rootId) => {
    const frame = typeof chat.jennyFrame === 'function' ? chat.jennyFrame(teamId, channelId, rootId) : null;
    return frame && !(LIVE.has(frame.state) && Number.isFinite(frame.at) && Date.now() - frame.at > FRAME_STALE_MS) ? frame : null;
  };

  function liveLabel(frame, c) {
    switch (frame.state) {
      case 'waiting':
        return Number.isSafeInteger(frame.position) && frame.position > 0
          ? jt('team.jenny.waitingAt', 'Waiting for a shared GPU · {ordinal} in line', { ordinal: ordinal(frame.position) })
          : jt('team.jenny.waiting', 'Waiting for a shared GPU');
      case 'reading':
        return c.project && c.project.files ? jt('team.jenny.readingFiles', 'Reading {project}’s files', { project: isolate(c.project.name) })
          : jt('team.jenny.readingThread', 'Reading the thread');
      case 'writing': return jt('team.jenny.writing', 'Writing…');
      default: return replyFailText(frame.reason);
    }
  }

  // The thread's last item for a frame: `{ key, kind, role, sig, html }`, or null when nothing shows (no frame, or done).
  // `again`: trusted markup, the "Send again" button of a failed reply.
  function liveItem(frame, c, { renderBody = true, again = '' } = {}) {
    if (!frame || !(LIVE.has(frame.state) || frame.state === 'failed')) return null;
    const label = liveLabel(frame, c);
    const line = common.liveLineHtml({ state: frame.state === 'failed' ? 'failed' : 'live', label, tail: again });
    let html = line;
    if (frame.state === 'writing' && renderBody) {
      // Live incremental Markdown (raw HTML escaped, images omitted) so channel replies never snap from raw text.
      const streamApi = load('rendererTeamStreamMarkdown', './renderer-team-stream-markdown');
      const rendered = streamApi && typeof streamApi.renderHtml === 'function' ? streamApi.renderHtml(frame.text || '') : escapeHtml(frame.text || '');
      html = '<div class="team-jenny-live__row"><span class="team-avatar" data-jenny="true" aria-hidden="true">J</span><div class="team-msg__body"><div class="team-msg__meta">'
        + '<span class="team-msg__author" dir="auto">' + escapeHtml(c.author({ kind: 'jenny' }).name) + '</span></div>'
        + '<div class="team-msg__text team-jenny-live__text chat-bubble-markdown" dir="auto">' + rendered + '</div>' + line + '</div></div>';
    }
    // `base` is what a redraw is for; `text` alone changes while she writes (`patchLive`).
    const base = [frame.ask_id, frame.state, frame.position, label, again ? 'again' : ''].join('|');
    const text = frame.state === 'writing' ? String(frame.text || '') : '';
    return { key: 'jenny-live', kind: 'jenny', role: frame.state === 'writing' ? null : 'status', base, text, writing: frame.state === 'writing', sig: base + '|' + (frame.text == null ? '' : frame.text), html };
  }

  // ------------------------------------------------------------------ her reply line

  // "a, b, and c" in the interface language (two read "a and b").
  function listText(items) {
    if (items.length < 2) return items.join('');
    try {
      const tag = (globalThis.jennyI18n && typeof globalThis.jennyI18n.tag === 'function' && globalThis.jennyI18n.tag()) || 'en';
      return new Intl.ListFormat(tag, { style: 'long', type: 'conjunction' }).format(items);
    } catch (_error) { return items.join(', '); }
  }
  // What she read: the messages, then (when the note says it went into the prompt) the brief and decisions, then the project files.
  const ticketLinks = () => load('rendererTeamTicketLinks', './renderer-team-ticket-links'); // row 272
  function readText(note, c, id) {
    const n = note.messages;
    const params = { channel: c.channelName };
    const lead = note.source === 'thread' ? jtn('team.jenny.readThread', n, {}, 'Read this thread ({count} message)', 'Read this thread ({count} messages)')
      : jtn('team.jenny.readWindow', n, params, 'Read {count} message of #{channel}', 'Read {count} messages of #{channel}');
    const items = [lead];
    if (note.brief === true && note.decisions === true) items.push(jt('team.jenny.readBriefDecisions', 'the brief and decisions'));
    else if (note.brief === true) items.push(jt('team.jenny.readBrief', 'the brief'));
    else if (note.decisions === true) items.push(jt('team.jenny.readDecisions', 'the decisions'));
    if (ticketLinks()?.wasRead(id)) items.push(jt('team.jenny.readTickets', 'the tickets'));
    if (note.project_files === true) items.push(jt('team.jenny.readFiles', 'project files'));
    return listText(items);
  }
  function ranOn(servedBy, c) {
    if (typeof servedBy !== 'string' || !servedBy) return '';
    if (servedBy === c.me) return jt('team.jenny.ranOnYou', 'Ran on your PC');
    const name = c.knownName(servedBy);
    return name ? jt('team.jenny.ranOnName', 'Ran on {name}’s PC', { name: isolate(name) }) : jt('team.jenny.ranOnUnknown', 'Ran on a teammate’s PC');
  }

  const isReply = (message) => Boolean(message && message.author && message.author.kind === 'jenny' && message.scope_note && typeof message.scope_note === 'object');
  // The one quiet line under her reply (`tail`: trusted markup after the text, the Continue button), or '' where it does not apply.
  function replyLineHtml(message, c, tail = '') {
    if (!isReply(message)) return '';
    const note = message.scope_note;
    const briefs = typeof note.brief_model === 'string' ? load('rendererTeamChannelBrief', './renderer-team-channel-brief') : null;
    if (briefs && briefs.isBrief(note)) return briefs.lineHtml(message, c, tail); // row 226: a daily brief's own line, marked by its model
    if (!Number.isSafeInteger(note.messages) || note.messages < 1) return '';
    const ran = ranOn(message.served_by, c);
    const text = readText(note, c, message.id) + (ran ? ' · ' + ran : '');
    return '<div class="team-turn-line team-jenny-foot"><span class="team-turn-state" dir="auto">' + escapeHtml(text) + '</span>' + tail + '</div>';
  }

  // What goes under a row in the main timeline: the "Jenny is replying..." link on a root with a live frame, or her reply's line.
  // `again`: trusted markup, the "Send again" button beside the failed link.
  function afterFor(message, c, { frame = null, again = '' } = {}) {
    if (frame && LIVE.has(frame.state) && !message.thread_root_id) {
      const text = jt('team.jenny.replying', 'Jenny is replying…');
      return { sig: 'replying', html: inv().actionButton({ plain: true, className: 'team-thread-link', title: text, dataset: { 'team-msg-action': 'thread' }, label: text }) };
    }
    // With the thread closed nothing else says the reply failed (gate 2026-12-23).
    if (frame && frame.state === 'failed' && !message.thread_root_id) {
      const text = jt('team.jenny.failedShort', 'Jenny couldn’t finish this reply');
      return { sig: 'failed' + again, html: inv().actionButton({ plain: true, className: 'team-thread-link', title: jt('team.jenny.failedOpen', 'Open the thread to see why'), dataset: { 'team-msg-action': 'thread' }, label: text }) + again };
    }
    const html = replyLineHtml(message, c);
    return { sig: html, html };
  }

  // ------------------------------------------------------------------ Send again (the thread's live line and the channel's own)

  const resent = new WeakSet(); // failed frames it was pressed on: no second press for one, in either place

  // The message a failed reply may be asked for again by this member: their own, still there, with no other ask of theirs
  // waiting in that thread. The frame names no asker, so the message's author stands for them.
  function againFor(frame, c, { chat, teamId, channelId, rootId, messageById }) {
    if (!frame || frame.state !== 'failed' || resent.has(frame) || !c.online || c.archived) return null;
    const option = mentionOption(c);
    const message = messageById(frame.ask_id);
    if (!option || option.disabled || !message || message.deleted || !message.author || message.author.member_id !== c.me) return null;
    const waiting = (chat.pending ? chat.pending(teamId) || [] : []).some((e) => e && e.channel_id === channelId && e.thread_root_id === rootId && e.state !== 'failed' && mentionsJenny(e.text));
    return waiting ? null : message;
  }
  // The button, with the refusal of its last press (`refused`: { frame, text }); '' where `againFor` says no.
  function againHtml(frame, c, at, refused) {
    if (!againFor(frame, c, at)) return '';
    const button = inv().actionButton({ label: jt('team.jenny.sendAgain', 'Send again'), size: 'sm', title: jt('team.jenny.sendAgainTitle', 'Ask Jenny again with the same message'), dataset: { 'jenny-act': 'again' } });
    return button + (refused && refused.frame === frame ? '<span class="team-set-note" role="alert">' + escapeHtml(refused.text) + '</span>' : '');
  }
  // '' when the ask is taken, else the refusal's words. The frame is marked before the first await: a redraw at once drops the button.
  async function askAgain(frame, message, channelId, call) {
    resent.add(frame);
    const answer = await call('chatAskJenny', { channel_id: channelId, message_id: message.id });
    if (answer && answer.ok === true) return '';
    resent.delete(frame);
    return failText((answer && answer.error) || { code: '', reason: 'team_chat_answer_invalid' });
  }

  // The main timeline's part. Only a message the log holds can be checked, so an ask made by a reply offers it in the thread only.
  // `html(message, c, frame)` goes into `afterFor`; `press(event)` answers true when the press was one.
  function createChannelAgain({ chat, teamId, channelId, ctx, call, messageById, redraw }) {
    let refused = null;
    const at = (rootId) => ({ chat, teamId, channelId, rootId, messageById });
    async function send(button) {
      const row = button.closest('.team-msg');
      const rootId = row && row.dataset.messageId;
      const frame = heldFrame(chat, teamId, channelId, rootId);
      const message = againFor(frame, ctx(), at(rootId));
      if (!message) return;
      const doc = row.ownerDocument;
      const focused = doc.activeElement === button;
      refused = null;
      const sent = askAgain(frame, message, channelId, call);
      redraw();
      if (focused) row.focus(); // the button is gone: the focus stays on its row
      const text = await sent;
      if (!text) return;
      refused = { frame, text };
      const stayed = focused && doc.activeElement === row;
      redraw();
      const back = stayed ? row.querySelector('[data-jenny-act="again"]') : null;
      if (back) back.focus();
    }
    return {
      html: (message, c, frame) => againHtml(frame, c, at(message.id), refused),
      press(event) {
        const button = event.target && event.target.closest ? event.target.closest('[data-jenny-act="again"]') : null;
        if (button) void send(button);
        return Boolean(button);
      },
    };
  }

  // ------------------------------------------------------------------ milestone rows

  // The sentence with its name and chat in place: `text` was made with the slots, so it is escaped whole first.
  const swapSlots = (text, name, chatHtml) => escapeHtml(text)
    .replace(NAME_SLOT, () => '<strong dir="auto">' + escapeHtml(name) + '</strong>').replace(CHAT_SLOT, () => chatHtml);

  function pulseSentence(pulse, slots) {
    const n = pulse.count;
    switch (pulse.event) {
      case 'plan': return jt('team.pulse.plan', '{name} accepted a plan in {chat}', slots);
      case 'upload':
        return Number.isSafeInteger(n) && n > 0 ? jtn('team.pulse.upload', n, slots, '{name} uploaded {count} file', '{name} uploaded {count} files')
          : jt('team.pulse.uploadSome', '{name} uploaded files', slots);
      case 'conversation': return jt('team.pulse.conversation', '{name} started {chat}', slots);
      default: return jt('team.pulse.approval', 'Jenny is waiting for an approval in {chat}', slots);
    }
  }

  // A milestone record as a timeline item `{ key, kind, role, sig, html }`, or null for any other record. `rows`: the message
  // row module (its `timeText`).
  function pulseItem(message, c, rows) {
    const pulse = message && message.pulse;
    if (!message.author || message.author.kind !== 'system' || !pulse || typeof pulse !== 'object' || !EVENTS.has(pulse.event)) return null;
    const name = c.author(message.author).name;
    const ref = (Array.isArray(message.refs) ? message.refs : []).find((r) => r && r.kind === 'conversation' && typeof r.session_id === 'string');
    const title = ref ? c.conversationTitleOf(ref.session_id) : '';
    const chatHtml = title ? '<a href="#" data-team-pulse-session="' + escapeHtml(ref.session_id) + '" dir="auto">' + escapeHtml(title) + '</a>'
      : escapeHtml(jt('team.pulse.aChat', 'a Project Chat'));
    const when = rows.timeText(message.created_at);
    const sentence = swapSlots(pulseSentence(pulse, { name: NAME_SLOT, chat: CHAT_SLOT }), name, chatHtml);
    return { key: 'pulse:' + message.id, kind: 'pulse', role: 'note', sig: [pulse.event, pulse.count, name, title, when].join('|'),
      html: '<span dir="auto">' + sentence + '</span><time datetime="' + escapeHtml(String(message.created_at || '')) + '">' + escapeHtml(when) + '</time>' };
  }
  // A press on a milestone's chat link opens that Project Chat. True when the press was one.
  function pulseClick(event, c) {
    const link = event.target && event.target.closest ? event.target.closest('[data-team-pulse-session]') : null;
    if (!link) return false;
    event.preventDefault();
    void c.openConversation(link.dataset.teamPulseSession);
    return true;
  }

  // ------------------------------------------------------------------ Continue in Project Chat

  // `ctx()`: the frame's context; `writes.call`; `rootText()`: the thread root's text.
  // `after(message, c)` is the row's `{ html, sig }`: the quiet line and the Continue link (which stays mounted while the modal is open).
  function createThreadJenny({ scroll, chat, teamId, channelId, rootId, ctx, writes, rootText, redraw = () => {}, messageById = () => null, onLivePatch = null, clock, frames, timers }) {
    let form = null; // { seq, messageId, value, busy, error }
    let resendError = null; // { frame, text }
    let seq = 0;
    let offProjects = null;
    let disposed = false;
    const q = (selector) => scroll.querySelector(selector);
    const rowOf = (id) => (id ? [...scroll.querySelectorAll('.team-msg')].find((el) => el.dataset.messageId === id) || null : null);
    const stopWatchProjects = () => { if (typeof offProjects === 'function') offProjects(); offProjects = null; };
    const watchProjects = () => {
      if (offProjects) return;
      const sub = projectStoreListen();
      if (!sub) return;
      const unsub = sub((change) => {
        if (!form || form.busy || !change || (change.team_id && change.team_id !== teamId)) return;
        if (change.type !== 'projects' && change.type !== 'gone') return;
        const cur = ctx();
        if (!cur || !cur.project || !roleMayAsk(cur)) close(false);
      });
      if (typeof unsub === 'function') offProjects = unsub;
    };
    const modalApi = teamModal();
    const modal = modalApi ? modalApi.createModalHost({
      id: 'team-channel-promote',
      doc: () => scroll.ownerDocument,
      onAction: (id) => { if (id === 'create') void create(); },
      onClose: () => { form = null; stopWatchProjects(); },
      onInput,
      canClose: () => !(form && form.busy),
    }) : null;

    function firstLine() {
      const writesModule = load('rendererTeamChatWrites', './renderer-team-chat-writes');
      const c = ctx();
      const text = writesModule ? writesModule.toDisplay(rootText() || '', c.knownName, new Map()) : String(rootText() || '');
      return (text.split('\n').find((line) => line.trim()) || '').trim().slice(0, TITLE_MAX);
    }

    function modalSpec(c) {
      const f = form;
      if (!f || disposed || !c || !c.project || !roleMayAsk(c) || scroll.isConnected === false) return null;
      const field = typeof globalThis.inventoryTextField === 'function' ? globalThis.inventoryTextField : (inv().textField || (() => ''));
      const bodyHtml = '<div class="team-modal-form" data-jenny-promote>'
        + field({ id: 'team-promote-title', dataset: { 'jenny-field': 'title' }, spellcheck: false, value: f.value, maxLength: TITLE_MAX, disabled: f.busy,
          label: jt('team.jenny.promoteLabel', 'New Project Chat in {project}', { project: isolate(c.project.name) }),
          hint: jt('team.jenny.promoteHint', 'The thread goes in with names. Jenny starts only when someone asks her there.') })
        + (f.error ? '<p class="team-promote__error team-set-note" role="alert">' + escapeHtml(f.error) + '</p>' : '')
        + '</div>';
      return {
        key: 'promote:' + f.seq,
        title: jt('team.jenny.continueGroup', 'Continue in Project Chat'),
        bodyHtml,
        actions: [
          { id: 'cancel', label: jt('team.jenny.cancel', 'Cancel'), disabled: f.busy },
          { id: 'create', label: jt('team.jenny.create', 'Create'), variant: 'primary', disabled: f.busy || !f.value.trim() },
        ],
        initialFocus: 'field',
        submitAction: 'create',
        canClose: () => !(form && form.busy),
        restoreFocus: () => { const row = rowOf(f.messageId); return (row && row.querySelector('[data-jenny-act="promote"]')) || q('[data-jenny-act="promote"]'); },
      };
    }

    function syncModal(c = ctx()) {
      const spec = modalSpec(c);
      if (!spec) { form = null; stopWatchProjects(); if (modal) modal.close({ restore: false }); return; }
      if (modal) modal.sync(spec);
    }

    function close(refocus) {
      form = null;
      stopWatchProjects();
      if (modal) modal.close({ restore: Boolean(refocus) });
    }

    function after(message, c) {
      const may = isReply(message) && roleMayAsk(c);
      if (form && !form.busy && (!roleMayAsk(c) || !c.project || (form.messageId === message.id && !may))) close(false);
      const button = may ? inv().actionButton({ plain: true, className: 'team-steps__more', label: jt('team.jenny.continue', 'Continue in Project Chat →'), dataset: { 'jenny-act': 'promote' } }) : '';
      const line = replyLineHtml(message, c, button);
      return { html: line, sig: line };
    }

    async function create() {
      const f = form;
      const c = ctx();
      const title = f ? f.value.trim().slice(0, TITLE_MAX) : '';
      if (!f || f.busy || !title) return;
      if (!c.project || !roleMayAsk(c) || (f.messageId && !rowOf(f.messageId))) { close(false); return; }
      f.busy = true;
      f.error = '';
      syncModal(c);
      const answer = await writes.call('chatPromote', { channel_id: channelId, root_id: rootId, project_id: c.project.id, title,
        note: jt('team.jenny.promoteNote', 'Continued in Project Chat: {title}', { title }) });
      if (disposed || form !== f) return;
      if (answer && answer.ok === true && typeof answer.session_id === 'string') {
        close(false);
        void ctx().openConversation(answer.session_id, { projectId: c.project.id }); // the list may not hold the new chat yet
        return;
      }
      f.busy = false;
      f.error = failText((answer && answer.error) || { code: '', reason: 'team_chat_answer_invalid' });
      syncModal();
      const input = modal && modal.mount() && modal.mount().querySelector('[data-jenny-field="title"]');
      if (input) input.focus();
    }

    const at = { chat, teamId, channelId, rootId, messageById };
    async function sendAgain() {
      const frame = heldFrame(chat, teamId, channelId, rootId);
      const message = againFor(frame, ctx(), at);
      if (!message) return;
      resendError = null;
      const sent = askAgain(frame, message, channelId, writes.call);
      redraw();
      const text = await sent;
      if (disposed || !text) return;
      resendError = { frame, text };
      redraw();
    }

    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-jenny-act]') : null;
      if (!target || target.disabled || !scroll.contains(target)) return;
      if (target.dataset.jennyAct === 'again') { void sendAgain(); return; }
      if (target.dataset.jennyAct !== 'promote') return;
      const row = target.closest('.team-msg');
      const c = ctx();
      if (!row || !c.project || !roleMayAsk(c)) return;
      form = { seq: (seq += 1), messageId: row.dataset.messageId, value: firstLine(), busy: false, error: '' };
      watchProjects();
      syncModal(c);
    }
    function onInput(event, mountRoot) {
      if (form && event.target && event.target.dataset && event.target.dataset.jennyField === 'title') {
        form.value = event.target.value.slice(0, TITLE_MAX);
        const button = mountRoot && mountRoot.querySelector('[data-step-modal-action="create"]');
        if (button) button.disabled = form.busy || !form.value.trim();
      }
    }
    scroll.addEventListener('click', onClick);

    const streamApi = load('rendererTeamStreamMarkdown', './renderer-team-stream-markdown');
    const streamMd = streamApi && typeof streamApi.createStreamMarkdown === 'function'
      ? streamApi.createStreamMarkdown({ clock, frames, timers, onPatch: () => { if (!disposed && typeof onLivePatch === 'function') onLivePatch(); } })
      : null;
    let shownBase = null; // the live row as the log last drew it, when it shows her words: only its text may change without a draw
    return {
      after,
      live(c) {
        if (form && !form.busy && (!roleMayAsk(c) || !c.project || scroll.isConnected === false)) close(false);
        const frame = heldFrame(chat, teamId, channelId, rootId);
        const item = liveItem(frame, c, { again: againHtml(frame, c, at, resendError) });
        const nextBase = item && item.writing ? item.base : null;
        if (streamMd && (nextBase !== shownBase || streamMd.pending())) streamMd.reset();
        shownBase = nextBase;
        return item;
      },
      // Her next words: true when only the text of the live row changed and it was patched incrementally (no draw is needed).
      patchLive(c) {
        if (shownBase === null) return false;
        const item = liveItem(heldFrame(chat, teamId, channelId, rootId), c, { renderBody: false });
        const node = item && item.writing && item.base === shownBase ? scroll.querySelector('[data-key="jenny-live"]') : null;
        const text = node ? node.querySelector('.team-jenny-live__text') : null;
        if (!text) return false;
        node.dataset.sig = item.sig;
        if (streamMd) {
          const getTarget = () => {
            const cur = scroll.querySelector('[data-key="jenny-live"]');
            return cur ? cur.querySelector('.team-jenny-live__text') : null;
          };
          streamMd.schedule(getTarget, item.text, item.base);
        } else {
          text.textContent = item.text;
        }
        return true;
      },
      flushLive() { if (streamMd) streamMd.flush(); },
      dispose() {
        disposed = true;
        form = null;
        stopWatchProjects();
        if (modal) modal.dispose();
        if (streamMd) streamMd.dispose();
        scroll.removeEventListener('click', onClick);
      },
    };
  }

  return { mentionOption, mentionsJenny, asksJenny, askWire, scopeText, createBrain, followAsk, heldFrame, liveItem, listText, ranOn, replyLineHtml, afterFor, pulseItem, pulseClick, createChannelAgain, createThreadJenny };
});
