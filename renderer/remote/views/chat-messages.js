'use strict';

// Keyed message reconciliation and settled-block live Markdown streaming for the phone chat room (row 229, v1.1).
// Keeps unchanged message DOM nodes intact on turn completion and freezes finished Markdown blocks while streaming.
const { el, clear, button, field } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { renderMarkdown, splitSettledMarkdownBlocks, copyText } = require('../remote-markdown');
const {
  renderNextStepCard, renderProposalPreview, renderAttachments, openLightbox, renderQuickSteerBar,
} = require('./chat-cards');

function messageSignature(row, isLatestAssistant, { expanded, running }) {
  const thinkOpen = row.thinking ? String(expanded.has(`think:${row.message_id}`)) : '';
  const attachKey = (row.attachments || []).map((a) => `${a.kind}:${a.attachment_id || a.name}`).join(',');
  return `${row.role}|${row.text}|${row.thinking || ''}|${thinkOpen}|${attachKey}|${row.truncated ? 1 : 0}|${isLatestAssistant && !running ? 1 : 0}`;
}

function buildMessageFragment(doc, row, {
  isLatestAssistant, running, sessionId, assetUrl, jt, workLine, onOpenImage,
}) {
  const parts = [];
  if (row.role === 'assistant' && row.thinking) {
    parts.push(workLine([], { key: `think:${row.message_id}`, current: '', thinking: row.thinking }));
  }
  if (row.role === 'user') {
    if (row.text) parts.push(el(doc, 'p', { className: 'rp-msg rp-msg--you', data: { role: 'msg', from: 'you' }, text: row.text }));
  } else if (row.role === 'assistant') {
    if (row.text) {
      const body = el(doc, 'div', { className: 'rp-msg rp-md', data: { role: 'msg', from: 'jenny' } });
      body.appendChild(renderMarkdown(doc, row.text, { jt }));
      parts.push(body);
      if (isLatestAssistant && !running) {
        const copyLabel = el(doc, 'span', { text: jt('remote.pwa.chat.copyReply', 'Copy reply') });
        const copyBtn = button(doc, {
          id: 'copy-reply',
          plain: true,
          className: 'rp-quietbtn',
          ariaLabel: jt('remote.pwa.chat.copyReply', 'Copy reply'),
          children: [icon(doc, 'copy'), copyLabel],
        });
        copyBtn.addEventListener('click', () => {
          void copyText(doc, row.text).then((ok) => {
            if (!ok) return;
            copyLabel.textContent = jt('remote.pwa.md.copied', 'Copied');
            const resetTimer = setTimeout(() => { copyLabel.textContent = jt('remote.pwa.chat.copyReply', 'Copy reply'); }, 1200);
            if (resetTimer && typeof resetTimer.unref === 'function') resetTimer.unref();
          });
        });
        parts.push(el(doc, 'div', { className: 'rp-msg-acts' }, [copyBtn]));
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

function renderMessageList(doc, {
  listNode, earlierNode, proposalsNode, container, messages, proposals, hasMore, loaded,
  running, paused, sending, connected, sessionId, assetUrl, jt, expanded, nextStepPicked, msgNodeCache,
  workLine, onLoadEarlier, onPickNextStep, onOpenLightbox,
}) {
  clear(earlierNode);
  if (hasMore) {
    const more = button(doc, { id: 'earlier', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.earlier', 'Earlier messages') });
    more.addEventListener('click', onLoadEarlier);
    earlierNode.appendChild(more);
  }

  let lastUser = -1;
  let lastAssistantId = '';
  messages.forEach((row, index) => {
    if (row.role === 'user') lastUser = index;
    if (row.role === 'assistant' && row.text) lastAssistantId = row.message_id;
  });

  const desired = [];
  const activeIds = new Set();
  let group = [];
  let pendingNextSteps = [];

  const flushTools = () => {
    if (group.length) {
      desired.push(workLine(group, { key: group[0].call_id, current: '' }));
      group = [];
    }
  };
  const flushNextSteps = () => {
    for (const step of pendingNextSteps) {
      desired.push(renderNextStepCard(doc, step, {
        jt,
        disabled: sending || !connected || running,
        pickedOverride: nextStepPicked.get(step.call_id) || '',
        onPick: (action) => onPickNextStep(step.call_id, action),
      }));
    }
    pendingNextSteps = [];
  };

  messages.forEach((row, index) => {
    if (row.role === 'user') {
      flushTools();
      flushNextSteps();
    }
    if (row.tool_calls) {
      if (row.next_step) pendingNextSteps.push(row.next_step);
      const visibleCalls = row.next_step
        ? row.tool_calls.filter((call) => call.tool_name !== 'suggest_next_step')
        : row.tool_calls;
      if (visibleCalls.length && !((running || paused) && index > lastUser)) group.push(...visibleCalls);
      return;
    }
    flushTools();
    const isLatest = row.message_id === lastAssistantId;
    const sig = messageSignature(row, isLatest, { expanded, running });
    let cached = msgNodeCache.get(row.message_id);
    if (!cached || cached.sig !== sig) {
      cached = {
        sig,
        node: buildMessageFragment(doc, row, {
          isLatestAssistant: isLatest,
          running,
          sessionId,
          assetUrl,
          jt,
          workLine,
          onOpenImage: ({ src, name }) => onOpenLightbox(openLightbox(doc, container, { src, name, jt })),
        }),
      };
      msgNodeCache.set(row.message_id, cached);
    }
    activeIds.add(row.message_id);
    desired.push(cached.node);
    if (row.next_step) pendingNextSteps.push(row.next_step);
  });
  flushTools();
  flushNextSteps();

  for (const id of [...msgNodeCache.keys()]) if (!activeIds.has(id)) msgNodeCache.delete(id);

  // Reconcile listNode in place so unchanged cached message DOM nodes stay intact (zero selection loss/flash).
  for (let i = 0; i < desired.length; i += 1) {
    const target = desired[i];
    const current = listNode.childNodes[i];
    if (current !== target) listNode.insertBefore(target, current || null);
  }
  while (listNode.childNodes.length > desired.length) listNode.lastChild.remove();

  clear(proposalsNode);
  if (loaded && proposals.length) {
    for (const proposal of proposals) {
      if (proposal.decision_state !== 'pending') continue;
      proposalsNode.appendChild(renderProposalPreview(doc, proposal, jt));
    }
  }
}

function createLiveStreamRenderer(jt) {
  let settledBlocks = [];
  let lastTailText = '';

  function reset() {
    settledBlocks = [];
    lastTailText = '';
  }

  function render(doc, liveWrap, { loaded, active, text }) {
    if (!loaded || !active || !text) {
      clear(liveWrap);
      reset();
      liveWrap.hidden = true;
      return;
    }
    liveWrap.hidden = false;
    let host = liveWrap.firstElementChild;
    if (!host) {
      const settledHost = el(doc, 'div', { data: { role: 'live-settled' } });
      const tailHost = el(doc, 'div', { data: { role: 'live-tail' } });
      host = el(doc, 'div', { className: 'rp-msg rp-md', data: { role: 'live' } }, [settledHost, tailHost]);
      liveWrap.appendChild(host);
    }
    const settledHost = host.childNodes[0];
    const tailHost = host.childNodes[1];
    const { settled, tail } = splitSettledMarkdownBlocks(text);

    // Keep settled Markdown blocks frozen in the DOM when their prefix hasn't changed.
    let matches = settled.length >= settledBlocks.length;
    if (matches) {
      for (let i = 0; i < settledBlocks.length; i += 1) {
        if (settled[i] !== settledBlocks[i]) { matches = false; break; }
      }
    }
    if (!matches) {
      clear(settledHost);
      settledBlocks = [];
    }
    for (let i = settledBlocks.length; i < settled.length; i += 1) {
      const block = el(doc, 'div', { data: { 'live-block': String(i) } });
      block.appendChild(renderMarkdown(doc, settled[i], { jt }));
      settledHost.appendChild(block);
      settledBlocks.push(settled[i]);
    }
    if (tail !== lastTailText) {
      clear(tailHost);
      if (tail) {
        const frag = renderMarkdown(doc, tail, { jt, enhance: false });
        const fade = el(doc, 'div', { className: 'rp-stream-fade' }, [frag]);
        tailHost.appendChild(fade);
      }
      lastTailText = tail;
    }
  }

  return { render, reset };
}

function collectTurnSteps(messages, liveSteps) {
  const base = new Map();
  let from = 0;
  messages.forEach((row, index) => { if (row.role === 'user') from = index + 1; });
  for (const row of messages.slice(from)) for (const call of row.tool_calls || []) base.set(call.call_id, call);
  for (const [id, over] of liveSteps) base.set(id, { ...(base.get(id) || {}), ...over });
  return [...base.values()];
}

function roundIcon(doc, id, label, iconName, extra = '') {
  return button(doc, { id, plain: true, className: `rp-round${extra}`, ariaLabel: label, children: [icon(doc, iconName)] });
}

function buildChatDom(doc, container, {
  jt, mediaNode, onScroll, onJump, onPlus, onInput, onSubmit, onSend,
}) {
  const nodes = {
    earlier: el(doc, 'div', { className: 'rp-earlier' }),
    list: el(doc, 'div', { data: { role: 'messages' } }),
    proposals: el(doc, 'div', { data: { role: 'proposals' } }),
    work: el(doc, 'div', { data: { role: 'work-slot' } }),
    liveWrap: el(doc, 'div', { data: { role: 'live-wrap' } }),
    cards: el(doc, 'div', { data: { role: 'cards' } }),
    offer: null,
    side: null,
    sideKind: '',
    sideHidden: false,
  };
  nodes.liveWrap.hidden = true;
  nodes.tail = el(doc, 'div', { data: { role: 'tail' } }, [nodes.work, nodes.liveWrap, nodes.cards]);
  nodes.body = el(doc, 'div', { className: 'rp-body rp-chat' }, [nodes.earlier, nodes.list, nodes.proposals, nodes.tail]);
  nodes.body.addEventListener('scroll', onScroll);

  nodes.jump = button(doc, {
    id: 'jump-latest',
    plain: true,
    className: 'rp-jump',
    ariaLabel: jt('remote.pwa.chat.jumpLatest', 'Jump to latest'),
    children: [icon(doc, 'arrowDown'), el(doc, 'span', { text: jt('remote.pwa.chat.latest', 'Latest') })],
  });
  nodes.jump.hidden = true;
  nodes.jump.addEventListener('click', onJump);

  nodes.plus = roundIcon(doc, 'plus', jt('remote.pwa.chat.plus', 'Attach, model and mode'), 'plus');
  nodes.plus.addEventListener('click', onPlus);
  const input = field(doc, { id: 'rp-message', ariaLabel: jt('remote.pwa.chat.message', 'Message'), multiline: true, rows: 1 });
  nodes.control = input.control;
  nodes.control.addEventListener('input', onInput);
  nodes.control.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      onSubmit();
    }
  });
  nodes.send = roundIcon(doc, 'send', jt('remote.pwa.chat.send', 'Send'), 'send', ' rp-round--go');
  nodes.send.addEventListener('click', onSend);
  nodes.desktopNote = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'desktop-only-tools' } });
  nodes.problem = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'field-error' }, attrs: { role: 'status' } });
  nodes.qsteer = el(doc, 'div', { className: 'rp-qsteer', data: { role: 'quick-steer' } });
  nodes.fieldRow = el(doc, 'div', { className: 'rp-field', data: { role: 'field' } }, [nodes.plus, input.root, nodes.send]);

  container.appendChild(el(doc, 'div', { className: 'rp-stage' }, [nodes.body, nodes.jump]));
  container.appendChild(el(doc, 'div', { className: 'rp-composer' }, [nodes.qsteer, mediaNode, nodes.desktopNote, nodes.problem, nodes.fieldRow]));
  return nodes;
}

function renderWorkSlotNode(doc, host, {
  loaded, failed, running, paused, steps, thinking, jt, workLine, onRetry,
}) {
  clear(host);
  if (!loaded) {
    host.appendChild(el(doc, 'p', {
      className: 'rp-note',
      data: { role: 'status' },
      text: failed ? jt('remote.pwa.chat.loadFailed', 'Could not load this chat.') : jt('remote.pwa.chat.loading', 'Loading…'),
    }));
    if (failed) {
      const retry = button(doc, { id: 'retry', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.retry', 'Try again') });
      retry.addEventListener('click', onRetry);
      host.appendChild(retry);
    }
    return;
  }
  if (running || paused) {
    host.appendChild(workLine(steps, { key: 'live', current: paused ? 'paused' : 'working', thinking }));
  }
}

function desktopOnlyToolsNote(tools, jt) {
  const list = Array.isArray(tools) ? tools : [];
  const browser = list.includes('browser_use');
  const computer = list.includes('computer_use');
  if (browser && computer) return jt('remote.pwa.chat.desktopOnlyBoth', 'Browser and Computer run on Desktop only. Send from your PC to use them.');
  if (browser) return jt('remote.pwa.chat.desktopOnlyBrowser', 'Browser runs on Desktop only. Send from your PC to use it.');
  if (computer) return jt('remote.pwa.chat.desktopOnlyComputer', 'Computer runs on Desktop only. Send from your PC to use it.');
  return '';
}

function syncComposerField(doc, nodes, {
  connected, running, paused, sending, recording, typed, mediaBusy, voiceAvailable,
  workId, workRevision, desktopOnlyTools = [], jt, onResume, onStop, onVoice, onSteer,
}) {
  if (nodes.desktopNote) nodes.desktopNote.textContent = desktopOnlyToolsNote(desktopOnlyTools, jt);
  nodes.fieldRow.hidden = recording;
  let kind;
  let side;
  if (paused) {
    side = roundIcon(doc, 'resume', jt('remote.pwa.chat.resume', 'Resume'), 'play');
    side.disabled = !workId || workRevision < 0;
    side.addEventListener('click', onResume);
    kind = 'resume';
  } else if (running) {
    side = roundIcon(doc, 'stop', jt('remote.pwa.chat.stop', 'Stop'), 'stop', ' rp-round--stop');
    side.addEventListener('click', onStop);
    kind = 'stop';
  } else {
    side = roundIcon(doc, 'mic', jt('remote.pwa.chat.voiceNote', 'Voice note'), 'mic');
    if (!voiceAvailable) {
      side.disabled = true;
      side.setAttribute('aria-description', jt('remote.pwa.chat.voiceDisabled', 'Needs Tailscale. Use your keyboard’s dictation.'));
    }
    side.addEventListener('click', onVoice);
    kind = 'mic';
  }
  if (!connected) side.disabled = true;
  // D4 A: while running (not paused), Stop (■) shows when empty and swaps cleanly to Steer (↑) when typing.
  const hideSideForSteer = running && !paused && typed;
  const hideSendForStop = running && !paused && !typed;
  side.hidden = hideSideForSteer;
  if (nodes.sideKind !== kind || nodes.sideDisabled !== side.disabled || nodes.sideHidden !== hideSideForSteer) {
    if (nodes.side) nodes.side.replaceWith(side); else nodes.send.before(side);
    nodes.side = side;
    nodes.sideKind = kind;
    nodes.sideDisabled = side.disabled;
    nodes.sideHidden = hideSideForSteer;
  }

  // Keep textarea enabled while reconnecting so the user never loses a draft during a brief drop.
  nodes.control.disabled = false;
  nodes.control.placeholder = !connected ? jt('remote.pwa.chat.offlineDraft', 'Reconnecting… keep typing')
    : (running ? jt('remote.pwa.chat.steerHint', 'Steer Jenny…') : jt('remote.pwa.chat.hint', 'Message Jenny'));
  nodes.plus.disabled = !connected;
  nodes.send.hidden = hideSendForStop;
  nodes.send.disabled = !connected || sending || mediaBusy || !typed;
  nodes.send.setAttribute('aria-label', running ? jt('remote.pwa.chat.steer', 'Steer') : jt('remote.pwa.chat.send', 'Send'));
  renderQuickSteerBar(doc, nodes.qsteer, {
    active: running && !paused && !recording,
    disabled: !connected || sending,
    jt,
    onSteer,
  });
}

function applyStreamDelta(currentLive, data) {
  const channel = data.channel === 'thinking' ? 'thinking' : (data.channel === 'text' ? 'text' : '');
  if (!channel || typeof data.text !== 'string') return null;
  const stream = String(data.stream_id || '');
  let live = currentLive;
  let gap = false;
  if (!live || (stream && live.streamId && stream !== live.streamId)) {
    live = { streamId: stream || '', text: '', thinking: '', seq: null, startedAt: Date.now() };
    gap = true;
  } else if (!live.streamId) {
    live.streamId = stream;
  }
  if (Number.isSafeInteger(data.seq)) {
    if (live.seq !== null && data.seq !== live.seq + 1) gap = true;
    live.seq = data.seq;
  }
  if (channel === 'thinking') {
    live.thinking = gap && live.thinking ? '' : live.thinking;
    live.thinking += data.text;
  } else {
    live.text = gap && live.text ? '' : live.text;
    live.text += data.text;
  }
  return { live, gap };
}

module.exports = {
  renderMessageList,
  createLiveStreamRenderer,
  collectTurnSteps,
  buildChatDom,
  renderWorkSlotNode,
  syncComposerField,
  applyStreamDelta,
};
