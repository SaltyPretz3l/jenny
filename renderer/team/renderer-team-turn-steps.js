/* Team tab: Jenny's work in her own turn (row 221, owner pick D2 C). One heading for the work ("Edited 5 files +105 −0",
 * Local Chat's own words for a run of steps), a quiet "Details" button that opens the work panel
 * (renderer-team-turn-pop.js) beside the chat, one quiet line per step under the heading, and one live line while the
 * turn runs. A line never opens in place: a click on it opens the panel at that step.
 *
 * The lines are other machines' output (a node's, a model's). They are not built here from that text: `read` runs the
 * turn's tool messages, already through the panel's whitelist (renderer-team-turn-adapter.js `toLocalMessages`),
 * through the panel's own body builder (`turnBodyHtml`: the local chat's row chain, then the panel's affordance sweep),
 * and keeps of each swept row only its header: the verb, the file's name as plain text, the words, the counts and the
 * status. No body, no caret, no link, no attribute of the row's toggle. A row's lazy details are dropped at once (a
 * line has nothing to open), so the local chat's bounded store of them is not spent on rows that never open.
 *
 * An answered approval is a note on its step (`noteHtml`: Local Chat's `.tool-call-approval-note`, with who and when),
 * in the turn's lines (`workHtml`) and on the panel's rows (`applyNotes`). Pure markup builders apart from `read`,
 * which needs a document; no conversation state lives here (which turn is open, the panel): the controller owns it. */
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
  const receipts = () => load('rendererApprovalReceipts', '../chat/renderer-approval-receipts');

  const str = (v) => (typeof v === 'string' ? v : '');
  const cut = (text, max) => (text.length <= max ? text : Array.from(text).slice(0, max).join(''));
  const STEP_KINDS = new Set(['tool_use', 'tool_result']);
  const KEY_SUFFIX = '|steps'; // the lines' own row keys: never the panel's, whose rows do open
  const NOTE = '<!--note-->';
  const ANSWERED = 'data-team-answered';
  const LIMITS = Object.freeze({ rows: 200, path: 255, words: 240 });
  const CHEVRON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"/></svg>';
  const STOP_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1"/></svg>';
  const DOTS = Object.freeze({ live: 'active', asks: 'pending', failed: 'error' });
  const EMPTY = Object.freeze({ count: 0, sentence: '', lines: null, failed: 0, notRun: null, rows: Object.freeze([]) });

  /** The tool messages among a turn's local-shape messages (the adapter's): what `read` draws. */
  const stepMessages = (messages) => (Array.isArray(messages) ? messages : []).filter((m) => m && STEP_KINDS.has(m.kind));

  // "+12" or "−3" (U+2212) as a count, or null.
  function countOf(node) {
    const digits = node ? str(node.textContent).replace(/\D/g, '') : '';
    return digits && digits.length <= 9 ? Number(digits) : null;
  }
  function linesOf(row) {
    const additions = countOf(row.querySelector('.tool-call-line-add'));
    const deletions = countOf(row.querySelector('.tool-call-line-remove'));
    return additions === null || deletions === null ? null : { additions, deletions };
  }

  // Row 145 C8: what a finished command's step says besides the command: its box (a copy nothing was kept of) or the files it
  // changed in the project. `facts`: call id -> the result's closed metadata. No workspace known: the command alone.
  function commandWords(words, meta) {
    const base = words.replace(/\s*\(exit -?\d+\)$/, '');
    if (meta.workspace === 'disposable_copy') return jt('team.conv.stepRunCopy', '{words} · isolated copy, nothing kept', { words: base });
    if (meta.workspace !== 'synced' || !Number.isSafeInteger(meta.changed_files)) return base;
    return meta.changed_files === 0 ? jt('team.conv.stepRunSyncedNone', '{words} · changed no files', { words: base })
      : jtn('team.conv.stepRunSynced', meta.changed_files, { words: base }, '{words} · changed {count} file', '{words} · changed {count} files');
  }
  // The closed metadata of each finished command in the turn's local-shape messages (renderer-team-turn-adapter.js `commandMetadata`).
  function commandFacts(list) {
    const facts = new Map();
    for (const m of list) {
      const r = m && m.tool_result;
      if (r && r.tool_name === 'run_command' && r.metadata && r.call_id) facts.set(r.call_id, r.metadata);
    }
    return facts;
  }

  // One swept row as a line: { id, html } with the note's place marked, and the run member the heading counts.
  function lineOf(row, doc, names, facts) {
    const header = row.querySelector('.tool-call-row-header');
    const toggle = header ? header.querySelector('.tool-call-row-toggle') : null;
    if (!toggle) return null;
    const id = cut(str(row.getAttribute('data-tool-call-id')), 200);
    const status = cut(str(row.getAttribute('data-tool-status')), 40);
    const isError = row.getAttribute('data-is-error') === 'true';
    const inner = toggle.cloneNode(true);
    inner.querySelectorAll('.tool-call-disclosure').forEach((node) => node.remove());
    // The file's name: what the sweep left beside the toggle, as text.
    const path = cut(Array.from(header.children).filter((el) => el !== toggle).map((el) => str(el.textContent).trim()).filter(Boolean).join(' '), LIMITS.path);
    const verb = inner.querySelector('.tool-call-name');
    if (path && verb) { // "Write Cargo.toml": the name follows the verb (row 221 D3 A)
      const span = doc.createElement('span');
      span.className = 'team-step__path';
      span.setAttribute('dir', 'auto');
      span.textContent = path;
      verb.after(span);
    }
    const cluster = inner.querySelector('.tool-call-status-cluster');
    const mark = doc.createComment('note');
    if (cluster) cluster.prepend(mark); else inner.append(mark);
    const meta = facts.get(id);
    const said = meta ? inner.querySelector('.tool-call-row-summary') : null;
    if (said) said.textContent = commandWords(str(said.textContent), meta);
    const name = cut(str((inner.querySelector('.tool-call-name') || {}).textContent).trim(), 80);
    const api = tools();
    const tool = names.get(id) || name;
    const lines = api && typeof api.toolRunMemberLines === 'function' ? api.toolRunMemberLines(tool, status, isError, linesOf(row)) : null;
    return { id, inner: inner.innerHTML, className: str(row.getAttribute('class')), status, isError,
      member: { tool, toolLabel: name, label: path ? name + ' ' + path : name, status, isError, lines } };
  }

  /** A turn's steps, read once per change: { count, sentence, lines ({ additions, deletions } | null), failed, notRun,
   * rows: [{ id, inner, className, status, isError }] }. `messages`: the turn's local-shape tool messages
   * (`stepMessages`); `live`: the turn is running. Without a document, or with nothing the chain could draw, no rows. */
  function read({ messages, doc, sessionKey, turnId, live = false } = {}) {
    const list = stepMessages(messages);
    if (!list.length || !doc || typeof doc.createElement !== 'function' || !turnPop) return EMPTY;
    let found;
    try {
      const holder = doc.createElement('template');
      holder.innerHTML = turnPop.turnBodyHtml({ messages: list, doc, sessionKey: str(sessionKey) + KEY_SUFFIX, turnId, live, skipLazyDetailRegistration: true });
      const names = new Map(list.filter((m) => m.tool_call).map((m) => [str(m.tool_call.call_id), str(m.tool_call.tool_name)]));
      const facts = commandFacts(list);
      found = Array.from(holder.content.querySelectorAll('.tool-call-row')).slice(0, LIMITS.rows).map((row) => lineOf(row, doc, names, facts)).filter(Boolean);
    } catch (_error) { found = []; }
    if (!found.length) return EMPTY;
    const api = tools();
    const sum = api && typeof api.summarizeToolRun === 'function' ? api.summarizeToolRun(found.map((line) => line.member), 'ledger') : null;
    const sentence = sum ? str(sum.sentence) || (sum.live ? str(sum.liveLabel) : '') : '';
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

  // The heading's counts: lines changed, steps that failed or did not run (Local Chat's words), and folded, the approvals.
  function countsText(model, approved, open) {
    const parts = [];
    if (model.lines && model.lines.additions + model.lines.deletions > 0) parts.push('+' + model.lines.additions + ' −' + model.lines.deletions);
    if (model.failed > 0) parts.push(jt('chat.toolRun.failed', '{count} failed', { count: model.failed }));
    const n = model.notRun || {};
    if (n.denied > 0) parts.push(jt('chat.toolRun.denied', '{count} denied', { count: n.denied }));
    if (n.blocked > 0) parts.push(jt('chat.toolRun.blocked', '{count} blocked', { count: n.blocked }));
    if (n.stopped > 0) parts.push(jt('chat.toolRun.stopped', '{count} stopped', { count: n.stopped }));
    if (n.timedOut > 0) parts.push(jt('chat.toolRun.timedOut', '{count} timed out', { count: n.timedOut }));
    const text = parts.join(' ');
    return !open && approved > 0 ? (text + ' ' + jt('team.conv.stepsApproved', '· {count} approved', { count: approved })).trim() : text;
  }

  /** "Details" ("Hide details" while this turn's panel is open): opens the work panel beside the chat. */
  function detailsHtml({ turnId = '', pane = false, popId = 'teamTurnPop' } = {}) {
    return actionButton({ plain: true, className: 'team-steps__more', ariaExpanded: Boolean(pane), ariaControls: str(popId),
      label: pane ? jt('team.conv.stepsDetailsHide', 'Hide details') : jt('team.conv.stepsDetails', 'Details'),
      title: jt('team.turn.chipTitle', 'Show what Jenny thought and did in this turn'), dataset: { 'project-action': 'turn-open', 'turn-id': str(turnId) } });
  }

  /** The heading button of a turn with steps: { html, body }. `open`: the lines show; `notes`: Map(call id -> note
   * markup, trusted: `noteHtml`); `bodyId`: the lines' element id; `keep`: a token that changes when the lines do, so a
   * patch of the row leaves them alone while it stays (the channel's `sync`). `model` is `read`'s. */
  function workHtml(model, { turnId = '', open = false, notes = null, bodyId = '', keep = '' } = {}) {
    if (!model || !model.count) return { html: '', body: '' };
    const approved = notes ? model.rows.filter((row) => { const note = notes.get(row.id) || ''; return /data-approval-decision="allowed"/.test(note) && !note.includes(ANSWERED); }).length : 0;
    const counts = countsText(model, approved, open);
    const html = actionButton({ plain: true, className: 'team-steps__head', ariaExpanded: Boolean(open), ariaControls: str(bodyId),
      title: open ? jt('team.conv.stepsHide', 'Hide the steps') : jt('team.conv.stepsShow', 'Show the steps'), dataset: { 'project-action': 'steps-toggle', 'turn-id': str(turnId) },
      trustedHtml: '<span dir="auto">' + escapeHtml(model.sentence) + '</span>' + (counts ? '<span class="team-steps__counts">' + escapeHtml(counts) + '</span>' : '') + CHEVRON });
    const rows = !open ? '' : model.rows.map((row) => '<div class="chat-row" data-row-kind="tool_call"><div class="' + escapeHtml(row.className) + ' team-step" data-tool-status="'
      + escapeHtml(row.status) + '"' + (row.isError ? ' data-is-error="true"' : '') + '><div class="tool-call-row-header">'
      + actionButton({ plain: true, className: 'tool-call-row-toggle', title: jt('team.turn.chipTitle', 'Show what Jenny thought and did in this turn'),
        dataset: { 'project-action': 'turn-step', 'turn-id': str(turnId), 'step-id': row.id }, trustedHtml: row.inner.replace(NOTE, () => (notes && notes.get(row.id)) || '') }) // a function: a name may hold "$"
      + '</div></div></div>').join('');
    // The lines keep Local Chat's row look: its timeline and row-list classes, nothing of its article shell.
    const body = '<div class="team-steps__body"' + (bodyId ? ' id="' + escapeHtml(bodyId) + '"' : '') + (keep ? ' data-keep="' + escapeHtml(String(keep)) + '"' : '') + (open ? '' : ' hidden') + '>'
      + (rows ? '<div class="chat-timeline" data-transcript-view="everything"><div class="turn-row-list">' + rows + '</div></div>' : '') + '</div>';
    return { html, body };
  }

  /** The one steady line of a turn that runs, waits, failed or was stopped: its dot, its words (`chipState`'s, row 171),
   * the clock, and Stop for whoever may stop it. Not a live region: its clock ticks each second, and the conversation's
   * announcer says a change of state once. `tail`: trusted markup. Row 145 C6: `command`: a command runs, so Stop says what
   * it ends; `out`: the newest line of its output, one quiet line under this one (text, escaped here). */
  function liveLineHtml({ state = 'live', label = '', elapsed = '', canStop = false, tail = '', command = false, out = '' } = {}) {
    const stopLabel = jt('team.conv.stopTitle', 'Stop this turn');
    const stopTitle = command ? jt('team.conv.stopCommandTitle', 'Stop this turn. The command is ended and its box is cleaned up.') : stopLabel;
    const stop = canStop ? actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: stopLabel, title: stopTitle, dataset: { 'project-action': 'stop' }, trustedHtml: STOP_ICON }) : '';
    const time = cut(str(elapsed), 16);
    return '<div class="team-live-line" data-state="' + escapeHtml(cut(str(state), 16)) + '">'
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

  return { stepMessages, read, noteHtml, detailsHtml, workHtml, liveLineHtml, waitsHtml, applyNotes };
});
