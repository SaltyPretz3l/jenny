/* Team tab: Jenny's work in her own turn (row 221, owner pick D2 C). One heading for the work ("Edited 5 files +105 −0",
 * Local Chat's own words for a run of steps), a quiet "Details" button that opens the work panel
 * (renderer-team-turn-pop.js) beside the chat, one quiet line per step under the heading, and one live line while the
 * turn runs. A line never opens in place: a click on it opens the panel at that step.
 *
 * The lines are other machines' output (a node's, a model's). `read` takes the turn's tool messages, already through
 * the panel's whitelist (renderer-team-turn-adapter.js `toLocalMessages`), projects each call with the local chat's
 * own pure projector (renderer-team-turn-pop.js `turnRowsOf`) and draws each line's header from Local Chat's own header
 * model (renderer/chat/tool-call-status.js toolRowHeaderModel, row 249) through tool-call-utils.js `buildToolHeaderInner`: the verb,
 * the file's name as plain text, the words, the counts and the status. No body, no caret, no link, no row key, and no
 * Local markup is rendered or queried, so a change to Local's row markup cannot erase a line. No lazy details are kept.
 *
 * An answered approval is a note on its step (`noteHtml`: Local Chat's `.tool-call-approval-note`, with who and when),
 * in the turn's lines (`workHtml`) and on the panel's rows (`applyNotes`). Pure markup builders and pure data (`read`
 * needs no document); no conversation state lives here (which turn is open, the panel): the controller owns it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-turn-pop'));
    return;
  }
  root.rendererTeamTurnSteps = factory(root.rendererTeamTurnPop);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (turnPop) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };

  // A module: the app's global, or under Node the file. In the app `require` is the editor's loader and throws.
  function load(globalName, path) {
    if (globalThis[globalName]) return globalThis[globalName];
    try { return typeof require === 'function' ? require(path) || null : null; } catch (_error) { return null; }
  }
  const escapeHtml = (load('stringUtils', '../../shared/string-utils') || {}).escapeHtml
    || ((v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  const tools = () => load('toolCallUtils', '../chat/tool-call-utils');
  const stepKey = (m) => { const a = load('rendererTeamTurnAdapter', './renderer-team-turn-adapter'); return a ? a.stepKeyOf(m) : ''; };
  const receipts = () => load('rendererApprovalReceipts', '../chat/renderer-approval-receipts');

  const str = (v) => (typeof v === 'string' ? v : '');
  const cut = (text, max) => (text.length <= max ? text : Array.from(text).slice(0, max).join(''));
  const STEP_KINDS = new Set(['tool_use', 'tool_result']);
  const SEP = '\u0002';
  const NOTE = '<!--note-->';
  const ANSWERED = 'data-team-answered';
  const LIMITS = Object.freeze({ rows: 200, path: 255, words: 240 });
  const CHEVRON = '<span class="inv-disclosure-chevron" aria-hidden="true"></span>';
  const STOP_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1"/></svg>';
  const DOTS = Object.freeze({ live: 'active', asks: 'pending', failed: 'error' });
  const EMPTY = Object.freeze({ count: 0, sentence: '', lines: null, failed: 0, notRun: null, rows: Object.freeze([]) });

  /** The tool messages among a turn's local-shape messages (the adapter's): what `read` draws. */
  const stepMessages = (messages) => (Array.isArray(messages) ? messages : []).filter((m) => m && STEP_KINDS.has(m.kind));
  const plain = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
  const callIdOf = (m) => str((plain(m.tool_call) || plain(m.tool_result) || {}).call_id);

  // Row 145 C8: what a finished command's step says besides the command: its box (a copy nothing was kept of) or the files it
  // changed in the project (the result's closed metadata, renderer-team-turn-adapter.js `commandMetadata`). No workspace known: the command alone.
  function commandWords(words, meta) {
    const base = words.replace(/\s*\(exit -?\d+\)$/, '');
    if (meta.workspace === 'disposable_copy') return jt('team.conv.stepRunCopy', '{words} · isolated copy, nothing kept', { words: base });
    if (meta.workspace !== 'synced' || !Number.isSafeInteger(meta.changed_files)) return base;
    return meta.changed_files === 0 ? jt('team.conv.stepRunSyncedNone', '{words} · changed no files', { words: base })
      : jtn('team.conv.stepRunSynced', meta.changed_files, { words: base }, '{words} · changed {count} file', '{words} · changed {count} files');
  }

  // A turn's tool messages by call: [{ id, use, result }] in the order each call first appears.
  function groupsOf(list) {
    const groups = new Map();
    for (const m of list) {
      const id = callIdOf(m);
      if (!id) continue;
      const g = groups.get(id) || { id, use: null, result: null };
      if (m.tool_call && !g.use) g.use = m; else if (m.tool_result && !g.result) g.result = m;
      groups.set(id, g);
    }
    return Array.from(groups.values());
  }

  /** The host's tool messages of one turn, each call (its use and its result) through the panel's whitelist once:
   * { key, messages(liveOf) }. `key` joins the calls' content keys (renderer-team-turn-adapter.js `stepKeyOf`), so it
   * changes when a message changed in place and not when a page brings fresh objects of the same content. `messages`
   * returns the local-shape messages: `cache` (a Map the caller keeps per turn: call id -> { use, result, key, local })
   * hands back the same objects while a call's key holds, so `read`'s per-call cache holds across a long turn's
   * updates. `liveOf(saved)`: the running tools with no saved row (local-shape, fresh objects each time); a call's key
   * is its id, tool, event_seq and state, so they hold too. A call no longer in the turn leaves the cache. */
  function localSteps(hostMessages, cache) {
    const entries = cache instanceof Map ? cache : new Map();
    const calls = groupsOf(stepMessages(hostMessages)).map((g) => {
      const e = entries.get(g.id);
      return { g, key: e && !e.live && e.use === g.use && e.result === g.result ? e.key : [g.use, g.result].map((m) => (m ? stepKey(m) : '')).join(SEP) };
    });
    return { key: calls.map((c) => c.key).join(SEP + SEP), messages(liveOf) {
      const out = [];
      const seen = new Set();
      const take = (id, key, make, extra) => {
        seen.add(id);
        let e = entries.get(id);
        if (e && e.key === key && Boolean(e.live) === Boolean(extra.live)) Object.assign(e, extra);
        else entries.set(id, e = { key, ...extra, local: make() });
        out.push(...e.local);
      };
      for (const { g, key } of calls) take(g.id, key, () => turnPop.toLocalMessages([g.use, g.result].filter(Boolean)), { use: g.use, result: g.result });
      for (const m of typeof liveOf === 'function' ? liveOf(out) : []) {
        const c = plain(m.tool_call) || {};
        take(callIdOf(m), ['live', c.tool_name, c.status, m.event_seq].join(SEP), () => [m], { live: true });
      }
      for (const id of Array.from(entries.keys())) if (!seen.has(id)) entries.delete(id);
      return out;
    } };
  }

  const seqOf = (g) => (g.use || g.result).event_seq;
  // The turn's call and result rows by call id, built once per read for a retried-slip check (tool-call-status.js `isRetriedValidationSlip`).
  function slipIndex(rows) {
    const index = new Map();
    rows.forEach((row, at) => {
      if (!row || !row.payload) return;
      const id = row.tool_call_id || row.payload.tool_call_id;
      const e = index.get(id) || { callRow: null, resultRow: null, at: -1 };
      if (/^tool_(call|step)$/.test(row.kind)) e.callRow = e.callRow || row;
      else if (row.kind === 'tool_result' && !e.resultRow) Object.assign(e, { resultRow: row, at });
      index.set(id, e);
    });
    return index;
  }

  // One call's rows and header models, from its own messages only (no other call's, no markup).
  function projectCall(g, turnId, live, hm) {
    const projected = turnPop.turnRowsOf({ messages: [g.use, g.result].filter(Boolean), turnId, live });
    const rows = projected ? projected.rows : [];
    const local = projected ? projected.local : [];
    const { pairedResultRowByCallRow, consumedResultRows } = hm.pairToolResultRows(rows);
    const handoff = load('rendererTurnRowInteractiveCards', '../chat/renderer-turn-row-interactive-cards');
    const calls = rows.filter((row) => /^tool_(call|step)$/.test(str(row && row.kind)) && !consumedResultRows.has(row)
      && !(handoff && handoff.isHiddenHandoffRow(row, pairedResultRowByCallRow.get(row) || null)));
    return { rows, local, calls: calls.map((row) => ({ row, paired: pairedResultRowByCallRow.get(row) || null })) };
  }

  // One step as a line: { id, inner (with the note's place marked), className, status, isError, member }.
  function lineOf(model, api, hm) {
    const parts = hm.summaryPartsOf(model);
    const path = cut(parts.path.trim(), LIMITS.path);
    const meta = model.rawToolName === 'run_command' ? plain(model.canonicalResult && model.canonicalResult.metadata) : null;
    const words = meta ? commandWords(parts.words, meta) : parts.words;
    const inner = api.buildToolHeaderInner(hm.headerInnerFields(model), { escapeHtml, disclosure: false,
      renderReviewChangesAffordance: () => NOTE, // the note's place: the cluster's affordance slot (after any line counts)
      ...hm.headerInnerHelpers(model, escapeHtml),
      // "Write Cargo.toml": the file's name follows the verb (row 221 D3 A), as text.
      renderSummary: (summary) => (path ? '<span class="team-step__path" dir="auto">' + escapeHtml(path) + '</span>' : '')
        + (summary ? '<span class="tool-call-summary tool-call-row-summary">' + escapeHtml(words) + '</span>' : ''),
    });
    const member = hm.runMemberOf({ toolName: model.rawToolName, payload: model.payload, status: model.shownStatus, isError: model.isError, metadata: model.metadata,
      durationMs: model.resultPayload && model.resultPayload.duration_ms, startedAtMs: api.isToolRunLiveStatus(model.shownStatus) && model.liveElapsed ? model.liveElapsed.startedAtMs : 0 }, api);
    return { id: cut(str(model.callId), 200), inner, className: model.rowClassName, status: cut(str(model.shownStatus), 40), isError: model.isError, member };
  }

  /** A turn's steps, read once per change: { count, sentence, lines ({ additions, deletions } | null), failed, notRun,
   * rows: [{ id, inner, className, status, isError }] }. `messages`: the turn's local-shape tool messages
   * (`stepMessages`); `live`: the turn is running. Row 249: built from structured data alone (tool-call-status.js toolRowHeaderModel),
   * never from the panel's markup, and no lazy details are kept. `cache` (a Map the caller keeps per turn): each call's
   * rows and line, reused while its messages are the same objects (a call with its result also when `live` changes), so a
   * long turn is not projected again per new call. Calls sort by event_seq when every one has it, else as they first appear. */
  function read({ messages, turnId, live = false, cache = null } = {}) {
    const list = stepMessages(messages);
    const hm = load('toolCallStatus', '../chat/tool-call-status').toolRowHeaderModel;
    const api = tools();
    if (!list.length || !hm || !api || !turnPop || typeof turnPop.turnRowsOf !== 'function') return EMPTY;
    let found;
    try {
      const groups = groupsOf(list);
      if (groups.every((g) => Number.isInteger(seqOf(g)))) groups.sort((a, b) => seqOf(a) - seqOf(b));
      const memo = cache instanceof Map ? cache : new Map();
      const seen = new Set();
      const projected = groups.map((g) => {
        seen.add(g.id);
        const hit = memo.get(g.id);
        if (hit && hit.use === g.use && hit.result === g.result && (g.result || hit.live === live)) return hit;
        const next = { use: g.use, result: g.result, live, ...projectCall(g, turnId, live, hm), lines: null };
        memo.set(g.id, next);
        return next;
      });
      for (const id of Array.from(memo.keys())) if (!seen.has(id)) memo.delete(id);
      const turnRows = projected.flatMap((p) => p.rows);
      found = [];
      let index = null;
      for (const p of projected) {
        // A CMP-LOOP-0016 slip reads by the calls after it (the turn's rows), so its line is never kept.
        const slip = p.calls.some((c) => hm.isValidationSlip(c.paired));
        if (!p.lines || slip) {
          if (slip && !index) index = slipIndex(turnRows);
          const messageById = new Map(p.local.map((m) => [m.id, m]));
          p.lines = p.calls.map((c) => hm.resolveToolCallHeaderModel(c.row, p.local, { pairedToolResultRow: c.paired, messageById, turnRows, slipIndex: index }, { toolCallUtils: api }))
            .filter(Boolean).map((model) => lineOf(model, api, hm));
        }
        found.push(...p.lines);
        if (found.length >= LIMITS.rows) break;
      }
      found = found.slice(0, LIMITS.rows);
    } catch (_error) { found = []; }
    if (!found.length) return EMPTY;
    // A finished plan step is "Proposed a plan", not the tool's name: it is counted apart from the run's own words.
    const members = found.map((line) => line.member);
    const plans = members.filter((m) => m.tool === 'exit_plan_mode' && !m.isError && !api.isToolRunLiveStatus(m.status));
    const sum = typeof api.summarizeToolRun === 'function' ? api.summarizeToolRun(members.filter((m) => !plans.includes(m)), 'ledger') : null;
    const proposed = plans.length ? jtn('team.turn.proposedPlan', plans.length, {}, 'proposed a plan', 'proposed {count} plans') : '';
    const words = sum ? str(sum.sentence) : '';
    const sentence = proposed ? (words ? words + jt('chat.toolRun.separator', ', ') + proposed : proposed.charAt(0).toLocaleUpperCase() + proposed.slice(1))
      : words || (sum && sum.live ? str(sum.liveLabel) : '');
    return { count: found.length, sentence: cut(sentence, LIMITS.words), lines: sum && sum.lines ? sum.lines : null, failed: sum ? sum.failedCount : 0,
      notRun: sum && sum.notRunCount > 0 ? sum.notRun : null, rows: found.map(({ id, inner, className, status, isError }) => ({ id, inner, className, status, isError })) };
  }

  /** The note of an answered approval, on its step: { decision ('allowed' | 'denied'), name, time } (the name escaped here). */
  function noteHtml({ decision, name, time } = {}) {
    const denied = decision === 'denied';
    const params = { name: str(name), time: str(time) };
    // A question a member answered: the same note on its step, never counted as an approval.
    if (decision === 'answered') return receipts().renderApprovalNote({ decision: 'allowed' }, escapeHtml, jt('team.actions.answeredBy', 'Answered by {name} · {time}', params)).replace('<span ', () => '<span ' + ANSWERED + ' ');
    const words = denied ? jt('team.conv.stepDeniedBy', 'Denied by {name} · {time}', params) : jt('team.conv.stepAllowedBy', 'Allowed by {name} · {time}', params);
    return receipts().renderApprovalNote({ decision: denied ? 'denied' : 'allowed' }, escapeHtml, words);
  }

  // The heading's counts: lines changed, steps that failed or did not run (Local Chat's words), tucked lead-in notes, and folded, the approvals.
  function countsText(model, approved, open, leadInCount = 0) {
    const parts = [];
    if (model.lines && model.lines.additions + model.lines.deletions > 0) parts.push('+' + model.lines.additions + ' −' + model.lines.deletions);
    if (model.failed > 0) parts.push(jt('chat.toolRun.failed', '{count} failed', { count: model.failed }));
    const n = model.notRun || {};
    if (n.denied > 0) parts.push(jt('chat.toolRun.denied', '{count} denied', { count: n.denied }));
    if (n.blocked > 0) parts.push(jt('chat.toolRun.blocked', '{count} blocked', { count: n.blocked }));
    if (n.stopped > 0) parts.push(jt('chat.toolRun.stopped', '{count} stopped', { count: n.stopped }));
    if (n.timedOut > 0) parts.push(jt('chat.toolRun.timedOut', '{count} timed out', { count: n.timedOut }));
    if (Number.isSafeInteger(leadInCount) && leadInCount > 0) parts.push(jtn('team.conv.stepsNotes', leadInCount, {}, '· {count} note', '· {count} notes'));
    const text = parts.join(' ');
    return !open && approved > 0 ? (text + ' ' + jt('team.conv.stepsApproved', '· {count} approved', { count: approved })).trim() : text;
  }

  /** "Details" ("Hide details" while this turn's panel is open): opens the work panel beside the chat. */
  function detailsHtml({ turnId = '', pane = false, popId = 'teamTurnPop' } = {}) {
    return actionButton({ plain: true, className: 'team-steps__more', ariaExpanded: Boolean(pane), ariaControls: str(popId),
      label: pane ? jt('team.conv.stepsDetailsHide', 'Hide details') : jt('team.conv.stepsDetails', 'Details'),
      title: jt('team.turn.chipTitle', 'Show what Jenny thought and did in this turn'), dataset: { 'project-action': 'turn-open', 'turn-id': str(turnId) } });
  }

  /** Row 271: beside Details while this turn writes files: opens the Live tab. Never opened by itself. */
  function watchHtml() {
    return actionButton({ plain: true, className: 'team-steps__more team-steps__watch', label: jt('team.conv.watchLive', 'Watch live'),
      title: jt('team.conv.watchLiveTitle', 'See the page, picture or 3D model Jenny is working on'), dataset: { 'project-action': 'live-open' } });
  }

  /** The heading button of a turn with steps: { html, body }. `open`: the lines show; `notes`: Map(call id -> note
   * markup, trusted: `noteHtml`); `bodyId`: the lines' element id; `keep`: a token that changes when the lines do, so a
   * patch of the row leaves them alone while it stays (the channel's `sync`); `leadInHtml` / `leadInCount`: tucked
   * pre-tool commentary (D3 B) shown at the top of the expanded body and counted on the heading; `liveLabel`: when set,
   * renders the heading in compact live shimmer mode while tools are actively running (D2 A). `model` is `read`'s. */
  function workHtml(model, { turnId = '', open = false, notes = null, bodyId = '', keep = '', leadInHtml = '', leadInCount = 0, liveLabel = '' } = {}) {
    if (!model || !model.count) return { html: '', body: '' };
    const approved = notes ? model.rows.filter((row) => { const note = notes.get(row.id) || ''; return /data-approval-decision="allowed"/.test(note) && !note.includes(ANSWERED); }).length : 0;
    const counts = countsText(model, approved, open, leadInCount);
    const labelHtml = str(liveLabel)
      ? '<span class="team-live-line__label shimmer-active" dir="auto">' + escapeHtml(cut(str(liveLabel), LIMITS.words)) + '</span>'
      : '<span dir="auto">' + escapeHtml(model.sentence) + '</span>';
    const html = actionButton({ plain: true, className: 'team-steps__head', ariaExpanded: Boolean(open), ariaControls: str(bodyId),
      title: open ? jt('team.conv.stepsHide', 'Hide the steps') : jt('team.conv.stepsShow', 'Show the steps'), dataset: { 'project-action': 'steps-toggle', 'turn-id': str(turnId) },
      trustedHtml: labelHtml + (counts ? '<span class="team-steps__counts">' + escapeHtml(counts) + '</span>' : '') + CHEVRON });
    const rows = !open ? '' : model.rows.map((row) => '<div class="chat-row" data-row-kind="tool_call"><div class="' + escapeHtml(row.className) + ' team-step" data-tool-status="'
      + escapeHtml(row.status) + '"' + (row.isError ? ' data-is-error="true"' : '') + '><div class="tool-call-row-header">'
      + actionButton({ plain: true, className: 'tool-call-row-toggle', title: jt('team.turn.chipTitle', 'Show what Jenny thought and did in this turn'),
        dataset: { 'project-action': 'turn-step', 'turn-id': str(turnId), 'step-id': row.id }, trustedHtml: row.inner.replace(NOTE, () => (notes && notes.get(row.id)) || '') }) // a function: a name may hold "$"
      + '</div></div></div>').join('');
    const tucked = open && str(leadInHtml) ? '<div class="team-steps__lead-note chat-bubble-markdown" dir="auto">' + str(leadInHtml) + '</div>' : '';
    // The lines keep Local Chat's row look: its timeline and row-list classes, nothing of its article shell.
    const body = '<div class="team-steps__body"' + (bodyId ? ' id="' + escapeHtml(bodyId) + '"' : '') + (keep ? ' data-keep="' + escapeHtml(String(keep)) + '"' : '') + (open ? '' : ' hidden') + '>'
      + tucked + (rows ? '<div class="chat-timeline" data-transcript-view="everything"><div class="turn-row-list">' + rows + '</div></div>' : '') + '</div>';
    return { html, body };
  }

  /** Single compact live work heading while tools run (D2 A): active dot, clickable steps heading, elapsed clock, Stop,
   * Details, and optional single-line command output beneath it. */
  function liveWorkLineHtml({ head = '', elapsed = '', canStop = false, tail = '', command = false, out = '' } = {}) {
    const stopLabel = jt('team.conv.stopTitle', 'Stop this turn');
    const stopTitle = command ? jt('team.conv.stopCommandTitle', 'Stop this turn. The command is ended and its box is cleaned up.') : stopLabel;
    const stop = canStop ? actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: stopLabel, title: stopTitle, dataset: { 'project-action': 'stop' }, trustedHtml: STOP_ICON }) : '';
    const time = cut(str(elapsed), 16);
    return '<div class="team-turn-line team-turn-line--live" data-state="live">'
      + '<span class="status-dot status-dot--active" aria-hidden="true"></span>'
      + str(head)
      + (time ? '<span class="team-live-line__time">' + escapeHtml(time) + '</span>' : '') + stop + str(tail) + '</div>'
      + (str(out) ? '<p class="team-live-out" dir="ltr" title="' + escapeHtml(jt('team.conv.liveOutTitle', 'The latest line of the command’s output')) + '">' + escapeHtml(cut(str(out), LIMITS.words)) + '</p>' : '');
  }

  /** The one steady line of a turn that runs, waits, failed or was stopped: its dot, its words (`chipState`'s, row 171),
   * the clock, and Stop for whoever may stop it. Not a live region: its clock ticks each second, and the conversation's
   * announcer says a change of state once. `tail`: trusted markup. Row 145 C6: `command`: a command runs, so Stop says what
   * it ends; `out`: the newest line of its output, one quiet line under this one (text, escaped here). */
  function liveLineHtml({ state = 'live', label = '', elapsed = '', canStop = false, tail = '', command = false, out = '', className = '' } = {}) {
    const stopLabel = jt('team.conv.stopTitle', 'Stop this turn');
    const stopTitle = command ? jt('team.conv.stopCommandTitle', 'Stop this turn. The command is ended and its box is cleaned up.') : stopLabel;
    const stop = canStop ? actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: stopLabel, title: stopTitle, dataset: { 'project-action': 'stop' }, trustedHtml: STOP_ICON }) : '';
    const time = cut(str(elapsed), 16);
    const extra = str(className).trim();
    return '<div class="team-live-line' + (extra ? ' ' + escapeHtml(extra) : '') + '" data-state="' + escapeHtml(cut(str(state), 16)) + '">'
      + '<span class="status-dot status-dot--' + (DOTS[state] || 'muted') + '" aria-hidden="true"></span>'
      + '<span class="team-live-line__label' + (state === 'live' ? ' shimmer-active' : '') + '" dir="auto">' + escapeHtml(cut(str(label), LIMITS.words)) + '</span>'
      + (time ? '<span class="team-live-line__time">' + escapeHtml(time) + '</span>' : '') + stop + str(tail) + '</div>'
      + (str(out) ? '<p class="team-live-out" dir="ltr" title="' + escapeHtml(jt('team.conv.liveOutTitle', 'The latest line of the command’s output')) + '">' + escapeHtml(cut(str(out), LIMITS.words)) + '</p>' : '');
  }

  /** The panel's one line while an approval waits (it never draws the card): what waits, and where it is answered. */
  function waitsHtml(what) {
    const words = cut(str(what).trim().replace(/[.\s]+$/, ''), LIMITS.words);
    return '<p class="team-pop-waits" role="status"><span class="status-dot status-dot--pending" aria-hidden="true"></span><span dir="auto">'
      + escapeHtml(jt('team.conv.panelWaits', 'Waiting for approval · {what}. Answer it above the message box.', { what: words })) + '</span></p>';
  }
  /** Row 249 D4: the panel's one line while Jenny's questions wait; the one card that answers them is in the conversation. */
  function asksHtml() {
    return '<p class="team-pop-waits" role="status"><span class="status-dot status-dot--pending" aria-hidden="true"></span><span dir="auto">'
      + escapeHtml(jt('team.conv.panelAsks', 'Waiting for an answer to Jenny\u2019s questions. Answer them in the conversation.')) + '</span></p>';
  }

  /** The notes on the panel's own rows (`rootNode`: its scroller), after each of its draws: the row of each call id in
   * `notes` gets its note as the last child of its header (a line of its own under the step: the panel is narrow, and
   * the panel's patcher drops a trailing child it did not draw without touching the rest); a note no longer wanted,
   * or changed, goes. */
  function applyNotes(rootNode, notes) {
    if (!rootNode || typeof rootNode.querySelectorAll !== 'function') return;
    const want = notes instanceof Map ? notes : new Map();
    for (const row of rootNode.querySelectorAll('.tool-call-row[data-tool-call-id]')) {
      const header = row.querySelector('.tool-call-row-header');
      const html = want.get(row.getAttribute('data-tool-call-id')) || '';
      const have = header ? header.querySelector(':scope > .tool-call-approval-note[data-team-note]') : null;
      if (!header || (!html && !have)) continue;
      const holder = rootNode.ownerDocument.createElement('template');
      holder.innerHTML = html;
      const note = holder.content.firstElementChild;
      if (note) note.setAttribute('data-team-note', '');
      if (have && note && have.isEqualNode(note)) continue;
      if (have) have.remove();
      if (note) header.append(note);
    }
  }

  return { stepMessages, localSteps, slipIndex, read, noteHtml, detailsHtml, watchHtml, workHtml, liveWorkLineHtml, liveLineHtml, waitsHtml, asksHtml, applyNotes };
});
