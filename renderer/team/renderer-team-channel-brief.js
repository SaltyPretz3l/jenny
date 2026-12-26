/* The Daily summary in a team channel (row 226, C12 to C14, renderer; renamed from "Daily brief" and its form redone in row 273; the code, the
 * host and the wire still say brief): who may set it, the setup form, the brief's quiet line and the
 * three quiet notes (missed, nothing new, paused). The host stays the authority (`chatBriefGet`, `chatBriefSet`, `chatBriefRun`);
 * everything here decides what is offered and says what the host answered.
 *
 * - `manageWhy({ kind, teamRole, project })`: null when this member may set the brief of that channel (the team's owner on #team and
 *   a custom channel; a project admin on a project's channel or sub-channel), else the reason shown on the greyed item.
 * - `createForm(o)`: the setup form in `o.root`, one instance per open. o = { root, teamId, channelId, channelName, kind, project
 *   ({ id, name }), call(method, payload), pool() (the team's GPU list as `poolRead` reads it), nameOf(memberId), channelNames()
 *   (the names of the channels the brief may name: a project's sub-channels, or #team's other live channels), chatsOf() ([{ session_id,
 *   title }] of the project), onClose(), say(text) } -> { focus, dispose }. One sentence says what will happen; four lines
 *   (renderer-team-set-rows.js) change when, what it reads, who writes it and the model. It asks `chatBriefGet`, shows what comes back, and
 *   Turn it on, Save changes and Turn off send `chatBriefSet` with the revision it holds (0 for a new one) and stay open to say what happens
 *   now; a stale answer reads it again. Post one now needs a saved one and no unsaved change.
 * - `mount(o)`: draws that form in the channel's pane in place of its timeline and box (the pane's `data-brief` attribute hides them)
 *   -> { form, alive(), dispose() }.
 * - `lineHtml(message, c, tail)`: the brief's one quiet line ("Daily summary · Read ... · {model} on {name}’s PC", then Summary settings for
 *   whoever may set it); '' for any other message. `noteItem(message, c, rows)`: a system message with `brief_note` as a centred note
 *   (the milestone note's look), with Run now on the missed one; null for any other message.
 * Names are other members' text: escaped, isolated inside a sentence. Other renderer modules are found at call time. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-common'), require('./renderer-team-set-rows'));
    return;
  }
  root.rendererTeamChannelBrief = factory(root.rendererTeamCommon, root.rendererTeamSetRows);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (common, setRows) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const { load, isolate, poolFailText } = common;
  const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
  const CHATS_MAX = 20;
  const ID = { idle: 'teamBriefIdle', time: 'teamBriefTime', days: 'teamBriefDays', model: 'teamBriefModel', note: 'teamBriefNote', say: 'teamBriefSay', runWhy: 'teamBriefRunWhy' };
  const NOT_ONLINE = () => jt('team.brief.offline', 'Available when the team is online.');

  function inv() { return globalThis.inventory || {}; }
  // An inventory renderer: the barrel's, else the module (the barrel lacks the time field; a page may not hold every one).
  function widget(name, global, path, key) {
    const found = inv()[name];
    if (typeof found === 'function') return found;
    const m = load(global, path);
    return typeof m === 'function' ? m : (m && m[key]) || (() => '');
  }
  const checkbox = (o) => widget('checkbox', 'inventoryCheckbox', '../inventory/checkbox', 'checkbox')(o);
  const timeField = (o) => widget('timeField', 'inventoryTimeField', '../inventory/time-field', 'timeField')(o);
  const selectField = (o) => widget('selectField', 'inventorySelectField', '../inventory/select-field', 'selectField')(o);
  const segmented = (o) => widget('segmentedControl', 'inventorySegmentedControl', '../inventory/segmented-control', 'segmentedControl')(o);
  const button = (o) => widget('actionButton', 'inventoryActionButton', '../inventory/action-button', 'actionButton')(o);
  const isProject = (kind) => kind === 'project' || kind === 'project_sub';

  // ------------------------------------------------------------------ rules and words

  // null: this member may set the brief of a channel of `kind`; else why not. `project`: { name, role } for a project's channel.
  function manageWhy({ kind, teamRole, project = null }) {
    if (isProject(kind)) {
      if (project && project.role === 'admin') return null;
      return jt('team.summary.onlyAdmin', 'Only {project}’s admins can set up a daily summary here.', { project: (project && project.name) || jt('team.psub.thisProject', 'this project') });
    }
    return teamRole === 'owner' ? null : jt('team.summary.onlyOwner', 'Only the team’s owner can set up a daily summary here.');
  }

  // The host's refusal in words.
  function failText(answer) {
    const error = answer && answer.error ? answer.error : answer;
    const channel = (answer && answer.channelName) || '';
    switch (error && error.reason) {
      case 'team_brief_unavailable': return jt('team.summary.fail.unavailable', 'Daily summaries aren’t available on this host right now.');
      case 'team_brief_forbidden': return jt('team.summary.fail.forbidden', 'You can’t set up a daily summary here any more.');
      case 'team_brief_stale': return jt('team.summary.fail.stale', 'Someone else changed this just now. Check it and save again.');
      case 'team_brief_invalid': return jt('team.summary.fail.invalid', 'The host could not take that. Check the time and what it reads.');
      case 'team_brief_source_forbidden': return jt('team.brief.fail.source', 'Not everyone in #{channel} can open one of the things picked. Untick it and save again.', { channel });
      case 'team_brief_pc_forbidden': return jt('team.brief.fail.pc', 'That PC’s owner can’t read #{channel}. Pick another PC.', { channel });
      case 'team_brief_limit': return jt('team.summary.fail.limit', 'This team already has 32 daily summaries.');
      case 'team_brief_busy': return jt('team.summary.fail.busy', 'A summary is already being written here.');
      case 'conversation_model_not_offered': return jt('team.channelBox.modelNotOffered', 'That model isn’t loaded on any connected PC right now. Pick another.');
      default: {
        const words = load('rendererSettingsTeamStrings', '../shell/renderer-settings-team-strings');
        return words ? words.errorText(error || { code: '', reason: 'team_chat_answer_invalid' }) : '';
      }
    }
  }

  // A time as the reader's clock writes it, from the host's 'HH:MM'.
  function timeLabel(hhmm) {
    const m = TIME.exec(String(hhmm == null ? '' : hhmm));
    if (!m) return String(hhmm == null ? '' : hhmm);
    const rows = load('rendererTeamMessageRow', './renderer-team-message-row');
    const at = new Date(2000, 0, 1, Number(m[1]), Number(m[2])).getTime();
    return rows && typeof rows.timeText === 'function' ? rows.timeText(at) || hhmm : hhmm;
  }

  const listText = (items) => { const j = load('rendererTeamChannelJenny', './renderer-team-channel-jenny'); return j && j.listText ? j.listText(items) : items.join(', '); };
  const pcText = (name) => (name ? jt('team.brief.pcName', '{name}’s PC', { name: isolate(name) }) : jt('team.brief.pcUnknown', 'a teammate’s PC'));
  // A daily brief's note. The flag `brief: true` is also the Project Chat reply's "the project's brief went into the prompt"; the daily brief
  // is the one that carries its own counts or model (`brief_*`).
  const isBrief = (note) => Boolean(note) && typeof note === 'object' && typeof note.brief_model === 'string' && note.brief_model !== '';
  const count = (note, key) => (Number.isSafeInteger(note[key]) && note[key] > 0 ? note[key] : 0);

  // ------------------------------------------------------------------ in the channel

  // The row's one quiet line (`tail`: trusted markup after it, the thread's Continue button). Brief settings only for whoever may set it.
  function lineHtml(message, c, tail = '') {
    const note = message && message.scope_note;
    if (!message || !message.author || message.author.kind !== 'jenny' || !isBrief(note)) return '';
    const parts = [];
    const [chats, channels, decisions, projects] = ['brief_chats', 'brief_channels', 'brief_decisions', 'brief_projects'].map((key) => count(note, key));
    if (chats) parts.push(jtn('team.brief.readChats', chats, {}, '{count} Project Chat', '{count} Project Chats'));
    if (channels) parts.push(channels === 1 ? '#' + c.channelName : jtn('team.brief.readChannels', channels, {}, '{count} channel', '{count} channels'));
    if (decisions) parts.push(jtn('team.brief.readDecisions', decisions, {}, '{count} decision', '{count} decisions'));
    if (projects) parts.push(jtn('team.brief.readProjects', projects, {}, '{count} project', '{count} projects'));
    const model = typeof note.brief_model === 'string' ? note.brief_model : '';
    const served = typeof message.served_by === 'string' && message.served_by ? pcText(c.knownName(message.served_by)) : '';
    const ran = model && served ? jt('team.brief.modelOn', '{model} on {pc}', { model, pc: served }) : model || served;
    const text = [jt('team.summary.lineLead', 'Daily summary'), parts.length ? jt('team.brief.lineRead', 'Read {what}', { what: listText(parts) }) : '', ran].filter(Boolean).join(' · ');
    const may = manageWhy({ kind: c.kind, teamRole: c.teamRole, project: c.project }) === null && !c.archived;
    const settings = may ? button({ plain: true, className: 'team-thread-link', label: jt('team.summary.settings', 'Summary settings'), dataset: { 'team-tab-action': 'brief-open' } }) : '';
    return '<div class="team-turn-line team-jenny-foot team-brief-foot"><span class="team-turn-state" dir="auto">' + escapeHtml(text) + '</span>' + settings + (tail || '') + '</div>';
  }

  // The missed line's sentence ("Today’s brief didn’t run: ..."), by the reason the host gave.
  function missedText(note, c, at) {
    const time = note.time ? timeLabel(note.time) : at;
    const pc = pcText(c.knownName(note.pc));
    switch (note.reason) {
      case 'pc_off': return jt('team.summary.missedOff', 'Today’s summary didn’t run: {pc} was off at {time}.', { pc, time });
      case 'pc_busy': return jt('team.summary.missedBusy', 'Today’s summary didn’t run: {pc} was busy at {time}.', { pc, time });
      case 'host_off': return jt('team.summary.missedHost', 'Today’s summary didn’t run: the host was off at {time}.', { time });
      default: {
        const sentence = typeof note.reason === 'string' ? poolFailText(note.reason) : '';
        return sentence ? jt('team.summary.missedWhy', 'Today’s summary didn’t run: {sentence}', { sentence }) : jt('team.summary.missed', 'Today’s summary didn’t run.');
      }
    }
  }

  // A system message with `brief_note` as a timeline item `{ key, kind, role, sig, html }`, or null for any other message.
  function noteItem(message, c, rows) {
    const note = message && message.brief_note;
    if (!message.author || message.author.kind !== 'system' || !note || typeof note !== 'object') return null;
    const when = rows.timeText(message.created_at);
    const may = manageWhy({ kind: c.kind, teamRole: c.teamRole, project: c.project }) === null && !c.archived;
    const name = c.author(message.author).name;
    let text;
    let run = '';
    if (note.kind === 'missed') {
      text = missedText(note, c, when);
      if (may) {
        // Greyed offline: the reason is text beside the button (audit R1), so the greyed button needs no Tab stop of its own to be understood.
        const offId = 'teamBriefOff-' + String(message.id).replace(/[^A-Za-z0-9_-]/g, '');
        run = button({ plain: true, className: 'team-thread-link', label: jt('team.summary.postNow', 'Post one now'), disabled: c.online === false, title: c.online === false ? NOT_ONLINE() : '',
          attrs: c.online === false ? { 'aria-describedby': offId } : {}, dataset: { 'team-tab-action': 'brief-run' } })
          + (c.online === false ? '<span class="team-brief__off" id="' + escapeHtml(offId) + '" dir="auto">' + escapeHtml(NOT_ONLINE()) + '</span>' : '');
      }
    } else if (note.kind === 'nothing') {
      const since = typeof note.since === 'string' && rows.lastSeenText ? rows.lastSeenText(note.since) : '';
      text = since ? jt('team.summary.nothingSince', 'Nothing new since {when}. No summary today.', { when: since }) : jt('team.summary.nothing', 'Nothing new. No summary today.');
    } else if (note.kind === 'paused') {
      text = isProject(c.kind) ? jt('team.summary.pausedProject', 'The daily summary is paused: {name} can no longer run it. An admin can set it up again.', { name: isolate(name) })
        : jt('team.summary.pausedTeam', 'The daily summary is paused: {name} can no longer run it. The owner can set it up again.', { name: isolate(name) });
    } else return null;
    return { key: 'brief:' + message.id, kind: 'pulse', role: 'note', sig: [note.kind, note.reason, note.pc, note.time, note.since, name, when, may, c.online, c.knownName(note.pc)].join('|'),
      html: '<span dir="auto">' + escapeHtml(text) + '</span>' + run + '<time datetime="' + escapeHtml(String(message.created_at || '')) + '">' + escapeHtml(when) + '</time>' };
  }

  // ------------------------------------------------------------------ the form

  const validTime = (value) => TIME.test(String(value || ''));
  const wireCovers = (d, project) => (project
    ? { channels: d.channels, chats: d.chatsOn ? (d.chatsAll ? 'all' : (d.pick.length ? d.pick.slice() : null)) : null, decisions: d.decisions, projects: [] }
    : { channels: d.channels, chats: null, decisions: false, projects: d.projects.slice() });
  const covered = (d, project) => { const c = wireCovers(d, project); return c.channels || c.chats !== null || c.decisions || c.projects.length > 0; };

  // The draft a summary (or none) starts: weekdays at 9:00 for a new one.
  function draftOf(brief, project, options) {
    const b = brief && typeof brief === 'object' ? brief : null;
    const cv = b && b.covers && typeof b.covers === 'object' ? b.covers : null;
    const ok = new Set(options.filter((p) => p.coverable).map((p) => p.project_id));
    const chats = cv ? cv.chats : (project ? 'all' : null);
    return { time: b && typeof b.time === 'string' ? b.time : '09:00', days: b && b.days === 'every' ? 'every' : 'weekdays',
      channels: cv ? cv.channels === true : true, decisions: cv ? cv.decisions === true : project, projects: cv && Array.isArray(cv.projects) ? cv.projects.filter((id) => ok.has(id)) : [],
      chatsOn: chats !== null && chats !== undefined, chatsAll: chats === 'all', pick: Array.isArray(chats) ? chats.slice(0, CHATS_MAX) : [],
      model: b && typeof b.model === 'string' && b.model ? b.model : null, runs_on: b && typeof b.runs_on === 'string' && b.runs_on ? b.runs_on : null, first_idle: Boolean(b && b.first_idle) };
  }

  // "today", "tomorrow", "yesterday", else the weekday and date.
  function dayWord(at, now) {
    const start = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const off = Math.round((start(at) - start(now)) / 86400000);
    if (off === 0) return jt('team.summary.today', 'today');
    if (off === 1) return jt('team.summary.tomorrow', 'tomorrow');
    if (off === -1) return jt('team.summary.yesterday', 'yesterday');
    return at.toLocaleDateString(globalThis.jennyI18n?.tag?.() || undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  }

  function createForm(o) {
    const project = isProject(o.kind);
    const channel = o.channelName;
    const now = typeof o.now === 'function' ? o.now : () => new Date();
    let disposed = false;
    let seq = 0;
    // phase: loading | failed | ready. `saved`: the summary the host holds (null: none); `next`: when it posts next, by the host; `savedKey`: what it reads as a draft. `row`: the open line.
    const st = { phase: 'loading', error: '', said: '', saved: null, next: '', options: [], draft: null, savedKey: '', busy: false, choosing: false, row: '' };
    const q = (selector) => o.root.querySelector(selector);
    const payloadOf = (d) => ({ time: d.time, days: d.days, covers: wireCovers(d, project), model: d.model, runs_on: d.runs_on, first_idle: d.first_idle });
    const keyOf = (d) => JSON.stringify(payloadOf(d));
    const chatList = () => (project && typeof o.chatsOf === 'function' ? o.chatsOf() : []).filter((r) => r && typeof r.session_id === 'string');
    const isOn = () => Boolean(st.saved) && st.saved.on !== false && st.saved.paused !== true;
    const dirty = () => keyOf(st.draft) !== st.savedKey;

    // Why the main button is greyed, and why "Post one now" is.
    function why() {
      const d = st.draft;
      if (!covered(d, project)) return jt('team.summary.pickOne', 'Pick at least one thing for Jenny to read.');
      return validTime(d.time) ? '' : jt('team.brief.timeInvalid', 'Enter a time, like 09:00.');
    }
    const saveWhy = () => why() || (isOn() && !dirty() ? jt('team.summary.noChange', 'Nothing has changed.') : '');
    const runWhy = () => (!st.saved ? jt('team.summary.onFirst', 'Turn it on first.') : dirty() ? jt('team.summary.saveFirst', 'Save your changes first.') : '');

    // ---- how it is set, in words
    const online = () => {
      const pool = typeof o.pool === 'function' ? o.pool() : null;
      const map = new Map();
      for (const n of (pool && Array.isArray(pool.nodes) ? pool.nodes : [])) if (n && typeof n.member_id === 'string') map.set(n.member_id, map.get(n.member_id) === true || n.online === true);
      return map;
    };
    function modelOptions(saved) {
      const ctl = load('rendererTeamConversationControls', './renderer-team-conversation-controls');
      const offer = ctl ? ctl.offersFrom(typeof o.pool === 'function' ? o.pool() : null) : { groups: [], ready: new Set() };
      const named = ctl ? ctl.modelState(offer, null).defaultName : '';
      const list = [{ value: '', label: named ? jt('team.summary.modelTeam', 'The team’s model, {model}', { model: named }) : jt('team.summary.modelTeamPlain', 'The team’s model') }];
      const seen = new Set();
      for (const g of offer.groups) for (const m of g.models) if (offer.ready.has(m.key) && !seen.has(m.key)) { seen.add(m.key); list.push({ value: m.key, label: m.name }); }
      if (saved && !seen.has(saved)) list.push({ value: saved, label: jt('team.brief.markOffline', '{label} · offline', { label: saved }) });
      return list;
    }
    function readsText(d) {
      const parts = [];
      if (d.channels) parts.push('#' + channel);
      if (d.channels && !project && o.channelNames?.().length) parts.push(jt('team.summary.readsOpen', 'the open channels'));
      if (d.chatsOn && d.chatsAll) parts.push(jt('team.brief.coverChats', 'Project Chats'));
      else if (d.chatsOn && d.pick.length) parts.push(jtn('team.brief.readChats', d.pick.length, {}, '{count} Project Chat', '{count} Project Chats'));
      if (d.decisions) parts.push(jt('team.summary.readsDecisions', 'decisions and file changes'));
      for (const p of st.options) if (d.projects.includes(p.project_id)) parts.push(p.name);
      return listText(parts);
    }
    const daysText = (d) => (d.days === 'every' ? jt('team.brief.everyDay', 'Every day') : jt('team.brief.weekdays', 'Weekdays'));
    const anyPc = () => jt('team.summary.anyPc', 'Whichever PC is free');
    // The whole of it as one sentence, as text and `b` nodes: what a line changes is bold (between two `\u0001` marks in the text).
    function sentence(d) {
      const b = (text) => '\u0001' + text + '\u0001';
      const time = timeLabel(d.time);
      const reads = readsText(d);
      const params = { channel, reads: b(reads), pc: b(d.runs_on ? pcText(o.nameOf(d.runs_on)) : anyPc()),
        when: b(d.days === 'every' ? jt('team.summary.whenEvery', 'Every day at {time}', { time }) : jt('team.summary.whenWeekdays', 'Every weekday at {time}', { time })) };
      const text = why() || (!d.first_idle ? jt('team.summary.sentence', '{when}, Jenny posts a short summary in #{channel} of what happened in {reads} since the last one. {pc} writes it.', params)
        : d.runs_on ? jt('team.summary.sentenceIdleOther', '{when}, Jenny posts a short summary in #{channel} of what happened in {reads} since the last one. {pc} writes it, or another PC, whichever is doing nothing else.', params)
          : jt('team.summary.sentenceIdle', '{when}, Jenny posts a short summary in #{channel} of what happened in {reads} since the last one. {pc} writes it, only if it is doing nothing else.', params));
      return text.split('\u0001').map((part, i) => { if (i % 2 === 0) return part; const bold = o.root.ownerDocument.createElement('b'); bold.textContent = part; return bold; });
    }
    // "On. Last posted yesterday at 9:00 AM. Next: tomorrow at 9:00 AM."; '' while it is not on.
    function statusText() {
      const s = st.saved;
      if (s && s.paused === true) return jt('team.summary.statusPaused', 'Paused: whoever set it up may no longer do so. Turn it on to take it over.');
      if (!isOn()) return '';
      const ran = s.last_result === 'missed' || s.last_result === 'failed' ? jt('team.summary.statusMissed', 'The last one did not run.')
        : s.last_result === 'posted' && s.last_run_at ? jt('team.summary.statusLast', 'Last posted {when}.', { when: momentText(s.last_run_at) }) : '';
      return [jt('team.summary.statusOn', 'On.'), ran, st.next ? jt('team.summary.statusNext', 'Next: {when}.', { when: momentText(st.next) }) : ''].filter(Boolean).join(' ');
    }
    // "tomorrow at 9:00 AM", on this PC's clock.
    function momentText(iso) {
      const at = new Date(iso);
      const pad = (n) => String(n).padStart(2, '0');
      return jt('team.summary.dayAt', '{day} at {time}', { day: dayWord(at, now()), time: timeLabel(pad(at.getHours()) + ':' + pad(at.getMinutes())) });
    }

    // ---- the lines and what each opens
    const cover = (label, kind, on, extra = {}) => checkbox({ label, checked: on, disabled: extra.disabled === true, dataset: { 'brief-cover': kind, ...(extra.id ? { 'brief-id': extra.id } : {}) } });
    const quiet = (text, attrs = '') => '<p class="team-newchan__who"' + attrs + ' dir="auto">' + escapeHtml(text) + '</p>';
    const named = (names) => names.map((n) => '#' + n).join(', ');

    function readsHtml(d) {
      const names = typeof o.channelNames === 'function' ? o.channelNames() : [];
      if (project) {
        return cover(names.length ? jt('team.brief.coverProject', '#{channel} and its channels ({names})', { channel, names: named(names) }) : '#' + channel, 'channels', d.channels)
          + cover(jt('team.brief.coverChats', 'Project Chats'), 'chats', d.chatsOn)
          + '<p class="team-brief__why"><span data-brief-chats-sub dir="auto"></span> ' + button({ plain: true, className: 'team-thread-link', label: jt('team.brief.chooseChats', 'Choose chats…'), ariaExpanded: st.choosing, dataset: { 'brief-act': 'choose' } }) + '</p>'
          + '<div class="team-brief__group team-brief__why" data-brief-chats hidden>' + cover(jt('team.brief.chatsAll', 'All chats'), 'chats-all', d.chatsAll)
          + chatList().map((r) => cover(r.title || jt('team.brief.untitled', 'Untitled chat'), 'chat', false, { id: r.session_id })).join('') + '</div>'
          + cover(jt('team.brief.coverDecisions', 'Decisions and file changes'), 'decisions', d.decisions);
      }
      return cover(names.length ? jt('team.summary.coverTeam', '#{channel} and the channels everyone can read ({names})', { channel, names: named(names) }) : '#' + channel, 'channels', d.channels)
        + st.options.map((p) => cover(p.name, 'project', p.coverable && d.projects.includes(p.project_id), { id: p.project_id, disabled: !p.coverable })
          + (p.coverable ? '' : '<p class="team-brief__why" data-brief-project="' + escapeHtml(p.project_id) + '" dir="auto">'
            + escapeHtml(jtn('team.summary.projectNo', p.missing, { total: p.total, channel, project: p.name }, '{count} of the {total} people in #{channel} is not in {project}. Set one up in #{project} instead.', '{count} of the {total} people in #{channel} are not in {project}. Set one up in #{project} instead.')) + '</p>')).join('');
    }
    function whoHtml(d) {
      const pcs = online();
      if (d.runs_on && !pcs.has(d.runs_on)) pcs.set(d.runs_on, false);
      const choice = (value, label, help) => setRows.choiceHtml({ name: 'teamBriefPc', value, checked: (d.runs_on || '') === value, label, help });
      return '<div class="team-choices" role="radiogroup" aria-label="' + escapeHtml(jt('team.summary.who', 'Who writes it')) + '">'
        + choice('', anyPc(), jt('team.summary.anyPcHelp', 'Any PC whose owner can read #{channel}. If there is none at that time, that day’s is skipped and the channel says so.', { channel }))
        + [...pcs].map(([id, on]) => { const label = pcText(o.nameOf(id)); return choice(id, on ? label : jt('team.brief.markOffline', '{label} · offline', { label }), jt('team.summary.onePcHelp', 'If it is off at that time, that day’s is skipped and the channel says so.')); }).join('')
        + '</div>' + checkbox({ id: ID.idle, checked: d.first_idle, label: idleText(d), dataset: { 'brief-field': 'first_idle' } });
    }
    // One switch, said for the PC that is picked: another may step in, or only a PC with nothing to do.
    const idleText = (d) => (d.runs_on ? jt('team.summary.idleOther', 'If it is off or busy, let another PC that is doing nothing write it')
      : jt('team.summary.idleOnly', 'Only a PC that is doing nothing else'));
    const LINES = {
      when: { name: () => jt('team.summary.when', 'When'), now: (d) => (validTime(d.time) ? daysText(d) + ', ' + timeLabel(d.time) : daysText(d)),
        body: (d) => '<div class="team-brief__when">' + segmented({ id: ID.days, ariaLabel: jt('team.brief.days', 'Days'), value: d.days, options: [{ value: 'weekdays', label: jt('team.brief.weekdays', 'Weekdays') }, { value: 'every', label: jt('team.brief.everyDay', 'Every day') }] })
          + timeField({ id: ID.time, ariaLabel: jt('team.brief.time', 'Time (the host’s clock)'), value: d.time, dataset: { 'brief-field': 'time' } }) + quiet(jt('team.summary.clock', 'by the host PC’s clock')) + '</div>' },
      reads: { name: () => jt('team.summary.reads', 'What it reads'), now: (d) => readsText(d) || jt('team.summary.readsNone', 'Nothing yet'), body: (d) => '<div class="team-brief__group" role="group" aria-label="' + escapeHtml(jt('team.summary.reads', 'What it reads')) + '">' + readsHtml(d) + '</div>' },
      who: { name: () => jt('team.summary.who', 'Who writes it'), now: (d) => (d.runs_on ? pcText(o.nameOf(d.runs_on)) : anyPc()), body: whoHtml },
      model: { name: () => jt('team.brief.model', 'Model'), now: (d) => (modelOptions(d.model).find((m) => m.value === (d.model || '')) || { label: '' }).label,
        body: (d) => selectField({ id: ID.model, ariaLabel: jt('team.brief.model', 'Model'), value: d.model || '', options: modelOptions(d.model), dataset: { 'brief-field': 'model' } }) },
    };

    function draw() {
      const d = st.draft;
      const ready = st.phase === 'ready';
      const act = (label, name, variant) => button({ label, variant, size: 'sm', dataset: { 'brief-act': name } });
      o.root.innerHTML = '<div class="team-newchan" role="group" aria-labelledby="teamBriefTitle"><div class="team-newchan__form team-brief__form"><h3 class="team-brief__title" id="teamBriefTitle" dir="auto">'
        + escapeHtml(jt('team.summary.title', 'Daily summary in #{channel}', { channel })) + '</h3>'
        + (st.phase === 'loading' ? '<p class="team-newchan__who" role="status">' + escapeHtml(jt('team.summary.loading', 'Loading the daily summary…')) + '</p>' : '')
        + (ready ? '<p class="team-brief__status" data-brief-status><span aria-hidden="true"></span><span dir="auto"></span></p><p class="team-brief__say" data-brief-say dir="auto" id="' + ID.say + '"></p>'
          + quiet(jt('team.summary.sees', 'Everyone in #{channel} sees it, and nobody has to ask. The host PC and the PC that writes it can read what goes into it.', { channel }), ' data-brief-sees')
          + '<div>' + Object.entries(LINES).map(([id, l]) => setRows.rowHtml({ id: 'brief-' + id, name: l.name(), now: l.now(d), body: l.body(d), open: st.row === id, dataset: { 'brief-act': 'row', 'brief-row': id } })).join('') + '</div>' : '')
        + '<p class="team-newchan__who" data-brief-note role="status" aria-live="polite" dir="auto" id="' + ID.note + '"></p>'
        + '<div class="team-newchan__bar">' + (ready ? act(isOn() ? jt('team.summary.save', 'Save changes') : jt('team.summary.turnOn', 'Turn it on'), 'save', 'primary') + (isOn() ? act(jt('team.summary.turnOff', 'Turn off'), 'off') : '')
          + act(jt('team.summary.postNow', 'Post one now'), 'run') : '') + act(jt('team.setRow.close', 'Close'), 'cancel', ready ? 'ghost' : 'secondary') + '</div>'
        + '<p class="team-newchan__who" data-brief-run-why dir="auto" hidden id="' + ID.runWhy + '"></p></div></div>';
      sync();
    }

    // A greyed button keeps its tooltip and is described by the text on the form that says why (`by`: that text's id), never by the tooltip alone.
    const setReason = (el, text, by) => {
      if (text) { el.title = text; if (by) el.setAttribute('aria-describedby', by); } else { el.removeAttribute('title'); el.removeAttribute('aria-describedby'); }
    };
    const tick = (input, on) => { input.checked = on; const label = input.closest('.inv-checkbox'); if (label) label.classList.toggle('inv-checkbox--on', on); };

    // Everything that follows from the draft, patched in place (a redraw would lose the focus and the open list).
    function sync() {
      const note = q('[data-brief-note]');
      note.textContent = st.error || st.said;
      note.hidden = !note.textContent;
      if (st.error) note.dataset.error = 'true'; else delete note.dataset.error;
      if (st.phase !== 'ready') return;
      const d = st.draft;
      const status = q('[data-brief-status]');
      const words = statusText();
      status.hidden = !words;
      status.firstElementChild.className = 'status-dot status-dot--' + (isOn() ? 'ok' : 'warn');
      status.lastElementChild.textContent = words;
      q('[data-brief-say]').replaceChildren(...sentence(d));
      for (const [id, l] of Object.entries(LINES)) q('[data-set-row="brief-' + id + '"] [data-row-now]').textContent = l.now(d);
      q('#' + ID.idle).closest('.inv-checkbox').querySelector('.inv-checkbox__label').textContent = idleText(d);
      const reason = saveWhy();
      const save = q('[data-brief-act="save"]');
      save.disabled = st.busy || Boolean(reason);
      setReason(save, reason, why() ? ID.say : '');
      const off = q('[data-brief-act="off"]');
      if (off) off.disabled = st.busy;
      const run = q('[data-brief-act="run"]');
      run.disabled = st.busy || Boolean(runWhy());
      setReason(run, runWhy(), ID.runWhy);
      const runNote = q('[data-brief-run-why]');
      runNote.textContent = runWhy() && jt('team.summary.runWhy', 'To post one now: {why}', { why: runWhy() });
      runNote.hidden = !runWhy();
      if (!project) return;
      const chats = chatList();
      q('[data-brief-chats-sub]').textContent = d.chatsAll ? jtn('team.brief.chatsAllSub', chats.length, {}, 'All {count} chat.', 'All {count} chats.')
        : (d.pick.length ? jt('team.brief.chatsSome', '{count} of {total} chats.', { count: d.pick.length, total: chats.length }) : jt('team.brief.chatsNone', 'No chats picked.'));
      q('[data-brief-chats]').hidden = !st.choosing;
      q('[data-brief-act="choose"]').setAttribute('aria-expanded', String(st.choosing));
      tick(q('[data-brief-cover="chats"]'), d.chatsOn);
      tick(q('[data-brief-cover="chats-all"]'), d.chatsAll);
      for (const input of o.root.querySelectorAll('[data-brief-cover="chat"]')) {
        const on = d.chatsAll || d.pick.includes(input.dataset.briefId);
        tick(input, on);
        input.disabled = d.chatsAll || (!on && d.pick.length >= CHATS_MAX);
      }
    }

    function focusOn(...selectors) { const el = selectors.map(q).find((x) => x && !x.disabled); if (el) el.focus({ preventScroll: true }); }
    const focusFirst = () => focusOn('[data-brief-act="row"]', '[data-brief-act="cancel"]');

    // ---- the host
    function hold(answer) {
      st.saved = answer.brief && typeof answer.brief === 'object' ? answer.brief : null;
      st.next = typeof answer.next_at === 'string' ? answer.next_at : '';
      st.savedKey = keyOf(draftOf(st.saved, project, st.options.map((p) => ({ ...p, coverable: true }))));
    }
    async function fetchBrief(keep = '') {
      const mine = ++seq;
      st.phase = 'loading';
      st.error = '';
      draw();
      const answer = await o.call('chatBriefGet', { channel_id: o.channelId });
      if (disposed || mine !== seq) return;
      if (!answer || !answer.ok) { st.phase = 'failed'; st.error = failText({ ...answer, channelName: channel }); draw(); focusFirst(); return; }
      st.options = project ? [] : (Array.isArray(answer.projects) ? answer.projects.filter((p) => p && typeof p.project_id === 'string') : []);
      hold(answer);
      st.draft = draftOf(st.saved, project, st.options);
      st.phase = 'ready';
      st.error = keep;
      st.choosing = false;
      draw();
      focusFirst();
    }

    // Sends the draft to turn it on or save it, and what the host already holds to turn it off (an unsaved change stays in the
    // form, and nothing about it can stand in the way of Turn off). The form stays open and says what will happen now.
    async function save(on) {
      if (st.busy || st.phase !== 'ready' || (on && saveWhy())) return;
      const was = isOn();
      st.busy = true;
      st.error = '';
      st.said = '';
      sync();
      const answer = await o.call('chatBriefSet', { channel_id: o.channelId, expected_rev: st.saved && Number.isSafeInteger(st.saved.rev) ? st.saved.rev : 0, on, ...(on ? payloadOf(st.draft) : JSON.parse(st.savedKey)) });
      if (disposed) return;
      st.busy = false;
      if (answer && answer.ok) {
        hold(answer);
        st.row = '';
        st.said = !on ? jt('team.summary.offSaid', 'Off. Nothing more will be posted.') : was ? jt('team.summary.savedSaid', 'Saved.') : st.next ? jt('team.summary.onSaid', 'On. The first one comes {when}.', { when: momentText(st.next) }) : jt('team.summary.statusOn', 'On.');
        draw();
        focusOn('[data-brief-act="save"]', '[data-brief-act="off"]', '[data-brief-act="run"]');
        return;
      }
      const text = failText({ ...answer, channelName: channel });
      if (answer && answer.error && answer.error.reason === 'team_brief_stale') await fetchBrief(text); else { st.error = text; sync(); }
    }

    async function run() {
      if (st.busy || st.phase !== 'ready' || runWhy()) return;
      st.busy = true;
      st.error = '';
      st.said = '';
      sync();
      const answer = await o.call('chatBriefRun', { channel_id: o.channelId });
      if (disposed) return;
      st.busy = false;
      if (answer && answer.ok) st.said = jt('team.summary.running', 'Jenny is writing one now. It appears in #{channel} in a minute or two.', { channel }); else st.error = failText({ ...answer, channelName: channel });
      sync();
      focusOn('[data-brief-act="run"]');
    }

    // ---- the person's changes
    function chatsChange(input) {
      const d = st.draft;
      const kind = input.dataset.briefCover;
      const ids = chatList().map((r) => r.session_id);
      if (kind === 'chats') {
        d.chatsOn = input.checked;
        if (d.chatsOn) { d.chatsAll = true; d.pick = []; } else { d.chatsAll = false; d.pick = []; st.choosing = false; }
      } else if (kind === 'chats-all') {
        d.chatsAll = input.checked;
        if (!d.chatsAll && !d.pick.length && ids.length <= CHATS_MAX) d.pick = ids;
        d.chatsOn = true;
      } else {
        const id = input.dataset.briefId;
        d.pick = input.checked ? [...new Set([...d.pick, id])].slice(0, CHATS_MAX) : d.pick.filter((x) => x !== id);
        d.chatsOn = true;
      }
    }

    function onChange(event) {
      const el = event.target;
      if (disposed || st.phase !== 'ready' || !el || !el.dataset) return;
      const d = st.draft;
      const kind = el.dataset.briefCover;
      if (kind) {
        if (kind === 'channels' || kind === 'decisions') d[kind] = el.checked;
        else if (kind === 'project') d.projects = el.checked ? [...new Set([...d.projects, el.dataset.briefId])] : d.projects.filter((id) => id !== el.dataset.briefId);
        else chatsChange(el);
        tick(el, el.checked);
      } else if (el.name === 'teamBriefPc') { if (el.checked) d.runs_on = el.value || null; }
      else if (el.dataset.briefField === 'model') d.model = el.value || null;
      else if (el.dataset.briefField === 'first_idle') { d.first_idle = el.checked; tick(el, el.checked); }
      else if (el.dataset.briefField === 'time') d.time = String(el.value || '').trim();
      else return;
      st.error = '';
      st.said = '';
      sync();
    }

    function onClick(event) {
      const el = event.target && event.target.closest ? event.target.closest('[data-brief-act], .inv-segmented-option') : null;
      if (disposed || !el || !o.root.contains(el) || el.disabled) return;
      const act = el.dataset.briefAct;
      if (act === 'cancel') o.onClose();
      else if (act === 'save') void save(true);
      else if (act === 'off') void save(false);
      else if (act === 'run') void run();
      else if (act === 'row') {
        st.row = st.row === el.dataset.briefRow ? '' : el.dataset.briefRow;
        draw();
        focusOn('#' + setRows.toggleId('brief-' + el.dataset.briefRow));
      } else if (act === 'choose') {
        st.choosing = !st.choosing;
        if (st.choosing && !st.draft.chatsOn) { st.draft.chatsOn = true; st.draft.chatsAll = true; }
        sync();
      } else if (st.phase === 'ready') {
        event.stopPropagation(); // the inventory's own delegated handler would act on the same press: this form owns its segments
        const group = el.closest('.inv-segmented');
        const select = widget('segmentedControl', 'inventorySegmentedControl', '../inventory/segmented-control', 'segmentedControl').select;
        if (group && typeof select === 'function') select(group, el.dataset.value);
      }
    }

    function onSegment(event) {
      if (disposed || st.phase !== 'ready' || !event.detail || event.detail.id !== ID.days) return;
      st.draft.days = event.detail.value === 'every' ? 'every' : 'weekdays';
      st.said = '';
      sync();
    }

    function onKeydown(event) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      o.onClose();
    }

    const listeners = [['click', onClick], ['change', onChange], ['input', onChange], ['keydown', onKeydown], ['inv-segmented-change', onSegment]];
    for (const [type, handler] of listeners) o.root.addEventListener(type, handler);
    void fetchBrief();

    return { focus: focusFirst, dispose() { disposed = true; for (const [type, handler] of listeners) o.root.removeEventListener(type, handler); } };
  }

  // ------------------------------------------------------------------ mounting

  // `o`: createForm's, less `root`, plus `main` (the pane's `.team-main`) and `onClose`. The form takes the place of the timeline and the
  // box (the pane's `data-brief` attribute hides them; both stay as they were) until it is disposed.
  function mount(o) {
    const timeline = o.main.querySelector('[data-team-region="timeline"]');
    if (!timeline) return null;
    const root = o.main.ownerDocument.createElement('div');
    root.className = 'team-pick-root team-brief-root';
    root.dataset.teamRegion = 'brief';
    timeline.before(root);
    o.main.dataset.brief = 'open';
    const form = createForm({ ...o, root });
    return {
      form,
      alive: () => root.isConnected,
      dispose() {
        form.dispose();
        delete o.main.dataset.brief;
        root.remove();
      },
    };
  }

  // One quiet toast over the channel (the Team view's own).
  function say(host, text) {
    const files = load('rendererTeamProjectFiles', './renderer-team-project-files');
    if (files && typeof files.say === 'function') files.say(host, text);
  }

  return { manageWhy, failText, isBrief, lineHtml, noteItem, createForm, mount, say, timeLabel, NOT_ONLINE };
});
