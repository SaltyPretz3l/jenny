/* Settings > Team, the "Project commands" group (row 145 E1, spec TEAM_DOCKER_CONTROL_SPEC section 3.1): on the owner's
 * page after "Project storage", two switches ("Let Jenny run commands in team projects", "Let project admins download
 * dependencies"), under the first by the host's report a line that says whether commands can really run, and, while
 * they are on and ready, a read-only list of the team's projects with how each uses them.
 *
 * This module wraps the Project files module so the section places both with one call: `hostGroup` answers the files
 * group, the storage group and then this one; `onClick`, `onEscape`, `after` and `reset` serve this group and pass the
 * rest on. `execution` is the host's `{ enabled, allow_dep_prepare, state, reason, projects? }`: `state` is `disabled`,
 * `unavailable`, `preparing`, `ready` or `recovery-required`, `reason` a word. It is read once when the group shows
 * (`executionStatus`), redrawn from the `team_execution_status` events the team store keeps (`snapshot().executions`,
 * which carry no `projects`, so a changed event asks the host again), and replaced by the answer of each call
 * (`executionSet`). No timer, no polling. An unknown state or reason word draws the generic sentence, never the word.
 * Turning commands on asks first; turning off asks nothing, so an on switch is never disabled by a reason (only Force
 * local or a call in flight greys it). The list has no buttons: a project's admin chooses in the project's Settings.
 * Markup through the inventory primitives and the page's builders only; every value is escaped there. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-settings-team-strings'), require('./renderer-settings-team-view'), require('./renderer-settings-team-files'));
    return;
  }
  root.rendererSettingsTeamExecution = factory(root.rendererSettingsTeamStrings, root.rendererSettingsTeamView, root.rendererSettingsTeamFiles);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, view, files) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const CONFIRM = 'exec-on';
  const BUSY = 'exec';
  const GROUP = 'commands';
  const SWITCH = 'teamExec';
  const DEPS_SWITCH = 'teamExecDeps';
  const NO_RETRY = new Set(['platform_unsupported', 'team_host_in_container']); // "Check again" cannot help with these

  // What was read, per team (this page's visit only): the host's last answer, the event signature it was current
  // with, the reads in flight, and the teams already read (a failed read is not repeated on every redraw).
  const answers = new Map();
  const seen = new Map();
  const asking = new Set();
  const tried = new Set();
  let epoch = 0;

  function inv() { return globalThis.inventory || {}; }

  const signature = (e) => (e && typeof e === 'object' ? [e.enabled === true, e.allow_dep_prepare === true, e.state, e.reason || ''].join('|') : '');

  // The team this page serves while its server runs: the hosted team of an owner, else ''.
  function activeTeam(ctx) {
    const host = ctx.data().host;
    const team = ctx.hostedTeam();
    return host && host.state === 'running' && team && team.state === 'online' && team.role === 'owner' ? team.team_id : '';
  }

  // The newest word about a team: a pushed event that changed since the last answer, else that answer, else the event.
  function current(data, teamId) {
    const event = data.executions && data.executions[teamId];
    const answered = answers.get(teamId) || null;
    const fresh = event && typeof event === 'object' && (!answered || signature(event) !== seen.get(teamId));
    if (!fresh) return answered || (event && typeof event === 'object' ? event : null);
    const keep = answered && event.enabled === true && event.state === 'ready' && Array.isArray(answered.projects) ? { projects: answered.projects } : {};
    return { ...event, ...keep };
  }

  // ------------------------------------------------------------ sentences

  function unavailableText(reason) {
    switch (reason) {
      case 'docker_missing':
      case 'docker_unavailable': return jt('settings.team.exec.noDocker', 'Docker is not running on this PC. Install Docker Desktop, start it, then press Check again.');
      case 'platform_unsupported': return jt('settings.team.exec.platform', 'This PC cannot run the command box: its Docker uses a kind of processor the box is not built for. It needs a 64-bit Intel, AMD or ARM computer.');
      case 'team_host_in_container': return jt('settings.team.exec.container', 'This team runs inside a container, which cannot start the command box. Run the team from the Jenny desktop app to use commands.');
      case 'docker_local_daemon_required': return jt('settings.team.exec.remoteDocker', 'Docker on this PC is set to a remote machine. Jenny needs Docker running on this PC.');
      case 'docker_linux_cgroup_v2_required': return jt('settings.team.exec.cgroup', 'This PC’s Docker uses an older resource-limits mode the command box cannot use (it needs cgroup v2).');
      default: return jt('settings.team.exec.unknown', 'Jenny could not start the command box.');
    }
  }

  // The warning under an on switch whose Docker went away (spec 3.1: the Docker-stopped sentence is written out; any
  // other reason says its own sentence after "On, but commands cannot run:").
  function stoppedLine(reason) {
    if (reason === 'docker_missing' || reason === 'docker_unavailable') {
      return jt('settings.team.exec.stopped', 'On, but Docker is not running on this PC. Start Docker, then press Check again. Until then nobody can run commands; chats and file tools keep working.');
    }
    return jt('settings.team.exec.stoppedOther', 'On, but commands cannot run: {reason} Until then nobody can run commands; chats and file tools keep working.', { reason: unavailableText(reason) });
  }

  function projectFact(project) {
    if (project.mode === 'synced') return jt('settings.team.exec.factSynced', 'Synced · commands can change its files');
    if (project.mode !== 'copy') return jt('settings.team.exec.factOff', 'Off');
    if (project.deps === 'ready') return jt('settings.team.exec.factCopyReady', 'Isolated copy · dependencies ready');
    if (project.deps === 'stale') return jt('settings.team.exec.factCopyStale', 'Isolated copy · dependencies out of date');
    return jt('settings.team.exec.factCopy', 'Isolated copy');
  }

  // ------------------------------------------------------------ markup

  // Row 1's state: the switch, a reason in the help's place, the line under the row, and the one button.
  function rowOne(vm, execution, stopped) {
    const out = { on: execution ? execution.enabled === true : false, disabled: false, reason: '', line: null, button: '' };
    if (vm.forceLocal === true) { out.disabled = true; out.reason = words.forceLocalText(); return out; }
    if (stopped) { out.disabled = true; out.reason = jt('settings.team.files.takesEffect', 'Takes effect when you start the server.'); return out; }
    if (!execution) { out.disabled = true; return out; }
    const retry = !NO_RETRY.has(execution.reason);
    if (execution.state === 'unavailable') {
      if (!out.on) { out.disabled = true; out.reason = unavailableText(execution.reason); out.button = retry ? 'check' : ''; return out; }
      out.line = ['warning', stoppedLine(execution.reason)];
      out.button = retry ? 'check' : '';
    } else if (out.on && execution.state === 'preparing') {
      out.disabled = true;
      out.line = ['default', jt('settings.team.exec.preparing', 'Getting the command box ready. The first time can take a few minutes.')];
    } else if (out.on && execution.state === 'ready') {
      out.line = ['success', jt('settings.team.exec.ready', 'On and ready.')];
    } else if (out.on && execution.state === 'recovery-required') {
      out.line = ['warning', jt('settings.team.exec.recovery', 'A command did not shut down cleanly, so nothing else runs yet.')];
      out.button = 'cleanup';
    }
    return out;
  }

  function retryButton(vm, kind) {
    const label = kind === 'cleanup' ? jt('settings.team.exec.cleanup', 'Clean up and check again') : jt('settings.team.exec.check', 'Check again');
    const title = kind === 'cleanup' ? '' : jt('settings.team.exec.checkTitle', 'Look for Docker on this PC again');
    return view.button(vm, 'exec-retry', label, { variant: kind === 'cleanup' ? 'secondary' : 'ghost', busyKey: BUSY, disabled: vm.forceLocal === true, ...(title ? { title } : {}) });
  }

  function projectsList(execution) {
    const projects = execution.projects;
    const using = projects.filter((p) => p && (p.mode === 'copy' || p.mode === 'synced')).length;
    const count = jtn('settings.team.exec.count', projects.length, { n: using, total: projects.length }, '{n} of {total} use commands', '{n} of {total} use commands');
    const rows = projects.map((p) => '<li class="team-set-person"><div class="team-set-person__who"><span class="team-set-person__name" dir="auto">' + escapeHtml(String(p.name || ''))
      + '</span><span class="team-set-person__fact" dir="auto">' + escapeHtml(projectFact(p)) + '</span></div></li>').join('');
    return '<h5 class="team-review__sub">' + escapeHtml(jt('settings.team.exec.projects', 'Projects')) + ' <span class="team-set-count">' + escapeHtml(count) + '</span></h5>'
      + (rows ? '<ul class="team-set-list team-exec-projects">' + rows + '</ul>' : '')
      + '<p class="settings-group-copy">' + escapeHtml(jt('settings.team.exec.projectsNote', 'Each project’s admin chooses this in the project’s Settings. Turning the switch above off stops commands in all of them.')) + '</p>';
  }

  function commandsGroup(vm, data, hosted) {
    if (!hosted) return '';
    const stopped = hosted.stopped === true;
    const teamId = stopped ? (data.host && data.host.team_id) || '' : hosted.team && hosted.team.team_id;
    const execution = teamId ? current(data, teamId) : null;
    const one = rowOne(vm, execution, stopped);
    const busy = vm.isBusy(BUSY);
    const toggle = inv().toggleSwitch({ id: SWITCH, domId: SWITCH, bare: true, labelledBy: SWITCH + 'Title', describedBy: SWITCH + 'Help',
      checked: one.on, disabled: busy || one.disabled, ...(vm.forceLocal === true ? { tooltip: words.forceLocalText() } : {}) });
    let body = inv().settingsField({ id: SWITCH + 'Row', variant: 'row', titleId: SWITCH + 'Title', helpId: SWITCH + 'Help', controlHtml: toggle,
      ...(one.reason ? { reason: one.reason, className: 'settings-field--unavailable' } : {}),
      label: jt('settings.team.exec.label', 'Let Jenny run commands in team projects'),
      help: jt('settings.team.exec.help', 'A person has to allow every command, every time; nothing is ever always allowed. Each project’s admin still turns commands on for their own project.') });
    const retry = one.button ? '<div class="team-set-after">' + retryButton(vm, one.button) + '</div>' : '';
    if (one.line) body += '<div class="team-relay-state">' + inv().statusRow({ tone: one.line[0], message: one.line[1], compact: true }) + retry + '</div>';
    else body += retry;
    const allow = execution ? execution.allow_dep_prepare === true : false;
    let depsReason = '';
    if (vm.forceLocal === true) depsReason = words.forceLocalText();
    else if (stopped) depsReason = jt('settings.team.files.takesEffect', 'Takes effect when you start the server.');
    else if (execution && !one.on) depsReason = jt('settings.team.exec.depsOff', 'Turn on “{label}” to change this.', { label: jt('settings.team.exec.label', 'Let Jenny run commands in team projects') });
    const depsDisabled = busy || vm.forceLocal === true || stopped || !execution || !one.on || execution.state === 'preparing';
    const depsToggle = inv().toggleSwitch({ id: DEPS_SWITCH, domId: DEPS_SWITCH, bare: true, labelledBy: DEPS_SWITCH + 'Title', describedBy: DEPS_SWITCH + 'Help',
      checked: allow, disabled: depsDisabled, ...(vm.forceLocal === true ? { tooltip: words.forceLocalText() } : {}) });
    body += inv().settingsField({ id: DEPS_SWITCH + 'Row', variant: 'row', titleId: DEPS_SWITCH + 'Title', helpId: DEPS_SWITCH + 'Help', controlHtml: depsToggle,
      ...(depsReason ? { reason: depsReason, className: 'settings-field--unavailable' } : {}),
      label: jt('settings.team.exec.depsLabel', 'Let project admins download dependencies'),
      help: jt('settings.team.exec.depsHelp', 'A project’s admin can have this PC download the packages that project lists (npm and Python), so its tests can run. This is the only step that uses the internet. It reads the package lists, never the project’s code, and runs no install scripts.') });
    if (execution && execution.enabled === true && execution.state === 'ready' && Array.isArray(execution.projects)) body += projectsList(execution);
    return view.group(GROUP, jt('settings.team.exec.heading', 'Project commands'), {
      copy: jt('settings.team.exec.copy', 'When a member asks in a project’s conversation, Jenny can run commands there, such as the project’s tests. They run in a locked box on this PC (it needs Docker), with no internet, on a copy of the project’s files.'),
      body: body + view.note(vm.errors[GROUP]) });
  }

  // The files group and the storage group, then this one; a host that reports no file tools (so no files group) draws none of them.
  function hostGroup(vm, data, hosted) {
    const before = files.hostGroup(vm, data, hosted);
    return before ? before + commandsGroup(vm, data, hosted) : '';
  }

  // ------------------------------------------------------------ reads and calls

  // The host's answer is the newest word about the team: keep it, and the event it is current with.
  function remember(ctx, teamId, execution) {
    if (!execution || typeof execution !== 'object') return;
    answers.set(teamId, execution);
    seen.set(teamId, signature(ctx.data().executions && ctx.data().executions[teamId]));
  }

  function read(ctx, teamId) {
    if (asking.has(teamId)) return;
    asking.add(teamId);
    tried.add(teamId);
    const mine = epoch;
    void Promise.resolve(ctx.call('executionStatus', { team_id: teamId })).then((answer) => {
      if (mine !== epoch) return;
      asking.delete(teamId);
      if (answer && answer.ok === true && answer.execution && typeof answer.execution === 'object') {
        remember(ctx, teamId, answer.execution);
        ctx.setNote(GROUP, '');
      } else {
        seen.set(teamId, signature(ctx.data().executions && ctx.data().executions[teamId]));
        ctx.setNote(GROUP, words.errorText((answer && answer.error) || {}));
      }
      ctx.render(true);
    }, () => { if (mine === epoch) asking.delete(teamId); });
  }

  // After every render of the page: the first read of the team, and a read again when an event says something the
  // last answer did not (an event carries no project list).
  function after(ctx) {
    const teamId = activeTeam(ctx);
    if (!teamId || ctx.data().forceLocal === true || (ctx.data().host && ctx.data().host.force_local === true)) return;
    const event = ctx.data().executions && ctx.data().executions[teamId];
    const answered = answers.get(teamId);
    if (!tried.has(teamId)) { read(ctx, teamId); return; }
    if (event && typeof event === 'object' && signature(event) !== seen.get(teamId) && signature(event) !== signature(answered)) read(ctx, teamId);
    // The question is drawn only while the switch can be turned on; when it cannot, the question is dropped.
    const now = current(ctx.data(), teamId);
    if (ctx.confirm() === CONFIRM && (!now || now.enabled === true || now.state === 'unavailable')) ctx.setConfirm('');
  }

  function setExecution(ctx, teamId, payload) {
    const mine = epoch;
    void ctx.run(BUSY, GROUP, () => ctx.call('executionSet', { team_id: teamId, ...payload })).then((answer) => {
      if (mine !== epoch) return;
      if (ctx.confirm() === CONFIRM) ctx.setConfirm('');
      if (answer && answer.execution) remember(ctx, teamId, answer.execution);
      ctx.render(true);
    });
  }

  function modalSpec(vm, data, ctx, m) {
    const fileSpec = files.modalSpec(vm, data, ctx, m);
    if (fileSpec) return fileSpec;
    if (vm.confirm !== CONFIRM) return null;
    const host = data.host;
    const hosted = vm.hosted;
    if (!hosted || !hosted.owner || !vm.online || !host || !host.file_tools) return null;
    const teamId = hosted.team && hosted.team.team_id;
    const execution = teamId ? current(data, teamId) : null;
    const one = rowOne(vm, execution, false);
    if (one.on || one.disabled) return null;
    return {
      key: CONFIRM,
      tone: 'default',
      title: jt('settings.team.exec.onTitle', 'Turn on project commands?'),
      summary: jt('settings.team.exec.confirm', 'Turn on project commands? Jenny will be able to run commands in a locked box on this PC, once a project’s admin turns them on for that project and a person allows each one. The box has no internet and reaches nothing on this PC except a copy of that project’s files.'),
      actions: [m.cancel(), m.action('exec-confirm-on', jt('settings.team.exec.turnOn', 'Turn on'), { variant: 'primary', busyKey: BUSY })],
      initialFocus: 'cancel',
      onAction: (id) => { if (id === 'exec-confirm-on') { setExecution(ctx, teamId, { enabled: true }); return true; } },
      restoreFocus: m.focusAny(['#' + SWITCH, '[data-team-group="' + GROUP + '"] .settings-group-heading']),
    };
  }

  // A click on the page. True when it was one of this group's.
  function onClick(event, ctx) {
    const target = event.target;
    const closest = (selector) => (target && target.closest ? target.closest(selector) : null);
    const teamId = activeTeam(ctx);
    const execution = teamId ? current(ctx.data(), teamId) : null;
    const track = closest('[data-inv-toggle="' + SWITCH + '"]');
    if (track) {
      if (!track.disabled && execution) {
        if (execution.enabled === true) setExecution(ctx, teamId, { enabled: false });
        else ctx.setConfirm(ctx.confirm() === CONFIRM ? '' : CONFIRM);
      }
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      ctx.render(true); // the shared toggle handler flips the switch it was given; the page draws the state
      return true;
    }
    const deps = closest('[data-inv-toggle="' + DEPS_SWITCH + '"]');
    if (deps) {
      if (!deps.disabled && execution && execution.enabled === true) setExecution(ctx, teamId, { allow_dep_prepare: execution.allow_dep_prepare !== true });
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      ctx.render(true);
      return true;
    }
    const action = closest('[data-team-action="exec-confirm-on"], [data-team-action="exec-retry"]');
    if (!action || action.disabled) return false;
    if (!teamId) return true;
    setExecution(ctx, teamId, action.getAttribute('data-team-action') === 'exec-retry' ? { retry: true } : { enabled: true });
    return true;
  }

  function reset() {
    epoch += 1;
    answers.clear();
    seen.clear();
    asking.clear();
    tried.clear();
    files.reset();
  }

  return { hostGroup, modalSpec, onClick: (event, ctx) => onClick(event, ctx) || files.onClick(event, ctx), after, reset };
});
