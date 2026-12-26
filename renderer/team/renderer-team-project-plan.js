/* Team tab: plan mode in a shared conversation (row 175 item 7, D14). The Plan chip beside Tools (`conversationPreferences` `plan_mode`);
 * the plan in Jenny's row as the local plan document, read-only, with Keep planning, Looks good, not yet and Build it for any writer
 * viewing (`conversationDecide` `plan_decision`), then the local receipt (an accepted plan keeps Build it while plan mode is on); in
 * Jenny's work a one-line receipt. The plan's approval is kept out of the generic cards (`visible`) and its plan_document message
 * blanked for the timeline (`blank`). `o` is the conversation's reads and calls (renderer-team-project-conversation.js): `root` and
 * `idPrefix` are its own, so the feedback field's id is the conversation's and no lookup leaves its root.
 *
 * Keep planning (H21.2) opens a small field with Send and Cancel; Escape in the field cancels too, back to the three decisions with the
 * focus on Keep planning. What was typed is kept by approval until the plan is decided: a refusal, a redraw and a Cancel keep it.
 * Plan mode switches with Shift+Tab or Alt+P from the message box, as the local composer's run mode does (renderer-plan-mode-shortcut.js):
 * not on a repeat, with Ctrl or Meta, and Shift+Tab with Alt is the browser's. Audit X3: nor during an IME composition, for a reader, or
 * while a list or popover of the box is open (`o.popOpen()`); a switch is said in the polite region (`o.announce(text)`); Escape in the
 * field (no popover open) lets the next Shift+Tab move the focus back, once; any other key or leaving the field ends that. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-turn-adapter'), require('../features/renderer-plan-document'));
    return;
  }
  root.rendererTeamProjectPlan = factory(root.rendererTeamProjectColumn, root.rendererTeamTurnAdapter, root.rendererPlanDocument);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, adapter, planDocs) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || ((k, d, p) => (p ? String(d).replace(/\{(\w+)\}/g, (m, n) => (Object.hasOwn(p, n) ? String(p[n]) : m)) : d));
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const chipOf = (o) => ((globalThis.inventory || {}).chip || require('../inventory/chip'))(o);
  const fieldOf = (o) => (globalThis.inventoryTextField || require('../inventory/text-field'))(o);

  const KINDS = new Set(['approved', 'accepted', 'rejected']);
  const DECISION = { 'plan-build': 'approved', 'plan-accept': 'accepted', 'plan-send': 'rejected' };
  const FEEDBACK_MAX = 800;
  const ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h8M5 8h8M5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01"/></svg>';
  const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph']);
  const isPlanApproval = (a) => Boolean(a) && a.tool_name === 'exit_plan_mode';
  const isPlanMessage = (m) => Boolean(m) && m.kind === 'plan_document';
  const who = (text) => '<p class="tool-approval-who" dir="auto">' + escapeHtml(text) + '</p>';

  function createPlan(o) {
    const answered = new Set(); // decided here, until a snapshot stops listing them
    const decisions = new Map(); // approval id -> { by, at, kind }
    const forms = new Set(); // approval ids with Keep planning's feedback field open
    const drafts = new Map(); // approval id -> the feedback typed so far
    const feedbackId = (o.idPrefix || '') + 'teamPlanFeedback';
    const feedbackIn = (scope) => (scope || o.root).querySelector('[id="' + feedbackId + '"]');
    const lost = new Map(); // approval id -> a refusal's sentence
    const busy = new Set();
    const memo = { src: null, out: null, plans: [] };
    const blanks = { src: null, out: null };
    let pairing = { rev: -1, held: null, list: [] };
    let overlay = null; // { base, on }: what the host accepted, until the next snapshot
    let rev = 0;
    let passBack = false; // X3: Escape was pressed in the field; the next Shift+Tab is the browser's
    const bump = () => { rev += 1; };
    const redraw = () => { bump(); o.redraw(); };

    function visible(snap) {
      if (!snap || !Array.isArray(snap.pending_approvals)) return snap;
      if (memo.src !== snap) {
        const plans = snap.pending_approvals.filter(isPlanApproval);
        for (const id of [...answered]) if (!plans.some((a) => a.approval_id === id)) answered.delete(id);
        for (const id of [...drafts.keys()]) if (!plans.some((a) => a.approval_id === id)) drafts.delete(id);
        Object.assign(memo, { src: snap, plans, out: plans.length ? { ...snap, pending_approvals: snap.pending_approvals.filter((a) => !isPlanApproval(a)) } : snap });
        bump();
      }
      return memo.out;
    }
    const waitingList = () => { visible(o.snapshot()); return memo.plans.filter((a) => !answered.has(a.approval_id)); };
    function blank(list) {
      if (blanks.src !== list) Object.assign(blanks, { src: list, out: Array.isArray(list) && list.some(isPlanMessage) ? list.map((m) => (isPlanMessage(m) ? { ...m, content: '' } : m)) : list });
      return blanks.out;
    }
    const docsOf = (list) => (Array.isArray(list) ? list.map((m) => adapter.planOf(m)).filter(Boolean) : []);
    // A waiting approval and its plan_document: by approval id, by call id, else the newest one pending (not certain).
    function pairs() {
      const waiting = waitingList();
      const held = blank(o.messages());
      if (pairing.rev === rev && pairing.held === held) return pairing.list;
      const all = docsOf(held);
      const list = waiting.map((a) => ({ a, doc: all.find((d) => d.plan.approval_id === a.approval_id) || all.find((d) => a.call_id && d.plan.tool_call_id === a.call_id)
        || all.findLast((d) => d.plan.state === 'pending') || null }));
      pairing = { rev, held, list };
      return list;
    }

    const mayDecide = () => o.role() !== 'reader';
    // Row 223 Phase 2: the plan's side-thread link under its card (the conversation's column words it; '' on the Board).
    const threadFoot = (id, repliesOnly) => (typeof o.threadFoot === 'function' ? String(o.threadFoot(id, repliesOnly) || '') : '');
    // Row 223 closeout (L74): a decided plan also shows the foot of its approval's own thread, there only when that thread has replies.
    const approvalFoot = (id) => (typeof o.approvalFoot === 'function' && id ? String(o.approvalFoot(id) || '') : '');
    function on() {
      const base = o.snapshot();
      return overlay && overlay.base === base ? overlay.on : Boolean(base && base.session && base.session.plan_mode === true);
    }
    function gate() {
      if (!mayDecide()) return jt('team.plan.reader', 'Only writers and admins can change plan mode.');
      if (waitingList().length) return jt('team.plan.waits', 'A plan is waiting for a decision. Decide it first.');
      return o.running() ? jt('team.plan.running', 'Changes apply from the next turn.') : '';
    }
    function chipHtml() {
      const reason = gate();
      const isOn = on();
      const title = jt('team.plan.title', 'Plan mode: Jenny plans first and changes nothing until a plan is accepted. It applies to everyone in this conversation.')
        + ' ' + (reason || jt('team.plan.shortcutAlt', 'Shift+Tab or Alt+P switches it.'));
      const button = chipOf({ domId: (o.idPrefix || '') + 'teamConvPlanChip', label: jt('team.plan.chip', 'Plan'), iconHtml: ICON, pressed: isOn, title, className: 'composer-plan-chip' });
      return '<span class="team-conv-ctl team-conv-ctl--plan">' + button.replace(/^<(\w+)/, '<$1 data-plan-chip aria-keyshortcuts="Shift+Tab Alt+P"' + (!isOn ? ' data-chip-idle="true"' : '') + (reason ? ' aria-disabled="true"' : '')) + '</span>';
    }
    async function setPlan(next) {
      const answer = await o.change({ plan_mode: next });
      const base = o.snapshot();
      if (!answer || !answer.ok || !base) return false;
      overlay = { base, on: next };
      bump();
      return true;
    }
    async function toggle() {
      if (gate()) return;
      if (await setPlan(!on()) && typeof o.announce === 'function') o.announce(on() ? jt('team.plan.announceOn', 'Plan mode on') : jt('team.plan.announceOff', 'Plan mode off'));
      redraw();
    }

    function decisionsHtml(id) {
      const button = (action, label, variant) => column.button(action, label, { variant, disabled: busy.has(id), dataset: { 'approval-id': id } });
      const keep = jt('team.plan.keepPlanning', 'Keep planning');
      if (forms.has(id)) {
        return fieldOf({ id: feedbackId, label: jt('team.plan.feedbackLabel', 'What should change?'), placeholder: jt('team.plan.feedbackPlaceholder', 'Optional feedback'),
          multiline: true, rows: 2, maxLength: FEEDBACK_MAX, value: drafts.get(id) || '', disabled: busy.has(id), dataset: { 'plan-feedback': id } })
          + '<span class="plan-document__actions-group">' + button('plan-send', keep, 'primary') + button('plan-keep-cancel', jt('team.projects.cancel', 'Cancel'), 'ghost') + '</span>';
      }
      return '<span class="plan-document__actions-group">' + button('plan-keep', keep, 'ghost') + button('plan-accept', jt('team.plan.looksGoodNotYet', 'Looks good, not yet'), 'ghost')
        + '</span><span class="plan-document__actions-group">' + button('plan-build', jt('team.plan.buildIt', 'Build it'), 'primary') + '</span>';
    }
    function whoLine(prompter, reader) {
      const name = (prompter && column.clean(o.nameOf(prompter), 64)) || jt('team.plan.someone', 'Someone');
      return who(jt('team.plan.made', '{name}’s turn made this plan.', { name }) + ' ' + (reader ? jt('team.plan.readerDecides', 'A writer in this project decides it.')
        : jt('team.plan.anyWriter', 'Anyone who can write in this project and is viewing this conversation can decide it.')));
    }
    function pendingHtml(a, doc) {
      const reader = !mayDecide();
      const base = doc ? doc.plan : { title: column.plain(a.summary, 120), steps: [] };
      // Row 249: read-only from the document's own options (no editing hooks; the decisions are Team's), never patched after.
      const note = lost.get(a.approval_id);
      const tailHtml = whoLine(a.prompter_member_id, reader) + (note ? '<p class="team-set-note" role="status">' + escapeHtml(note) + '</p>' : '');
      return planDocs.fullDocumentMarkup({ ...base, state: 'pending', approval_id: a.approval_id, tool_call_id: a.call_id || '' },
        { escapeHtml, readOnly: true, actions: reader ? false : decisionsHtml(a.approval_id), tailHtml });
    }
    const receiptHtml = (plan, label) => planDocs.collapsedReceiptMarkup(plan, { escapeHtml, stateLabel: label, buildSlot: false });
    function labelOf(state, rec) {
      if (!rec || !rec.at) return '';
      const p = { name: column.clean(o.nameOf(rec.by), 64), time: rec.at };
      if (state === 'accepted') return jt('team.plan.acceptedBy', 'Accepted by {name} · {time} · not built', p);
      return state === 'approved' ? jt('team.plan.approvedBy', 'Approved by {name} · {time}', p) : '';
    }
    const newest = () => docsOf(blank(o.messages())).pop() || null;
    // Why a send cannot go now (the box's own conditions), or ''.
    function sendBlock() {
      const state = typeof o.blocked === 'function' ? o.blocked() : '';
      if (state === 'model') return jt('team.plan.buildModel', 'The picked model is offline. Pick another model or use the team default.');
      if (state === 'nogpu') return jt('team.plan.buildNoGpu', 'No shared GPU can answer now. Build it when one is online.');
      return state ? (state === 'offline' ? jt('team.plan.buildOffline', 'The team is offline. Build it when the host is back.') : jt('team.plan.buildReconnecting', 'Reconnecting. Build it when the team is back.')) : '';
    }
    // Build it: the newest accepted plan, while plan mode is on.
    function buildHtml(doc) {
      const last = newest();
      if (!mayDecide() || !last || last.id !== doc.id || !on()) return '';
      const build = jt('team.plan.buildIt', 'Build it');
      const why = o.running() ? jt('team.plan.buildWait', 'Wait for the turn to end.') : sendBlock();
      return '<div class="team-plan-act">' + column.button('plan-build-accepted', build, { variant: 'primary', disabled: Boolean(why) || busy.has('build'), title: why || build })
        + '</div>';
    }
    // A restored plan_document carries no decider; the conversation's approval receipts do. The approval id decides; a call id
    // (unique only within one request) is used only when no receipt carries the approval id.
    function receiptOf(p) {
      const snap = o.snapshot();
      const list = (snap && Array.isArray(snap.receipts) ? snap.receipts : []).filter((r) => r && r.tool_name === 'exit_plan_mode' && r.approver_member_id);
      const byApproval = p.approval_id ? list.filter((r) => r.approval_id === p.approval_id) : [];
      const r = (byApproval.length ? byApproval : list.filter((x) => p.tool_call_id && !x.approval_id && x.call_id === p.tool_call_id)).pop();
      return r ? { by: r.approver_member_id, at: o.timeText(r.decided_at), kind: '' } : null;
    }
    function decidedHtml(doc, build) {
      const p = doc.plan;
      const rec = decisions.get(p.approval_id) || (p.decided_by ? { by: p.decided_by, at: o.timeText(p.decided_at), kind: '' } : null) || receiptOf(p);
      const state = p.state === 'pending' && rec && rec.kind ? rec.kind : p.state;
      // Keep planning's words stay readable with the plan they answered.
      const asked = p.feedback && p.feedback !== '<no feedback given>' ? who(jt('team.plan.askedFor', 'Asked for: {text}', { text: p.feedback })) : '';
      return receiptHtml({ ...p, state, ...(asked ? { feedback: '' } : {}) }, labelOf(state, rec)) + asked + (build && state === 'accepted' ? buildHtml(doc) : '');
    }
    // `part`: 'pop' (the work panel), 'foot' (under Jenny's words: the plan still waiting, and the last plan's thread link) or 'above'
    // (decided plans' receipts, above them, in order). `last`: only the turn's last plan offers Reply in thread; an earlier one shows its replies alone.
    function rowOf(doc, part, last) {
      const pop = part === 'pop';
      const pair = pairs().find((p) => p.doc && p.doc.id === doc.id);
      if (pair) {
        if (pop) return receiptHtml(doc.plan, jt('team.plan.popWaits', 'Waiting for a decision'));
        return part === 'foot' ? pendingHtml(pair.a, doc) + threadFoot(doc.id) : '';
      }
      const rec = decisions.get(doc.plan.approval_id);
      if (doc.plan.state === 'pending' && !(rec && rec.kind)) return '';
      if (part === 'foot') return last ? threadFoot(doc.id) : '';
      return decidedHtml(doc, !pop) + (pop ? '' : (last ? '' : threadFoot(doc.id, true)) + approvalFoot(doc.plan.approval_id));
    }
    const inItem = (item, part) => (item && item.kind === 'turn' ? docsOf(item.messages).map((d, i, all) => rowOf(d, part, i === all.length - 1)).join('') : '');

    function record(id, by, kind) {
      decisions.set(id, { by, at: o.time(), kind: KINDS.has(kind) ? kind : '' });
    }
    // `scope` is the clicked plan's own element: the Team tab and the Board column may each show this conversation.
    async function decide(a, kind, scope) {
      const id = a.approval_id;
      if (!mayDecide() || busy.has(id)) return;
      const field = feedbackIn(scope);
      const text = String(field ? field.value : drafts.get(id) || '').trim().slice(0, FEEDBACK_MAX);
      busy.add(id);
      lost.delete(id);
      redraw();
      const answer = await o.decide({ stream_id: a.stream_id, approval_id: id, decision_revision: a.decision_revision, approved: true, plan_decision: kind,
        ...(kind === 'rejected' && text ? { feedback: text } : {}) }); // no feedback: the tool says so itself
      if (!answer) return;
      busy.delete(id);
      if (answer.ok) { answered.add(id); record(id, o.me(), kind); forms.delete(id); drafts.delete(id); } else lost.set(id, o.errorText(answer.error));
      redraw();
    }
    async function build() {
      if (!mayDecide() || o.running() || sendBlock() || busy.has('build') || !newest()) return;
      busy.add('build');
      redraw();
      if (await setPlan(false)) await o.send(jt('team.plan.buildPrompt', 'Build the accepted plan.'));
      busy.delete('build');
      redraw();
    }

    function act(action, id, scope) {
      const a = waitingList().find((p) => p.approval_id === id);
      if (action === 'plan-build-accepted') void build();
      else if (a && DECISION[action]) void decide(a, DECISION[action], scope);
      else if (a && action === 'plan-keep') {
        forms.add(id);
        redraw();
        const field = feedbackIn();
        if (field) field.focus({ preventScroll: true });
      } else if (a && action === 'plan-keep-cancel') cancel(id);
    }
    // Back to the three decisions, the focus on Keep planning; the typed words stay for the next time.
    function cancel(id) {
      if (!forms.delete(id)) return;
      redraw();
      const again = Array.from(o.root.querySelectorAll('[data-project-action="plan-keep"]')).find((b) => b.dataset.approvalId === id);
      if (again) again.focus({ preventScroll: true });
    }
    function input(event) {
      const id = event.target && event.target.dataset ? event.target.dataset.planFeedback : '';
      if (!id) return false;
      drafts.set(id, String(event.target.value || '').slice(0, FEEDBACK_MAX));
      return true;
    }
    function click(event) {
      const t = event.target && event.target.closest ? event.target : null;
      const chip = t && t.closest('[data-plan-chip]');
      if (chip) { if (!chip.hasAttribute('aria-disabled')) void toggle(); return true; }
      const b = t && t.closest('[data-project-action^="plan-"]');
      if (!b) return false;
      if (!b.disabled) act(b.dataset.projectAction, b.dataset.approvalId, b.closest('.plan-document'));
      return true;
    }
    // Escape in the feedback field cancels it; Shift+Tab or Alt+P in the message box switches plan mode (the local composer's keys).
    function key(event, field) {
      const feedback = event.target && event.target.dataset ? event.target.dataset.planFeedback : '';
      if (feedback && (event.key === 'Escape' || event.key === 'Esc')) { event.preventDefault(); event.stopPropagation(); cancel(feedback); return true; }
      if (event.target !== field) return false;
      const popOpen = () => typeof o.popOpen === 'function' && o.popOpen(); // a query of the box: asked only for the keys that need it
      if (event.key === 'Escape' || event.key === 'Esc') { passBack = !popOpen(); return false; }
      const tab = event.key === 'Tab' && event.shiftKey && !event.altKey;
      if (!MODIFIERS.has(event.key) && passBack) { passBack = false; if (tab) return false; }
      if (!(tab || (event.altKey && String(event.key).toLowerCase() === 'p'))) return false;
      if (event.repeat || event.defaultPrevented || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229 || popOpen() || gate()) return false;
      event.preventDefault();
      void toggle();
      return true;
    }
    function decided(event) {
      const id = event && event.approval_id;
      visible(o.snapshot());
      if (!id || !(decisions.has(id) || memo.plans.some((a) => a.approval_id === id))) return false;
      if (event.approved === true && !decisions.has(id)) record(id, event.approver_member_id || '', event.plan_decision);
      answered.add(id);
      redraw();
      return true;
    }

    return {
      visible, blank, on, click, key, input, decided,
      blur(event) { if (event && event.target && event.target.matches && event.target.matches('[data-project-input="prompt"]')) passBack = false; },
      version: () => { visible(o.snapshot()); return rev + ':' + (on() ? sendBlock() : ''); }, // Build it's reason is part of the row
      aboveHtml: (item) => inItem(item, 'above'),
      footHtml: (item) => inItem(item, 'foot'),
      popHtml: (item) => inItem(item, 'pop'),
      cardsHtml: () => pairs().filter((p) => !p.doc).map((p) => pendingHtml(p.a, null)).join(''),
      join: (parts) => ({ ...parts, tools: parts.tools + chipHtml() }),
      box: () => ({ planOn: on(), planWaits: waitingList().length > 0 }),
    };
  }

  return { createPlan };
});
