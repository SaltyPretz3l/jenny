'use strict';

// The conversation of the phone's chat room (row 229, v1.1): keyed messages that keep their nodes, the work slot under
// them, and the place the reader is scrolled to. A message that arrives after the first load rises in; the ones already
// there, an earlier page and the reply that takes the live one's place do not move. A chat with nothing in it greets.
const { el, clear, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { renderMarkdown, copyText, flashCopied } = require('../remote-markdown');
const { enter } = require('../remote-motion');
const { reconcileList } = require('../remote-list');
const { jennyPicture } = require('../remote-sprite');
const { skeleton } = require('../remote-skeleton');
const { createJumpPill, nearBottom } = require('./jump-pill');
const { renderNextStepCard, renderProposalPreview, renderAttachments } = require('./chat-cards');

function messageSignature(row, isLatestAssistant, running, actionable) {
  const attachKey = (row.attachments || []).map((a) => `${a.kind}:${a.attachment_id || a.name}`).join(',');
  return `${row.role}|${row.text}|${row.thinking || ''}|${attachKey}|${row.truncated ? 1 : 0}|${isLatestAssistant && !running ? 1 : 0}|${actionable ? 1 : 0}`;
}

function copyReply(doc, text, jt) {
  const label = el(doc, 'span', { text: jt('remote.pwa.chat.copyReply', 'Copy reply') });
  const control = button(doc, {
    id: 'copy-reply',
    plain: true,
    className: 'rp-quietbtn',
    ariaLabel: jt('remote.pwa.chat.copyReply', 'Copy reply'),
    children: [icon(doc, 'copy'), label],
  });
  control.addEventListener('click', () => {
    void copyText(doc, text).then((ok) => {
      if (ok) flashCopied(doc, control, label, { done: jt('remote.pwa.md.copied', 'Copied'), idle: jt('remote.pwa.chat.copyReply', 'Copy reply') });
    });
  });
  return el(doc, 'div', { className: 'rp-msg-acts' }, [control]);
}

function buildMessageFragment(doc, row, {
  isLatestAssistant, running, sessionId, assetUrl, jt, workLine, onOpenImage, menu,
}) {
  const parts = [];
  if (row.role === 'assistant' && row.thinking) {
    parts.push(workLine(`think:${row.message_id}`, { steps: [], current: '', thinking: row.thinking }));
  }
  if (row.role === 'user') {
    if (row.text) {
      const bubble = el(doc, 'p', { className: 'rp-msg rp-msg--you', data: { role: 'msg', from: 'you' }, text: row.text });
      if (menu) menu.hold(bubble, row);
      parts.push(bubble);
    }
  } else if (row.role === 'assistant') {
    if (row.text) {
      const body = el(doc, 'div', { className: 'rp-msg rp-md', data: { role: 'msg', from: 'jenny' } });
      body.appendChild(renderMarkdown(doc, row.text, { jt }));
      parts.push(body);
      if (isLatestAssistant && !running) {
        const acts = copyReply(doc, row.text, jt);
        if (menu) acts.appendChild(menu.more(row));
        parts.push(acts);
      } else if (menu) {
        parts.push(el(doc, 'div', { className: 'rp-msg-acts' }, [menu.options(row)]));
      }
    }
  } else {
    parts.push(el(doc, 'p', { className: 'rp-note', data: { role: 'msg', from: 'note' }, text: row.text }));
  }
  if (row.attachments && row.attachments.length) {
    parts.push(...renderAttachments(doc, row.attachments, {
      sessionId, role: row.role, jt, assetUrl, onOpenImage,
    }));
  }
  if (row.truncated) parts.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.chat.cut', 'The rest of this message is not shown.') }));
  return el(doc, 'div', { data: { 'msg-id': row.message_id } }, parts);
}

// The small mark of a bookmarked message. Put in and taken out in place, so the row keeps its node and its focus.
function syncMark(doc, node, row, marked, jt) {
  const mark = [...node.children].find((child) => child.getAttribute('data-role') === 'bookmarked');
  if (!marked) mark?.remove();
  else if (!mark) {
    node.prepend(el(doc, 'p', { className: 'rp-marked', data: { role: 'bookmarked', from: row.role } }, [
      icon(doc, 'ribbon', 'rp-ico--sm'), el(doc, 'span', { className: 'rp-sr', text: jt('remote.pwa.bookmarks.marked', 'Bookmarked') }),
    ]));
  }
}

// Next-step cards keep their node; only whether their buttons can be pressed changes in place.
function createNextSteps(doc, { jt, onPick }) {
  const made = new Map();

  return function node(step, { disabled, picked }) {
    const signature = JSON.stringify([step, picked]);
    let entry = made.get(step.call_id);
    const fresh = !entry;
    if (!entry || entry.signature !== signature) {
      entry = {
        signature,
        node: renderNextStepCard(doc, step, { jt, pickedOverride: picked, onPick: (action) => onPick(step.call_id, action) }),
      };
      made.set(step.call_id, entry);
    }
    for (const control of entry.node.querySelectorAll('.rp-nsbtn')) control.disabled = disabled;
    return { node: entry.node, fresh };
  };
}

function proposalId(proposal) {
  return `${proposal.kind}|${proposal.title}|${proposal.detail}`;
}

function createProposalList(doc, host, jt) {
  const seen = new Set();

  return function render(proposals, arrives) {
    const fresh = [];
    reconcileList(host, proposals.filter((proposal) => proposal.decision_state === 'pending'), {
      key: proposalId,
      signature: (proposal) => JSON.stringify(proposal),
      build: (proposal) => {
        const node = renderProposalPreview(doc, proposal, jt);
        if (arrives && !seen.has(proposalId(proposal))) fresh.push(node);
        seen.add(proposalId(proposal));
        return node;
      },
      motion: false,
    });
    for (const node of fresh) enter(node, 'rise');
  };
}

// Puts the desired nodes in place without touching the ones already there (no lost selection, no flash).
function placeNodes(host, desired) {
  for (let i = 0; i < desired.length; i += 1) {
    const current = host.childNodes[i];
    if (current !== desired[i]) host.insertBefore(desired[i], current || null);
  }
  while (host.childNodes.length > desired.length) host.lastChild.remove();
}

function createMessageList(doc, {
  nodes, jt, sessionId, assetUrl, lines, picked, onPickNextStep, onOpenImage, onLoadEarlier, menu,
}) {
  const cache = new Map();
  const seen = new Set();
  const nextStep = createNextSteps(doc, { jt, onPick: onPickNextStep });
  const renderProposals = createProposalList(doc, nodes.proposals, jt);
  const earlier = button(doc, { id: 'earlier', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.earlier', 'Earlier messages') });
  earlier.addEventListener('click', onLoadEarlier);
  let primed = false;

  function setLoadingEarlier(on) {
    if (on) earlier.setAttribute('aria-busy', 'true'); else earlier.removeAttribute('aria-busy');
  }

  function messageNode(row, isLatest, { running, full, bookmarked }) {
    // A row the person may act on, on a phone with Full control.
    const actionable = full === true && row.plain === true;
    const signature = messageSignature(row, isLatest, running, actionable);
    let cached = cache.get(row.message_id);
    if (!cached || cached.signature !== signature) {
      cached = {
        signature,
        node: buildMessageFragment(doc, row, {
          isLatestAssistant: isLatest,
          running,
          sessionId,
          assetUrl,
          jt,
          workLine: lines.line,
          onOpenImage,
          menu: actionable ? menu : null,
        }),
      };
      cache.set(row.message_id, cached);
    }
    syncMark(doc, cached.node, row, bookmarked.has(row.message_id), jt);
    return cached.node;
  }

  // The rows as nodes: tool calls fold into one work line per turn, and a next step sits at the end of its turn.
  function collect(messages, view) {
    const { running, paused, sending, connected } = view;
    let lastUser = -1;
    let lastAssistantId = '';
    messages.forEach((row, index) => {
      if (row.role === 'user') lastUser = index;
      if (row.role === 'assistant' && row.text) lastAssistantId = row.message_id;
    });
    const desired = [];
    const rows = [];
    const cards = [];
    let group = [];
    let steps = [];
    const flushTools = () => {
      if (group.length) desired.push(lines.line(group[0].call_id, { steps: group, current: '' }));
      group = [];
    };
    const flushNextSteps = () => {
      for (const step of steps) {
        const card = nextStep(step, { disabled: sending || !connected || running, picked: picked.get(step.call_id) || '' });
        desired.push(card.node);
        if (card.fresh) cards.push(card.node);
      }
      steps = [];
    };

    messages.forEach((row, index) => {
      if (row.role === 'user') { flushTools(); flushNextSteps(); }
      if (row.tool_calls) {
        if (row.next_step) steps.push(row.next_step);
        const visible = row.next_step ? row.tool_calls.filter((call) => call.tool_name !== 'suggest_next_step') : row.tool_calls;
        if (visible.length && !((running || paused) && index > lastUser)) group.push(...visible);
        return;
      }
      flushTools();
      const node = messageNode(row, row.message_id === lastAssistantId, view);
      desired.push(node);
      rows.push({ row, node });
      if (row.next_step) steps.push(row.next_step);
    });
    flushTools();
    flushNextSteps();
    return { desired, rows, cards };
  }

  // `quiet` draws an earlier page: nothing in it arrives. `taken` are rows that replaced a bubble already on screen,
  // and `hadLive` says Jenny's reply was on screen as it streamed.
  function render(view) {
    const {
      messages, proposals, hasMore, loaded, quiet = false, taken, hadLive = false,
    } = view;
    const arrives = primed && !quiet;
    if (!hasMore) earlier.remove(); else if (!earlier.isConnected) nodes.earlier.appendChild(earlier);

    const { desired, rows, cards } = collect(messages, view);
    const rising = arrives ? cards : [];
    for (const { row, node } of rows) {
      const replaced = taken.has(row.message_id) || (hadLive && row.role === 'assistant');
      if (arrives && !replaced && !seen.has(row.message_id)) rising.push(node);
      seen.add(row.message_id);
    }
    const shown = new Set(rows.map(({ row }) => row.message_id));
    for (const id of [...cache.keys()]) if (!shown.has(id)) cache.delete(id);

    placeNodes(nodes.list, desired);
    for (const node of rising) enter(node, 'rise');
    renderProposals(loaded ? proposals : [], arrives);
    if (loaded && !primed) {
      primed = true;
      enter(nodes.list, 'fade');
    }
    lines.prune();
  }

  return Object.freeze({ render, setLoadingEarlier });
}

// The rows after the last thing the person said.
function lastTurn(messages) {
  let from = 0;
  messages.forEach((row, index) => { if (row.role === 'user') from = index + 1; });
  return messages.slice(from);
}

function collectTurnSteps(messages, liveSteps) {
  const base = new Map();
  for (const row of lastTurn(messages)) for (const call of row.tool_calls || []) base.set(call.call_id, call);
  for (const [id, over] of liveSteps) base.set(id, { ...(base.get(id) || {}), ...over });
  return [...base.values()];
}

// The last turn as the conversation holds it, for the activity sheet that is open when the turn ends.
function finishedTurn(messages) {
  return {
    steps: collectTurnSteps(messages, new Map()).filter((step) => step.tool_name !== 'suggest_next_step'),
    thinking: lastTurn(messages).map((row) => row.thinking).filter(Boolean).join('\n\n'),
  };
}

function greeting(hour, jt) {
  if (hour >= 5 && hour < 12) return jt('remote.pwa.chat.goodMorning', 'Good morning');
  if (hour >= 12 && hour < 18) return jt('remote.pwa.chat.goodAfternoon', 'Good afternoon');
  return jt('remote.pwa.chat.goodEvening', 'Good evening');
}

// The greeting of a chat with nothing in it yet (row 277), by the phone's own clock.
function createHello(doc, host, jt) {
  let node = null;
  return function show(shown) {
    if (!shown) {
      node?.remove();
      node = null;
    } else if (!node) {
      node = el(doc, 'div', { className: 'rp-hello', data: { role: 'hello' } }, [
        jennyPicture(doc, 'big'),
        el(doc, 'h2', { text: greeting(new Date().getHours(), jt) }),
        el(doc, 'p', { text: jt('remote.pwa.chat.helloAsk', 'What should we work on?') }),
      ]);
      host.appendChild(node);
    }
  };
}

// Under the messages: the shape of a chat while it loads, a failure with Try again, or the live work line.
function createWorkSlot(doc, host, { jt, lines, onRetry }) {
  let showing = '';

  function renderLoad(failed) {
    const kind = failed ? 'failed' : 'loading';
    if (showing === kind) return;
    showing = kind;
    clear(host);
    if (!failed) {
      host.appendChild(skeleton(doc, 'chat', jt('remote.pwa.chat.loading', 'Loading…')));
      return;
    }
    host.appendChild(el(doc, 'p', { className: 'rp-note', data: { role: 'status' }, text: jt('remote.pwa.chat.loadFailed', 'Could not load this chat.') }));
    const retry = button(doc, { id: 'retry', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.retry', 'Try again') });
    retry.addEventListener('click', onRetry);
    host.appendChild(retry);
  }

  // `line` is the model of the live work line, or null when no turn is running.
  function render({ loaded, failed, line }) {
    if (!loaded) { renderLoad(failed); return; }
    if (showing) { showing = ''; clear(host); }
    if (!line) {
      clear(host);
      lines.drop('live');
      return;
    }
    const node = lines.line('live', line);
    if (node.parentNode !== host) { clear(host); host.appendChild(node); }
  }

  return Object.freeze({ render });
}

// The place the reader has: at the bottom the newest line stays in view through every change of height, and further up
// nothing moves. It owns the "Latest" pill.
function createScrollKeeper(doc, { jt, body, watched }) {
  let pinned = true;
  let lastTop = 0;
  const jump = createJumpPill(doc, jt, body, () => { pinned = true; });

  function stick() {
    if (pinned) body.scrollTop = body.scrollHeight;
    lastTop = body.scrollTop;
    jump.sync();
  }

  body.addEventListener('scroll', () => {
    // Content growing under a pinned reader is not the reader leaving: only a move up is.
    pinned = nearBottom(body) || (pinned && body.scrollTop >= lastTop);
    lastTop = body.scrollTop;
    jump.sync();
  });

  const Observer = doc.defaultView && doc.defaultView.ResizeObserver;
  let observer = null;
  if (typeof Observer === 'function') {
    observer = new Observer(() => stick());
    for (const node of [body, ...watched]) observer.observe(node);
  }

  // The on-screen keyboard changes the height too.
  const viewport = doc.defaultView && doc.defaultView.visualViewport;
  viewport?.addEventListener?.('resize', stick);

  // Runs a change that may move things, leaving the reader where they were.
  function hold(change) {
    const top = body.scrollTop;
    change();
    if (pinned) stick(); else body.scrollTop = top;
  }

  // Runs a change that adds content above, keeping `anchor` where it is on screen.
  function holdAt(anchor, change) {
    const was = anchor ? anchor.getBoundingClientRect().top : 0;
    change();
    if (anchor && anchor.isConnected) body.scrollTop += anchor.getBoundingClientRect().top - was;
    lastTop = body.scrollTop;
    jump.sync();
  }

  // Someone reading inside the live reply stays on the same line when the finished one takes its place. Call before
  // redrawing; call what it returns after.
  function holdReply({ list, liveWrap }) {
    const reply = !pinned && !liveWrap.hidden ? liveWrap.firstElementChild : null;
    const was = reply ? reply.getBoundingClientRect().top : 0;
    if (!reply || was > body.getBoundingClientRect().top) return () => {};
    return () => {
      const real = [...list.querySelectorAll('[data-from="jenny"]')].at(-1);
      if (liveWrap.hidden && real) body.scrollTop += real.getBoundingClientRect().top - was;
    };
  }

  return Object.freeze({
    pill: jump.node,
    stick,
    hold,
    holdAt,
    holdReply,
    pin: () => { pinned = true; },
    dispose: () => {
      if (observer) observer.disconnect();
      viewport?.removeEventListener?.('resize', stick);
    },
  });
}

function buildChatDom(doc) {
  const nodes = {
    earlier: el(doc, 'div', { className: 'rp-earlier' }),
    list: el(doc, 'div', { data: { role: 'messages' } }),
    proposals: el(doc, 'div', { data: { role: 'proposals' } }),
    pending: el(doc, 'div', { data: { role: 'pending' } }),
    work: el(doc, 'div', { data: { role: 'work-slot' } }),
    liveWrap: el(doc, 'div', { data: { role: 'live-wrap' } }),
    cards: el(doc, 'div', { data: { role: 'cards' } }),
  };
  nodes.liveWrap.hidden = true;
  nodes.tail = el(doc, 'div', { data: { role: 'tail' } }, [nodes.work, nodes.liveWrap, nodes.cards]);
  nodes.body = el(doc, 'div', { className: 'rp-body rp-chat' }, [nodes.earlier, nodes.list, nodes.proposals, nodes.pending, nodes.tail]);
  return nodes;
}

module.exports = {
  createMessageList,
  collectTurnSteps,
  finishedTurn,
  createHello,
  createWorkSlot,
  createScrollKeeper,
  buildChatDom,
};
