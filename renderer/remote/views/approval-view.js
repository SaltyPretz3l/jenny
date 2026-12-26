'use strict';

// The screens a waiting item opens (row 229, phone C5): an approval or a parked approval with its command or
// diff, a question, and a plan decision. A phone with Full control also gets Always allow with the rule it makes, the
// rest of a card too long to show at once, and a plan built in Auto. If the PC or another phone answered first, the screen says so and returns to the list.
const {
  el, clear, button, field, formatClock,
} = require('../remote-dom');
const { openSheet: openBottomSheet } = require('../remote-overlay');
const { renderDiff } = require('./diff-view');
const { renderMarkdown } = require('../remote-markdown');
const {
  describeItem, exactOf, hiddenSummaryText, itemKey, answerRequest, textRequest, sendAnswer, noticeText, refusalText, toolWords,
} = require('./inbox-view');

const hasFull = (state) => state.get().full?.state === 'on';

// What a rule from this card would let Jenny do again, in the words of the PC's own card.
function ruleWords({ kind, text }, jt) {
  if (kind === 'prefix') return jt('remote.pwa.approval.rulePrefix', 'Commands in this project that start with {text}', { text });
  if (kind === 'exact') return jt('remote.pwa.approval.ruleExact', 'This exact command in this project');
  if (kind === 'python') return jt('remote.pwa.approval.rulePython', 'Running Python, for the rest of this chat');
  if (kind === 'path') return jt('remote.pwa.approval.rulePath', 'This tool on {text}', { text });
  return jt('remote.pwa.approval.ruleTool', 'Every use of {text}', { text: toolWords(text, jt) });
}

// A card's fields as the PC names them. A name with no words here is an argument's own name.
function fieldWords(name, jt) {
  if (name === 'program') return jt('remote.pwa.approval.program', 'Program');
  if (name === 'program_path') return jt('remote.pwa.approval.programPath', 'Program file');
  if (name === 'site') return jt('remote.pwa.approval.site', 'Site');
  if (name === 'page') return jt('remote.pwa.approval.page', 'Page');
  if (name === 'button') return jt('remote.pwa.approval.button', 'Button');
  if (name === 'chat') return jt('remote.pwa.approval.chat', 'Chat');
  if (name === 'title') return jt('remote.pwa.approval.title', 'Title');
  if (name === 'steps') return jt('remote.pwa.approval.steps', 'Steps');
  if (name === 'project') return jt('remote.pwa.approval.project', 'Project');
  return name.replace(/_/g, ' ');
}

// Show all: the card's whole text, one part for each tap, in one block. `onWhole` runs once the last part is on screen.
function createShowAll(doc, item, { transport, jt, onWhole }) {
  const text = el(doc, 'pre', { className: 'rp-code rp-code--plain', data: { role: 'whole-text' } });
  const problem = el(doc, 'p', { className: 'rp-note', attrs: { role: 'status' } });
  const more = button(doc, { id: 'show-all', label: jt('remote.pwa.approval.showAll', 'Show all of it') });
  text.hidden = true;
  let next = 0;
  more.addEventListener('click', async () => {
    more.disabled = true;
    more.setAttribute('aria-busy', 'true');
    problem.textContent = '';
    try {
      const request = textRequest(item, next);
      const answer = await transport.command(request.operation, request.params);
      text.hidden = false;
      text.appendChild(doc.createTextNode(answer.text));
      next += 1;
      if (next >= answer.parts) { more.remove(); onWhole(); return; }
      more.textContent = jt('remote.pwa.approval.showMore', 'Show more ({part} of {parts})', { part: next + 1, parts: answer.parts });
    } catch (error) {
      problem.textContent = refusalText(error && error.reason, jt);
    }
    more.disabled = false;
    more.removeAttribute('aria-busy');
  });
  return [text, problem, more];
}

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
  // The answer button last tapped: it is the one that says it is busy.
  let pressed = null;
  let openedSheet = null;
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
    for (const control of controls) {
      control.disabled = value || control.dataset.locked === 'true';
      if (value && control === pressed) control.setAttribute('aria-busy', 'true'); else control.removeAttribute('aria-busy');
    }
  }

  function track(node, { locked = false } = {}) {
    if (locked) node.dataset.locked = 'true';
    node.addEventListener('click', () => { pressed = node; });
    controls.push(node);
    return node;
  }

  function closeSheet() {
    if (openedSheet) openedSheet.close();
    openedSheet = null;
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
    openedSheet = openBottomSheet(doc, container, {
      title,
      children: [el(doc, 'div', { className: 'rp-sheet__body' }, [input.root, el(doc, 'div', { className: 'rp-foot rp-foot--sheet' }, [cancel, send])])],
    });
    input.control.focus();
  }

  function mount(host, params = {}) {
    container = host;
    key = String(params.key || '');
    finished = false;
    busy = false;
    pressed = null;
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
      track,
      busy: () => busy,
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
    closeSheet();
    container = null;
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
  const { jt, state, transport } = ctx;
  return createItemScreen(ctx, {
    subtitle: jt('remote.pwa.approval.waiting', 'Jenny is waiting on you'),
    build(item, { doc, track, send, openSheet, busy }) {
      const info = describeItem(item, jt);
      const diff = item.kind === 'approval' && item.diff && typeof item.diff === 'object' ? item.diff : null;
      const exact = exactOf(item);
      const command = item.kind === 'parked' ? String(item.preview || '') : String(item.summary || '');
      const body = [el(doc, 'p', { className: 'rp-what', text: info.what })];
      if (item.reason) body.push(el(doc, 'p', { className: 'rp-why', text: item.reason }));
      if (diff) {
        body.push(renderDiff(doc, diff, jt, { allowWrap: true }));
        body.push(el(doc, 'p', { className: 'rp-note', text: diff.path_label }));
      } else if (exact && exact.fields.length) {
        for (const field of exact.fields) {
          if (exact.fields.length > 1) body.push(el(doc, 'p', { className: 'rp-note', text: fieldWords(field.name, jt) }));
          body.push(el(doc, 'pre', { className: 'rp-code rp-code--plain', text: field.text }));
        }
        if (exact.sensitive) {
          body.push(el(doc, 'p', { className: 'rp-note', data: { role: 'hidden-contents' }, text: hiddenSummaryText(exact.hidden, jt) }));
        }
      } else if (command) {
        body.push(el(doc, 'pre', { className: 'rp-code rp-code--plain', text: command }));
      } else {
        body.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.approval.noDetails', 'No details came with this one.') }));
      }
      body.push(el(doc, 'p', { className: 'rp-note', text: whereLine(item, jt) }));
      const rule = item.always && typeof item.always === 'object' ? item.always : null;
      if (rule) body.push(el(doc, 'p', { className: 'rp-note', data: { role: 'rule' }, text: jt('remote.pwa.approval.ruleIs', 'Always allow covers: {rule}.', { rule: ruleWords(rule, jt) }) }));
      else if (!hasFull(state)) body.push(el(doc, 'p', { className: 'rp-note', data: { role: 'desk-only' }, text: jt('remote.pwa.approval.alwaysOnDesktop', '“Always allow” is set on the desktop, not from a phone.') }));
      const whole = (!exact || exact.complete) && !(diff && diff.truncated === true && diff.sensitive !== true);
      const showAll = item.show_all === true;
      if (exact && !exact.complete && !showAll) body.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.approval.tooLong', 'This command is too long to show whole here, so it can only be allowed on your PC.') }));
      const canAllow = item.can_allow !== false && whole;
      if (item.can_allow === false && !showAll) body.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.inbox.allowOnPc', 'This one can only be allowed on your PC.') }));
      const deny = track(button(doc, { id: 'deny', label: jt('remote.pwa.inbox.deny', 'Deny') }));
      const allow = track(button(doc, {
        id: 'allow-once', label: jt('remote.pwa.inbox.allowOnce', 'Allow once'), variant: 'primary', disabled: !canAllow,
      }), { locked: !canAllow });
      deny.addEventListener('click', () => { void send(answerRequest(item, 'deny')); });
      allow.addEventListener('click', () => { void send(answerRequest(item, 'approve_once')); });
      const foot = [allow, deny];
      const allows = [allow];
      if (rule) {
        const always = track(button(doc, { id: 'always-allow', label: jt('remote.pwa.approval.always', 'Always allow'), disabled: !canAllow }), { locked: !canAllow });
        always.addEventListener('click', () => { void send(answerRequest(item, 'always_allow')); });
        foot.splice(1, 0, always);
        allows.push(always);
      }
      if (showAll) {
        body.push(el(doc, 'p', { className: 'rp-note', data: { role: 'read-first' }, text: jt('remote.pwa.approval.readFirst', 'Too long to show at once. You can allow it after you have opened all of it.') }));
        body.push(...createShowAll(doc, item, {
          transport,
          jt,
          onWhole: () => { for (const control of allows) { control.dataset.locked = 'false'; control.disabled = busy(); } },
        }));
      }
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
  const { jt, state, transport } = ctx;
  return createItemScreen(ctx, {
    subtitle: jt('remote.pwa.plan.waiting', 'Jenny has a plan for you'),
    build(item, { doc, track, send, openSheet, busy }) {
      const base = {
        session_id: item.session_id, stream_id: item.stream_id, approval_id: item.approval_id, decision_revision: item.decision_revision,
      };
      const body = [
        el(doc, 'p', { className: 'rp-what', text: jt('remote.pwa.plan.heading', 'Review a plan') }),
      ];
      const exact = exactOf(item);
      if (exact) {
        for (const field of exact.fields) {
          const part = el(doc, 'div', { className: 'rp-msg rp-md', data: { role: 'plan-body' } });
          part.appendChild(renderMarkdown(doc, field.text, { jt }));
          body.push(el(doc, 'p', { className: 'rp-note', text: fieldWords(field.name, jt) }), part);
        }
      } else if (item.summary) {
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
      const foot = [build, hold, revise];
      if (hasFull(state)) {
        const locked = item.can_allow === false;
        const auto = track(button(doc, { id: 'plan-approve-auto', label: jt('remote.pwa.plan.buildAuto', 'Build it in Auto'), disabled: locked }), { locked });
        auto.addEventListener('click', () => { void send({ operation: 'plan.decide', params: { ...base, decision: 'approve_auto', input_digest: item.input_digest } }); });
        if (item.show_all === true) {
          body.push(...createShowAll(doc, item, { transport, jt, onWhole: () => { auto.dataset.locked = 'false'; auto.disabled = busy(); } }));
        }
        foot.splice(1, 0, auto);
      }
      return { body, foot };
    },
  });
}

function createQuestionView(ctx) {
  const { jt } = ctx;
  return createItemScreen(ctx, {
    subtitle: jt('remote.pwa.question.waiting', 'Jenny has a question'),
    build(item, { doc, track, send, busy }) {
      const picks = new Map();
      const typed = new Map();
      const sendButton = track(button(doc, { id: 'send-answers', label: jt('remote.pwa.question.send', 'Send answers'), variant: 'primary' }), { locked: true });
      const decline = track(button(doc, { id: 'decline-questions', label: jt('remote.pwa.question.decline', 'Skip these'), variant: 'ghost' }));
      const answered = (question) => (picks.get(question.id)?.size > 0) || Boolean((typed.get(question.id) || '').trim());
      const refresh = () => {
        const ready = item.questions.every(answered);
        sendButton.dataset.locked = ready ? 'false' : 'true';
        sendButton.disabled = !ready || busy();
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
