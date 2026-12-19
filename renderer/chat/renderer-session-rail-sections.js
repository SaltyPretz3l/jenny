/* renderer/chat/renderer-session-rail-sections.js - the Session column's own sections (UMD, lazy).

   Row 206 wave 3 (C19, C21, C22). The builders the model hands a summary to:
   - Environment        the project with the app's host word and a gear to Settings › Projects, the folder (name, then
                        its path muted; a click copies it), the branch, Instructions and Memory with today's values and
                        links, and Run mode inline. Folded, its head reads "{project} · {branch} · {run mode}".
   - Outputs            one row per output the summary sends; a row opens it in the detail pane.
   - Changes            one row: the working tree's +/− counts and a Review split button (its menu items are here too).
   - Background tasks   the running rows (the Runs list's, or the summary's while that list has no answer), each led by
                        a type icon, with a clock only where the row carries a start time and Stop only where a stop
                        exists, then "{count} finished" when the Runs page lists finished work.
   Pure apart from the menu items' actions; no DOM. It loads with the Chat workbench (the lazy chatWorkbench script
   list); the startup model looks it up at call time and draws none of these sections while it is absent. Words and
   shared rules come from the model so both read one vocabulary. Copy goes through jt('sessionRail.*' | 'chat.sessionRail.*'). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-session-rail-model'));
    return;
  }
  root.rendererSessionRailSections = factory(root.rendererSessionRailModel);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (model) {
  'use strict';

  const MAX_RUNNING_ROWS = 8;
  const RUN_KINDS = Object.freeze(['server', 'command', 'helper', 'linked', 'test', 'live']);
  const GONE = Object.freeze(['missing', 'error', 'unavailable']); // an output's availability when its file is gone
  const OUTPUT_ICON = Object.freeze({ image: 'image', script: 'code' });
  const SEP = ' · ';

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const baseName = (path) => text(path).split(/[\\/]+/).filter(Boolean).pop() || '';
  const shown = (wrapper) => (['available', 'stale'].includes(text(wrapper?.state)) && isObject(wrapper.data) ? wrapper.data : null);

  /* A section the summary does not wrap in checking or unavailable words: drawn only when it has something to show. */
  function sectionOf(key, jt, { valueText, rows, stale = false, ...rest }) {
    const staleWord = jt('chat.sessionRail.state.stale', 'stale');
    return { key, title: model.sectionTitle(key, jt), state: stale ? 'stale' : 'available', stateWord: '', parts: null, dot: null, defaultOpen: true,
      valueText: stale ? [valueText, staleWord].filter(Boolean).join(SEP) : valueText, rows, stale, ...rest };
  }

  /* ── Environment (C19) ───────────────────────────────────────────────── */

  const EXECUTION_TITLE = (value, jt) => {
    const token = text(value).toLowerCase();
    if (token === 'local') return jt('sessionRail.hub.localTitle', 'This chat runs on this computer.');
    if (token === 'sandbox') return jt('sessionRail.hub.sandboxTitle', 'Commands in this chat run in a sandbox.');
    if (token === 'hosted') return jt('sessionRail.hub.hostedTitle', 'This chat runs on a hosted server.');
    return '';
  };

  /* Why a hub control is off, or '': a hosted chat first, then a seam that is not there, then a busy chat. */
  function offReason(hosted, present, missing, busy) {
    return hosted ? missing.hosted : (!present ? missing.seam : (busy || ''));
  }

  /* `extra`: { fullAuto, hub }. */
  function buildEnvironment(data, jt, extra) {
    const hub = isObject(extra.hub) ? extra.hub : {};
    const seams = isObject(hub.seams) ? hub.seams : {};
    const hosted = text(data.execution_environment).toLowerCase() === 'hosted';
    const hostedOff = jt('sessionRail.hub.hostedOff', 'Not available on a hosted chat.');
    const projectName = text(data.project_name) || jt('chat.sessionRail.environment.noProject', 'No project');
    const moveOff = offReason(hosted, seams.move === true, { hosted: hostedOff, seam: jt('sessionRail.hub.moveMissing', 'Moving chats is not available here.') },
      hub.streaming === true ? jt('workspace.rootNudge.waitIdle', 'Wait for this chat to finish first.') : '');
    const modeOff = offReason(hosted, seams.runMode === true, { hosted: hostedOff, seam: jt('sessionRail.hub.runModeMissing', 'Changing the run mode is not available here.') }, '');
    const token = (text(hub.runMode) || text(data.run_mode)).toLowerCase();
    const fullAuto = extra.fullAuto === true || token === 'full_auto';
    const settings = seams.settings === true;
    const rows = [{
      kind: 'project', key: 'project', icon: 'project', text: projectName, host: model.executionLabel(data.execution_environment, jt), hostTitle: EXECUTION_TITLE(data.execution_environment, jt),
      disabled: Boolean(moveOff), reason: moveOff, title: moveOff || jt('sessionRail.hub.moveTitle', 'Move this chat to another project'),
      ariaLabel: `${jt('sessionRail.hub.project', 'Project')}: ${projectName}`, gearLabel: jt('sessionRail.projectSettings', 'Project settings'),
      gearOff: settings ? '' : jt('sessionRail.settingsMissing', 'Settings is not available here.'),
    }];
    const displayPath = text(data.display_path);
    const worktreeMissing = text(data.worktree_status).toLowerCase() === 'missing';
    const missingFolder = text(data.worktree_folder_name);
    if (displayPath) {
      rows.push({ kind: 'folder', key: 'path', icon: 'folder', name: baseName(displayPath) || displayPath, text: displayPath, title: displayPath, copyPath: displayPath });
    } else if (worktreeMissing && missingFolder) {
      rows.push({
        kind: 'folder', key: 'path', icon: 'folder', name: missingFolder,
        text: jt('sessionRail.worktree.missingFolder', 'missing'), missing: true,
        title: jt('sessionRail.worktree.missingFolderTitle', 'Worktree folder is no longer on disk'),
      });
    }
    const branch = text(data.branch);
    const detached = data.detached === true;
    const head = text(data.head);
    const worktreeId = text(data.worktree_id);
    const hasBranchRow = Boolean(branch || detached || worktreeMissing || (worktreeId && displayPath));
    let branchLabel = '';
    if (hasBranchRow) {
      const sandbox = text(data.execution_environment).toLowerCase() === 'sandbox';
      const switchOff = hosted ? hostedOff
        : (sandbox ? jt('sessionRail.worktree.sandboxOff', 'Not available in sandbox mode.')
          : (seams.worktreeSwitch !== true ? jt('sessionRail.worktree.seamMissing', 'Switching worktrees is not available here.')
            : (hub.streaming === true ? jt('workspace.rootNudge.waitIdle', 'Wait for this chat to finish first.') : '')));
      branchLabel = worktreeMissing ? jt('sessionRail.worktree.missing', 'Worktree missing')
        : (branch || (detached
          ? (head ? jt('sessionRail.worktree.detachedHead', 'HEAD ({sha})', { sha: head.slice(0, 7) }) : jt('sessionRail.worktree.detached', 'Detached HEAD'))
          : (data.git_checking === true ? jt('chat.sessionRail.state.checking', 'Checking…') : jt('sessionRail.worktree.unnamed', 'Worktree'))));
      const tag = worktreeMissing ? jt('sessionRail.worktree.switch', 'Switch')
        : (worktreeId ? jt('chat.sessionRail.environment.worktree', 'worktree') : '');
      rows.push({
        kind: 'branch', key: 'branch', icon: worktreeMissing ? '' : 'branch',
        ...(worktreeMissing ? { dot: { tone: 'warn', pulse: false } } : {}),
        text: branchLabel, meta: tag, tag, missing: worktreeMissing,
        disabled: Boolean(switchOff), reason: switchOff,
        showNote: Boolean(switchOff && (hosted || sandbox || (seams.worktreeSwitch === true && hub.streaming === true))),
        title: switchOff || (worktreeMissing
          ? jt('sessionRail.worktree.missingTitle', 'Worktree folder was removed. Click to return to main or pick another worktree.')
          : jt('sessionRail.worktree.switchTitle', "Switch this chat's Git worktree")),
        ariaLabel: worktreeMissing
          ? jt('sessionRail.worktree.missingAria', 'Worktree missing, switch worktree')
          : `${jt('sessionRail.worktree.branchLabel', 'Branch')}: ${branchLabel}${tag ? `, ${tag}` : ''}`,
      });
    }
    /* Row 211 Wave B (D5 A): one row for the dialog that holds both. Its value is the two counts the dialog lists
       ("3 · 5", or "3 · Off" while Memory is off for the chat; one side alone while the other is not known); the
       tooltip names them. It opens the dialog on Instructions (Settings › Context when the dialog cannot open). */
    const counts = isObject(hub.counts) ? hub.counts : {};
    const sources = Number.isInteger(counts.instructions) ? String(counts.instructions) : '';
    const memories = hub.memory === false ? jt('sessionRail.memoryOff', 'Off') : (Number.isInteger(counts.memory) ? String(counts.memory) : '');
    const contextTitle = [
      sources ? jt('sessionRail.contextTitle.instructions', 'Instruction sources: {count}', { count: sources }) : '',
      hub.memory === false ? jt('sessionRail.contextTitle.memoryOff', 'Memory is off for this chat') : (memories ? jt('sessionRail.contextTitle.memories', 'Memories: {count}', { count: memories }) : ''),
    ].filter(Boolean).join(SEP);
    rows.push({ kind: 'link', key: 'context', icon: 'doc', text: jt('sessionRail.context', 'Instructions and memory'), title: contextTitle,
      meta: [sources, memories].filter(Boolean).join(SEP), ...(settings ? { openSettings: 'context' } : {}), ...(seams.dialogs === true ? { openDialog: 'instructions' } : {}) });
    rows.push({ kind: 'runmode', key: 'runmode', label: jt('composer.runMode.title', 'Run mode'), fullAuto, value: fullAuto ? '' : token, disabled: Boolean(modeOff), reason: modeOff,
      pillText: model.runModeLabel('full_auto', jt, true), turnOffLabel: jt('sessionRail.hub.turnOff', 'Turn off'),
      options: ['ask', 'auto', 'plan'].concat(token === 'propose' ? ['propose'] : []).map((mode) => ({ value: mode, label: model.runModeLabel(mode, jt, false) })) }); // Propose joins only while the chat is in it
    const folded = worktreeMissing
      ? jt('sessionRail.worktree.missing', 'Worktree missing')
      : (worktreeId && branchLabel
        ? [text(data.project_name), branchLabel].filter(Boolean).join(SEP)
        : [text(data.project_name), branchLabel, model.runModeLabel(fullAuto ? 'full_auto' : token, jt, fullAuto)].filter(Boolean).join(SEP));
    return {
      valueText: '', foldedValue: folded, parts: null, dot: null, rows, defaultOpen: true,
      ...(worktreeMissing ? { foldedDot: { tone: 'warn', pulse: false }, foldedMissing: true } : {}),
      ...(!worktreeMissing && worktreeId && branchLabel ? { foldedTag: jt('chat.sessionRail.environment.worktree', 'worktree') } : {}),
    };
  }

  /* ── Outputs and Changes (C21) ───────────────────────────────────────── */

  // The renderer names no summary artifact kind (document, script, image), so the token is title-cased.
  const kindWord = (kind) => { const token = text(kind).toLowerCase(); return token ? token.charAt(0).toUpperCase() + token.slice(1) : ''; };

  function buildOutputs(wrapper, jt) {
    const data = shown(wrapper);
    const items = (data && Array.isArray(data.items) ? data.items : []).filter((item) => isObject(item) && text(item.artifact_id));
    if (!items.length) return null;
    const gone = jt('sessionRail.outputGone', 'This output is no longer available.');
    const rows = items.map((item) => {
      const id = text(item.artifact_id);
      const name = text(item.display_name) || id;
      const off = GONE.includes(text(item.availability).toLowerCase());
      return { kind: 'action', key: `output:${id}`, icon: OUTPUT_ICON[text(item.kind).toLowerCase()] || 'doc', text: name, meta: kindWord(item.kind), title: off ? gone : name,
        surface: 'outputs', resourceRef: id, disabled: off };
    });
    return sectionOf('outputs', jt, { valueText: String(Math.max(count(data.total_count) || 0, rows.length)), rows, stale: text(wrapper.state) === 'stale' });
  }

  function buildChanges(wrapper, jt) {
    const data = shown(wrapper);
    const [files, additions, deletions] = data ? [count(data.file_count), count(data.additions), count(data.deletions)] : [];
    if (!(files > 0 || additions > 0 || deletions > 0)) return null;
    const stale = text(wrapper.state) === 'stale';
    const row = { kind: 'changes', key: 'changes', title: model.sectionTitle('changes', jt), additions: `+${additions || 0}`, deletions: `−${deletions || 0}`,
      staleWord: stale ? jt('chat.sessionRail.state.stale', 'stale') : '', surface: 'changes', reviewLabel: jt('sessionRail.review', 'Review'),
      menuLabel: jt('sessionRail.reviewMore', 'More review actions') };
    return sectionOf('changes', jt, { valueText: '', rows: [row], stale, flat: true }); // one row, no fold
  }

  /* The Review menu, in the spec's words: Review (the working tree, the scope the count describes), Open in Git, and
     Undo… (the "This chat" page, where Undo lives). Nothing here stages, commits or discards. */
  function changesMenuItems({ detail, ownerSessionId, pane, opener, jt }) {
    if (!detail || typeof detail.open !== 'function') return [];
    const open = (scope) => detail.open({ surface: 'changes', ...(scope ? { scope } : {}), ownerSessionId, opener, pane });
    return [
      { label: jt('sessionRail.review', 'Review'), action: () => open('') },
      { label: jt('sessionRail.openInGit', 'Open in Git'), disabled: typeof detail.openInGit !== 'function', action: () => detail.openInGit() },
      { label: jt('sessionRail.undoChatEdits', 'Undo…'), action: () => open('this_chat') },
    ];
  }

  /* ── Background tasks (C22) ──────────────────────────────────────────── */

  function toMs(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /* The injected rows, normalised: { id, kind, label, detail, startedAt, canStop }, plus the optional
     sessionId (a linked chat), progressPercent and progressMarks (a test run's progress). */
  function normalizeRuns(list) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const id = isObject(raw) ? text(raw.id) : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id, kind: RUN_KINDS.includes(raw.kind) ? raw.kind : 'helper', label: text(raw.label), detail: text(raw.detail),
        startedAt: toMs(raw.startedAt), canStop: raw.canStop === true, stopping: raw.stopping === true, sessionId: text(raw.sessionId),
        progressPercent: Number.isFinite(raw.progressPercent) ? raw.progressPercent : null,
        progressMarks: Array.isArray(raw.progressMarks) ? raw.progressMarks.filter(Number.isFinite) : [],
      });
    }
    return out;
  }

  /* With no getRunningRows wired: the summary's running items in the same shape. This is the only place the
     summary's task items are read for this section. */
  function summaryRuns(wrapper, jt) {
    const items = ['available', 'stale'].includes(text(wrapper?.state)) && Array.isArray(wrapper.data?.items) ? wrapper.data.items.filter(isObject) : [];
    const servers = [];
    const others = [];
    items.forEach((item, index) => {
      if (model.taskPhase(item.state) !== 'running') return;
      const source = text(item.source_kind);
      const opId = text(item.operation_id) || `row-${index}`;
      const stopping = text(item.state) === 'killing' && !item.stop_retryable;
      if (source === 'background_job') {
        const jobId = text(item.job_id);
        const command = text(item.command) || jt('chat.backgroundJobs.backgroundJob', 'background job');
        const serving = Boolean(text(item.serving_url));
        const entry = {
          id: `job:${jobId}`, kind: serving ? 'server' : 'command', label: command, detail: serving ? model.bareAddress(item.serving_url) : '',
          startedAt: serving ? (Number(item.serving_since_ms) || Number(item.started_at_ms) || 0) : (Number(item.started_at_ms) || 0),
          canStop: Boolean(jobId), stopping, progressPercent: item.progress_percent, progressMarks: item.progress_marks,
        };
        (serving ? servers : others).push(entry);
      } else if (source === 'linked_chat_turn') {
        const child = text(item.session_id);
        others.push({ id: child ? `chat:${child}` : `task:${opId}`, kind: 'linked', label: text(item.title) || model.taskSourceLabel(source, jt), detail: '', sessionId: child, startedAt: toMs(item.started_at) });
      } else if (source === 'live_run') {
        const project = text(item.project_id);
        const detail = model.liveStateWord(text(item.run_state), Number.isInteger(item.exit_code) ? item.exit_code : null, 'running', jt);
        others.push({ id: project ? `live:${project}` : `task:${opId}`, kind: 'live', label: text(item.title) || model.taskSourceLabel(source, jt), detail, startedAt: toMs(item.started_at) });
      } else {
        others.push({ id: `task:${opId}`, kind: source === 'workspace_test' ? 'test' : 'helper', label: model.taskSourceLabel(source, jt), detail: '', startedAt: toMs(item.started_at) });
      }
    });
    servers.sort((a, b) => a.startedAt - b.startedAt);
    return normalizeRuns([...servers, ...others]);
  }

  /* The chat's open browser page: a server-like row that closes itself (the only run the Runs list does not hold). */
  function browserRow(browser, jt) {
    const page = isObject(browser) && browser.open === true ? text(browser.url) : '';
    if (!page) return null;
    const name = text(browser.title) || model.bareAddress(page);
    return { kind: 'server', key: 'server:browser', serverKind: 'browser', icon: 'browser', text: name, meta: jt('chat.sessionRail.servers.browser', 'Browser'),
      title: `${name} (${page})`, surface: 'browser', resourceRef: '', stopLabel: jt('chat.sessionRail.servers.close', 'Close'),
      stopAria: jt('chat.sessionRail.servers.closeAria', 'Close the browser: {title}', { title: name }) };
  }

  /* One running row. A clock only from the row's own start time (startedAtMs 0 draws none); Stop for a command and a
     server (the job stop) and for a linked chat the Runs list holds (`chatStop`); none for a helper, a test or a Live program. */
  function runRow(entry, jt, chatStop) {
    // A job, a chat or a Live tab program names its own task in the panel; any other run opens the list.
    const base = { key: `run:${entry.id}`, runId: entry.id, icon: entry.kind, startedAtMs: entry.startedAt, surface: 'background_tasks', resourceRef: /^(job|chat|live):/.test(entry.id) ? entry.id : '' };
    const stopAria = (label) => jt('sessionRail.stopRun', 'Stop {label}', { label });
    const jobId = entry.id.startsWith('job:') ? entry.id.slice(4) : '';
    const stoppable = entry.canStop && Boolean(jobId);
    const stop = {
      jobId, canStop: stoppable, stopping: entry.stopping, stopLabel: jt('chat.backgroundJobs.stop', 'Stop'),
      stopTitle: stoppable ? jt('chat.backgroundJobs.stopTitle', 'Stop this background job') : jt('sessionRail.cannotStop', 'This run cannot be stopped from here.'),
    };
    if (entry.kind === 'server') {
      const address = entry.detail || entry.label;
      const label = entry.label || address;
      return { ...base, ...stop, kind: 'server', serverKind: 'run', text: address, addr: true, metaPrefix: jt('sessionRail.serverUp', 'Up'),
        title: label === address ? address : jt('chat.sessionRail.servers.jobTitle', '{command} on {address}', { command: label, address }), stopAria: stopAria(address) };
    }
    if (entry.kind === 'command') {
      const label = entry.label || jt('chat.backgroundJobs.backgroundJob', 'background job');
      return { ...base, ...stop, kind: 'job', text: label, title: label, progressPercent: entry.progressPercent, progressMarks: entry.progressMarks, stopAria: stopAria(label) };
    }
    const label = entry.label || model.taskSourceLabel(entry.kind === 'linked' ? 'linked_chat_turn' : '', jt);
    const word = entry.kind === 'live' ? entry.detail : ''; // the Live tab's program says its state (Building, Stopping)
    const stopsHere = chatStop && entry.kind === 'linked' && entry.id.startsWith('chat:');
    return { ...base, kind: 'task', text: label, meta: word, title: word ? `${label} (${word})` : label,
      ...(entry.kind === 'linked' && entry.sessionId ? { sessionRef: entry.sessionId } : {}),
      ...(stopsHere ? { runStop: true, stopLabel: jt('chat.backgroundJobs.stop', 'Stop'), stopAria: stopAria(label), stopTitle: stopAria(label) } : {}) };
  }

  /* Present while something runs or the Runs page lists finished work. The head counts the running rows. `fromList`:
     the rows are the Runs list's own, so its stop can reach a linked chat (the summary's stand-in rows get no Stop). */
  function buildBackgroundTasks(entries, browser, jt, finishedCount, hub, fromList) {
    const chatStop = fromList === true && isObject(hub?.seams) && hub.seams.stopRun === true;
    const page = browserRow(browser, jt);
    const running = entries.length + (page ? 1 : 0);
    const finished = count(finishedCount) || 0;
    if (!running && !finished) return null;
    const rows = [...(page ? [page] : []), ...entries.slice(0, MAX_RUNNING_ROWS).map((entry) => runRow(entry, jt, chatStop))];
    if (finished) {
      rows.push({ kind: 'action', key: 'finished', icon: '', surface: 'background_tasks', resourceRef: '', allRuns: true, chevron: true, meta: '', title: '',
        text: jt('chat.sessionRail.tasks.finished', '{count} finished', { count: finished }) });
    }
    return sectionOf('running_now', jt, { valueText: String(running), rows, runningCount: running, dot: running ? model.taskDot('running') : null });
  }

  return { buildEnvironment, buildOutputs, buildChanges, changesMenuItems, normalizeRuns, summaryRuns, buildBackgroundTasks };
});
