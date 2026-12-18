'use strict';

// The screens a waiting item opens (row 229, phone C5): an approval or a parked approval with its command or
// diff, a question, and a plan decision. All answers are one-off. "Always allow" is never offered: the screen
// says where it is set. If the PC or another phone answered first, the screen says so and returns to the list.
const {
  el, clear, button, field, sheet, formatClock,
} = require('../remote-dom');
const { renderDiff } = require('./diff-view');
const { renderMarkdown } = require('../remote-markdown');
const {
  describeItem, exactOf, hiddenSummaryText, itemKey, answerRequest, sendAnswer, noticeText, refusalText,
} = require('./inbox-view');


// One screen over one waiting item. `build(item, helpers)` returns the body and foot nodes.
function createItemScreen({
  state, transport, nav, jt,
}, { subtitle, build }) {
  let container = null;
  let unsubscribe = null;
  let key = '';
  let listed = false;
  let finished = false;
  let busy = false;
  let sheetNode = null;
  let noteNode = null;
  const controls = [];

  function find() {
    return state.get().inbox.find((entry) => itemKey(entry) === key) || null;
  }

  function showNote(text) {
    if (noteNode) noteNode.textContent = text;
  }

  function setBusy(value) {
    busy = value;
    for (const control of controls) control.disabled = value || control.dataset.locked === 'true';
  }

  function closeSheet() {
    if (sheetNode && sheetNode.parentNode) sheetNode.parentNode.removeChild(sheetNode);
    sheetNode = null;
  }

  function leave() {
    nav.refresh(['inbox', 'sessions']);
    nav.back();
  }

  // Runs one answer. `send` returns a promise of { ok, stale, reason }.
  async function run(send) {
    if (busy || finished) return;
    closeSheet();
    setBusy(true);
    finished = true;
    const outcome = await send();
    if (!container) return;
    if (outcome.ok) { leave(); return; }
    if (outcome.stale) {
      showNote(noticeText('answered', jt));
      leave();
      return;
    }
    finished = false;
    setBusy(false);
    showNote(refusalText(outcome.reason, jt));
  }

  function openSheet(doc, { title, label, id, action, actionLabel, onSend }) {
    closeSheet();
    const input = field(doc, { id, ariaLabel: label, placeholder: label, multiline: true, rows: 3 });
    const cancel = button(doc, { id: 'cancel-sheet', label: jt('remote.pwa.approval.cancel', 'Cancel'), variant: 'ghost' });
    const send = button(doc, { id: action, label: actionLabel, variant: 'primary' });
    cancel.addEventListener('click', closeSheet);
    send.addEventListener('click', () => { void onSend(input.control.value.trim()); });
    sheetNode = sheet(doc, {
      title,
      children: [el(doc, 'div', { className: 'rp-sheet__body' }, [input.root, el(doc, 'div', { className: 'rp-foot rp-foot--sheet' }, [cancel, send])])],
      onDismiss: closeSheet,
    });
    container.appendChild(sheetNode);
    input.control.focus();
  }

  function mount(host, params = {}) {
    container = host;
    key = String(params.key || '');
    finished = false;
    busy = false;
    controls.length = 0;
    const doc = host.ownerDocument;
    clear(host);
    const item = find();
    noteNode = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' } });
    if (!item) {
      finished = true;
      noteNode.textContent = noticeText('answered', jt);
      host.appendChild(el(doc, 'div', { className: 'rp-body' }, [noteNode]));
      state.set({ notice: 'answered' });
      nav.back();
      return;
    }
    // Whether the chat is in the phone's list now: if it was and is not when the item goes, the chat is gone, not answered.
    const inList = () => state.get().sessions.some((row) => row.session_id === item.session_id);
    listed = inList();
    nav.setHeader({ title: item.session_title || jt('remote.pwa.inbox.untitled', 'Untitled chat'), sub: subtitle });
    const helpers = {
      doc,
      run,
      openSheet: (options) => openSheet(doc, options),
      track: (node, { locked = false } = {}) => { if (locked) node.dataset.locked = 'true'; controls.push(node); return node; },
      send: (request) => run(() => sendAnswer({ state, transport }, item, request)),
    };
    const { body, foot } = build(item, helpers);
    host.appendChild(el(doc, 'div', { className: 'rp-body' }, [...body, noteNode]));
    host.appendChild(el(doc, 'div', { className: 'rp-foot rp-foot--stack' }, foot));
    unsubscribe = state.subscribe(() => {
      if (finished || !container || find()) return;
      finished = true;
      const kind = listed && !inList() ? 'gone' : 'answered';
      showNote(noticeText(kind, jt));
      state.set({ notice: kind });
      leave();
    });
  }

  function unmount() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    container = null;
    sheetNode = null;
  }

  return Object.freeze({ mount, unmount });
}

function whereLine(item, jt) {
  const chat = item.session_title || jt('remote.pwa.inbox.untitled', 'Untitled chat');
  const parts = [jt('remote.pwa.approval.in', 'In: {chat}', { chat })];
  if (item.kind === 'parked' && Number.isSafeInteger(item.parked_at)) {
    parts.push(jt('remote.pwa.inbox.waitedSince', 'waited since {time}', { time: formatClock(item.parked_at) }));
  }
  return parts.join(' · ');
}

function createApprovalView(ctx) {
  const { jt } = ctx;
  return createItemScreen(ctx, {
    subtitle: jt('remote.pwa.approval.waiting', 'Jenny is waiting on you'),
    build(item, { doc, track, send, openSheet }) {
      const info = describeItem(item, jt);
      const diff = item.kind === 'approval' && item.diff && typeof item.diff === 'object' ? item.diff : null;
      const exact = exactOf(item);
      const command = item.kind === 'parked' ? String(item.preview || '') : String(item.summary || '');
      const body = [el(doc, 'p', { className: 'rp-what', text: info.what })];
      if (item.reason) body.push(el(doc, 'p', { className: 'rp-why', text: item.reason }));
      if (diff) {
        body.push(renderDiff(doc, diff, jt, { allowWrap: true }));
        body.push(el(doc, 'p', {
          className: 'rp-note',
          text: `${diff.path_label} · ${jt('remote.pwa.inbox.counts', '+{added} −{removed}', { added: diff.added, removed: diff.removed })}`,
        }));
      } else if (exact && exact.fields.length) {
        for (const field of exact.fields) {
          if (exact.fields.length > 1) body.push(el(doc, 'p', { className: 'rp-note', text: field.name }));
          body.push(el(doc, 'pre', { className: 'rp-code', text: field.text }));
        }
        if (exact.sensitive) {
          body.push(el(doc, 'p', { className: 'rp-note', data: { role: 'hidden-contents' }, text: hiddenSummaryText(exact.hidden, jt) }));
        }
      } else if (command) {
        body.push(el(doc, 'pre', { className: 'rp-code', text: command }));
      } else {
        body.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.approval.noDetails', 'No details came with this one.') }));
      }
      body.push(el(doc, 'p', { className: 'rp-note', text: whereLine(item, jt) }));
      body.push(el(doc, 'p', { className: 'rp-note', data: { role: 'desk-only' }, text: jt('remote.pwa.approval.alwaysOnDesktop', '“Always allow” is set on the desktop, not from a phone.') }));
      const whole = (!exact || exact.complete) && !(diff && diff.truncated === true && diff.sensitive !== true);
      if (exact && !exact.complete) body.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.approval.tooLong', 'This command is too long to show whole here, so it can only be allowed on your PC.') }));
      const canAllow = item.can_allow !== false && whole;
      if (item.can_allow === false) body.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.inbox.allowOnPc', 'This one can only be allowed on your PC.') }));
      const deny = track(button(doc, { id: 'deny', label: jt('remote.pwa.inbox.deny', 'Deny') }));
      const allow = track(button(doc, {
        id: 'allow-once', label: jt('remote.pwa.inbox.allowOnce', 'Allow once'), variant: 'primary', disabled: !canAllow,
      }), { locked: !canAllow });
      deny.addEventListener('click', () => { void send(answerRequest(item, 'deny')); });
      allow.addEventListener('click', () => { void send(answerRequest(item, 'approve_once')); });
      const foot = [deny, allow];
      // Live and parked approvals both take guidance (parked since R5.3).
      const why = track(button(doc, { id: 'deny-guided', label: jt('remote.pwa.approval.denyWhy', 'Deny and say why'), variant: 'ghost' }));
      why.addEventListener('click', () => openSheet({
        title: jt('remote.pwa.approval.denyWhy', 'Deny and say why'),
        label: jt('remote.pwa.approval.guidanceLabel', 'What should Jenny do instead?'),
        id: 'rp-guidance',
        action: 'send-guidance',
        actionLabel: jt('remote.pwa.inbox.deny', 'Deny'),
        onSend: (text) => (text ? send(answerRequest(item, 'deny_guided', text)) : undefined),
      }));
      foot.push(why);
      return { body, foot };
    },
  });
}

function createPlanView(ctx) {
  const { jt } = ctx;
  return createItemScreen(ctx, {
    subtitle: jt('remote.pwa.plan.waiting', 'Jenny has a plan for you'),
    build(item, { doc, track, send, openSheet }) {
      const base = {
        session_id: item.session_id, stream_id: item.stream_id, approval_id: item.approval_id, decision_revision: item.decision_revision,
      };
      const body = [
        el(doc, 'p', { className: 'rp-what', text: jt('remote.pwa.plan.heading', 'Review a plan') }),
      ];
      if (item.summary) {
        const planBody = el(doc, 'div', { className: 'rp-msg rp-md', data: { role: 'plan-body' } });
        planBody.appendChild(renderMarkdown(doc, item.summary, { jt }));
        body.push(planBody);
      } else {
        body.push(el(doc, 'p', { className: 'rp-why', text: jt('remote.pwa.plan.noSummary', 'Open the chat on your PC to read the whole plan.') }));
      }
      const build = track(button(doc, { id: 'plan-approve', label: jt('remote.pwa.plan.build', 'Build it'), variant: 'primary' }));
      const hold = track(button(doc, { id: 'plan-hold', label: jt('remote.pwa.plan.hold', 'Keep for later') }));
      const revise = track(button(doc, { id: 'plan-revise', label: jt('remote.pwa.plan.revise', 'Keep planning'), variant: 'ghost' }));
      build.addEventListener('click', () => { void send({ operation: 'plan.decide', params: { ...base, decision: 'approve' } }); });
      hold.addEventListener('click', () => { void send({ operation: 'plan.decide', params: { ...base, decision: 'hold' } }); });
      revise.addEventListener('click', () => openSheet({
        title: jt('remote.pwa.plan.revise', 'Keep planning'),
        label: jt('remote.pwa.plan.feedbackLabel', 'What should change in the plan?'),
        id: 'rp-feedback',
        action: 'send-feedback',
        actionLabel: jt('remote.pwa.plan.sendFeedback', 'Send'),
        onSend: (text) => (text ? send({ operation: 'plan.decide', params: { ...base, decision: 'revise', feedback: text } }) : undefined),
      }));
      return { body, foot: [build, hold, revise] };
    },
  });
}

function createQuestionView(ctx) {
  const { jt } = ctx;
  return createItemScreen(ctx, {
    subtitle: jt('remote.pwa.question.waiting', 'Jenny has a question'),
    build(item, { doc, track, send }) {
      const picks = new Map();
      const typed = new Map();
      const sendButton = track(button(doc, { id: 'send-answers', label: jt('remote.pwa.question.send', 'Send answers'), variant: 'primary' }), { locked: true });
      const decline = track(button(doc, { id: 'decline-questions', label: jt('remote.pwa.question.decline', 'Skip these'), variant: 'ghost' }));
      const answered = (question) => (picks.get(question.id)?.size > 0) || Boolean((typed.get(question.id) || '').trim());
      const refresh = () => {
        const ready = item.questions.every(answered);
        sendButton.dataset.locked = ready ? 'false' : 'true';
        sendButton.disabled = !ready;
      };
      const body = [];
      item.questions.forEach((question, index) => {
        picks.set(question.id, new Set());
        body.push(el(doc, 'p', { className: 'rp-what', text: question.prompt }));
        const options = el(doc, 'div', { className: 'rp-options' });
        for (const option of question.options) {
          const choice = button(doc, {
            plain: true, className: 'rp-row rp-option', dataset: { 'option-id': option.id }, ariaPressed: false, label: option.label,
          });
          choice.addEventListener('click', () => {
            const chosen = picks.get(question.id);
            if (question.multi_select) {
              if (chosen.has(option.id)) chosen.delete(option.id); else chosen.add(option.id);
            } else {
              chosen.clear();
              chosen.add(option.id);
              for (const other of options.children) other.setAttribute('aria-pressed', 'false');
            }
            choice.setAttribute('aria-pressed', chosen.has(option.id) ? 'true' : 'false');
            refresh();
          });
          options.appendChild(choice);
        }
        body.push(options);
        if (question.options.length === 0 || question.allow_other === true) {
          const text = field(doc, {
            id: `rp-answer-${index}`,
            ariaLabel: question.options.length ? jt('remote.pwa.question.other', 'Something else') : jt('remote.pwa.question.answer', 'Your answer'),
            placeholder: question.options.length ? jt('remote.pwa.question.other', 'Something else') : jt('remote.pwa.question.answer', 'Your answer'),
          });
          text.control.addEventListener('input', () => { typed.set(question.id, text.control.value); refresh(); });
          body.push(text.root);
        }
      });
      sendButton.addEventListener('click', () => {
        const answers = item.questions.map((question) => {
          const chosen = [...picks.get(question.id)];
          const other = (typed.get(question.id) || '').trim();
          const base = { question_id: question.id };
          if (question.options.length === 0) return { ...base, answer: other };
          const answer = question.multi_select ? chosen : (chosen[0] || '');
          return other ? { ...base, answer, other } : { ...base, answer };
        });
        void send({
          operation: 'questions.answer',
          params: { session_id: item.session_id, stream_id: item.stream_id, question_ref: item.question_ref, answers },
        });
      });
      decline.addEventListener('click', () => {
        void send({ operation: 'questions.decline', params: { session_id: item.session_id, stream_id: item.stream_id, question_ref: item.question_ref } });
      });
      refresh();
      return { body, foot: [sendButton, decline] };
    },
  });
}

module.exports = {
  createApprovalView, createPlanView, createQuestionView,
};
