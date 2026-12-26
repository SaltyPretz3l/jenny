'use strict';

// The member's project file transfers for one team (row 123 slice 3-9, commit 3; TEAM_PROJECTS_SPEC "Upload and
// download"): `uploadFolder`, `uploadCancel`, `downloadProject` and `downloadCancel`, built by team-projects.js per
// team. The folder is picked here, in main (the renderer never names a path): `pickFolder()` answers an absolute
// path or null for a cancelled dialog (the default is the host launcher's Electron folder dialog, loaded lazily).
//
// One upload and one download per team at a time (`team_transfer_busy`); the slot is claimed before the folder dialog
// opens, so two quick calls open one dialog and one walk. An upload's folder walk and caps are checked
// in the call, so a refusal answers it; the hashing, parts and commit run after the answer and report on the
// `team.onProject` push (`kind: 'transfer'`, at most twice a second, every state change at once). Cancel stops within
// one part and discards the host's staged upload. A revoke, a leave, a Force local hold and the app's stop end every
// transfer of the team at once (`stop`) and send nothing more; the host's idle sweep removes a staged upload left so.
// Pushes and logs carry team and project ids, counts, byte totals and reason words; a download's done push names the
// folder the member picked, an upload's push names the picked folder's own name only.
// Row 223 Phase 6: `projectFileUpload` (one file the page read, transfer-single.js) answers when the host has it; it ends
// with the others on `stop`. `projectFileSaveText` is a Files pane text save too large for one command (team-projects.js
// sends it here), made by the same route.

const path = require('node:path');

const { forceLocalFailure } = require('./force-local-hold');
const { readGitNote } = require('./link-git-note');
const { createLinkStatus } = require('./project-link-status');
const { invalidRequest } = require('./team-errors');
const { TransferEnd, createReconnectWaiters, progressPusher } = require('./transfer-common');
const { folderRefusal, runDownload } = require('./transfer-download');
const { createSingleUpload } = require('./transfer-single');
const { planUpload, runUpload } = require('./transfer-upload');
const { chosen, partFacts, planImport, runImport } = require('./transfer-import');
const { planUpdate, runUpdate } = require('./transfer-update');

// Row 225: an import's preview is kept in main this long, under a token the page sends back to start it.
const IMPORT_PLAN_MS = 10 * 60 * 1000;

const defaultPickFolder = () => require('./host/host-launch').electronPickFolder();

function createProjectTransfers({
  manager, teamId, push = () => {}, log = () => {}, isHeld = () => false, online = () => false,
  pickFolder = defaultPickFolder, clock = Date.now, randomToken = () => require('node:crypto').randomBytes(16).toString('hex'),
  importCaps = () => null, importOptions = {}, links = null, updateOptions = {}, carriedOf = () => undefined,
}) {
  const running = { upload: null, download: null }; // direction -> { projectId, controller, task }
  const waiters = createReconnectWaiters();
  const single = createSingleUpload({ manager, teamId, log });
  // Row 256: the quick check of a linked folder (project-link-status.js); it reads with the import's own leave-out seams.
  // Capture the history head before comparing or uploading, so concurrent edits still count.
  async function historyHead(projectId) {
    try {
      const page = await manager.command('team.project.changes.list', { project_id: projectId, scope: 'project' });
      if (page?.ok && Array.isArray(page.changes)) return page.changes.length ? page.changes[0]?.snapshot_id : '';
    } catch { /* A missing mark leaves team status unknown until the next sync. */ }
    return null;
  }

  const status = createLinkStatus({ manager, teamId, links, busy: () => Boolean(running.upload || running.download), online,
    say: (level, event, fields) => { try { log(level, event, { team_id: teamId, ...fields }); } catch { /* best effort */ } }, ...(importOptions.git ? { git: importOptions.git } : {}),
    ...(importOptions.walk ? { walk: importOptions.walk } : {}) });
  let stopped = false;
  let held = null; // row 225: the one import preview kept: { token, projectId, plan, expires }
  const say = (level, event, fields = {}) => { try { log(level, event, { team_id: teamId, ...fields }); } catch { /* best effort */ } };
  const send = (payload) => { if (!stopped) { try { push(payload); } catch { say('WARN', 'team.transfer.push_failed'); } } };

  async function picked() {
    try {
      const folder = await pickFolder();
      return typeof folder === 'string' && path.isAbsolute(folder) ? folder : null;
    } catch {
      return null;
    }
  }

  // The direction's slot, held from before the folder dialog until the transfer ends (or the call refuses).
  function claim(direction, projectId) {
    const entry = { projectId, controller: new AbortController(), task: null };
    running[direction] = entry;
    return entry;
  }

  function unclaim(direction, entry) {
    if (running[direction] === entry && entry.task === null) running[direction] = null;
  }

  // A refusal while the slot is held: Force local, the app's stop, a cancel during the dialog or the walk.
  function interrupted(entry) {
    if (isHeld()) return forceLocalFailure();
    if (stopped) return invalidRequest('team_disposed');
    return entry.controller.signal.aborted ? { ok: true, started: false } : null;
  }

  // Runs `work` after the call has answered; its end is pushed once (done, failed or cancelled).
  function start(direction, entry, work, facts = {}) {
    const { projectId, controller } = entry;
    const pushed = progressPusher(send, clock, { direction, project_id: projectId, ...facts });
    let committing = false; // a commit that never answered may have placed its files
    const progress = (fields, force) => { committing = fields.state === 'committing'; pushed(fields, force); };
    entry.task = (async () => {
      try {
        const result = await work({ signal: controller.signal, progress });
        progress({ state: 'done', ...result }, true);
        say('INFO', 'team.transfer.done', { direction, project_id: projectId, files: result.files, bytes: result.bytes });
      } catch (error) {
        const reason = error instanceof TransferEnd ? error.reason : 'team_transfer_failed';
        const arrived = committing || error?.landed === true || error?.placed?.files > 0;
        progress(reason === 'aborted' ? { state: 'cancelled', arrived } : { state: 'failed', reason, arrived }, true);
        say(reason === 'aborted' ? 'INFO' : 'WARN', 'team.transfer.ended', { direction, project_id: projectId, reason });
        if (!(error instanceof TransferEnd)) say('ERROR', 'team.transfer.error', { direction, project_id: projectId });
      } finally {
        if (running[direction] === entry) running[direction] = null;
      }
    })();
    return entry;
  }

  // A lost answer while the team still reads as online (a timed-out part) goes on at once; the stall count bounds it.
  const deps = (signal, progress) => ({ manager, signal, progress, stopped: () => stopped,
    waitReconnect: (s) => (online() ? Promise.resolve() : waiters.wait(s)) });

  async function uploadFolder({ project_id: projectId }) {
    if (running.upload) return invalidRequest('team_transfer_busy');
    const entry = claim('upload', projectId);
    try {
      return await beginUpload(entry, projectId);
    } finally {
      unclaim('upload', entry);
    }
  }

  // E69: a refused plan names the picked folder when it is itself on the sensitive list (the member's own local name).
  function refusedPlan(planned) {
    const refused = invalidRequest(planned.reason);
    if (typeof planned.name === 'string' && planned.name !== '') refused.error.name = planned.name;
    return refused;
  }

  async function beginUpload(entry, projectId) {
    const folder = await picked();
    if (!folder) return { ok: true, started: false };
    const early = interrupted(entry); if (early) return early;
    const planned = await planUpload(folder, { carried: carriedOf(projectId) }).catch(() => ({ ok: false, reason: 'team_upload_unreadable' }));
    if (!planned.ok) return refusedPlan(planned);
    const late = interrupted(entry); if (late) return late;
    start('upload', entry, async ({ signal, progress }) => {
      try {
        return await runUpload({ ...deps(signal, progress), projectId, plan: planned });
      } catch (error) {
        // Anything but a commit that answered leaves the host's staged upload to discard (not after stop).
        if (planned.uploadId && !planned.committed && !stopped) {
          await manager.command('team.project.upload.discard', { project_id: projectId, upload_id: planned.uploadId })
            .catch(() => {});
        }
        throw error;
      }
    });
    return { ok: true, started: true, folder: planned.folderName, files: planned.files.length, bytes: planned.bytes,
      links_skipped: planned.links, unreadable: planned.unreadable, left_out: planned.leftOut };
  }

  // ---------------------------------------------------------------- row 225: import a folder
  // `importPlan` picks the folder and reads it both ways; the page shows the counts and sends the token back with the
  // member's choice and the top folders they unticked (`skip`). No path reaches the page: the folder's own name, its top
  // folders' names and counts, and the names left out only.
  const choiceFacts = (choice, first) => ({ files: choice.count, bytes: choice.bytes, ok: choice.reason === null,
    ...(choice.reason === null ? {} : { reason: choice.reason }), ...partFacts(choice, first), ...(choice.truncated ? { truncated: true } : {}) });

  async function importPlan({ project_id: projectId }) {
    if (running.upload) return invalidRequest('team_transfer_busy');
    const entry = claim('upload', projectId);
    try {
      const folder = await picked();
      if (!folder) return { ok: true, started: false };
      const early = interrupted(entry); if (early) return early;
      const caps = importCaps(projectId);
      const planned = await planImport(folder, { ...importOptions, ...(caps ? { caps } : {}), carried: carriedOf(projectId) })
        .catch(() => ({ ok: false, reason: 'team_upload_unreadable' }));
      if (!planned.ok) return refusedPlan(planned);
      const late = interrupted(entry); if (late) return late;
      held = { token: randomToken(), projectId, plan: planned, root: folder, expires: clock() + IMPORT_PLAN_MS };
      return { ok: true, started: false, token: held.token, folder: planned.folderName, git: planned.git,
        on: choiceFacts(planned.on), off: choiceFacts(planned.off, planned.on), left_out: planned.leftOut,
        links_skipped: planned.links, unreadable: planned.unreadable,
        ...(caps ? { caps: { files: caps.files, bytes: caps.bytes } } : {}) };
    } finally {
      unclaim('upload', entry);
    }
  }

  async function importStart({ project_id: projectId, token, leave_out: leaveOut, skip }) {
    if (running.upload) return invalidRequest('team_transfer_busy');
    const kept = held;
    if (!kept || !kept.plan || kept.token !== token || kept.projectId !== projectId || clock() > kept.expires) {
      return invalidRequest('team_import_expired');
    }
    const choice = chosen(leaveOut ? kept.plan.on : kept.plan.off, skip, kept.plan.caps);
    if (choice.reason !== null) return invalidRequest(choice.reason);
    held = null;
    const entry = claim('upload', projectId);
    const { folderName, leftOut, links: linkCount, unreadable } = kept.plan;
    start('upload', entry, async ({ signal, progress }) => {
      // Wave 2: the folder is remembered on this PC, with the hashes of what was sent, for "Update from my folder".
      const hostMark = links ? await historyHead(projectId) : null;
      const remember = (base, notes = {}) => Boolean(links?.set(teamId, projectId, { folderPath: kept.root, folder: folderName, leaveOut: leaveOut === true, skip, hostMark, ...notes }, base));
      let result;
      try {
        result = await runImport({ ...deps(signal, progress), projectId, folderName,
          files: choice.files, bytes: choice.bytes, leftOut, links: linkCount, unreadable, discard: discardUpload(projectId) });
      } catch (error) {
        // Stopped after some of it landed: the folder is still remembered (with no hashes), so Update sends the rest.
        if (error?.placed?.files > 0 || error?.landed === true) remember(new Map());
        throw error;
      }
      // Finished: what this import sent, and where Git stood (row 256). Sizes and times are what the hashing read.
      const sent = new Map(choice.files.map((file) => [file.path, { sha256: file.sha256, size: file.size, mtime_ms: file.mtimeMs ?? null }]));
      return { ...result, linked: remember(sent, { last: { imported: result.files }, git: await readGitNote(kept.root) }) };
    }, { imported: true, folder: folderName });
    return { ok: true, started: true, folder: folderName, files: choice.count, bytes: choice.bytes, left_out: leftOut };
  }

  const discardUpload = (projectId) => async (uploadId) => {
    if (!stopped) await manager.command('team.project.upload.discard', { project_id: projectId, upload_id: uploadId });
  };

  // ---------------------------------------------------------------- row 225 wave 2: the linked folder
  function projectLink({ project_id: projectId }) {
    const link = links?.get(teamId, projectId) ?? null;
    return link ? { ok: true, linked: true, path: link.path, folder: link.folder, leave_out: link.leave_out, updated_at: link.updated_at,
      ...(link.last ? { last: { ...link.last } } : {}), ...(link.git ? { git: { ...link.git } } : {}) }
      : { ok: true, linked: false };
  }

  // Row 256: is the folder still what the team holds? The quick check (project-link-status.js); never a file listing.
  const projectLinkStatus = ({ project_id: projectId }) => status.check(projectId, { carried: carriedOf(projectId) });

  function projectUnlink({ project_id: projectId }) {
    if (held?.projectId === projectId) held = null;
    return links?.remove(teamId, projectId) === false ? invalidRequest('team_link_unavailable') : { ok: true, linked: false };
  }

  // The host mark a finished update leaves: it stays put while files the team changed were left alone, so the card still counts them.
  const markAfter = (link, mark, planned, refused = 0) => (typeof link.host_mark === 'string' && planned.teamChanged + planned.conflict + refused > 0
    ? link.host_mark : mark ?? link.host_mark);

  // The preview of an update: the folder read again, the project's listing, and each file sorted. Nothing is sent.
  async function updatePlan({ project_id: projectId }) {
    if (running.upload) return invalidRequest('team_transfer_busy');
    const link = links?.get(teamId, projectId) ?? null;
    if (!link) return invalidRequest('team_link_missing');
    const entry = claim('upload', projectId);
    try {
      const settings = await manager.command('team.project.settings.get', { project_id: projectId }).catch(() => null);
      const hostMark = await historyHead(projectId);
      const planned = await planUpdate({ ...updateOptions, manager, projectId, link, base: links.readBase(teamId, projectId),
        signal: entry.controller.signal, protectedPaths: settings?.ok === true ? settings.settings?.protected_paths : [], carried: carriedOf(projectId),
        caps: importCaps(projectId) })
        .catch((error) => ({ ok: false, reason: error instanceof TransferEnd ? error.reason : 'team_upload_unreadable' }));
      const late = interrupted(entry); if (late) return late;
      // The host builds one listing a minute for a member: said as a wait, not as an upload limit.
      if (!planned.ok) return invalidRequest({ aborted: 'team_transfer_failed', team_upload_limit: 'team_update_wait' }[planned.reason] || planned.reason);
      const sends = planned.add.length + planned.replace.length;
      // Nothing to send: what is equal on both sides is the base now, and the folder was just confirmed to match (the time moves).
      if (sends === 0 && links.get(teamId, projectId)) {
        links.set(teamId, projectId, { folderPath: link.path, folder: link.folder, leaveOut: link.leave_out,
          hostMark: markAfter(link, hostMark, planned) }, new Map([...links.readBase(teamId, projectId), ...planned.base]));
      }
      held = sends === 0 ? null : { token: randomToken(), projectId, update: planned, link, hostMark, expires: clock() + IMPORT_PLAN_MS };
      return { ok: true, started: false, ...(held ? { token: held.token } : {}), folder: link.folder, path: link.path,
        add: planned.add.length, replace: planned.replace.length, later: planned.later, team_changed: planned.teamChanged,
        conflict: planned.conflict, gone: planned.gone, same: planned.same, protected_files: planned.protectedFiles,
        bytes: [...planned.add, ...planned.replace].reduce((sum, file) => sum + file.size, 0),
        add_paths: planned.paths.add, replace_paths: planned.paths.replace, team_paths: planned.paths.team,
        conflict_paths: planned.paths.conflict, gone_paths: planned.paths.gone, ...(link.skip ? { skip: [...link.skip] } : {}), ...(planned.room ? { room: planned.room } : {}) };
    } finally {
      unclaim('upload', entry);
    }
  }

  async function updateStart({ project_id: projectId, token }) {
    if (running.upload) return invalidRequest('team_transfer_busy');
    const kept = held;
    if (!kept || !kept.update || kept.token !== token || kept.projectId !== projectId || clock() > kept.expires) {
      return invalidRequest('team_import_expired');
    }
    held = null;
    const entry = claim('upload', projectId);
    const { update, link } = kept;
    // The base as it stands plus what this run lands, written whatever way the run ends.
    update.base = new Map([...links.readBase(teamId, projectId), ...update.base]);
    start('upload', entry, async ({ signal, progress }) => {
      let result;
      try {
        result = await runUpdate({ ...updateOptions, ...deps(signal, progress), projectId, folderName: link.folder, plan: update,
          leftOut: update.leftOut, links: update.links, unreadable: update.unreadable, discard: discardUpload(projectId) });
      } catch (error) {
        // Failed or stopped: what landed is the base now; the link's time, last and git stay as they were (row 256).
        if (links.get(teamId, projectId)) links.writeBase(teamId, projectId, update.base);
        throw error;
      }
      // Finished: the time moves, with what this update sent and where Git stands. Unlinked while this ran: it stays unlinked.
      if (links.get(teamId, projectId)) {
        links.set(teamId, projectId, { folderPath: link.path, folder: link.folder, leaveOut: link.leave_out,
          hostMark: markAfter(link, kept.hostMark, update, result.refused),
          last: { added: result.added, replaced: result.replaced }, git: await readGitNote(link.path) }, update.base);
      }
      return result;
    }, { updated: true, folder: link.folder });
    return { ok: true, started: true, folder: link.folder, files: update.add.length + update.replace.length };
  }

  async function downloadProject({ project_id: projectId }) {
    if (running.download) return invalidRequest('team_transfer_busy');
    const entry = claim('download', projectId);
    try {
      const folder = await picked();
      if (!folder) return { ok: true, started: false };
      const early = interrupted(entry); if (early) return early;
      const refused = await folderRefusal(folder);
      if (refused) return invalidRequest(refused);
      const late = interrupted(entry); if (late) return late;
      start('download', entry, ({ signal, progress }) => runDownload({ ...deps(signal, progress), projectId, folder, carried: carriedOf(projectId) }));
      return { ok: true, started: true };
    } finally {
      unclaim('download', entry);
    }
  }

  async function cancel(direction) {
    const entry = running[direction];
    if (!entry) return { ok: true };
    entry.controller.abort();
    if (entry.task) await entry.task;
    return { ok: true };
  }

  async function call(method, value) {
    if (isHeld()) return forceLocalFailure();
    if (stopped) return invalidRequest('team_disposed');
    // A cancel is local and works offline; a start needs the team online.
    if (method === 'uploadCancel') return cancel('upload');
    if (method === 'downloadCancel') return cancel('download');
    if (method === 'projectLink') return projectLink(value); // local: what this PC remembers
    if (method === 'projectLinkStatus') return projectLinkStatus(value); // local side offline; the team's side only when online
    if (method === 'projectUnlink') return projectUnlink(value);
    if (!online()) return invalidRequest('team_not_connected');
    if (method === 'uploadFolder') return uploadFolder(value);
    if (method === 'importPlan') return importPlan(value);
    if (method === 'importStart') return importStart(value);
    if (method === 'updatePlan') return updatePlan(value);
    if (method === 'updateStart') return updateStart(value);
    if (method === 'downloadProject') return downloadProject(value);
    if (method === 'projectFileUpload') return single.upload(value);
    if (method === 'projectFileSaveText') return single.saveText(value);
    return invalidRequest();
  }

  function stop() {
    stopped = true;
    held = null;
    single.stop();
    status.stop();
    for (const entry of Object.values(running)) entry?.controller.abort();
  }

  return {
    call, stop,
    reconnected: () => waiters.reconnected(),
    settled: () => Promise.all(Object.values(running).map((entry) => entry?.task)),
    resources: () => ({ transfers: (running.upload ? 1 : 0) + (running.download ? 1 : 0) + (single.busy() ? 1 : 0), timers: 0, waiting: waiters.size() }),
  };
}

module.exports = { createProjectTransfers };
