/* Team tab: the approvals of a shared conversation (rows 123 and 175; row 221 C1 and C2).
 *
 * `createApprovals` keeps the pending approvals, what this member asked for, the receipts, the answers remembered and
 * the line that says how a rule request of this member's was answered. It came out of
 * renderer-team-project-conversation-parts.js as it stood, so that file fits its line cap.
 *
 * Row 221: a waiting card is answered in Local Chat's own permission dock (renderer/chat/renderer-approval-dock.js),
 * mounted directly above the conversation's message box, and nowhere else. As in Chat, the running turn's region holds
 * one empty row per waiting approval with the card's markup in an attribute (`rowsHtml`); the dock mirrors those rows,
 * shows one card with "1 of N" and two arrows, and stamps the card that takes the place. Without the dock's module the
 * card is drawn where its row is, so an approval can always be answered.
 *
 * `click` is the one handler of a card's buttons. It passes over a click that lands right after a card took the place
 * (it was aimed at what stood there before), and every answer still goes through `decide`: who may answer, the single
 * answer path and the audit of prompter and approver are the host's and do not change here. "Allow all N" waits, with
 * its reason, until each of its cards has been the one shown; "Deny all" always works.
 *
 * Row 223 Phase 5 (renderer-team-approval-review.js draws the parts): a card that waits durably (`parked_approvals`) joins the dock after
 * the live ones and is answered through the same `send`, by its parked revision and its stream; Deny… opens a note box kept here (`boxes`)
 * and sent as `guidance`; a waiting Allow the host holds for a team GPU shows Resume now (`resume`); a deny of a waiting card puts the
 * guidance in the message box (`prefill`) when it is empty; the refusal team_approval_target_changed shows the card as not run.
 * L27: when the box holds a draft the guidance is kept on screen instead (`keptHtml`, drawn in the box's note area): Put in message box
 * appends it to the draft on a new line, Copy takes it to the clipboard, Dismiss ends it, and so does the next send (`dropKept`).
 *
 * Text from the host is escaped where it enters markup; a refusal is `errorText`'s sentence. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamProjectApprovals = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const REMEMBERED = 64;
  const RECEIPTS = 32;
  const OUTCOMES = 16;
  const CARD = '.approval-gap-row';
  const ANSWER = '.tool-approve-btn:not([disabled]), .tool-deny-btn:not([disabled])';
  // The card in the dock is not `pending` to the rest of the app: Local Chat's own signals read that word document-wide.
  const WAITING = 'waiting';
  const review = globalThis.rendererTeamApprovalReview || (typeof require === 'function' ? require('./renderer-team-approval-review') : null);
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);

  const remember = (map, key, value, cap = REMEMBERED) => { map.delete(key); map.set(key, value); while (map.size > cap) map.delete(map.keys().next().value); };
  const capPush = (list, item, cap) => { list.push(item); while (list.length > cap) list.shift(); };
  // The dock's module: the app's global (a boot script, and in the Team tab's own list), or under Node the file.
  let nodeDock;
  function dockModule() {
    if (globalThis.rendererApprovalDock) return globalThis.rendererApprovalDock;
    if (nodeDock === undefined) { try { nodeDock = require('../chat/renderer-approval-dock'); } catch (_error) { nodeDock = null; } }
    return nodeDock;
  }

  // `snapshot()`: the conversation's; `send(payload)`: conversationDecide, null when the view is gone; `cardHtml(a,
  // { busy, note })`, `receiptHtml(r)` and `outcomeHtml(o)`: the box's builders; `youOr(id)` says "You" for this
  // member; `acted()` runs when this member answers; `redraw()` draws the conversation again; `rules()`: the project's
  // rule requests (projectRules), null when the view is gone; `sessionId` and `projectName()`: this conversation's;
  // `offersAllow(a)`: whether the card of an approval has Allow (the batch banner never allows one that has not);
  // `clock()`: the conversation's; `say(text)`: the box's note ('' clears it), for a batch that stopped; `resume(payload)`: conversationResume,
  // null when the view is gone; `prefill(text, append)`: puts text in the message box when it is empty (with `append`, after the draft on a
  // new line), answers whether it did; `copy(button, text)`: the text to the clipboard, said on the button; `receiptFoot(approvalId)`: a receipt's thread foot.
  function createApprovals({ snapshot, send, me, mayAnswer, youOr, nameOf, errorText, timeText, cardHtml, receiptHtml, outcomeHtml, acted, redraw, rules, sessionId, projectName, offersAllow,
    clock = Date.now, say = () => {}, resume = async () => null, prefill = () => false, copy = () => {}, receiptFoot = () => '' }) {
    const answered = new Map();
    // Withdrawn live waiters (a decision naming nobody): gone from the live list, but a parked card of the same id still shows.
    const withdrawn = new Map();
    const asked = new Map(); // approval id -> { always, tool, failed }: what this member asked for
    const lost = new Map(); // approval id -> { text, revision }: the sentence of an answer that did not land, and the decision it was for
    const busy = new Set();
    const boxes = new Map(); // approval id -> { text }: the open note boxes (Deny…)
    const changed = new Map(); // approval id -> { at }: allowed here, then refused because the file changed while it waited
    const readied = new Map(); // approval id -> { by, at }: a waiting approval allowed here that the host holds for a team GPU, until the snapshot says so
    let batching = false;
    let dock = null;
    let spot = null; // where the dock goes, until it is made
    let waiting = 0; // the rows last drawn
    let loaded = false; // drawn with a snapshot before
    let arrival = false; // so a card drawn now came while the chat was open
    let last = null; // the card control that last held the keyboard: { id, key }
    let focusBox = () => {};
    const receipts = [];
    const outcomes = [];
    let keptGuidance = ''; // L27: the guidance of a deny that could not go into a box holding a draft
    const listed = () => { const now = snapshot(); return now ? now.pending_approvals : []; };
    const pending = () => listed().filter((a) => !answered.has(a.approval_id) && !withdrawn.has(a.approval_id));
    // The cards that wait durably (the host's `parked_approvals`), one the live list does not hold; an Allow this member just gave shows as held for a GPU.
    function parkedList() {
      const now = snapshot();
      if (!now || !Array.isArray(now.parked_approvals)) return [];
      const known = new Set(listed().map((a) => a.approval_id));
      return now.parked_approvals.filter((p) => !known.has(p.approval_id)).map((p) => {
        const held = readied.get(p.approval_id);
        return held && p.state === 'parked' ? { ...p, parked: true, state: 'ready_waiting_gpu', decision: { verdict: 'allow', by: held.by, at: held.at } } : { ...p, parked: true };
      });
    }
    // What the dock holds: the live approvals, then the waiting ones. `pending` stays the live ones (the turn's own line reads them).
    const docked = () => [...pending(), ...parkedList().filter((a) => !answered.has(a.approval_id))];
    const reviewMode = () => { const now = snapshot(); return (now && now.review) || null; };

    // A decision from the host (anybody's): the card goes and its receipt is drawn.
    function decided(event) {
      if (!event.approval_id) return;
      const a = [...listed(), ...parkedList()].find((p) => p.approval_id === event.approval_id);
      const mine = asked.get(event.approval_id) || null;
      lost.delete(event.approval_id);
      // A runtime withdrawal carries neither `approved` nor an approver: it names nobody.
      const outcome = event.approved === true ? 'allowed' : event.approved === false ? 'declined' : 'withdrawn';
      // A park withdraws the live waiter too (gates sweep 2026-12-08): the parked card of the same id must stay answerable.
      remember(outcome === 'withdrawn' ? withdrawn : answered, event.approval_id, true);
      const byMe = event.approver_member_id === me() && mine && outcome === 'allowed';
      // Whose turn is said only when another member answered it.
      const prompterId = event.prompter_member_id || (a && a.prompter_member_id) || '';
      capPush(receipts, { approval_id: event.approval_id, outcome, approver: event.approver_member_id ? youOr(event.approver_member_id) : jt('settings.team.activity.someone', 'Someone'),
        prompter: prompterId && prompterId !== event.approver_member_id ? nameOf(prompterId) : '', time: timeText(),
        asked: byMe && !mine.failed && mine.always === 'ask' ? mine.tool : '', rule: byMe && !mine.failed && mine.always === 'rule' ? mine.tool : '', failed: byMe ? mine.failed : '' }, RECEIPTS);
      redraw();
    }

    // A rule request answered: when it was this member's, asked from this conversation, one line says how.
    async function ruleAnswered(payload) {
      const answer = await rules();
      if (!answer || !answer.ok) return;
      const request = answer.requests.find((r) => r.request_seq === payload.request_seq);
      if (!request || request.asker_member_id !== me() || request.session_id !== sessionId) return;
      capPush(outcomes, { outcome: request.state, by: nameOf(request.answered_by), tool: request.outcome_tool || request.tool_name, folder: request.outcome_folder, reason: request.reason,
        project: projectName() }, OUTCOMES);
      redraw();
    }

    // The caret beside Allow (row 123 layout D1): the app's menu holds the always choice; picking it answers as the old always button did.
    // A second click on the caret closes its menu (`hide` answers nothing, and its onHide sets aria-expanded back).
    function openMore(caret) {
      const menu = (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu, id = caret.dataset.approvalId;
      if (!menu || (caret.getAttribute('aria-expanded') === 'true' && !menu.hide()) || !mayAnswer() || !pending().some((p) => p.approval_id === id)) return null;
      caret.setAttribute('aria-expanded', 'true');
      const anchor = (typeof caret.closest === 'function' && caret.closest('.tool-approve-split')) || caret;
      menu.show({ anchorEl: anchor, placement: 'above', className: 'team-approval-more-menu', ariaLabel: caret.getAttribute('aria-label'), restoreFocusTo: caret, onHide: () => caret.setAttribute('aria-expanded', 'false'),
        items: [{ label: caret.dataset.teamMoreLabel, description: caret.dataset.teamMoreNote, action: () => { void decide({ dataset: { approvalId: id, action: 'approve', teamAlways: caret.dataset.teamMore } }); } }] });
      return null;
    }

    // A refusal: its sentence stays on the card, except that the file changed (the card says it did not run); a waiting Allow the host
    // holds for a team GPU is shown as such, with its sentence.
    function refused(a, approved, error) {
      const reason = error && error.reason;
      if (reason === 'team_approval_target_changed') changed.set(a.approval_id, { at: timeText() });
      else lost.set(a.approval_id, { text: errorText(error), revision: a.decision_revision });
      if (a.parked && approved && reason === 'team_approval_waiting_gpu') readied.set(a.approval_id, { by: me(), at: new Date(clock()).toISOString() });
    }
    // The deny of a waiting card ended the turn: its guidance goes to the message box when that is empty, and one line says what happened.
    function deniedWaiting(guidance) {
      const put = guidance ? prefill('@Jenny ' + guidance) : false;
      if (guidance && !put) keptGuidance = guidance;
      say(put ? jt('team.review.parkedDeniedBox', 'You denied it. Jenny’s turn has ended and no model was loaded. Your guidance is in the box: send it with Ask Jenny when you are ready.')
        : keptGuidance ? jt('team.review.parkedDeniedDraft', 'You denied it. Jenny’s turn has ended and no model was loaded. Your message box has a draft, so your guidance is kept here until you use it or dismiss it.')
          : jt('team.review.parkedDenied', 'You denied it. Jenny’s turn has ended and no model was loaded.'));
    }
    // The kept guidance under the message box: its words, then Put in message box, Copy and Dismiss.
    function keptHtml() {
      if (!keptGuidance) return '';
      const act = (which, label, title, variant) => actionButton({ label, variant, size: 'sm', className: 'team-foot-btn', title, dataset: { 'kept-guidance': which } });
      return '<div class="team-kept-guidance" role="group" data-kept-guidance-note aria-label="' + escapeHtml(jt('team.review.keptGuidanceLabel', 'Your guidance for Jenny')) + '">'
        + '<p class="team-set-note team-drive__note" dir="auto">' + escapeHtml(keptGuidance) + '</p><div class="team-kept-guidance__acts">'
        + act('put', jt('team.review.guidancePut', 'Put in message box'), jt('team.review.guidancePutTitle', 'Add this guidance to the end of your draft, on a new line'), 'secondary')
        + act('copy', jt('team.review.guidanceCopy', 'Copy'), jt('team.review.guidanceCopyTitle', 'Copy this guidance'), 'ghost')
        + act('dismiss', jt('team.review.guidanceDismiss', 'Dismiss'), jt('team.review.guidanceDismissTitle', 'Throw this guidance away'), 'ghost') + '</div></div>';
    }
    function dropKept() { if (!keptGuidance) return; keptGuidance = ''; redraw(); }
    function keptClick(el) {
      const which = el.dataset.keptGuidance;
      if (which === 'copy') void copy(el, keptGuidance);
      else if (which === 'put') { if (!prefill('@Jenny ' + keptGuidance, true)) return; dropKept(); } else if (which === 'dismiss') { dropKept(); focusBox(); }
    }
    // The host took the answer. A waiting Allow the host holds for a GPU keeps its card (Resume now); every other answer ends it.
    function landed(a, answer, sent) {
      boxes.delete(a.approval_id);
      if (a.parked && sent.approved && answer.state === 'ready_waiting_gpu') readied.set(a.approval_id, { by: me(), at: new Date(clock()).toISOString() });
      else remember(answered, a.approval_id, true);
      if (a.parked && !sent.approved) deniedWaiting(sent.guidance);
      const result = answer.always_result;
      if (sent.always && result && result.ok === false) {
        const failed = errorText({ reason: result.reason });
        const mine = asked.get(a.approval_id);
        if (mine) mine.failed = failed;
        const receipt = receipts.find((r) => r.approval_id === a.approval_id);
        if (receipt) { receipt.asked = ''; receipt.rule = ''; receipt.failed = failed; }
      }
    }

    // What this member asked for is noted before the call, so a `decision_changed` that arrives first builds the
    // whole receipt; an always that did not land shows its sentence in the receipt; the card goes once answered.
    // Answers true when the host took the decision, false when it refused, null when nothing was asked.
    // `guidance-send` is a deny with the box's note; `guidance-plain` and `deny` are the plain deny. A waiting card has no always.
    async function decide(target) {
      const action = target.dataset.action;
      if (action === 'more') return openMore(target);
      const a = docked().find((p) => p.approval_id === target.dataset.approvalId);
      if (!a || !mayAnswer() || busy.has(a.approval_id)) return null;
      const approved = action === 'approve';
      const always = approved && !a.parked && target.dataset.teamAlways ? target.dataset.teamAlways : '';
      const guidance = action === 'guidance-send' ? String((boxes.get(a.approval_id) || {}).text || '').trim() : '';
      if (action === 'guidance-send' && !guidance) return null;
      remember(asked, a.approval_id, { always, tool: a.tool_name, failed: '' });
      lost.delete(a.approval_id);
      busy.add(a.approval_id);
      acted();
      redraw();
      const answer = await send({ stream_id: a.stream_id, approval_id: a.approval_id, decision_revision: a.decision_revision, approved, ...(always ? { always } : {}), ...(guidance ? { guidance } : {}) });
      if (!answer) return null;
      busy.delete(a.approval_id);
      if (answer.ok) landed(a, answer, { approved, always, guidance }); else refused(a, approved, answer.error);
      redraw();
      return answer.ok === true;
    }

    // Resume now: the host checks for a team GPU and carries on if one can run the chat. Answers like `decide`.
    async function resumeNow(target) {
      const a = docked().find((p) => p.approval_id === target.dataset.approvalId);
      if (!a || !a.parked || !mayAnswer() || busy.has(a.approval_id)) return null;
      lost.delete(a.approval_id);
      busy.add(a.approval_id);
      acted();
      redraw();
      const answer = await resume({ approval_id: a.approval_id, decision_revision: a.decision_revision });
      if (!answer) return null;
      busy.delete(a.approval_id);
      if (answer.ok) remember(answered, a.approval_id, true); else refused(a, false, answer.error);
      redraw();
      return answer.ok === true;
    }

    // Deny… opens the note box in the card; Cancel (or Escape) closes it and gives the keyboard back to Deny….
    let hostEl = null; // where the cards are when there is no dock
    const cardFor = (id) => Array.from((dock ? dock.element : hostEl || { querySelectorAll: () => [] }).querySelectorAll(CARD)).find((one) => one.getAttribute('data-tool-call-id') === id) || null;
    function openGuidance(id) {
      if (!docked().some((a) => a.approval_id === id) || !mayAnswer() || busy.has(id)) return;
      if (!boxes.has(id)) boxes.set(id, { text: '' });
      redraw();
      const area = (cardFor(id) || { querySelector: () => null }).querySelector('[data-review-field="guidance"]');
      if (area) area.focus({ preventScroll: true });
    }
    function closeGuidance(id) {
      boxes.delete(id);
      redraw();
      const deny = (cardFor(id) || { querySelector: () => null }).querySelector('[data-action="deny-guidance"]');
      if (deny) deny.focus({ preventScroll: true });
    }
    // What is typed in the box is kept as it is typed; the card is not drawn again for a keystroke.
    function onInput(event) {
      const el = event.target;
      if (!el || !el.dataset || el.dataset.reviewField !== 'guidance') return;
      const box = boxes.get(el.dataset.approvalId);
      if (!box) return;
      box.text = el.value;
      review.syncGuidance(el.closest('.team-approval-guidance'), box.text);
    }
    function onKey(event) {
      if (event.key !== 'Escape' && event.key !== 'Esc') return;
      const group = event.target && event.target.closest ? event.target.closest('.team-approval-guidance') : null;
      if (!group) return;
      event.preventDefault();
      event.stopPropagation();
      const id = group.getAttribute('data-approval-id');
      if (!busy.has(id)) closeGuidance(id);
    }
    const listening = new Set();
    function listen(el) {
      if (!el || listening.has(el)) return;
      el.addEventListener('input', onInput);
      el.addEventListener('keydown', onKey);
      listening.add(el);
    }

    // Item 15, the approvals of one turn that wait together (a stream with two or more). The batch banner's "Allow all N" and
    // "Deny all" decide each of them through `decide`, in the order they wait, one call each; the first refusal stops the rest.
    function group() {
      const byStream = new Map();
      for (const a of pending()) byStream.set(a.stream_id, [...(byStream.get(a.stream_id) || []), a]);
      return [...byStream.values()].find((list) => list.length > 1) || [];
    }
    // How many of these approvals have not yet been the card shown in the dock (the dock reads a row's id by attribute).
    const unseenIn = (list) => (dock ? dock.unseenCount(list.map((a) => ({ getAttribute: (name) => (name === 'data-tool-call-id' ? a.approval_id : null) }))) : 0);
    function batch() {
      const list = mayAnswer() ? group() : [];
      return list.length > 1 ? { count: list.length, allow: list.filter(offersAllow).length, busy: batching, unseen: unseenIn(list) } : null;
    }
    // Answers null when every one was asked (or nothing could be), else the sentence of the refusal that stopped it.
    async function decideAll(approved) {
      if (batching || !mayAnswer()) return null;
      batching = true;
      redraw();
      let stopped = null;
      for (const a of group().filter((one) => !approved || offersAllow(one))) {
        if ((await decide({ dataset: { approvalId: a.approval_id, action: approved ? 'approve' : 'deny' } })) === false) { stopped = (lost.get(a.approval_id) || {}).text || ''; break; }
      }
      batching = false;
      redraw();
      return stopped;
    }
    // The banner's two buttons. Nothing is allowed together before each card was shown; the first refusal is said in the box.
    async function decideBatch(approved) {
      if (approved && unseenIn(group())) return;
      say('');
      const stopped = await decideAll(approved);
      if (stopped !== null) say(jt('team.conv.batchStopped', 'Stopped at the first approval that was refused. {reason}', { reason: stopped }));
    }

    // ------------------------------------------------------------ the dock (row 221)

    const cardOf = (a) => cardHtml(a, { busy: busy.has(a.approval_id), note: (lost.get(a.approval_id) || {}).text || '', me: me(), nameOf, review: reviewMode(),
      guidance: boxes.get(a.approval_id) || null, changed: changed.get(a.approval_id) || null });
    // One empty row per waiting approval, its card in an attribute: what the dock mirrors. The id is the approval's.
    function rowsHtml() {
      // Docked only while there is a dock to mirror the row (or a place to make one): a card is never left undrawn.
      const api = dock || spot ? dockModule() : null;
      const list = docked();
      waiting = list.length;
      arrival = loaded;
      loaded = Boolean(snapshot());
      return list.map((a) => {
        const identity = ' data-tool-call-id="' + escapeHtml(String(a.approval_id || '')) + '"';
        const card = '<div class="approval-gap-row"' + identity + ' data-approval-status="' + WAITING + '">' + cardOf(a) + '</div>';
        return api ? api.dockedRowMarkup(identity, card) : card;
      }).join('');
    }
    // `timeline`: the region `rowsHtml` is written into; `composer`: the message box's root, which the dock stands
    // directly above; `focus()`: the conversation's own focus target; `shown()` runs when another card takes the place.
    // The dock itself is made at the first waiting approval: a conversation that never asks pays nothing for it.
    function mount(place) {
      if (typeof place.focus === 'function') focusBox = place.focus;
      spot = place;
      hostEl = place.timeline;
      listen(place.timeline);
    }
    function open() {
      const api = dockModule();
      const { timeline, composer, shown } = spot;
      spot = null;
      dock = api ? api.createApprovalDock({ chatTimeline: timeline, composerWrap: composer, now: clock }) : null;
      if (dock) listen(dock.element);
      if (!dock) { void Promise.resolve().then(redraw); return; } // no dock after all: the cards are drawn in the turn
      if (typeof shown !== 'function') return;
      dock.setShownChangeListener(shown);
      shown(); // the first card is shown by now
    }
    const keyOf = (el) => ['data-action', 'data-approval-scope', 'data-conv-act'].map((name) => el.getAttribute(name) || '').join('|');
    // After the region was written: the dock takes its cards from it. A card drawn again gives the keyboard back to the
    // control that held it (never to Allow in its place: Enter there would answer). A card that went hands it to the
    // card shown now, whose answers the place guard covers, else to the dock while one still waits, else to the box.
    function sync() {
      const away = !dock || dock.element.hidden; // read first: making the dock may already show it
      if (!dock && waiting && spot) open();
      if (!dock || (!waiting && dock.element.hidden)) return;
      const doc = dock.element.ownerDocument;
      const from = doc.activeElement;
      const held = dock.contains(from);
      const field = held ? review.fieldOf(from) : null; // a note or the tag of the card: it keeps the keyboard, and its place in the text
      const own = held && from.closest ? from.closest(CARD) : null;
      if (own) last = { id: own.getAttribute('data-tool-call-id'), key: keyOf(from) };
      dock.sync();
      // Row 271: the card rises once when the dock appears, not when a chat opens with one waiting (renderer-team-motion.js).
      if (arrival && away && !dock.element.hidden) (globalThis.rendererTeamMotion || require('./renderer-team-motion')).mark(dock.element);
      const active = doc.activeElement;
      if (!held || (active !== dock.element && dock.contains(active))) return;
      const card = Array.from(dock.element.querySelectorAll(CARD)).find((one) => !one.hidden);
      if (field && card && card.getAttribute('data-tool-call-id') === field.id && review.restoreField(card, field)) return;
      const same = Boolean(card && last && card.getAttribute('data-tool-call-id') === last.id);
      const next = !card ? null : same ? Array.from(card.querySelectorAll('button:not([disabled])')).find((b) => keyOf(b) === last.key) : card.querySelector(ANSWER);
      if (next) next.focus({ preventScroll: true });
      else if (card) { dock.element.tabIndex = -1; dock.element.focus({ preventScroll: true }); } else focusBox();
    }
    // A click in the conversation (`within`): the dock's arrows, then a card's own buttons. True when it was one of them.
    function click(event, within) {
      const kept = keptGuidance && event.target && event.target.closest ? event.target.closest('[data-kept-guidance]') : null;
      if (kept && within.contains(kept)) { if (!kept.disabled) keptClick(kept); return true; }
      if (dock && dock.handleClick(event)) return true;
      const target = event.target && event.target.closest ? event.target.closest('.tool-approval-block [data-action]') : null;
      if (!target || target.disabled || !within.contains(target)) return false;
      // Deny… and Cancel only open and close the note box; an answer is passed over when its card took the place a moment ago; the caret only opens its menu.
      const act = target.dataset.action;
      if (act === 'deny-guidance' || act === 'guidance-cancel') { (act === 'deny-guidance' ? openGuidance : closeGuidance)(target.dataset.approvalId); return true; }
      const api = dockModule();
      if (act === 'more' || !(api && api.tookPlaceJustNow(target, clock))) void (act === 'resume' ? resumeNow(target) : decide(target));
      return true;
    }

    return {
      // The calls whose card waits durably, unanswered: their turn ended for the host, not for the reader.
      waitingCalls: () => new Set(parkedList().filter((p) => p.state === 'parked' && !answered.has(p.approval_id)).map((p) => p.call_id)),
      pending, decided, decide, ruleAnswered, batch, decideBatch, rowsHtml, mount, sync, click, keptHtml, dropKept,
      // `placed(approvalId)` (item 11): a decision the host's receipt already draws under its turn is left out here.
      // L74.8: a decided approval's receipt has its thread's reply foot (`receiptFoot(approvalId)`, '' while the thread has no replies).
      // A withdrawal whose approval now waits parked has no receipt: its parked card says where it stands.
      receiptsHtml: (placed = () => false) => {
        const parked = new Set(parkedList().map((p) => p.approval_id));
        return receipts.filter((r) => !placed(r.approval_id) && !(r.outcome === 'withdrawn' && parked.has(r.approval_id)))
          .map((r) => receiptHtml(r) + String(receiptFoot(r.approval_id) || '')).join('') + outcomes.map(outcomeHtml).join('');
      },
      // A new snapshot: a lost answer stays while its approval is listed at the same decision revision; an answered approval the snapshot no longer lists is forgotten.
      taken(next) {
        const listed = [...next.pending_approvals, ...(next.parked_approvals || [])];
        for (const [id, one] of [...lost]) if (!listed.some((a) => a.approval_id === id && a.decision_revision === one.revision)) lost.delete(id);
        for (const map of [answered, withdrawn]) for (const id of [...map.keys()]) if (!listed.some((a) => a.approval_id === id)) map.delete(id);
        for (const map of [boxes, changed, readied]) for (const id of [...map.keys()]) if (!listed.some((a) => a.approval_id === id)) map.delete(id);
        for (const p of next.parked_approvals || []) if (p.state === 'ready_waiting_gpu') readied.delete(p.approval_id);
      },
      counts: () => ({ receipts: receipts.length, outcomes: outcomes.length, answered: answered.size }),
      dispose() {
        for (const el of listening) { el.removeEventListener('input', onInput); el.removeEventListener('keydown', onKey); }
        listening.clear();
        if (dock) dock.dispose();
        dock = spot = last = hostEl = null;
        keptGuidance = '';
      },
    };
  }

  return { createApprovals };
});
