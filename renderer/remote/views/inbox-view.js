'use strict';

// The Needs you tray and the answers behind it (row 229, phone C5). A card names what is asked and shows the
// exact command, or the file and its +N −M, so the one-tap Deny and Allow once under it are never blind. A card
// with nothing to show opens its screen instead. An answer sends exactly the ids and the input digest the item
// carried; the server decides whether it still stands. The tray is a keyed list: a card is drawn again only when
// its item changed.
const {
  el, clear, button, rowButton, formatClock,
} = require('../remote-dom');
const { reconcileList } = require('../remote-list');
const { expand, collapse } = require('../remote-motion');
const { answerButtons, markAnswering, receiptFor } = require('./answer-card');

const INLINE_TOOLS = Object.freeze({ run_command: 'command', edit_file: 'edit', write_file: 'write' });
// A command longer than this is shown on its screen, not answered from the tray.
const INLINE_EXACT_MAX = 400;

// The exact text a command card is bound to, as the server sent it: one field alone, or each field
// on its own line with its name. Null when the item carries none.
function exactOf(item) {
  const exact = item.exact && typeof item.exact === 'object' && Array.isArray(item.exact.fields) ? item.exact : null;
  if (!exact) return null;
  const fields = exact.fields.filter((field) => field && typeof field.text === 'string');
  const text = fields.length === 1 ? fields[0].text : fields.map((field) => `${field.name}: ${field.text}`).join('\n');
  return {
    fields,
    text,
    complete: exact.complete === true && fields.length > 0,
    sensitive: exact.sensitive === true,
    hidden: exact.hidden && typeof exact.hidden === 'object' ? exact.hidden : null,
  };
}

function hiddenSummaryText(hidden, jt) {
  const base = jt('remote.pwa.diff.hidden', 'Contents hidden (sensitive file).');
  if (!hidden || typeof hidden !== 'object') return base;
  if (hidden.kind === 'edit' && Number.isSafeInteger(hidden.edits)) {
    return jt('remote.pwa.approval.hiddenEdit', 'Contents hidden (sensitive file): {edits} edits, +{added} −{removed}.', {
      edits: hidden.edits, added: Number.isSafeInteger(hidden.added_lines) ? hidden.added_lines : 0, removed: Number.isSafeInteger(hidden.removed_lines) ? hidden.removed_lines : 0,
    });
  }
  if (Number.isSafeInteger(hidden.lines)) {
    return jt('remote.pwa.approval.hiddenWrite', 'Contents hidden (sensitive file): {lines} lines.', { lines: hidden.lines });
  }
  return base;
}

function itemKey(item) {
  if (item.kind === 'team_approval') return `team:${item.team_id}:${item.session_id}`;
  if (item.kind === 'question') return `question:${item.question_ref}`;
  if (item.kind === 'parked') return `parked:${item.parked_id}`;
  return `approval:${item.approval_id}`;
}

function baseName(path) {
  const parts = String(path || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function toolWords(name) {
  return String(name || '').replace(/_/g, ' ').trim();
}

// What Jenny wants to do: the file when it is known, else the tool in words.
function toolTitle(toolName, file, jt) {
  const tool = INLINE_TOOLS[toolName];
  if (tool === 'command') return jt('remote.pwa.inbox.runCommand', 'Run a command');
  if (tool === 'edit') return file ? jt('remote.pwa.inbox.editFile', 'Edit {file}', { file }) : jt('remote.pwa.inbox.editAFile', 'Edit a file');
  if (tool === 'write') return file ? jt('remote.pwa.inbox.writeFile', 'Write {file}', { file }) : jt('remote.pwa.inbox.writeAFile', 'Write a file');
  return jt('remote.pwa.inbox.useTool', 'Use {tool}', { tool: toolWords(toolName) });
}

// What the item asks, one fact line, where it opens and whether a card may carry answer buttons.
function describeTeamItem(item, key, jt) {
  const count = Number.isSafeInteger(item.count) && item.count > 0 ? item.count : 1;
  const team = item.team_name || jt('remote.pwa.team.theTeam', 'Team');
  const title = item.title || '';
  return {
    key,
    route: 'team-room',
    // Where the item opens: the team room for that conversation. Its approvals are answered there, never from the tray.
    params: {
      kind: 'project', team_id: item.team_id, project_id: item.project_id, session_id: item.session_id, name: title,
    },
    what: title || jt('remote.pwa.team.untitled', 'Team chat'),
    fact: jt('remote.pwa.team.waitingIn', '{count} waiting · {team}', { count, team }),
    canAnswerInline: false,
  };
}

function describeItem(item, jt, { formatTime = formatClock } = {}) {
  if (item.kind === 'team_approval') return describeTeamItem(item, itemKey(item), jt);
  const chat = item.session_title || jt('remote.pwa.inbox.untitled', 'Untitled chat');
  const key = itemKey(item);
  if (item.kind === 'question') {
    return { key, route: 'question', what: jt('remote.pwa.inbox.question', 'Jenny has a question'), fact: chat, canAnswerInline: false };
  }
  if (item.kind === 'approval' && item.is_plan === true) {
    return { key, route: 'plan', what: jt('remote.pwa.inbox.plan', 'Review a plan'), fact: chat, canAnswerInline: false };
  }
  const parked = item.kind === 'parked';
  const diff = !parked && item.diff && typeof item.diff === 'object' ? item.diff : null;
  const exact = exactOf(item);
  const exactPath = exact?.fields.find((field) => field.name === 'file_path' || field.name === 'path')?.text || '';
  const file = diff ? baseName(diff.path_label) : (exact?.sensitive ? baseName(exactPath) : '');
  const detail = exact ? (exact.sensitive ? hiddenSummaryText(exact.hidden, jt) : exact.text)
    : (parked ? String(item.preview || '') : String(item.summary || ''));
  const tool = INLINE_TOOLS[item.tool_name] || '';
  const what = toolTitle(item.tool_name, file, jt);
  const parts = [chat];
  if (parked && Number.isSafeInteger(item.parked_at)) {
    parts.push(jt('remote.pwa.inbox.waitedSince', 'waited since {time}', { time: formatTime(item.parked_at) }));
  }
  if (diff && file) {
    parts.push(`${file} ${jt('remote.pwa.inbox.counts', '+{added} −{removed}', { added: diff.added, removed: diff.removed })}`);
  } else if (detail) {
    parts.push(detail);
  }
  return {
    key,
    route: 'approval',
    what,
    fact: parts.join(' · '),
    canAnswerInline: inlineAnswerable({ exact, tool, diff, file, detail }),
  };
}

// One tap is offered only over what the answer is bound to, shown whole: the full command, or a
// diff that was not cut. Anything else opens its screen.
function inlineAnswerable({ exact, tool, diff, file, detail }) {
  if (exact) return exact.complete && exact.text.length <= INLINE_EXACT_MAX;
  if (tool === 'command') return false;
  if (tool === 'edit' || tool === 'write') return Boolean(diff && file && diff.truncated !== true);
  return Boolean(detail);
}

// One part of a long card's whole text (Show all), over the same ids an answer sends.
function textRequest(item, part) {
  const { operation, params } = answerRequest(item, '');
  delete params.decision;
  return { operation: operation === 'parked.resolve' ? 'parked.text' : 'approval.text', params: { ...params, part } };
}

// The exact request an answer sends: the ids and the digest the item carried, unchanged.
function answerRequest(item, decision, guidance) {
  if (item.kind === 'parked') {
    const params = {
      parked_id: item.parked_id, call_id: item.call_id, input_digest: item.input_digest, decision,
    };
    if (guidance) params.guidance = guidance;
    return { operation: 'parked.resolve', params };
  }
  const params = {
    session_id: item.session_id,
    stream_id: item.stream_id,
    approval_id: item.approval_id,
    call_id: item.call_id,
    decision_revision: item.decision_revision,
    input_digest: item.input_digest,
    decision,
  };
  if (guidance) params.guidance = guidance;
  return { operation: 'approval.resolve', params };
}

function dropItem(state, item) {
  const key = itemKey(item);
  state.set({ inbox: state.get().inbox.filter((entry) => itemKey(entry) !== key) });
}

// Sends one answer. A stale answer (the PC or another phone answered first) removes the item and leaves the
// one-line note; any other refusal leaves the item where it is, with the server's reason.
async function sendAnswer({ state, transport }, item, request) {
  try {
    await transport.command(request.operation, request.params);
    dropItem(state, item);
    return { ok: true, reason: '' };
  } catch (error) {
    const reason = (error && error.reason) || 'not_reachable';
    if (reason === 'stale_approval') {
      state.set({ notice: 'answered' });
      dropItem(state, item);
      return { ok: false, stale: true, reason };
    }
    return { ok: false, stale: false, reason };
  }
}

function noticeText(kind, jt) {
  if (kind === 'answered') return jt('remote.pwa.inbox.answered', 'Answered on your PC.');
  if (kind === 'gone') return jt('remote.pwa.chats.gone', 'That chat is no longer available on this phone.');
  return '';
}

function refusalText(reason, jt) {
  if (reason === 'stale_approval') return noticeText('answered', jt);
  if (reason === 'desktop_only') return jt('remote.pwa.inbox.desktopOnly', 'This one can only be answered on your PC.');
  if (reason === 'check_needed') return jt('remote.pwa.full.cancelled', 'Not checked. Try again.');
  if (reason === 'network') return jt('remote.pwa.inbox.network', 'Could not reach your PC.');
  if (reason === 'rate_limited') return jt('remote.pwa.inbox.rateLimited', 'Too many requests. Wait a moment and try again.');
  if (reason === 'not_found') return jt('remote.pwa.inbox.notFound', 'That is no longer available.');
  return jt('remote.pwa.inbox.failed', 'That did not go through. Try again.');
}

// Which control this is, by what it stands for: a list drawn again has new nodes under the same names.
const FOCUS_ATTRS = Object.freeze(['data-session-id', 'data-action']);

function focusName(node) {
  const card = node.closest('[data-item-key]');
  return JSON.stringify([card ? card.getAttribute('data-item-key') : '', ...FOCUS_ATTRS.map((name) => node.getAttribute(name))]);
}

// Call before drawing a keyed list again; call the result afterwards to put focus back where it was.
function holdFocus(host) {
  const doc = host.ownerDocument;
  const active = doc.activeElement;
  if (!active || active === host || !host.contains(active)) return () => {};
  const name = focusName(active);
  return () => {
    if (doc.activeElement === active && !active.closest('[data-leaving]')) return;
    const next = [...host.querySelectorAll('button')].find((node) => !node.closest('[data-leaving]') && focusName(node) === name);
    if (next) next.focus({ preventScroll: true });
  };
}

function createInboxView({ state, transport, nav, jt }) {
  let container = null;
  let unsubscribe = null;
  let shownInbox = null;
  let shownNotice = null;
  let problem = '';
  let tray = null;
  let noticeNode = null;
  let drawn = false;
  // By item key: the decision on its way, and the decision that went through from this phone.
  const busy = new Map();
  const answered = new Map();

  async function answer(item, decision) {
    const key = itemKey(item);
    if (busy.has(key)) return;
    busy.set(key, decision);
    problem = '';
    render();
    // Noted as soon as the PC accepts it, which is before the item leaves the list and its card closes.
    const sender = {
      command: async (operation, params) => {
        const data = await transport.command(operation, params);
        answered.set(key, decision);
        return data;
      },
    };
    const outcome = await sendAnswer({ state, transport: sender }, item, answerRequest(item, decision));
    busy.delete(key);
    if (!outcome.ok && !outcome.stale) problem = refusalText(outcome.reason, jt);
    if (outcome.ok || outcome.stale) nav.refresh(['inbox', 'sessions']);
    if (container) render();
  }

  function card(doc, { item, info }) {
    const row = rowButton(doc, { title: info.what, fact: info.fact, tone: 'waiting' });
    row.addEventListener('click', () => nav.go(info.route, info.params || { key: info.key }));
    const parts = [row];
    if (info.canAnswerInline) {
      const why = item.can_allow === false ? jt('remote.pwa.inbox.allowOnPc', 'This one can only be allowed on your PC.') : '';
      parts.push(answerButtons(doc, jt, { why, onDecide: (decision) => { void answer(item, decision); } }));
      if (why) parts.push(el(doc, 'p', { className: 'rp-note rp-tray__why', data: { role: 'allow-on-pc' }, text: why }));
    }
    return el(doc, 'li', { data: { 'item-key': info.key } }, parts);
  }

  // A card answered from this phone says what was sent before it closes.
  function leaving(node, key) {
    const decision = answered.get(key);
    answered.delete(key);
    return receiptFor(node, decision, jt);
  }

  function trayParts(doc) {
    const list = el(doc, 'ul', { className: 'rp-list' });
    const node = el(doc, 'div', { className: 'rp-needs' }, [
      el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.inbox.heading', 'Needs you') }),
      el(doc, 'div', { className: 'rp-tray', data: { role: 'tray' } }, [list]),
    ]);
    return { node, list };
  }

  function showTray(items) {
    const doc = container.ownerDocument;
    const opening = !tray;
    if (opening) tray = trayParts(doc);
    const giveFocusBack = holdFocus(tray.node);
    reconcileList(tray.list, items.map((item) => ({ item, info: describeItem(item, jt) })), {
      key: (entry) => entry.info.key,
      // The whole item: whatever an answer would send has to be what the card was drawn from.
      signature: (entry) => JSON.stringify([entry.item, entry.info.what, entry.info.fact]),
      build: (entry) => card(doc, entry),
      onLeave: leaving,
    });
    for (const node of tray.list.children) markAnswering(node, busy.get(node.getAttribute('data-item-key')));
    if (opening) {
      container.insertBefore(tray.node, noticeNode);
      if (drawn) expand(tray.node);
    }
    giveFocusBack();
  }

  // The last card does not close by itself: the heading and the tray go with it, in one movement.
  function closeTray() {
    if (!tray) return;
    let delay = 0;
    for (const node of tray.list.children) {
      delay = Math.max(delay, leaving(node, node.getAttribute('data-item-key')).delay || 0);
    }
    collapse(tray.node, { delay });
    tray = null;
  }

  function showNotice(text) {
    if (!text) {
      if (noticeNode) noticeNode.remove();
      noticeNode = null;
      return;
    }
    if (!noticeNode) {
      noticeNode = el(container.ownerDocument, 'p', { className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' } });
      container.appendChild(noticeNode);
    }
    if (noticeNode.textContent !== text) noticeNode.textContent = text;
  }

  function render() {
    const { inbox, notice } = state.get();
    shownInbox = inbox;
    shownNotice = notice;
    if (inbox.length > 0) showTray(inbox); else closeTray();
    showNotice(problem || (notice === 'answered' ? noticeText('answered', jt) : ''));
    drawn = true;
  }

  function mount(host) {
    container = host;
    clear(host);
    tray = null;
    noticeNode = null;
    drawn = false;
    render();
    unsubscribe = state.subscribe((next) => {
      if (container && (next.inbox !== shownInbox || next.notice !== shownNotice)) render();
    });
  }

  function unmount() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    container = null;
  }

  return Object.freeze({ mount, unmount });
}

module.exports = {
  createInboxView, describeItem, exactOf, hiddenSummaryText, itemKey, answerRequest, textRequest, sendAnswer, noticeText, refusalText, toolWords, toolTitle, baseName, holdFocus,
};
