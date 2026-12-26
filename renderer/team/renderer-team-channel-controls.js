/* The team channel's message box controls (row 226, C5 to C8): the Tools chip, the model pill and the line above the box, for
 * a channel's own Jenny settings. They are the Project Chat's builders and classes (renderer-team-conversation-controls.js
 * `createControls`) over a channel's `jenny` settings, with the channel's words; nothing here draws markup of its own.
 *
 * - The channel row (the chat client's) carries `jenny` { model, reasoning_effort, read_files } and `jenny_log` (the newest 20
 *   changes: { by, at, model?, effort?, read_files? }, a field present only when that change set it). A missing `jenny` reads as
 *   the defaults (the team's model, the host's thinking, reading on) and a missing log as none. A change is `chatJennyPrefs`
 *   { channel_id, model?, reasoning_effort?, read_files? }; `model: null` goes back to the team default.
 * - `createChannelBox(o)`: o = { root, idPrefix, teamId, channelId, ctx(), row(), pool() (the team's GPU list as `poolRead` reads it),
 *   call(method, payload), redraw(), fail(text), timeText } -> { parts, mayAsk, whyNot, hold, readFiles, click, key, dispose }.
 *   `parts()` is { tools, model, above, hold, down } (markup, and why Ask Jenny is held while no model answers, or ''). Whoever may
 *   ask Jenny in the channel may change these; anybody else sees them greyed with that reason, the popovers read-only.
 * - `modelWhy({ row, pool })`: the sentence Catch me up and Ask Jenny share while the channel's model cannot answer, or ''.
 * - `notesOf` and `timelineNotes`: the quiet lines of the log ("{name} set Jenny to {model} in #{channel} · {time}"), folded by the
 *   Project Chat's `foldLog`, placed among the messages held by their time.
 * Other renderer modules are found at call time (the app's global, else the file under Node). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-common'));
    return;
  }
  root.rendererTeamChannelControls = factory(root.rendererTeamCommon);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (common) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const { load } = common;
  const controls = () => load('rendererTeamConversationControls', './renderer-team-conversation-controls');
  const jennyModule = () => load('rendererTeamChannelJenny', './renderer-team-channel-jenny');
  const FILES_ONLY = Object.freeze([Object.freeze({ id: 'read' })]); // the one switch the chip counts: a channel's reply never writes
  const UNKNOWN_MODEL = '?'; // a model's name never shown: stands for the one before the first change held

  // ------------------------------------------------------------------ the settings and the GPU list

  // The team's GPU list as the team store has read it ({ nodes, team_model, automatic_model }), or null while it is unread.
  function poolRead(teamId) {
    try {
      const store = load('rendererTeamStore', './renderer-team-store');
      const pools = store && typeof store.getTeamStore === 'function' ? store.getTeamStore().snapshot().pools : null;
      const pool = pools && Object.hasOwn(pools, teamId) ? pools[teamId] : null;
      return pool && Array.isArray(pool.nodes) ? { nodes: pool.nodes, team_model: pool.team_model, automatic_model: pool.automatic_model } : null;
    } catch (_error) { return null; }
  }

  // A channel row's settings, read defensively (an older host sends none).
  function jennyOf(row) {
    const j = row && row.jenny && typeof row.jenny === 'object' ? row.jenny : {};
    return { model: typeof j.model === 'string' && j.model ? j.model : null, reasoning_effort: typeof j.reasoning_effort === 'string' && j.reasoning_effort ? j.reasoning_effort : null,
      read_files: j.read_files !== false };
  }

  // Nobody serves, as the Project Chat reads it (renderer-team-project-conversation.js `gpuState`): connected, the list
  // read, no PC online and unpaused. null, else { team, canShare }.
  function gpuGone(c, pool) {
    if (c.state !== 'online' || !pool || pool.nodes.some((n) => n && n.online === true && !n.paused)) return null;
    const column = load('rendererTeamProjectColumn', './renderer-team-project-column');
    return { team: (column && column.clean(c.teamName, 64)) || jt('team.conv.thisTeam', 'this team'), canShare: Boolean(c.canWrite) };
  }

  const downReason = () => jt('team.channelBox.downReason', 'The team’s model is not available now: pick another.');
  const askWhy = (reason) => jt('team.channelBox.askBlocked', 'Ask Jenny. {reason}', { reason });

  // Why the channel's model cannot answer now: the pick that went offline or is paused (the Project Chat's line), or the team default
  // that no ready PC offers (no pick); '' while the list is unread or a PC offers it.
  function modelWhy({ row, pool }) {
    const ctl = controls();
    if (!ctl) return '';
    const { model } = jennyOf(row);
    const state = ctl.modelState(ctl.offersFrom(pool || null), model);
    if (state.offline) return ctl.offlineText(model, state.stalled);
    return state.defaultDown ? askWhy(downReason()) : '';
  }

  // The controls' patch (the Project Chat's names) as the channel's call: the model (null: the team default), thinking (null: the host's), reading.
  function payloadOf(patch) {
    const out = {};
    if (Object.hasOwn(patch, 'preferred_model')) out.model = patch.preferred_model || null;
    if (Object.hasOwn(patch, 'reasoning_effort')) out.reasoning_effort = patch.reasoning_effort === 'default' ? null : patch.reasoning_effort;
    if (patch.team_tools && Object.hasOwn(patch.team_tools, 'read')) out.read_files = patch.team_tools.read !== false;
    return out;
  }

  function failText(error) {
    if (error && error.reason === 'conversation_model_not_offered') return jt('team.channelBox.modelNotOffered', 'That model isn’t loaded on any connected PC right now. Pick another.');
    const words = load('rendererSettingsTeamStrings', '../shell/renderer-settings-team-strings');
    return words ? words.errorText(error || { code: '', reason: 'team_chat_answer_invalid' }) : '';
  }

  // ------------------------------------------------------------------ the box

  function createChannelBox(o) {
    let working = false;
    let disposed = false;
    let ctl = null;
    let held = { key: '', session: null };
    let now = null; // the context the composer holds for this refresh (`parts(c)`), else read afresh
    const c = () => now || o.ctx();
    const project = () => c().project || null;
    const option = () => jennyModule().mentionOption(c());
    const mayAsk = () => { const opt = option(); return Boolean(opt) && !opt.disabled; };
    const whyNot = () => { const opt = option(); return opt && opt.disabled ? opt.why : ''; };
    const readFiles = () => jennyOf(o.row()).read_files;

    // The controls' view of the channel: the Project Chat's session shape over the channel's settings. The same object while nothing changed
    // (the controls keep what the host accepted against it until it is replaced).
    function session() {
      const j = jennyOf(o.row());
      const files = Boolean(project() && project().files);
      const key = [j.model, j.reasoning_effort, j.read_files, files].join('|');
      if (held.key !== key) held = { key, session: { preferred_model: j.model, reasoning_effort: j.reasoning_effort || 'default', team_tools: { read: j.read_files, write: false },
        file_tools: files ? 'available' : 'unavailable', preference_log: [] } };
      return held.session;
    }

    async function change(patch) {
      working = true;
      const answer = await o.call('chatJennyPrefs', { channel_id: o.channelId, ...payloadOf(patch) });
      working = false;
      if (disposed) return null;
      if (!answer || !answer.ok) o.fail(failText(answer && answer.error));
      return answer;
    }

    const title = () => jt('team.channelBox.chipTitle', 'What Jenny can do in #{channel}', { channel: c().channelName });
    const text = {
      chipTitle: title,
      panelTitle: title,
      chipLabel: (v) => (project() ? jt('team.channelBox.chipLabel', 'What Jenny can do in #{channel}: {on} of {total} on', { channel: c().channelName, on: v.count, total: v.total })
        : jt('team.channelBox.chipLabelGuide', 'What Jenny can do in #{channel}: guide only', { channel: c().channelName })),
      chipCount: () => (project() ? null : jt('team.channelBox.guideOnly', 'guide only')),
      tally: () => (project() ? null : ''),
      section: () => (project() ? null : jt('team.channelBox.sectionNone', 'Project files')),
      alwaysOn: () => jt('team.channelBox.alwaysOn', 'Always on: Jenny’s guide'),
      foot: () => jt('team.channelBox.foot', 'For everyone who asks Jenny in #{channel}', { channel: c().channelName }),
      pickedTitle: () => jt('team.channelBox.pickedTitle', 'Picked for #{channel}', { channel: c().channelName }),
      footer: () => jt('team.channelBox.footer', 'Applies to #{channel}, for everyone who asks Jenny or Catch me up here. The team default lives in Settings › Team.', { channel: c().channelName }),
      reader: () => whyNot() || null,
    };
    // Read and search files is a switch only in a project's channel (greyed with the host's reason where it has no file tools); Write and edit
    // files is never one here. No row lists tools: a channel's reply has the read-only ones.
    const rows = (_v, defaults) => defaults.map((d) => {
      if (d.id === 'write') return { ...d, members: null, sub: jt('team.channelBox.writeSub', 'Only in a Project Chat'), warn: '', checked: false, disabled: true, blocked: true };
      if (!project()) return { ...d, members: null, sub: jt('team.channelBox.readNone', 'Only in a project’s channel'), warn: '', disabled: true, blocked: true };
      return { ...d, members: null };
    });

    function controlsOf() {
      if (!ctl) {
        ctl = controls().createControls({ root: o.root, idPrefix: o.idPrefix, nameOf: (id) => c().nameOf(id), projectName: () => (project() ? project().name : ''), role: () => '',
          mayWrite: mayAsk, running: () => false, busy: () => working, paused: () => false, session, pool: o.pool, change, redraw: o.redraw, timeText: o.timeText,
          text, counted: FILES_ONLY, rows, noReset: true, sayDefault: true });
      }
      return ctl;
    }

    return {
      // `given`: the composer's context for this refresh, used for every read below instead of building it again.
      parts(given = null) {
        now = given;
        try {
          const box = controlsOf().box();
          // With nobody sharing, that is the one line: there is no other model to pick.
          const gone = gpuGone(c(), o.pool());
          const words = gone ? load('rendererTeamProjectBox', './renderer-team-project-box') : null;
          return { tools: box.tools, model: box.model, above: words ? words.noGpuHtml(gone) : box.above,
            hold: words ? words.noGpuText(gone.team) : box.offline ? box.reason : box.down ? downReason() : '', down: !gone && box.down,
            whyNot: whyNot(), readFiles: readFiles() };
        } finally { now = null; }
      },
      mayAsk, whyNot, readFiles,
      click: (event) => controlsOf().click(event),
      key: (event) => (ctl ? ctl.key(event) : false),
      writeSlot: (el, html) => controlsOf().writeSlot(el, html),
      dispose() { disposed = true; if (ctl) ctl.dispose(); ctl = null; },
    };
  }

  // ------------------------------------------------------------------ the quiet lines

  // The log's entries as the Project Chat's from/to pairs, walking forward from what the first one set: a field the log has not shown yet
  // stands for "something else" (the line only says what it became).
  function pairsOf(log) {
    const entries = (Array.isArray(log) ? log : []).filter((e) => e && typeof e === 'object' && typeof e.at === 'string' && Number.isFinite(Date.parse(e.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const seen = { model: false, effort: false, read: false };
    let now = { model: null, effort: 'default', read: true };
    const out = [];
    for (const e of entries) {
      const from = { ...now };
      const to = { ...now };
      if (Object.hasOwn(e, 'model')) { to.model = typeof e.model === 'string' && e.model ? e.model : null; if (!seen.model) from.model = to.model === null ? UNKNOWN_MODEL : null; seen.model = true; }
      if (Object.hasOwn(e, 'effort')) { to.effort = typeof e.effort === 'string' && e.effort ? e.effort : 'default'; if (!seen.effort) from.effort = to.effort === 'default' ? 'low' : 'default'; seen.effort = true; }
      if (Object.hasOwn(e, 'read_files')) { to.read = e.read_files !== false; if (!seen.read) from.read = !to.read; seen.read = true; }
      out.push({ at: e.at, by: e.by, from, to });
      now = to;
    }
    return out;
  }

  // `{ log, stamps (the times in ms of the messages held), nameOf, timeText, channelName }` -> [{ at, text, inner, html }] (the controls' `foldLog`).
  function notesOf({ log, stamps = [], nameOf, timeText, channelName }) {
    const ctl = controls();
    if (!ctl) return [];
    return ctl.foldLog(pairsOf(log), stamps, { nameOf, timeText,
      line: (params) => jt('team.channelBox.line', '{name} {parts} in #{channel} · {time}', { ...params, channel: channelName }) });
  }

  // The timeline's share: each note among the messages held (`list`, oldest first), after the last one sent at or before it; before
  // the first when none is that early and no older page remains; nowhere while its place may not be loaded. -> { lead: [{ item }], after: Map(seq -> [{ item }]) }.
  function timelineNotes({ row, list, nameOf, timeText, channelName, hasMore = false, hasNewer = false }) {
    const placed = { lead: [], after: new Map() };
    const log = row && Array.isArray(row.jenny_log) ? row.jenny_log : null;
    if (!log || !log.length) return placed;
    const times = list.map((m) => Date.parse(m && m.created_at));
    const notes = notesOf({ log, stamps: times.filter(Number.isFinite), nameOf, timeText, channelName });
    const newest = times.length ? times[times.length - 1] : 0;
    notes.forEach((note, i) => {
      const item = { item: { key: 'jset:' + note.at + ':' + i, kind: 'chan', html: note.inner, sig: note.inner } };
      let anchor = null;
      for (let at = list.length - 1; at >= 0 && anchor === null; at -= 1) if (Number.isFinite(times[at]) && times[at] <= note.at) anchor = list[at].seq;
      if (anchor === null) { if (!hasMore) placed.lead.push(item); return; }
      if (hasNewer && note.at > newest) return;
      if (!placed.after.has(anchor)) placed.after.set(anchor, []);
      placed.after.get(anchor).push(item);
    });
    return placed;
  }

  return { createChannelBox, poolRead, jennyOf, modelWhy, notesOf, timelineNotes, payloadOf, failText, askWhy, downReason };
});
