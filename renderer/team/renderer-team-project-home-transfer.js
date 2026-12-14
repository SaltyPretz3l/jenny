/* Team tab: the transfer markup of a project page's Home (moved out of renderer-team-project-home.js in row 236, slice W4.2):
 * the import preview, the line for the folder the project is linked to, the update preview and the transfer's progress and
 * outcome line. Markup only; every click is Home's (`data-project-action`). Host text is untrusted: every name is escaped.
 *
 * `createTransferMarkup({ projectId, live, ctx, state, project, writes, filesWhy, note, number })` -> { leftAlone(u), planHtml(), linkHtml(),
 * updateHtml(), transferLine(transfer) }. It is built inside `createHome` and reads that home's `live` state at draw time. */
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
  // What the last import of a project left out because .gitignore names it: the preview's count, kept for the done line (the transfer's own record has none).
  const ignoredBy = new Map();
  function rememberIgnored(projectId, count) {
    ignoredBy.delete(projectId);
    ignoredBy.set(projectId, Number.isSafeInteger(count) && count > 0 ? count : 0);
    if (ignoredBy.size > 64) ignoredBy.delete(ignoredBy.keys().next().value);
  }

  function inv() { return globalThis.inventory || {}; }
  const mb = (bytes) => (Number(bytes || 0) / (1024 * 1024)).toLocaleString(globalThis.jennyI18n?.tag?.() || undefined, { maximumFractionDigits: 0 });

  function createTransferMarkup({ projectId, live, ctx, state, project, writes, filesWhy, note, number }) {
    // The sensitive names an upload left out (.git, .env and the like, as spelled in the member's folder), as a sentence.
    // An import's done line also counts the files .gitignore named (`ignored`, the preview's number).
    function leftOut(transfer, ignored = 0) {
      const names = (Array.isArray(transfer.left_out) ? transfer.left_out : []).slice(0, 8).map((n) => column.clean(n)).filter(Boolean).join(', ');
      const n = number(ignored);
      if (ignored > 0 && names) return jtn('team.import.leftOutIgnored', ignored, { names, n }, 'Left out: {names}, and {n} file your .gitignore names. These are never copied to a team.', 'Left out: {names}, and {n} files your .gitignore names. These are never copied to a team.');
      if (ignored > 0) return jtn('team.import.leftOutIgnoredOnly', ignored, { n }, 'Left out: {n} file your .gitignore names.', 'Left out: {n} files your .gitignore names.');
      return names ? jt('team.projects.leftOut', 'Left out: {names}. These are never copied to a team.', { names }) : '';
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
        + '<span class="team-link-line__actions">'
        + column.button('link-update', jt('team.link.update', 'Update from my folder'), { disabled: Boolean(why), title: why || jt('team.link.updateTitle', 'Send what changed in that folder to {project}. A preview comes first.', { project: project() }) })
        + column.button('link-unlink', jt('team.link.unlink', 'Unlink'), { variant: 'ghost', disabled: live.busy.has('link'), title: jt('team.link.unlinkTitle', 'Forget this folder on this PC. No file is changed anywhere.') }) + '</span></p>';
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

    return { leftAlone, planHtml, linkHtml, updateHtml, transferLine };
  }

  return { ACTIVE, createTransferMarkup, rememberIgnored };
});
