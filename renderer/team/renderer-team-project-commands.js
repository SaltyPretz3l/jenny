/* Team tab: a project page's "Commands" section (row 145 Phase E1/E2, C4; TEAM_DOCKER_CONTROL_SPEC 3.2, D2 A).
 *
 * One fact line and two Settings rows for the project's admins. "Commands Jenny runs": a three-way segmented control (Off, Isolated copy,
 * Synced) whose help line says what the saved choice means. Choosing Synced asks first (it widens what a command may change); Off and
 * Isolated copy never ask. "Dependencies": a button that has the team's host download the packages the project lists, and, under it, one
 * status line that says what the host reports (`settings.deps`): running, ready, out of date or failed.
 *
 * Both rows are fields of the project's settings document (`execution_mode`, `deps`, `rev`), read through the page's reader and written with
 * `projectExecutionSet` (with `expected_rev`, as Review saves) and `projectEnvPrepare`. What the host can do comes from `executionStatus` (read
 * once when the section is made and after each call of its own) and from the team store's `team_execution_status` push (`executions[team]`).
 * A control that cannot be used is greyed (row class `settings-field--unavailable`) with its reason in the help's place, never hidden; the
 * first reason that applies is: not an admin, the host's switch is off, the host is not ready, and, for Dependencies only, commands are off in
 * this project, the owner's download switch is off. Narrowing is never blocked: Off stays selectable for an admin while the host is off.
 * A refusal is decided on the host; this part only says its reason word in a sentence (an unknown word reads as the page's generic one).
 *
 * The open Synced confirm is this part's own state, so a page redraw (it redraws on every push) keeps it; the focus goes to its Cancel when
 * it opens and back to the control when it closes. Nothing here polls: the running download is redrawn on the project's `settings_changed`
 * push (`refresh()`) and after this part's own calls.
 *
 * `createCommands({ teamId, projectId, call, reader, isAdmin(), projectName(), nameOf(memberId), errorText(error), onChange(), hostFeed })`
 * -> { rows(), onClick(event), onKeydown(event), refresh(), dispose() }; the handlers answer true when the event was this part's.
 * `hostFeed`: { read() -> the pushed status or null, listen(fn) -> unsubscribe } (default: the team store's `executions`). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-project-data'));
    return;
  }
  root.rendererTeamProjectCommands = factory(root.rendererTeamProjectColumn, root.rendererTeamProjectData);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, dataModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);

  const MODES = Object.freeze(['off', 'copy', 'synced']);
  const HOST_STATES = Object.freeze(['disabled', 'unavailable', 'preparing', 'ready', 'recovery-required']);
  const DEP_STATES = Object.freeze(['none', 'running', 'ready', 'stale', 'failed']);
  const ID = Object.freeze({ help: 'teamProjectCommandsHelp', depsHelp: 'teamProjectDepsHelp' });
  const MODE_SELECTOR = '[data-commands-mode] .inv-segmented-option';

  function inv() { return globalThis.inventory || {}; }
  // An inventory primitive (a Node test that builds its own inventory reaches the module directly).
  function prim(name, file) { return inv()[name] || (typeof require === 'function' ? require('../inventory/' + file) : null); }
  const tag = () => (globalThis.jennyI18n && globalThis.jennyI18n.tag && globalThis.jennyI18n.tag()) || undefined;

  const modeWord = (mode) => (mode === 'copy' ? jt('team.projects.commands.copy', 'Isolated copy') : mode === 'synced' ? jt('team.projects.commands.synced', 'Synced') : jt('team.projects.commands.off', 'Off'));
  const modeHelp = (mode) => {
    if (mode === 'copy') return jt('team.projects.commands.copyHelp', 'Isolated copy: commands work on a throwaway copy of the project. Nothing they change is kept.');
    if (mode === 'synced') return jt('team.projects.commands.syncedHelp', 'Synced: commands can change this project’s files. Each changed file can be undone from Changes, and protected paths are never changed.');
    return jt('team.projects.commands.offHelp', 'Off: Jenny cannot run commands in this project.');
  };
  const hostOff = () => jt('team.projects.commands.hostOff', 'The team’s owner has not turned on commands on the host (Settings › Team › Project commands).');
  const hostDown = () => jt('team.projects.commands.hostDown', 'Docker is not running on the team’s host, so commands are paused. The team’s owner can start it in Settings › Team on the host PC.');
  const hostPreparing = () => jt('team.projects.commands.hostPreparing', 'The team’s host is getting the command box ready. This can take a few minutes the first time.');
  const hostUnknown = () => jt('team.projects.commands.hostUnknown', 'Jenny could not check whether commands are available on the team’s host.');
  const depsOff = () => jt('team.projects.commands.depsOff', 'The team’s owner has not allowed downloading dependencies on the host (Settings › Team › Project commands).');
  // The host's own reason words a call can be refused with, in sentences; null for any other word (the page's generic sentence says it).
  function refusalText(reason) {
    switch (reason) {
      case 'team_execution_off': return hostOff();
      case 'team_execution_unavailable': return hostDown();
      case 'team_dep_prepare_off': return depsOff();
      case 'team_dep_busy': return jt('team.projects.commands.depBusy', 'Another download is running on the host. Try again when it has finished.');
      case 'team_dep_no_manifests': return jt('team.projects.commands.depNoManifests', 'This project has no package-lock.json or requirements.txt in its top folder or one folder below it, so there is nothing to download.');
      case 'team_dep_manifest_ambiguous': return jt('team.projects.commands.depManifestAmbiguous', 'More than one folder in this project has package files. Keep one, or move its package files to the project’s top folder.');
      case 'team_dep_manifest_invalid': return jt('team.projects.commands.depManifestInvalid', 'One of this project’s package lists is not a plain file, so it was not read.');
      case 'team_dep_manifests_too_large': return jt('team.projects.commands.depManifestsTooLarge', 'This project’s package lists are larger than 2 MB together.');
      default: return null;
    }
  }
  function failedWhy(reason) {
    switch (reason) {
      case 'team_dep_npm_failed': return jt('team.projects.commands.failNpm', 'the npm packages could not be installed.');
      case 'team_dep_pip_failed': return jt('team.projects.commands.failPip', 'a Python package has no ready-built version for the host, or could not be downloaded.');
      case 'team_dep_timeout': return jt('team.projects.commands.failTimeout', 'it took longer than 5 minutes.');
      case 'team_dep_too_large': return jt('team.projects.commands.failTooLarge', 'the packages are larger than 2 GB together.');
      case 'team_dep_interrupted': return jt('team.projects.commands.failInterrupted', 'the host restarted while it was running.');
      default: return jt('team.projects.commands.failOther', 'something went wrong on the host.');
    }
  }

  // A short date ("Dec 10", with the year when it is not this one) and a short time for today ("today at 2:14 PM").
  function dateText(ms) {
    if (!Number.isFinite(ms)) return jt('team.projects.commands.earlier', 'earlier');
    const d = new Date(ms);
    return d.toLocaleDateString(tag(), d.getFullYear() === new Date().getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
  }
  function whenText(ms) {
    if (Number.isFinite(ms) && new Date(ms).toDateString() === new Date().toDateString()) {
      return jt('team.projects.commands.today', 'today at {time}', { time: new Date(ms).toLocaleTimeString(tag(), { hour: 'numeric', minute: '2-digit' }) });
    }
    return dateText(ms);
  }

  // The team store's push of this team's command status (`executions`), as the conversation's model picker reads `pools`.
  function storeFeed(teamId) {
    let holder = globalThis.rendererTeamStore;
    if (!holder && typeof require === 'function') { try { holder = require('./renderer-team-store'); } catch (_error) { holder = null; } }
    const store = holder && typeof holder.getTeamStore === 'function' ? holder.getTeamStore() : null;
    if (!store) return null;
    return { read: () => { const all = store.snapshot().executions; return all && Object.hasOwn(all, teamId) ? all[teamId] : null; }, listen: (fn) => store.subscribe(fn) };
  }
  // The host's status as the part uses it, or null when it is not a status (unknown: nothing is claimed about the host).
  const shapeHost = (e) => (e && typeof e === 'object' && typeof e.enabled === 'boolean' && HOST_STATES.includes(e.state)
    ? { enabled: e.enabled, allow: e.allow_dep_prepare === true, state: e.state } : null);

  function createCommands({ teamId, projectId, call, reader, isAdmin, projectName, nameOf, errorText, onChange, hostFeed }) {
    const ids = { team_id: teamId, project_id: projectId };
    const own = !reader;
    const rd = reader || dataModule.createReader({ call });
    const feed = hostFeed === undefined ? storeFeed(teamId) : hostFeed;
    let data = null; // { rev, mode, deps } from the last good answer
    let host = null; // the host's status, or null while unread or when it could not be read
    let hostKey = '';
    let hostKnown = false; // the first answer always draws, even when it says no host status
    let error = '';
    let note = ''; // the last refusal, shown in the line it came from
    let noteAt = '';
    let confirming = false;
    let busy = false;
    let reading = null;
    let again = false;
    let hostReading = null;
    let disposed = false;
    let modalSig = '';
    let inNotify = false;

    const said = (answer) => {
      const error2 = answer && answer.error ? answer.error : { reason: 'team_unavailable' };
      return refusalText(error2.reason) || errorText(error2);
    };
    function take(answer) {
      const s = answer && answer.ok ? answer.settings : null;
      if (!s || !Number.isSafeInteger(s.rev)) return false;
      const d = s.deps && typeof s.deps === 'object' ? s.deps : {};
      data = { rev: s.rev, mode: MODES.includes(s.execution_mode) ? s.execution_mode : 'off',
        deps: { state: DEP_STATES.includes(d.state) ? d.state : 'none', at: Number.isFinite(d.prepared_at) ? d.prepared_at : null, by: typeof d.prepared_by === 'string' ? d.prepared_by : '', reason: typeof d.reason === 'string' ? d.reason : '' } };
      return true;
    }
    function read() {
      if (disposed) return null;
      if (reading) { again = true; return reading; }
      reading = rd.read('settings', ids).then((answer) => {
        reading = null;
        if (disposed) return;
        if (take(answer)) error = ''; else error = said(answer);
        if (again) { again = false; void read(); }
        notify();
      });
      return reading;
    }
    function setHost(next) {
      const key = JSON.stringify(next);
      if (key === hostKey) return false;
      hostKey = key;
      hostKnown = true;
      host = next;
      return true;
    }
    function readHost() {
      if (disposed) return null;
      if (hostReading) return hostReading;
      hostReading = Promise.resolve(call('executionStatus', { team_id: teamId })).catch(() => null).then((answer) => {
        hostReading = null;
        if (disposed) return;
        if (setHost(answer && answer.ok === true ? shapeHost(answer.execution) : null) || !hostKnown) notify();
        hostKnown = true;
      });
      return hostReading;
    }
    function hear() {
      const next = shapeHost(feed && feed.read());
      if (!disposed && next && setHost(next)) notify();
    }

    // ---------------------------------------------------------------- what greys what

    // The first reason outside this row that applies (precedence: role, host switch, host state), as a sentence; '' when none.
    function outside() {
      if (!isAdmin()) return jt('team.projects.commands.onlyAdmins', 'Only {project}’s admins can change these.', { project: column.clean(projectName()) });
      return hostReason();
    }
    // Why no command runs on this team whatever this project says; '' when they can.
    function hostReason() {
      if (!host) return hostUnknown();
      if (!host.enabled) return hostOff();
      if (host.state === 'preparing') return hostPreparing();
      return host.state === 'ready' ? '' : hostDown();
    }
    function depsReason(base) {
      if (base) return base;
      if (data.mode === 'off') return jt('team.projects.commands.modeOff', 'Turn on commands in this project to prepare its dependencies.');
      return host.allow ? '' : depsOff();
    }
    const mayChange = () => Boolean(data) && isAdmin() && !busy;
    const widen = () => mayChange() && !outside();

    // ---------------------------------------------------------------- markup

    const notesOf = (line) => [error, noteAt === line ? note : ''].filter(Boolean).map((text) => '<p class="team-set-note" role="status">' + escapeHtml(text) + '</p>').join('');
    const line = (tone, message) => '<div class="team-relay-state">' + prim('statusRow', 'status-row')({ tone, message, compact: true }) + '</div>';

    function depsLine(d) {
      const who = (nameOf && d.by && nameOf(d.by)) || jt('team.projects.commands.aMember', 'a member');
      switch (d.state) {
        case 'running': return line('default', jt('team.projects.commands.running', 'Downloading the packages this project lists. This can take up to 5 minutes; you can leave this page.'));
        case 'ready': return line('success', jt('team.projects.commands.ready', 'Ready. Prepared {when} by {name}, and it matches the project’s current package lists.', { when: whenText(d.at), name: who }));
        case 'stale': return line('warning', jt('team.projects.commands.stale', 'The package lists changed after {name} prepared them on {date}. Prepare again so commands use the new packages.', { name: who, date: dateText(d.at) }));
        case 'failed': {
          const why = failedWhy(d.reason);
          return line('warning', d.at === null ? jt('team.projects.commands.failed', 'Could not prepare: {reason} Prepare again to use dependencies.', { reason: why })
            : jt('team.projects.commands.failedKept', 'Could not prepare: {reason} Nothing was changed, and the set prepared on {date} is still in use.', { reason: why, date: dateText(d.at) }));
        }
        default: return '';
      }
    }

    function modeNow(base) {
      const reason = host || isAdmin() ? hostReason() : ''; // someone else's page may not know the host yet
      if (host && !host.enabled) return jt('team.projects.commands.nowHostOff', 'Off on the host'); // the long reason is in the opened row
      const why = reason ? ' ' + reason : '';
      if (data.mode === 'off') return jt('team.projects.commands.nowOff', 'Off.') + why;
      if (why) return jt('team.projects.commands.nowPaused', 'Paused.') + why;
      return data.mode === 'copy' ? jt('team.projects.commands.nowCopy', 'On, on a throwaway copy of the project') : jt('team.projects.commands.nowSynced', 'On, and they can change this project’s files');
    }
    function depsNow(d) {
      if (data.mode === 'off') return jt('team.projects.commands.nowDepsOff', 'Needs commands to be on');
      switch (d.state) {
        case 'running': return jt('team.projects.commands.nowDepsRunning', 'Downloading…');
        case 'ready': return jt('team.projects.commands.nowDepsReady', 'Ready, downloaded {when}', { when: whenText(d.at) });
        case 'stale': return jt('team.projects.commands.nowDepsStale', 'Out of date: the package lists changed');
        case 'failed': return jt('team.projects.commands.nowDepsFailed', 'The last download failed');
        default: return jt('team.projects.commands.nowDepsNone', 'Not downloaded');
      }
    }

    // The page's two lines.
    function rows() {
      prune();
      if (!inNotify && modal.isOpen() && !confirming) Promise.resolve().then(() => { if (!disposed) syncModal(); });
      if (!data) return error ? { commands: { now: error } } : {};
      const quiet = (text) => '<h4 class="team-sec-quiet">' + escapeHtml(text) + '</h4>';
      const settingsRow = prim('settingsField', 'settings-field');
      const segmentedControl = prim('segmentedControl', 'segmented-control');
      const base = outside();
      const off = !mayChange();
      const label = jt('team.projects.commands.label', 'Commands Jenny runs');
      const segmented = segmentedControl({ ariaLabel: label, value: data.mode, disabled: !isAdmin(), dataset: { 'commands-mode': 'true' }, describedBy: ID.help,
        options: MODES.map((mode) => ({ value: mode, label: modeWord(mode), tooltip: base || modeHelp(mode), disabled: off || (mode !== 'off' && Boolean(base)) })) });
      const modeRow = settingsRow({ variant: 'row', id: 'teamProjectCommandsRow', titleId: 'teamProjectCommandsTitle', helpId: ID.help, label, className: base ? 'settings-field--unavailable' : '',
        controlHtml: segmented, help: modeHelp(data.mode), reason: base });
      const reason = depsReason(base);
      const d = data.deps;
      const label2 = d.state === 'running' ? jt('team.projects.commands.preparing', 'Preparing…') : d.state === 'failed' ? jt('team.projects.commands.tryAgain', 'Try again')
        : d.state === 'ready' || d.state === 'stale' ? jt('team.projects.commands.prepareAgain', 'Prepare again') : jt('team.projects.commands.prepare', 'Prepare dependencies');
      const button = column.button('commands-prepare', label2, { disabled: off || Boolean(reason) || d.state === 'running', ariaDescription: reason });
      const depsRow = settingsRow({ variant: 'row', id: 'teamProjectDepsRow', titleId: 'teamProjectDepsTitle', helpId: ID.depsHelp, label: jt('team.projects.commands.depsLabel', 'Dependencies'), className: reason ? 'settings-field--unavailable' : '',
        controlHtml: button, reason, help: jt('team.projects.commands.depsHelp', 'Downloads the packages this project lists (package-lock.json, requirements.txt) to the team’s host, so tests can run without the internet. It reads those lists only, never the project’s code.') });
      const depsBody = '<section data-team-project-section="deps">' + quiet(jt('team.projects.commands.depsLabel', 'Dependencies')) + depsRow + (reason ? '' : depsLine(d)) + notesOf('deps') + '</section>';
      const body = '<section data-team-project-section="commands">' + quiet(jt('team.projects.commands.heading', 'Commands')) + '<p class="team-page__fact">'
        + escapeHtml(jt('team.projects.commands.fact', 'Jenny can run commands in this project, such as its tests, in a locked box on the team’s host PC with no internet. A person allows every command, every time.')) + '</p>'
        + modeRow + (!isAdmin() && host && !host.enabled ? '<p class="team-page__fact">' + escapeHtml(hostOff()) + '</p>' : '') + notesOf('commands') + '</section>';
      return { commands: { now: modeNow(base), may: isAdmin(), body }, deps: { now: depsNow(d), may: isAdmin(), body: depsBody } };
    }

    // ---------------------------------------------------------------- events

    function prune() {
      if (confirming && (disposed || !widen() || (data && data.mode === 'synced'))) confirming = false;
    }
    function syncSegmented(group) {
      const sc = prim('segmentedControl', 'segmented-control');
      if (sc && typeof sc.sync === 'function' && group && data) sc.sync(group, data.mode);
    }
    function restoreFocus() {
      const doc = globalThis.document;
      if (!doc || disposed) return null;
      const saved = doc.querySelector(MODE_SELECTOR + '[data-value="' + (data ? data.mode : 'off') + '"]');
      if (saved && !saved.disabled) return saved;
      const heading = doc.querySelector('[data-team-project-section="commands"] > h4');
      if (heading) heading.setAttribute('tabindex', '-1');
      return heading;
    }
    const modal = teamModal().createModalHost({
      id: 'team-project-commands-modal',
      doc: () => globalThis.document,
      canClose: () => !busy,
      onAction: (id) => {
        if (id === 'synced' && confirming && widen()) void setMode('synced');
        else if (id === 'synced') notify();
      },
      onClose: () => { confirming = false; modalSig = ''; notify(); },
      restoreFocus,
    });
    function syncModal() {
      if (disposed) return;
      prune();
      if (!confirming) { modalSig = ''; if (modal.isOpen()) modal.sync(null); return; }
      const project = column.clean(projectName());
      const sig = ['synced', project, busy].join('\0');
      if (modal.isOpen() && sig === modalSig) return;
      modalSig = sig;
      const go = jt('team.projects.commands.syncedGo', 'Use Synced');
      modal.open({ key: 'synced', title: go, initialFocus: 'cancel',
        summary: jt('team.projects.commands.syncedConfirm', 'Let commands change {project}’s files? Jenny’s commands will then change real files in this project, after a person allows each command. Each changed file can be undone from Changes.', { project }),
        actions: [{ id: 'cancel', label: jt('team.projects.cancel', 'Cancel'), disabled: busy }, { id: 'synced', label: go, variant: 'primary', disabled: busy }] });
    }
    function notify() {
      if (disposed) return;
      prune();
      inNotify = true;
      try { onChange(); } finally { inNotify = false; }
      syncModal();
    }

    function focusMode(mode) {
      const control = globalThis.document ? globalThis.document.querySelector(MODE_SELECTOR + '[data-value="' + mode + '"]') : null;
      if (control && !control.disabled && typeof control.focus === 'function') control.focus({ preventScroll: true });
    }
    async function setMode(mode) {
      if (!mayChange()) return;
      busy = true;
      confirming = false;
      note = '';
      notify();
      const answer = await call('projectExecutionSet', { ...ids, expected_rev: data.rev, mode });
      if (disposed) return;
      busy = false;
      rd.invalidate(ids, ['settings']);
      if (take(answer)) error = '';
      else {
        note = said(answer);
        noteAt = 'commands';
        const reason = answer && answer.error ? answer.error.reason : '';
        if (reason === 'team_settings_conflict') void read();
      }
      notify();
      if (!modal.isOpen()) focusMode(data.mode);
      void readHost();
    }
    async function prepare() {
      if (!mayChange() || outside() || depsReason('') || data.deps.state === 'running') return;
      busy = true;
      note = '';
      notify();
      const answer = await call('projectEnvPrepare', ids);
      if (disposed) return;
      busy = false;
      rd.invalidate(ids, ['settings']);
      if (answer && answer.ok === true && answer.deps && typeof answer.deps === 'object') take({ ok: true, settings: { rev: data.rev, execution_mode: data.mode, deps: answer.deps } });
      else { note = said(answer); noteAt = 'deps'; void read(); }
      notify();
      const control = globalThis.document ? globalThis.document.querySelector('[data-project-action="commands-prepare"]') : null;
      if (control && !control.disabled) control.focus({ preventScroll: true });
      void readHost();
    }
    function choose(mode) {
      if (!MODES.includes(mode) || !data || mode === data.mode || !mayChange()) return;
      if (mode !== 'off' && outside()) return;
      if (mode !== 'synced') { void setMode(mode); return; }
      confirming = true;
      notify();
    }

    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest(MODE_SELECTOR + ', [data-project-action^="commands-"]') : null;
      if (!target) return false;
      if (target.disabled) return true;
      if (target.classList.contains('inv-segmented-option')) {
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
        const group = target.closest('.inv-segmented');
        choose(target.getAttribute('data-value'));
        syncSegmented(group);
        return true;
      }
      if (target.dataset.projectAction === 'commands-prepare') { void prepare(); return true; }
      return false;
    }

    function onKeydown(event) {
      const target = event.target;
      if (!target || !target.closest) return false;
      // The arrow keys move through the three modes and choose, as the control does; it is answered here so that the choice is saved.
      const option = target.closest(MODE_SELECTOR);
      if (!option || option.disabled) return false;
      const at = MODES.indexOf(option.getAttribute('data-value'));
      const next = { ArrowRight: Math.min(at + 1, 2), ArrowDown: Math.min(at + 1, 2), End: 2, ArrowLeft: Math.max(at - 1, 0), ArrowUp: Math.max(at - 1, 0), Home: 0 }[event.key];
      if (next === undefined) return false;
      event.preventDefault();
      event.stopPropagation();
      choose(MODES[next]);
      return true;
    }

    const stopListening = feed ? feed.listen(hear) : null;
    void read();
    const first = shapeHost(feed && feed.read());
    if (first) setHost(first); else void readHost();
    const refresh = () => { if (own) rd.invalidate(ids, ['settings']); return read(); };
    return { rows, onClick, onKeydown, refresh, sync: syncModal, dispose() {
      disposed = true;
      if (typeof stopListening === 'function') stopListening();
      data = null; host = null; error = ''; note = ''; confirming = false; modalSig = '';
      modal.dispose();
    } };
  }

  return { createCommands };
});
