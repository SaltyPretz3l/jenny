/* Team channel management (row 173, renderer slice; owner picks 2026-11-16, mockup team-channels): the one rules
 * function, the words of a refusal, the header's options menu, the in-place rename and topic, the delete confirmation and
 * the change lines of the timeline. The host stays the authority; everything here only decides what is offered.
 *
 * - `channelActions(row, team, nameOf)`: per action (`create`, `rename`, `topic`, `archive`, `unarchive`, `delete`) null
 *   when the viewer may, else the reason shown on the disabled control. The plan's rules table: any member who is not
 *   read-only creates; the creator or the owner renames, sets the topic and archives a custom channel; the owner sets
 *   #team's topic, unarchives, and deletes an archived channel; #team can never be renamed, archived or deleted.
 * - `createChannelUi(deps)`: the tab's controller for this view (one for the session; `dispose` ends what is open). It
 *   holds the Archived fold per team, the open options menu, the rename or topic edit in the header and the delete
 *   dialog. Its `read` is part of the tab's view model, `click` takes the tab's channel actions, `onKey` and `onInput`
 *   take the keys of an open edit.
 * - Row 223 Phase 3: a project sub-channel (`kind: 'project_sub'`) has the same menu on the host's rules: its maker or a project admin
 *   (`project.role`, from the project the id names) renames, sets the topic and archives; a project admin unarchives and deletes.
 *   Its name is unique within its project (`nameProblem`'s `scope`). `create` makes one in the project the New channel view is for.
 * - An unavailable action is greyed out with its reason as the item's description, never hidden. A failed save keeps the
 *   edit open with the reason beside it; a failed archive says why in the header's note; a failed delete says why in
 *   its dialog. Names and topics are other members' text: escaped, `dir="auto"`.
 * - The change lines (`changeHtml`, `placeChanges`): one quiet line after the message a change followed.
 * - Row 226 (C12): `Daily summary…` in the menu of #team, a custom channel, a project's channel and its sub-channels (greyed with its reason for
 *   anyone who may not set it and in an archived channel). It opens the setup form (renderer-team-channel-brief.js) in the channel's pane
 *   in place of the timeline and box, as New channel does; `Brief settings` and `Run now` on a brief's lines reach it through the tab's
 *   `brief-open` and `brief-run` actions. A project's own channel (`kind: 'project'`) has the one item and nothing else. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shell/renderer-settings-team-strings'));
    return;
  }
  root.rendererTeamChannelMenu = factory(root.rendererSettingsTeamStrings);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const NAME_MAX = 40;
  const TOPIC_MAX = 250;
  const CHANNELS_MAX = 32; // the host's bound on live custom channels
  const BUTTON_ID = 'teamChannelMenuButton';
  const WHY_ID = 'teamChannelMenuWhy';
  const EDIT_ID = 'team-channel-edit';
  const DELETE_ID = 'team-channel-delete';
  const EDIT_FIELD_ID = 'teamChannelEditField';
  // Resolved lazily at call time: this module also loads in manifest.teamChat without teamModal.
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);
  const DOTS = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r=".9"/><circle cx="8" cy="8" r=".9"/><circle cx="12.5" cy="8" r=".9"/></svg>';

  const isChannelRow = (row) => Boolean(row) && (row.kind === 'team' || row.kind === 'channel' || row.kind === 'project_sub' || row.kind === 'project');
  const length = (text) => Array.from(text).length;
  // What the host stores: NFC, trimmed, inner runs of white space as one space.
  const normalizeName = (raw) => String(raw == null ? '' : raw).normalize('NFC').replace(/\s+/gu, ' ').trim();
  const normalizeTopic = (raw) => String(raw == null ? '' : raw).normalize('NFC').replace(/\s*[\r\n]+\s*/gu, ' ').trim();

  // ------------------------------------------------------------------ rules

  const readOnlyWhy = () => jt('team.channels.why.readOnly', 'Read-only members can read channels but not change them.');
  const fixedWhy = () => jt('team.channels.why.fixed', '#team is the team’s own channel: everyone is in it and its name stays.');
  // Whether this member may make a channel: null, or why not.
  function createWhy(team) { return team && team.role === 'read_only' ? readOnlyWhy() : null; }

  // A project sub-channel's actions (the host's rule): the maker or a project admin renames, sets the topic and archives; a project
  // admin unarchives and deletes an archived one. `project`: { name, role } of the project the id names, or null when it is not held.
  function subActions(row, team, nameOf, project) {
    // The host's rule (team-chat-channel-ops.js): a project admin, or its creator while still a writer or admin.
    const role = project ? project.role : null;
    const admin = role === 'admin';
    const mayEdit = admin || (role === 'writer' && Boolean(team.member_id) && row.created_by === team.member_id);
    const projectName = (project && project.name) || jt('team.psub.thisProject', 'this project');
    const maker = nameOf(row.created_by) || jt('team.psub.maker', 'the person who made it');
    const onlyAdmin = jt('team.psub.onlyAdmin', 'Only {project}’s admins can do that.', { project: projectName });
    const editWhy = row.archived ? jt('team.channels.why.archivedEdit', 'It is archived. Unarchive it to change it.')
      : (mayEdit ? null : jt('team.psub.onlyCreator', 'Only {who} or a project admin can change #{channel}.', { who: maker, channel: String(row.name || '') }));
    return {
      create: null, rename: editWhy, topic: editWhy,
      archive: row.archived ? jt('team.channels.why.alreadyArchived', 'It is already archived.') : editWhy,
      unarchive: !row.archived ? jt('team.channels.why.notArchived', 'It is not archived.') : (admin ? null : onlyAdmin),
      delete: !admin ? onlyAdmin : (row.archived ? null : jt('team.channels.why.deleteLive', 'Archive it first. A live channel cannot be deleted in one step.')),
    };
  }

  // `nameOf(member_id)`: a display name or '' (the creator, named in the reason shown to someone else); `project`: see `subActions`.
  function channelActions(row, team, nameOf = () => '', project = null) {
    const actions = ['create', 'rename', 'topic', 'archive', 'unarchive', 'delete'];
    const all = (why) => Object.fromEntries(actions.map((name) => [name, why]));
    const create = createWhy(team);
    if (create) return all(create);
    if (!row) return { ...all(jt('team.channels.why.none', 'This channel cannot be changed here.')), create: null };
    const owner = team.role === 'owner';
    const label = row.kind === 'team' ? 'team' : String(row.name || '');
    if (row.kind === 'team') {
      const fixed = fixedWhy();
      return { ...all(fixed), create: null, topic: owner ? null : jt('team.channels.why.teamTopic', 'Only the owner sets #team’s topic.') };
    }
    if (row.kind === 'project_sub') return subActions(row, team, nameOf, project);
    if (row.kind !== 'channel') return { ...all(jt('team.channels.why.none', 'This channel cannot be changed here.')), create: null };
    const mayEdit = owner || (Boolean(team.member_id) && row.created_by === team.member_id);
    const maker = nameOf(row.created_by);
    const who = maker ? jt('team.channels.why.who', '{name}, who made it, or the owner', { name: maker }) : jt('team.channels.why.whoOwner', 'the owner');
    const editWhy = row.archived ? jt('team.channels.why.archivedEdit', 'It is archived. Unarchive it to change it.')
      : (mayEdit ? null : jt('team.channels.why.only', 'Only {who} can change #{channel}.', { who, channel: label }));
    return {
      create: null, rename: editWhy, topic: editWhy,
      archive: row.archived ? jt('team.channels.why.alreadyArchived', 'It is already archived.') : editWhy,
      unarchive: !row.archived ? jt('team.channels.why.notArchived', 'It is not archived.')
        : (owner ? null : jt('team.channels.why.unarchiveOwner', 'Only the owner can bring an archived channel back.')),
      delete: !owner ? jt('team.channels.why.deleteOwner', 'Only the owner can delete a channel.')
        : (row.archived ? null : jt('team.channels.why.deleteLive', 'Archive it first. A live channel cannot be deleted in one step.')),
    };
  }

  // The problem with a name as typed, in words, or ''. `rows`: the team's channel rows (a name is unique across #team, the live
  // and the archived channels, case ignored); `selfId`: the channel being renamed, which may keep its own name. `scope`
  // ({ projectId }): a sub-channel's name, unique among that project's sub-channels alone.
  function nameProblem(raw, rows, selfId = '', scope = null) {
    const name = normalizeName(raw);
    if (!name) return '';
    if (length(name) > NAME_MAX) return jt('team.channels.nameLong', 'Up to {count} characters.', { count: NAME_MAX });
    if (name.startsWith('#')) return jt('team.channels.nameHash', 'Do not start the name with #.');
    const same = name.toLowerCase();
    const inScope = (row) => (scope ? row.kind === 'project_sub' && row.project_id === scope.projectId : (row.kind === 'team' || row.kind === 'channel'));
    const hit = (rows || []).find((row) => row && row.channel_id !== selfId && inScope(row) && String(row.name || '').toLowerCase() === same);
    if (!hit) return '';
    return hit.archived ? jt('team.channels.nameArchived', 'An archived channel is named #{name}. Unarchive it, or pick another name.', { name: hit.name })
      : jt('team.channels.nameTaken', 'There is already a #{name}.', { name: hit.name });
  }

  // The host's refusal in words (an answer, or the error it carries).
  function failText(answer) {
    const error = answer && answer.error ? answer.error : answer;
    switch (error && error.reason) {
      case 'team_chat_channel_name_taken': return jt('team.channels.fail.taken', 'There is already a channel with that name.');
      case 'team_chat_channel_name_invalid': return jt('team.channels.fail.name', 'That name is not allowed. Use 1 to 40 characters, with no # at the start.');
      case 'team_chat_channel_topic_invalid': return jt('team.channels.fail.topic', 'That topic is not allowed. Use up to 250 characters on one line.');
      case 'team_chat_channel_cap': return jt('team.channels.fail.cap', 'This team already has {count} channels. Archive one first.', { count: CHANNELS_MAX });
      case 'team_chat_channel_live': return jt('team.channels.fail.live', 'Archive the channel first.');
      case 'team_chat_channel_fixed': return jt('team.channels.fail.fixed', 'That channel cannot be changed.');
      case 'team_chat_archived': return jt('team.channels.fail.archived', 'This channel is archived. Unarchive it to change it.');
      case 'team_chat_stale': return jt('team.channels.fail.stale', 'This channel changed while you were editing. Check its new details and try again.');
      case 'role_forbidden': return jt('team.channels.fail.role', 'You cannot do that in this channel.');
      default: return words.errorText(error || { reason: 'team_unavailable' });
    }
  }

  // ----------------------------------------------------------- change lines

  // One change as a quiet line: the actor in bold ("You" for the viewer), the channel names as isolated text. `c`: the frame
  // context ({ me, nameOf, channelName }). "made" says the name the channel was made with: the first rename's `from` in
  // `changes` (the list drops its oldest first, so a held `created` has every rename after it), else the current name.
  function changeHtml(change, c, changes = []) {
    const actor = change.by === c.me ? jt('team.channels.change.you', 'You') : c.nameOf(change.by);
    const marks = ['', '', '']; // private-use placeholders, replaced after escaping
    const params = { actor: marks[0], channel: marks[1], from: marks[1], to: marks[2] };
    let text;
    switch (change.kind) {
      case 'created': text = jt('team.channels.change.created', '{actor} made {channel} · Everyone on this team can read it', params); break;
      case 'renamed': text = jt('team.channels.change.renamed', '{actor} renamed the channel from {from} to {to}', params); break;
      case 'topic': text = jt('team.channels.change.topic', '{actor} changed the topic', params); break;
      case 'archived': text = jt('team.channels.change.archived', '{actor} archived the channel', params); break;
      case 'unarchived': text = jt('team.channels.change.unarchived', '{actor} brought the channel back', params); break;
      default: return '';
    }
    const values = [actor, '#' + (change.from || (changes.find((x) => x && x.from) || {}).from || c.channelName), '#' + change.to];
    return escapeHtml(text).replace(/[-]/gu, (mark) => (mark === marks[0] ? '<b dir="auto">' + escapeHtml(values[0]) + '</b>'
      : '<bdi>' + escapeHtml(values[marks.indexOf(mark)]) + '</bdi>'));
  }

  // Where each change goes among the messages held (`list`, oldest first): after the last message at or before its `seq_after`;
  // before the first when none is that early and no older page remains; nowhere while the place may not be loaded yet (older
  // pages unread, or newer ones for a change past the newest held). -> { lead: [change], after: Map(seq -> [change]) }.
  function placeChanges(changes, list, { hasMore = false, hasNewer = false } = {}) {
    const placed = { lead: [], after: new Map() };
    const top = list.length ? list[list.length - 1].seq : 0;
    for (const change of Array.isArray(changes) ? changes : []) {
      if (!change || typeof change !== 'object') continue;
      const at = Number(change.seq_after) || 0;
      let anchor = null;
      for (let i = list.length - 1; i >= 0 && anchor === null; i -= 1) if (list[i].seq <= at) anchor = list[i].seq;
      if (anchor === null) { if (!hasMore) placed.lead.push(change); continue; }
      if (hasNewer && at > top) continue;
      if (!placed.after.has(anchor)) placed.after.set(anchor, []);
      placed.after.get(anchor).push(change);
    }
    return placed;
  }

  // ------------------------------------------------------------ in-place edit

  // Retained for renderer-team-tab-view.js; rename and topic now open in the shared modal so the header stays untouched.
  function editHtml() { return null; }

  // ------------------------------------------------------------- controller

  // `deps`: container(), frame(), live() (the tab's page state: errors), chat() (the chat store), team() (the shown team row),
  // channels (renderer-team-channels.js), show(teamId, channelId), render(), syncHead() (the header's markup was patched
  // by hand), exportChannel(teamId, channelId).
  function createChannelUi(deps) {
    const folds = new Map(); // team id -> the Archived group is open (kept for the session)
    let edit = null; // { teamId, channelId, field, initial, value, error, busy }
    let del = null; // { teamId, channelId, name, shownId, busy, error }
    let menuOn = false;
    let menuKey = '';
    let dialog = null;
    let lastDoc = null;
    let brief = null; // the open daily brief form: { teamId, channelId, view }
    const doc = () => deps.container().ownerDocument;
    const menuApi = () => (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null;
    const buttonEl = () => { const r = deps.container && deps.container(); return r ? r.querySelector('#' + BUTTON_ID) : null; };
    const focusButton = () => { const el = buttonEl(); if (el && typeof el.focus === 'function') el.focus({ preventScroll: true }); };
    const updateDialog = (spec) => { if (dialog) dialog.update(spec); };
    const closeDialog = (restore, reason) => { if (dialog) dialog.close({ restore, reason }); };
    function ensureModal() {
      if (dialog) return dialog;
      const mod = teamModal();
      const r = deps.container && deps.container();
      if (!mod || !r || !r.ownerDocument) return null;
      lastDoc = r.ownerDocument;
      dialog = mod.createModalHost({ id: DELETE_ID, doc: () => deps.container()?.ownerDocument || lastDoc });
      return dialog;
    }
    // A throw from a modal call must not leave its controls disabled for the rest of the dialog's life.
    async function runModalCall(state, isCurrent, specFn, method, payload) {
      state.busy = true;
      updateDialog(specFn());
      let answer = null;
      try { answer = await manage(method, payload); }
      finally {
        if (isCurrent() && !(answer && answer.ok)) { state.busy = false; updateDialog(specFn()); }
      }
      return isCurrent() ? answer : null;
    }
    const nameOf = (teamId) => (id) => { const m = id ? deps.chat().member(teamId, id) : null; return m && m.display_name ? m.display_name : ''; };
    const manage = (method, payload) => deps.chat().manageChannel(method, payload);
    const rowOf = (teamId, channelId) => deps.chat().channel(teamId, channelId);
    const rowsOf = (teamId) => (deps.chat().team(teamId) || {}).channels || [];
    // A sub-channel's project ({ name, role }) as this member holds it; null for any other row.
    const projectOfRow = (teamId, row) => (row && (row.kind === 'project_sub' || row.kind === 'project') ? deps.channels.projectInfo(teamId, row.channel_id) : null);
    const actionsOf = (row, team, names) => channelActions(row, team, names, projectOfRow(team.team_id, row));
    const COPIED_MS = 1800;
    let copied = null;
    function clearToast() {
      if (!copied) return;
      clearTimeout(copied.timer);
      if (copied.el && copied.el.parentNode) copied.el.remove();
      copied = null;
    }
    function showToast(text) {
      const root = deps.container && deps.container();
      if (!root || !text) return;
      clearToast();
      const host = root.querySelector('.team-main') || root;
      const el = root.ownerDocument.createElement('div');
      el.className = 'team-copied';
      el.innerHTML = '<div class="inv-toast" role="status" aria-live="polite"><div class="inv-toast__body"><div class="inv-toast__message">'
        + escapeHtml(text) + '</div></div></div>';
      host.appendChild(el);
      const mine = { el, timer: 0 };
      mine.timer = setTimeout(() => { el.remove(); if (copied === mine) copied = null; }, COPIED_MS);
      copied = mine;
    }
    // The column rows' own menu (renderer-team-channel-row-menu.js): Rename/Topic/Brief show that channel first.
    const rowMenus = globalThis.rendererTeamChannelRowMenu || (typeof require === 'function' ? require('./renderer-team-channel-row-menu') : null);
    const rowMenu = rowMenus ? rowMenus.createRowMenu({ container: deps.container, team: deps.team, chat: deps.chat, channels: deps.channels, channelActions: actionsOf, nameOf,
      show: (teamId, channelId) => deps.show(teamId, channelId),
      rename: (team, row) => { deps.show(team.team_id, row.channel_id); startEdit(team, row, 'name'); },
      editTopic: (team, row) => { deps.show(team.team_id, row.channel_id); startEdit(team, row, 'topic'); },
      briefWhy: (row, team) => briefWhy(row, team),
      openBrief: (team, row) => { deps.show(team.team_id, row.channel_id); openBrief(team, row); },
      archive: (team, row, on) => archive(team, row, on),
      deleteChannel: (team, row) => askDelete(team, row),
      exportConversation: typeof deps.exportChannel === 'function' ? (team, row) => deps.exportChannel(team.team_id, row.channel_id) : null,
      toast: showToast,
      note: (text) => { deps.live().errors.head = text; deps.render(); } }) : null;

    function closeMenu() {
      if (!menuOn) return;
      menuOn = false;
      const api = menuApi();
      if (api && typeof api.hide === 'function') api.hide({ restoreFocus: false });
    }

    // What the open menu was built from: another channel or a change of what the viewer may do closes it.
    const keyOf = (team, channelId, row) => (row && team ? [channelId, row.archived, row.name, row.created_by, team.role, (projectOfRow(team.team_id, row) || {}).role].join('|') : '');

    // Part of the tab's view model: the open edit, whether the menu is open and whether the Archived group is. Also drops
    // what no longer fits the shown channel (an edit or menu for another one, or for a row that is gone or archived).
    function read(team, channelId, row) {
      if (rowMenu) rowMenu.attach();
      const key = keyOf(team, channelId, row);
      const online = Boolean(team && (!team.state || team.state === 'online'));
      if (edit && (!online || edit.teamId !== team.team_id || edit.channelId !== channelId || !row || row.archived || (!edit.busy && Boolean(actionsOf(row, team, nameOf(team.team_id))[edit.field])))) {
        edit = null;
        if (!del) closeDialog(false, 'stale');
      }
      if (del) {
        const target = online && del.teamId === team.team_id ? rowOf(del.teamId, del.channelId) : null;
        const stale = !online || del.teamId !== team.team_id || !target || !target.archived
          || (!del.busy && del.shownId && del.shownId !== channelId)
          || (!del.busy && Boolean(actionsOf(target, team, nameOf(team.team_id)).delete));
        if (stale) { del = null; if (!edit) closeDialog(false, 'stale'); }
      }
      if (menuOn && menuKey !== key) closeMenu();
      if (brief && (!team || brief.teamId !== team.team_id || brief.channelId !== channelId || !row || row.archived || !brief.view.alive())) closeBrief(false);
      return { edit: null, menuOpen: menuOn, foldOpen: Boolean(team && folds.get(team.team_id)) };
    }

    // ------------------------------------------------------------- the menu

    function openMenu(team) {
      const teamId = team.team_id;
      const channelId = deps.channels.shownOf(teamId);
      const row = rowOf(teamId, channelId);
      const api = menuApi();
      if (!row || !isChannelRow(row) || !api || typeof api.show !== 'function') return;
      const can = actionsOf(row, team, nameOf(teamId));
      const title = '#' + deps.channels.channelName(channelId, teamId);
      const projectName = ((projectOfRow(teamId, row) || {}).name) || jt('team.psub.thisProject', 'this project');
      menuOn = true;
      menuKey = keyOf(team, channelId, row);
      deps.render();
      const anchor = buttonEl();
      // Audit M1: #team's three fixed actions share one reason, shown once under the menu (footer) and pointed to by each.
      const shared = row.kind === 'team' && can.rename === fixedWhy() ? jt('team.channels.why.teamFixed', 'Everyone belongs to #team. It can’t be renamed, archived or deleted.') : '';
      const item = (value, label, extra = {}) => {
        const entry = { value, label, ...(can[value] ? { disabled: true, description: can[value] } : {}), ...extra };
        if (shared && entry.description === fixedWhy()) delete entry.description;
        return entry;
      };
      const briefItem = item('brief', jt('team.summary.menu', 'Daily summary…'), { description: briefWhy(row, team) || jt('team.brief.menuDesc', 'Jenny posts one summary here on a schedule.'), action: () => openBrief(team, row), ...(briefWhy(row, team) ? { disabled: true } : {}) });
      const items = row.kind === 'project' ? [briefItem] : row.archived
        ? [item('unarchive', jt('team.channels.menu.unarchive', 'Unarchive'), { description: can.unarchive || (row.kind === 'project_sub' ? jt('team.psub.menu.unarchiveDesc', 'Back among {project}’s channels.', { project: projectName }) : jt('team.channels.menu.unarchiveDesc', 'Back in Channels; everyone can post again.')), action: () => archive(team, row, false) }),
          briefItem, { separator: true },
          item('delete', jt('team.channels.menu.delete', 'Delete channel…'), { danger: true, description: can.delete || jt('team.channels.menu.deleteDesc', 'Removes every message and file for everyone.'), action: () => askDelete(team, row) })]
        : [item('rename', jt('team.channels.menu.rename', 'Rename channel'), { action: () => startEdit(team, row, 'name') }),
          item('topic', jt('team.channels.menu.topic', 'Edit topic'), { action: () => startEdit(team, row, 'topic') }),
          briefItem, { separator: true },
          item('archive', jt('team.channels.menu.archive', 'Archive channel'), { description: can.archive || (row.kind === 'project_sub' ? jt('team.psub.menu.archiveDesc', 'Moves it to the end of {project}’s channels. Nobody can post; messages stay readable.', { project: projectName }) : jt('team.channels.menu.archiveDesc', 'Moves it under Archived. Nobody can post; messages stay readable.')), action: () => archive(team, row, true) }),
          item('delete', jt('team.channels.menu.delete', 'Delete channel…'), { danger: true, action: () => askDelete(team, row) })];
      api.show({ anchorEl: anchor, rootEl: anchor, restoreFocusTo: anchor, className: 'team-channel-menu', ariaLabel: jt('team.channels.menu.label', 'Channel options'),
        heading: title, items, ...(shared ? { footer: shared } : {}), onHide: () => { if (menuOn) { menuOn = false; deps.render(); } } });
      const note = shared ? doc().querySelector('.team-channel-menu .inv-context-menu-footer') : null;
      if (note) {
        note.id = WHY_ID;
        for (const el of doc().querySelectorAll('.team-channel-menu [role="menuitem"]:disabled:not([aria-describedby])')) el.setAttribute('aria-describedby', WHY_ID);
      }
    }

    // ------------------------------------------------------------ edit, archive

    function editSpec() {
      if (!edit || typeof globalThis.inventoryTextField !== 'function') return null;
      const isName = edit.field === 'name';
      const label = isName ? jt('team.channels.edit.nameLabel', 'Channel name') : jt('team.channels.edit.topicLabel', 'Channel topic');
      const field = globalThis.inventoryTextField({ id: EDIT_FIELD_ID, label, value: edit.value, ariaLabel: label,
        maxLength: isName ? NAME_MAX * 2 : TOPIC_MAX, spellcheck: false, disabled: edit.busy, dataset: { 'chan-edit': edit.field } });
      const hint = '<p class="team-head__hint"' + (edit.error ? ' data-error="true" role="alert"' : '') + '>'
        + escapeHtml(edit.error || jt('team.channels.edit.hint', 'Enter saves · Esc cancels')) + '</p>';
      return {
        id: EDIT_ID, key: 'edit:' + edit.teamId + ':' + edit.channelId + ':' + edit.field,
        title: isName ? jt('team.channels.menu.rename', 'Rename channel') : jt('team.channels.menu.topic', 'Edit topic'),
        bodyHtml: '<div class="team-modal-form">' + field + hint + '</div>',
        selectText: isName, submitAction: 'save', initialFocus: 'field', canClose: () => !edit || !edit.busy,
        actions: [{ id: 'cancel', label: jt('team.channels.delete.cancel', 'Cancel'), disabled: edit.busy },
          { id: 'save', label: jt('common.save', 'Save'), variant: 'primary', disabled: edit.busy }],
        onInput: (event) => {
          const el = event.target;
          if (!edit || !el || !el.dataset || !el.dataset.chanEdit) return;
          edit.value = el.value;
          if (edit.error) editError('');
        },
        onAction: (actionId) => { if (actionId === 'save') { void commit(); return true; } },
        onClose: () => { edit = null; },
        restoreFocus: () => buttonEl(),
      };
    }

    function startEdit(team, row, field) {
      if (!row || row.archived) return;
      const host = ensureModal();
      if (!host) return;
      del = null;
      const initial = field === 'name' ? String(row.name || '') : String(row.topic || '');
      edit = { teamId: team.team_id, channelId: row.channel_id, field, initial, value: initial, error: '', busy: false };
      host.open(editSpec());
    }

    const cancelEdit = () => { edit = null; if (!del) closeDialog(true, 'cancel'); };
    const editError = (text) => { if (!edit) return; edit.error = text; updateDialog(editSpec()); };

    async function commit() {
      const e = edit;
      if (!e || e.busy) return;
      const row = rowOf(e.teamId, e.channelId);
      const value = e.field === 'name' ? normalizeName(e.value) : normalizeTopic(e.value);
      if (!row || row.archived || value === (e.field === 'name' ? normalizeName(e.initial) : normalizeTopic(e.initial))) { cancelEdit(); return; }
      if (e.field === 'name') {
        const problem = value ? nameProblem(value, rowsOf(e.teamId), e.channelId, row.kind === 'project_sub' ? { projectId: row.project_id } : null) : jt('team.channels.nameEmpty', 'Give the channel a name.');
        if (problem) { editError(problem); return; }
      } else if (length(value) > TOPIC_MAX) { editError(jt('team.channels.topicLong', 'Up to {count} characters.', { count: TOPIC_MAX })); return; }
      const answer = await runModalCall(e, () => edit === e, editSpec, 'chatChannelUpdate', { team_id: e.teamId, channel_id: e.channelId, [e.field]: value, expected_rev: Number.isSafeInteger(row.rev) ? row.rev : 0 });
      if (!answer) return;
      if (answer.ok) { edit = null; closeDialog(true, 'saved'); return; }
      editError(failText(answer));
      dialog?.mount()?.querySelector('[data-chan-edit]')?.focus({ preventScroll: true });
    }

    async function archive(team, row, on) {
      const s = deps.live();
      s.errors.head = '';
      const answer = await manage('chatChannelArchive', { team_id: team.team_id, channel_id: row.channel_id, on });
      if (!answer.ok && deps.live() === s) s.errors.head = failText(answer);
      deps.render();
    }

    // ----------------------------------------------------------- the delete dialog

    function deleteSpec() {
      if (!del) return null;
      const channel = '#' + del.name;
      const body = '<p class="team-delete__note" dir="auto">' + escapeHtml(jt('team.channels.delete.body', 'To keep a copy, export it first: it saves the messages you can read as Markdown or JSON on this PC.')) + '</p>'
        + '<p class="team-delete__note team-set-note" role="alert" data-chan-delete-error' + (del.error ? '' : ' hidden') + '>' + escapeHtml(del.error) + '</p>';
      return {
        id: DELETE_ID, key: 'delete:' + del.teamId + ':' + del.channelId, tone: 'danger',
        title: jt('team.channels.delete.title', 'Delete {channel}?', { channel }),
        summary: jt('team.channels.delete.summary', 'Its messages, files and pins are removed from the host for every member. Nobody can get them back.'),
        bodyHtml: body, canClose: () => !del || !del.busy,
        actions: [{ id: 'export', label: jt('team.channels.delete.export', 'Export first…'), disabled: del.busy },
          { id: 'cancel', label: jt('team.channels.delete.cancel', 'Cancel'), disabled: del.busy },
          { id: 'delete', label: jt('team.channels.delete.confirm', 'Delete channel'), variant: 'primary', disabled: del.busy }],
        onAction: (which) => {
          if (which === 'export') {
            const d = del;
            if (!d || d.busy) return true;
            del = null;
            closeDialog(true, 'export');
            deps.exportChannel(d.teamId, d.channelId);
            return true;
          }
          if (which === 'delete') { void confirmDelete(); return true; }
        },
        onClose: () => { del = null; },
        restoreFocus: () => buttonEl(),
      };
    }

    async function confirmDelete() {
      const d = del;
      if (!d || d.busy) return;
      const target = rowOf(d.teamId, d.channelId);
      if (!target || !target.archived) { del = null; closeDialog(true, 'stale'); return; }
      d.error = '';
      const answer = await runModalCall(d, () => del === d, deleteSpec, 'chatChannelDelete', { team_id: d.teamId, channel_id: d.channelId });
      if (!answer) return;
      if (answer.ok) {
        del = null;
        deps.channels.select(d.teamId, deps.channels.CHANNEL);
        closeDialog(false, 'deleted');
        deps.render();
        focusButton();
        return;
      }
      d.error = failText(answer);
      updateDialog(deleteSpec());
    }

    function askDelete(team, row) {
      if (del || !row) return;
      const host = ensureModal();
      if (!host) return;
      edit = null;
      del = { teamId: team.team_id, channelId: row.channel_id, name: String(row.name || ''), shownId: deps.channels.shownOf(team.team_id), busy: false, error: '' };
      host.open(deleteSpec());
    }

    // ------------------------------------------------------------ the daily brief (row 226, C12)

    const briefs = () => globalThis.rendererTeamChannelBrief || (typeof require === 'function' ? require('./renderer-team-channel-brief') : null);
    // Why this member may not set this channel's brief (an archived channel says so), or ''.
    const briefWhy = (row, team) => {
      if (row.archived) return jt('team.channels.why.archivedEdit', 'It is archived. Unarchive it to change it.');
      const mod = briefs();
      return mod && typeof mod.manageWhy === 'function' ? (mod.manageWhy({ kind: row.kind, teamRole: team.role, project: projectOfRow(team.team_id, row) }) || '') : '';
    };
    const briefCall = (teamId) => (method, payload) => { const s = globalThis.rendererTeamStore || (typeof require === 'function' ? require('./renderer-team-store') : null); return s.getTeamStore().call(method, { team_id: teamId, ...payload }); };

    function closeBrief(refocus = true) {
      if (!brief) return;
      const done = brief;
      brief = null;
      done.view.dispose();
      if (refocus) focusButton();
    }

    function openBrief(team, row) {
      const teamId = team.team_id;
      const main = deps.container().querySelector('.team-main');
      if (!main || briefWhy(row, team)) return;
      closeBrief(false);
      const project = projectOfRow(teamId, row);
      const rows = rowsOf(teamId);
      const channelName = deps.channels.channelName(row.channel_id, teamId);
      const chats = () => { const h = globalThis.rendererTeamProjectStore || (typeof require === 'function' ? require('./renderer-team-project-store') : null); return h && project ? h.getProjectStore().conversationsOf(teamId, project.id) : []; };
      const view = briefs().mount({ main, teamId, channelId: row.channel_id, channelName, kind: row.kind, project, call: briefCall(teamId), nameOf: nameOf(teamId), chatsOf: chats,
        pool: () => { const c = globalThis.rendererTeamChannelControls || (typeof require === 'function' ? require('./renderer-team-channel-controls') : null); return c ? c.poolRead(teamId) : null; },
        channelNames: () => (project ? rows.filter((r) => r.kind === 'project_sub' && r.project_id === project.id && !r.archived) : rows.filter((r) => r.kind === 'channel' && !r.archived && r.channel_id !== row.channel_id)).map((r) => String(r.name || '')).filter(Boolean),
        onClose: () => closeBrief(), say: (text) => briefs().say(main, text) });
      if (!view) return;
      brief = { teamId, channelId: row.channel_id, view };
      view.form.focus();
    }

    // Run now on a missed line: the host starts it in the background; its outcome is a message or a quiet line in the channel.
    async function runBrief(team, channelId) {
      const s = deps.live();
      s.errors.head = '';
      const answer = await briefCall(team.team_id)('chatBriefRun', { channel_id: channelId });
      if (deps.live() !== s) return;
      if (answer && answer.ok) { const main = deps.container().querySelector('.team-main'); if (main) briefs().say(main, jt('team.summary.runningShort', 'Jenny is writing a summary…')); return; }
      s.errors.head = briefs().failText({ ...answer, channelName: deps.channels.channelName(channelId, team.team_id) });
      deps.render();
    }

    // ------------------------------------------------------------ create

    // The New channel view's Create: the host's answer; on success the channel is shown by its name until its row is listed. In a
    // project's view (`channels.newIn`) it makes that project's sub-channel.
    async function create(teamId, name, topic) {
      const project = deps.channels.parentOf(teamId);
      const rest = { team_id: teamId, ...(project ? { project_id: project } : {}), name, ...(topic ? { topic } : {}) };
      const answer = await manage(project ? 'chatPsubCreate' : 'chatChannelCreate', rest);
      const here = deps.team();
      if (answer.ok && typeof answer.channel_id === 'string' && here && here.team_id === teamId && deps.channels.shownOf(teamId) === deps.channels.NEW_CHANNEL) {
        deps.channels.expect(teamId, answer.channel_id, name);
        deps.show(teamId, answer.channel_id);
        const frame = deps.frame();
        if (frame && frame.composer) frame.composer.focus();
      }
      return answer;
    }

    // ------------------------------------------------------------ the tab's events

    // The tab's channel actions (`data-team-tab-action`); true when one was handled here.
    function click(action, target, team) {
      switch (action) {
        case 'channel-new':
        case 'psub-new': {
          const teamId = team.team_id;
          const project = action === 'psub-new' ? target.dataset.projectId : null;
          // The view is made for one mode: asking for the other while it is open closes it first, so the form is built again.
          if (deps.channels.shownOf(teamId) === deps.channels.NEW_CHANNEL && deps.channels.parentOf(teamId) !== (project || null)) { deps.channels.closeNew(teamId); deps.render(); }
          deps.channels.newIn(teamId, project);
          deps.show(teamId, deps.channels.NEW_CHANNEL);
          const frame = deps.frame();
          if (frame && frame.picker) frame.picker.focus();
          return true;
        }
        case 'archived-fold': folds.set(team.team_id, !folds.get(team.team_id)); deps.render(); return true;
        case 'channel-menu': if (menuOn) { closeMenu(); deps.render(); } else openMenu(team); return true;
        case 'brief-open': case 'brief-run': {
          const channelId = deps.channels.shownOf(team.team_id);
          const row = rowOf(team.team_id, channelId);
          if (row && isChannelRow(row) && !briefWhy(row, team)) { if (action === 'brief-open') openBrief(team, row); else void runBrief(team, channelId); }
          return true;
        }
        default: return false;
      }
    }

    const onKey = (event) => { if (rowMenu && deps.team()) rowMenu.onKey(event); };
    const onInput = () => {};

    function dispose() {
      edit = null;
      del = null;
      clearToast();
      if (rowMenu) rowMenu.dispose();
      closeMenu();
      if (dialog) { dialog.dispose(); dialog = null; }
      closeBrief(false);
    }

    return { read, click, onKey, onInput, create, dispose };
  }

  return { BUTTON_ID, DOTS, NAME_MAX, TOPIC_MAX, channelActions, createWhy, nameProblem, normalizeName, normalizeTopic, failText, changeHtml, placeChanges, editHtml, createChannelUi };
});
