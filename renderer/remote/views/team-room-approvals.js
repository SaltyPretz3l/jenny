'use strict';

// What a team approval card says and when Allow once is offered (row 229, R4.2): the file when the row names one, else the
// tool in words; Allow once only over an exact text shown whole. The cards themselves are a keyed list, so a card is
// built again only when what it shows changes. "Deny and say why" asks for the words in a sheet first.
const { el, button, field, setText } = require('../remote-dom');
const { reconcileList } = require('../remote-list');
const { openSheet } = require('../remote-overlay');
const { statusLine } = require('../remote-places');
const { answerButtons, markAnswering, receiptFor } = require('./answer-card');
const { noticeText, toolTitle, baseName } = require('./inbox-view');
const { roomProblem } = require('./team-room-composer');

// The team host's own limit on the words that go with a Deny.
const GUIDANCE_MAX = 800;

// Commands and file changes are allowed from here only over their whole exact text.
const COMMAND_TOOLS = new Set(['run_command', 'run_temp_script', 'python_execute', 'monitor', 'terminal_run', 'edit_file', 'write_file']);

// The file is the path the row names.
function approvalTitle(row, jt) {
  const pathField = row.exact && Array.isArray(row.exact.fields) && row.exact.fields.find((item) => item.name === 'path');
  return toolTitle(row.tool_name, pathField ? baseName(pathField.text) : '', jt);
}

// Allow once is offered only over text shown whole; a command with no exact text is never allowed from here.
function allowBlocked(row) {
  if (row.exact) return row.exact.complete !== true;
  return COMMAND_TOOLS.has(row.tool_name);
}

function approvalCard(doc, row, jt, onDecide, onWhy) {
  const parts = [el(doc, 'p', { className: 'rp-what', text: approvalTitle(row, jt) })];
  if (row.exact && Array.isArray(row.exact.fields) && row.exact.fields.length) {
    for (const item of row.exact.fields) {
      if (row.exact.fields.length > 1) parts.push(el(doc, 'p', { className: 'rp-note', text: item.name }));
      parts.push(el(doc, 'pre', { className: 'rp-code rp-code--plain', text: item.text }));
    }
  } else if (row.summary) {
    parts.push(el(doc, 'p', { className: 'rp-why', text: row.summary }));
  }
  const member = row.asked_by || jt('remote.pwa.team.someone', 'someone');
  parts.push(el(doc, 'p', {
    className: 'rp-note',
    data: { role: 'asked-by' },
    // Under Second Eyes not any writer can answer, so the line says only who asked.
    text: row.second_eyes ? jt('remote.pwa.team.askedByOnly', 'Asked by {member}', { member }) : jt('remote.pwa.team.askedByAny', 'Asked by {member} · any writer can answer', { member }),
  }));
  if (row.second_eyes) {
    parts.push(el(doc, 'p', { className: 'rp-note', data: { role: 'second-eyes' }, text: jt('remote.pwa.team.secondEyes', 'A second person has to answer this one.') }));
  } else if (row.can_answer !== false) {
    const why = allowBlocked(row) ? jt('remote.pwa.team.allowOnPc', 'This one can only be allowed on your PC.') : '';
    const acts = answerButtons(doc, jt, { why, onDecide: (decision) => onDecide(row, decision) });
    const guided = button(doc, {
      id: 'deny-guided',
      label: jt('remote.pwa.approval.denyWhy', 'Deny and say why'),
      variant: 'ghost',
      size: 'sm',
      dataset: { decision: 'deny_guided', key: `deny-why:${row.approval_id}` },
    });
    guided.addEventListener('click', () => onWhy(row));
    acts.appendChild(guided);
    parts.push(acts);
  }
  return el(doc, 'div', { className: 'rp-tray rp-team__approval', data: { role: 'approval', 'approval-id': row.approval_id } }, parts);
}

// A new revision of an approval is a new question, with a card of its own.
const cardKey = (row) => `${row.approval_id}\n${row.decision_revision}`;

// createApprovalTray(doc, jt, { send, redraw, host }) returns { cards, note, render(rows), close() }.
// `send(row, decision, guidance)` asks the host; `redraw()` runs after its answer, so the owner draws the tray again in
// its place. `host()` is where the sheet for the words opens.
function createApprovalTray(doc, jt, { send, redraw, host }) {
  const cards = el(doc, 'div', { data: { role: 'approvals' } });
  const note = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'approval-note' }, attrs: { role: 'status' } });
  const flights = new Map(); // approval id -> the decision on its way
  const answered = new Map(); // card key -> the decision the host took from this phone
  let shown = [];
  let sheet = null;

  function paint() {
    for (const card of cards.children) markAnswering(card, flights.get(card.getAttribute('data-approval-id')));
  }

  // Answers null once the host took it, the words when it refused, and undefined for a second tap.
  async function decide(row, decision, guidance) {
    if (flights.has(row.approval_id)) return undefined;
    let problem = null;
    flights.set(row.approval_id, decision);
    note.textContent = '';
    paint();
    try {
      await send(row, decision, guidance);
      answered.set(cardKey(row), decision);
    } catch (error) {
      problem = error && error.reason === 'stale_approval' ? noticeText('answered', jt) : roomProblem(error, jt);
      note.textContent = problem;
    }
    flights.delete(row.approval_id);
    redraw();
    return problem;
  }

  function askWhy(row) {
    const label = jt('remote.pwa.approval.guidanceLabel', 'What should Jenny do instead?');
    const input = field(doc, {
      id: 'rp-team-guidance', ariaLabel: label, placeholder: label, multiline: true, rows: 3, maxLength: GUIDANCE_MAX,
    });
    const line = statusLine(doc);
    const cancel = button(doc, { id: 'cancel-sheet', label: jt('remote.pwa.approval.cancel', 'Cancel'), variant: 'ghost' });
    const deny = button(doc, { id: 'send-guidance', label: jt('remote.pwa.inbox.deny', 'Deny'), variant: 'primary' });
    const mine = openSheet(doc, host(), {
      title: jt('remote.pwa.approval.denyWhy', 'Deny and say why'),
      children: [el(doc, 'div', { className: 'rp-sheet__body' }, [input.root, line, el(doc, 'div', { className: 'rp-foot rp-foot--sheet' }, [cancel, deny])])],
    });
    sheet = mine;
    cancel.addEventListener('click', mine.close);
    deny.addEventListener('click', async () => {
      const text = input.control.value.trim();
      if (!text) return;
      setText(line, '');
      deny.setAttribute('aria-busy', 'true');
      const problem = await decide(row, 'deny_guided', text);
      if (problem === undefined) return;
      deny.removeAttribute('aria-busy');
      if (problem === null) mine.close(); else setText(line, problem);
    });
    input.control.focus();
  }

  // A card whose answer is on its way stays until the host has said what became of it, even when a read in between
  // no longer lists it: only then is it known whether this phone answered it.
  function withFlights(rows) {
    const next = rows.filter((row) => !answered.has(cardKey(row)));
    shown.forEach((row, index) => {
      if (flights.has(row.approval_id) && !next.some((item) => item.approval_id === row.approval_id)) next.splice(index, 0, row);
    });
    shown = next;
    return next;
  }

  function render(rows) {
    reconcileList(cards, withFlights(rows), {
      key: cardKey,
      signature: (row) => JSON.stringify(row),
      build: (row) => approvalCard(doc, row, jt, (item, decision) => { void decide(item, decision); }, askWhy),
      onLeave: (card, key) => receiptFor(card, answered.get(key), jt),
    });
    paint();
  }

  return Object.freeze({ cards, note, render, close: () => { if (sheet) sheet.close(); } });
}

module.exports = { createApprovalTray };
