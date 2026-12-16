/* The daily brief in a team channel (row 226, C12 to C14, renderer): who may set it, the setup form, the brief's quiet line and the
 * three quiet notes (missed, nothing new, paused). The host stays the authority (`chatBriefGet`, `chatBriefSet`, `chatBriefRun`);
 * everything here decides what is offered and says what the host answered.
 *
 * - `manageWhy({ kind, teamRole, project })`: null when this member may set the brief of that channel (the team's owner on #team and
 *   a custom channel; a project admin on a project's channel or sub-channel), else the reason shown on the greyed item.
 * - `createForm(o)`: the setup form in `o.root`, one instance per open. o = { root, teamId, channelId, channelName, kind, project
 *   ({ id, name }), call(method, payload), pool() (the team's GPU list as `poolRead` reads it), nameOf(memberId), channelNames()
 *   (the names of the channels the brief may name: a project's sub-channels, or #team's other live channels), chatsOf() ([{ session_id,
 *   title }] of the project), onClose(), say(text) } -> { focus, dispose }. It is the New channel form's layout with inventory fields.
 *   It asks `chatBriefGet`, shows what comes back, and Save sends `chatBriefSet` with the revision it holds (0 for a new brief); a stale
 *   answer reads the brief again. Run now needs a saved brief and no unsaved change.
 * - `mount(o)`: draws that form in the channel's pane in place of its timeline and box (the pane's `data-brief` attribute hides them)
 *   -> { form, alive(), dispose() }.
 * - `lineHtml(message, c, tail)`: the brief's one quiet line ("Daily brief · Read ... · {model} on {name}’s PC", then Brief settings for
 *   whoever may set it); '' for any other message. `noteItem(message, c, rows)`: a system message with `brief_note` as a centred note
 *   (the milestone note's look), with Run now on the missed one; null for any other message.
 * Names are other members' text: escaped, isolated inside a sentence. Other renderer modules are found at call time. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-common'));
    return;
  }
  root.rendererTeamChannelBrief = factory(root.rendererTeamCommon);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (common) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const { load, isolate, poolFailText } = common;
  const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
  const CHATS_MAX = 20;
  const ID = { on: 'teamBriefOn', idle: 'teamBriefIdle', time: 'teamBriefTime', days: 'teamBriefDays', model: 'teamBriefModel', pc: 'teamBriefPc', runsNote: 'teamBriefHint', note: 'teamBriefNote', runWhy: 'teamBriefRunWhy' };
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
  const toggle = (o) => widget('toggleSwitch', 'inventoryToggleSwitch', '../inventory/toggle-switch', 'toggleSwitch')(o);
  const segmented = (o) => widget('segmentedControl', 'inventorySegmentedControl', '../inventory/segmented-control', 'segmentedControl')(o);
  const button = (o) => widget('actionButton', 'inventoryActionButton', '../inventory/action-button', 'actionButton')(o);
  const isProject = (kind) => kind === 'project' || kind === 'project_sub';

  // ------------------------------------------------------------------ rules and words

  // null: this member may set the brief of a channel of `kind`; else why not. `project`: { name, role } for a project's channel.
  function manageWhy({ kind, teamRole, project = null }) {
    if (isProject(kind)) {
      if (project && project.role === 'admin') return null;
      return jt('team.brief.onlyAdmin', 'Only {project}’s admins can set a daily brief here.', { project: (project && project.name) || jt('team.psub.thisProject', 'this project') });
    }
    return teamRole === 'owner' ? null : jt('team.brief.onlyOwner', 'Only the team’s owner can set a daily brief here.');
  }

  // The host's refusal in words.
  function failText(answer) {
    const error = answer && answer.error ? answer.error : answer;
    const channel = (answer && answer.channelName) || '';
    switch (error && error.reason) {
      case 'team_brief_unavailable': return jt('team.brief.fail.unavailable', 'Daily briefs aren’t available on this host right now.');
      case 'team_brief_forbidden': return jt('team.brief.fail.forbidden', 'You can’t set a daily brief here any more.');
      case 'team_brief_stale': return jt('team.brief.fail.stale', 'Someone else changed this brief. Review it and save again.');
      case 'team_brief_invalid': return jt('team.brief.fail.invalid', 'The host could not take that brief. Check the time and what it covers.');
      case 'team_brief_source_forbidden': return jt('team.brief.fail.source', 'Not everyone in #{channel} can open one of the things picked. Untick it and save again.', { channel });
      case 'team_brief_pc_forbidden': return jt('team.brief.fail.pc', 'That PC’s owner can’t read #{channel}. Pick another PC.', { channel });
      case 'team_brief_limit': return jt('team.brief.fail.limit', 'This team already has 32 daily briefs.');
      case 'team_brief_busy': return jt('team.brief.fail.busy', 'A brief is already being written here.');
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
    const text = [jt('team.brief.lineLead', 'Daily brief'), parts.length ? jt('team.brief.lineRead', 'Read {what}', { what: listText(parts) }) : '', ran].filter(Boolean).join(' · ');
    const may = manageWhy({ kind: c.kind, teamRole: c.teamRole, project: c.project }) === null && !c.archived;
    const settings = may ? button({ plain: true, className: 'team-thread-link', label: jt('team.brief.settings', 'Brief settings'), dataset: { 'team-tab-action': 'brief-open' } }) : '';
    return '<div class="team-turn-line team-jenny-foot team-brief-foot"><span class="team-turn-state" dir="auto">' + escapeHtml(text) + '</span>' + settings + (tail || '') + '</div>';
  }

  // The missed line's sentence ("Today’s brief didn’t run: ..."), by the reason the host gave.
  function missedText(note, c, at) {
    const time = note.time ? timeLabel(note.time) : at;
    const pc = pcText(c.knownName(note.pc));
    switch (note.reason) {
      case 'pc_off': return jt('team.brief.missedOff', 'Today’s brief didn’t run: {pc} was off at {time}.', { pc, time });
      case 'pc_busy': return jt('team.brief.missedBusy', 'Today’s brief didn’t run: {pc} was busy at {time}.', { pc, time });
      case 'host_off': return jt('team.brief.missedHost', 'Today’s brief didn’t run: the host was off at {time}.', { time });
      default: {
        const sentence = typeof note.reason === 'string' ? poolFailText(note.reason) : '';
        return sentence ? jt('team.brief.missedWhy', 'Today’s brief didn’t run: {sentence}', { sentence }) : jt('team.brief.missed', 'Today’s brief didn’t run.');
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
        run = button({ plain: true, className: 'team-thread-link', label: jt('team.brief.runNow', 'Run now'), disabled: c.online === false, title: c.online === false ? NOT_ONLINE() : '',
          attrs: c.online === false ? { 'aria-describedby': offId } : {}, dataset: { 'team-tab-action': 'brief-run' } })
          + (c.online === false ? '<span class="team-brief__off" id="' + escapeHtml(offId) + '" dir="auto">' + escapeHtml(NOT_ONLINE()) + '</span>' : '');
      }
    } else if (note.kind === 'nothing') {
      const since = typeof note.since === 'string' && rows.lastSeenText ? rows.lastSeenText(note.since) : '';
      text = since ? jt('team.brief.nothingSince', 'Nothing new since {when}. No brief today.', { when: since }) : jt('team.brief.nothing', 'Nothing new. No brief today.');
    } else if (note.kind === 'paused') {
      text = isProject(c.kind) ? jt('team.brief.pausedProject', 'The daily brief is paused: {name} can no longer run it. An admin can set it up again.', { name: isolate(name) })
        : jt('team.brief.pausedTeam', 'The daily brief is paused: {name} can no longer run it. The owner can set it up again.', { name: isolate(name) });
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

  // The draft a brief (or none) starts: the spec's defaults for a new one.
  function draftOf(brief, project, options) {
    const b = brief && typeof brief === 'object' ? brief : null;
    const cv = b && b.covers && typeof b.covers === 'object' ? b.covers : null;
    const ok = new Set(options.filter((p) => p.coverable).map((p) => p.project_id));
    const chats = cv ? cv.chats : (project ? 'all' : null);
    return { on: b ? b.on !== false : true, time: b && typeof b.time === 'string' ? b.time : '09:00', days: b && b.days === 'every' ? 'every' : 'weekdays',
      channels: cv ? cv.channels === true : true, decisions: cv ? cv.decisions === true : project, projects: cv && Array.isArray(cv.projects) ? cv.projects.filter((id) => ok.has(id)) : [],
      chatsOn: chats !== null && chats !== undefined, chatsAll: chats === 'all', pick: Array.isArray(chats) ? chats.slice(0, CHATS_MAX) : [],
      model: b && typeof b.model === 'string' && b.model ? b.model : null, runs_on: b && typeof b.runs_on === 'string' && b.runs_on ? b.runs_on : null, first_idle: Boolean(b && b.first_idle) };
  }

  function createForm(o) {
    const project = isProject(o.kind);
    const channel = o.channelName;
    const doc = o.root.ownerDocument;
    const now = typeof o.now === 'function' ? o.now : () => new Date();
    let disposed = false;
    let seq = 0;
    // phase: loading | failed | ready. `saved`: the brief the host holds (null: none); `savedKey`: what it reads as a draft.
    const st = { phase: 'loading', error: '', saved: null, options: [], draft: null, savedKey: '', busy: false, choosing: false };
    const q = (selector) => o.root.querySelector(selector);
    const payloadOf = (d) => ({ on: d.on, time: d.time, days: d.days, covers: wireCovers(d, project), model: d.model, runs_on: d.runs_on, first_idle: d.first_idle });
    const keyOf = (d) => JSON.stringify(payloadOf(d));
    const chatList = () => (project && typeof o.chatsOf === 'function' ? o.chatsOf() : []).filter((r) => r && typeof r.session_id === 'string');

    function why() {
      const d = st.draft;
      if (!covered(d, project)) return jt('team.brief.pickOne', 'Pick at least one thing to cover.');
      return validTime(d.time) ? '' : jt('team.brief.timeInvalid', 'Enter a time, like 09:00.');
    }
    const dirty = () => keyOf(st.draft) !== st.savedKey;
    const runWhy = () => (st.saved && !dirty() ? '' : jt('team.brief.saveFirst', 'Save first.'));

    function hintText(d) {
      if (!d.runs_on) return jt('team.brief.hintAny', 'Any PC whose member can read #{channel} writes it. With the switch below on, only a PC that is running nothing.', { channel });
      if (d.first_idle) return jt('team.brief.hintIdle', 'Tried first. Any idle PC whose member can read #{channel} takes the brief when this one is off or busy.', { channel });
      return jt('team.brief.hintSkip', 'If it is off at {time}, today’s brief is skipped and the channel says so.', { time: timeLabel(d.time) });
    }
    function daysHintText(d) {
      if (d.days === 'every') return jt('team.brief.daysEveryNote', 'Runs every day, including weekends.');
      const dow = now().getDay();
      if (dow === 0 || dow === 6) return jt('team.brief.daysWeekdaysWeekend', 'Runs Monday–Friday (skips weekends, so it won’t run today). Pick Every day to include weekends.');
      return jt('team.brief.daysWeekdaysNote', 'Runs Monday–Friday (skips Saturday and Sunday).');
    }

    // ---- the fields
    function modelOptions(saved) {
      const ctl = load('rendererTeamConversationControls', './renderer-team-conversation-controls');
      const pool = typeof o.pool === 'function' ? o.pool() : null;
      const offer = ctl ? ctl.offersFrom(pool) : { groups: [], ready: new Set() };
      const named = ctl ? ctl.modelState(offer, null).defaultName : '';
      const list = [{ value: '', label: jt('team.brief.modelDefault', 'Team default · {model}', { model: named }) }];
      const seen = new Set();
      for (const g of offer.groups) for (const m of g.models) if (offer.ready.has(m.key) && !seen.has(m.key)) { seen.add(m.key); list.push({ value: m.key, label: m.name }); }
      if (saved && !seen.has(saved)) list.push({ value: saved, label: jt('team.brief.markOffline', '{label} · offline', { label: saved }) });
      return list;
    }
    function pcOptions(saved) {
      const pool = typeof o.pool === 'function' ? o.pool() : null;
      const online = new Map();
      for (const n of (pool && Array.isArray(pool.nodes) ? pool.nodes : [])) if (n && typeof n.member_id === 'string') online.set(n.member_id, online.get(n.member_id) === true || n.online === true);
      if (saved && !online.has(saved)) online.set(saved, false);
      const list = [{ value: '', label: jt('team.brief.pcAny', 'Any PC that can read #{channel}', { channel }) }];
      for (const [id, on] of online) { const label = pcText(o.nameOf(id)); list.push({ value: id, label: on ? label : jt('team.brief.markOffline', '{label} · offline', { label }) }); }
      return list;
    }
    const cover = (label, kind, on, extra = {}) => checkbox({ label, checked: on, disabled: extra.disabled === true, dataset: { 'brief-cover': kind, ...(extra.id ? { 'brief-id': extra.id } : {}) } });
    const why_ = (text, attrs = '') => '<p class="team-brief__why"' + attrs + ' dir="auto">' + escapeHtml(text) + '</p>';
    const named = (names) => names.map((n) => '#' + n).join(', ');

    function coversHtml(d) {
      const names = typeof o.channelNames === 'function' ? o.channelNames() : [];
      const sub = names.length ? ' (' + named(names) + ')' : '';
      let html;
      if (project) {
        const chats = chatList();
        html = cover(names.length ? jt('team.brief.coverProject', '#{channel} and its channels ({names})', { channel, names: named(names) }) : '#' + channel, 'channels', d.channels)
          + cover(jt('team.brief.coverChats', 'Project Chats'), 'chats', d.chatsOn)
          + '<p class="team-brief__why" data-brief-chats-sub dir="auto"></p>'
          + '<p class="team-brief__why">' + button({ plain: true, className: 'team-thread-link', label: jt('team.brief.chooseChats', 'Choose chats…'), ariaExpanded: false, dataset: { 'brief-act': 'choose' } }) + '</p>'
          + '<div class="team-brief__group team-brief__why" data-brief-chats hidden>' + cover(jt('team.brief.chatsAll', 'All chats'), 'chats-all', d.chatsAll)
          + chats.map((r) => cover(r.title || jt('team.brief.untitled', 'Untitled chat'), 'chat', false, { id: r.session_id })).join('') + '</div>'
          + cover(jt('team.brief.coverDecisions', 'Decisions and file changes'), 'decisions', d.decisions);
      } else {
        html = cover(jt('team.brief.coverTeam', '#{channel} and the channels everyone can read', { channel }) + sub, 'channels', d.channels)
          + st.options.map((p) => {
            const mine = d.projects.includes(p.project_id);
            const text = p.coverable ? jt('team.brief.projectOk', 'Everyone in #{channel} is in {project}.', { channel, project: p.name })
              : jt('team.brief.projectNo', '{missing} of the {total} people in #{channel} are not in {project}. Set its brief up in #{projectChannel}.', { missing: p.missing, total: p.total, channel, project: p.name, projectChannel: p.name });
            const rowLabel = /\bproject$/i.test(String(p.name || '').trim())
              ? jt('team.brief.coverProjectRowNamed', 'The {project}', { project: p.name })
              : jt('team.brief.coverProjectRow', 'The {project} project', { project: p.name });
            return cover(rowLabel, 'project', p.coverable && mine, { id: p.project_id, disabled: !p.coverable }) + why_(text, ' data-brief-project="' + escapeHtml(p.project_id) + '"');
          }).join('');
      }
      return '<fieldset class="team-brief__group"><legend class="team-newchan__who">' + escapeHtml(jt('team.brief.covers', 'Covers, since the last brief')) + '</legend>' + html + '</fieldset>';
    }

    function formHtml() {
      const d = st.draft;
      const title = jt('team.brief.title', 'Daily brief in #{channel}', { channel });
      const standing = project ? jt('team.brief.standingProject', 'Posts as Jenny in #{channel}, so everyone in {project} sees it. The host and the PC that writes it can read what it covers. A project admin sets this up; each change and each run is in the audit log.', { channel, project: (o.project && o.project.name) || channel })
        : jt('team.brief.standingTeam', 'Posts as Jenny in #{channel}, so everyone on this team sees it. The host and the PC that writes it can read what it covers. The team’s owner sets this up; each change and each run is in the audit log.', { channel });
      return toggle({ id: ID.on, domId: ID.on, label: title, description: jt('team.brief.onSub', 'Jenny posts one summary here on a schedule. Nobody has to ask.'), checked: d.on })
        + '<div class="team-brief__pair">' + timeField({ id: ID.time, label: jt('team.brief.time', 'Time (the host’s clock)'), value: d.time, dataset: { 'brief-field': 'time' } })
        + segmented({ id: ID.days, ariaLabel: jt('team.brief.days', 'Days'), value: d.days, className: 'team-brief__days',
          options: [{ value: 'weekdays', label: jt('team.brief.weekdays', 'Weekdays') }, { value: 'every', label: jt('team.brief.everyDay', 'Every day') }] }) + '</div>'
        + '<p class="team-newchan__who" data-brief-days-note dir="auto"></p>'
        + coversHtml(d)
        + '<div class="team-brief__pair">' + selectField({ id: ID.model, label: jt('team.brief.model', 'Model'), value: d.model || '', options: modelOptions(d.model), dataset: { 'brief-field': 'model' } })
        + selectField({ id: ID.pc, label: jt('team.brief.runsOn', 'Runs on'), value: d.runs_on || '', options: pcOptions(d.runs_on), describedBy: ID.runsNote, dataset: { 'brief-field': 'runs_on' } }) + '</div>'
        + '<p class="team-newchan__who" id="teamBriefHint" dir="auto"></p>'
        + toggle({ id: ID.idle, domId: ID.idle, label: jt('team.brief.idle', 'Use the first idle PC instead'), checked: d.first_idle,
          description: jt('team.brief.idleSub', 'When the chosen PC is off or busy at brief time. A PC counts as idle when it is sharing and running nothing.') })
        + '<p class="team-newchan__who" data-brief-standing dir="auto">' + escapeHtml(standing) + '</p>';
    }

    function bar() {
      return '<div class="team-newchan__bar">' + (st.phase === 'ready' ? button({ label: jt('team.brief.save', 'Save'), variant: 'primary', size: 'sm', dataset: { 'brief-act': 'save' } })
        + button({ label: jt('team.brief.runNow', 'Run now'), size: 'sm', dataset: { 'brief-act': 'run' } }) : '') + button({ label: jt('team.brief.cancel', 'Cancel'), size: 'sm', dataset: { 'brief-act': 'cancel' } }) + '</div>';
    }

    function draw() {
      const body = st.phase === 'ready' ? formHtml() : (st.phase === 'loading' ? '<p class="team-newchan__who" role="status">' + escapeHtml(jt('team.brief.loading', 'Loading the daily brief…')) + '</p>' : '');
      o.root.innerHTML = '<div class="team-newchan" role="group" aria-labelledby="teamBriefTitle"><div class="team-newchan__form"><h3 class="team-brief__title" id="teamBriefTitle" dir="auto">'
        + escapeHtml(jt('team.brief.title', 'Daily brief in #{channel}', { channel })) + '</h3>' + body
        + '<p class="team-newchan__who" data-brief-note role="status" aria-live="polite" dir="auto" id="' + ID.note + '"></p>'
        + '<p class="team-newchan__who" data-brief-run-why dir="auto" hidden id="' + ID.runWhy + '"></p>' + bar() + '</div></div>';
      sync();
    }

    // A greyed button keeps its tooltip and is described by the text on the form that says why (`by`: that text's id), never by the tooltip alone.
    const setReason = (el, text, by) => {
      if (!el) return;
      if (text) { el.title = text; el.setAttribute('aria-describedby', by); } else { el.removeAttribute('title'); el.removeAttribute('aria-describedby'); }
    };
    const tick = (input, on) => { input.checked = on; const label = input.closest('.inv-checkbox'); if (label) label.classList.toggle('inv-checkbox--on', on); };

    // Everything that follows from the draft, patched in place (a redraw would lose the focus and the open list).
    function sync() {
      const note = q('[data-brief-note]');
      const reason = st.phase === 'ready' ? why() : '';
      if (note) { note.textContent = st.error || reason; if (st.error) note.dataset.error = 'true'; else delete note.dataset.error; }
      if (st.phase !== 'ready') return;
      const d = st.draft;
      const save = q('[data-brief-act="save"]');
      const run = q('[data-brief-act="run"]');
      save.disabled = st.busy || Boolean(reason);
      setReason(save, reason, ID.note);
      run.disabled = st.busy || Boolean(runWhy());
      setReason(run, runWhy(), ID.runWhy);
      const runNote = q('[data-brief-run-why]');
      runNote.textContent = runWhy();
      runNote.hidden = !runWhy();
      q('#' + ID.runsNote).textContent = hintText(d);
      const daysNote = q('[data-brief-days-note]');
      if (daysNote) daysNote.textContent = daysHintText(d);
      if (!project) return;
      const chats = chatList();
      const sub = q('[data-brief-chats-sub]');
      sub.textContent = d.chatsAll ? jtn('team.brief.chatsAllSub', chats.length, {}, 'All {count} chat.', 'All {count} chats.')
        : (d.pick.length ? jt('team.brief.chatsSome', '{count} of {total} chats.', { count: d.pick.length, total: chats.length }) : jt('team.brief.chatsNone', 'No chats picked.'));
      const list = q('[data-brief-chats]');
      list.hidden = !st.choosing;
      q('[data-brief-act="choose"]').setAttribute('aria-expanded', String(st.choosing));
      tick(q('[data-brief-cover="chats"]'), d.chatsOn);
      tick(q('[data-brief-cover="chats-all"]'), d.chatsAll);
      for (const input of o.root.querySelectorAll('[data-brief-cover="chat"]')) {
        const on = d.chatsAll || d.pick.includes(input.dataset.briefId);
        tick(input, on);
        input.disabled = d.chatsAll || (!on && d.pick.length >= CHATS_MAX);
      }
    }

    function focusFirst() { const first = q('#' + ID.on) || q('[data-brief-act="cancel"]'); if (first && typeof first.focus === 'function') first.focus({ preventScroll: true }); }

    // ---- the host
    async function fetchBrief(keep = '') {
      const mine = ++seq;
      st.phase = 'loading';
      st.error = '';
      draw();
      const answer = await o.call('chatBriefGet', { channel_id: o.channelId });
      if (disposed || mine !== seq) return;
      if (!answer || !answer.ok) { st.phase = 'failed'; st.error = failText({ ...answer, channelName: channel }); draw(); focusFirst(); return; }
      st.saved = answer.brief && typeof answer.brief === 'object' ? answer.brief : null;
      st.options = project ? [] : (Array.isArray(answer.projects) ? answer.projects.filter((p) => p && typeof p.project_id === 'string') : []);
      st.savedKey = keyOf(draftOf(st.saved, project, st.options.map((p) => ({ ...p, coverable: true }))));
      st.draft = draftOf(st.saved, project, st.options);
      st.phase = 'ready';
      st.error = keep;
      st.choosing = false;
      draw();
      focusFirst();
    }

    async function save() {
      if (st.busy || st.phase !== 'ready' || why()) return;
      st.busy = true;
      st.error = '';
      sync();
      const answer = await o.call('chatBriefSet', { channel_id: o.channelId, expected_rev: st.saved && Number.isSafeInteger(st.saved.rev) ? st.saved.rev : 0, ...payloadOf(st.draft) });
      if (disposed) return;
      st.busy = false;
      if (answer && answer.ok) { if (o.say) o.say(jt('team.brief.saved', 'Daily brief saved.')); o.onClose(); return; }
      const text = failText({ ...answer, channelName: channel });
      if (answer && answer.error && answer.error.reason === 'team_brief_stale') await fetchBrief(text); else { st.error = text; sync(); }
    }

    async function run() {
      if (st.busy || st.phase !== 'ready' || runWhy()) return;
      st.busy = true;
      st.error = '';
      sync();
      const answer = await o.call('chatBriefRun', { channel_id: o.channelId });
      if (disposed) return;
      st.busy = false;
      if (answer && answer.ok) { if (o.say) o.say(jt('team.brief.running', 'Writing today’s brief…')); o.onClose(); return; }
      st.error = failText({ ...answer, channelName: channel });
      sync();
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
      } else if (el.dataset.briefField === 'model') d.model = el.value || null;
      else if (el.dataset.briefField === 'runs_on') d.runs_on = el.value || null;
      else if (el.dataset.briefField === 'time') d.time = String(el.value || '').trim();
      else return;
      st.error = '';
      sync();
    }

    function onClick(event) {
      const el = event.target && event.target.closest ? event.target.closest('[data-brief-act], [data-inv-toggle], .inv-segmented-option') : null;
      if (disposed || !el || !o.root.contains(el)) return;
      const act = el.dataset.briefAct;
      if (act) {
        if (el.disabled) return;
        if (act === 'cancel') o.onClose();
        else if (act === 'save') void save();
        else if (act === 'run') void run();
        else if (act === 'choose') {
          st.choosing = !st.choosing;
          if (st.choosing && !st.draft.chatsOn) { st.draft.chatsOn = true; st.draft.chatsAll = true; }
          sync();
        }
        return;
      }
      if (st.phase !== 'ready') return;
      // The inventory's own delegated handlers would act on the same press: this form owns its switches and segments.
      event.stopPropagation();
      if (el.dataset.invToggle) {
        if (el.disabled) return;
        const next = el.getAttribute('aria-checked') !== 'true';
        st.draft[el.dataset.invToggle === ID.on ? 'on' : 'first_idle'] = next;
        el.setAttribute('aria-checked', String(next));
        const wrap = el.closest('.inv-toggle');
        if (wrap) wrap.classList.toggle('inv-toggle--on', next);
        st.error = '';
        sync();
        return;
      }
      const group = el.closest('.inv-segmented');
      const select = widget('segmentedControl', 'inventorySegmentedControl', '../inventory/segmented-control', 'segmentedControl').select;
      if (group && !el.disabled && typeof select === 'function') select(group, el.dataset.value);
    }

    function onSegment(event) {
      if (disposed || st.phase !== 'ready' || !event.detail || event.detail.id !== ID.days) return;
      st.draft.days = event.detail.value === 'every' ? 'every' : 'weekdays';
      sync();
    }

    function onKeydown(event) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      o.onClose();
    }

    o.root.addEventListener('click', onClick);
    o.root.addEventListener('change', onChange);
    o.root.addEventListener('input', onChange);
    o.root.addEventListener('keydown', onKeydown);
    o.root.addEventListener('inv-segmented-change', onSegment);
    void fetchBrief();

    return {
      focus: focusFirst,
      dispose() {
        disposed = true;
        o.root.removeEventListener('click', onClick);
        o.root.removeEventListener('change', onChange);
        o.root.removeEventListener('input', onChange);
        o.root.removeEventListener('keydown', onKeydown);
        o.root.removeEventListener('inv-segmented-change', onSegment);
      },
    };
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
