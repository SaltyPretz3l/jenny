/* Team tab: the milestone pulse's setting on a project page (row 223 Phase 3; TEAM_CHANNEL_JENNY_SPEC 3.5, D4 A).
 *
 * One line, "Posts in #<project>" (`rows()`, renderer-team-project-groups.js), for every member of the project: the Settings row
 * "Milestones in #<project>" (inventory.settingsField, variant row, with the inventory switch on its end edge) and, while it is on,
 * four inventory checkboxes (a plan is accepted, files are uploaded, a Project Chat is started, Jenny waits for an approval with
 * nobody watching). Off by default: a project with no settings answers revision 0 and `enabled: false`. A project admin changes
 * it; for everyone else every control is disabled and says why as the switch's tooltip and a screen-reader description (the page
 * says the role reason once for the group, row 231 D4 A); a refusal of a save stays a visible note.
 *
 * Each change saves at once with `projectSettingsSet` and `expected_rev` = the revision last read. Turning the switch on with no
 * events saved sends all four; turning it off keeps the chosen events. While one is out every control is disabled and the focus
 * goes back to the control that was used. `team_settings_conflict` reads the settings again and says so; any other refusal is the
 * host's sentence (`errorText`). The settings are read once when the page makes this section (lazily, never at startup) and again
 * on `refresh()` (the project's `settings_changed` push); nothing is kept after `dispose()`.
 *
 * `createPulse({ teamId, projectId, call, reader, isAdmin(), projectName(), errorText(error), onChange() })` -> { rows(), onClick(event),
 * onChange(event), refresh(), dispose() }. `reader`: the page's one read of the settings (renderer-team-project-data.js). `onClick` and `onChange` take the page's click and change events and answer true when
 * the event was this section's. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-project-data'), require('./renderer-team-set-rows'));
    return;
  }
  root.rendererTeamProjectPulse = factory(root.rendererTeamProjectColumn, root.rendererTeamProjectData, root.rendererTeamSetRows);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, dataModule, setRows) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const SWITCH_ID = 'teamPulseSwitch';
  const WHY_ID = 'teamPulseWhy';
  const KIND_ID = 'teamPulseKind-';
  const KINDS = Object.freeze(['plan', 'upload', 'conversation', 'approval']);

  function inv() { return globalThis.inventory || {}; }
  // The barrel's checkbox; a Node test that builds its own inventory reaches the primitive directly.
  function checkbox(options) {
    const draw = inv().checkbox || (typeof require === 'function' ? require('../inventory/checkbox').checkbox : null);
    return draw(options);
  }
  const settingsRow = (options) => (inv().settingsField || (typeof require === 'function' ? require('../inventory/settings-field') : null))({ variant: 'row', ...options });
  const toggleSwitch = (options) => (inv().toggleSwitch || (typeof require === 'function' ? require('../inventory/toggle-switch').toggleSwitch : null))(options);
  const kindLabel = (kind) => {
    switch (kind) {
      case 'plan': return jt('team.pulse.kind.plan', 'A plan is accepted');
      case 'upload': return jt('team.pulse.kind.upload', 'Files are uploaded');
      case 'conversation': return jt('team.pulse.kind.conversation', 'A Project Chat is started');
      default: return jt('team.pulse.kind.approval', 'Jenny waits for an approval with nobody watching');
    }
  };
  const kindWord = (kind) => {
    switch (kind) {
      case 'plan': return jt('team.pulse.now.plan', 'accepted plans');
      case 'upload': return jt('team.pulse.now.upload', 'uploaded files');
      case 'conversation': return jt('team.pulse.now.conversation', 'new chats');
      default: return jt('team.pulse.now.approval', 'approvals nobody is watching');
    }
  };
  // The events in the spec's order, only the kinds known here.
  const ordered = (events) => KINDS.filter((kind) => Array.isArray(events) && events.includes(kind));

  function createPulse({ teamId, projectId, call, reader, isAdmin, projectName, errorText, onChange }) {
    const ids = { team_id: teamId, project_id: projectId };
    // The page's reader holds one read of the settings for every section; with none, this part reads alone (and `refresh` reads afresh).
    const own = !reader;
    const rd = reader || dataModule.createReader({ call });
    let data = null; // { rev, enabled, events } from the last good answer
    let error = '';
    let note = '';
    let busy = false;
    let reading = null;
    let again = false;
    let disposed = false;

    const said = (answer) => errorText(answer && answer.error ? answer.error : { reason: 'team_unavailable' });
    function take(answer) {
      const settings = answer && answer.ok ? answer.settings : null;
      if (!settings || !settings.pulse || !Number.isSafeInteger(settings.rev)) return false;
      data = { rev: settings.rev, enabled: settings.pulse.enabled === true, events: ordered(settings.pulse.events) };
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
        onChange();
      });
      return reading;
    }

    // `focusId`: the control the person used; it takes the focus back once the answer has redrawn the section.
    async function save(next, focusId) {
      if (busy || disposed || !data || !isAdmin()) return;
      busy = true;
      note = '';
      onChange();
      const answer = await call('projectSettingsSet', { ...ids, expected_rev: data.rev, pulse: { enabled: next.enabled, events: next.events } });
      if (disposed) return;
      busy = false;
      rd.invalidate(ids, ['settings']); // the host's settings have moved: the next read asks afresh
      if (take(answer)) error = '';
      else {
        note = said(answer); // the reason's own sentence (a conflict: "Someone changed this just now. Try again.")
        if (answer && answer.error && answer.error.reason === 'team_settings_conflict') void read();
      }
      onChange();
      const doc = globalThis.document;
      const control = doc && doc.getElementById(focusId);
      if (control && !control.disabled && typeof control.focus === 'function') control.focus({ preventScroll: true });
    }

    const mayChange = () => Boolean(data) && isAdmin() && !busy;

    // The page's line; before the read there is nothing to say.
    function rows() {
      if (disposed || !data) return !disposed && error ? { pulse: { now: error } } : {};
      const project = column.clean(projectName());
      const admin = isAdmin();
      const why = admin ? '' : jt('team.pulse.onlyAdmins', 'Only {project}’s admins can change this.', { project });
      const off = !mayChange();
      const on = data.enabled;
      const label = jt('team.pulse.label', 'Milestones in #{project}', { project });
      // The switch's tooltip (on its label, over the track too): the reason when greyed, else its name.
      const toggle = toggleSwitch({ id: SWITCH_ID, domId: SWITCH_ID, bare: true, labelledBy: 'teamPulseTitle', describedBy: why ? WHY_ID : '', checked: on, disabled: off, tooltip: why || label });
      const row = settingsRow({ id: 'teamPulseRow', titleId: 'teamPulseTitle', label, className: admin ? '' : 'settings-field--unavailable', controlHtml: toggle,
        help: jt('team.pulse.description', 'A quiet line in the channel when something happens in this project’s chats. Never a ping. Off until an admin turns it on.') });
      const kinds = on ? '<div class="team-pulse-kinds" role="group" aria-label="' + escapeHtml(jt('team.pulse.kinds', 'Which milestones')) + '"' + (why ? ' title="' + escapeHtml(why) + '"' : '') + '>'
        + KINDS.map((kind) => checkbox({ id: KIND_ID + kind, label: kindLabel(kind), checked: data.events.includes(kind), disabled: off, dataset: { 'pulse-kind': kind } })).join('') + '</div>' : '';
      const notes = [error, note].filter(Boolean).map((text) => '<p class="team-set-note" role="status">' + escapeHtml(text) + '</p>').join('');
      const now = on && data.events.length ? jt('team.pulse.now.on', 'About {kinds}', { kinds: setRows.listText(data.events.map(kindWord)) }) : jt('team.pulse.now.off', 'Nothing is posted');
      const body = '<section data-team-project-section="pulse"><h4 class="team-sec-quiet">' + escapeHtml(jt('team.pulse.heading', 'Channel')) + '</h4>' + row + kinds
        + (why ? '<p class="sr-only" id="' + WHY_ID + '">' + escapeHtml(why) + '</p>' : '') + notes + '</section>';
      return { pulse: { now, may: admin, body } };
    }

    function onClick(event) {
      const track = event.target && event.target.closest ? event.target.closest('[data-inv-toggle="' + SWITCH_ID + '"]') : null;
      if (!track) return false;
      if (track.disabled || !mayChange()) return true;
      const enabled = !data.enabled;
      void save({ enabled, events: enabled && !data.events.length ? KINDS.slice() : data.events }, SWITCH_ID);
      return true;
    }

    function onBoxChange(event) {
      const box = event.target && event.target.closest ? event.target.closest('input[data-pulse-kind]') : null;
      if (!box) return false;
      if (!mayChange()) { box.checked = !box.checked; return true; }
      const kind = box.dataset.pulseKind;
      const chosen = new Set(data.events);
      if (box.checked) chosen.add(kind); else chosen.delete(kind);
      void save({ enabled: data.enabled, events: ordered([...chosen]) }, box.id);
      return true;
    }

    void read();
    const refresh = () => { if (own) rd.invalidate(ids, ['settings']); return read(); };
    return { rows, onClick, onChange: onBoxChange, refresh, dispose() { disposed = true; } };
  }

  return { createPulse, KINDS };
});
