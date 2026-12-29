/* Team tab: a shared conversation's message menu (right-click, Menu key, Shift+F10 on a row), Regenerate (asks first: the host
 * keeps no earlier answer, a recorded deviation from D7), Edit and resend in the row, Branch, Ask a teammate and host
 * receipts under their turn (row 175 items 5, 6, 9, 11, F13). What does not apply is greyed with its reason; Pin to board…
 * (renderer-team-pin.js, row 223 Phase 7) opens the last group. Names are escaped in markup and isolated in menus; ids go only in
 * payloads. Lazy with the Team tab.
 *
 * Row 223 Phase 1: every row's menu starts with "Reply in #{channel}" (readers too, C10): the project's channel opens with
 * this message's link in its composer. A teammate's message (`team_message`) offers its author Edit message (in the row, as
 * Edit and resend is) and Delete message (a confirm in the row that says what it does), and any writer Add reaction (#team's
 * picker, `d.react`). Row 223 Phase 4: Save as decision (renderer-team-decision-save.js) follows Reply in thread; its form sits under the row
 * and is mounted again after the log draws. "edited" opens the earlier versions. The project's members are read once (`roleOf`, `mentionable`) for the
 * names' tooltips and the box's mention list. The driver seat and its Hand to… are gone (C4).
 *
 * Row 223 Phase 5 (C12): a teammate picked for an approval opens the ask form in the card (a note and the tag, renderer-team-approval-review.js),
 * in the place of the ask line; only writers and admins are offered. Enter in the note sends; Escape and Cancel close it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamProjectActions = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  function teamModule(global, file) { if (globalThis[global]) return globalThis[global]; try { return require(file); } catch (_error) { return null; } }
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);

  const TOAST_MS = 1800;
  const MEMBERS_MS = 30_000;
  const PICK_MAX = 32;
  const ROW = '.team-msg[data-message-id], .team-msg[data-turn-id]';
  const EDITABLE = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';
  const SVG = (paths) => '<svg viewBox="0 0 16 16" aria-hidden="true">' + paths + '</svg>';
  const ASK_ICON = SVG('<circle cx="6" cy="5.5" r="2.5"/><path d="M1.5 13.5c.6-2.4 2.3-3.8 4.5-3.8s3.9 1.4 4.5 3.8M12.5 5v5M10 7.5h5"/>');
  const TEAM = 'team_message';
  const TEXT_MAX = 16_000; // a teammate's message (services/team/ipc-methods.js)
  const isolate = (text) => '⁨' + String(text || '') + '⁩';
  const dayOf = (value) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? '' : [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-'); }; // YYYY-MM-DD, local
  const menuApi = () => (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null;
  const savedOf = (turn) => (turn.messages || []).findLast((m) => m && m.role === 'assistant' && m.content) || null;
  const authorOf = (m) => (m && m.author && m.author.kind === 'member' && m.author.member_id) || '';
  const roleWord = (role) => (role === 'admin' || role === 'owner' ? jt('team.projects.role.admin', 'Admin') : role === 'writer' ? jt('team.projects.role.writer', 'Writer') : role === 'reader' ? jt('team.projects.role.reader', 'Reader') : '');
  const resolved = (decision, text) => '<div class="tool-approval-block" data-approval-status="resolved" data-approval-decision="' + decision + '"><p class="tool-approval-receipt" dir="auto">'
    + escapeHtml(text) + '</p></div>';

  // `d`: the conversation's ids and accessors (renderer-team-project-conversation.js passes them); `call` is the store's. `d.promptMax`:
  // the message box's own limit (renderer-team-project-box.js PROMPT_MAX): Edit and resend takes as much as a sent message.
  function createActions(d) {
    const scope = { team_id: d.teamId, project_id: d.projectId, session_id: d.sessionId };
    const doc = d.root.ownerDocument;
    const live = { panel: null, busy: false, menu: false, disposed: false, toast: null, members: null, membersAt: -Infinity, receipts: null, key: '', placed: new Set(), reading: false, openVersions: new Set() };
    const modal = teamModal().createModalHost({ id: 'team-project-action-modal', doc });
    const review = teamModule('rendererTeamApprovalReview', './renderer-team-approval-review');
    const fallback = teamModule('rendererTeamContextFallback', './renderer-team-context-fallback');
    // Save as decision: one form per view, mounted under its row (`mountDecision`, again after the log draws).
    const rowKey = (row) => (row.dataset.turnId ? 'turn:' + row.dataset.turnId : 'msg:' + row.dataset.messageId);
    // Private bookmarks (renderer-team-bookmarks.js): any saved row, for readers and offline too.
    const bookmarks = teamModule('rendererTeamBookmarks', './renderer-team-bookmarks');
    void bookmarks?.refresh(doc.defaultView);
    const decisionRow = (key) => [...d.root.querySelectorAll(ROW)].find((el) => rowKey(el) === key) || null;
    const decisions = teamModule('rendererTeamDecisionSave', './renderer-team-decision-save').createDecisionSave({ root: d.root, errorText: d.errorText, redraw: mountDecision, say: (text) => toast(text),
      call: (method, payload) => d.call(method, { team_id: d.teamId, ...payload }), focusRow: (key) => { const row = decisionRow(key); if (row) row.focus({ preventScroll: true }); } });

    // Pin to board… (row 223 Phase 7): the list and its toast are drawn in the conversation's stage, where the copy toast is.
    const pins = teamModule('rendererTeamPin', './renderer-team-pin').createPin({ teamId: d.teamId, call: (method, payload) => d.call(method, payload), errorText: d.errorText, timers: d.timers,
      host: () => d.root.querySelector('.team-conv__stage') || d.root });

    // Row 272: tickets made from this chat's rows, the ticket it is about, and Jenny's drafts (renderer-team-ticket-links.js).
    const tickets = teamModule('rendererTeamTicketLinks', './renderer-team-ticket-links').createConversation({ root: d.root, teamId: d.teamId, where: { session_id: d.sessionId }, project: () => ({ id: d.projectId, name: d.projectName() }),
      ctx: () => ({ me: d.me(), online: d.online(), canWrite: d.role() !== 'reader', nameOf: d.nameOf, textName: d.nameOf }), errorText: d.errorText, redraw: () => d.redraw(), say: (text) => toast(text) });

    const writeBlock = () => (!d.online() ? jt('team.actions.offline', 'Available when the team is online.') : d.role() === 'reader' ? jt('team.actions.reader', 'Only writers and admins can do this here.') : '');
    const latestPrompt = () => d.messages().findLast((m) => m && m.role === 'user' && m.kind !== TEAM) || null;
    function redoBlock(t, edit) {
      const base = writeBlock();
      if (base) return base;
      const author = authorOf(t.prompt);
      if (edit && author !== d.me()) return jt('team.actions.editWho', 'Only the member who asked can edit and resend this question.');
      if (!edit && author !== d.me() && d.role() !== 'admin') return jt('team.actions.regenerateWho', 'Only the member who asked, or a project admin, can regenerate this answer.');
      if (d.running()) return jt('team.actions.running', 'Wait until Jenny’s turn ends.');
      return live.busy ? jt('team.actions.busy', 'Wait for the last action to finish.') : '';
    }

    // A row: its turn, its prompt, the saved message it stands for, its words.
    function targetOf(row) {
      const turns = d.view().turns;
      if (row.dataset.turnId) {
        const turn = turns.find((one) => one.id === row.dataset.turnId);
        if (!turn) return null;
        const said = savedOf(turn);
        return { row, turn, prompt: turn.prompt || null, messageId: said ? said.id : '', text: String(turn.finalText || turn.text || ''), jenny: true, at: said ? said.timestamp : turn.startedAt };
      }
      const message = d.messages().find((m) => m.id === row.dataset.messageId);
      if (!message) return null;
      const team = message.kind === TEAM;
      const turn = team ? null : turns.find((one) => one.prompt && one.prompt.id === message.id) || null;
      const deleted = team && Boolean(message.deleted);
      return { row, turn, prompt: team ? null : message, message, team, deleted, messageId: message.id, text: deleted ? '' : String(message.content || ''), jenny: false, at: message.timestamp };
    }

    // Row 223 C10: the project's channel, with this message's link in its composer (an empty one takes it).
    const channelName = () => d.projectName() || jt('team.projects.untitled', 'Untitled conversation');
    // Row 223 Phase 7 (C12): a Chat chip staged for the channel's own box (rendererTeamComposerRefs) before it opens; without it, the link.
    function stageChip(t) {
      const chips = globalThis.rendererTeamComposerRefs;
      if (!t.messageId || !chips || typeof chips.stage !== 'function') return false;
      const label = String((typeof d.named === 'function' && d.named()) || '').replace(/\s+/gu, ' ').trim().slice(0, 200);
      try { return chips.stage(d.teamId, 'chan_' + d.projectId, { ref: { kind: 'conversation', session_id: d.sessionId, message_id: t.messageId }, label }) === true; } catch (_error) { return false; }
    }
    function replyInChannel(t) {
      const notify = globalThis.rendererTeamNotify;
      if (!notify || typeof notify.request !== 'function') return;
      if (stageChip(t)) { notify.request({ kind: 'open', teamId: d.teamId, channelId: 'chan_' + d.projectId }); return; }
      const links = teamModule('rendererTeamLink', './renderer-team-link');
      const token = links && t.messageId ? links.build({ teamId: d.teamId, sessionId: d.sessionId, messageId: t.messageId }, { teamId: d.teamId, conversationListed: (id) => id === d.sessionId }) : '';
      notify.request({ kind: 'open', teamId: d.teamId, channelId: 'chan_' + d.projectId });
      const slot = token ? doc.querySelector('[data-team-region="composer"]') : null;
      if (slot) slot.dispatchEvent(new (doc.defaultView.CustomEvent)('team-restore', { detail: { text: token + ' ' } }));
    }

    // A teammate's message: Send to Jenny (F13), Add reaction for a writer, Edit and Delete for its author.
    function teamItems(t) {
      if (!t.team || t.deleted) return [];
      const mine = authorOf(t.message) === d.me();
      const own = mine ? '' : jt('team.actions.messageWho', 'Only the person who wrote this message can change it.');
      const why = writeBlock() || own;
      const askWhy = writeBlock() || (typeof d.askJennyBlock === 'function' ? d.askJennyBlock() : '');
      return [
        { value: 'send-to-jenny', label: jt('team.actions.sendToJenny', 'Send to Jenny'), ...(fallback ? { iconHtml: fallback.SPARK_ICON } : {}), ...(askWhy ? { disabled: true, description: askWhy } : {}), action: () => d.askJennyMessage?.(t.messageId) },
        { value: 'react', label: jt('team.react.add', 'Add reaction'), ...(writeBlock() ? { disabled: true, description: writeBlock() } : {}), action: () => d.react(t.messageId, t.row) },
        { value: 'message-edit', label: jt('team.actions.messageEdit', 'Edit message'), ...(why ? { disabled: true, description: why } : {}), action: () => openPanel('message-edit', t) },
        { value: 'message-delete', label: jt('team.actions.messageDelete', 'Delete message'), ...(why ? { disabled: true, description: why } : {}), action: () => openPanel('message-delete', t) },
        { separator: true },
      ];
    }

    // Row 223 Phase 2 (D2 A): Reply in thread, for a writer, on a row that can hold a side-thread (`d.thread`: the column's).
    function threadItem(t) {
      const root = d.thread && d.thread.may() ? d.thread.rootOf(t.jenny ? t.turn : { kind: 'member', message: t.message }) : null;
      return root ? [{ value: 'reply-thread', label: jt('team.thread.replyIn', 'Reply in thread'), action: () => d.thread.open(root.id, root.kind, t.row) }] : [];
    }

    function saveItem(t, unsaved) {
      if (t.deleted) return [];
      const project = { id: d.projectId, name: d.projectName() };
      return [decisions.menuItem({ project, writer: d.role() !== 'reader', unsaved, open: () => decisions.open({ key: rowKey(t.row), project, text: t.text, nameOf: (id) => d.nameOf(id),
        ref: { kind: 'turn', session_id: d.sessionId, message_id: t.messageId } }) }),
        tickets.menuItem({ source: { kind: 'turn', session_id: d.sessionId, message_id: t.messageId }, text: t.text, unsaved })];
    }
    function mountDecision() {
      const old = d.root.querySelector('[data-decision-form]');
      if (old) old.remove();
      const key = decisions.key();
      const row = key ? decisionRow(key) : null;
      if (!row) return;
      const text = row.querySelector('.team-msg__text');
      if (text) text.insertAdjacentHTML('afterend', decisions.html(key)); else row.insertAdjacentHTML('beforeend', decisions.html(key));
    }

    const pinItem = (t, unsaved, excerpt = '') => pins.menuItem({ choices: [{ id: d.projectId, name: d.projectName(), role: d.role() }], source: { kind: 'conversation', session_id: d.sessionId, message_id: t.messageId }, excerpt,
      blocked: unsaved || (d.online() ? '' : jt('team.actions.offline', 'Available when the team is online.')), anchor: t.row, back: () => t.row });

    function bookmarkItems(t) {
      if (t.deleted || !t.messageId) return [];
      const text = () => {
        const body = t.row.querySelector('.team-msg__text')?.cloneNode(true);
        body?.querySelectorAll('.team-msg__edited').forEach((el) => el.remove());
        return body ? body.textContent : t.text;
      };
      const item = bookmarks?.menuItem(doc.defaultView, d.teamId, { target: { session_id: d.sessionId, message_id: t.messageId }, messageAt: t.at, text,
        where: () => (typeof d.named === 'function' && d.named()) || channelName() }, toast);
      return item ? [item] : [];
    }

    function itemsFor(t) {
      const off = (why) => (why ? { disabled: true, description: why } : {});
      const empty = t.text ? '' : jt('team.actions.nothing', 'There is nothing to copy yet.');
      const unsaved = t.messageId ? '' : jt('team.actions.unsaved', 'This answer is not saved yet.');
      const items = [
        { value: 'reply-project', label: jt('team.actions.replyIn', 'Reply in #{channel}', { channel: isolate(channelName()) }), action: () => replyInChannel(t) },
        ...threadItem(t),
        ...saveItem(t, unsaved),
        { separator: true },
        ...teamItems(t),
        { value: 'copy', label: jt('team.actions.copy', 'Copy'), ...off(empty), action: () => { const body = t.row.querySelector('.team-msg__text'); return copy(body ? body.textContent.trim() : t.text, jt('team.conv.copied', 'Copied')); } },
        { value: 'copy-markdown', label: jt('team.actions.copyMarkdown', 'Copy as Markdown'), ...off(empty), action: () => copy(t.text, jt('team.conv.copied', 'Copied')) },
        { value: 'work', label: jt('team.turn.showWorkTitle', 'Show Jenny’s work'), ...off(t.turn ? '' : jt('team.actions.noWork', 'Jenny has not answered this yet.')), action: () => d.openTurn(t.turn.id) },
        { value: 'copy-link', label: jt('team.link.copyLabel', 'Copy link'), ...off(unsaved), action: () => copyLink(t) },
        { value: 'copy-source', label: jt('team.message.copyWithSource', 'Copy with source'), ...off(empty), action: () => copySource(t) },
        { separator: true },
        ...(t.deleted ? [] : [pinItem(t, unsaved)]),
        ...bookmarkItems(t),
        { value: 'branch', label: jt('team.actions.branch', 'Branch from here'), ...off(writeBlock() || unsaved), action: () => branch(t.messageId) },
      ];
      const latest = latestPrompt();
      if (t.prompt && latest && t.prompt.id === latest.id) {
        items.push({ value: 'regenerate', label: jt('team.actions.regenerate', 'Regenerate'), ...off(redoBlock(t, false)), action: () => openPanel('redo', t) },
          { value: 'edit', label: jt('team.actions.edit', 'Edit and resend'), ...off(redoBlock(t, true)), action: () => openPanel('edit', t) });
      }
      return items;
    }

    function showMenu(opts) {
      const api = menuApi();
      if (!api || typeof api.show !== 'function') return false;
      const after = opts.onHide;
      api.show({ className: 'team-msg-menu', ...opts, onHide: () => { live.menu = false; if (typeof after === 'function') after(); } });
      live.menu = true;
      return true;
    }
    function openRowMenu(row, point, anchor = null) {
      const t = targetOf(row);
      if (!t) return false;
      const btn = anchor || null;
      const shown = showMenu({ ...(point ? { anchorX: point.x, anchorY: point.y } : { anchorEl: btn || row }), rootEl: btn || row, restoreFocusTo: btn || row,
        ariaLabel: jt('team.acts.label', 'Message actions'), items: itemsFor(t),
        onHide: () => { if (btn && btn.isConnected) btn.setAttribute('aria-expanded', 'false'); } });
      if (shown && btn) btn.setAttribute('aria-expanded', 'true');
      return shown;
    }
    const rowAt = (target) => {
      const row = target?.closest?.(ROW);
      return row && d.root.contains(row) && row.closest('[data-conv-region="log"], [data-conv-region="live"]') ? row : null;
    };

    function toast(text) {
      const host = d.root.querySelector('.team-conv__stage') || d.root;
      if (live.toast) { d.timers.clear(live.toast.timer); live.toast.el.remove(); }
      const el = doc.createElement('div');
      el.className = 'team-copied';
      el.innerHTML = '<div class="inv-toast" role="status" aria-live="polite"><div class="inv-toast__body"><div class="inv-toast__message" dir="auto">' + escapeHtml(text) + '</div></div></div>';
      host.appendChild(el);
      const mine = { el, timer: 0 };
      mine.timer = d.timers.set(() => { el.remove(); if (live.toast === mine) live.toast = null; }, TOAST_MS);
      live.toast = mine;
    }
    async function copy(text, said) {
      const clipboard = doc.defaultView?.jennyShell?.clipboard;
      let ok;
      try { ok = Boolean(text && clipboard && typeof clipboard.writeText === 'function') && (await clipboard.writeText(text), true); } catch (_error) { ok = false; }
      if (!live.disposed) toast(ok ? said : jt('team.message.copyFailed', 'The message could not be copied.'));
    }
    function copyLink(t) {
      const links = teamModule('rendererTeamLink', './renderer-team-link');
      const token = links ? links.build({ teamId: d.teamId, sessionId: d.sessionId, messageId: t.messageId }, { teamId: d.teamId, conversationListed: (id) => id === d.sessionId }) : '';
      if (!token) { toast(jt('team.link.copyFailed', 'The link could not be copied.')); return null; }
      return copy(token, jt('team.link.copied', 'Link copied'));
    }
    function copySource(t, text = t.text) {
      const actions = teamModule('rendererTeamMessageActions', './renderer-team-message-actions');
      if (!actions || typeof actions.buildQuote !== 'function') return null;
      const name = t.jenny ? jt('team.conv.jenny', 'Jenny') : d.nameOf(authorOf(t.message || t.prompt)) || jt('team.chat.formerMember', 'Former member');
      return copy(actions.buildQuote({ name, where: d.projectName(), date: dayOf(t.at), text }), jt('team.message.copiedWithSource', 'Copied with source'));
    }

    async function once(method, payload) {
      if (live.busy || live.disposed) return null;
      live.busy = true;
      const answer = await d.call(method, payload);
      live.busy = false;
      return live.disposed ? null : answer;
    }
    // A refusal is said in a toast; `ok(answer)` runs on an ok answer.
    async function act(method, extra, ok, fail) {
      const answer = await once(method, { ...scope, ...extra });
      if (answer && !answer.ok) { const msg = d.errorText(answer.error); toast(msg); if (fail) fail(msg); } else if (answer) ok(answer);
      return Boolean(answer && answer.ok);
    }
    const branch = (id) => act('projectBranch', { message_id: id }, (a) => { if (d.onOpenConversation && d.onOpenConversation(a.session_id) === true) return; const n = globalThis.rendererTeamNotify; if (n && n.request) n.request({ kind: 'conversation', teamId: d.teamId, sessionId: a.session_id, projectId: d.projectId, fresh: true }); });
    const ask = (id, approvalId, extra = {}, fail) => act('projectAskTeammate', { member_id: id, ...(approvalId ? { approval_id: approvalId } : {}), ...extra }, () => toast(jt('team.actions.asked', 'Asked {name}', { name: d.nameOf(id) })), fail);
    const askButton = (approvalId) => [...d.root.querySelectorAll('.approval-dock [data-conv-act="ask"], .team-conv-ask [data-conv-act="ask"]')].find((b) => b.dataset.approvalId === approvalId) || null;
    const askModal = review ? review.createAskModal({ modal, isDisposed: () => live.disposed, canAsk: () => d.role() !== 'reader', snapshot: d.snapshot, root: d.root, nameOf: d.nameOf, send: ask, askButton }) : null;
    function openAsk(memberId, approvalId) {
      if (isModalPanel(live.panel)) live.panel = null;
      askModal.open(memberId, approvalId);
    }

    // The project's members, kept 30 s; `quiet`: a background read says nothing when it fails.
    async function membersList(quiet = false) {
      const now = Date.now();
      if (live.members && now - live.membersAt < MEMBERS_MS) return live.members;
      live.reading = true;
      const answer = await d.call('projectMembers', { team_id: d.teamId, project_id: d.projectId });
      live.reading = false;
      if (live.disposed || !answer) return null;
      if (!answer.ok || !Array.isArray(answer.members)) { if (!quiet) toast(d.errorText(answer.error)); return null; }
      live.members = answer.members.filter((m) => m && typeof m.member_id === 'string').slice(0, 256);
      live.membersAt = now;
      return live.members;
    }
    // Read once in the background (the names' tooltips and the mention list); the conversation is drawn again when it lands.
    function loadMembers() { if (!live.members && !live.reading) void membersList(true).then((list) => { if (list && !live.disposed) d.redraw(); }); }
    // Ask: the project's members but this one.
    async function pick(anchor, approvalId) {
      const list = await membersList();
      if (!list || !anchor.isConnected) return;
      // An approval is asked of a writer or an admin: a reader cannot answer it. Then the ask form opens (C12).
      const people = list.filter((m) => m.member_id !== d.me() && (!approvalId || m.role !== 'reader')).slice(0, PICK_MAX);
      const items = people.map((m) => ({ value: m.member_id, label: isolate(d.nameOf(m.member_id)), action: () => (approvalId && review ? openAsk(m.member_id, approvalId) : ask(m.member_id, approvalId)) }));
      const heading = jt('team.actions.askHeading', 'Ask a teammate to look');
      if (!items.length) items.push({ value: 'none', disabled: true, label: jt('team.actions.askNobody', 'Nobody else is in this project.') });
      showMenu({ anchorEl: anchor, rootEl: anchor, restoreFocusTo: anchor, heading, ariaLabel: heading, items });
    }
    // Row 259 D3 B: clicking "(edited)" toggles the inline Markdown edit history under the message body.
    function toggleVersions(anchor) {
      const row = anchor.closest(ROW);
      const t = row ? targetOf(row) : null;
      const list = t && t.team && Array.isArray(t.message.edits) ? t.message.edits.filter((e) => e && typeof e.text === 'string') : [];
      if (!list.length) return;
      const open = !live.openVersions.has(t.messageId);
      if (open) live.openVersions.add(t.messageId); else live.openVersions.delete(t.messageId);
      anchor.setAttribute('aria-expanded', String(open));
      d.redraw();
      promptRow(t.messageId)?.querySelector('[data-team-msg-action="versions"]')?.focus({ preventScroll: true });
    }

    const button = (act, label, variant, disabled = false, why = '') => actionButton({ label, variant, size: 'sm', title: disabled && why ? why : label, disabled, dataset: { 'conv-act': act } });
    const waits = () => jt('team.actions.busy', 'Wait for the last action to finish.');
    const status = (note) => (note ? '<p class="team-set-note" role="status" dir="auto">' + escapeHtml(note) + '</p>' : '');
    const isModalPanel = (p) => Boolean(p && (p.kind === 'redo' || p.kind === 'message-delete'));
    function panelAlive(p) {
      if (p.kind === 'message-delete') {
        const m = d.messages().find((one) => one && one.id === p.promptId);
        return Boolean(m && m.kind === TEAM && !m.deleted && authorOf(m) === d.me() && d.role() !== 'reader');
      }
      const latest = latestPrompt();
      return Boolean(latest && latest.id === p.promptId && d.role() !== 'reader' && (authorOf(latest) === d.me() || d.role() === 'admin') && (p.busy || !d.running()));
    }
    function panelSpec(p) {
      const isRedo = p.kind === 'redo';
      const title = isRedo ? jt('team.actions.regenerate', 'Regenerate') : jt('team.actions.messageDelete', 'Delete message');
      const summary = isRedo ? jt('team.actions.regenerateConfirm', 'The current answer is replaced. Branch from here first to keep it.') : jt('team.actions.messageDeleteConfirm', 'Delete this message for everyone? Its place says it was deleted.');
      const actions = [...(isRedo ? [{ id: 'branch', label: jt('team.actions.branchFirst', 'Branch first'), variant: 'secondary', disabled: p.busy || !p.answerId }] : []),
        { id: 'cancel', label: jt('team.projects.cancel', 'Cancel'), variant: 'secondary', disabled: p.busy }, { id: 'confirm', label: title, variant: 'primary', disabled: p.busy }];
      return {
        key: p.kind + ':' + p.promptId, tone: 'danger', title, summary, bodyHtml: status(p.note), actions, canClose: () => !p.busy,
        onAction: (action) => { if (action === 'confirm') void redo(); else if (action === 'branch' && p.answerId && !p.busy) { const id = p.answerId; closePanel(); void branch(id); } },
        onClose: () => { if (live.panel === p) live.panel = null; },
        restoreFocus: () => promptRow(p.promptId) || d.root.querySelector('.team-msg[tabindex="0"], .team-msg') || d.root,
      };
    }
    function syncModal() {
      if (live.disposed) return;
      if (askModal && askModal.sync()) return;
      if (isModalPanel(live.panel)) {
        if (panelAlive(live.panel)) { modal.sync(panelSpec(live.panel)); return; }
        live.panel = null;
      }
      modal.sync(null);
    }
    function panelHtml(p) {
      const message = p.kind === 'message-edit';
      return '<div class="team-edit team-conv-act" data-conv-act-panel="' + p.kind + '"><textarea class="team-edit__input" rows="2" dir="auto" spellcheck="true" maxlength="' + (message ? TEXT_MAX : d.promptMax) + '" aria-label="'
        + escapeHtml(message ? jt('team.actions.messageEditLabel', 'Edit your message') : jt('team.actions.editLabel', 'Edit your question')) + '"' + (p.busy ? ' disabled' : '') + '></textarea><div class="team-edit__bar"><span class="team-edit__hint">'
        + escapeHtml(message ? jt('team.actions.messageEditHint', 'Enter to save · Esc to cancel') : jt('team.actions.editHint', 'Enter to send · Esc to cancel')) + '</span>' + button('panel-cancel', jt('team.projects.cancel', 'Cancel'), 'ghost', p.busy, waits())
        + button('edit-save', message ? jt('team.next.save', 'Save') : jt('team.actions.editSave', 'Save and send'), 'primary', p.busy) + '</div>' + status(p.note) + '</div>';
    }
    const panelEl = () => d.root.querySelector('[data-conv-act-panel]');
    const promptRow = (id) => [...d.root.querySelectorAll('.team-msg[data-message-id]')].find((el) => el.dataset.messageId === id) || null;
    // The redo confirm or the editor in its row, again after a write of the log took it away.
    function mount(focus) {
      const p = live.panel;
      const old = panelEl();
      if (old) old.remove();
      if (isModalPanel(p)) { syncModal(); return; }
      const row = p ? promptRow(p.promptId) : null;
      if (!row) return;
      const text = row.querySelector('.team-msg__text');
      if (text) text.insertAdjacentHTML('afterend', panelHtml(p)); else row.insertAdjacentHTML('beforeend', panelHtml(p));
      const el = panelEl();
      const field = el.querySelector('textarea');
      if (field) field.value = p.value;
      const active = doc.activeElement;
      const to = field || el.querySelector('button:not([disabled])'); // a busy panel has none
      if (to && (focus || !active || active === doc.body)) to.focus({ preventScroll: true });
    }
    function openPanel(kind, t) {
      const said = t.turn ? savedOf(t.turn) : null;
      const target = t.prompt || t.message;
      const wasModal = isModalPanel(live.panel);
      live.panel = { kind, promptId: target.id, answerId: said ? said.id : '', value: String(target.content || ''), busy: false, note: '' };
      if (isModalPanel(live.panel)) askModal?.drop();
      else if (wasModal && !askModal?.isActive()) modal.close({ restore: false, reason: 'replace' });
      mount(true);
    }
    function closePanel() {
      const p = live.panel;
      live.panel = null;
      if (isModalPanel(p)) { if (modal.isOpen()) modal.close({ restore: true, reason: 'close' }); return; }
      mount();
      const row = p && promptRow(p.promptId);
      if (row) row.focus({ preventScroll: true });
    }
    async function redo() {
      const p = live.panel;
      if (!p || p.busy) return;
      if (isModalPanel(p) && !panelAlive(p)) { closePanel(); return; }
      if (p.kind === 'message-edit' || p.kind === 'message-delete') { void changeMessage(p); return; }
      const prompt = p.value.trim();
      if (p.kind === 'edit' && (!prompt || prompt.length > d.promptMax)) { p.note = prompt ? jt('team.conv.tooLong', 'That message is too long to send.') : jt('team.actions.editEmpty', 'Write the question first.'); mount(true); return; }
      if (live.busy) { p.note = waits(); mount(true); return; } // another action is out
      p.busy = true;
      p.note = '';
      mount(false);
      const answer = await once(p.kind === 'edit' ? 'projectEditResend' : 'projectRegenerate', { ...scope, message_id: p.promptId, ...(p.kind === 'edit' ? { prompt } : {}) });
      const shown = live.panel === p;
      if (!answer || !answer.ok) { if (shown) { p.busy = false; p.note = answer ? d.errorText(answer.error) : ''; mount(true); } return; }
      if (shown) closePanel();
      if (!live.disposed) d.redraw();
    }
    // A teammate's message edited or deleted in its row (conversationMessageEdit / conversationMessageDelete).
    async function changeMessage(p) {
      const text = p.value.trim();
      if (p.kind === 'message-edit' && (!text || text.length > TEXT_MAX)) { p.note = text ? jt('team.conv.tooLong', 'That message is too long to send.') : jt('team.actions.messageEmpty', 'Write the message first.'); mount(true); return; }
      if (live.busy) { p.note = waits(); mount(true); return; }
      p.busy = true;
      p.note = '';
      mount(false);
      const edit = p.kind === 'message-edit';
      const answer = await once(edit ? 'conversationMessageEdit' : 'conversationMessageDelete', { ...scope, message_id: p.promptId, ...(edit ? { text } : {}) });
      const shown = live.panel === p;
      if (!answer || !answer.ok) { if (shown) { p.busy = false; p.note = answer ? d.errorText(answer.error) : ''; mount(true); } return; }
      if (shown) closePanel();
    }

    function receipts() {
      const snap = d.snapshot();
      const list = snap && Array.isArray(snap.receipts) ? snap.receipts : [];
      if (list !== live.receipts) {
        live.receipts = list;
        // A plan's decision is drawn by the plan row (its words are not Allowed or Declined).
        live.placeable = list.filter((r) => r && r.tool_name !== 'exit_plan_mode' && (typeof r.call_id === 'string' || typeof r.approval_id === 'string'));
        live.key = live.placeable.map((r) => [r.seq, r.outcome, r.call_id || '', r.approval_id || ''].join(':')).join('|');
        live.calls = null;
      }
      // The approvals whose receipt `under` draws: those whose tool call is in a held message, older pages included
      // (a long running turn pushes earlier turns out of the newest page).
      const messages = d.messages();
      if (live.calls !== messages) {
        live.calls = messages;
        const calls = callIdsOf({ messages });
        live.placed = new Set(live.placeable.filter((r) => belongs(r, calls)).map((r) => r.approval_id).filter(Boolean));
      }
      return live.placeable;
    }
    const callIdsOf = (turn) => (turn.messages || []).map((m) => (m && m.tool_call && typeof m.tool_call.call_id === 'string' ? m.tool_call.call_id : '')).filter(Boolean);
    const belongs = (r, calls) => (typeof r.call_id === 'string' && calls.includes(r.call_id)) || (typeof r.approval_id === 'string' && calls.some((id) => r.approval_id.endsWith('_' + id)));
    const approverName = (r) => { const id = r.approver_member_id; return id ? (id === d.me() ? jt('team.conv.you', 'You') : d.nameOf(id)) : jt('settings.team.activity.someone', 'Someone'); };
    // L74.8: a decided approval's receipt has its thread's reply foot (the plan row's own; there only when the thread has replies).
    const footOf = (r) => (r.approval_id && typeof d.approvalFoot === 'function' ? String(d.approvalFoot(r.approval_id) || '') : '');
    function receiptRow(r, item) {
      return receiptLine(r, item) + (r.outcome === 'answered' ? '' : footOf(r)); // a question's answer has no approval thread
    }
    function receiptLine(r, item) {
      const id = r.approver_member_id;
      const name = approverName(r);
      const time = d.timeText(r.decided_at);
      if (r.outcome === 'answered') return resolved('allowed', jt('team.actions.answeredBy', 'Answered by {name} · {time}', { name, time }));
      if (r.outcome === 'expired') return resolved('withdrawn', jt('team.actions.expired', 'Expired at {time}: nobody answered in time.', { time }));
      const prompter = r.prompter_member_id && r.prompter_member_id !== id ? d.nameOf(r.prompter_member_id) : '';
      // Which call this answered: the host's tool in words and the saved call's path, cleaned as the turn's line words it.
      const call = (item.messages || []).find((m) => m && m.tool_call && belongs(r, [m.tool_call.call_id]));
      const tl = teamModule('rendererTeamProjectTimeline', './renderer-team-project-timeline'), rules = teamModule('rendererTeamProjectRules', './renderer-team-project-rules');
      const what = tl && rules ? tl.toolWhat(rules.toolHead(r.tool_name || (call ? call.tool_call.tool_name : '')), call) : '';
      return d.receiptHtml({ outcome: r.outcome, approver: name, prompter, time, asked: '', rule: '', failed: '', what });
    }
    // Row 221 C6: a member's Allow or Deny is a note on its step, "Allowed by Dot \u00b7 2:07 PM": Map(call id -> the
    // note's markup) for the calls of `item` (the last answer of a call wins).
    // An answer to Jenny's question is a note on its step too ("Answered by Dot"), never counted as an approval.
    const NOTED = { allowed: 'allowed', declined: 'denied', answered: 'answered' };
    function stepNotes(item) {
      const map = new Map();
      const list = item && item.kind === 'turn' ? receipts() : [];
      const calls = list.length ? callIdsOf(item) : [];
      const steps = calls.length ? teamModule('rendererTeamTurnSteps', './renderer-team-turn-steps') : null;
      if (!steps) return map;
      for (const r of list) {
        const call = NOTED[r.outcome] ? calls.find((id) => belongs(r, [id])) : '';
        if (!call) continue;
        map.set(call, steps.noteHtml({ decision: NOTED[r.outcome], name: approverName(r), time: d.timeText(r.decided_at) }));
      }
      return map;
    }
    // A call answered while it waited, that never ran, has no result: its saved status waits for ever. `messages` with that
    // status as the host's receipt says it ended (the same array when there is nothing to settle).
    const UNRUN = { declined: 'denied', changed: 'cancelled', expired: 'timed_out' };
    function settledMessages(item) {
      const list = item.kind === 'turn' && item.status !== 'running' ? receipts().filter((r) => UNRUN[r.outcome]) : [];
      if (!list.length) return item.messages;
      const ran = new Set((item.messages || []).map((m) => m?.tool_result?.call_id).filter(Boolean));
      const endOf = (m) => { const id = m?.tool_call?.call_id; const r = id && !ran.has(id) ? list.find((x) => belongs(x, [id])) : null; return r ? UNRUN[r.outcome] : ''; };
      if (!(item.messages || []).some(endOf)) return item.messages;
      return item.messages.map((m) => { const status = endOf(m); return status ? { ...m, tool_call: { ...m.tool_call, status } } : m; });
    }
    // What has no step to stand on stays a quiet line under the turn: an answered question, an approval nobody answered,
    // and an answer whose step is not drawn (`noted`: the call ids whose note a step carries).
    function under(item, noted = null) {
      if (!item || (item.kind !== 'turn' && !item.message)) return '';
      if (item.kind !== 'turn') return item.message.deleted ? '' : tickets.partFor([item.message.id]).html;
      return receiptsUnder(item, noted) + tickets.partFor([item.id, ...(item.messages || []).map((m) => m.id)], item.text, true).html;
    }
    function receiptsUnder(item, noted) {
      const list = receipts();
      const calls = list.length ? callIdsOf(item) : [];
      const onStep = (r) => Boolean(noted && NOTED[r.outcome]) && calls.some((id) => noted.has(id) && belongs(r, [id]));
      const mine = calls.length ? list.filter((r) => belongs(r, calls) && !onStep(r)) : [];
      return mine.length ? '<div class="team-conv__receipts team-conv__receipts--turn">' + mine.map((r) => receiptRow(r, item)).join('') + '</div>' : '';
    }

    const iconButton = (act, label, why, svg) => actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: label, title: why || label, disabled: Boolean(why), ariaHaspopup: 'menu',
      dataset: { 'conv-act': act }, trustedHtml: svg });
    function headHtml() {
      if (askModal?.isActive() || isModalPanel(live.panel)) syncModal();
      if (d.board) return '';
      return iconButton('ask', jt('team.actions.ask', 'Ask a teammate'), writeBlock(), ASK_ICON);
    }
    // A reader's card has no controls (D10); the head's Ask stays greyed. `s`: the card's state (the review parts read its Second Eyes lock).
    function askHtml(a, s = {}) {
      if (d.role() === 'reader') return '';
      const held = review ? review.askState(a, { ...s, projectName: d.projectName() }) : { label: '', why: '' };
      if (askModal?.matches(a.approval_id) && (a.state === 'ready_waiting_gpu' || s.changed || held.why)) { askModal.drop(); syncModal(); }
      const label = held.label || jt('team.actions.askApproval', 'Ask a teammate…');
      const why = writeBlock() || held.why;
      return '<p class="team-conv-ask">' + actionButton({ label, variant: 'ghost', size: 'sm', title: why || jt('team.actions.askApprovalTitle', 'Ask another member to decide this approval'), disabled: Boolean(why),
        ariaHaspopup: 'menu', dataset: { 'conv-act': 'ask', 'approval-id': String(a.approval_id || '') } }) + '</p>';
    }

    function onContextMenu(event) {
      const row = rowAt(event.target);
      if (!row || event.defaultPrevented || event.target.closest(EDITABLE) || event.target.isContentEditable === true) return;
      const t = targetOf(row);
      if (!t) return;
      const pinEntry = !t.deleted ? pinItem(t, t.messageId ? '' : jt('team.actions.unsaved', 'This answer is not saved yet.')) : null;
      const selItems = fallback ? fallback.buildSelectionOrTargetItems({ event, doc, copyText: (text) => copy(text, jt('team.conv.copied', 'Copied')),
        copyWithSource: t.deleted ? null : (text) => copySource(t, text), pinSelection: pinEntry && !pinEntry.disabled ? (text) => pinItem(t, t.messageId ? '' : jt('team.actions.unsaved', 'This answer is not saved yet.'), text).action() : null,
        rowItems: itemsFor(t), rowMenuLabel: jt('team.acts.label', 'Message actions') }) : null;
      const shown = selItems && selItems.length
        ? showMenu({ anchorX: event.clientX, anchorY: event.clientY, rootEl: row, restoreFocusTo: row, ariaLabel: jt('team.context.label', 'Selection actions'), items: selItems })
        : openRowMenu(row, { x: event.clientX, y: event.clientY });
      if (shown) event.preventDefault();
    }
    function onKeydown(event) {
      const target = event.target;
      const p = live.panel;
      if (p && !isModalPanel(p) && target?.closest?.('[data-conv-act-panel]')) {
        if (event.key === 'Escape' || event.key === 'Esc') { event.preventDefault(); event.stopPropagation(); if (!p.busy) closePanel(); return; }
        if ((p.kind === 'edit' || p.kind === 'message-edit') && target.tagName === 'TEXTAREA' && event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); void redo(); }
        return;
      }
      if (live.menu || !(event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) return;
      const row = rowAt(target);
      if (row && row === target && openRowMenu(row, null)) event.preventDefault();
    }
    function onInput(event) {
      if (live.panel && !isModalPanel(live.panel) && event.target?.closest?.('[data-conv-act-panel="edit"] textarea, [data-conv-act-panel="message-edit"] textarea')) live.panel.value = event.target.value;
    }
    function onClick(event) {
      const more = event.target?.closest?.('[data-project-action="row-menu"]');
      if (more && !more.disabled && d.root.contains(more)) { const row = rowAt(more); if (row) openRowMenu(row, null, more); return; }
      const edited = event.target?.closest?.('[data-team-msg-action="versions"]');
      if (edited && !edited.disabled && d.root.contains(edited)) { toggleVersions(edited); return; }
      const target = event.target?.closest?.('[data-conv-act]');
      if (!target || target.disabled || !d.root.contains(target)) return;
      switch (target.dataset.convAct) {
        case 'ask': void pick(target, target.dataset.approvalId || ''); return;
        case 'edit-save': void redo(); return;
        case 'panel-cancel': if (live.panel && !isModalPanel(live.panel) && !live.panel.busy) closePanel(); return;
        default:
      }
    }
    const listeners = [['contextmenu', onContextMenu], ['keydown', onKeydown], ['input', onInput], ['change', onInput], ['click', onClick]];
    for (const [type, handler] of listeners) d.root.addEventListener(type, handler);

    loadMembers();
    return {
      headHtml, askHtml, under, stepNotes, settledMessages,
      versionsOpen: (id) => live.openVersions.has(id),
      // The project role's word of a member ('' until the members are read).
      roleOf: (id) => { const m = live.members && live.members.find((one) => one.member_id === id); return m ? roleWord(m.role) : ''; },
      // The @ list's people (row 223 C7): Jenny, then the project's members but this one.
      mentionable: () => [{ id: 'jenny', name: jt('team.conv.jenny', 'Jenny') }].concat((live.members || []).filter((m) => m.member_id !== d.me())
        .map((m) => ({ id: m.member_id, name: d.nameOf(m.member_id) })).filter((p) => p.name)),
      underKey: () => { receipts(); return live.key + '|' + tickets.version(); },
      ticketHtml: () => (d.board ? '' : tickets.headHtml()),
      ticketHint: () => (d.board || !tickets.ticket() || d.messages().some((m) => m && m.role === 'assistant') ? '' : jt('team.tickets.chatHint', 'Say what you want done, then Ask Jenny. She has read the ticket.')),
      // A decision drawn under its turn: the client's copy is not drawn below.
      placed: (approvalId) => { receipts(); return live.placed.has(approvalId); },
      mark(el) {
        if (askModal?.isActive() || isModalPanel(live.panel)) syncModal();
        if (live.panel && !isModalPanel(live.panel) && !panelEl() && el.querySelector(ROW)) mount(false);
        if (decisions.isOpen() && !d.root.querySelector('[data-decision-form]') && el.querySelector(ROW)) mountDecision();
      },
      refresh() { live.members = null; loadMembers(); if (askModal?.isActive() || isModalPanel(live.panel)) syncModal(); },
      dispose() {
        live.disposed = true;
        live.panel = null;
        live.openVersions.clear();
        askModal?.drop();
        modal.dispose();
        decisions.dispose();
        tickets.dispose();
        pins.dispose();
        for (const [type, handler] of listeners) d.root.removeEventListener(type, handler);
        if (live.menu) menuApi()?.hide?.({ restoreFocus: false });
        if (live.toast) { d.timers.clear(live.toast.timer); live.toast.el.remove(); live.toast = null; }
      },
    };
  }

  return { createActions };
});
