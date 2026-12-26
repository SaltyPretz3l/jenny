/* Team tab: four lines of a project's Settings (row 223 Phase 5; TEAM_APPROVALS_POLICY_SPEC 3; one page of lines since row 273). For every
 * member of the project: "Changing files" (who may allow a change Jenny asks for: any writer, or, with Second Eyes, someone other than the
 * person who asked; and how long a question waits), "Always ask for" (the protected paths, at most 32: folders or files Jenny may never
 * change without a person deciding), "Model" (for new chats: the Team default, or one a PC offers) and "Hidden folders" (which of the two
 * carriable dot folders uploads and downloads carry, row 225 wave 4). A project admin changes them; for everyone else every control is
 * disabled (greyed, never hidden) and says why as its title and as a screen-reader description (`sr-only`); the group's who-line says it
 * once for the eye.
 *
 * All are fields of the project's settings document, read with `projectSettingsGet` and written with `projectSettingsSet` (the milestone
 * pulse's document, renderer-team-project-pulse.js). Each change saves at once with `expected_rev` = the revision last read and only the
 * field that changed; while one is out every control here is disabled and the focus goes back to the control that was used.
 * `team_settings_conflict` reads again and says so; any other refusal (Second Eyes with one writer, a path the host does not accept) shows
 * the host's sentence (`errorText`) in the line it came from and the control goes back to the saved value. The page does not count
 * writers: the host decides. The settings are read once when the page makes this part (lazily, never at startup) and again on `refresh()`
 * (the project's `settings_changed` push); nothing is kept after `dispose()`.
 *
 * A protected path is added through one field in a dialog (trimmed, 1 to 512 characters, one line). A duplicate (any case) is refused in
 * place without a call; the host checks the rest. Remove sends the list without that entry. A saved wait that is not one of the five
 * offered shows as its own option in minutes; a saved model no PC offers stays selectable as it is.
 *
 * `createReview({ teamId, projectId, call, reader, isAdmin(), projectName(), errorText(error), onChange(), poolRead() })` -> { rows() ->
 * { review, paths, model, files }, onClick(event), onInput(event), onChange(event), refresh(), dispose() }; the handlers answer true when
 * the event was this part's. `poolRead()` answers the team's GPU list as { nodes, team_model, automatic_model } or null (default: the
 * team store's, as the conversation's model picker reads it). `reader`: the page's one read of the settings
 * (renderer-team-project-data.js), shared with the pulse. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-project-data'), require('./renderer-team-set-rows'));
    return;
  }
  root.rendererTeamProjectReview = factory(root.rendererTeamProjectColumn, root.rendererTeamProjectData, root.rendererTeamSetRows);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, dataModule, setRows) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);

  const MODES = Object.freeze(['any_writer', 'second_eyes']);
  const WAITS = Object.freeze([600000, 3600000, 86400000, 259200000, 604800000]);
  const PATHS_MAX = 32;
  const PATH_MAX = 512;
  const LINE_OF = Object.freeze({ review_mode: 'review', approval_ttl_ms: 'review', protected_paths: 'paths', default_model: 'model', carried_names: 'files' });
  const MODEL_NAME = /^[!-~][ -~]{0,199}$/u;
  const ID = Object.freeze({ path: 'teamReviewPath', wait: 'teamReviewTtl', model: 'teamReviewModel', whyReview: 'teamReviewWhy', whyPaths: 'teamReviewPathsWhy', whyModel: 'teamModelWhy', whyCarry: 'teamCarryWhy' });

  function inv() { return globalThis.inventory || {}; }
  // An inventory primitive (a Node test that builds its own inventory reaches the module directly).
  function prim(name, file) { return inv()[name] || (typeof require === 'function' ? require('../inventory/' + file) : null); }
  const settingsRow = (options) => prim('settingsField', 'settings-field')({ variant: 'row', ...options });
  const toggle = (options) => (inv().toggleSwitch || prim('toggleSwitch', 'toggle-switch').toggleSwitch)(options);
  const textField = (options) => (globalThis.inventoryTextField || (typeof require === 'function' ? require('../inventory/text-field') : null))(options);
  const points = (value) => Array.from(value).length;
  const whoAllows = (mode) => (mode === 'second_eyes' ? jt('team.review.who.other', 'Someone other than the person who asked') : jt('team.review.who.any', 'Any writer can allow it, also the person who asked'));
  const whoHelp = (mode) => (mode === 'second_eyes' ? jt('team.review.who.otherHelp', 'Second Eyes: a second person looks at every change, so nothing is changed without asking.')
    : jt('team.review.who.anyHelp', 'What you set under Without asking still counts.'));
  const waitWord = (ms) => {
    switch (ms) {
      case 600000: return jt('team.review.wait.10m', '10 minutes');
      case 3600000: return jt('team.review.wait.1h', '1 hour');
      case 86400000: return jt('team.review.wait.1d', '1 day');
      case 259200000: return jt('team.review.wait.3d', '3 days');
      case 604800000: return jt('team.review.wait.7d', '7 days');
      default: return jt('team.review.wait.other', '{n} minutes', { n: Math.max(1, Math.round(ms / 60000)) });
    }
  };

  // The team's GPU list as the team store has read it, or null while it is unread (the conversation's model picker reads the same).
  function poolOf(teamId) {
    const stores = globalThis.rendererTeamStore;
    const pools = stores && stores.getTeamStore ? stores.getTeamStore().snapshot().pools : null;
    const pool = pools && Object.hasOwn(pools, teamId) ? pools[teamId] : null;
    return pool && Array.isArray(pool.nodes) ? { nodes: pool.nodes, team_model: pool.team_model, automatic_model: pool.automatic_model } : null;
  }
  // Each model name an online PC offers, once, in the order the PCs list them.
  function offered(read) {
    const names = [];
    for (const node of read && Array.isArray(read.nodes) ? read.nodes : []) {
      if (!node || node.online !== true || !Array.isArray(node.models)) continue;
      for (const m of node.models) if (m && typeof m.name === 'string' && MODEL_NAME.test(m.name) && !names.includes(m.name)) names.push(m.name);
    }
    return names;
  }

  function createReview({ teamId, projectId, call, reader, isAdmin, projectName, errorText, onChange, poolRead }) {
    const ids = { team_id: teamId, project_id: projectId };
    // The page's reader holds one read of the settings for every section; with none, this part reads alone (and `refresh` reads afresh).
    const own = !reader;
    const rd = reader || dataModule.createReader({ call });
    let data = null; // { rev, mode, paths, wait, model } from the last good answer
    let error = '';
    let note = ''; // the last save's refusal, shown in the line it came from
    let noteAt = '';
    let adding = null; // the Add a path dialog: { value, error }
    let busy = false;
    let reading = null;
    let again = false;
    let disposed = false;
    let modalSig = '';
    let modalVer = 0;
    let inNotify = false;

    const said = (answer) => errorText(answer && answer.error ? answer.error : { reason: 'team_unavailable' });
    // Main checked the answer as a closed record (services/team/approval-answers.js SETTINGS_SPEC); an older host has no policy fields.
    function take(answer) {
      const s = answer && answer.ok ? answer.settings : null;
      if (!s || !MODES.includes(s.review_mode)) return false;
      data = { rev: s.rev, mode: s.review_mode, paths: s.protected_paths, wait: s.approval_ttl_ms, model: s.default_model,
        carried: Array.isArray(s.carried_names) ? s.carried_names : null }; // row 225 wave 4: null from a host that has no such setting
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

    // `change`: the one field that changed. `focus`: a selector for the control used; it takes the focus back once the answer has
    // redrawn the sections. `done(ok)` runs with whether the host took it.
    async function save(change, focus, done) {
      if (busy || disposed || !data || !isAdmin()) return;
      busy = true;
      note = '';
      noteAt = LINE_OF[Object.keys(change)[0]] || '';
      notify();
      const answer = await call('projectSettingsSet', { ...ids, expected_rev: data.rev, ...change });
      if (disposed) return;
      busy = false;
      rd.invalidate(ids, ['settings']); // the host's settings have moved: the next read asks afresh
      const ok = take(answer);
      if (ok) error = '';
      else {
        note = said(answer); // the reason's own sentence (a conflict: "Someone changed this just now. Try again.")
        if (answer && answer.error && answer.error.reason === 'team_settings_conflict') void read();
      }
      if (done) done(ok);
      notify();
      const control = !modal.isOpen() && globalThis.document && focus ? globalThis.document.querySelector(focus) : null;
      if (control && !control.disabled && typeof control.focus === 'function') control.focus({ preventScroll: true });
    }

    const mayChange = () => Boolean(data) && isAdmin() && !busy;
    const modeFocus = (mode) => '[data-review-mode] input[value="' + mode + '"]';
    const ADD = '[data-project-action="review-add"]';
    const CARRY = { '.github': 'teamCarryGithub', '.vscode': 'teamCarryVscode' };

    // ---------------------------------------------------------------- markup

    // The read's refusal and the last save's, visible (a path save's refusal shows inside the modal while it is open).
    const noteHtml = (text) => (text ? '<p class="team-set-note" role="status">' + escapeHtml(text) + '</p>' : '');
    const notesOf = (line) => [error, adding || noteAt !== line ? '' : note].map(noteHtml).join('');
    const quiet = (text) => '<h4 class="team-sec-quiet">' + escapeHtml(text) + '</h4>';
    const factHtml = (text) => '<p class="team-page__fact">' + escapeHtml(text) + '</p>';
    // The role's sentence, named by the controls' aria-describedby and out of sight: the page says it once for the group.
    const whyOf = (why, id) => (why ? '<p class="sr-only" id="' + id + '">' + escapeHtml(why) + '</p>' : '');
    // A row whose control the viewer's role or the host greys (not the moment a save is out) takes the unavailable look.
    const unavailable = (grey) => (grey ? 'settings-field--unavailable' : '');

    function pathRow(path, i, why, off) {
      const label = column.clean(path, PATH_MAX);
      const title = why || jt('team.review.removeTitle', 'Stop protecting {path}', { path: label });
      return '<li class="team-set-person"><div class="team-set-person__who"><span class="team-set-person__name team-set-person__name--path" dir="auto">' + escapeHtml(label) + '</span></div><div class="team-set-person__acts">'
        + column.button('review-remove', jt('team.review.remove', 'Remove'), { title, disabled: off, ariaDescription: why, dataset: { 'review-index': String(i) } }) + '</div></li>';
    }

    function addArea(why, off) {
      const full = data.paths.length >= PATHS_MAX;
      const title = why || (full ? jt('team.review.addFull', 'A project protects at most 32 paths. Remove one to add another.') : jt('team.review.addTitle', 'Protect a folder or file in this project'));
      return '<div class="team-page__acts">' + column.button('review-add', jt('team.review.add', 'Add a path'), { title, disabled: off || full, ariaDescription: why || (full ? title : '') }) + '</div>';
    }

    function reviewRow() {
      const why = isAdmin() ? '' : jt('team.review.onlyAdminsReview', 'Only {project}’s admins can change how changes are reviewed.', { project: column.clean(projectName()) });
      const off = !mayChange();
      const choices = '<div class="team-choices" role="radiogroup" data-review-mode="true" aria-label="' + escapeHtml(jt('team.review.whoLabel', 'Who can allow a change')) + '"' + (why ? ' title="' + escapeHtml(why) + '"' : '') + '>'
        + MODES.map((mode) => setRows.choiceHtml({ name: 'teamReviewMode', value: mode, checked: data.mode === mode, disabled: off, label: whoAllows(mode), help: whoHelp(mode), describedBy: why ? ID.whyReview : '' })).join('') + '</div>';
      const waits = WAITS.includes(data.wait) ? WAITS : WAITS.concat(data.wait);
      const waitLabel = jt('team.review.waitAsk', 'How long a question waits for an answer');
      const waitSelect = prim('selectField', 'select-field')({ id: ID.wait, ariaLabel: waitLabel, tooltip: why || undefined, value: String(data.wait), disabled: off,
        describedBy: why ? ID.whyReview : '', dataset: { 'review-select': 'wait' }, options: waits.map((ms) => ({ value: String(ms), label: waitWord(ms) })) });
      const wait = settingsRow({ id: 'teamReviewWait', titleId: 'teamReviewWaitTitle', label: waitLabel, className: unavailable(!isAdmin()), controlHtml: waitSelect,
        help: jt('team.review.waitHint', 'After this, the turn ends and nothing runs. No GPU is held while it waits.') });
      return { now: (data.mode === 'second_eyes' ? jt('team.review.nowOther', 'A second person must allow it') : jt('team.review.nowAny', 'Any writer can allow it')) + ' · ' + jt('team.review.nowWait', 'a question waits {time}', { time: waitWord(data.wait) }), may: isAdmin(),
        body: '<section data-team-project-section="review">' + quiet(jt('team.review.heading', 'Review')) + factHtml(jt('team.review.ask', 'Jenny asks before she changes a file. Who may say yes?')) + choices + wait + whyOf(why, ID.whyReview) + notesOf('review') + '</section>' };
    }

    function pathsRow() {
      const why = isAdmin() ? '' : jt('team.review.onlyAdminsPaths', 'Only {project}’s admins can change this list.', { project: column.clean(projectName()) });
      const off = !mayChange();
      return { now: data.paths.length ? setRows.someText(data.paths.map((path) => column.clean(path, 80)), 3) : jt('team.review.pathsNone', 'No folder or file is on this list'), may: isAdmin(),
        body: '<section data-team-project-section="paths">' + quiet(jt('team.review.paths', 'Protected paths')) + factHtml(jt('team.review.pathsAsk', 'Jenny never changes these, or anything inside them, without a person saying yes. This wins over Without asking.'))
          + (data.paths.length ? '<ul class="team-set-list">' + data.paths.map((path, i) => pathRow(path, i, why, off)).join('') + '</ul>' : '') + addArea(why, off) + whyOf(why, ID.whyPaths) + notesOf('paths') + '</section>' };
    }

    function modelRow() {
      const project = column.clean(projectName());
      const why = isAdmin() ? '' : jt('team.review.onlyAdminsModel', 'Only {project}’s admins can change the project’s model.', { project });
      const read = (poolRead || (() => poolOf(teamId)))();
      const named = read ? column.clean(read.team_model, 64) || column.clean(read.automatic_model, 64) : '';
      const names = offered(read);
      const options = [{ value: '', label: jt('team.review.teamDefault', 'Team default ({name})', { name: named || jt('team.review.automatic', 'Automatic') }) }]
        .concat((data.model && !names.includes(data.model) ? names.concat(data.model) : names).map((name) => ({ value: name, label: name })));
      const label = jt('team.review.modelLabel', 'Model for new chats in {project}', { project });
      const select = prim('selectField', 'select-field')({ id: ID.model, ariaLabel: label, tooltip: why || undefined, value: data.model || '',
        disabled: !mayChange(), describedBy: why ? ID.whyModel : '', dataset: { 'review-select': 'model' }, options });
      // Model names are long ("Team default (Automatic)"): the row's wide control.
      const row = settingsRow({ id: 'teamModelRow', titleId: 'teamModelTitle', label, className: 'settings-field--wide-control ' + unavailable(!isAdmin()), controlHtml: select,
        help: jt('team.review.modelHint', 'A chat can still pick its own model. When this one is not offered by any PC, its chats wait and say so.') });
      return { now: data.model ? column.clean(data.model, 200) : options[0].label, may: isAdmin(),
        body: '<section data-team-project-section="model">' + quiet(jt('team.review.modelHeading', 'Jenny’s model')) + row + whyOf(why, ID.whyModel) + notesOf('model') + '</section>' };
    }

    // Row 225 wave 4 (owner decision D4): which of the two carriable dot folders this project's uploads, imports and
    // downloads carry. A host without the setting draws nothing.
    function filesRow() {
      if (!data.carried) return null;
      const project = column.clean(projectName());
      const why = isAdmin() ? '' : jt('team.carry.onlyAdmins', 'Only {project}’s admins can change which folders are carried.', { project });
      const off = !mayChange();
      const carryRow = (name, label, help) => {
        const titleId = CARRY[name] + 'Title';
        return settingsRow({ id: CARRY[name] + 'Row', titleId, label, help, className: unavailable(!isAdmin()),
          controlHtml: toggle({ id: CARRY[name], domId: CARRY[name], bare: true, labelledBy: titleId, describedBy: why ? ID.whyCarry : '', checked: data.carried.includes(name), disabled: off, tooltip: why || undefined }) });
      };
      const now = data.carried.length ? jt('team.carry.nowOn', 'Uploads and downloads include {folders}', { folders: setRows.listText(data.carried) }) : jt('team.carry.nowOff', 'Left out of uploads and downloads');
      return { now, may: isAdmin(), body: '<section data-team-project-section="files">' + quiet(jt('team.carry.heading', 'Files'))
        + factHtml(jt('team.carry.copy', 'Uploads and imports leave these folders out unless an admin turns one on here. Jenny can read a folder that is carried. .git, .env and .jenny are never carried.'))
        + carryRow('.github', jt('team.carry.github', 'Carry .github'), jt('team.carry.githubHelp', 'Workflows and issue templates travel with uploads and downloads.'))
        + carryRow('.vscode', jt('team.carry.vscode', 'Carry .vscode'), jt('team.carry.vscodeHelp', 'Shared editor settings and tasks travel with uploads and downloads.')) + whyOf(why, ID.whyCarry) + notesOf('files') + '</section>' };
    }

    // The page's lines (renderer-team-project-groups.js); after a failed read, one that says why.
    function rows() {
      prune();
      if (!inNotify && modal.isOpen() && !adding) Promise.resolve().then(() => { if (!disposed) syncModal(); });
      if (!data) return error ? { review: { now: error } } : {};
      return { review: reviewRow(), paths: pathsRow(), model: modelRow(), files: filesRow() };
    }

    // ---------------------------------------------------------------- events

    function prune() {
      if (adding && (disposed || !data || !isAdmin() || (!busy && data.paths.length >= PATHS_MAX))) adding = null;
    }
    function restoreFocus() {
      const doc = globalThis.document;
      if (!doc || disposed) return null;
      const add = doc.querySelector(ADD);
      if (add && !add.disabled) return add;
      return doc.getElementById(setRows.toggleId('paths'));
    }
    const modal = teamModal().createModalHost({
      id: 'team-project-review-modal',
      doc: () => globalThis.document,
      canClose: () => !busy,
      onAction: (id) => { if (id === 'add') addPath(); },
      onClose: () => { adding = null; note = ''; modalSig = ''; notify(); },
      onInput: (event) => onInput(event),
      restoreFocus,
    });
    function syncModal() {
      if (disposed) return;
      prune();
      if (!adding) { modalSig = ''; if (modal.isOpen()) modal.sync(null); return; }
      const sig = ['add', busy, modalVer, adding.error, note].join('\0');
      if (modal.isOpen() && sig === modalSig) return;
      modalSig = sig;
      const field = textField({ id: ID.path, label: jt('team.review.pathLabel', 'Path to protect'), value: adding.value,
        placeholder: jt('team.review.pathPlaceholder', 'A folder or a file, such as config or docs/plan.md'), maxLength: PATH_MAX, disabled: busy, dataset: { 'review-input': 'path' } });
      modal.open({ key: 'add-path', title: jt('team.review.add', 'Add a path'), summary: jt('team.review.addTitle', 'Protect a folder or file in this project'),
        bodyHtml: '<div class="team-modal-form">' + field + [adding.error, note].map(noteHtml).join('') + '</div>',
        initialFocus: '#' + ID.path, submitAction: 'add',
        actions: [{ id: 'cancel', label: jt('team.projects.cancel', 'Cancel'), disabled: busy }, { id: 'add', label: jt('team.review.addGo', 'Add'), variant: 'primary', disabled: busy }] });
    }
    function notify() {
      if (disposed) return;
      prune();
      inNotify = true;
      try { onChange(); } finally { inNotify = false; }
      syncModal();
    }

    function openField() {
      if (!mayChange() || data.paths.length >= PATHS_MAX) return;
      adding = { value: '', error: '' };
      note = '';
      modalVer += 1;
      notify();
    }
    function addPath() {
      if (!adding || !mayChange()) return;
      if (data.paths.length >= PATHS_MAX) { adding = null; notify(); return; }
      const path = adding.value.trim();
      adding.value = path;
      if (!path || points(path) > PATH_MAX || /[\r\n\p{Zl}\p{Zp}]/u.test(path)) { adding.error = errorText({ reason: 'team_protected_path_invalid' }); note = ''; }
      else if (data.paths.some((p) => p.toLowerCase() === path.toLowerCase())) { adding.error = jt('team.review.duplicate', '{path} is already protected.', { path: column.clean(path, PATH_MAX) }); note = ''; }
      else {
        adding.error = '';
        void save({ protected_paths: data.paths.concat(path) }, '', (ok) => { if (ok) { adding = null; note = ''; } modalVer += 1; });
        return;
      }
      modalVer += 1;
      syncModal();
    }

    function onClick(event) {
      const carry = event.target && event.target.closest ? event.target.closest('[data-inv-toggle="' + CARRY['.github'] + '"], [data-inv-toggle="' + CARRY['.vscode'] + '"]') : null;
      if (carry) {
        const name = carry.getAttribute('data-inv-toggle') === CARRY['.github'] ? '.github' : '.vscode';
        if (!carry.disabled && mayChange() && data.carried) {
          const next = data.carried.includes(name) ? data.carried.filter((kept) => kept !== name) : data.carried.concat(name);
          void save({ carried_names: next }, '[data-inv-toggle="' + CARRY[name] + '"]');
        } else onChange(); // the shared toggle handler flips the switch it was given; the page draws the state
        return true;
      }
      const target = event.target && event.target.closest ? event.target.closest('[data-project-action^="review-"]') : null;
      if (!target) return false;
      if (target.disabled) return true;
      if (!mayChange()) return true;
      switch (target.dataset.projectAction) {
        case 'review-add': if (data.paths.length < PATHS_MAX) openField(); break;
        case 'review-remove': {
          const at = Number(target.dataset.reviewIndex);
          if (Number.isInteger(at) && at >= 0 && at < data.paths.length) void save({ protected_paths: data.paths.filter((_p, i) => i !== at) }, ADD);
          break;
        }
        default: return false;
      }
      return true;
    }

    function onInput(event) {
      const target = event.target;
      if (!adding || !target || !target.dataset || target.dataset.reviewInput !== 'path') return false;
      adding.value = target.value;
      return true;
    }

    function onSelect(event) {
      const radio = event.target && event.target.closest ? event.target.closest('[data-review-mode] input') : null;
      if (radio) {
        if (mayChange() && radio.value !== data.mode && MODES.includes(radio.value)) void save({ review_mode: radio.value }, modeFocus(radio.value));
        else onChange();
        return true;
      }
      const select = event.target && event.target.closest ? event.target.closest('select[data-review-select]') : null;
      if (!select) return false;
      const key = select.dataset.reviewSelect;
      const saved = key === 'wait' ? String(data ? data.wait : '') : (data && data.model) || '';
      if (!mayChange()) { select.value = saved; return true; }
      if (key === 'wait') void save({ approval_ttl_ms: Number(select.value) }, '#' + ID.wait);
      else void save({ default_model: select.value || null }, '#' + ID.model);
      return true;
    }

    void read();
    const refresh = () => { if (own) rd.invalidate(ids, ['settings']); return read(); };
    return { rows, onClick, onInput, onChange: onSelect, refresh, sync: syncModal, dispose() { disposed = true; data = null; adding = null; error = ''; note = ''; modalSig = ''; modal.dispose(); } };
  }

  return { createReview, PATHS_MAX, PATH_MAX };
});
