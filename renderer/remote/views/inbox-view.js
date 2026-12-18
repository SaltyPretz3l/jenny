'use strict';

// The Needs you tray and the answers behind it (row 229, phone C5). A card names what is asked and shows the
// exact command, or the file and its +N −M, so the one-tap Deny and Allow once under it are never blind. A card
// with nothing to show opens its screen instead. An answer sends exactly the ids and the input digest the item
// carried; the server decides whether it still stands.
const {
  el, clear, button, rowButton, formatClock,
} = require('../remote-dom');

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
  let what;
  if (tool === 'command') what = jt('remote.pwa.inbox.runCommand', 'Run a command');
  else if (tool === 'edit') what = file ? jt('remote.pwa.inbox.editFile', 'Edit {file}', { file }) : jt('remote.pwa.inbox.editAFile', 'Edit a file');
  else if (tool === 'write') what = file ? jt('remote.pwa.inbox.writeFile', 'Write {file}', { file }) : jt('remote.pwa.inbox.writeAFile', 'Write a file');
  else what = jt('remote.pwa.inbox.useTool', 'Use {tool}', { tool: toolWords(item.tool_name) });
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
  if (reason === 'network') return jt('remote.pwa.inbox.network', 'Could not reach your PC.');
  if (reason === 'rate_limited') return jt('remote.pwa.inbox.rateLimited', 'Too many requests. Wait a moment and try again.');
  if (reason === 'not_found') return jt('remote.pwa.inbox.notFound', 'That is no longer available.');
  return jt('remote.pwa.inbox.failed', 'That did not go through. Try again.');
}

function createInboxView({ state, transport, nav, jt }) {
  let container = null;
  let unsubscribe = null;
  let shownInbox = null;
  let shownNotice = null;
  let problem = '';
  const busy = new Set();

  async function answer(item, decision) {
    const key = itemKey(item);
    if (busy.has(key)) return;
    busy.add(key);
    problem = '';
    render();
    const outcome = await sendAnswer({ state, transport }, item, answerRequest(item, decision));
    busy.delete(key);
    if (!outcome.ok && !outcome.stale) problem = refusalText(outcome.reason, jt);
    if (outcome.ok || outcome.stale) nav.refresh(['inbox', 'sessions']);
    if (container) render();
  }

  function card(doc, item) {
    const info = describeItem(item, jt);
    const working = busy.has(info.key);
    const row = rowButton(doc, { title: info.what, fact: info.fact, tone: 'waiting' });
    row.addEventListener('click', () => nav.go(info.route, info.params || { key: info.key }));
    const parts = [row];
    if (info.canAnswerInline) {
      const deny = button(doc, { id: 'deny', label: jt('remote.pwa.inbox.deny', 'Deny'), size: 'sm', disabled: working });
      const allow = button(doc, {
        id: 'allow-once',
        label: jt('remote.pwa.inbox.allowOnce', 'Allow once'),
        variant: 'primary',
        size: 'sm',
        disabled: working || item.can_allow === false,
        ariaDescription: item.can_allow === false ? jt('remote.pwa.inbox.allowOnPc', 'This one can only be allowed on your PC.') : '',
      });
      deny.addEventListener('click', () => { void answer(item, 'deny'); });
      allow.addEventListener('click', () => { void answer(item, 'approve_once'); });
      parts.push(el(doc, 'div', { className: 'rp-tray__acts' }, [deny, allow]));
      if (item.can_allow === false) {
        parts.push(el(doc, 'p', {
          className: 'rp-note rp-tray__why',
          data: { role: 'allow-on-pc' },
          text: jt('remote.pwa.inbox.allowOnPc', 'This one can only be allowed on your PC.'),
        }));
      }
    }
    return el(doc, 'li', { data: { 'item-key': info.key } }, parts);
  }

  function render() {
    const doc = container.ownerDocument;
    const { inbox, notice } = state.get();
    shownInbox = inbox;
    shownNotice = notice;
    clear(container);
    if (inbox.length > 0) {
      container.appendChild(el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.inbox.heading', 'Needs you') }));
      container.appendChild(el(doc, 'div', { className: 'rp-tray', data: { role: 'tray' } }, [
        el(doc, 'ul', { className: 'rp-list' }, inbox.map((item) => card(doc, item))),
      ]));
    }
    const text = problem || (notice === 'answered' ? noticeText('answered', jt) : '');
    if (text) container.appendChild(el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' }, text }));
  }

  function mount(host) {
    container = host;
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
  createInboxView, describeItem, exactOf, hiddenSummaryText, itemKey, answerRequest, sendAnswer, noticeText, refusalText, toolWords,
};
