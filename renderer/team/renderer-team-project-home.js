/* Team tab: a project page's Home (row 223 Phase 7, C9; TEAM_PROJECT_HUB_SPEC 3.1) and the Commands switch of its Settings.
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
 * `commandsHtml()` is the Settings section "Commands" (row 145 will enable it). Host text is untrusted: every name is escaped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-project-brain'), require('./renderer-team-project-activity'), require('./renderer-team-project-data'));
    return;
  }
  root.rendererTeamProjectHome = factory(root.rendererTeamProjectColumn, root.rendererTeamProjectBrain, root.rendererTeamProjectActivity, root.rendererTeamProjectData);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, brainModule, activityModule, dataModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../shared/string-utils') : null)).escapeHtml;

  const ACTIVE = new Set(['checking', 'running', 'waiting', 'committing']);
  const LEAVE_ID = 'teamImportLeaveOut'; // row 225: the import preview's switch
  const TEAM_ONLY = new Set(['uploadCancel', 'downloadCancel']);
  const CHANGES_SHOWN = 3;
  const DECISIONS_SHOWN = 3;
  const BOARDS_MAX = 20;
  const COMMANDS_ID = 'teamProjectCommands';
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
  const mb = (bytes) => (Number(bytes || 0) / (1024 * 1024)).toLocaleString(tag(), { maximumFractionDigits: 0 });
  const str = (value) => (typeof value === 'string' ? value : '');
  const oneLine = (text, max) => column.clean(String(text == null ? '' : text).replace(/[\r\n\p{Zl}\p{Zp}]+/gu, ' ').trim(), max);
  const stampMs = (value) => { const ms = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(ms) ? ms : 0; };
  const withFacts = (name, facts) => (facts ? column.withFacts(name, facts) : name);
  const note = (text) => (text ? '<p class="team-set-note" role="status">' + escapeHtml(text) + '</p>' : '');
  const section = (name, heading, body, count = '') => '<section data-team-project-section="' + name + '"><h3>' + escapeHtml(heading)
    + (count ? ' <span class="team-set-count">' + escapeHtml(count) + '</span>' : '') + '</h3>' + body + '</section>';

  // The Settings section "Commands" (row 145 replaces the reason and enables it): one switch, off, greyed, for everyone.
  function commandsHtml() {
    const label = jt('team.projects.commandsLabel', 'Let Jenny run commands in this project');
    const description = jt('team.projects.commandsDescription', 'Not in this version yet. It arrives with shared commands, and needs Docker on the team’s host.');
    const toggle = inv().toggleSwitch({ id: COMMANDS_ID, domId: COMMANDS_ID, label, description, checked: false, disabled: true, tooltip: description, className: 'team-set-later' });
    return '<section data-team-project-section="commands"><h3>' + escapeHtml(jt('team.projects.commandsHeading', 'Commands')) + '</h3>' + toggle + '</section>';
  }

  function createHome({ teamId, projectId, store, ctx, reader, call, role, name, onChange, onShow, openAt, open = openIntent }) {
    const ids = { team_id: teamId, project_id: projectId };
    const live = { brain: null, brainOff: false, rev: null, changes: null, boards: null, readingBoards: false, readingChanges: false, againChanges: false, readingBrain: false, againBrain: false,
      busy: new Set(), note: '', boardNote: '', rowKey: '', places: '', disposed: false, plan: null, link: null, update: null, ended: '' };
    const state = () => store.team(teamId);
    const row = () => store.project(teamId, projectId);
    const writes = () => role() === 'admin' || role() === 'writer';
    const project = () => column.clean(name());
    const chatsOf = () => ((state() || {}).conversations || []).filter((c) => c.project_id === projectId);
    const changed = () => { if (!live.disposed) onChange(); };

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
      live.plan = null;
      changed();
      const answer = await store.call('importPlan', ids);
      if (live.disposed) return;
      live.busy.delete('upload');
      if (!answer.ok) live.note = ctx().errorText(answer.error);
      else if (typeof answer.token === 'string' && answer.on && answer.off) live.plan = { ...answer, leaveOut: answer.on.ok === true || answer.off.ok !== true };
      changed();
    }
    async function importStart() {
      const plan = live.plan;
      if (!plan || live.busy.has('upload') || live.disposed) return;
      live.busy.add('upload');
      changed();
      const answer = await store.call('importStart', { ...ids, token: plan.token, leave_out: plan.leaveOut });
      if (live.disposed) return;
      live.busy.delete('upload');
      live.plan = null;
      store.note(teamId, projectId, answer);
      if (!answer.ok) live.note = ctx().errorText(answer.error);
      changed();
    }

    // Wave 2: the folder on this PC the project was imported from (this PC's own record; it works offline).
    function readLink() {
      if (live.disposed) return;
      void Promise.resolve(store.call('projectLink', ids)).then((answer) => {
        if (live.disposed) return;
        const next = answer && answer.ok === true && answer.linked === true && typeof answer.path === 'string' ? answer : null;
        if (JSON.stringify(next) === JSON.stringify(live.link)) return;
        live.link = next;
        changed();
      });
    }
    async function unlink() {
      if (live.busy.has('link') || live.disposed) return;
      live.busy.add('link');
      const answer = await store.call('projectUnlink', ids);
      if (live.disposed) return;
      live.busy.delete('link');
      live.update = null;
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
      else live.note = jt('team.update.nothing', 'Nothing to send: the team already has everything that changed in {folder}.', { folder: column.clean(answer.folder || '') }) + leftAlone(answer);
      changed();
    }
    async function updateStart() {
      const update = live.update;
      if (!update || live.busy.has('upload') || live.disposed) return;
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

    // The sensitive names an upload left out (.git, .env and the like, as spelled in the member's folder), as a sentence.
    function leftOut(transfer) {
      const names = (Array.isArray(transfer.left_out) ? transfer.left_out : []).slice(0, 8).map((n) => column.clean(n)).filter(Boolean);
      return names.length ? jt('team.projects.leftOut', 'Left out: {names}. These are never copied to a team.', { names: names.join(', ') }) : '';
    }

    // Row 225: the import preview, in the page's confirm block: the choice, the counts for it, and why it cannot go.
    function planHtml() {
      const plan = live.plan;
      if (!plan) return '';
      const folder = column.clean(plan.folder || '');
      const choice = plan.leaveOut ? plan.on : plan.off;
      const names = (Array.isArray(plan.left_out) ? plan.left_out : []).slice(0, 8).map((n) => column.clean(n)).filter(Boolean);
      const rows = [[number(choice.files), jt('team.import.files', 'files, {size}', { size: activityModule.sizeText(choice.bytes) })]];
      if (plan.leaveOut && plan.off.files > plan.on.files) {
        rows.push([number(plan.off.files - plan.on.files), plan.git ? jt('team.import.ignored', 'left out: what .gitignore ignores')
          : jt('team.import.ignoredNames', 'left out by name: folders such as node_modules, .venv, dist and build (this folder is not a Git project)')]);
      }
      if (names.length) rows.push([number(names.length), jt('team.import.always', 'always left out: {names}', { names: names.join(', ') })]);
      const caps = plan.caps && Number.isSafeInteger(plan.caps.files) ? plan.caps : { files: 10000, bytes: 2 * 1024 * 1024 * 1024 };
      const why = choice.ok ? '' : choice.reason === 'team_import_file_limit'
        ? jt('team.import.tooMany', '{folder} has {n} files with this choice. A project on this team holds {cap}. The team’s owner can change Project storage in Settings > Team, or pick a smaller folder.', { folder, n: number(choice.files), cap: number(caps.files) })
        : choice.reason === 'team_import_size_limit'
          ? jt('team.import.tooBig', '{folder} is {size} with this choice. A project on this team holds {cap}. The team’s owner can change Project storage in Settings > Team, or pick a smaller folder.', { folder, size: activityModule.sizeText(choice.bytes), cap: activityModule.sizeText(caps.bytes) })
          : ctx().errorText({ reason: choice.reason });
      const toggle = inv().toggleSwitch({ id: LEAVE_ID, domId: LEAVE_ID, checked: plan.leaveOut, label: jt('team.import.leaveOut', 'Leave out what .gitignore ignores, and dependency and build folders'),
        description: jt('team.import.leaveOutHelp', '.git, .github, .vscode, .env and .jenny are always left out.') })
        .replace('data-inv-toggle="' + LEAVE_ID + '"', 'data-inv-toggle="' + LEAVE_ID + '" data-project-action="import-leave"');
      const counts = '<dl class="team-import__counts">' + rows.map(([n, text]) => '<dt>' + escapeHtml(n) + '</dt><dd>' + escapeHtml(text) + '</dd>').join('') + '</dl>';
      const label = jt('team.import.heading', 'Import a folder');
      return '<div class="team-set-confirm team-import" role="group" aria-label="' + escapeHtml(label) + '"><p dir="auto">'
        + escapeHtml(jt('team.import.lede', 'Import {folder} into {project} as a new folder. Your own folder is only read.', { folder, project: project() })) + '</p>'
        + toggle + counts + note(why) + '<div class="team-set-inline">'
        + column.button('import-start', jt('team.import.start', 'Import'), { variant: 'primary', disabled: !choice.ok || live.busy.has('upload'), title: choice.ok ? jt('team.import.startTitle', 'Send {folder} to {project}', { folder, project: project() }) : why })
        + column.button('import-cancel', jt('team.projects.cancel', 'Cancel'), { title: jt('team.import.cancelTitle', 'Close this preview. Nothing is sent.') }) + '</div></div>';
    }

    // Wave 2 (owner pick P2): one quiet line under the buttons while the project is linked to a folder on this PC.
    function linkHtml() {
      const link = live.link;
      if (!link) return '';
      const s = state();
      const moving = Boolean(s.transfer && ACTIVE.has(s.transfer.state)) || live.busy.has('upload');
      const why = !writes() ? jt('team.home.uploadReader', 'Only writers can add files to {project}.', { project: project() })
        : ctx().team.state !== 'online' ? jt('team.link.offline', 'Update works when the team is online.') : filesWhy() || (moving ? jt('team.home.busy', 'One moment…') : '');
      const when = link.updated_at ? ' · ' + jt('team.link.updated', 'updated {when}', { when: ctx().timeText(link.updated_at) }) : '';
      const shown = column.plain(link.path, 1024);
      return '<p class="team-link-line"><span>' + escapeHtml(jt('team.link.linkedTo', 'Linked to')) + '</span><span class="team-link-line__path" dir="auto" title="' + escapeHtml(shown) + '">' + escapeHtml(shown) + '</span><span>'
        + escapeHtml(jt('team.link.onThisPc', 'on this PC') + when) + '</span>'
        + column.button('link-update', jt('team.link.update', 'Update from my folder'), { disabled: Boolean(why), title: why || jt('team.link.updateTitle', 'Send what changed in that folder to {project}. A preview comes first.', { project: project() }) })
        + column.button('link-unlink', jt('team.link.unlink', 'Unlink'), { variant: 'ghost', disabled: live.busy.has('link'), title: jt('team.link.unlinkTitle', 'Forget this folder on this PC. No file is changed anywhere.') }) + '</p>';
    }
    // What an update leaves alone, as a sentence (owner pick P4: both-sides changes are left and counted).
    function leftAlone(u) {
      const parts = [];
      if (u.team_changed > 0) parts.push(jtn('team.update.teamChanged', u.team_changed, { n: number(u.team_changed) }, '{n} file changed on the team only', '{n} files changed on the team only'));
      if (u.conflict > 0) parts.push(jtn('team.update.conflict', u.conflict, { n: number(u.conflict) }, '{n} changed on both sides', '{n} changed on both sides'));
      if (u.gone > 0) parts.push(jtn('team.update.gone', u.gone, { n: number(u.gone) }, '{n} deleted on this PC', '{n} deleted on this PC'));
      return parts.length ? ' ' + jt('team.update.leftAlone', 'Left as they are on the team: {list}.', { list: parts.join(', ') }) : '';
    }
    function updateHtml() {
      const u = live.update;
      if (!u) return '';
      const rows = [[number(u.add), jt('team.update.rowAdd', 'new on this PC: added')],
        [number(u.replace), jt('team.update.rowReplace', 'changed on this PC: replaced (the old version is kept in Changes)')],
        [number(u.team_changed), jt('team.update.rowTeam', 'changed on the team only: left alone')],
        [number(u.conflict), jt('team.update.rowBoth', 'changed on both sides: left alone')],
        [number(u.gone), jt('team.update.rowGone', 'deleted on this PC: kept on the team')]];
      const counts = '<dl class="team-import__counts">' + rows.map(([n, text]) => '<dt>' + escapeHtml(n) + '</dt><dd>' + escapeHtml(text) + '</dd>').join('') + '</dl>';
      // Owner pick P3: a protected path guards Jenny's changes, not a person's; the preview says how many are replaced.
      const guarded = u.protected_files > 0 ? note(jtn('team.update.protected', u.protected_files, { n: number(u.protected_files) },
        '{n} of the changed files is in a protected path. It is replaced like the rest.', '{n} of the changed files are in a protected path. They are replaced like the rest.')) : '';
      const later = u.later > 0 ? note(jtn('team.update.later', u.later, { n: number(u.later) }, '{n} more changed file waits for the next update.', '{n} more changed files wait for the next update.')) : '';
      const both = u.conflict > 0 ? note(jt('team.update.bothHint', 'To see the team’s version of a file changed on both sides, use Download a copy.')) : '';
      const sends = u.add + u.replace;
      const label = jt('team.link.update', 'Update from my folder');
      return '<div class="team-set-confirm team-import" role="group" aria-label="' + escapeHtml(label) + '"><p dir="auto">'
        + escapeHtml(jt('team.update.lede', 'Update {project} from {path}. Nothing on this PC is changed, and nothing on the team is deleted.', { project: project(), path: column.plain(u.path, 1024) })) + '</p>'
        + counts + guarded + later + both + '<div class="team-set-inline">'
        + column.button('update-start', jtn('team.update.start', sends, { n: number(sends) }, 'Update {n} file', 'Update {n} files'), { variant: 'primary', disabled: live.busy.has('upload') })
        + column.button('update-cancel', jt('team.projects.cancel', 'Cancel'), { title: jt('team.import.cancelTitle', 'Close this preview. Nothing is sent.') }) + '</div></div>';
    }

    function transferLine(transfer) {
      if (!transfer || transfer.project_id !== projectId) return '';
      const up = transfer.direction === 'upload';
      const imported = up && transfer.imported === true;
      const updated = up && transfer.updated === true;
      const folder = column.clean(transfer.folder || '');
      if (ACTIVE.has(transfer.state)) {
        const counts = { done: number(transfer.files_done), total: number(transfer.files_total), mbDone: mb(transfer.bytes_done), mbTotal: mb(transfer.bytes_total) };
        const line = updated ? jt('team.update.running', 'Updating from {folder} · {done} of {total} files', { folder, ...counts })
          : imported ? (transfer.state === 'checking' && !Number(transfer.bytes_done) && !Number(transfer.files_done) ? jt('team.import.checking', 'Importing {folder} · checking the files', { folder })
          : jt('team.import.running', 'Importing {folder} · {done} of {total} files · {mbDone} of {mbTotal} MB', { folder, ...counts }))
          : transfer.state === 'checking' ? (up ? jt('team.projects.uploadChecking', 'Uploading {folder} · checking the files', { folder })
          : jt('team.projects.downloadChecking', 'Downloading a copy · reading the list of files'))
          : up ? jt('team.projects.uploading', 'Uploading {folder} · {done} of {total} files · {mbDone} of {mbTotal} MB', { folder, ...counts })
            : jt('team.projects.downloading', 'Downloading a copy · {done} of {total} files · {mbDone} of {mbTotal} MB', counts);
        const waiting = transfer.state === 'waiting' ? ' ' + jt('team.projects.transferWaiting', 'Waiting for the team’s host to come back…') : '';
        const cancel = column.button(up ? 'upload-cancel' : 'download-cancel', jt('team.projects.cancel', 'Cancel'), { title: up ? jt('team.projects.uploadCancel', 'Stop this upload') : jt('team.projects.downloadCancel', 'Stop this download'),
          disabled: live.busy.has('cancel') });
        // Neutral: progress is not a level, so no warning or danger colour near the end.
        const bar = inv().progressBar({ value: Number(transfer.bytes_done) || 0, max: Math.max(1, Number(transfer.bytes_total) || 0), label: line, className: 'team-progress__bar', warningThreshold: 2, dangerThreshold: 2 });
        const afterText = imported ? jtn('team.import.after', transfer.parts || 1, { folder, n: number(transfer.parts || 1) },
          'It arrives as a new folder, {folder}. Your own folder is not changed.', 'It arrives as a new folder, {folder}, in {n} parts. If you stop, what has arrived stays on the team. Your own folder is not changed.')
          : jt('team.projects.uploadAfter', 'It arrives as a new folder, {folder}, once every file has been checked. Your own folder is not changed.', { folder });
        const after = updated ? '' : up ? '<p class="team-page__fact team-progress__note">' + escapeHtml(afterText + (leftOut(transfer) && ' ' + leftOut(transfer))) + '</p>' : '';
        return '<div class="team-progress" role="status"><div class="team-progress__line"><span dir="auto">' + escapeHtml(line + waiting) + '</span>' + cancel + '</div>' + bar + after + '</div>';
      }
      if (transfer.state === 'done') {
        if (updated) return note(jt('team.update.done', 'Updated {project} from {folder}: {added} added, {replaced} replaced.', { project: project(), folder, added: number(transfer.added), replaced: number(transfer.replaced) })
          + (transfer.refused > 0 ? ' ' + jtn('team.update.refused', transfer.refused, { n: number(transfer.refused) }, '{n} file changed on the team meanwhile and was left alone.', '{n} files changed on the team meanwhile and were left alone.') : ''));
        if (imported) return note(jtn('team.import.done', transfer.files || 0, { folder, n: number(transfer.files), size: activityModule.sizeText(transfer.bytes) },
          'Imported {folder} ({n} file, {size}).', 'Imported {folder} ({n} files, {size}).') + (leftOut(transfer) && ' ' + leftOut(transfer)));
        if (up) return note(jtn('team.projects.uploadDone', transfer.files || 0, { folder, n: number(transfer.files), size: activityModule.sizeText(transfer.bytes) },
          'Uploaded {folder} ({n} file, {size}).', 'Uploaded {folder} ({n} files, {size}).') + (leftOut(transfer) && ' ' + leftOut(transfer)));
        const saved = jtn('team.projects.downloadDone', transfer.files || 0, { project: project(), path: column.plain(transfer.path, 1024), n: number(transfer.files), size: activityModule.sizeText(transfer.bytes) },
          'Saved a copy of {project} to {path} ({n} file, {size}).', 'Saved a copy of {project} to {path} ({n} files, {size}).');
        const skipped = transfer.skipped > 0 ? ' ' + jtn('team.projects.linksSkipped', transfer.skipped, {}, '{count} link was skipped.', '{count} links were skipped.') : '';
        return note(saved + skipped);
      }
      if (updated && transfer.state === 'cancelled') return note(jt('team.update.cancelled', 'The update was stopped. What had already arrived stays on the team.'));
      if (updated && transfer.state === 'failed') return note(ctx().errorText({ reason: transfer.reason || 'team_transfer_failed' }) + ' ' + jt('team.import.failedKept', 'What had already arrived stays on the team.'));
      if (imported && transfer.state === 'cancelled') return note(jt('team.import.cancelled', 'The import was stopped. What had already arrived stays on the team.'));
      if (imported && transfer.state === 'failed') return note(ctx().errorText({ reason: transfer.reason || 'team_transfer_failed' }) + ' ' + jt('team.import.failedKept', 'What had already arrived stays on the team.'));
      if (transfer.state === 'cancelled') return note(up ? jt('team.projects.uploadCancelled', 'The upload was stopped. Nothing of it was kept.') : jt('team.projects.downloadCancelled', 'The download was stopped. Nothing partly saved was kept.'));
      if (transfer.state === 'failed') return note(ctx().errorText({ reason: transfer.reason || 'team_transfer_failed' }));
      return '';
    }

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

    function actionsSection() {
      const s = state();
      const channel = chatRows().find((c) => c.channel_id === 'chan_' + projectId) || null;
      const making = typeof ctx().creating === 'function' && ctx().creating();
      const deleting = s.deleting.has(projectId);
      const newWhy = !writes() ? jt('team.home.newReader', 'Only writers can start a Project Chat in {project}.', { project: project() })
        : deleting ? jt('team.projects.deletingShort', 'This project is being deleted.') : making ? jt('team.projects.creatingConversation', 'A conversation is being created.') : '';
      const uploadWhy = !s.filesSupported ? jt('team.projects.filesUnsupported',
        'This team’s host cannot give Jenny confined access to files yet, so Jenny can talk in this project but cannot read, change, upload or download its files. Conversations and the channel work.')
        : !writes() ? jt('team.home.uploadReader', 'Only writers can add files to {project}.', { project: project() }) : '';
      const channelWhy = channel ? '' : jt('team.projects.channelLoading', 'This channel is still loading.');
      const channelLabel = jt('team.home.openChannel', 'Open #{channel}', { channel: project() });
      const acts = column.button('conv-new', jt('team.home.newChat', 'New Project Chat'), { variant: 'primary', disabled: Boolean(newWhy),
        title: newWhy || jt('team.projects.newConversationIn', 'New conversation in {project}', { project: project() }) })
        + inv().actionButton({ label: jt('team.home.uploadFiles', 'Upload files'), size: 'sm', disabled: Boolean(uploadWhy), ariaHaspopup: 'menu', ariaDescription: uploadWhy,
          title: uploadWhy || jt('team.home.uploadTitle', 'Add files to {project}, or download a copy', { project: project() }), dataset: { 'project-action': 'upload-menu' } })
        + column.button('channel-open', channelLabel, { disabled: Boolean(channelWhy), title: channelWhy || channelLabel, dataset: { 'channel-id': 'chan_' + projectId } });
      return '<section data-team-project-section="home-actions" aria-label="' + escapeHtml(jt('team.home.actions', 'Actions')) + '"><div class="team-page__acts">' + acts + '</div>'
        + linkHtml() + planHtml() + updateHtml() + transferLine(s.transfer) + note(live.note) + '</section>';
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
      const body = rows || '<p class="team-page__fact">' + escapeHtml(jt('team.home.noChats', 'No open chats. Start one with New Project Chat.')) + '</p>';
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
      const channels = [channelRow(main, '#' + project(), jt('team.home.projectChannel', 'The project’s channel'), 'chan_' + projectId)]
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
      const rows = live.changes.map((c) => '<div class="team-row team-home__row"><span class="team-row__name" dir="auto">' + escapeHtml(oneLine(c.path.slice(c.path.lastIndexOf('/') + 1), column.TITLE_MAX)) + '</span>'
        + '<span class="team-row__note" dir="auto">' + escapeHtml(oneLine(mod.byLine(c, o), 240)) + '</span>'
        + '<time class="team-home__when">' + escapeHtml(ctx().timeText(c.at)) + '</time></div>').join('');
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
      const why = filesWhy();
      const idle = live.busy.has('upload') || live.busy.has('download');
      const nothing = fresh() ? jt('team.projects.downloadNothing', 'Nothing to download yet.') : '';
      const off = (reason) => (reason ? { disabled: true, description: reason } : {});
      menu.show({ anchorEl: target, restoreFocusTo: target, ariaLabel: jt('team.home.uploadFiles', 'Upload files'), items: [
        { value: 'upload-file', label: jt('team.home.uploadFile', 'Upload a file'), description: jt('team.home.uploadFileHint', 'Opens Files, where a file is added'), action: () => browse(target) },
        { value: 'upload-folder', label: jt('team.projects.upload', 'Upload a folder'), ...off(why || (idle ? jt('team.home.busy', 'One moment…') : '')), action: () => void run('upload', 'uploadFolder') },
        { value: 'import-folder', label: jt('team.import.menu', 'Import a folder…'), description: off(why || (idle ? jt('team.home.busy', 'One moment…') : '')).description || jt('team.import.menuHint', 'A whole project, in parts, with a preview first'),
          disabled: Boolean(why || idle), action: () => void importPick() },
        { value: 'download', label: jt('team.projects.download', 'Download a copy'), ...off(why || nothing || (idle ? jt('team.home.busy', 'One moment…') : '')), action: () => void run('download', 'downloadProject') },
      ] });
    }
    function browse(target) {
      const files = explorer();
      if (files) files.open({ teamId, projectId, projectName: name(), from: target });
    }

    // Rows that open another place: the page's Settings, or a chat, a channel or a board through the Team tab's intents.
    function onClick(target, event) {
      const action = target.dataset.projectAction;
      switch (action) {
        case 'conv-new': onShow({ newConversation: projectId }); return true;
        case 'upload-menu': uploadMenu(target); return true;
        case 'upload-cancel': void run('cancel', 'uploadCancel'); return true;
        case 'import-leave': if (live.plan) { live.plan.leaveOut = !live.plan.leaveOut; changed(); } return true;
        case 'import-start': void importStart(); return true;
        case 'import-cancel': live.plan = null; changed(); return true;
        case 'link-update': void updatePick(); return true;
        case 'link-unlink': void unlink(); return true;
        case 'update-start': void updateStart(); return true;
        case 'update-cancel': live.update = null; changed(); return true;
        case 'download-cancel': void run('cancel', 'downloadCancel'); return true;
        case 'channel-open': case 'home-channel': open({ kind: 'open', teamId, channelId: target.dataset.channelId }); return true;
        case 'home-chat': open({ kind: 'conversation', teamId, sessionId: target.dataset.sessionId }); return true;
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
        if (key !== live.ended) { live.ended = key; if (key) readLink(); }
      }
      else if (change.type === 'projects') {
        const key = JSON.stringify(row());
        if (key !== live.rowKey) { live.rowKey = key; readBoards(); } else if (!live.boards) readBoards();
      }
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
    readLink();

    return { html, onClick, update, dispose() {
      live.disposed = true;
      if (typeof stopHearing === 'function') stopHearing();
      live.brain = live.changes = live.boards = null;
    } };
  }

  return { createHome, commandsHtml };
});
