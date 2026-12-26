/* Team tab: a project page's Home (row 223 Phase 7, C9; TEAM_PROJECT_HUB_SPEC 3.1).
 *
 * Home is the page's first view: five sections, each a `section[data-team-project-section]`, drawn in this order. Actions (New
 * Project Chat, Upload files with its small menu, Open #channel, the transfer's progress line and the last refusal); Project Chats
 * (the open ones, pinned first, then the latest update first; a note of "Pinned", "Needs review" and "Jenny is waiting for an
 * approval"); Brief and decisions (the brief's first lines, the three newest active decisions, the link to Settings); Channels and
 * boards; Recent changes (the three newest, only while the host answers `projectChangesList`). Home holds no editor: every link opens
 * a chat, a channel, a board or the page's Settings (`openAt`). It reads the brief and the decisions through the page's reader
 * (renderer-team-project-data.js), the boards and the three changes itself, and hears the project store's changes through the
 * page's `update(change)`; the chat store's channel and unread changes redraw only the Channels and boards section when they
 * change it. "Here now" (who views which chat) has no source in this window, so the line is left out.
 *
 * The files' three buttons of the old Files section live here: Upload files opens a menu (Upload a file, Upload a folder, Download
 * a copy); the transfer's push, its progress bar, Cancel and every refusal are Home's. One call out at a time, as before.
 *
 * `createHome({ teamId, projectId, store, ctx(), reader, call, role(), name(), onChange(), onShow(what), openAt(options), open(intent) })`
 * -> { html(), onClick(target, event), update(change), dispose() }. `onClick` answers true when the click was Home's.
 * Host text is untrusted: every name is escaped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-project-brain'), require('./renderer-team-project-activity'), require('./renderer-team-project-data'), require('./renderer-team-project-home-transfer'));
    return;
  }
  root.rendererTeamProjectHome = factory(root.rendererTeamProjectColumn, root.rendererTeamProjectBrain, root.rendererTeamProjectActivity, root.rendererTeamProjectData, root.rendererTeamProjectHomeTransfer);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, brainModule, activityModule, dataModule, transferModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const { ACTIVE } = transferModule;
  const TEAM_ONLY = new Set(['uploadCancel', 'downloadCancel']);
  const CHANGES_SHOWN = 3;
  const DECISIONS_SHOWN = 3;
  const BOARDS_MAX = 20;
  // Row 256: the quick check of a linked folder against the team runs at most once a minute per project, however often Home is drawn or the window is focused.
  const STATUS_EVERY_MS = 60_000;
  const checkedAt = new Map();
  function rememberChecked(key, at) {
    checkedAt.delete(key);
    checkedAt.set(key, at);
    if (checkedAt.size > 64) checkedAt.delete(checkedAt.keys().next().value);
  }
  const CHAT_CHANGES = new Set(['channels', 'team', 'messages']);

  function inv() { return globalThis.inventory || {}; }
  function menuApi() { return (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null; }
  function explorer() { return globalThis.rendererTeamProjectFiles || (typeof require === 'function' ? require('./renderer-team-project-files') : null); }
  function changesModule() {
    if (globalThis.rendererTeamProjectChanges) return globalThis.rendererTeamProjectChanges;
    try { return typeof require === 'function' ? require('./renderer-team-project-changes') : null; } catch (_error) { return null; }
  }
  function chatStore() {
    try {
      const shared = globalThis.rendererTeamChatStore || (typeof require === 'function' ? require('./renderer-team-chat-store') : null);
      return shared && typeof shared.getChatStore === 'function' ? shared.getChatStore() : null;
    } catch (_error) { return null; }
  }
  function openIntent(intent) {
    const notify = globalThis.rendererTeamNotify;
    if (notify && typeof notify.request === 'function') notify.request(intent);
  }
  const tag = () => globalThis.jennyI18n?.tag?.() || undefined;
  const number = (n) => Number(n || 0).toLocaleString(tag());
  const str = (value) => (typeof value === 'string' ? value : '');
  const oneLine = (text, max) => column.clean(String(text == null ? '' : text).replace(/[\r\n\p{Zl}\p{Zp}]+/gu, ' ').trim(), max);
  const stampMs = (value) => { const ms = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(ms) ? ms : 0; };
  const withFacts = (name, facts) => (facts ? column.withFacts(name, facts) : name);
  const note = (text) => (text ? '<p class="team-set-note" role="status">' + escapeHtml(text) + '</p>' : '');
  const section = (name, heading, body, count = '') => '<section data-team-project-section="' + name + '"><h3>' + escapeHtml(heading)
    + (count ? ' <span class="team-set-count">' + escapeHtml(count) + '</span>' : '') + '</h3>' + body + '</section>';

  function createHome({ teamId, projectId, store, ctx, reader, call, role, name, people = () => 0, onChange, onShow, openAt, open = openIntent }) {
    const ids = { team_id: teamId, project_id: projectId };
    const live = { brain: null, brainOff: false, rev: null, changes: null, boards: null, readingBoards: false, readingChanges: false, againChanges: false, readingBrain: false, againBrain: false,
      busy: new Set(), note: '', boardNote: '', rowKey: '', places: '', disposed: false, plan: null, link: null, update: null, ended: '', status: null, statusReading: false, statusAgain: false };
    const state = () => store.team(teamId);
    const row = () => store.project(teamId, projectId);
    const writes = () => role() === 'admin' || role() === 'writer';
    const project = () => column.clean(name());
    const chatsOf = () => ((state() || {}).conversations || []).filter((c) => c.project_id === projectId);
    const win = globalThis.window;
    const canPreview = () => {
      const s = state();
      return Boolean(!live.disposed && row() && s && writes() && s.filesSupported && !s.deleting.has(projectId));
    };
    const { importChoice, leftAlone, previewSpec, linkHtml, togglePlan, transferLine } = transferModule.createTransferMarkup({ projectId, live, people, ctx, state, project, writes, filesWhy, downloadWhy, note, number });
    const modal = transferModule.createPreviewModal({
      docOf: () => (win && win.document) || globalThis.document || null, live, onClick,
      onAction(id) {
        if (id === 'import-start') { void importStart(); return true; }
        if (id === 'update-start') { void updateStart(); return true; }
      },
      onClose() { live.plan = live.update = null; if (!live.disposed) onChange(); },
    });
    function syncModal() {
      if (live.disposed) return;
      if (!canPreview()) live.plan = live.update = null;
      else if (live.update && !live.link) live.update = null;
      modal.sync(previewSpec());
    }
    const changed = () => { if (live.disposed) return; onChange(); syncModal(); };

    // ------------------------------------------------------------ reads

    // The brief and the decisions: the page's reader holds one read of each; a refusal reads as "not yet" and shows nothing.
    function readBrain() {
      if (live.disposed) return;
      if (live.readingBrain) { live.againBrain = true; return; }
      live.readingBrain = true;
      void Promise.all([reader.read('brief', ids), reader.read('decisions', ids)]).then(([brief, list]) => {
        live.readingBrain = false;
        if (live.disposed) return;
        const refused = [brief, list].find((answer) => !answer || answer.ok !== true);
        if (refused) {
          live.brainOff = Boolean(refused.error && refused.error.reason === 'team_brain_off');
          live.brain = null;
        } else if (brief.brief && typeof brief.brief === 'object' && Array.isArray(list.decisions)) {
          live.brainOff = false;
          const active = brainModule.shapeDecisions(list.decisions).filter((d) => !d.archived);
          live.brain = { text: str(brief.brief.text), decisions: active };
          live.rev = Number.isSafeInteger(brief.rev) && Number.isSafeInteger(list.rev) ? Math.min(brief.rev, list.rev) : null;
        }
        if (live.againBrain) { live.againBrain = false; readBrain(); }
        changed();
      });
    }

    // The project's three newest changes; a host that refuses the list has none to show.
    function readChanges() {
      if (live.disposed) return;
      if (live.readingChanges) { live.againChanges = true; return; }
      live.readingChanges = true;
      void Promise.resolve(store.call('projectChangesList', { ...ids, scope: 'project' })).then((answer) => {
        live.readingChanges = false;
        if (live.disposed) return;
        live.changes = answer && answer.ok === true && Array.isArray(answer.changes)
          ? answer.changes.filter((c) => c && typeof c === 'object' && typeof c.snapshot_id === 'string' && typeof c.path === 'string' && c.path !== '').slice(0, CHANGES_SHOWN) : null;
        if (live.againChanges) { live.againChanges = false; readChanges(); }
        changed();
      });
    }

    // Row 175 F11: the project's boards (20 at most). A refusal reads as no boards, so a projects change does not ask again and again.
    function readBoards() {
      if (live.disposed || !row() || live.readingBoards) return;
      live.readingBoards = true;
      void store.call('boardList', ids).then((a) => {
        live.readingBoards = false;
        if (live.disposed) return;
        live.boards = a && a.ok && Array.isArray(a.boards) ? a.boards.filter((b) => b && typeof b.id === 'string').slice(0, BOARDS_MAX) : [];
        changed();
      });
    }

    // ------------------------------------------------------------ calls and openers

    async function run(key, method) {
      if (live.busy.has(key) || live.disposed) return;
      live.busy.add(key);
      live.note = '';
      changed();
      const answer = await store.call(method, TEAM_ONLY.has(method) ? { team_id: teamId } : ids);
      if (live.disposed) return;
      live.busy.delete(key);
      store.note(teamId, projectId, answer);
      if (!answer.ok) live.note = ctx().errorText(answer.error);
      changed();
    }

    // Row 225: an import is previewed first. `importPlan` opens the folder dialog in main and answers the counts for
    // both choices; nothing is sent until Import.
    async function importPick() {
      if (live.busy.has('upload') || live.disposed) return;
      live.busy.add('upload');
      live.note = '';
      live.plan = live.update = null;
      changed();
      const answer = await store.call('importPlan', ids);
      if (live.disposed) return;
      live.busy.delete('upload');
      if (!answer.ok) live.note = ctx().errorText(answer.error);
      else if (typeof answer.token === 'string' && answer.on && answer.off) live.plan = { ...answer, leaveOut: answer.on.files > 0 || !answer.off.files, skip: new Set(), shown: false };
      changed();
    }
    async function importStart() {
      const plan = live.plan;
      if (!plan || live.busy.has('upload') || live.disposed) return;
      if (!canPreview()) { live.plan = null; changed(); return; }
      if (!importChoice(plan).ok) return;
      live.busy.add('upload');
      changed();
      const answer = await store.call('importStart', { ...ids, token: plan.token, leave_out: plan.leaveOut, skip: [...plan.skip] });
      if (live.disposed) return;
      live.busy.delete('upload');
      live.plan = null;
      // The preview's count of what .gitignore leaves out, for the done line (Git projects only; a fallback-name walk is not .gitignore).
      transferModule.rememberIgnored(projectId, answer.ok && plan.git === true && plan.leaveOut ? plan.off.files - plan.on.files : 0);
      store.note(teamId, projectId, answer);
      if (!answer.ok) live.note = ctx().errorText(answer.error);
      changed();
    }

    // Wave 2: the folder on this PC the project was imported from (this PC's own record; it works offline).
    // A link whose path or time moved has a new base: its last quick check no longer describes it. `force` asks for a new check at once.
    function readLink(force = false) {
      if (live.disposed) return;
      void Promise.resolve(store.call('projectLink', ids)).then((answer) => {
        if (live.disposed) return;
        const next = answer && answer.ok === true && answer.linked === true && typeof answer.path === 'string' ? answer : null;
        if (JSON.stringify(next) !== JSON.stringify(live.link)) {
          if (!next || !live.link || next.path !== live.link.path || next.updated_at !== live.link.updated_at) live.status = null;
          live.link = next;
          changed();
        }
        if (next) readStatus({ force });
      });
    }
    const transferActive = () => {
      const s = state();
      return Boolean(s && s.transfer && ACTIVE.has(s.transfer.state)) || live.busy.has('upload') || live.busy.has('download');
    };
    // Row 256: where the folder and the team stand, from main's quick check (sizes and times, and the team's change list; nothing is hashed or sent).
    // The last answer stays on screen while a new one runs; an answer for a link that moved, was unlinked or whose Home is gone is dropped.
    function readStatus({ force = false } = {}) {
      const link = live.link;
      if (live.disposed || !link || transferActive()) return;
      if (live.statusReading) { if (force) live.statusAgain = true; return; }
      const key = teamId + ':' + projectId;
      const now = Date.now();
      if (!force && now - (checkedAt.get(key) || 0) < STATUS_EVERY_MS) return;
      rememberChecked(key, now);
      live.statusReading = true;
      if (!live.status) changed();
      void Promise.resolve(store.call('projectLinkStatus', ids)).catch(() => null).then((answer) => { // a refused call leaves the last answer
        live.statusReading = false;
        if (live.disposed) return;
        const before = JSON.stringify(live.status);
        const current = live.link;
        if (current && current.path === link.path && current.updated_at === link.updated_at && answer && answer.ok === true && answer.linked === true) live.status = answer;
        if (live.statusAgain) { live.statusAgain = false; readStatus({ force: true }); }
        if (before !== JSON.stringify(live.status) || !live.status) changed();
      });
    }
    const onFocus = () => { if (!live.disposed && live.link) readStatus(); };
    if (win && typeof win.addEventListener === 'function') win.addEventListener('focus', onFocus);
    async function unlink() {
      if (live.busy.has('link') || live.disposed) return;
      live.busy.add('link');
      const answer = await store.call('projectUnlink', ids);
      if (live.disposed) return;
      live.busy.delete('link');
      live.update = null;
      live.status = null;
      if (answer && answer.ok) { live.link = null; live.note = jt('team.link.unlinked', 'Unlinked. The files on the team and the folder on this PC are both as they were.'); }
      else live.note = ctx().errorText(answer && answer.error);
      changed();
    }
    // The preview of an update: main reads the folder and the team's listing and answers the counts. Nothing is sent.
    async function updatePick() {
      if (live.busy.has('upload') || live.disposed) return;
      live.busy.add('upload');
      live.note = '';
      live.plan = live.update = null;
      changed();
      const answer = await store.call('updatePlan', ids);
      if (live.disposed) return;
      live.busy.delete('upload');
      if (!answer.ok) live.note = ctx().errorText(answer.error);
      else if (typeof answer.token === 'string') live.update = answer;
      else {
        live.note = jt('team.update.nothing', 'Nothing to send: the team already has everything that changed in {folder}.', { folder: column.clean(answer.folder || '') }) + leftAlone(answer);
        readLink(true); // main moved the link's time: the folder was just confirmed
      }
      changed();
    }
    async function updateStart() {
      const update = live.update;
      if (!update || live.busy.has('upload') || live.disposed) return;
      if (!canPreview() || !live.link) { live.update = null; changed(); return; }
      live.busy.add('upload');
      changed();
      const answer = await store.call('updateStart', { ...ids, token: update.token });
      if (live.disposed) return;
      live.busy.delete('upload');
      live.update = null;
      store.note(teamId, projectId, answer);
      if (!answer.ok) live.note = ctx().errorText(answer.error);
      changed();
    }

    async function openBoard(boardId) {
      const w = globalThis;
      const lists = w.rendererSettingsScriptManifest;
      if (!w.rendererBoardTeam && lists?.teamBoard) await Promise.resolve(w.rendererTeamTabGate?.ensureTeamAssets({ windowRef: w, scripts: lists.teamBoard, styles: ['styles/board-team.css'] })).catch(() => false);
      if (w.rendererBoardTeam?.requestOpen?.({ teamId, projectId, boardId }) && w.rendererTopNavShellController?.openBoardView?.() === true) return;
      live.boardNote = jt('team.projects.boardsFailed', 'The Board tab could not be opened. Try again.');
      changed();
    }

    // ------------------------------------------------------------ markup

    // One Home row: name, a quiet note, the time. `dataset` carries what the click needs.
    function homeRow(action, { label, notes = '', when = '', whenAt = 0, dataset = {}, disabled = false, why = '' }) {
      const time = when ? '<time class="team-home__when"' + (whenAt ? ' datetime="' + escapeHtml(new Date(whenAt).toISOString()) + '"' : '') + '>' + escapeHtml(when) + '</time>' : '';
      return inv().actionButton({ plain: true, className: 'team-row team-row--link team-home__row', title: why || withFacts(label, notes), disabled,
        dataset: { 'project-action': action, ...dataset },
        trustedHtml: '<span class="team-row__name" dir="auto">' + escapeHtml(label) + '</span><span class="team-row__note" dir="auto">' + escapeHtml(notes) + '</span>' + time });
    }
    const link = (open, label) => '<p class="team-home__more"><a href="#" data-project-action="home-link" data-open="' + open + '">' + escapeHtml(label) + '</a></p>';

    // What keeps the upload and the download from starting: the project is going, or another transfer of this team runs.
    function filesWhy() {
      const s = state();
      if (s.deleting.has(projectId)) return jt('team.projects.deletingShort', 'This project is being deleted.');
      const transfer = s.transfer;
      if (!(transfer && ACTIVE.has(transfer.state))) return '';
      return transfer.project_id === projectId ? jt('team.projects.transferHere', 'A transfer is running in this project.')
        : jt('team.projects.transferElsewhere', 'Another upload or download for this team is still running.');
    }
    const fresh = () => state().created.has(projectId) && chatsOf().length === 0;
    const filesUnsupportedWhy = () => (!state().filesSupported ? jt('team.projects.filesUnsupported',
      'This team’s host cannot give Jenny confined access to files yet, so Jenny can talk in this project but cannot read, change, upload or download its files. Conversations and the channel work.') : '');
    const uploadWhy = () => filesUnsupportedWhy() || (!writes() ? jt('team.home.uploadReader', 'Only writers can add files to {project}.', { project: project() }) : '');
    function downloadWhy() {
      const idle = live.busy.has('upload') || live.busy.has('download');
      return filesUnsupportedWhy() || filesWhy() || (fresh() ? jt('team.projects.downloadNothing', 'Nothing to download yet.') : '') || (idle ? jt('team.home.busy', 'One moment…') : '');
    }

    function actionsSection() {
      const s = state();
      const channel = chatRows().find((c) => c.channel_id === 'chan_' + projectId) || null;
      const making = typeof ctx().creating === 'function' && ctx().creating();
      const deleting = s.deleting.has(projectId);
      const canWrite = writes();
      const newWhy = !canWrite ? jt('team.home.newReader', 'Only writers can start a Project Chat in {project}.', { project: project() })
        : deleting ? jt('team.projects.deletingShort', 'This project is being deleted.') : making ? jt('team.projects.creatingConversation', 'A conversation is being created.') : '';
      const noFiles = filesUnsupportedWhy();
      const channelWhy = channel ? '' : jt('team.projects.channelLoading', 'This channel is still loading.');
      const channelLabel = jt('team.home.openGeneral', 'Open #general in {project}', { project: project() });
      const newIn = jt('team.projects.newChatIn', 'New Project Chat in {project}', { project: project() });
      const filesLabel = canWrite ? jt('team.home.uploadFiles', 'Upload files') : jt('team.home.filesMenu', 'Files');
      const filesTitle = canWrite ? jt('team.home.uploadTitle', 'Add files to {project}, or download a copy', { project: project() })
        : jt('team.home.filesReaderTitle', 'Download a copy of {project}', { project: project() });
      const acts = column.button('conv-new', jt('team.home.newChat', 'New Project Chat'), { variant: 'primary', disabled: Boolean(newWhy), title: newWhy || newIn, ariaLabel: newIn, ariaDescription: newWhy })
        + inv().actionButton({ label: filesLabel, size: 'sm', disabled: Boolean(noFiles), ariaHaspopup: 'menu', ariaDescription: noFiles,
          title: noFiles || filesTitle, dataset: { 'project-action': 'upload-menu' } })
        + column.button('channel-open', channelLabel, { disabled: Boolean(channelWhy), title: channelWhy || channelLabel, dataset: { 'channel-id': 'chan_' + projectId } });
      return '<section data-team-project-section="home-actions" aria-label="' + escapeHtml(jt('team.home.actions', 'Actions')) + '"><div class="team-page__acts">' + acts + '</div>'
        + linkHtml() + transferLine(s.transfer) + note(live.note) + '</section>';
    }

    // Chats that are not resolved: pinned first, then the latest update first, the host's order between equals.
    function openChats() {
      const rows = chatsOf().map((c, index) => ({ c, index, at: stampMs(c.updated_at) })).filter(({ c }) => c.team_status !== 'resolved');
      return rows.sort((a, b) => (b.c.team_pinned === true) - (a.c.team_pinned === true) || b.at - a.at || a.index - b.index);
    }
    function chatNote(c) {
      const s = state();
      const act = (s.activity || {})[c.session_id];
      const waiting = (act && act.approvals > 0) || Boolean(c.waiting && c.waiting.approvals > 0);
      return [c.team_pinned === true ? jt('team.home.pinned', 'Pinned') : '', c.team_status === 'needs_review' ? jt('team.home.needsReview', 'Needs review') : '',
        waiting ? jt('team.home.waiting', 'Jenny is waiting for an approval') : ''].filter(Boolean).join(' · ');
    }

    function chatsSection() {
      const list = openChats();
      const rows = list.map(({ c, at }) => homeRow('home-chat', { label: oneLine(c.title, column.TITLE_MAX) || jt('team.projects.untitled', 'Untitled conversation'), notes: chatNote(c),
        when: at ? ctx().timeText(at) : '', whenAt: at, dataset: { 'session-id': c.session_id } })).join('');
      const body = rows || '<p class="team-page__fact">' + escapeHtml(jt('team.home.noChats', 'No open chats. Start one with New Project Chat.') + ' ' + jt('team.home.noChatsAsk', 'Your team talks there, and Jenny replies only when someone asks her.')) + '</p>';
      return section('home-chats', jt('team.home.chats', 'Project Chats'), body, jt('team.home.chatsOpen', '{n} open', { n: number(list.length) }));
    }

    function briefSection() {
      const data = live.brain;
      if (!data || live.brainOff) return '';
      const text = data.text.trim();
      const n = data.decisions.length;
      const shown = data.decisions.slice(0, DECISIONS_SHOWN).map((d) => homeRow('home-decision', { label: oneLine(d.title, dataModule.BOUNDS.TITLE_MAX),
        notes: jt('team.home.decisionBy', 'Decision · {name}', { name: ctx().nameOf(d.created_by) }), when: ctx().timeText(stampMs(d.updated_at)), whenAt: stampMs(d.updated_at),
        dataset: { 'decision-id': d.id } })).join('');
      const brief = text ? '<div class="team-brief__text team-home__brief chat-bubble-markdown" dir="auto">' + brainModule.markdown(text) + '</div>'
        : '<p class="team-page__fact">' + escapeHtml(jt('team.home.noBrief', 'No brief yet. Jenny reads the brief in every Project Chat here.')) + '</p>';
      const label = !text && !n ? jt('team.home.writeBrief', 'Write the brief') : n === 0 ? jt('team.home.editBrief', 'Edit the brief')
        : jtn('team.home.editAll', n, { n: number(n) }, 'Edit the brief and the decision', 'Edit the brief and all {n} decisions');
      return section('home-brief', jt('team.home.brief', 'Brief and decisions'), brief + shown + link('brief', label));
    }

    // ------------------------------------------------------------ channels and boards

    function chatRows() {
      const chat = chatStore();
      const team = chat ? chat.team(teamId) : null;
      return team && Array.isArray(team.channels) ? team.channels : [];
    }
    const unreadNote = (r) => {
      const n = column.unreadOf(r);
      return n > 99 ? jt('team.list.unreadMany', 'more than 99 unread') : n > 0 ? jtn('team.list.unread', n, {}, '{count} unread', '{count} unread') : '';
    };

    function placesBody() {
      const rows = chatRows();
      const main = rows.find((c) => c.channel_id === 'chan_' + projectId) || null;
      const subs = rows.filter((c) => c && c.kind === 'project_sub' && c.project_id === projectId && !c.archived && typeof c.channel_id === 'string')
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), tag(), { sensitivity: 'base', numeric: true }));
      const channelRow = (r, label, notes, id) => homeRow('home-channel', { label, notes: [notes, r ? unreadNote(r) : ''].filter(Boolean).join(' · '), dataset: { 'channel-id': id },
        disabled: !r, why: r ? '' : jt('team.projects.channelLoading', 'This channel is still loading.') });
      const channels = [channelRow(main, '#' + jt('team.projects.defaultChannel', 'general'), jt('team.home.projectChannel', 'The project’s channel'), 'chan_' + projectId)]
        .concat(subs.map((r) => channelRow(r, '#' + oneLine(r.name, column.TITLE_MAX), jt('team.home.channel', 'Channel'), r.channel_id)));
      const offline = ctx().team.state === 'online' ? '' : jt('team.projects.boardsOffline', 'Boards open when the team is online.');
      const boards = !live.boards || !live.boards.length || globalThis.rendererTopNavShellController?.openBoardView?.({ dry: true }) !== true ? []
        : live.boards.map((b) => homeRow('board-open', { label: oneLine(b.name, column.TITLE_MAX), notes: jt('team.home.board', 'Board'), disabled: Boolean(offline),
          why: offline || jt('team.projects.boardsOpenTitle', 'Open {board} in the Board tab', { board: oneLine(b.name, column.TITLE_MAX) }), dataset: { 'board-id': b.id } }));
      return channels.join('') + boards.join('') + (boards.length ? note(offline) : '') + note(live.boardNote);
    }
    function placesSection() { return section('home-places', jt('team.home.places', 'Channels and boards'), placesBody()); }

    // ------------------------------------------------------------ recent changes

    function changesSection() {
      const mod = changesModule();
      if (!live.changes || !live.changes.length || !mod || typeof mod.byLine !== 'function') return '';
      const o = { me: ctx().team.member_id, nameOf: ctx().nameOf, scope: 'project' };
      const rows = live.changes.map((c) => homeRow('home-change', {
        label: oneLine(c.path.slice(c.path.lastIndexOf('/') + 1), column.TITLE_MAX),
        notes: oneLine(mod.byLine(c, o), 240),
        when: ctx().timeText(c.at),
        whenAt: stampMs(c.at),
        dataset: { 'snapshot-id': c.snapshot_id, 'change-path': c.path, ...(c.session_id ? { 'session-id': c.session_id } : {}) },
      })).join('');
      const newest = openChatOrAny();
      return section('home-changes', jt('team.home.changes', 'Recent changes'), rows + (newest ? link('changes', jt('team.home.allChanges', 'All changes in {project}', { project: project() })) : ''));
    }
    // The chat whose Changes tab shows the project's changes: the newest open one (the newest of all when every chat is resolved).
    function openChatOrAny() {
      const all = chatsOf().map((c, index) => ({ c, index, at: stampMs(c.updated_at) })).sort((a, b) => b.at - a.at || a.index - b.index);
      const pick = all.find(({ c }) => c.team_status !== 'resolved') || all[0];
      return pick ? pick.c.session_id : '';
    }

    function html() {
      if (live.disposed || !row() || !state()) return '';
      live.places = placesBody();
      return actionsSection() + chatsSection() + briefSection() + placesSection() + changesSection();
    }

    // ------------------------------------------------------------ events

    function uploadMenu(target) {
      const menu = menuApi();
      if (!menu || typeof menu.show !== 'function') return;
      const noUpload = uploadWhy();
      const why = filesWhy();
      const idle = live.busy.has('upload') || live.busy.has('download');
      const busyWhy = idle ? jt('team.home.busy', 'One moment…') : '';
      const upWhy = noUpload || why || busyWhy;
      const dlWhy = downloadWhy();
      const off = (reason) => (reason ? { disabled: true, description: reason } : {});
      menu.show({ anchorEl: target, restoreFocusTo: target, ariaLabel: writes() ? jt('team.home.uploadFiles', 'Upload files') : jt('team.home.filesMenu', 'Files'), items: [
        { value: 'upload-file', label: jt('team.home.uploadFile', 'Upload a file'), description: noUpload || jt('team.home.uploadFileHint', 'Opens Files, where a file is added'), disabled: Boolean(noUpload), action: () => browse(target) },
        { value: 'upload-folder', label: jt('team.projects.upload', 'Upload a folder'), ...off(upWhy), action: () => void run('upload', 'uploadFolder') },
        { value: 'import-folder', label: jt('team.import.menu', 'Import a folder…'), description: upWhy || jt('team.import.menuHint', 'A whole project, in parts, with a preview first'),
          disabled: Boolean(upWhy), action: () => void importPick() },
        { value: 'download', label: jt('team.projects.download', 'Download a copy'), ...off(dlWhy), action: () => void run('download', 'downloadProject') },
      ] });
    }
    function shellOf() { return (win && win.jennyShell) || globalThis.jennyShell || null; }
    async function copyLinkPath() {
      const path = live.link && typeof live.link.path === 'string' ? live.link.path : '';
      if (!path) return;
      const shell = shellOf();
      const write = (shell && shell.clipboard && typeof shell.clipboard.writeText === 'function' && shell.clipboard.writeText)
        || (win && win.navigator && win.navigator.clipboard && typeof win.navigator.clipboard.writeText === 'function' && ((t) => win.navigator.clipboard.writeText(t))) || null;
      let ok = false;
      try { if (write) { await write(path); ok = true; } } catch (_error) { ok = false; }
      if (live.disposed) return;
      live.note = ok ? jt('team.link.pathCopied', 'Folder path copied.') : jt('team.link.pathCopyFailed', 'Could not copy the folder path.');
      changed();
    }
    function revealHandler() {
      const shell = shellOf();
      if (shell && shell.team && Object.prototype.hasOwnProperty.call(shell.team, 'projectLinkReveal') && typeof shell.team.projectLinkReveal === 'function') return () => shell.team.projectLinkReveal(ids);
      if (shell && typeof shell.showItemInFolder === 'function') return () => shell.showItemInFolder(live.link.path);
      if (shell && typeof shell.openPath === 'function') return () => shell.openPath(live.link.path);
      return null;
    }
    async function revealLinkFolder() {
      const fn = live.link ? revealHandler() : null;
      if (!fn) return;
      try {
        const res = await fn();
        if (!live.disposed && res && res.ok === false) { live.note = ctx().errorText(res.error); changed(); }
      } catch (_error) {
        if (!live.disposed) { live.note = jt('team.link.revealFailed', 'Could not open this folder in File Explorer.'); changed(); }
      }
    }
    function linkMenu(target) {
      const menu = menuApi();
      if (!menu || typeof menu.show !== 'function' || !live.link) return;
      const gone = Boolean(live.status && live.status.missing === true);
      const canReveal = Boolean(revealHandler());
      const revealWhy = gone ? ctx().errorText({ reason: 'team_link_folder_missing' })
        : !canReveal ? jt('team.link.revealUnavailable', 'Copy the path to open this folder in File Explorer.') : '';
      const refreshWhy = transferActive() || live.statusReading ? jt('team.home.busy', 'One moment…') : '';
      menu.show({ anchorEl: target, restoreFocusTo: target, ariaLabel: jt('team.link.more', 'More folder actions'), items: [
        { value: 'copy-path', label: jt('team.link.copyPath', 'Copy path'), action: () => void copyLinkPath() },
        { value: 'reveal', label: jt('team.link.reveal', 'Reveal in File Explorer'), disabled: Boolean(revealWhy), description: revealWhy, action: () => void revealLinkFolder() },
        { value: 'refresh', label: jt('team.link.refresh', 'Refresh status'), disabled: Boolean(refreshWhy), description: refreshWhy, action: () => readStatus({ force: true }) },
      ] });
    }
    function browse(target, path = '') {
      const files = explorer();
      if (files) files.open({ teamId, projectId, projectName: name(), ...(path ? { path } : {}), from: target });
    }
    function openChangeRow(target) {
      const given = target.dataset.sessionId || '';
      const sessionId = (given && chatsOf().some((c) => c.session_id === given) ? given : '') || openChatOrAny();
      const snapshotId = target.dataset.snapshotId || '';
      const path = target.dataset.changePath || '';
      if (sessionId) open({ kind: 'conversation', teamId, sessionId, panel: 'changes', scope: 'project', ...(snapshotId ? { snapshotId } : {}), ...(path ? { path } : {}) });
      else if (path) browse(target, path);
    }

    // Rows that open another place: the page's Settings, or a chat, a channel or a board through the Team tab's intents.
    function onClick(target, event) {
      const action = target.dataset.projectAction;
      switch (action) {
        case 'conv-new': onShow({ newConversation: projectId }); return true;
        case 'upload-menu': uploadMenu(target); return true;
        case 'upload-cancel': void run('cancel', 'uploadCancel'); return true;
        case 'import-leave': case 'import-part': case 'import-shown': if (live.plan) { togglePlan(target); changed(); } return true;
        case 'link-update': void updatePick(); return true;
        case 'link-unlink': void unlink(); return true;
        case 'link-menu': linkMenu(target); return true;
        case 'link-download': void run('download', 'downloadProject'); return true;
        case 'download-cancel': void run('cancel', 'downloadCancel'); return true;
        case 'channel-open': case 'home-channel': open({ kind: 'open', teamId, channelId: target.dataset.channelId }); return true;
        case 'home-chat': open({ kind: 'conversation', teamId, sessionId: target.dataset.sessionId }); return true;
        case 'home-change': openChangeRow(target); return true;
        case 'board-open': live.boardNote = ''; void openBoard(target.dataset.boardId); return true;
        case 'home-decision': openAt({ view: 'settings', decisionId: target.dataset.decisionId }); return true;
        case 'home-link':
          if (event && event.preventDefault) event.preventDefault();
          if (target.dataset.open === 'brief') openAt({ view: 'settings', section: 'brief' });
          else if (openChatOrAny()) open({ kind: 'conversation', teamId, sessionId: openChatOrAny(), panel: 'changes', scope: 'project' });
          return true;
        default: return false;
      }
    }

    // A change of this team from the project store (the page forwards every one, after its reader has heard it).
    function update(change) {
      if (live.disposed || !change || change.team_id !== teamId) return;
      if (change.type === 'brain' && change.project_id === projectId) { if (!(Number.isSafeInteger(change.rev) && live.rev !== null && change.rev <= live.rev)) readBrain(); } // a revision already held reads nothing
      else if (change.type === 'changes' && change.project_id === projectId) readChanges();
      else if (change.type === 'transfer') {
        // An import or an update that ended here changes what this PC remembers: read the link once per end.
        const tr = (state() || {}).transfer;
        const key = tr && tr.project_id === projectId && tr.direction === 'upload' && !ACTIVE.has(tr.state) ? tr.state + ':' + (tr.files || 0) + ':' + (tr.bytes || 0) : '';
        if (key !== live.ended) { live.ended = key; if (key) readLink(true); }
      }
      else if (change.type === 'projects') {
        const key = JSON.stringify(row());
        if (key !== live.rowKey) { live.rowKey = key; readBoards(); } else if (!live.boards) readBoards();
      }
      if (modal.isOpen()) syncModal();
    }

    // Chat rows and unread counts change on their own: only a change to the Channels and boards rows redraws the page.
    const hear = (change) => {
      if (live.disposed || !change || change.team_id !== teamId || !CHAT_CHANGES.has(change.type)) return;
      if (placesBody() !== live.places) changed();
    };
    const chat = chatStore();
    const stopHearing = chat && typeof chat.subscribe === 'function' ? chat.subscribe(hear) : null;

    live.rowKey = JSON.stringify(row());
    readBrain();
    readChanges();
    readBoards();
    readLink(true); // A new Home has no previous answer to show during the focus throttle.

    return { html, onClick, update, dispose() {
      live.disposed = true;
      modal.dispose();
      if (typeof stopHearing === 'function') stopHearing();
      if (win && typeof win.removeEventListener === 'function') win.removeEventListener('focus', onFocus);
      live.brain = live.changes = live.boards = live.plan = live.update = null;
      live.status = null;
    } };
  }

  return { createHome };
});
