/* Team tab: the transfer markup of a project page's Home (moved out of renderer-team-project-home.js in row 236, slice W4.2):
 * the import preview, the line for the folder the project is linked to, the update preview and the transfer's progress and
 * outcome line. Markup only; every click is Home's (`data-project-action`). Host text is untrusted: every name is escaped.
 *
 * `createTransferMarkup({ projectId, live, ctx, state, project, writes, filesWhy, downloadWhy, note, number })` -> { leftAlone(u), planSpec(), linkHtml(),
 * updateSpec(), previewSpec(), transferLine(transfer) }. `createPreviewModal` mounts the active import/update spec in the
 * shared wide `inv-step-modal` host (`renderer-team-modal.js`). It is built inside `createHome` and reads that home's `live` state at draw time:
 * `live.link` (this PC's record of the folder), `live.status` (the last quick check of folder against team) and `live.statusReading`. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-project-activity'));
    return;
  }
  root.rendererTeamProjectHomeTransfer = factory(root.rendererTeamProjectColumn, root.rendererTeamProjectActivity);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, activityModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  // A transfer in one of these states is still moving (the project home reads the same set).
  const ACTIVE = new Set(['checking', 'running', 'waiting', 'committing']);
  const LEAVE_ID = 'teamImportLeaveOut'; // row 225: the import preview's switch
  const PREVIEW_MODAL_ID = 'team-home-transfer-preview';
  const DOTS = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></svg>';
  // What the last import of a project left out because .gitignore names it: the preview's count, kept for the done line (the transfer's own record has none).
  const ignoredBy = new Map();
  function rememberIgnored(projectId, count) {
    ignoredBy.delete(projectId);
    ignoredBy.set(projectId, Number.isSafeInteger(count) && count > 0 ? count : 0);
    if (ignoredBy.size > 64) ignoredBy.delete(ignoredBy.keys().next().value);
  }

  function inv() { return globalThis.inventory || {}; }
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);
  const mb = (bytes) => (Number(bytes || 0) / (1024 * 1024)).toLocaleString(globalThis.jennyI18n?.tag?.() || undefined, { maximumFractionDigits: 0 });

  function createTransferMarkup({ projectId, live, ctx, state, project, writes, filesWhy, downloadWhy, note, number }) {
    // The sensitive names an upload left out (.git, .env and the like, as spelled in the member's folder), as a sentence.
    // An import's done line also counts the files .gitignore named (`ignored`, the preview's number).
    function leftOut(transfer, ignored = 0) {
      const names = (Array.isArray(transfer.left_out) ? transfer.left_out : []).slice(0, 8).map((n) => column.clean(n)).filter(Boolean).join(', ');
      const n = number(ignored);
      if (ignored > 0 && names) return jtn('team.import.leftOutIgnored', ignored, { names, n }, 'Left out: {names}, and {n} file your .gitignore names. These are never copied to a team.', 'Left out: {names}, and {n} files your .gitignore names. These are never copied to a team.');
      if (ignored > 0) return jtn('team.import.leftOutIgnoredOnly', ignored, { n }, 'Left out: {n} file your .gitignore names.', 'Left out: {n} files your .gitignore names.');
      return names ? jt('team.projects.leftOut', 'Left out: {names}. These are never copied to a team.', { names }) : '';
    }

    // Row 225 / C3: the import preview as a wide modal spec: the choice, the counts for it, and why it cannot go.
    function planSpec() {
      const plan = live.plan;
      if (!plan) return null;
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
      const busy = live.busy.has('upload');
      return {
        key: 'import:' + plan.token,
        wide: true,
        title: jt('team.import.heading', 'Import a folder'),
        summary: jt('team.import.lede', 'Import {folder} into {project} as a new folder. Your own folder is only read.', { folder, project: project() }),
        bodyHtml: '<div class="team-import">' + toggle + counts + note(why) + '</div>',
        actions: [
          { id: 'cancel', label: jt('team.projects.cancel', 'Cancel'), disabled: busy },
          { id: 'import-start', label: jt('team.import.start', 'Import'), variant: 'primary', disabled: !choice.ok || busy },
        ],
        trigger: 'upload-menu',
      };
    }

    // Row 256: the linked folder reads as one recessed card of two lines: the folder with its actions, then where things stand.
    const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
    // The Git note of the last update: ` · main at 4f2c9a1`, or ` · at 4f2c9a1` on a detached HEAD.
    function gitNote(git) {
      if (!git || typeof git.commit !== 'string' || !git.commit) return '';
      const commit = column.clean(git.commit.slice(0, 7));
      const branch = typeof git.branch === 'string' ? column.clean(git.branch) : '';
      return ' · ' + (branch ? jt('team.link.gitBranch', '{branch} at {commit}', { branch, commit }) : jt('team.link.gitDetached', 'at {commit}', { commit }));
    }
    // What the last update or import did, as the tooltip of its time.
    function lastTip(link) {
      const last = link.last;
      if (!last || typeof last !== 'object' || !link.updated_at) return '';
      const when = ctx().timeText(link.updated_at);
      if (count(last.imported)) return jtn('team.link.lastImported', last.imported, { when, n: number(last.imported) }, 'Imported, {when}: {n} file.', 'Imported, {when}: {n} files.');
      if (Number.isSafeInteger(last.added) && Number.isSafeInteger(last.replaced)) return jt('team.link.lastUpdate', 'Last update, {when}: {added} added, {replaced} replaced.', { when, added: number(last.added), replaced: number(last.replaced) });
      return '';
    }
    // Who changed files on the team: member names, Jenny for her tool edits; three names read "a, b and others".
    function namesOf(ids) {
      const names = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id).slice(0, 3)
        .map((id) => (id === 'jenny' ? jt('team.link.jenny', 'Jenny') : column.clean(ctx().nameOf(id)))).filter(Boolean);
      if (names.length === 1) return names[0];
      if (names.length === 2) return jt('team.link.namesTwo', '{a} and {b}', { a: names[0], b: names[1] });
      return names.length ? jt('team.link.namesMany', '{a}, {b} and others', { a: names[0], b: names[1] }) : '';
    }
    function downloadButton() {
      const why = downloadWhy();
      return column.button('link-download', jt('team.projects.download', 'Download a copy'), { variant: 'ghost', disabled: Boolean(why), ariaDescription: why,
        title: why || jt('team.link.downloadTitle', 'Save the team’s version of {project} to a folder you pick, to compare by hand', { project: project() }) });
    }
    // The sentence of the status line: what changed here, on the team and on both sides.
    function statusText(st) {
      const here = count(st.here);
      const team = count(st.team);
      const both = count(st.both);
      const names = namesOf(st.team_by);
      const parts = [];
      if (here) parts.push(jtn('team.link.here', here, { n: number(here) }, '{n} file changed here', '{n} files changed here'));
      else if (!team && !both) parts.push(jt('team.link.nothingHere', 'No changes here'));
      if (team) {
        const n = number(team);
        parts.push(st.capped === true ? (names ? jt('team.link.teamByCapped', 'more than {n} changed on the team by {names}', { n, names }) : jt('team.link.teamCapped', 'more than {n} changed on the team', { n }))
          : names ? jt('team.link.teamBy', '{n} changed on the team by {names}', { n, names }) : jt('team.link.team', '{n} changed on the team', { n }));
      }
      if (both) parts.push(jt('team.link.both', '{n} changed on both sides', { n: number(both) }));
      if (st.team_known !== true) {
        parts.push(ctx().team.state !== 'online' ? jt('team.link.teamLater', 'the team’s side shows when the team is online') : jt('team.link.teamUnread', 'the team’s side could not be read'));
      }
      return parts.join(' · ');
    }
    // Line 2 status chip: a dot and one sentence, and one action after it when both sides changed. Plain text, not a live region.
    function statusLine(folder, moving) {
      if (moving) return '';
      const st = live.status;
      const line = (tone, words, action = '') => '<span class="team-link-line__status"><span class="status-dot status-dot--' + tone + '" aria-hidden="true"></span><span>' + escapeHtml(words) + '</span>' + action + '</span>';
      if (!st) return live.statusReading ? line('active', jt('team.link.comparing', 'Comparing {folder} with the team…', { folder })) : '';
      if (st.missing === true) return line('error', ctx().errorText({ reason: 'team_link_folder_missing' }));
      if (!count(st.here) && !count(st.team) && !count(st.both) && st.team_known === true) return line('ok', jt('team.link.matches', 'Matches the team'));
      const both = count(st.both) > 0;
      return line(both ? 'warn' : 'pending', statusText(st), both ? downloadButton() : '');
    }

    // Wave 2 (owner pick P2): the linked folder reads as one recessed group under the buttons while the project is
    // linked to a folder on this PC. The card is the shared .inv-recessed-card; the early return keeps no empty shell.
    function linkHtml() {
      const link = live.link;
      if (!link) return '';
      const s = state();
      const moving = Boolean(s.transfer && ACTIVE.has(s.transfer.state)) || live.busy.has('upload') || live.busy.has('download');
      const gone = Boolean(live.status && live.status.missing === true);
      const why = !writes() ? jt('team.home.uploadReader', 'Only writers can add files to {project}.', { project: project() })
        : gone ? ctx().errorText({ reason: 'team_link_folder_missing' })
          : ctx().team.state !== 'online' ? jt('team.link.offline', 'Update works when the team is online.') : filesWhy() || (moving ? jt('team.home.busy', 'One moment…') : '');
      const when = [jt('team.link.onThisPc', 'on this PC'), link.updated_at ? jt('team.link.updated', 'updated {when}', { when: ctx().timeText(link.updated_at) }) : ''].filter(Boolean).join(' · ') + gitNote(link.git);
      const tip = lastTip(link);
      const folder = column.clean(link.folder || '');
      const shown = column.plain(link.path, 1024);
      const status = statusLine(folder || shown, moving);
      const whenSpan = '<span class="team-link-line__when"' + (tip ? ' title="' + escapeHtml(tip) + '"' : '') + '>' + escapeHtml(when) + '</span>';
      return '<div class="team-link-line inv-recessed-card"><p class="team-link-line__head"><span class="team-link-line__info"><span>'
        + escapeHtml(jt('team.link.linkedTo', 'Linked to')) + '</span><span class="team-link-line__path" dir="auto" title="' + escapeHtml(shown) + '">' + escapeHtml(folder || shown) + '</span></span>'
        + '<span class="team-link-line__actions">'
        + column.button('link-update', jt('team.link.update', 'Update from my folder'), { disabled: Boolean(why), ariaDescription: why, title: why || jt('team.link.updateTitle', 'Send what changed in that folder to {project}. A preview comes first.', { project: project() }) })
        + column.button('link-unlink', jt('team.link.unlink', 'Unlink'), { variant: 'ghost', disabled: live.busy.has('link'), title: jt('team.link.unlinkTitle', 'Forget this folder on this PC. No file is changed anywhere.') })
        + inv().actionButton({ variant: 'ghost', size: 'sm', className: 'btn--icon', ariaHaspopup: 'menu', ariaLabel: jt('team.link.more', 'More folder actions'), title: jt('team.link.more', 'More folder actions'), dataset: { 'project-action': 'link-menu' }, trustedHtml: DOTS }) + '</span></p>'
        + '<p class="team-link-line__state">' + status + whenSpan + '</p></div>';
    }
    // What an update leaves alone, as a sentence (owner pick P4: both-sides changes are left and counted).
    function leftAlone(u) {
      const parts = [];
      if (u.team_changed > 0) parts.push(jtn('team.update.teamChanged', u.team_changed, { n: number(u.team_changed) }, '{n} file changed on the team only', '{n} files changed on the team only'));
      if (u.conflict > 0) parts.push(jtn('team.update.conflict', u.conflict, { n: number(u.conflict) }, '{n} changed on both sides', '{n} changed on both sides'));
      if (u.gone > 0) parts.push(jtn('team.update.gone', u.gone, { n: number(u.gone) }, '{n} deleted on this PC', '{n} deleted on this PC'));
      return parts.length ? ' ' + jt('team.update.leftAlone', 'Left as they are on the team: {list}.', { list: parts.join(', ') }) : '';
    }
    // One count of the update preview. A count with names opens to them (50 at most, then how many more); a zero count, or an
    // answer without the lists (an older main), is just the sentence.
    function updateRow(n, names, label) {
      const first = '<dt>' + escapeHtml(number(n)) + '</dt>';
      const shown = Array.isArray(names) ? names.filter((p) => typeof p === 'string' && p).slice(0, 50) : [];
      if (!(n > 0) || !shown.length) return first + '<dd>' + escapeHtml(label) + '</dd>';
      const rest = n - shown.length;
      const items = shown.map((p) => '<li dir="auto">' + escapeHtml(column.plain(p, 1024)) + '</li>').join('')
        + (rest > 0 ? '<li>' + escapeHtml(jt('team.update.more', 'and {n} more', { n: number(rest) })) + '</li>' : '');
      return first + '<dd><details class="team-import__files inv-disclosure"><summary>' + escapeHtml(label) + '</summary><ul>' + items + '</ul></details></dd>';
    }
    function updateSpec() {
      const u = live.update;
      if (!u) return null;
      const counts = '<dl class="team-import__counts">'
        + updateRow(u.add, u.add_paths, jt('team.update.rowAdd', 'new on this PC: added'))
        + updateRow(u.replace, u.replace_paths, jt('team.update.rowReplace', 'changed on this PC: replaced (the old version is kept in Changes)'))
        + updateRow(u.team_changed, u.team_paths, jt('team.update.rowTeam', 'changed on the team only: left alone'))
        + updateRow(u.conflict, u.conflict_paths, jt('team.update.rowBoth', 'changed on both sides: left alone'))
        + updateRow(u.gone, u.gone_paths, jt('team.update.rowGone', 'deleted on this PC: kept on the team')) + '</dl>';
      const r = u.room;
      const room = r && [r.files, r.bytes, r.cap_files, r.cap_bytes].every((v) => Number.isSafeInteger(v) && v >= 0)
        ? '<p class="team-set-note team-import__room" role="status">' + escapeHtml(jt('team.update.room', 'After this update {project} holds {files} of {capFiles} files and {size} of {capSize}.',
          { project: project(), files: number(r.files), capFiles: number(r.cap_files), size: activityModule.sizeText(r.bytes), capSize: activityModule.sizeText(r.cap_bytes) })) + '</p>' : '';
      // Owner pick P3: a protected path guards Jenny's changes, not a person's; the preview says how many are replaced.
      const guarded = u.protected_files > 0 ? note(jtn('team.update.protected', u.protected_files, { n: number(u.protected_files) },
        '{n} of the changed files is in a protected path. It is replaced like the rest.', '{n} of the changed files are in a protected path. They are replaced like the rest.')) : '';
      const later = u.later > 0 ? note(jtn('team.update.later', u.later, { n: number(u.later) }, '{n} more changed file waits for the next update.', '{n} more changed files wait for the next update.')) : '';
      const both = u.conflict > 0 ? '<p class="team-set-note" role="status">' + escapeHtml(jtn('team.update.bothLeft', u.conflict, { n: number(u.conflict) },
        '{n} file changed on both sides is left alone.', '{n} files changed on both sides are left alone.')) + ' ' + downloadButton() + '</p>' : '';
      const sends = u.add + u.replace;
      const fullPath = column.plain(u.path, 1024);
      const busy = live.busy.has('upload');
      return {
        key: 'update:' + u.token,
        wide: true,
        title: jt('team.link.update', 'Update from my folder'),
        summary: jt('team.update.ledeFolder', 'Update {project} from {folder}. Nothing on this PC is changed, and nothing on the team is deleted.', { project: project(), folder: column.clean(u.folder || '') || fullPath }),
        summaryTitle: fullPath,
        bodyHtml: '<div class="team-import">' + counts + room + guarded + later + both + '</div>',
        actions: [
          { id: 'cancel', label: jt('team.projects.cancel', 'Cancel'), disabled: busy },
          { id: 'update-start', label: jtn('team.update.start', sends, { n: number(sends) }, 'Update {n} file', 'Update {n} files'), variant: 'primary', disabled: busy },
        ],
        trigger: 'link-update',
      };
    }
    const previewSpec = () => (live.plan ? planSpec() : live.update ? updateSpec() : null);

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
        if (imported) {
          const out = leftOut(transfer, ignoredBy.get(projectId) || 0);
          return note(jtn('team.import.done', transfer.files || 0, { folder, n: number(transfer.files), size: activityModule.sizeText(transfer.bytes) },
            'Imported {folder} ({n} file, {size}).', 'Imported {folder} ({n} files, {size}).') + (out && ' ' + out));
        }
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

    return { leftAlone, planSpec, linkHtml, updateSpec, previewSpec, transferLine };
  }

  function focusTrigger(doc, action) {
    const scope = doc && doc.querySelector ? doc.querySelector('[data-team-project-section="home-actions"]') : null;
    if (!scope) return null;
    for (const sel of ['[data-project-action="' + action + '"]', '[data-project-action="upload-menu"]', 'button:not([disabled])']) {
      const el = scope.querySelector(sel);
      if (el && !el.disabled) return el;
    }
    return null;
  }

  function createPreviewModal({ docOf, live, onAction, onClose, onClick }) {
    const api = teamModal();
    const host = api ? api.createModalHost({
      id: PREVIEW_MODAL_ID,
      doc: docOf,
      canClose: () => !live.busy.has('upload'),
      onAction,
      onClose,
      onClick(event, mountRoot) {
        const target = event.target && event.target.closest ? event.target.closest('[data-project-action]') : null;
        if (target && !target.disabled && mountRoot.contains(target)) onClick(target, event);
      },
    }) : null;
    return {
      sync(spec) {
        if (!host) return false;
        const next = spec ? { ...spec, restoreFocus: () => focusTrigger(docOf(), spec.trigger) } : null;
        const ok = host.sync(next);
        if (next) {
          const summary = host.mount()?.querySelector('.inv-step-modal-summary');
          if (summary) {
            summary.dir = 'auto';
            if (next.summaryTitle) summary.title = next.summaryTitle;
          }
        }
        return ok;
      },
      isOpen: () => Boolean(host && host.isOpen()),
      dispose() { if (host) host.dispose(); },
    };
  }

  return { ACTIVE, createTransferMarkup, createPreviewModal, rememberIgnored };
});
