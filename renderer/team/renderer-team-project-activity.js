/* Team tab: a project page's Activity section, for the project's admins (row 123, slice 3-10; picks_3-10.md
 * "Project page" 4, E31). The project audit only (`projectAudit`): approvals answered and expired, files uploaded,
 * downloaded and copied in, files put back or edited in Files, chats resolved or reopened, and the always-allow rules. It holds counts and ids, never a file or folder name and
 * no membership change, so each kind gets one sentence from what an entry carries.
 *
 * The host reads the audit backwards (`before_seq`: the newest page below it, oldest first, at most 100 a page; its
 * `next_cursor` is the page's oldest seq, the next `before_seq`, or null at the start). So the newest 100 are one call
 * (a `before_seq` no entry reaches), and "Show earlier activity" reads the 100 before the oldest held, and so on, each
 * sequence number once. Shown: 20 at first, then everything read. Cap: 500 entries held; past that the oldest go and
 * the button stops. Each entry's sentence is built once, when it is read. The page reads it again on the project's
 * rules, requests or a finished transfer.
 *
 * `createActivity({ teamId, projectId, call, nameOf(id), conversationTitle(id), timeText(ms), errorText, onChange() })`
 * -> { rows(), onClick(target), refresh(), dispose() }. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'));
    return;
  }
  root.rendererTeamProjectActivity = factory(root.rendererTeamProjectColumn);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const PAGE = 100;
  const FIRST_SHOWN = 20;
  const MAX_HELD = 500;
  const NEWEST = Number.MAX_SAFE_INTEGER; // a before_seq no entry reaches: the tail
  const SLOT = '\u2063';
  let activitySeq = 0;

  function inv() { return globalThis.inventory || {}; }
  const panelMenus = () => globalThis.rendererTeamPanelMenus || (typeof require === 'function' ? (() => { try { return require('./renderer-team-panel-menus'); } catch (_e) { return null; } })() : null);
  const tag = () => globalThis.jennyI18n?.tag?.() || undefined;
  const number = (n) => Number(n || 0).toLocaleString(tag());
  // "118 MB", "4.2 KB": the size in the page's own words.
  function sizeText(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return jt('team.projects.sizeGb', '{n} GB', { n: (n / 1024 ** 3).toLocaleString(tag(), { maximumFractionDigits: 1 }) });
    if (n >= 1024 * 1024) return jt('team.projects.sizeMb', '{n} MB', { n: Math.round(n / 1024 ** 2).toLocaleString(tag()) });
    if (n >= 1024) return jt('team.projects.sizeKb', '{n} KB', { n: Math.round(n / 1024).toLocaleString(tag()) });
    return jt('team.projects.sizeB', '{n} bytes', { n: number(n) });
  }

  // One sentence per audit kind. `who(id)`: a member's name; `where(id)`: a conversation's title or ''.
  function sentence(entry, who, where) {
    const actor = who(entry.actor_member_id);
    const prompter = who(entry.prompter_member_id);
    const rules = globalThis.rendererTeamProjectRules || require('./renderer-team-project-rules');
    const tool = entry.kind.startsWith('rule_') ? rules.toolPhrase(entry.tool_name || '') : entry.tool_name || ''; // a rule's tool in words
    const title = column.clean(where(entry.session_id));
    const d = entry.detail || {};
    const params = { actor, prompter, tool, conversation: title };
    switch (entry.kind) {
      case 'approval_decided':
        if (entry.decision === 'denied') {
          return title ? jt('team.activity.denied', '{actor} denied {prompter}’s turn the use of {tool} in “{conversation}”', params)
            : jt('team.activity.deniedHere', '{actor} denied {prompter}’s turn the use of {tool}', params);
        }
        return title ? jt('team.activity.allowed', '{actor} allowed {prompter}’s turn to use {tool} in “{conversation}”', params)
          : jt('team.activity.allowedHere', '{actor} allowed {prompter}’s turn to use {tool}', params);
      case 'approval_not_applied':
        return title ? jt('team.activity.notApplied', '{actor}’s answer to {prompter}’s turn in “{conversation}” came too late and changed nothing', params)
          : jt('team.activity.notAppliedHere', '{actor}’s answer to {prompter}’s turn came too late and changed nothing', params);
      case 'approval_expired':
        return title ? jt('team.activity.expired', 'An approval in “{conversation}” expired with nobody to answer', params)
          : jt('team.activity.expiredHere', 'An approval expired with nobody to answer');
      case 'files_uploaded':
        return jtn('team.activity.uploaded', d.files || 0, { actor, size: sizeText(d.bytes), n: number(d.files) }, '{actor} uploaded {n} file ({size})', '{actor} uploaded {n} files ({size})');
      case 'files_downloaded':
        return jtn('team.activity.downloaded', d.files || 0, { actor, size: sizeText(d.bytes), n: number(d.files) }, '{actor} downloaded a copy: {n} file ({size})', '{actor} downloaded a copy: {n} files ({size})');
      case 'files_copied_in':
        return jtn('team.activity.copiedIn', d.files || 0, { size: sizeText(d.bytes), n: number(d.files) }, 'The host’s owner copied in {n} file ({size}) on the host', 'The host’s owner copied in {n} files ({size}) on the host');
      case 'rule_added': return jt('team.activity.ruleAdded', '{actor} always allowed {tool} in this project', { actor, tool });
      case 'rule_requested':
        return title ? jt('team.activity.ruleRequested', '{actor} asked the admins to always allow {tool}, from “{conversation}”', params)
          : jt('team.activity.ruleRequestedHere', '{actor} asked the admins to always allow {tool}', params);
      case 'rule_request_allowed': return jt('team.activity.ruleAllowed', '{actor} agreed to always allow {tool}', { actor, tool });
      case 'rule_request_changed': return jt('team.activity.ruleChanged', '{actor} agreed to always allow {tool}, narrowed', { actor, tool });
      case 'rule_request_declined': return jt('team.activity.ruleDeclined', '{actor} said no to always allowing {tool}', { actor, tool });
      case 'rule_removed': return jt('team.activity.ruleRemoved', '{actor} stopped always allowing {tool}', { actor, tool });
      case 'brain_brief_changed': return jt('team.activity.brainBrief', '{actor} changed the brief', { actor });
      case 'brain_decision_added': return jt('team.activity.brainAdded', '{actor} added a decision', { actor });
      case 'brain_decision_changed': return jt('team.activity.brainChanged', '{actor} edited a decision', { actor });
      case 'brain_decision_archived': return jt('team.activity.brainArchived', '{actor} archived a decision', { actor });
      case 'brain_decision_restored': return jt('team.activity.brainRestored', '{actor} restored a decision', { actor });
      case 'brain_decision_deleted': return jt('team.activity.brainDeleted', '{actor} deleted a decision', { actor });
      case 'board_deleted': return jt('team.activity.boardDeleted', '{actor} deleted a board', { actor });
      case 'board_restored': return jt('team.activity.boardRestored', '{actor} restored a board', { actor });
      case 'board_batch_reverted': return jt('team.activity.boardReverted', '{actor} took back a change on a board', { actor });
      case 'board_bulk_removed': return jtn('team.activity.boardBulkRemoved', d.items || 0, { actor, n: number(d.items) }, '{actor} removed {n} item from a board', '{actor} removed {n} items from a board');
      case 'board_proposal_accepted':
        return d.change === 0 ? jtn('team.activity.boardAccepted', d.count || 0, { actor, prompter, n: number(d.count) }, '{actor} accepted {n} board change that {prompter} asked Jenny for', '{actor} accepted {n} board changes that {prompter} asked Jenny for')
          : jt('team.activity.boardAcceptedOne', '{actor} accepted a board change that {prompter} asked Jenny for', { actor, prompter });
      case 'board_proposal_rejected':
        return d.change === 0 ? jtn('team.activity.boardRejected', d.count || 0, { actor, prompter, n: number(d.count) }, '{actor} rejected {n} board change that {prompter} asked Jenny for', '{actor} rejected {n} board changes that {prompter} asked Jenny for')
          : jt('team.activity.boardRejectedOne', '{actor} rejected a board change that {prompter} asked Jenny for', { actor, prompter });
      case 'file_reverted': return jt('team.activity.fileReverted', '{actor} put a file back to an earlier copy.', { actor });
      case 'file_edited_inline': return jt('team.activity.fileEdited', '{actor} edited a file in Files.', { actor });
      case 'review_policy_changed': // the log holds the settings after the change, so two lines side by side tell what moved
        if (d.second_eyes === undefined || d.protected_paths === undefined) return jt('team.activity.reviewChanged', '{actor} changed how reviews work', { actor });
        return d.second_eyes ? jtn('team.activity.reviewChangedOn', d.protected_paths, { actor, n: number(d.protected_paths) }, '{actor} changed how reviews work: second eyes on, {n} protected path', '{actor} changed how reviews work: second eyes on, {n} protected paths')
          : jtn('team.activity.reviewChangedOff', d.protected_paths, { actor, n: number(d.protected_paths) }, '{actor} changed how reviews work: second eyes off, {n} protected path', '{actor} changed how reviews work: second eyes off, {n} protected paths');
      case 'execution_mode_changed': return jt('team.activity.commandsChanged', '{actor} changed where commands run', { actor });
      case 'env_prepare_started': return jt('team.activity.depsStarted', '{actor} started preparing the packages', { actor });
      case 'env_prepare_finished':
        return d.ok === 1 ? jt('team.activity.depsReady', 'The packages {actor} asked for are ready', { actor }) : jt('team.activity.depsFailed', 'The packages {actor} asked for could not be prepared', { actor });
      case 'question_answered':
        return title ? jt('team.activity.questionAnswered', '{actor} answered Jenny’s question in “{conversation}”', params) : jt('team.activity.questionAnsweredHere', '{actor} answered Jenny’s question', params);
      case 'question_declined':
        return title ? jt('team.activity.questionDeclined', '{actor} dismissed Jenny’s question in “{conversation}”', params) : jt('team.activity.questionDeclinedHere', '{actor} dismissed Jenny’s question', params);
      case 'approval_target_changed':
        return title ? jt('team.activity.targetChanged', '{actor} allowed {tool} in “{conversation}”, but the file had changed, so nothing was done', params)
          : jt('team.activity.targetChangedHere', '{actor} allowed {tool}, but the file had changed, so nothing was done', params);
      case 'conversation_resolved':
        return title ? jt('team.activity.chatResolved', '{actor} resolved “{conversation}”.', params) : jt('team.activity.chatResolvedHere', '{actor} resolved a chat.', params);
      case 'conversation_reopened':
        return title ? jt('team.activity.chatReopened', '{actor} reopened “{conversation}”.', params) : jt('team.activity.chatReopenedHere', '{actor} reopened a chat.', params);
      default: return jt('team.activity.other', 'Something changed in this project');
    }
  }

  function sentenceHtml(entry, who, where) {
    const plain = sentence(entry, who, where);
    const sid = entry && typeof entry.session_id === 'string' ? entry.session_id : '';
    const title = sid ? column.clean(where(sid)) : '';
    if (!sid || !title || typeof inv().actionButton !== 'function') return escapeHtml(plain);
    const templated = sentence(entry, who, () => SLOT);
    const parts = escapeHtml(templated).split(SLOT);
    if (parts.length !== 2) return escapeHtml(plain);
    const link = inv().actionButton({ plain: true, className: 'team-brain__src team-activity__link', label: title,
      title: jt('team.activity.openChat', 'Open {conversation}', { conversation: title }),
      dataset: { 'project-action': 'activity-open', 'session-id': sid } });
    return parts[0] + link + parts[1];
  }

  function createActivity({ teamId, projectId, call, nameOf, conversationTitle, timeText, errorText, onChange, open = null, onOpenConversation = null }) {
    const ids = { team_id: teamId, project_id: projectId };
    const activityId = String(++activitySeq);
    let boundDoc = null;
    let entries = []; // newest first: { entry, text, html }
    let olderFrom = 0; // the before_seq that reads the page before the oldest held; 0: none left
    let all = false;
    let reading = false;
    let loaded = false; // a refresh keeps what was shown until its answer
    let error = '';
    let disposed = false;
    let epoch = 0;

    const page = (beforeSeq) => call('projectAudit', { ...ids, before_seq: beforeSeq, limit: PAGE });
    const said = (list) => list.map((entry) => ({ entry, text: sentence(entry, nameOf, conversationTitle), html: sentenceHtml(entry, nameOf, conversationTitle) }));
    const keep = (list) => { entries = list.slice(0, MAX_HELD); if (list.length > MAX_HELD) olderFrom = 0; };

    function openConversation(sessionId, sourceEl) {
      if (!sessionId || typeof sessionId !== 'string') return;
      if (typeof onOpenConversation === 'function') { onOpenConversation(sessionId); return; }
      if (typeof open === 'function') { open({ kind: 'conversation', teamId, sessionId }); return; }
      const notify = globalThis.rendererTeamNotify;
      if (notify && typeof notify.request === 'function') { notify.request({ kind: 'conversation', teamId, sessionId }); return; }
      if (sourceEl && typeof sourceEl.dispatchEvent === 'function') {
        try {
          const win = (sourceEl.ownerDocument && sourceEl.ownerDocument.defaultView) || globalThis;
          const EventCtor = win.CustomEvent || CustomEvent;
          sourceEl.dispatchEvent(new EventCtor('team:open-conversation', { bubbles: true, detail: { teamId, projectId, sessionId } }));
        } catch (_e) { /* fail soft when no navigation listener is present */ }
      }
    }

    async function load() {
      const run = ++epoch;
      reading = true;
      error = '';
      onChange();
      const newest = await page(NEWEST);
      if (disposed || run !== epoch) return;
      reading = false;
      loaded = true;
      if (!newest.ok) error = errorText(newest.error);
      else {
        keep(said(newest.entries.slice().reverse()));
        olderFrom = newest.next_cursor || 0;
      }
      onChange();
    }

    async function older() {
      if (!olderFrom || reading) return;
      const run = epoch;
      reading = true;
      onChange();
      const answer = await page(olderFrom);
      if (disposed || run !== epoch) return;
      reading = false;
      if (!answer.ok) { error = errorText(answer.error); onChange(); return; }
      // Each sequence number once, whatever overlap the host sends: not one already held, nor twice in the page.
      const seen = new Set(entries.map((item) => item.entry.seq));
      const before = answer.entries.filter((entry) => entry.seq < olderFrom && !seen.has(entry.seq) && seen.add(entry.seq)).reverse();
      olderFrom = before.length ? answer.next_cursor || 0 : 0;
      keep(entries.concat(said(before)));
      onChange();
    }

    // The page's line: the latest thing that happened, and the log under it.
    function rows() {
      bindDoc();
      if (!loaded && !error) return {};
      const shown = all ? entries : entries.slice(0, FIRST_SHOWN);
      const lines = shown.map((item) => '<li><time>' + escapeHtml(timeText(item.entry.at)) + '</time><span dir="auto">' + item.html + '</span></li>').join('');
      const more = !all && entries.length > FIRST_SHOWN ? 'show' : (all && olderFrom ? 'older' : '');
      const label = more === 'older' ? jt('team.activity.earlier', 'Show earlier activity') : jt('team.activity.showAll', 'Show all activity');
      const after = more ? '<div class="team-set-after">' + inv().actionButton({ label, variant: 'ghost', size: 'sm', title: label, disabled: reading, dataset: { 'project-action': 'activity-more' } }) + '</div>' : '';
      const empty = !entries.length && loaded && !error ? '<p class="team-page__fact">' + escapeHtml(jt('team.activity.none', 'Nothing has happened in this project yet.')) + '</p>' : '';
      const now = entries.length ? jt('team.activity.now', 'Latest: {what}, {time}', { what: entries[0].text.replace(/[.。]$/, ''), time: timeText(entries[0].entry.at) }) : error || jt('team.activity.nowNone', 'Nothing yet');
      return { activity: { now, may: false, body: '<section data-team-project-section="activity" data-activity-id="' + activityId + '"><h4 class="team-sec-quiet">' + escapeHtml(jt('team.activity.heading', 'Activity')) + '</h4>' + empty
        + (lines ? '<ul class="team-set-log">' + lines + '</ul>' : '') + after + (error ? '<p class="team-set-note" role="status">' + escapeHtml(error) + '</p>' : '') + '</section>' } };
    }

    function onClick(target) {
      const action = target && target.dataset ? target.dataset.projectAction : '';
      if (action === 'activity-open') {
        const sid = target.dataset.sessionId;
        if (sid) openConversation(sid, target);
        return true;
      }
      if (action !== 'activity-more') return false;
      if (!all) { all = true; onChange(); } else void older();
      return true;
    }

    function onContextMenu(event) {
      if (disposed || !event || event.defaultPrevented) return false;
      const pm = panelMenus();
      const target = event.target;
      if (!pm || !target || typeof target.closest !== 'function' || pm.isEditable(target)) return false;
      const sec = target.closest('[data-activity-id="' + activityId + '"]');
      if (!sec) return false;
      const li = target.closest('li');
      if (!li || !sec.contains(li)) return false;
      const list = li.parentNode;
      const idx = list && list.children ? Array.prototype.indexOf.call(list.children, li) : -1;
      const shown = all ? entries : entries.slice(0, FIRST_SHOWN);
      const found = idx >= 0 && idx < shown.length ? shown[idx] : null;
      const span = li.querySelector('span');
      const text = (found ? found.text : (span ? span.textContent : li.textContent) || '').trim();
      const sid = (found && found.entry && typeof found.entry.session_id === 'string' && found.entry.session_id) || '';
      const doc = target.ownerDocument || globalThis.document;
      const items = [];
      if (text) items.push({ value: 'copy-entry', label: jt('team.activity.copyEntry', 'Copy entry'), action: () => { void pm.copyText(text, doc); } });
      if (sid) items.push({ value: 'open-conversation', label: jt('team.activity.openConversation', 'Open conversation'), action: () => openConversation(sid, li) });
      if (!items.length) return false;
      return pm.openMenu(event, items, { ariaLabel: jt('team.activity.menuLabel', 'Activity actions'), restoreFocusTo: li, stopPropagation: true });
    }

    function bindDoc() {
      const doc = globalThis.document;
      if (boundDoc === doc || disposed) return;
      if (boundDoc && typeof boundDoc.removeEventListener === 'function') boundDoc.removeEventListener('contextmenu', onContextMenu);
      boundDoc = doc && typeof doc.addEventListener === 'function' ? doc : null;
      if (boundDoc) boundDoc.addEventListener('contextmenu', onContextMenu);
    }

    bindDoc();
    // The first read starts after the page holds this section (its first redraw would otherwise make another).
    void Promise.resolve().then(() => { if (!disposed) void load(); });
    return {
      rows,
      onClick,
      onContextMenu,
      refresh: load,
      dispose() {
        disposed = true;
        if (boundDoc && typeof boundDoc.removeEventListener === 'function') boundDoc.removeEventListener('contextmenu', onContextMenu);
        boundDoc = null;
        entries = [];
      },
    };
  }

  return { createActivity, sizeText };
});
