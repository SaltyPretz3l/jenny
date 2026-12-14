'use strict';

// Chat room v1.1 cards & read-only sheets: Next-Step inline band (D1 A), read-only proposal previews
// (Git/Command/Session — "Open on desktop"), photo thumbnails + tap-to-zoom lightbox, voice duration pills,
// and the read-only Changes / Edited-files bottom sheet.
const { el, clear, button, rowButton, sheet } = require('../remote-dom');
const { icon } = require('../remote-icons');

const BAD_STATUS = new Set(['denied', 'cancelled', 'timeout', 'error']);

function stepsText(count, jt) {
  return count === 1 ? jt('remote.pwa.chat.oneStep', '1 step') : jt('remote.pwa.chat.steps', '{count} steps', { count });
}

function stepLabel(step, toolWords) {
  const parts = [step.summary || toolWords(step.tool_name)];
  if (BAD_STATUS.has(step.status)) parts.push(step.status);
  return parts.join(' · ');
}

function renderWorkLine(doc, {
  steps,
  current,
  thinking = '',
  open = false,
  elapsedSec = 0,
  hasLiveText = false,
  hasLiveThinking = false,
  pauseDisabled = false,
  pauseAriaDesc = '',
  jt,
  toolWords,
  renderDiff,
  onToggle,
  onPause,
}) {
  const parts = [];
  if (current === 'paused') {
    parts.push(jt('remote.pwa.chat.paused', 'Paused'));
    if (steps.length) parts.push(stepsText(steps.length, jt));
  } else if (current === 'working') {
    const latest = steps.filter((step) => step.status === 'running' || step.status === 'pending_approval').at(-1) || steps.at(-1);
    if (latest) {
      parts.push(jt('remote.pwa.chat.working', 'Working'));
      if (steps.length) parts.push(stepsText(steps.length, jt));
      parts.push(stepLabel(latest, toolWords));
    } else if (hasLiveText) {
      parts.push(jt('remote.pwa.chat.writing', 'Writing'));
    } else if (hasLiveThinking) {
      parts.push(jt('remote.pwa.chat.thinking', 'Thinking'));
    } else {
      parts.push(jt('remote.pwa.chat.working', 'Working'));
    }
    if (elapsedSec >= 1) parts.push(`${elapsedSec}s`);
  } else if (steps.length) {
    parts.push(stepsText(steps.length, jt));
  } else if (thinking) {
    parts.push(jt('remote.pwa.chat.thought', 'Thought'));
  }

  const toggle = button(doc, {
    id: 'work-toggle',
    plain: true,
    className: 'rp-work',
    ariaExpanded: open,
    children: [
      current ? el(doc, 'span', { className: 'rp-dot', data: { tone: current === 'paused' ? 'waiting' : 'running' } }) : null,
      el(doc, 'span', { className: 'rp-work__label', text: parts.join(' · ') }),
      icon(doc, open ? 'chevDown' : 'chevRight'),
    ],
  });
  toggle.addEventListener('click', onToggle);
  const rowParts = [toggle];
  if (current === 'working') {
    const pause = button(doc, {
      id: 'pause',
      plain: true,
      className: 'rp-work__act',
      label: jt('remote.pwa.chat.pause', 'Pause'),
      disabled: pauseDisabled,
      ariaDescription: pauseAriaDesc,
    });
    pause.addEventListener('click', onPause);
    rowParts.push(pause);
  }
  const wrap = el(doc, 'div', { className: 'rp-workwrap', data: { role: 'work' } }, [el(doc, 'div', { className: 'rp-workrow' }, rowParts)]);
  if (open) {
    const drawerItems = [];
    if (thinking) drawerItems.push(el(doc, 'p', { className: 'rp-thought', data: { role: 'thinking' }, text: thinking }));
    for (const step of steps) {
      drawerItems.push(el(doc, 'div', { data: { role: 'step' } }, [
        el(doc, 'p', { className: 'rp-step', text: stepLabel(step, toolWords) }),
        step.diff ? renderDiff(doc, step.diff, jt, { allowWrap: true }) : null,
      ]));
    }
    if (!drawerItems.length && current === 'working') {
      drawerItems.push(el(doc, 'p', { className: 'rp-thought', text: jt('remote.pwa.chat.waitingModel', 'Waiting for model output…') }));
    }
    wrap.appendChild(el(doc, 'div', { data: { role: 'steps' } }, drawerItems));
  }
  return wrap;
}

function renderApprovalTray(doc, host, {
  items, answering, cardNote, jt, describeItem, onOpenItem, onAnswer,
}) {
  clear(host);
  if (items.length) {
    host.appendChild(el(doc, 'div', { className: 'rp-tray' }, [el(doc, 'ul', { className: 'rp-list' }, items.map((item) => {
      const info = describeItem(item, jt);
      const row = rowButton(doc, { title: info.what, fact: info.fact, tone: 'waiting', trailing: icon(doc, 'chevRight') });
      row.addEventListener('click', () => onOpenItem(info));
      const parts = [row];
      if (info.canAnswerInline) {
        const busy = answering.has(info.key);
        const deny = button(doc, { id: 'deny', label: jt('remote.pwa.inbox.deny', 'Deny'), size: 'sm', disabled: busy });
        const allow = button(doc, {
          id: 'allow-once',
          label: jt('remote.pwa.inbox.allowOnce', 'Allow once'),
          variant: 'primary',
          size: 'sm',
          disabled: busy || item.can_allow === false,
          ariaDescription: item.can_allow === false ? jt('remote.pwa.inbox.allowOnPc', 'This one can only be allowed on your PC.') : '',
        });
        deny.addEventListener('click', () => onAnswer(item, info, 'deny'));
        allow.addEventListener('click', () => onAnswer(item, info, 'approve_once'));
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
    }))]));
  }
  if (cardNote) host.appendChild(el(doc, 'p', { className: 'rp-note rp-notice', attrs: { role: 'status' }, text: cardNote }));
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

function openLightbox(doc, host, { src, name, jt }) {
  const img = doc.createElement('img');
  img.setAttribute('data-remote-thumb', '1');
  img.setAttribute('alt', name || '');
  img.src = src;
  const close = () => { if (overlay.parentNode) overlay.remove(); };
  const closeBtn = button(doc, { id: 'close-lightbox', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.close', 'Close') });
  closeBtn.addEventListener('click', close);
  const overlay = el(doc, 'div', { className: 'rp-lightbox', data: { role: 'lightbox' }, attrs: { role: 'dialog' }, aria: { modal: 'true' } }, [
    img,
    el(doc, 'p', { className: 'rp-lightbox__cap', text: name || '' }),
    closeBtn,
  ]);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  host.appendChild(overlay);
  return close;
}

function openChangesSheet(doc, host, changes, { jt, renderDiff }) {
  let node = null;
  const close = () => { if (node && node.parentNode) node.remove(); node = null; };
  const list = Array.isArray(changes) ? changes : [];

  function showList() {
    close();
    const rows = list.map((item) => {
      const counts = jt('remote.pwa.inbox.counts', '+{added} −{removed}', { added: item.added || 0, removed: item.removed || 0 });
      const fact = item.edits > 1
        ? `${counts} · ${jt('remote.pwa.changes.edits', '{count} edits', { count: item.edits })}`
        : counts;
      const row = rowButton(doc, { title: item.path_label, fact, trailing: icon(doc, 'chevRight'), data: { 'change-path': item.path_label } });
      row.addEventListener('click', () => showDiff(item));
      return el(doc, 'li', {}, [row]);
    });
    node = sheet(doc, {
      title: jt('remote.pwa.changes.title', 'Edited in this chat'),
      children: [
        el(doc, 'ul', { className: 'rp-list', data: { role: 'changes-list' } }, rows),
        el(doc, 'p', { className: 'rp-note rp-note--block', text: jt('remote.pwa.changes.readOnly', 'Read-only preview. Revert stays on Desktop.') }),
      ],
      onDismiss: close,
    });
    host.appendChild(node);
  }

  function showDiff(item) {
    close();
    const backBtn = button(doc, { id: 'changes-back', variant: 'ghost', size: 'sm', label: jt('remote.pwa.changes.all', 'All edited files') });
    backBtn.addEventListener('click', showList);
    node = sheet(doc, {
      title: item.path_label,
      children: [el(doc, 'div', { className: 'rp-sheet__body' }, [renderDiff(doc, item.diff, jt, { allowWrap: true }), backBtn])],
      onDismiss: close,
    });
    host.appendChild(node);
  }

  showList();
  return close;
}

function chatProblemText(error, refusalText, jt) {
  const reason = (error && error.reason) || '';
  const detail = (error && error.detail) || '';
  if (reason === 'session_busy') return jt('remote.pwa.chat.busy', 'Jenny is already working on this chat.');
  if (reason === 'payload_too_large') return jt('remote.pwa.chat.tooLong', 'That message is too long.');
  if (reason === 'stale_approval' && detail === 'no_live_turn') return jt('remote.pwa.chat.finished', 'Jenny had already finished.');
  if (reason === 'stale_approval') return jt('remote.pwa.chat.changed', 'That changed on your PC. Try again.');
  if (reason === 'invalid_request' && detail === 'steer_unavailable') return jt('remote.pwa.chat.noSteer', 'Jenny cannot take a change of course on this turn.');
  if (reason === 'invalid_request' && detail === 'empty_prompt') return jt('remote.pwa.chat.empty', 'Type a message first.');
  return refusalText(reason, jt);
}

function renderQuickSteerBar(doc, host, { active, disabled, jt, onSteer }) {
  clear(host);
  if (!active) return;
  const labels = [
    jt('remote.pwa.chat.qSteerSummarize', 'Summarize so far'),
    jt('remote.pwa.chat.qSteerPauseEdit', 'Pause before editing'),
    jt('remote.pwa.chat.qSteerWrap', 'Wrap up'),
  ];
  for (const label of labels) {
    const chip = button(doc, {
      id: 'quick-steer',
      plain: true,
      className: 'rp-qsteer__chip',
      label,
      disabled,
    });
    chip.addEventListener('click', () => onSteer(label));
    host.appendChild(chip);
  }
}

function buildChatHeader(doc, {
  session, sessionId, sessions, bootstrap, prefs, loaded, sessionChanges,
  jt, modelLabel, modeLabel, onOpenModelMode, onOpenChanges,
}) {
  const row = sessions.find((item) => item.session_id === sessionId);
  const title = session && session.is_primary_jenny
    ? jt('remote.pwa.chat.jenny', 'Jenny')
    : ((session && session.title) || (row && row.title) || jt('remote.pwa.chat.chat', 'Chat'));
  let sub = '';
  if (loaded) {
    const models = (bootstrap && bootstrap.models) || [];
    const projects = (bootstrap && bootstrap.projects) || [];
    const pid = (session && session.project_id) || '';
    const proj = pid && pid !== 'project_general' ? projects.find((p) => p.project_id === pid) : null;
    const parts = [];
    if (proj && proj.name) parts.push(proj.name);
    parts.push(modelLabel(prefs.model, models, jt));
    parts.push(modeLabel(prefs.run_mode, jt));
    sub = parts.join(' · ');
  }
  let trailing = null;
  if (loaded && sessionChanges.length > 0) {
    trailing = button(doc, {
      id: 'open-changes',
      plain: true,
      className: 'rp-headpill',
      ariaLabel: jt('remote.pwa.changes.openLabel', 'View {count} edited files', { count: sessionChanges.length }),
      children: [
        icon(doc, 'diff'),
        el(doc, 'span', { text: jt('remote.pwa.changes.button', 'Changes') }),
        el(doc, 'span', { className: 'rp-headpill__n', text: String(sessionChanges.length) }),
      ],
    });
    trailing.addEventListener('click', onOpenChanges);
  }
  return {
    title,
    sub,
    ...(loaded ? { onSub: onOpenModelMode } : {}),
    ...(trailing ? { trailing } : {}),
  };
}

module.exports = {
  renderNextStepCard,
  renderProposalPreview,
  renderAttachments,
  renderWorkLine,
  renderApprovalTray,
  openLightbox,
  openChangesSheet,
  chatProblemText,
  renderQuickSteerBar,
  buildChatHeader,
  formatDuration,
};
