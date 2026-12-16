/* Team tab: a shared conversation's right-hand column (row 221 C5; row 223 Phase 2, spec C2 and C4).
 *
 * The column sits beside the chat, the dock and the message box (the conversation's `data-work` grid), at
 * `--team-side-w` with the tab frame's grip, and never covers them; below 900 px and in the Board's narrow column it is
 * a sheet over the chat. In a conversation it has a tab strip (the inventory segmented control): Work (Jenny's work in
 * one turn, renderer-team-turn-pop.js), Changes (the files Jenny and teammates changed, with Revert, renderer-team-project-changes.js;
 * greyed with Files when the host has no project files), Files (the project's file pane, renderer-team-project-file-pane.js)
 * and Thread (renderer-team-project-thread.js). The Board's column has no strip: Work, and (row 223 closeout, D3 A) a thread, which takes
 * the column's place with a "Back to chat" bar (Esc goes back too); nothing of it is remembered, that memory is the Team tab's.
 *
 * - What opens it: a turn's Details or Show Jenny's work opens Work; Files (the head button, a path chip or a file
 *   from Jenny's work: every project-files `team:file-preview` from inside the conversation) opens Files; a reply count,
 *   Reply in thread (the row's toolbar, its menu, R on a focused row, a plan's or an approval's foot) or the Thread tab
 *   opens Thread. Opening it says so to the Team tab (`team:work-panel`), which closes its own Files column; that column
 *   opening (an attachment's preview) closes this one.
 * - Esc (not in a field; an open change goes back to its list first) and the strip's close button close it; the focus goes back to what opened it, else to the
 *   turn's Details, else to the box. The tab last used is remembered per conversation while the app runs: opening the
 *   conversation again shows Files or the thread it was on.
 * - Thread counts: one `createThreadCounts` per conversation, from the snapshot's `threads` and each
 *   `team_conv_thread_changed`; rows, plans and approvals read them here. Readers see counts and open threads; only a
 *   writer gets Reply in thread and the thread's box (the host enforces it). Bring into chat puts the excerpt at the
 *   message box's caret and fires its input event (the draft is saved; nothing is sent).
 * - What this PC has read of each thread (renderer-team-thread-marks.js): a link, a foot and the Thread list say "N new" for replies not
 *   opened yet, the open thread is read at once, and the rows' links are marked in the DOM after each draw (the log caches their markup). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-message-row'), require('./renderer-team-project-landing'));
    return;
  }
  root.rendererTeamProjectSide = factory(root.rendererTeamMessageRow, root.rendererTeamProjectLanding);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (msgRow, landing) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  let nodeButton;
  const inv = () => globalThis.inventory || {};
  const actionButton = (o) => (inv().actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  function lazy(global, file) { if (globalThis[global]) return globalThis[global]; try { return require(file); } catch (_error) { return null; } }
  // The inventory's segmented control: the app's global (a function), or under Node the module's.
  function segmentedHtml(opts) {
    if (typeof inv().segmentedControl === 'function') return inv().segmentedControl(opts);
    const m = lazy('inventorySegmentedControl', '../inventory/segmented-control');
    return m && typeof m.segmentedControl === 'function' ? m.segmentedControl(opts) : '';
  }

  const REPLY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4h10v6H7l-3 2.5V10H3z"/></svg>';
  const BACK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>';
  const TABS = Object.freeze(['work', 'changes', 'files', 'thread']);
  const KINDS = new Set(['message', 'turn', 'plan', 'approval']);
  const MEMORY_MAX = 64;
  const remembered = new Map(); // conversation key -> { tab: 'files' | 'thread', root: { id, kind } | null }
  let strips = 0;

  function remember(key, value) {
    remembered.delete(key);
    if (value) remembered.set(key, value);
    while (remembered.size > MEMORY_MAX) remembered.delete(remembered.keys().next().value);
  }
  const str = (v) => (typeof v === 'string' ? v : '');

  // A row's thread root: a teammate message or a prompt by its id, a Jenny turn by its `turn_id` (an untagged turn has none).
  function rootOfItem(item) {
    if (item && item.kind === 'turn') return Array.isArray(item.messages) && item.messages.some((m) => m && m.turn_id === item.id) ? { id: item.id, kind: 'turn' } : null;
    const m = item && item.message;
    if (!m || m.role !== 'user' || (m.kind && m.kind !== 'message' && m.kind !== 'team_message')) return null;
    return { id: str(m.id), kind: 'message' };
  }

  // A drawn row's thread root: Jenny's by its turn id, any other by its message id.
  const rootOfRow = (el) => (el.dataset.turnId ? { id: el.dataset.turnId, kind: 'turn' } : { id: el.dataset.messageId, kind: 'message' });

  // The thread link a plan's or an approval's foot shows: the count once there are replies (and how many of them are new to this PC), Reply
  // in thread for a writer (not with `repliesOnly`: a decided approval's foot is there only when its thread is).
  function footHtml(rootId, kind, count, may, fresh = 0, repliesOnly = false) {
    const link = count && count.reply_count > 0 ? msgRow.threadLink(count, fresh) : null;
    const data = { 'project-action': 'thread-open', 'root-id': rootId, 'root-kind': kind };
    const shown = link ? actionButton({ plain: true, className: 'team-thread-link' + (fresh ? ' team-thread-link--new' : ''), dataset: { ...data, ...(fresh ? { fresh: String(fresh) } : {}) }, title: link.text, trustedHtml: link.html }) : '';
    const reply = !link && may && !repliesOnly ? actionButton({ plain: true, className: 'team-thread-link', dataset: { ...data, 'project-action': 'thread-reply' }, label: jt('team.thread.replyIn', 'Reply in thread') }) : '';
    return shown || reply ? '<div class="team-plan-thread">' + shown + reply + '</div>' : '';
  }

  // The row toolbar's Reply in thread button (D2 A), first in the toolbar.
  function replyButton(root) {
    const label = jt('team.thread.replyInKey', 'Reply in thread (R)');
    return actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: jt('team.thread.replyIn', 'Reply in thread'), title: label,
      dataset: { 'project-action': 'thread-reply', 'root-id': root.id, 'root-kind': root.kind }, trustedHtml: REPLY_ICON });
  }

  // `o`: the work panel's own options (s, ch, popper, host, root, scroller, board, questions, asking, mayAnswer, draw,
  // earlier, stop, focusBox, renders, tint (the conversation's tint, from the landing module)) and the column's: memoryKey, teamId, projectId, projectName(), call (the team
  // store's), filesOk(), field() (the message box), redraw() (the log again: counts changed), threads: { call (this
  // conversation's, with its ids), me, mayWrite, online, nameOf, roleOf, timeText, markdown(text, mentions), errorText, messages(),
  // createReactions, people() (the @ list's { id, name }; none: no @ in the reply box) }.
  function createSide(o) {
    const { s, ch, popper, host, root, scroller, board, draw, renders } = o;
    const doc = root.ownerDocument;
    const Thread = lazy('rendererTeamProjectThread', './renderer-team-project-thread');
    const Marks = lazy('rendererTeamThreadMarks', './renderer-team-thread-marks');
    const counts = Thread ? Thread.createThreadCounts() : { set() {}, apply: () => false, of: () => null, list: () => [] };
    const stripId = 'team-col-' + (strips += 1);
    const t = o.threads || {};
    let tab = ''; // '' (closed) | 'work' | 'files' | 'thread'
    let opener = null;
    let workFrom = null; // row 249 D2: { stepId } of the step line that opened the work panel's turn, else null ("Details")
    let extra = null;
    let seenThreads = null;
    let stripSig = '';
    let panelSig = '';
    let filePane = null;
    let changes = null;
    let filesStale = false; // a change push came while the Files tab was hidden: it reads again when shown
    let panel = null;
    let restored = Boolean(board);
    let threadsLive = false; // some thread has replies: the rows' links are looked at after each draw
    const keep = (value) => { if (!board) remember(o.memoryKey, value); }; // the Board's column remembers nothing: that memory is the Team tab's

    // The Board's column: a thread takes its place, with the way back above it.
    const backBar = () => '<div class="team-col-thread__back">' + actionButton({ variant: 'ghost', size: 'sm', title: jt('team.thread.backToChatTitle', 'Back to the chat (Esc)'), dataset: { 'col-action': 'thread-back' },
      trustedHtml: BACK_ICON + '<span>' + escapeHtml(jt('team.thread.backToChat', 'Back to chat')) + '</span>' }) + '</div>';
    host.innerHTML = (board ? '' : '<div class="team-col__strip" data-col-part="strip"></div>')
      + '<div class="team-col__pane" data-col-pane="work"></div>'
      + (board ? '<div class="team-col__pane" data-col-pane="thread" hidden>' + backBar() + '</div>'
        : '<div class="team-col__pane team-col-changes" data-col-pane="changes" hidden></div><div class="team-col__pane team-col-files" data-col-pane="files" hidden></div><div class="team-col__pane" data-col-pane="thread" hidden></div>');
    host.hidden = true;
    const pane = (name) => host.querySelector('[data-col-pane="' + name + '"]');
    const strip = host.querySelector('[data-col-part="strip"]');
    const detailsFor = (id) => Array.from(root.querySelectorAll('.team-steps__more')).find((el) => el.dataset.turnId === id) || null;
    const stepLineFor = (id, stepId) => Array.from(root.querySelectorAll('.team-steps__body:not([hidden]) [data-project-action="turn-step"]'))
      .find((el) => el.dataset.turnId === id && el.dataset.stepId === stepId) || null;
    // Keyed on the snapshot's `threads` list: a copy of the snapshot (a rename, a turn's end) keeps the list and so keeps
    // the counts events moved since. A new list draws the log again (its reply footers).
    const marks = Marks && t.me ? Marks.createMarks({ teamId: o.teamId, me: () => t.me(), sessionId: o.sessionId, persist: !board }) : null; // what this PC has read of each thread
    const freshOf = (rootId, summary = counts.of(rootId)) => (marks && summary ? marks.fresh(rootId, summary) : 0);
    const syncCounts = () => {
      const list = s.snapshot && s.snapshot.threads;
      if (s.snapshot && list !== seenThreads) { seenThreads = list; if (marks) marks.sync(list); counts.set(list); threadsLive = counts.list().length > 0; ch.invalidate(); }
    };
    const mayReply = () => Boolean(Thread) && t.mayWrite();
    const tint = o.tint || landing.createTint(); // the conversation's own (its timers) when it hands one over

    // ---- opening, switching and closing

    function announceOpen() {
      const Event = (doc.defaultView || globalThis).CustomEvent;
      if (!tab && typeof Event === 'function') root.dispatchEvent(new Event('team:work-panel', { bubbles: true, detail: { open: true } }));
    }
    let leavingFiles = false;
    function show(next, from) {
      if (!TABS.includes(next)) return;
      if (tab === 'files' && next !== 'files' && filePane && typeof filePane.leave === 'function' && !leavingFiles) {
        let asked = false; let left = false; // an edit in the Files tab is asked about before another tab takes its place
        filePane.leave({ then: () => { left = true; if (asked) { leavingFiles = true; try { show(next, from); } finally { leavingFiles = false; } } } });
        asked = true;
        if (!left) return;
      }
      announceOpen();
      // Row 249 D2: Work never returns the focus to a control another tab (Files, Changes, a thread) was opened from.
      if (next === 'work') opener = null; else { if (from && !host.contains(from)) opener = from; workFrom = null; }
      tab = next;
      if (!board && next !== 'thread') remember(o.memoryKey, next === 'work' ? null : { tab: next, root: null });
      draw();
    }
    const toRoot = (cur) => (cur ? { id: cur.rootId, kind: cur.rootKind } : null);
    function close() {
      const id = s.popTurn;
      const back = opener;
      s.popTurn = '';
      tab = '';
      const from = workFrom ? workFrom.stepId : '';
      opener = null;
      workFrom = null;
      if (!board) remember(o.memoryKey, null);
      draw();
      // Row 249 D2: the step line that opened the panel, else its turn's "Details" (also when the steps are folded).
      const line = from ? stepLineFor(id, from) : null;
      const details = id ? detailsFor(id) : null;
      const target = line || (back && back.isConnected ? back : details);
      if (target) target.focus({ preventScroll: true }); else o.focusBox();
    }

    // ---- Work (Jenny's work in one turn)

    // `keepFocus`: a step from the panel's own button leaves the focus on that button ("Details" moves it in).
    // `stepId`: the tool call whose row the panel opens at (a click on a step's line).
    // `via` (a press in the log): { step } names who opened it, so Escape goes back there. Any way in (the strip, prev/next,
    // a find) drops an earlier tab's opener; another turn drops the step line. The live turn's saved id keeps it (N2).
    function open(id, keepFocus = false, stepId = '', via = null) {
      opener = null;
      if (via) workFrom = via.step ? { stepId: via.step } : null; else if (id !== s.popTurn) workFrom = null;
      announceOpen();
      s.popTurn = id;
      tab = 'work';
      if (!board) remember(o.memoryKey, null);
      draw();
      if (stepId && popper().isOpen()) popper().revealRow({ kind: 'tool', id: stepId });
      if (!keepFocus && popper().isOpen()) popper().focus();
    }
    function openWork() {
      if (s.popTurn) { show('work'); return; }
      const turns = ch.view().turns;
      if (turns.length) open(turns[turns.length - 1].id, true);
    }
    // An earlier turn at the edge of what is held reads the page before it first.
    async function step(by) {
      const v = ch.view();
      const at = v.turns.findIndex((one) => one.id === s.popTurn);
      if (at < 0) return;
      const next = v.turns[at + by];
      if (next) { open(next.id, true); return; }
      if (by < 0 && (await o.earlier())) { const again = ch.view(); const now = again.turns.findIndex((one) => one.id === s.popTurn); if (now > 0) open(again.turns[now - 1].id, true); }
    }

    // ---- Files

    const filePanes = () => (board || !o.filesOk() ? null : lazy('rendererTeamProjectFilePane', './renderer-team-project-file-pane'));
    // The project's file pane in the Files tab (made once), at `path` or its tree.
    function mountFiles(panes, path, line) {
      pane('files').setAttribute('aria-label', jt('team.projectFiles.label', 'Files in {project}', { project: o.projectName() || jt('team.projects.unnamed', 'A project') }));
      if (filePane) { filePane.show(path || '', line); if (filesStale) { filesStale = false; filePane.refresh(); } }
      else filePane = panes.createPane({ el: pane('files'), teamId: o.teamId, projectId: o.projectId, projectName: o.projectName(), call: o.call, mode: 'column', path: path || '', line, onClose: close,
        writes: t.mayWrite ? { mayWrite: t.mayWrite, online: t.online || (() => true) } : null }); // row 223 Phase 6: edit, new file and upload
    }
    function openFiles(path, from, line) {
      const panes = filePanes();
      if (!panes) return false;
      show('files', from);
      mountFiles(panes, path, line);
      if (!path) { const first = pane('files').querySelector('button:not([disabled])'); if (first) first.focus({ preventScroll: true }); }
      return true;
    }
    // A project-files ask from inside the conversation opens the Files tab, not the Team tab's column.
    function onPreview(event) {
      const d = event.detail || {};
      if (board || d.kind !== 'project-files' || d.teamId !== o.teamId || d.projectId !== o.projectId) return;
      event.stopPropagation();
      openFiles(typeof d.path === 'string' ? d.path : '', event.target, d.line);
    }
    // The Team tab's own column opening (an attachment's preview) closes this one; the focus stays with it.
    function onShellPreview(event) {
      if (!tab) return;
      const inside = Boolean(event.target && event.target.dataset && host.contains(event.target));
      if (inside && s.popTurn) event.target.dataset.teamTurn = s.popTurn;
      const details = inside && s.popTurn ? detailsFor(s.popTurn) : null;
      if (details && host.contains(doc.activeElement)) details.focus({ preventScroll: true });
      s.popTurn = '';
      tab = '';
      draw();
    }

    // ---- Changes

    // The Changes pane (made once, on the first open): what the host kept before each file changed, and Revert.
    function ensureChanges() {
      if (changes || board || !o.filesOk()) return changes;
      const Changes = lazy('rendererTeamProjectChanges', './renderer-team-project-changes');
      if (!Changes) return null;
      changes = Changes.createChangesPane({ el: pane('changes'), teamId: o.teamId, projectId: o.projectId, sessionId: o.sessionId, projectName: o.projectName, call: o.call,
        listen: o.listen || (() => () => {}), mayWrite: t.mayWrite, online: t.online, me: t.me, nameOf: t.nameOf, timeText: t.timeText, errorText: t.errorText, onClose: close });
      return changes;
    }
    // `opts`: the pane's `show` argument ({ scope, path } or { snapshotId }); none shows the list.
    function openChanges(opts, from) {
      const c = ensureChanges();
      if (!c) return false;
      show('changes', from);
      c.show(opts);
      if (!opts) c.focus();
      return true;
    }

    // ---- Thread

    // The held messages and turns by id, built once per task: the thread list asks for every thread's root at once.
    let index = null;
    function indexed() {
      if (index) return index;
      index = { messages: new Map(t.messages().map((m) => [m && m.id, m])), turns: new Map(ch.view().turns.map((one) => [one.id, one])) };
      queueMicrotask(() => { index = null; });
      return index;
    }
    function rootInfo(rootId, kind) {
      if (kind === 'turn') { const turn = indexed().turns.get(rootId); return turn ? { what: jt('team.thread.whatTurn', 'Jenny’s turn'), text: str(turn.text) } : null; }
      if (kind === 'approval') {
        const a = ((s.snapshot && s.snapshot.pending_approvals) || []).find((one) => one && one.approval_id === rootId);
        return { what: jt('team.thread.whatApproval', 'the approval'), text: a ? str(a.summary) || str(a.tool_name) : '' };
      }
      const m = indexed().messages.get(rootId);
      if (!m) return null;
      if (kind === 'plan') { const p = m.plan_document || {}; return { what: jt('team.thread.whatPlan', 'the plan'), text: str(p.title) || str(p.summary) }; }
      if (m.kind !== 'team_message') return { what: jt('team.thread.whatPrompt', 'a prompt'), text: str(m.content) };
      const name = m.author && m.author.kind === 'member' ? t.nameOf(m.author.member_id) : '';
      return { what: name ? jt('team.thread.whatMessage', '{name}’s message', { name }) : jt('team.thread.whatSomeone', 'a message'), text: m.deleted ? '' : str(m.content) };
    }
    function rowOf(rootId, kind) {
      const rows = Array.from(root.querySelectorAll(kind === 'turn' ? '.team-msg[data-turn-id]' : '.team-msg[data-message-id]'));
      const row = rows.find((el) => (kind === 'turn' ? el.dataset.turnId : el.dataset.messageId) === rootId);
      if (row) return row;
      const link = Array.from(root.querySelectorAll('[data-root-id]')).find((el) => el.dataset.rootId === rootId && !host.contains(el));
      return link ? link.closest('.team-msg, .approval-gap-row, .approval-dock') || link : null;
    }
    function showInChat(rootId, kind) {
      const el = rowOf(rootId, kind);
      if (!el) return;
      const stage = root.querySelector('.team-conv__stage');
      const view = doc.defaultView;
      // A sheet over the chat (narrow) goes first, so the row can be seen.
      if (stage && view && typeof view.getComputedStyle === 'function' && view.getComputedStyle(stage).visibility === 'hidden') { tab = ''; s.popTurn = ''; draw(); }
      // Row 223 Phase 7 (C13, F8): as a link lands on a message: the middle of the log, the focus, the 2.4 s tint.
      if (el.tabIndex < 0 && !el.matches('.team-msg')) el.tabIndex = -1;
      tint.show(scroller, el);
    }
    // Bring into chat (D3 A): the excerpt at the box's caret, on a line of its own; the box's input event saves the draft.
    function bring(text) {
      const field = o.field();
      if (!field || !text) return;
      const at = field.selectionStart ?? field.value.length;
      const lead = at > 0 && field.value[at - 1] !== '\n' ? '\n\n' : '';
      field.setRangeText(lead + text, at, field.selectionEnd ?? at, 'end');
      field.focus({ preventScroll: true });
      const Event = (doc.defaultView || globalThis).Event;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      if (board) { close(); field.focus({ preventScroll: true }); } // the chat is behind the thread there: show it, with the excerpt in its box
    }
    // The replies of a thread this PC has not read, marked on the rows' links (a row's markup is cached by the log, so the mark is put on after each draw).
    function patchLinks() {
      if (!marks || !threadsLive) return;
      for (const el of root.querySelectorAll('[data-team-msg-action="thread"], .team-plan-thread [data-root-id]')) {
        if (host.contains(el)) continue;
        const id = el.dataset.rootId || (el.closest('.team-msg') ? rootOfRow(el.closest('.team-msg')).id : '');
        const count = id ? counts.of(id) : null;
        if (!count || !(count.reply_count > 0)) continue;
        const n = freshOf(id, count);
        if (String(n) === (el.dataset.fresh || '0')) continue;
        const link = msgRow.threadLink(count, n);
        el.innerHTML = link.html;
        el.title = link.text;
        el.classList.toggle('team-thread-link--new', n > 0);
        if (n > 0) el.dataset.fresh = String(n); else delete el.dataset.fresh;
      }
    }
    // The thread shown is read as far as it goes (a reply that lands while it is open is read at once). True when its record changed.
    function readTo(rootId) { const c = counts.of(rootId); return Boolean(marks && c && marks.read(rootId, c.reply_count)); }
    function ensurePanel() {
      if (panel || !Thread) return panel;
      panel = Thread.createThreadPanel({ host: pane('thread'), doc, call: t.call, counts, me: t.me, mayWrite: t.mayWrite, online: t.online, nameOf: t.nameOf, roleOf: t.roleOf,
        timeText: t.timeText, markdown: t.markdown, errorText: t.errorText, rootInfo, onShow: board ? null : showInChat, onBring: bring, people: t.people || undefined,
        marks: marks ? { seen: (id) => marks.seen(id, counts.of(id)), fresh: (id, summary) => marks.fresh(id, summary) } : undefined,
        onOpen: (id, kind) => keep({ tab: 'thread', root: { id, kind } }), createReactions: t.createReactions || null, files: t.files || undefined, stage: t.stage || undefined });
      return panel;
    }
    function openThread(rootId, kind, from) {
      if (!ensurePanel() || !KINDS.has(kind) || !rootId) return;
      show('thread', from);
      panel.open(rootId, kind);
      if (readTo(rootId)) patchLinks(); // after the panel noted what was new to it
      keep({ tab: 'thread', root: { id: rootId, kind } });
      panel.focus();
    }
    function threadTab(from) {
      if (!ensurePanel()) return;
      const again = tab === 'thread';
      show('thread', from);
      if (again || !panel.current()) panel.list();
      keep({ tab: 'thread', root: toRoot(panel.current()) });
    }

    // ---- the strip's scroll (Team UI audit S2): its bar is hidden, so the active option is brought into view after every draw and
    // resize (by the strip's own scroll offset, so nothing outside it moves), and an edge with more behind it is marked
    // (`data-more-left` / `data-more-right`, physical sides; the stylesheet fades them).
    const tabsEl = () => (strip ? strip.querySelector('.team-col__tabs') : null);
    function stripCues() {
      const tabs = tabsEl();
      if (!tabs) return;
      const max = tabs.scrollWidth - tabs.clientWidth;
      const view = doc.defaultView;
      const rtl = (view && view.getComputedStyle(tabs).direction === 'rtl') || Boolean(tabs.closest('[dir="rtl"]'));
      const fromLeft = rtl ? tabs.scrollLeft + max : tabs.scrollLeft; // the offset runs 0 to negative in a right-to-left strip
      tabs.toggleAttribute('data-more-left', max > 1 && fromLeft > 1);
      tabs.toggleAttribute('data-more-right', max > 1 && fromLeft < max - 1);
    }
    function revealTab() {
      const tabs = tabsEl();
      const on = tabs && tabs.querySelector('.inv-segmented-option[aria-checked="true"]');
      if (on) {
        const box = tabs.getBoundingClientRect();
        const at = on.getBoundingClientRect();
        if (at.right > box.right) tabs.scrollLeft += at.right - box.right;
        else if (at.left < box.left) tabs.scrollLeft -= box.left - at.left;
      }
      stripCues();
    }
    const Observer = doc.defaultView && doc.defaultView.ResizeObserver;
    const sizer = strip && Observer ? new Observer(revealTab) : null;
    if (sizer) sizer.observe(strip);
    if (strip) strip.addEventListener('scroll', stripCues, { capture: true, passive: true }); // a scroll does not bubble

    // ---- drawing

    function paintStrip(v) {
      if (!strip) return;
      const turns = v.turns.length > 0;
      const files = Boolean(o.filesOk());
      const sig = [tab, turns, files].join('|');
      if (sig === stripSig) return;
      stripSig = sig;
      const held = strip.contains(doc.activeElement);
      const scrolled = tabsEl() ? tabsEl().scrollLeft : 0; // the strip is drawn again: it keeps its place until the choice needs another
      const close = jt('team.turn.close', 'Close (Esc)');
      strip.innerHTML = segmentedHtml({ id: stripId, className: 'inv-segmented--compact team-col__tabs', value: tab, ariaLabel: jt('team.column.label', 'Side panel'), options: [
        { value: 'work', label: jt('team.column.work', 'Work'), disabled: !turns, tooltip: turns ? undefined : jt('team.column.workNone', 'Jenny’s work shows here once she has answered') },
        { value: 'changes', label: jt('team.column.changes', 'Changes'), disabled: !files, tooltip: files ? jt('team.column.changesTip', 'Files changed in this chat, and a way to put them back') : jt('team.column.filesNone', 'This team’s host has no project files') },
        { value: 'files', label: jt('team.column.files', 'Files'), disabled: !files, tooltip: files ? undefined : jt('team.column.filesNone', 'This team’s host has no project files') },
        { value: 'thread', label: jt('team.column.thread', 'Thread') }] })
        + actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: close, title: close, dataset: { 'col-action': 'close' }, trustedHtml: msgRow.CLOSE_ICON });
      if (tabsEl()) tabsEl().scrollLeft = scrolled;
      if (held) { const on = strip.querySelector('.inv-segmented-option[aria-checked="true"]') || strip.querySelector('button'); if (on) on.focus({ preventScroll: true }); }
      revealTab();
    }
    function paintWork(model) {
      if (model && tab === 'work') {
        renders.pop = (renders.pop || 0) + 1;
        popper().render(model);
        const from = model.extraHtml + (o.mayAnswer() ? '' : '|reader');
        if (from !== extra) { extra = from; if (o.asking().length) o.questions.sync(); }
      } else if (!model) {
        extra = null;
        if (popper().isOpen()) { const held = host.contains(doc.activeElement); popper().close(); if (held) o.focusBox(); }
      }
    }
    // The remembered tab, once the first snapshot is in (a thread's head names its root from the timeline). It runs inside
    // `paint`, so it sets the tab and fills the pane without drawing the conversation again.
    function restore() {
      if (restored || !s.snapshot) return;
      if (tab) { restored = true; return; } // the person opened something first
      const was = remembered.get(o.memoryKey);
      if (was && (was.tab === 'files' || was.tab === 'changes') && !o.filesOk()) return; // the host's file support is not known yet: the next paint tries
      restored = true;
      const panes = was && was.tab === 'files' ? filePanes() : null;
      const diffs = was && was.tab === 'changes' ? ensureChanges() : null;
      const threads = was && was.tab === 'thread' ? ensurePanel() : null;
      if (!panes && !diffs && !threads) return;
      announceOpen();
      tab = was.tab;
      if (panes) mountFiles(panes, '');
      else if (diffs) diffs.show();
      else if (was.root) panel.open(was.root.id, was.root.kind); else panel.list();
    }
    // The cards are synced when what they are drawn from changed (the popover keeps a card's node while its markup stays).
    function paint(v) {
      syncCounts();
      restore();
      const model = s.popTurn ? ch.popModel(v) : null;
      if (!model) s.popTurn = '';
      if (tab === 'work' && !model) tab = '';
      paintWork(model);
      const openNow = Boolean(tab);
      for (const name of ['work', 'changes', 'files', 'thread']) { const el = pane(name); if (el) el.hidden = name !== tab; }
      host.hidden = !openNow;
      // Beside the chat the column is a grid column (the conversation's `data-work`). The Board's column is narrow: there
      // the panel covers it, and what is behind it cannot be reached.
      host.parentElement.toggleAttribute('data-work', openNow);
      if (board) scroller.inert = openNow;
      paintStrip(v);
      // The open thread is drawn again only when what it shows from here changed: who may write, online, its root's words.
      const cur = panel && tab === 'thread' ? panel.current() : null;
      if (cur) readTo(cur.rootId);
      patchLinks();
      if (filePane && typeof filePane.update === 'function') filePane.update(); // the editor follows the connection
      const info = cur ? rootInfo(cur.rootId, cur.rootKind) : null;
      const sig = [tab, t.mayWrite && t.mayWrite(), t.online && t.online(), cur ? cur.rootId : '', info ? info.what + '\u0000' + info.text : ''].join('|');
      if (panel && tab === 'thread' && sig !== panelSig) { panelSig = sig; panel.refresh(); }
    }

    // ---- events

    // A click in the conversation that is the column's: a turn's Details, fold or step; a thread link or Reply in thread.
    function act(action, target) {
      if (action === 'thread-open' || action === 'thread-reply') { openThread(target.dataset.rootId, target.dataset.rootKind, target); return; }
      // Row 223 Phase 6: an approval card's Open in Changes shows the project's changes at that file's newest one.
      if (action === 'changes-open') { openChanges({ scope: 'project', path: target.dataset.changesPath || '' }, target); return; }
      const id = target.dataset.turnId;
      // A fold changes one turn: the log is patched in place (`s.patchLog`), so its other rows keep their nodes.
      if (action === 'steps-toggle') { ch.fold(id, target.getAttribute('aria-expanded') !== 'true'); s.patchLog = true; draw(); s.patchLog = false; return; }
      if (action === 'turn-step') open(id, false, target.dataset.stepId, { step: target.dataset.stepId || '' });
      else if (s.popTurn === id && tab === 'work') close(); else open(id, false, '', { step: '' });
    }
    // A row's "N replies" link (#team's `data-team-msg-action="thread"`): true when it was one.
    function threadLink(el) {
      const row = el.closest('.team-msg');
      if (!row || host.contains(row)) return false;
      const r = rootOfRow(row);
      openThread(r.id, r.kind, el);
      return true;
    }
    function onStripClick(event) {
      const option = event.target.closest && event.target.closest('.inv-segmented-option');
      if (option && strip && strip.contains(option) && !option.disabled) { pick(option.dataset.value, option); return; }
      const closer = event.target.closest && event.target.closest('[data-col-action="close"]');
      if (closer && strip && strip.contains(closer)) close();
    }
    function pick(value, from) {
      if (value === 'work') openWork();
      else if (value === 'changes') openChanges(undefined, from);
      else if (value === 'files') openFiles('', from);
      else if (value === 'thread') threadTab(from);
    }
    function onStripChange(event) { if (event.detail && event.detail.id === stripId && event.detail.value !== tab) pick(event.detail.value, null); }
    // Esc closes the column from the channel too (a field and a question keep their Esc); R on a focused row starts its
    // thread. True when the key was the column's.
    function key(event) {
      // Esc in a field is the field's; in the Board's thread, the reply box gives it up (not mid-composition): the thread goes back to the chat.
      const field = event.target.closest ? event.target.closest('textarea, input, .user-questions-block') : null;
      const reply = Boolean(board && tab === 'thread' && field && host.contains(field) && field.classList.contains('team-composer__input') && !event.isComposing);
      if ((event.key === 'Escape' || event.key === 'Esc') && tab && (!field || reply)) {
        if (tab === 'changes' && changes && changes.key(event)) return true;
        event.preventDefault();
        close();
        return true;
      }
      const row = event.target && event.target.classList && event.target.classList.contains('team-msg') ? event.target : null;
      if (!row || host.contains(row) || (event.key !== 'r' && event.key !== 'R') || event.ctrlKey || event.metaKey || event.altKey || !mayReply()) return false;
      const r = rootOfRow(row);
      event.preventDefault();
      openThread(r.id, r.kind, row);
      return true;
    }
    function action(kind) {
      if (kind === 'close') close();
      else if (kind === 'stop') o.stop();
      else void step(kind === 'prev' ? -1 : 1);
    }
    function changed(event) {
      if (!event || typeof event.root_id !== 'string') return;
      const moved = counts.apply(event);
      if (moved) { threadsLive = true; o.redraw(); }
      if (panel) panel.changed(event, moved);
    }

    function onBack(event) { if (event.target.closest && event.target.closest('[data-col-action="thread-back"]')) close(); }
    root.addEventListener('team:file-preview', onPreview);
    doc.addEventListener('team:file-preview', onShellPreview);
    if (board) host.addEventListener('click', onBack);
    if (strip) { strip.addEventListener('click', onStripClick); strip.addEventListener('inv-segmented-change', onStripChange); }
    // Row 223 Phase 6: a write, an upload or a revert in this project; an open Files tab reads again (a hidden one when shown).
    // A burst of pushes (a turn writing many files) reads the open Files tab once, a quarter second after the last.
    let filesTimer = null;
    const offChanges = !board && typeof o.listen === 'function' ? o.listen((e) => {
      if (!e || e.type !== 'changes' || e.team_id !== o.teamId || e.project_id !== o.projectId || !filePane) return;
      if (tab !== 'files') { filesStale = true; return; }
      clearTimeout(filesTimer);
      filesTimer = setTimeout(() => { filesTimer = null; if (filePane && tab === 'files') filePane.refresh(); else filesStale = true; }, 250);
    }) : null;

    return {
      open, close, paint, action, act, key, threadLink, changed, pane, openThread, openChanges,
      // For rows, plans and approvals: a root's count, whether this member may start a thread, a foot's markup.
      sync: syncCounts,
      threadOf: (rootId) => { syncCounts(); return counts.of(rootId); },
      mayReply,
      rootOfItem,
      replyButton,
      footHtml: (rootId, kind, repliesOnly = false) => { if (!Thread) return ''; syncCounts(); const c = counts.of(rootId); return footHtml(rootId, kind, c, mayReply(), freshOf(rootId, c), repliesOnly); },
      dispose() {
        root.removeEventListener('team:file-preview', onPreview);
        doc.removeEventListener('team:file-preview', onShellPreview);
        if (board) host.removeEventListener('click', onBack);
        if (strip) { strip.removeEventListener('click', onStripClick); strip.removeEventListener('inv-segmented-change', onStripChange); strip.removeEventListener('scroll', stripCues, true); }
        if (sizer) sizer.disconnect();
        if (typeof offChanges === 'function') offChanges();
        clearTimeout(filesTimer);
        if (!o.tint) tint.clear();
        if (filePane) filePane.dispose();
        if (changes) changes.dispose();
        if (panel) panel.dispose();
        filePane = null;
        changes = null;
        panel = null;
      },
    };
  }

  return { createSide };
});
