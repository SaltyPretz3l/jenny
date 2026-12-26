'use strict';

// Chat room cards: the approval cards under the chat, the Next-Step inline band (D1 A), read-only proposal previews
// (Git/Command/Session — "Open on desktop"), photo thumbnails + tap-to-zoom lightbox, voice duration pills, and the chat
// header with its way into the project's files.
const { oneAtATime } = require('../remote-state');
const { el, button, rowButton } = require('../remote-dom');
const { openLayer } = require('../remote-overlay');
const { icon } = require('../remote-icons');
const { animate, enter } = require('../remote-motion');
const { reconcileList } = require('../remote-list');
const { answerButtons, markAnswering, receiptFor } = require('./answer-card');
const {
  describeItem, itemKey, answerRequest, sendAnswer, noticeText, refusalText,
} = require('./inbox-view');
const { createChatActions } = require('./chat-actions');
const { openChatHow } = require('./chat-how');
const { openChatWork } = require('./chat-work');

function approvalRow(doc, { item, info }, { jt, onOpenItem, onAnswer }) {
  const row = rowButton(doc, { title: info.what, fact: info.fact, tone: 'waiting', trailing: icon(doc, 'chevRight') });
  row.addEventListener('click', () => onOpenItem(info));
  const parts = [row];
  if (info.canAnswerInline) {
    const why = item.can_allow === false ? jt('remote.pwa.inbox.allowOnPc', 'This one can only be allowed on your PC.') : '';
    parts.push(answerButtons(doc, jt, { why, onDecide: (decision) => onAnswer(item, info, decision) }));
    if (why) parts.push(el(doc, 'p', { className: 'rp-note rp-tray__why', data: { role: 'allow-on-pc' }, text: why }));
  }
  return el(doc, 'li', { data: { 'item-key': info.key } }, parts);
}

// This chat's cards under the messages. A card keeps its node until what it asks changes; the one being answered stays
// put until the reply says how it went, and an answered one says so and closes.
function createApprovalTray(doc, host, {
  jt, state, transport, nav, sessionId, wanted,
}) {
  const list = el(doc, 'ul', { className: 'rp-list' });
  const note = el(doc, 'p', { className: 'rp-note rp-notice', attrs: { role: 'status' } });
  host.appendChild(el(doc, 'div', { className: 'rp-tray' }, [list]));
  host.appendChild(note);
  const answering = new Map();
  const decided = new Map();
  let cardNote = '';
  let shown = null;

  function cardItems() {
    const items = state.get().inbox.filter((item) => item.session_id === sessionId);
    for (const [key, flight] of answering) {
      if (!items.some((item) => itemKey(item) === key)) items.splice(flight.at, 0, flight.item);
    }
    return items;
  }

  async function answer(item, info, decision) {
    if (answering.has(info.key)) return;
    answering.set(info.key, { decision, item, at: cardItems().findIndex((other) => itemKey(other) === info.key) });
    cardNote = '';
    render();
    const outcome = await sendAnswer({ state, transport }, item, answerRequest(item, decision));
    answering.delete(info.key);
    if (!wanted()) return;
    if (outcome.ok) decided.set(info.key, decision);
    if (outcome.stale) cardNote = noticeText('answered', jt);
    else if (!outcome.ok) cardNote = refusalText(outcome.reason, jt);
    else nav.refresh(['inbox', 'sessions']);
    render();
  }

  const handlers = {
    jt,
    onOpenItem: (info) => nav.go(info.route, { key: info.key }),
    onAnswer: (item, info, decision) => { void answer(item, info, decision); },
  };

  function render() {
    shown = state.get().inbox;
    const rows = cardItems().map((item) => ({ item, info: describeItem(item, jt) }));
    reconcileList(list, rows, {
      key: ({ info }) => info.key,
      // The whole item: its ids and input digest are what a tap sends.
      signature: ({ item, info }) => JSON.stringify([item, info.what, info.fact, info.canAnswerInline]),
      build: (row) => approvalRow(doc, row, handlers),
      onLeave: (node, key) => receiptFor(node, decided.get(key), jt),
    });
    for (const node of list.children) markAnswering(node, answering.get(node.getAttribute('data-item-key'))?.decision);
    note.textContent = cardNote;
  }

  // Draws again only when the inbox is another one than the one on screen.
  return Object.freeze({ render, follow: (inbox) => { if (inbox !== shown) render(); } });
}

function formatDuration(ms) {
  const sec = Math.max(1, Math.round(Number(ms || 0) / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

function proposalKindLabel(kind, jt) {
  if (kind === 'git') return jt('remote.pwa.proposal.git', 'Git proposal');
  if (kind === 'command') return jt('remote.pwa.proposal.command', 'Command proposal');
  return jt('remote.pwa.proposal.session', 'Session proposal');
}

// D1 A: quiet inline editorial band right beneath Jenny's reply (no nested box).
function renderNextStepCard(doc, step, { jt, disabled = false, pickedOverride = '', onPick }) {
  const actions = Array.isArray(step.actions) ? step.actions : [];
  const state = pickedOverride ? 'picked' : (step.state || 'live');
  const chosenLabel = pickedOverride || (state === 'picked' && actions[step.picked] ? actions[step.picked].label : '');
  const children = [
    el(doc, 'div', { className: 'rp-nextstep__head', aria: { hidden: 'true' } }, [
      el(doc, 'span', { text: jt('remote.pwa.nextStep.label', 'Next step') }),
      el(doc, 'span', { className: 'rp-nextstep__rule' }),
    ]),
    el(doc, 'p', { className: 'rp-nextstep__recap', text: step.recap }),
  ];
  if (step.question && state !== 'passed') {
    children.push(el(doc, 'p', { className: 'rp-nextstep__q', text: step.question }));
  }
  if (state === 'live' && actions.length) {
    const btns = actions.map((action, index) => {
      const btn = button(doc, {
        id: 'next-step-action',
        plain: true,
        className: index === 0 ? 'rp-nsbtn rp-nsbtn--primary' : 'rp-nsbtn',
        label: action.label,
        disabled,
        dataset: { 'next-step-index': String(index) },
      });
      btn.addEventListener('click', () => { if (onPick) onPick(action); });
      return btn;
    });
    children.push(el(doc, 'div', { className: 'rp-nextstep__acts' }, btns));
  }
  if (state === 'picked' && chosenLabel) {
    children.push(el(doc, 'p', {
      className: 'rp-nextstep__receipt',
      text: jt('remote.pwa.nextStep.chose', 'You chose {label}', { label: chosenLabel }),
    }));
  }
  return el(doc, 'section', {
    className: 'rp-nextstep',
    data: { role: 'next-step', state, 'call-id': step.call_id || '' },
    aria: { label: jt('remote.pwa.nextStep.label', 'Next step') },
  }, children);
}

// Read-only preview card for desktop-only proposals (zero execution authority on phone).
function renderProposalPreview(doc, proposal, jt) {
  const parts = [
    el(doc, 'div', { className: 'rp-proposal-ro__top' }, [
      el(doc, 'span', { text: proposalKindLabel(proposal.kind, jt) }),
      el(doc, 'span', { className: 'rp-proposal-ro__tag', text: jt('remote.pwa.proposal.openDesktop', 'Open on desktop') }),
    ]),
    el(doc, 'p', { className: 'rp-proposal-ro__title', text: proposal.title || proposalKindLabel(proposal.kind, jt) }),
  ];
  if (proposal.detail) {
    parts.push(el(doc, 'p', { className: 'rp-proposal-ro__detail', text: proposal.detail }));
  }
  return el(doc, 'div', { className: 'rp-proposal-ro', data: { role: 'proposal-preview', kind: proposal.kind } }, parts);
}

function renderAttachments(doc, attachments, { sessionId, role, jt, assetUrl, onOpenImage }) {
  const items = Array.isArray(attachments) ? attachments : [];
  if (!items.length) return [];
  const mediaNodes = [];
  const textNames = [];
  for (const item of items) {
    if (item.kind === 'image' && item.attachment_id && typeof assetUrl === 'function') {
      const src = assetUrl(sessionId, item.attachment_id);
      const img = doc.createElement('img');
      img.setAttribute('data-remote-thumb', '1');
      img.setAttribute('loading', 'lazy');
      img.setAttribute('alt', item.name || jt('remote.pwa.chat.photo', 'Photo'));
      img.src = src;
      const thumb = button(doc, {
        id: 'open-photo',
        plain: true,
        className: 'rp-thumb',
        ariaLabel: jt('remote.pwa.chat.viewPhoto', 'View {name}', { name: item.name || 'photo' }),
        children: [img],
      });
      img.addEventListener('error', () => {
        thumb.replaceWith(el(doc, 'span', { className: 'rp-voicepill', text: item.name || 'Photo' }));
      });
      thumb.addEventListener('click', () => { if (onOpenImage) onOpenImage({ src, name: item.name || 'Photo' }); });
      mediaNodes.push(thumb);
    } else if (item.kind === 'audio') {
      const label = item.duration_ms > 0
        ? jt('remote.pwa.chat.voicePillTime', 'Voice note · {time}', { time: formatDuration(item.duration_ms) })
        : jt('remote.pwa.chat.voiceNote', 'Voice note');
      mediaNodes.push(el(doc, 'span', { className: 'rp-voicepill', data: { role: 'voice-pill' } }, [icon(doc, 'mic', 'rp-ico--sm'), label]));
    } else {
      textNames.push(item.name || 'Attachment');
    }
  }
  const out = [];
  if (mediaNodes.length) {
    out.push(el(doc, 'div', { className: role === 'user' ? 'rp-thumbs rp-thumbs--you' : 'rp-thumbs', data: { role: 'attachments' } }, mediaNodes));
  }
  if (textNames.length) {
    out.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.chat.attached', 'Attached: {names}', { names: textNames.join(', ') }) }));
  }
  return out;
}

const DRAG_CLOSE_FRACTION = 0.25;

// The photo follows a finger down while the page behind shows through; far enough closes it, else it springs back.
function dragToClose(doc, overlay, img, close) {
  let startY = null;
  let offset = 0;
  const reset = () => {
    img.style.transform = '';
    overlay.style.removeProperty('--rp-scrim');
  };
  overlay.addEventListener('touchstart', (event) => {
    startY = event.touches.length === 1 ? event.touches[0].clientY : null;
    offset = 0;
  }, { passive: true });
  overlay.addEventListener('touchmove', (event) => {
    if (startY === null || event.touches.length !== 1) return;
    offset = Math.max(0, event.touches[0].clientY - startY);
    if (offset && event.cancelable) event.preventDefault();
    img.style.transform = offset ? `translateY(${offset}px)` : '';
    overlay.style.setProperty('--rp-scrim', String(Math.max(0, 1 - offset / Math.max(1, doc.defaultView.innerHeight))));
  }, { passive: false });
  const end = () => {
    if (startY === null) return;
    startY = null;
    if (offset > doc.defaultView.innerHeight * DRAG_CLOSE_FRACTION) { close(); return; }
    const from = offset;
    offset = 0;
    reset();
    if (from) animate(img, [{ transform: `translateY(${from}px)` }, { transform: 'none' }], {});
  };
  overlay.addEventListener('touchend', end);
  overlay.addEventListener('touchcancel', () => { startY = null; offset = 0; reset(); });
}

function openLightbox(doc, host, { src, name, jt }) {
  const img = doc.createElement('img');
  img.setAttribute('data-remote-thumb', '1');
  img.setAttribute('alt', name || '');
  img.src = src;
  let layer = null;
  const close = () => layer.close();
  const closeBtn = button(doc, { id: 'close-lightbox', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.close', 'Close') });
  closeBtn.addEventListener('click', close);
  const overlay = el(doc, 'div', { className: 'rp-lightbox', data: { role: 'lightbox' }, attrs: { role: 'dialog' }, aria: { modal: 'true' } }, [
    img,
    el(doc, 'p', { className: 'rp-lightbox__cap', text: name || '' }),
    closeBtn,
  ]);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  layer = openLayer({ doc, host, node: overlay, focus: closeBtn });
  dragToClose(doc, overlay, img, close);
  enter(overlay, 'fade', { duration: 'fast', ease: 'standard' });
  enter(img, 'pop');
  return close;
}

function chatProblemText(error, refusalText, jt) {
  const reason = (error && error.reason) || '';
  const detail = (error && error.detail) || '';
  if (reason === 'session_busy') return jt('remote.pwa.chat.busy', 'Jenny is already working on this chat.');
  if (reason === 'payload_too_large') return jt('remote.pwa.chat.tooLong', 'That message is too long.');
  if (detail === 'steer_images_only') return jt('remote.pwa.chat.steerPictures', 'Only pictures can go with a change of course. Send it when she is done.');
  if (detail === 'too_many_audio') return jt('remote.pwa.chat.tooManyVoice', 'Too many voice notes for one message.');
  if (detail === 'queue_full') return jt('remote.pwa.queue.full', '20 messages are waiting already.');
  if (detail === 'cannot_edit') return jt('remote.pwa.message.cannotEdit', 'This message cannot be edited.');
  if (detail === 'cannot_regenerate') return jt('remote.pwa.message.cannotRegenerate', 'There is no reply to do again.');
  if (detail === 'cannot_branch') return jt('remote.pwa.message.cannotBranch', 'A new chat cannot start from here.');
  if (reason === 'desktop_only') return jt('remote.pwa.pc.needsFull', 'Needs Full control, which you turn on at your PC.');
  if (reason === 'stale_approval' && detail === 'no_live_turn') return jt('remote.pwa.chat.finished', 'Jenny had already finished.');
  if (reason === 'stale_approval') return jt('remote.pwa.chat.changed', 'That changed on your PC. Try again.');
  if (reason === 'invalid_request' && detail === 'steer_unavailable') return jt('remote.pwa.chat.noSteer', 'Jenny cannot take a change of course on this turn.');
  if (reason === 'invalid_request' && detail === 'empty_prompt') return jt('remote.pwa.chat.empty', 'Type a message first.');
  return refusalText(reason, jt);
}

// The chat's way into its project's files (row 229). The PC is asked what changed after the chat has loaded and after
// a turn finishes, one question at a time and never while a turn runs. `beforeOpen` keeps the reader's place.
function createFilesEntry({
  state, transport, nav, sessionId, wanted, busy, onAnswer, beforeOpen,
}) {
  let answer = null;
  let due = true;
  const filesOn = () => state.get().bootstrap?.capabilities?.files === true;
  const read = oneAtATime(async () => {
    // A turn that started meanwhile: asked again once it ends.
    if (busy()) { due = true; return; }
    try {
      const data = await transport.command('files.changes', { session_id: sessionId });
      const files = Array.isArray(data && data.files) ? data.files : [];
      answer = data?.folder === false ? { noFolder: true } : { count: files.length, truncated: data?.truncated === true };
    } catch (error) {
      if (!error || error.detail !== 'files_off') return;
      answer = { off: true };
    }
    if (wanted()) onAnswer();
  }, wanted);
  function open(session, own, tab) {
    const project = (state.get().bootstrap?.projects || []).find((item) => item.project_id === session?.project_id);
    beforeOpen();
    nav.go('files', {
      session_id: sessionId, tab, name: project?.name || '', own, backTo: { route: 'chat', params: { session_id: sessionId } },
    });
  }

  return Object.freeze({
    // What buildChatHeader needs to draw the button and open the screen.
    header: (session, own) => ({ filesOn: filesOn(), changed: answer, onOpenFiles: (tab) => open(session, own, tab) }),
    turnFinished: () => { due = true; },
    ask: () => {
      if (!due || busy() || !filesOn()) return;
      due = false;
      void read();
    },
  });
}

// "Changes" with how many files changed once the PC has said, "Files" for a chat that edited nothing, and nothing for
// a chat with no folder. With the switch off on the PC only the chat's own edits are left to open.
function filesButton(doc, {
  jt, filesOn, changed, edited, onOpen,
}) {
  const off = !filesOn || Boolean(changed && changed.off);
  if (off ? !edited : (changed ? changed.noFolder : !edited)) return null;
  let count = '';
  if (off) count = String(edited);
  else if (changed) count = changed.truncated ? `${changed.count}+` : String(changed.count);
  let name = jt('remote.pwa.files.button', 'Files');
  if (edited) {
    if (count === '1') name = jt('remote.pwa.changes.buttonOne', 'Changes, 1 file');
    else if (count) name = jt('remote.pwa.changes.buttonMany', 'Changes, {count} files', { count });
    else name = jt('remote.pwa.changes.button', 'Changes');
  }
  const trailing = button(doc, {
    id: edited ? 'open-changes' : 'open-files',
    plain: true,
    className: 'rp-roundbtn',
    ariaLabel: name,
    children: [icon(doc, edited ? 'diff' : 'folder'), edited && count ? el(doc, 'span', { className: 'rp-count rp-count--quiet', text: count }) : null],
  });
  trailing.addEventListener('click', () => onOpen(edited ? 'changes' : 'all'));
  return trailing;
}

// The header's More button (row 277, Wave 2) and what it leads to: the chat's sheet, how Jenny works here, and the
// chat's helpers and jobs. One of them is open at a time.
function createChatMenu(doc, {
  jt, state, transport, nav, sessionId, host, env, beforeOpen, getSession, getPreferences, onPreferences, busy,
}) {
  const actions = createChatActions({
    state, transport, nav, jt, setTimer: env.setTimer, clearTimer: env.clearTimer,
  });
  let closeNext = null;
  function close() {
    actions.close();
    if (closeNext) closeNext();
    closeNext = null;
  }
  const then = (openSheetOf, options) => () => {
    close();
    closeNext = openSheetOf(doc, host, { transport, jt, sessionId, ...options });
  };
  const more = button(doc, {
    id: 'chat-options', plain: true, className: 'rp-roundbtn', ariaHaspopup: 'dialog', ariaLabel: jt('remote.pwa.chat.options', 'Chat options'), children: [icon(doc, 'more')],
  });
  more.addEventListener('click', () => {
    beforeOpen();
    actions.open(doc, host, getSession(), {
      how: then(openChatHow, { getPreferences, onPreferences, busy }),
      work: then(openChatWork, {}),
    });
  });
  return Object.freeze({ node: more, close });
}

// The title, under it the project's name (nothing for the general project), and the way into the project's files.
function buildChatHeader(doc, {
  session, sessionId, sessions, bootstrap, loaded, sessionChanges, jt, filesOn, changed, onOpenFiles, more,
}) {
  const row = sessions.find((item) => item.session_id === sessionId);
  const title = session && session.is_primary_jenny
    ? jt('remote.pwa.chat.jenny', 'Jenny')
    : ((session && session.title) || (row && row.title) || jt('remote.pwa.chat.chat', 'Chat'));
  const pid = (loaded && session && session.project_id) || '';
  const project = pid && pid !== 'project_general'
    ? ((bootstrap && bootstrap.projects) || []).find((item) => item.project_id === pid) : null;
  const filesEntry = loaded ? filesButton(doc, {
    jt, filesOn, changed, edited: sessionChanges.length, onOpen: onOpenFiles,
  }) : null;
  const options = loaded ? more : null;
  const trailing = filesEntry && options ? el(doc, 'span', { className: 'rp-pair' }, [filesEntry, options]) : filesEntry || options;
  return { title, sub: (project && project.name) || '', ...(trailing ? { trailing } : {}) };
}

module.exports = {
  renderNextStepCard,
  renderProposalPreview,
  renderAttachments,
  createApprovalTray,
  openLightbox,
  createFilesEntry,
  chatProblemText,
  createChatMenu,
  buildChatHeader,
};
