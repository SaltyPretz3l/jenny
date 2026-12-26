/* Team tab: the "Projects" section of the left column (row 123, slice 3-10; owner picks 3-10,
 * "Left column", fork 1 A). Between Direct messages and GPUs. Pure markup plus the tab state it owns,
 * kept for the session like the shown channel:
 *
 * - The page shown per team: `proj:<project id>` (the project page) or `conv:<session id>` (a shared conversation),
 *   else none (the channel frame). These are not channel ids (every channel id starts with `chan_`), so they key
 *   their own frames, like the New message view's `channels.NEW`.
 * - Folds: open or folded per team, per member and per project, kept per team on this PC (renderer-team-list-prefs.js,
 *   so they survive a restart); the first project is open until the member decides. The Projects heading folds the
 *   whole section the same way (that fold is in the same record, written by the tab and given here as
 *   `helpers.folded`); folded, the heading alone shows what waits inside.
 * - Row 223 Phase 7 (C10): under a project its pinned chats come first (a pin in the glyph slot), then the other open
 *   chats, then one "Resolved ({n})" row, folded shut by default (kept per member and project like the project folds; the
 *   chat that is open stays drawn); a chat marked Needs review has the amber dot after its name. The order, the marks and
 *   the menu entries are renderer-team-project-lifecycle.js's.
 * - The create field per team: the name typed so far, a refusal sentence, busy.
 *
 * Row 223 Phase 3: under a project's own channel its sub-channels (rows of kind `project_sub`): the live ones in name order, indented one
 * step, each a normal channel row; the archived ones after them, muted. A writer's "+" area also has "New channel" (`psub-new`),
 * greyed at 16 live sub-channels, the host's cap; a folded project's unread and mention count its live sub-channels too.
 * A project row has a chevron (fold), its name (opens the page), "being deleted" where the data says so, and an
 * admin's waiting always-allow requests as a count. Under it, indented: its channel ("#{project}", the existing
 * project channel row; while the chat rows do not hold it yet, a row that opens nothing: "still loading"), its
 * conversations ("running", an approval count) and "New chat" (named "New Project Chat in {project}"; writers and admins). The team owner's
 * projects they are not in are muted rows, name only, "You are not in this project". The plus on the label (owners
 * and members, E22) opens the create field in place. Every name is drawn escaped, bidi isolated (dir="auto") and cut
 * by CSS; a name the host gave longer than 80 characters is cut here too.
 *
 * Shared by the project views (no script file of their own): `button`, `plain` (host text with
 * bidi and zero-width characters removed and cut, for an approval's summary and a saved path), and the checks main
 * makes before it sends (services/team/ipc-methods.js and the host's rules), mirrored so the person reads the
 * matching sentence: `checkName`, `checkFolder`, `checkReason`. tests/team-project-rules-client.test.js pins them
 * to main's. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-list-prefs'), require('./renderer-team-project-lifecycle'));
    return;
  }
  root.rendererTeamProjectColumn = factory(root.rendererTeamListPrefs, root.rendererTeamProjectLifecycle);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (prefs, lifecycle) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const PROJECT = 'proj:';
  const CONVERSATION = 'conv:';
  const NAME_MAX = 80;
  const CREATE_ID = 'teamProjectNewName';
  const RENAME_ID = 'teamConversationRename';
  const TITLE_MAX = 80;
  const PSUB_MAX = 16; // the host's cap on live sub-channels in one project
  const SVG = (paths) => '<svg viewBox="0 0 16 16" aria-hidden="true">' + paths + '</svg>';
  const CHEVRON = SVG('<path d="m4.5 6.5 3.5 3.5 3.5-3.5"/>'); // the Allow caret's (chat-tools.css draws it)
  // The shared disclosure chevron: leading for folds (the control's aria-expanded turns it; `foldMark(open)` for a glyph slot that
  // nests it), trailing for a picker button.
  const FOLD = '<span class="inv-disclosure-chevron" aria-hidden="true"></span>';
  const PICK = '<span class="inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span>';
  const foldMark = (open) => '<span class="inv-disclosure-chevron' + (open ? ' is-open' : '') + '" aria-hidden="true"></span>';
  const PLUS = SVG('<path d="M8 3.5v9M3.5 8h9"/>');
  const DOTS = SVG('<circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/>');
  const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  const HIDDEN = /[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

  function inv() { return globalThis.inventory || {}; }
  const cut = (text, max) => { const chars = Array.from(text); return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text; };
  // A host name as shown: bidi controls removed (dir="auto" isolates it), cut to the host's own bound.
  function clean(text, max = NAME_MAX) { return cut(String(text == null ? '' : text).replace(BIDI, ''), max); }
  // Host text a person decides on (an approval's summary, a saved path): bidi and zero-width characters removed, cut.
  function plain(text, max) { return cut(String(text == null ? '' : text).replace(HIDDEN, '').trim(), max); }

  // The one button of the project views: an action on `data-project-action`, a tooltip on every one.
  function button(action, label, { variant = 'secondary', title = label, disabled = false, dataset = {}, ariaLabel = '', ariaDescription = '' } = {}) {
    return inv().actionButton({ label, variant, size: 'sm', title, disabled, dataset: { 'project-action': action, ...dataset },
      ...(ariaLabel ? { ariaLabel } : {}), ...(ariaDescription ? { ariaDescription } : {}) });
  }
  // Writes `html` into `el`, keeping a field named in `keepIds` that is already there (its node, value, caret, IME
  // composition and undo): the nodes around it are replaced, the field and its ancestors stay, their attributes (all
  // but a field's value) taken from the new markup. With no such field, or none in the new markup, it is a plain write.
  function writeKeeping(el, html, keepIds) {
    const doc = el.ownerDocument;
    const field = keepIds.map((id) => doc.getElementById(id)).find((node) => node && el.contains(node));
    const holder = field ? doc.createElement('template') : null;
    if (holder) holder.innerHTML = html;
    const twin = holder ? holder.content.querySelector('[id="' + field.id + '"]') : null;
    if (!twin) { el.innerHTML = html; return; }
    patchAround(el, holder.content, field, twin);
  }
  function patchAround(live, fresh, field, twin) {
    const keep = [...live.childNodes].find((node) => node === field || node.contains(field));
    const match = [...fresh.childNodes].find((node) => node === twin || node.contains(twin));
    for (const node of [...live.childNodes]) if (node !== keep) node.remove();
    const incoming = [...fresh.childNodes];
    const at = incoming.indexOf(match);
    for (const node of incoming.slice(0, at)) keep.before(node);
    keep.after(...incoming.slice(at + 1));
    for (const attr of [...keep.attributes]) if (!match.hasAttribute(attr.name) && attr.name !== 'value') keep.removeAttribute(attr.name);
    for (const attr of [...match.attributes]) if (attr.name !== 'value' && keep.getAttribute(attr.name) !== attr.value) keep.setAttribute(attr.name, attr.value);
    if (keep !== field) patchAround(keep, match, field, twin);
  }

  // ---------------------------------------------------------- main's checks

  const CONTROL = /\p{Cc}/u;
  const ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  const bytes = (text) => (ENCODER ? ENCODER.encode(text).length : text.length * 3);
  // A project name (ipc-methods.js projectName): 1 to 80 UTF-16 units, no control character; sent trimmed.
  function checkName(text) {
    const name = String(text == null ? '' : text).trim();
    return name && name.length <= NAME_MAX && !CONTROL.test(name) ? { ok: true, name } : { ok: false, reason: 'team_project_name_invalid' };
  }
  // A rule's folder (server/team/project-rules-match.js validateFolder with path-segments.js): relative, 1 to 8
  // segments, at most 255 characters and 512 bytes, each segment a name the upload rules take, none hidden, no
  // C1, separator, bidi or zero-width character. Sent trimmed of spaces at its ends.
  const SEGMENT_BAD = /[\\:<>"|?*\p{Cc}]/u;
  const RESERVED = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]) *(?:\..*)?$/iu;
  const UNSAFE = /[\u0080-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200b-\u200d\ufeff]/u;
  const wellFormed = (text) => typeof text.isWellFormed !== 'function' || text.isWellFormed();
  function checkFolder(text) {
    const folder = String(text == null ? '' : text).trim();
    const segments = folder.split('/');
    const bad = !folder || folder.length > 255 || bytes(folder) > 512 || segments.length > 8 || /^[A-Za-z]:/u.test(folder) || !wellFormed(folder) || UNSAFE.test(folder)
      || segments.some((s) => !s || s.startsWith('.') || bytes(s) > 255 || SEGMENT_BAD.test(s) || /[. ]$/u.test(s) || RESERVED.test(s));
    return bad ? { ok: false, reason: 'team_rule_folder_invalid' } : { ok: true, folder };
  }
  // A decline reason (server/team/member-schema.js isInputText, 200): NFC, no control, separator, bidi or hidden
  // character (a joiner, an emoji presentation or a Han variation selector excepted), something visible, at most 200
  // characters. Sent trimmed and in NFC.
  const INVISIBLE = /[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
  const IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;
  const NOT_VISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Z}\p{Cf}\u{2800}]/gu;
  function allowedIgnorable(point, previous) {
    if (point === '\u200c' || point === '\u200d') return true;
    if (previous === undefined) return false;
    if (/^\p{Script=Han}$/u.test(previous)) return /^[\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]$/u.test(point);
    return (point === '\ufe0e' || point === '\ufe0f') && /^[\p{Extended_Pictographic}0-9#*]$/u.test(previous);
  }
  function checkReason(text) {
    const reason = String(text == null ? '' : text).trim().normalize('NFC');
    const points = Array.from(reason);
    const bad = !reason || points.length > 200 || reason.trim() !== reason || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(reason) || INVISIBLE.test(reason)
      || reason.replace(/[\p{Cf}\p{Z}]/gu, '').length === 0 || reason.replace(NOT_VISIBLE, '').length === 0
      || points.some((point, index) => IGNORABLE.test(point) && !allowedIgnorable(point, points[index - 1]));
    return bad ? { ok: false, reason: 'team_rule_reason_invalid' } : { ok: true, reason };
  }

  // ------------------------------------------------------------- tab state

  const views = new Map(); // team id -> 'proj:<id>' | 'conv:<id>'
  const creating = new Map(); // team id -> { name, error, busy }
  const fresh = new Map(); // team id -> a page just opened whose row has not arrived yet
  const rowing = new Map(); // team id -> { sessionId, mode: 'rename' | 'confirm' | 'note', value, busy, note }: one conversation row

  const isPage = (id) => typeof id === 'string' && (id.startsWith(PROJECT) || id.startsWith(CONVERSATION));
  const projectPage = (projectId) => PROJECT + projectId;
  const conversationPage = (sessionId) => CONVERSATION + sessionId;
  const idOf = (page) => String(page).slice(String(page).indexOf(':') + 1);
  function viewOf(teamId) { return views.get(teamId) || ''; }
  function show(teamId, page, opened = false) {
    if (page) views.set(teamId, page); else views.delete(teamId);
    if (opened && page) fresh.set(teamId, page); else fresh.delete(teamId);
  }
  // A page just created (a project, a conversation) is shown before the list names it; once listed it is settled.
  const isFresh = (teamId, page) => fresh.get(teamId) === page;
  function settle(teamId, page) { if (fresh.get(teamId) === page) fresh.delete(teamId); }
  // A project's fold inside a team's record: this member's id and the project's.
  const foldKey = (memberId, projectId) => memberId + '|' + projectId;
  function isOpen(teamId, memberId, projectId, index) {
    const kept = prefs.projectOpen(teamId, foldKey(memberId, projectId));
    return kept === undefined ? index === 0 : kept;
  }
  function toggle(teamId, memberId, projectId, index) { prefs.setProjectOpen(teamId, foldKey(memberId, projectId), !isOpen(teamId, memberId, projectId, index)); }
  function anyOpen(teamId, memberId, projectIds) { return (projectIds || []).some((id, index) => isOpen(teamId, memberId, id, index)); }
  function setAllOpen(teamId, memberId, projectIds, open) { for (const id of projectIds || []) prefs.setProjectOpen(teamId, foldKey(memberId, id), open === true); }
  // A project gone from this member's list: its fold goes too.
  function pruneFolds(teamId, memberId, projectIds) { prefs.pruneProjects(teamId, memberId + '|', projectIds); }
  // The project's Resolved fold: shut until the member opens it.
  const resolvedOpen = (teamId, memberId, projectId) => prefs.resolvedOpen(teamId, foldKey(memberId, projectId));
  function toggleResolved(teamId, memberId, projectId) { prefs.setResolvedOpen(teamId, foldKey(memberId, projectId), !resolvedOpen(teamId, memberId, projectId)); }
  function createOf(teamId) { return creating.get(teamId) || null; }
  function openCreate(teamId) {
    if (!creating.has(teamId)) creating.set(teamId, { name: '', error: '', busy: false });
  }
  function closeCreate(teamId) { creating.delete(teamId); }
  // A team left or gone: its pages and its field go; the folds are the member's own and stay on this PC.
  function forgetTeam(teamId) { views.delete(teamId); creating.delete(teamId); fresh.delete(teamId); rowing.delete(teamId); }
  function rowOf(teamId) { return rowing.get(teamId) || null; }
  function openRow(teamId, sessionId, mode, value = '') { rowing.set(teamId, { sessionId, mode, value, busy: false, note: '' }); }
  function closeRow(teamId) { rowing.delete(teamId); }
  // Drops any non-busy create, rename or delete modal state for a team (status error notes stay on their row).
  function clearIdle(teamId) {
    const field = creating.get(teamId);
    if (field && !field.busy) creating.delete(teamId);
    const row = rowing.get(teamId);
    if (row && row.mode !== 'note' && !row.busy) rowing.delete(teamId);
  }

  // What the row's menu offers this member (role: the project role, the team owner counts as an admin; a read-only team
  // member may neither rename nor delete). A choice the member may not use stays, disabled, with the reason.
  function rowMenu({ role, owner = false, running = false, teamRole = '' }) {
    const readOnly = teamRole === 'read_only';
    const admin = !readOnly && (owner || role === 'admin' || role === 'owner');
    const mayRename = !readOnly && (admin || role === 'writer');
    let reason = '';
    if (!admin) reason = jt('team.projects.deleteAdmins', 'Only the project’s admins can delete');
    else if (running) reason = jt('team.projects.deleteRunning', 'A turn is running. Stop it first');
    return [
      { id: 'rename', label: jt('team.projects.convRename', 'Rename'), disabled: !mayRename, danger: false, description: mayRename ? '' : jt('team.projects.renameReader', 'Only writers and admins can rename') },
      { id: 'delete', label: jt('team.projects.convDelete', 'Delete'), disabled: Boolean(reason), danger: true, description: reason },
    ];
  }

  // --------------------------------------------------------------- markup

  function iconButton(action, label, svg, dataset = {}) {
    return inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: label, title: label, dataset: { 'team-tab-action': action, ...dataset }, trustedHtml: svg });
  }

  // "{name}, {facts}": a row's or a heading's name with what it carries, in words.
  const withFacts = (name, facts) => jt('team.projects.rowWith', '{name}, {facts}', { name, facts });
  // A chat row's unread messages as a number; 100 stands for "more than 99".
  const unreadOf = (row) => (row ? (row.unread_capped === true ? 100 : Math.max(0, Number(row.unread) || 0)) : 0);

  // The amber mark of approvals that wait (row 221 D4 A): the pending dot and the number, never the unread pill. The
  // row it stands on says the count in words.
  const waitMark = (count) => '<span class="team-wait" aria-hidden="true"><span class="status-dot status-dot--pending"></span>' + escapeHtml(String(count)) + '</span>';
  // The grey pill of unread messages, as a channel row draws it (`unread`: 100 stands for "more than 99").
  const unreadPill = (unread, mention) => '<span class="team-count"' + (mention ? ' data-mention="true"' : '') + ' aria-hidden="true">' + (unread > 99 ? '99+' : escapeHtml(String(unread))) + '</span>';

  // A section's heading in the list (row 221, the list spec's C5): a button that folds the section, with
  // `aria-expanded`, the tab's own action (`data-team-tab-action="section-fold"`, `data-section`). Folded, it shows what
  // waits inside in the rows' own marks (`waits`: approvals; `unread`: messages, 100 for "more than 99") and says so in
  // its name. `fact`: a quiet word at the heading's end ("3 online"); `add`: the heading's own control, trusted markup.
  function sectionHead({ key, text, folded = false, waits = 0, unread = 0, mention = false, fact = '', add = '' }) {
    const facts = [];
    if (folded && waits > 0) facts.push(jtn('team.projects.approvalsWaiting', waits, {}, '{count} approval waiting', '{count} approvals waiting'));
    if (folded && unread > 0) facts.push(unread > 99 ? jt('team.list.unreadMany', 'more than 99 unread') : jtn('team.list.unread', unread, {}, '{count} unread', '{count} unread'));
    const verb = folded ? jt('team.list.unfold', 'Unfold {section}', { section: text }) : jt('team.list.fold', 'Fold {section}', { section: text });
    const label = facts.length ? withFacts(verb, facts.join(', ')) : verb;
    const fold = inv().actionButton({ plain: true, className: 'team-label-fold', ariaLabel: label, title: label, ariaExpanded: !folded,
      dataset: { 'team-tab-action': 'section-fold', section: key }, trustedHtml: FOLD + '<span>' + escapeHtml(text) + '</span>' });
    const marks = (folded && waits > 0 ? waitMark(waits) : '') + (folded && unread > 0 ? unreadPill(unread, mention) : '');
    return '<h3 class="team-panel__label" data-team-section="' + escapeHtml(key) + '">' + fold + marks + (fact ? '<span class="team-panel__fact">' + escapeHtml(fact) + '</span>' : '') + add + '</h3>';
  }

  // `glyph`: the empty slot before the name, trusted markup ('' draws it empty, a conversation row's way; undefined draws
  // no slot; `glyphClass`: a modifier on it). `meta`: a quiet word after the name, escaped (the project a "Jump to" row
  // belongs to). `mark`: trusted markup right after the name, outside the trail. `tip`: a tooltip other than the name;
  // `expanded`: the row folds something (`aria-expanded`).
  function rowButton(action, { name, title, current = false, muted = false, trailing = '', dataset = {}, extraClass = '', glyph, glyphClass = '', meta = '', mark = '', tip = '', expanded, disabled = false }) {
    const html = inv().actionButton({
      plain: true, className: 'team-row team-row--link' + extraClass, ariaLabel: title, title: tip || title, disabled, ...(expanded === undefined ? {} : { ariaExpanded: expanded }),
      dataset: { 'team-tab-action': action, 'team-project-row': 'true', ...dataset },
      trustedHtml: (glyph === undefined ? '' : '<span class="team-row__glyph' + (glyphClass ? ' ' + glyphClass : '') + '" aria-hidden="true">' + glyph + '</span>')
        + '<span class="team-row__name"' + (muted ? ' data-muted="true"' : '') + ' dir="auto">' + escapeHtml(name) + '</span>' + mark
        + (meta ? '<span class="team-row__meta" dir="auto">' + escapeHtml(meta) + '</span>' : '') + trailing,
    });
    return current ? html.replace(/^(<[a-z]+)/, '$1 aria-current="true"') : html.replace(/^(<[a-z]+)/, '$1 aria-current="false"');
  }

  // A project channel the chat rows do not hold yet: drawn (the project exists) but not a link, since opening it would
  // fall back to #team. It becomes the normal channel row once the chat rows list it.
  function loadingChannelRow(channelId, projectName) {
    const label = jt('team.projects.defaultChannel', 'general');
    const title = jt('team.projects.defaultChannelTitle', '#general in {project}', { project: projectName });
    const tip = jt('team.projects.channelLoading', 'This channel is still loading.');
    return inv().actionButton({ plain: true, className: 'team-row', ariaLabel: withFacts(title, tip), title: tip, dataset: { 'team-channel-loading': channelId },
      trustedHtml: '<span class="team-row__glyph" aria-hidden="true">#</span><span class="team-row__name" dir="auto">' + escapeHtml(label) + '</span>' }).replace(/^(<[a-z]+)/, '$1 aria-disabled="true"');
  }

  // Jenny waits in that chat for a person: it is then never also said to run.
  const waitsIn = (activity) => activity.approvals > 0 || activity.questions > 0;
  const asksWords = () => jt('team.atWork.asks', 'Jenny has a question');

  // A conversation row's link: the title, then (running dot, or what waits) at the end; its name says what the dot shows.
  function conversationLink(pv, row, title) {
    const activity = pv.activity[row.session_id] || null;
    const words = [];
    let trailing = '';
    if (activity && activity.running && !waitsIn(activity)) {
      const running = jt('team.projects.running', 'running');
      words.push(running);
      trailing += '<span class="status-dot status-dot--active" role="img" aria-label="' + escapeHtml(running) + '"></span>';
    }
    if (activity && waitsIn(activity)) {
      if (activity.approvals > 0) words.push(jtn('team.projects.approvalsWaiting', activity.approvals, {}, '{count} approval waiting', '{count} approvals waiting'));
      if (activity.questions > 0) words.push(asksWords());
      trailing += waitMark(activity.approvals || activity.questions);
    }
    words.push(...lifecycle.words(row));
    const label = words.length ? withFacts(title, words.join(', ')) : title;
    const pinned = lifecycle.pinnedOf(row);
    const status = lifecycle.statusOf(row);
    return rowButton('conv-open', { name: title, title: label, glyph: pinned ? lifecycle.PIN : '', glyphClass: pinned ? 'team-row__glyph--pin' : '', muted: status === 'resolved',
      mark: status === 'needs_review' ? lifecycle.reviewMark() : '', current: pv.current === conversationPage(row.session_id),
      trailing: trailing ? '<span class="team-row__trail">' + trailing + '</span>' : '', dataset: { 'session-id': row.session_id } });
  }

  function conversationMenuButton(row, project, title) {
    const label = jt('team.projects.rowActions', 'Actions for {title}', { title });
    return inv().actionButton({ plain: true, className: 'team-icon-btn team-row__menu', ariaLabel: label, title: label, ariaHaspopup: 'menu', ariaExpanded: false,
      dataset: { 'team-tab-action': 'conv-menu', 'session-id': row.session_id, 'project-id': project.id }, trustedHtml: DOTS });
  }

  // The row: its link and menu button, plus a status refusal's sentence under it (rename and delete open in a modal).
  function conversationRow(pv, row, project) {
    const title = clean(row.title) || jt('team.projects.untitled', 'Untitled conversation');
    const state = pv.rowing && pv.rowing.sessionId === row.session_id ? pv.rowing : null;
    const inside = conversationLink(pv, row, title) + conversationMenuButton(row, project, title);
    return '<div class="team-row--conv" data-conv-row="' + escapeHtml(row.session_id) + '" data-team-status="' + lifecycle.statusOf(row) + '">' + inside + '</div>'
      + (state && state.mode === 'note' && state.note ? '<p class="team-set-note team-proj__note" role="status">' + escapeHtml(state.note) + '</p>' : '');
  }

  // What a folded project shows of its rows, and what the Projects heading adds up over every joined project: its
  // channel's unread (100 stands for "more than 99"; `mention` when that channel mentions the member), the approvals
  // waiting over its listed conversations, the questions, and whether a turn runs that waits for nobody.
  function foldedFacts(pv, row, listed = pv.channelRowOf('chan_' + row.id)) {
    const live = pv.subsOf(row.id).live;
    const unread = unreadOf(listed) + live.reduce((sum, sub) => sum + unreadOf(sub), 0);
    const acts = lifecycle.openChats(pv.conversationsOf(row.id)).map((c) => pv.activity[c.session_id]).filter(Boolean); // a resolved chat is not counted
    return { unread, mention: unread > 0 && (Boolean(listed && listed.mention) || live.some((sub) => sub.mention)), running: acts.some((a) => a.running && !waitsIn(a)), approvals: acts.reduce((sum, a) => sum + (a.approvals > 0 ? a.approvals : 0), 0),
      questions: acts.reduce((sum, a) => sum + (a.questions > 0 ? a.questions : 0), 0) };
  }
  function projectTotals(pv) {
    return pv.projects.reduce((all, row) => {
      const one = foldedFacts(pv, row);
      return { waits: all.waits + one.approvals, unread: all.unread + one.unread, mention: all.mention || one.mention };
    }, { waits: 0, unread: 0, mention: false });
  }
  // The approvals waiting over every listed conversation of the joined projects (the hidden list's button counts them).
  function waitingIn(pv) { return pv && pv.loaded ? projectTotals(pv).waits : 0; }

  // A project's sub-channels under its channel: the live ones (name order), then the archived ones, muted like the Archived fold's.
  function subRows(pv, row, helpers) {
    const { live, archived } = pv.subsOf(row.id);
    const draw = (sub, className, title) => helpers.channelRow(sub, { name: clean(sub.name), title, className });
    const indent = ' team-row--sub';
    const muted = ' team-row--archived';
    return live.map((sub) => draw(sub, indent, '#' + clean(sub.name))).join('')
      + archived.map((sub) => draw(sub, indent + muted, jt('team.channels.row.archived', '{channel}, archived', { channel: '#' + clean(sub.name) }))).join('');
  }
  // Compact "+" in the project header to add a sub-channel; disabled with plain reason for readers or at the 16-channel cap.
  function newChannelButton(pv, row, name, writes) {
    const dataset = { 'team-tab-action': 'psub-new', 'project-id': row.id };
    if (!writes) {
      const reason = jt('team.psub.readerReason', 'Only {project}’s writers and admins can add channels.', { project: name });
      const label = withFacts(jt('team.psub.new', 'New channel'), reason);
      return inv().actionButton({ plain: true, className: 'team-icon-btn team-proj__add', ariaLabel: label, title: label, disabled: true, dataset, trustedHtml: PLUS })
        .replace(/^(<[a-z]+)/, '$1 aria-disabled="true"');
    }
    const full = pv.subsOf(row.id).live.length >= PSUB_MAX;
    const label = full ? jt('settings.team.reason.psubCap', 'This project has 16 channels, the most it can have.') : jt('team.psub.newIn', 'New channel in {project}', { project: name });
    return inv().actionButton({ plain: true, className: 'team-icon-btn team-proj__add', ariaLabel: label, title: label, disabled: full, dataset, trustedHtml: PLUS });
  }

  // A project's chats: the open ones (pinned first), the Resolved row and, opened, the resolved ones; the chat that is open stays drawn.
  function chatRows(pv, row) {
    const current = pv.current.startsWith(CONVERSATION) ? idOf(pv.current) : '';
    const shown = lifecycle.layout(pv.conversationsOf(row.id), { open: resolvedOpen(pv.teamId, pv.me, row.id), current });
    const draw = (chats) => chats.map((conversation) => conversationRow(pv, conversation, row)).join('');
    const fold = shown.fold ? rowButton('resolved-fold', { name: lifecycle.foldLabel(shown.fold.count), title: lifecycle.foldLabel(shown.fold.count), tip: lifecycle.foldTip(shown.fold.open),
      glyph: foldMark(shown.fold.open), extraClass: ' team-row--resolved-fold', expanded: shown.fold.open, dataset: { 'project-id': row.id } }) : '';
    return draw(shown.chats) + fold + draw(shown.resolved);
  }

  function projectBlock(pv, row, index, helpers) {
    const name = clean(row.name);
    const open = isOpen(pv.teamId, pv.me, row.id, index);
    const deleting = pv.deleting.has(row.id);
    const requests = pv.requests[row.id] || 0;
    const facts = [];
    let trailing = '';
    if (deleting) {
      facts.push(jt('team.projects.beingDeleted', 'being deleted'));
      trailing += '<span class="team-row__role" aria-hidden="true">' + escapeHtml(jt('team.projects.beingDeleted', 'being deleted')) + '</span>';
    }
    if (requests > 0) {
      facts.push(jtn('team.projects.requestsWaiting', requests, {}, '{count} always-allow request waits for you', '{count} always-allow requests wait for you'));
      trailing += '<span class="team-count" aria-hidden="true">' + escapeHtml(String(requests)) + '</span>';
    }
    const channelId = 'chan_' + row.id;
    const listed = pv.channelRowOf(channelId);
    if (!open) {
      // Folded: the row carries what its rows would show (the channel's unread count, a running turn, approvals waiting).
      const { unread, mention, running, approvals, questions } = foldedFacts(pv, row, listed);
      if (unread > 0) {
        facts.push(unread > 99 ? jt('team.projects.channelUnreadMany', 'more than 99 unread in its channel') : jtn('team.projects.channelUnread', unread, {}, '{count} unread in its channel', '{count} unread in its channel'));
        trailing += unreadPill(unread, mention);
      }
      if (running) {
        facts.push(jt('team.projects.running', 'running'));
        trailing += '<span class="status-dot status-dot--active" aria-hidden="true"></span>';
      }
      if (approvals > 0) facts.push(jtn('team.projects.approvalsWaiting', approvals, {}, '{count} approval waiting', '{count} approvals waiting'));
      if (questions > 0) facts.push(asksWords());
      if (approvals > 0 || questions > 0) trailing += waitMark(approvals || questions);
    }
    const label = facts.length ? withFacts(name, facts.join(', ')) : name;
    const fold = open ? jt('team.projects.fold', 'Fold {project}', { project: name }) : jt('team.projects.unfold', 'Unfold {project}', { project: name });
    const chevron = inv().actionButton({ plain: true, className: 'team-proj__chev', ariaLabel: fold, title: fold, ariaExpanded: open,
      dataset: { 'team-tab-action': 'project-fold', 'project-id': row.id, 'project-index': String(index) }, trustedHtml: FOLD });
    const defaultLabel = jt('team.projects.defaultChannel', 'general');
    const defaultTitle = jt('team.projects.defaultChannelTitle', '#general in {project}', { project: name });
    const channel = listed ? helpers.channelRow(listed, { name: defaultLabel, title: defaultTitle }) : loadingChannelRow(channelId, name);
    const writes = pv.teamRole !== 'read_only' && (row.role === 'admin' || row.role === 'writer' || row.role === 'owner');
    const addChannel = !deleting ? newChannelButton(pv, row, name, writes) : '';
    const kids = channel + subRows(pv, row, helpers) + chatRows(pv, row)
      + (writes && !deleting ? rowButton('conv-new', { name: jt('team.projects.newChat', 'New chat'), disabled: pv.making === true,
        title: jt('team.projects.newChatIn', 'New Project Chat in {project}', { project: name }), tip: pv.making ? jt('team.projects.creatingConversation', 'A conversation is being created.') : '',
        extraClass: ' team-proj__new', glyph: '+', dataset: { 'project-id': row.id } }) : '');
    return '<div class="team-proj" data-open="' + open + '" data-current="' + (pv.current === projectPage(row.id)) + '" data-team-project="' + escapeHtml(row.id) + '"><div class="team-proj__head">' + chevron
      + rowButton('project-open', { name, title: label, current: pv.current === projectPage(row.id), trailing, dataset: { 'project-id': row.id } }) + addChannel
      + '</div><div class="team-proj__kids">' + kids + '</div></div>';
  }

  // The owner's project they are not in: name only, muted, no chevron and nothing under it.
  function unjoinedBlock(pv, row) {
    const name = clean(row.name) || jt('team.projects.unnamed', 'A project');
    const tip = jt('team.projects.notMember', 'You are not in this project');
    return '<div class="team-proj" data-open="false" data-team-project="' + escapeHtml(row.project_id) + '"><div class="team-proj__head"><span class="team-proj__gap" aria-hidden="true"></span>'
      + rowButton('project-open', { name, title: jt('team.projects.notMemberRow', '{project}, you are not in this project', { project: name }), muted: true,
        current: pv.current === projectPage(row.project_id), dataset: { 'project-id': row.project_id, 'project-unjoined': 'true' } }).replace(/ title="[^"]*"/, ' title="' + escapeHtml(tip) + '"')
      + '</div></div>';
  }

  // Modal descriptor for the active rail overlay (New project, conversation Rename or Delete), or null when none applies.
  function modalSpec(pv, handlers = {}) {
    if (!pv || !pv.loaded) return null;
    const cancel = jt('team.projects.cancel', 'Cancel');
    const wrap = (meta, spec) => ({
      meta,
      spec: {
        ...spec,
        onInput: (event) => {
          const t = event.target;
          if (!t) return;
          if (meta.kind === 'create' && t.id === CREATE_ID) { const f = creating.get(meta.teamId); if (f) f.name = t.value; }
          if (meta.kind === 'rename' && t.id === RENAME_ID) { const r = rowing.get(meta.teamId); if (r && r.mode === 'rename') r.value = t.value; }
        },
        onAction: (id) => {
          if (id === 'create' && handlers.onCreate) { handlers.onCreate(meta.teamId); return true; }
          if (id === 'save' && handlers.onRename) { handlers.onRename(meta.teamId); return true; }
          if (id === 'delete' && handlers.onDelete) { handlers.onDelete(meta.teamId, meta.sessionId); return true; }
        },
        onClose: () => {
          if (meta.kind === 'create') creating.delete(meta.teamId);
          else { const r = rowing.get(meta.teamId); if (r && r.mode === meta.kind && r.sessionId === meta.sessionId) rowing.delete(meta.teamId); }
          if (handlers.onClosed) handlers.onClosed(meta);
        },
        restoreFocus: () => (handlers.restoreFocus ? handlers.restoreFocus(meta) : null),
      },
    });
    if (pv.create && pv.mayCreate) {
      const label = jt('team.projects.nameLabel', 'Project name');
      return wrap({ kind: 'create', teamId: pv.teamId, sessionId: '', projectId: '' }, {
        id: 'team-project-create', key: 'create:' + pv.teamId, sig: JSON.stringify(['create', Boolean(pv.create.busy), pv.create.error || '']),
        title: jt('team.projects.new', 'New project'),
        bodyHtml: '<div class="team-modal-form">'
          + globalThis.inventoryTextField({ id: CREATE_ID, label, value: pv.create.name, ariaLabel: label, placeholder: label, maxLength: NAME_MAX, disabled: pv.create.busy })
          + (pv.create.error ? '<p class="team-set-note" role="status">' + escapeHtml(pv.create.error) + '</p>' : '') + '</div>',
        submitAction: 'create', initialFocus: 'field', canClose: () => !pv.create.busy,
        actions: [{ id: 'cancel', label: cancel, disabled: pv.create.busy },
          { id: 'create', label: jt('team.projects.create', 'Create'), variant: 'primary', disabled: pv.create.busy }],
      });
    }
    const state = pv.rowing;
    if (!state || (state.mode !== 'rename' && state.mode !== 'confirm')) return null;
    const project = pv.projects.find((entry) => pv.conversationsOf(entry.id).some((c) => c.session_id === state.sessionId)) || null;
    const row = project ? pv.conversationsOf(project.id).find((c) => c.session_id === state.sessionId) : null;
    if (!row || !project) return null;
    const allowed = rowMenu({ role: project.role, owner: pv.teamRole === 'owner', running: Boolean(pv.activity[row.session_id]?.running), teamRole: pv.teamRole })
      .find((item) => item.id === (state.mode === 'rename' ? 'rename' : 'delete'));
    if (!state.busy && allowed && allowed.disabled) return null;
    const meta = { kind: state.mode, teamId: pv.teamId, sessionId: state.sessionId, projectId: project.id };
    if (state.mode === 'rename') {
      const label = jt('team.projects.convNameLabel', 'Conversation name');
      return wrap(meta, {
        id: 'team-conversation-rename', key: 'rename:' + pv.teamId + ':' + state.sessionId,
        sig: JSON.stringify(['rename', Boolean(state.busy), state.note || '']),
        title: jt('team.conv.rename', 'Rename this conversation'),
        bodyHtml: '<div class="team-modal-form">'
          + globalThis.inventoryTextField({ id: RENAME_ID, label, value: state.value, ariaLabel: label, maxLength: TITLE_MAX, disabled: state.busy })
          + (state.note ? '<p class="team-set-note" role="status">' + escapeHtml(state.note) + '</p>' : '') + '</div>',
        selectText: true, submitAction: 'save', initialFocus: 'field', canClose: () => !state.busy,
        actions: [{ id: 'cancel', label: cancel, disabled: state.busy },
          { id: 'save', label: jt('team.projects.save', 'Save'), variant: 'primary', disabled: state.busy }],
      });
    }
    const title = clean(row.title) || jt('team.projects.untitled', 'Untitled conversation');
    const sentence = jt('team.projects.deleteConversationConfirm', 'Delete “{title}” for everyone in {project}? This cannot be undone.', { title, project: clean(project.name) });
    return wrap(meta, {
      id: 'team-conversation-delete', key: 'delete:' + pv.teamId + ':' + state.sessionId, tone: 'danger',
      title: jt('team.projects.deleteConversation', 'Delete conversation'),
      bodyHtml: '<p class="team-modal__copy" dir="auto">' + escapeHtml(sentence) + '</p>'
        + (state.note ? '<p class="team-set-note" role="alert">' + escapeHtml(state.note) + '</p>' : ''),
      canClose: () => !state.busy,
      actions: [{ id: 'cancel', label: cancel, disabled: state.busy },
        { id: 'delete', label: jt('team.projects.convDelete', 'Delete'), variant: 'primary', disabled: state.busy }],
    });
  }

  // The section, or '' while the team is not online. `pv` is `columnView`'s; `helpers`: the tab view's
  // `channelRow(channel, { name, title, meta })` and `folded` (the member folded the section). Folded, the heading
  // stands alone with what waits inside; a load error shows the section anyway (New project opens in a modal).
  function sectionHtml(pv, helpers = {}) {
    if (!pv || (!pv.loaded && !pv.error)) return ''; // drawn once the list is read
    const add = pv.mayCreate ? iconButton('project-new', jt('team.projects.new', 'New project'), PLUS) : '';
    const folded = helpers.folded === true && !pv.error;
    const head = sectionHead({ key: 'projects', text: jt('team.projects.heading', 'Projects'), folded, ...(folded ? projectTotals(pv) : {}), add });
    if (folded) return '<div class="team-projects" data-team-projects data-folded="true">' + head + '</div>';
    let body;
    if (pv.error) body = '<p class="team-set-note team-proj__note" role="status">' + escapeHtml(pv.error) + '</p>';
    else {
      const rows = pv.projects.map((row, index) => projectBlock(pv, row, index, helpers)).join('') + pv.unjoined.map((row) => unjoinedBlock(pv, row)).join('');
      body = rows || '<p class="team-col-empty">' + escapeHtml(jt('team.projects.none', 'No shared projects yet.')) + '</p>';
    }
    return '<div class="team-projects" data-team-projects>' + head + body + '</div>';
  }

  // The section's view model for one team from the project store's state, or null when the team is not online (Force
  // local takes the team out of `online`, so the section goes with it). `channelRows`: the chat store's rows of the
  // team (a project channel row may not be there yet: `channelRowOf` answers null for it).
  function columnView({ team, state, current = '', channelRows = [], errorText = () => '', making = false }) {
    if (!team || team.state !== 'online') return null;
    const mayCreate = team.role === 'owner' || team.role === 'member';
    if (!state) return { teamId: team.team_id, teamRole: team.role || '', mayCreate, loaded: false };
    const byChannel = new Map((channelRows || []).filter(Boolean).map((row) => [row.channel_id, row]));
    const order = new Intl.Collator(globalThis.jennyI18n?.tag?.() || undefined, { sensitivity: 'base', numeric: true });
    const subs = new Map(); // project id -> { live, archived } sub-channel rows, each in name order
    for (const sub of byChannel.values()) {
      if (sub.kind !== 'project_sub' || typeof sub.project_id !== 'string') continue;
      if (!subs.has(sub.project_id)) subs.set(sub.project_id, { live: [], archived: [] });
      subs.get(sub.project_id)[sub.archived ? 'archived' : 'live'].push(sub);
    }
    for (const both of subs.values()) for (const list of [both.live, both.archived]) list.sort((a, b) => order.compare(String(a.name || ''), String(b.name || '')));
    const none = Object.freeze({ live: Object.freeze([]), archived: Object.freeze([]) });
    const joined = new Set((state.projects || []).map((row) => row.id));
    // A row whose conversation is no longer listed loses its state; create drops if permission was lost.
    let create = createOf(team.team_id);
    if (create && !mayCreate) { closeCreate(team.team_id); create = null; }
    let open = rowOf(team.team_id);
    if (open && !(state.conversations || []).some((row) => row.session_id === open.sessionId)) { closeRow(team.team_id); open = null; }
    return {
      teamId: team.team_id, me: team.member_id, teamRole: team.role || '', mayCreate, current, making, loaded: Array.isArray(state.projects),
      error: state.error && !state.projects ? errorText(state.error) : '',
      projects: state.projects || [], unjoined: team.role === 'owner' ? state.unjoined.filter((row) => !joined.has(row.project_id)) : [],
      activity: state.activity || {}, requests: state.requests || {}, deleting: state.deleting || new Set(), create, rowing: open,
      conversationsOf: (projectId) => state.conversations.filter((row) => row.project_id === projectId),
      channelRowOf: (id) => byChannel.get(id) || null,
      subsOf: (projectId) => subs.get(projectId) || none,
    };
  }

  // "Jump to" in the list's search: one row per joined project, its channel (when the chat rows hold it) and its
  // conversations, in the list's order, each as `{ name, html() }` (`name`: the text matched against; `html()` draws
  // the row, asked only for the few that match). Plain rows: no
  // caret, menu or marks; the project's name is the quiet word on its channel and conversations, "Project" on its own.
  function jumpEntries(pv, helpers) {
    if (!pv || !pv.loaded) return [];
    const where = jt('team.search.whereProject', 'Project');
    const general = jt('team.projects.defaultChannel', 'general');
    return pv.projects.flatMap((row) => {
      const name = clean(row.name);
      const listed = pv.channelRowOf('chan_' + row.id);
      return [{ name, html: () => rowButton('project-open', { name, title: withFacts(name, where), glyph: '', meta: where, dataset: { 'project-id': row.id } }) },
        ...(listed ? [{ name: '#' + general + ' ' + name, html: () => helpers.channelRow(listed, { name: general, title: jt('team.projects.defaultChannelTitle', '#general in {project}', { project: name }), meta: name }) }] : []),
        ...pv.subsOf(row.id).live.map((sub) => ({ name: '#' + clean(sub.name), html: () => helpers.channelRow(sub, { name: clean(sub.name), title: withFacts('#' + clean(sub.name), name), meta: name }) })),
        ...pv.conversationsOf(row.id).map((conversation) => {
          const title = clean(conversation.title) || jt('team.projects.untitled', 'Untitled conversation');
          return { name: title, html: () => rowButton('conv-open', { name: title, title: withFacts(title, name), glyph: '', meta: name, dataset: { 'session-id': conversation.session_id } }) };
        })];
    });
  }

  // Retained for renderer-team-tab.js; create and rename fields now live in the shared modal host.
  function afterWrite() {}

  return { PROJECT, CHEVRON, FOLD, PICK, CREATE_ID, RENAME_ID, TITLE_MAX, PSUB_MAX, clean, plain, button, withFacts, unreadOf, sectionHead, rowButton, writeKeeping, checkName, checkFolder, checkReason, isPage, projectPage, conversationPage, idOf, viewOf, show, isFresh, settle,
    toggle, anyOpen, setAllOpen, pruneFolds, resolvedOpen, toggleResolved, createOf, openCreate, closeCreate, rowOf, openRow, closeRow, clearIdle, rowMenu, forgetTeam, modalSpec, sectionHtml, waitingIn, jumpEntries, columnView, afterWrite };
});
