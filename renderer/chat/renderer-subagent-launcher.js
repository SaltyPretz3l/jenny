/* renderer/chat/renderer-subagent-launcher.js -- the manual helper launcher: the "New helper" page of the Helpers rail (row 257 2H, the
   UI for 2G's `subagentControl.launchHelper`). One form (Task, Title, Model, Effort, Mode, Specialist) and Start, painted in place of the
   Helpers list; Back, Cancel and Escape return to it. Loaded lazily by the rail on first use. The page and its pickers are pure markup
   from the inventory primitives; createLauncher owns the form state, the one launch id per open, the refusal copy and the keys.
   The refusal copy, the shared-folder question and the launch id are also what the composer's /helper-<id> command uses (row 257
   Wave 5, renderer-specialist-commands.js). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../shared/string-utils'), require('../inventory/action-button'), require('../inventory/text-field'),
      require('../inventory/select-field'), require('../inventory/segmented-control'), require('../../shared/reasoning-effort-profiles'),
      () => require('./renderer-composer-model-picker-utils'), require('./renderer-subagent-monitor-model'), require('../inventory/checkbox')
    );
    return;
  }
  root.rendererSubagentLauncher = factory(root.stringUtils, root.inventoryActionButton, root.inventoryTextField, root.inventorySelectField,
    root.inventorySegmentedControl, root.reasoningEffortProfiles, () => root.rendererComposerModelPickerUtils || null, root.rendererSubagentMonitorModel, root.inventoryCheckbox);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButton, textField, selectField, segmentedControl, effortProfiles, pickerUtilsOf, modelUtils, checkboxInventory) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = stringUtils.escapeHtml;

  const MAX_TASK_BYTES = 16000;
  const COUNTER_FROM_BYTES = 14000;
  const MAX_TITLE_CODE_POINTS = 80;
  const PROVIDERS = ['chatgpt', 'codex-cli', 'api-provider'];
  const CONTROL_RE = /\p{Cc}/u;
  const ID = { task: 'subagentLaunchTask', name: 'subagentLaunchTitle', model: 'subagentLaunchModel', effort: 'subagentLaunchEffort', specialist: 'subagentLaunchSpecialist', mode: 'subagentLaunchMode', copy: 'subagentLaunchCopy' };
  const ACTION_ATTRS = ['data-subagent-launch-start', 'data-subagent-launch-cancel', 'data-subagent-launch-back'];
  const BACK_ICON = '<svg class="subagent-monitor-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 4L6 8l4 4"/></svg>';

  // The refusal copy, one line per reason `launchHelper` answers (2G); anything else reads as a plain failure.
  function errorCopy(reason) {
    switch (reason) {
      case 'capacity': return jt('chat.subagentLauncher.error.capacity', 'Too many helpers are running in this chat. Wait for one to finish.');
      case 'route_unavailable': return jt('chat.subagentLauncher.error.route', "This chat's model can't start a helper right now.");
      case 'model_unavailable': return jt('chat.subagentLauncher.error.model', "That model isn't available for helpers in this chat.");
      case 'disabled': return jt('chat.subagentLauncher.error.disabled', "Helpers can't be started here.");
      case 'not_found': return jt('chat.subagentLauncher.error.notFound', 'This chat is no longer available.');
      case 'invalid': return jt('chat.subagentLauncher.error.invalid', 'Check the task and title.');
      case 'storage_low': return jt('chat.subagentLauncher.error.storageLow', 'Not enough disk space to start a helper. Free some space and try again.');
      case 'specialist_disabled': return jt('settings.specialists.off', 'Specialists are turned off.');
      case 'specialist_not_found': return jt('settings.specialists.startNotFound', 'That specialist no longer exists.');
      case 'specialist_not_approved': return jt('settings.specialists.startNotApproved', 'Review that specialist in Settings > Extensions first.');
      case 'specialist_changed': return jt('settings.specialists.startChanged', 'That specialist was edited. Review it in Settings > Extensions first.');
      case 'specialist_off': return jt('settings.specialists.startOff', 'That specialist is turned off.');
      case 'specialist_unusable': return jt('settings.specialists.startUnusable', "That specialist's file has a mistake. See Settings > Extensions.");
      case 'specialist_read_only': return jt('settings.specialists.startReadOnly', "That specialist only reads, so it can't be asked to edit files.");
      case 'specialist_no_tools': return jt('settings.specialists.startNoTools', 'That specialist has nothing it may use in this chat.');
      case 'fork_unavailable': return jt('chat.subagentLauncher.copyOff', 'Copying the chat is turned off.');
      case 'specialist_copy': return jt('chat.subagentLauncher.error.specialistCopy', 'That specialist needs a copy of the chat, and that is turned off.');
      default: return modelUtils.writeRefusalCopy(reason) || jt('chat.subagentLauncher.error.failed', 'The helper could not be started.');
    }
  }

  // UTF-8 length without an encoder (the same count the backend limits): a lone surrogate counts as three, like U+FFFD.
  function utf8Bytes(text) {
    let bytes = 0;
    for (const ch of String(text == null ? '' : text)) {
      const cp = ch.codePointAt(0);
      bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    }
    return bytes;
  }

  // ---- Shared with the composer's /helper-<id> ------------------------------

  let idCounter = 0;
  const newLaunchIdFor = (windowRef) => windowRef?.crypto?.randomUUID?.() || `launch-${Date.now().toString(36)}-${(idCounter += 1)}-${Math.random().toString(36).slice(2, 10)}`;

  const dialogs = new WeakMap(); // document -> its one confirm dialog, made on first use
  // The project is no Git checkout: the helper would edit the folder itself, so the owner says yes to that folder first. True only on a yes.
  function askSharedFolder(folder, { windowRef, documentRef, confirm } = {}) {
    let ask = confirm;
    if (typeof ask !== 'function') {
      const factory = windowRef?.rendererIdeConfirmDialog?.createIdeConfirmDialog;
      const overlay = windowRef?.inventoryHelpOverlay?.createHelpOverlay;
      if (!dialogs.has(documentRef) && factory && overlay) dialogs.set(documentRef, factory({ document: documentRef, actionButton, helpOverlayFactory: overlay, hostId: 'subagentLaunchConfirmOverlay' }));
      const dialog = dialogs.get(documentRef);
      ask = dialog ? (spec) => dialog.confirm(spec) : () => false; // no dialog: never go ahead without asking
    }
    return Promise.resolve().then(() => ask({
      title: jt('chat.subagentLauncher.sharedTitle', 'Let this helper edit the project folder?'),
      message: jt('chat.subagentLauncher.sharedMessage', "{folder} isn't a Git project with a commit, so this helper can't work on its own copy. It edits the files there directly. Deleting and moving files still asks you.", { folder: String(folder || '') }),
      confirmLabel: jt('chat.subagentLauncher.sharedConfirm', 'Start'), cancelLabel: jt('common.cancel', 'Cancel'), variant: 'primary',
    })).then((yes) => yes === true, () => false);
  }

  // ---- Specialists ----------------------------------------------------------

  // The list's answer as the page needs it. Ready ones in the order project, personal, built-in; one that another of the same name
  // shadows stays, because its full reference can be picked.
  function readSpecialists(answer) {
    if (!answer || answer.ok !== true) return { rows: [], problem: answer?.code === 'disabled' ? 'off' : 'failed' };
    if (answer.enabled === false) return { rows: [], problem: 'off' };
    const rows = ['project', 'personal', 'builtin'].flatMap((group) => answer[group]?.rows || []).filter((entry) => entry && entry.status === 'ready' && entry.ref);
    return { rows, problem: '' };
  }

  function specialistOptions(rows) {
    const nameOf = (entry) => String(entry.name || entry.id || entry.ref);
    const counts = new Map();
    for (const entry of rows) counts.set(nameOf(entry), (counts.get(nameOf(entry)) || 0) + 1);
    const labelOf = (entry) => {
      const name = nameOf(entry);
      if (counts.get(name) < 2) return name;
      if (entry.origin === 'personal') return jt('settings.specialists.pickPersonal', '{name} · Personal', { name });
      return entry.origin === 'project' ? jt('settings.specialists.pickProject', '{name} · Project', { name }) : name;
    };
    return [{ value: 'none', label: jt('chat.subagentLauncher.specialistNone', 'None') }, ...rows.map((entry) => ({ value: entry.ref, label: labelOf(entry) }))];
  }

  // `list` is null while the answer is on its way.
  function specialistNote(list, picked) {
    if (list?.problem === 'off') return jt('settings.specialists.off', 'Specialists are turned off.');
    if (list?.problem) return jt('settings.specialists.pickFailed', 'Specialists could not be loaded.');
    if (picked) return String(picked.description || '');
    const plain = jt('settings.specialists.pickNoneNote', "Runs with the chat's own instructions.");
    return list && !list.rows.length ? `${plain} ${jt('settings.specialists.pickAddOwn', 'Add your own in Settings > Extensions.')}` : plain;
  }

  // ---- The copy of the chat (row 257 Wave 6) ---------------------------------

  // What the box shows. Locked (greyed, still focusable) while copying is off, or the picked specialist always starts with a copy;
  // the owner's own tick (`wanted`) is kept through both, and `fork` is only sent for a box they could tick.
  function copyChoice(state, picked, wanted) {
    if (state.features?.featureFlags?.subagent_context_fork === false) return { locked: true, checked: false, note: errorCopy('fork_unavailable') };
    if (picked?.copiesChat) return { locked: true, checked: true, note: jt('chat.subagentLauncher.copyAlways', 'This specialist always starts with a copy of this chat.') };
    return { locked: false, checked: wanted, note: wanted
      ? jt('chat.subagentLauncher.copyOnNote', "It gets this chat's messages up to now. Later messages are not shared.")
      : jt('chat.subagentLauncher.copyOffNote', 'It starts with only the task.') };
  }

  // ---- What the chat runs on ------------------------------------------------

  // Reads the composer's own controls the way its model picker does (readCarrierInputs), then asks its helpers whether the chat is on
  // a cloud model and which provider's catalog holds that model.
  function readChat(documentRef, state) {
    const utils = pickerUtilsOf() || {};
    const modelSelect = documentRef.getElementById('composerModelSelect');
    const effortSelect = documentRef.getElementById('composerEffortSelect');
    const effortOptions = effortSelect ? [...effortSelect.options].map((option) => ({ value: option.value, label: option.textContent })) : [];
    const supported = effortSelect?.dataset?.reasoningSupported === 'true';
    const preferredModel = String(modelSelect?.value || '').trim();
    const inputs = {
      preferredModel, effort: '', effortOptions, effortSupported: supported,
      backendModel: utils.resolveDefaultChatModel?.(state)?.model ?? String(state.status?.model || state.modelList?.active_model || '').trim(),
      defaultLocal: !utils.describeCloudPill?.({}, state), loadedModel: String(state.status?.model || '').trim(),
    };
    const cloud = Boolean(utils.describeCloudPill?.(inputs, state));
    const chatModel = preferredModel || String(utils.resolveDefaultChatModel?.(state)?.model || '');
    const catalogs = state.features?.subagentModelCatalogs || {};
    const entry = (Array.isArray(state.modelList?.data) ? state.modelList.data : []).find((row) => row && row.id === chatModel);
    const engine = String(entry?.engine_type || entry?.engineType || '').toLowerCase();
    const provider = cloud ? (PROVIDERS.find((id) => (catalogs[id]?.models || []).some((model) => model.id === chatModel)) || (PROVIDERS.includes(engine) ? engine : '')) : '';
    const models = cloud && provider ? (catalogs[provider]?.models || []).filter((model) => model && model.id && model.available !== false) : [];
    return { cloud, models, chatEfforts: supported ? effortOptions.filter((option) => option.value && option.value !== 'default') : [] };
  }

  const effortLabel = (value) => (effortProfiles?.REASONING_EFFORT_LABELS && effortProfiles.REASONING_EFFORT_LABELS[value]) || value;
  // Default plus the efforts of the picked model; "Same as this chat" (no model picked) offers what the composer does.
  function effortChoices(chat, modelId) {
    const picked = modelId ? chat.models.find((model) => model.id === modelId) : null;
    const rows = picked
      ? (picked.reasoning_efforts || []).filter((value) => value !== 'default' && (effortProfiles?.CANONICAL_REASONING_EFFORTS || []).includes(value)).map((value) => ({ value, label: effortLabel(value) }))
      : chat.chatEfforts.filter((option) => (effortProfiles?.CANONICAL_REASONING_EFFORTS || []).includes(option.value));
    return [{ value: 'default', label: jt('chat.subagentLauncher.effortDefault', 'Default') }, ...rows];
  }

  // ---- Markup ---------------------------------------------------------------

  const note = (id, text) => (text ? `<p class="helpers-launch-note" id="${id}">${escapeHtml(text)}</p>` : '');
  const field = (html, noteHtml = '') => `<div class="helpers-launch-field">${html}${noteHtml}</div>`;

  // The page. view: { values: { task, title, model, effort, mode, specialist }, modelOptions, modelReason, effortOptions, effortReason,
  // specialistOptions, specialistNote, specialistOff, copy (copyChoice), writeReason, pending, error }.
  function renderPage(view) {
    const v = view.values;
    const modeNote = view.writeReason || (v.mode === 'write'
      ? jt('chat.subagentLauncher.writeNote', 'In a Git project it works on its own copy, and you choose what to merge. In any other folder it edits the files directly.')
      : jt('chat.subagentLauncher.readNote', "It reads the project and reports back. It can't change files."));
    const back = actionButton({
      plain: true, className: 'subagent-monitor-back', trustedHtml: `${BACK_ICON}<span>${escapeHtml(jt('chat.workbench.view.helpers', 'Helpers'))}</span>`,
      ariaLabel: jt('chat.subagentMonitor.backToHelpers', 'Back to Helpers'), title: jt('chat.subagentMonitor.backToHelpers', 'Back to Helpers'), dataset: { 'subagent-launch-back': '' },
    });
    const body = [
      `<h2 class="subagent-monitor-title">${escapeHtml(jt('chat.subagentLauncher.title', 'New helper'))}</h2>`,
      field(textField({ id: ID.task, label: jt('chat.subagentLauncher.task', 'Task'), multiline: true, rows: 5, value: v.task, describedBy: 'subagentLaunchCounter' })
        + '<p class="helpers-launch-note" id="subagentLaunchCounter" data-subagent-launch-counter hidden></p>'),
      field(textField({ id: ID.name, label: jt('chat.subagentLauncher.titleField', 'Title (optional)'), value: v.title, maxLength: MAX_TITLE_CODE_POINTS,
        placeholder: jt('chat.subagentLauncher.titlePlaceholder', 'First line of the task') })),
      field(selectField({ id: ID.model, label: jt('chat.subagentLauncher.model', 'Model'), value: v.model, options: view.modelOptions, describedBy: view.modelReason ? 'subagentLaunchModelNote' : '',
        dataset: view.modelReason ? { 'launch-disabled': 'true' } : {} }), note('subagentLaunchModelNote', view.modelReason)),
      field(selectField({ id: ID.effort, label: jt('chat.subagentLauncher.effort', 'Effort'), value: v.effort, options: view.effortOptions, describedBy: view.effortReason ? 'subagentLaunchEffortNote' : '',
        dataset: view.effortReason ? { 'launch-disabled': 'true' } : {} }), note('subagentLaunchEffortNote', view.effortReason)),
      field(`<div class="helpers-launch-group"><span class="inv-select-field-label">${escapeHtml(jt('chat.subagentLauncher.mode', 'Mode'))}</span>${segmentedControl({
        id: ID.mode, ariaLabel: jt('chat.subagentLauncher.mode', 'Mode'), value: v.mode, describedBy: 'subagentLaunchModeNote',
        options: [{ value: 'read', label: jt('chat.subagentLauncher.modeRead', 'Read') }, { value: 'write', label: jt('chat.subagentLauncher.modeWrite', 'Write'), ...(view.writeReason ? { tooltip: view.writeReason } : {}) }],
      })}</div>`, note('subagentLaunchModeNote', modeNote)),
      field(selectField({ id: ID.specialist, label: jt('chat.subagentLauncher.specialist', 'Specialist'), value: v.specialist || 'none', options: view.specialistOptions,
        describedBy: view.specialistNote ? 'subagentLaunchSpecialistNote' : '', dataset: view.specialistOff ? { 'launch-disabled': 'true' } : {} }), note('subagentLaunchSpecialistNote', view.specialistNote)),
      field(checkboxInventory.checkbox({ id: ID.copy, label: jt('chat.subagentLauncher.copy', 'Start with a copy of this chat'), checked: view.copy.checked,
        className: view.copy.locked ? 'helpers-launch-copy--off' : '' }), note('subagentLaunchCopyNote', view.copy.note)),
      view.error ? `<p class="helpers-launch-error" role="alert">${escapeHtml(view.error)}</p>` : '',
      `<div class="helpers-launch-actions">${actionButton({
        variant: 'primary', label: view.pending ? jt('chat.subagentLauncher.starting', 'Starting…') : jt('chat.subagentLauncher.start', 'Start'),
        ariaBusy: view.pending, attrs: view.pending ? { 'aria-disabled': true } : {}, dataset: { 'subagent-launch-start': '' },
      })}${actionButton({ label: jt('chat.subagentLauncher.cancel', 'Cancel'), dataset: { 'subagent-launch-cancel': '' } })}</div>`,
    ].join('');
    return `<div class="subagent-monitor-shell" data-subagent-page="launch"><div class="subagent-monitor-header">${back}</div>`
      + `<div class="subagent-monitor-body" data-subagent-page="launch"><div class="helpers-launch-page">${body}</div></div></div>`;
  }

  // ---- The controller -------------------------------------------------------

  // One per rail. open() starts a fresh form (no draft survives a close); the rail asks paint() for the page whenever it would paint the
  // list, and the launcher answers false (closing itself) once the chat is no longer the one it was opened for.
  function createLauncher(deps = {}) {
    const windowRef = deps.windowRef || globalThis;
    const documentRef = deps.documentRef || windowRef.document;
    const getSessionId = typeof deps.getSessionId === 'function' ? () => String(deps.getSessionId() || '').trim() : () => '';
    const getState = typeof deps.getState === 'function' ? deps.getState : () => ({});
    const onChange = typeof deps.onChange === 'function' ? deps.onChange : () => {};
    const bridge = typeof deps.bridge === 'function' ? deps.bridge : () => (windowRef.jennyShell && windowRef.jennyShell.subagentControl) || null;
    const openHelperSession = typeof deps.openHelperSession === 'function' ? deps.openHelperSession : () => false;
    const announce = typeof deps.announce === 'function' ? deps.announce : (message, key) => windowRef.rendererLiveAnnouncerInstance?.announce?.(message, { key });
    const log = typeof deps.appendClientLog === 'function' ? deps.appendClientLog : () => {};
    const specialistsBridge = typeof deps.specialistsBridge === 'function' ? deps.specialistsBridge : () => (windowRef.jennyShell && windowRef.jennyShell.specialists) || null;
    const newLaunchId = typeof deps.newLaunchId === 'function' ? deps.newLaunchId : () => newLaunchIdFor(windowRef);

    let form = null; // { sessionId, launchId, task, title, model, effort, mode, specialist, specialists, pending, error, focusTask } while the page is open
    let host = null; // the last host painted into (kept after a close, for the focus that goes back to New helper)
    let boundHost = null;
    let lastSignature = '';

    const isOpen = () => form !== null;
    function open() {
      form = { sessionId: getSessionId(), launchId: newLaunchId(), task: '', title: '', model: '', effort: 'default', mode: 'read', specialist: '', specialists: null, copy: false, pending: false, error: '', focusTask: true, painted: false };
      lastSignature = '';
      loadSpecialists(form);
    }
    function projectOf(mine) {
      const summary = (getState()?.sessions || []).find((entry) => String(entry?.id || '').trim() === mine.sessionId);
      return String(summary?.project_id || '').trim();
    }
    // Asked for each open, and again when the chat moved to another project; never awaited: the page is usable meanwhile. A late answer for a closed page or another chat is dropped.
    function loadSpecialists(mine) {
      const projectId = projectOf(mine);
      Object.assign(mine, { specialistsFor: projectId, specialist: '', specialists: null });
      const api = specialistsBridge();
      if (typeof api?.list !== 'function') { mine.specialists = readSpecialists(null); return; }
      Promise.resolve().then(() => api.list({ projectId })).catch(() => null).then((answer) => {
        if (form !== mine || mine.sessionId !== getSessionId() || mine.specialistsFor !== projectId) return;
        mine.specialists = readSpecialists(answer);
        onChange();
      });
    }
    // Closes without painting (a helper opened, another chat, a disposed rail).
    function close() { form = null; lastSignature = ''; }
    // The owner's way out: back to the list, focus on New helper.
    function dismiss() {
      if (!form) return;
      const target = host;
      close();
      onChange();
      const button = target && target.querySelector('[data-subagent-launch-open]');
      if (button && typeof button.focus === 'function') button.focus({ preventScroll: true });
    }

    // What is typed, pulled from the page before a repaint or a submit so nothing is lost.
    function readForm(from) {
      const scope = from || host;
      if (!form || !scope) return;
      const get = (id) => scope.querySelector(`#${id}`);
      if (get(ID.task)) form.task = get(ID.task).value;
      if (get(ID.name)) form.title = get(ID.name).value;
      if (get(ID.model)) form.model = get(ID.model).value;
      if (get(ID.effort)) form.effort = get(ID.effort).value || 'default';
      const specialist = get(ID.specialist);
      if (specialist) form.specialist = specialist.value === 'none' ? '' : specialist.value;
      const copy = get(ID.copy);
      if (copy && copy.getAttribute('aria-disabled') !== 'true') form.copy = copy.checked; // a locked box is not the owner's tick
    }

    // Why Write is greyed out here: '' when a writing helper can be asked for (Electron still checks the chat and its folder).
    function writeReason(state) {
      const off = state.features?.featureFlags?.subagent_write_helpers === false || state.helpersWrite === false;
      return off ? modelUtils.writeRefusalCopy('write_unavailable') : '';
    }

    const pickedSpecialist = () => form.specialists?.rows.find((entry) => entry.ref === form.specialist) || null;

    function buildView() {
      const chat = readChat(documentRef, getState() || {});
      const modelOptions = [{ value: '', label: jt('chat.subagentLauncher.modelSame', 'Same as this chat') }, ...(chat.cloud ? chat.models.map((model) => ({ value: model.id, label: model.label || model.id })) : [])];
      if (!modelOptions.some((option) => option.value === form.model)) form.model = '';
      const efforts = effortChoices(chat, form.model);
      if (!efforts.some((option) => option.value === form.effort)) form.effort = 'default';
      const picked = pickedSpecialist();
      if (!picked) form.specialist = '';
      const reason = writeReason(getState() || {}) || (picked?.mode === 'read' ? jt('settings.specialists.pickReadsOnly', 'This specialist only reads.') : '');
      if (reason) form.mode = 'read';
      return {
        values: { task: form.task, title: form.title, model: form.model, effort: form.effort, mode: form.mode, specialist: form.specialist }, writeReason: reason,
        copy: copyChoice(getState() || {}, picked, form.copy),
        specialistOptions: specialistOptions(form.specialists?.rows || []), specialistNote: specialistNote(form.specialists, picked), specialistOff: Boolean(form.specialists?.problem),
        modelOptions, effortOptions: efforts, pending: form.pending, error: form.error,
        modelReason: chat.cloud ? '' : jt('chat.subagentLauncher.modelLocal', 'Local helpers use the model that is loaded.'),
        effortReason: efforts.length > 1 ? '' : jt('chat.subagentLauncher.effortNone', 'This model has no effort setting.'),
      };
    }

    // The attributes the primitives do not carry: a greyed control keeps its place in the tab order (aria-disabled, never `disabled`).
    function decorate(scope, off, copyLocked) {
      scope.querySelector(`#${ID.task}`)?.setAttribute('aria-required', 'true');
      const copy = scope.querySelector(`#${ID.copy}`);
      copy?.setAttribute('aria-describedby', 'subagentLaunchCopyNote');
      if (copyLocked) copy?.setAttribute('aria-disabled', 'true');
      scope.querySelectorAll('select[data-launch-disabled]').forEach((el) => el.setAttribute('aria-disabled', 'true'));
      const write = scope.querySelector(`[data-inv-segmented="${ID.mode}"] [data-value="write"]`);
      if (write && off) { write.setAttribute('aria-disabled', 'true'); write.setAttribute('aria-describedby', 'subagentLaunchModeNote'); }
      updateCounter(scope);
    }

    function updateCounter(scope) {
      const area = scope.querySelector(`#${ID.task}`);
      const out = scope.querySelector('[data-subagent-launch-counter]');
      if (!area || !out) return;
      const used = utf8Bytes(area.value);
      out.hidden = used <= COUNTER_FROM_BYTES;
      out.textContent = out.hidden ? '' : jt('chat.subagentLauncher.counter', '{used} of {max} bytes', { used: used.toLocaleString('en-US'), max: MAX_TASK_BYTES.toLocaleString('en-US') });
      out.classList.toggle('helpers-launch-note--over', used > MAX_TASK_BYTES);
    }

    const focusKey = (el) => (el.id ? `#${el.id}` : (ACTION_ATTRS.find((attr) => el.hasAttribute(attr)) ? `[${ACTION_ATTRS.find((attr) => el.hasAttribute(attr))}]` : ''));

    // Paints the page into the rail's host. `write` is the rail's one markup write. False when the page is not open (or its chat is gone).
    function paint(into, options = {}) {
      if (!form || typeof options.write !== 'function') return false;
      if (form.sessionId !== getSessionId()) { close(); return false; }
      host = into;
      bind(into);
      const shown = form.painted && into.querySelector(':scope > .subagent-monitor-shell[data-subagent-page="launch"]'); // a page left by an earlier open is not this form
      if (shown) readForm(into);
      if (form.specialistsFor !== projectOf(form)) loadSpecialists(form);
      const view = buildView();
      // The page is rebuilt only when something other than typing changed: a list refresh never costs the owner their caret.
      const signature = JSON.stringify([form.pending, form.error, form.model, form.effort, form.mode, view.writeReason, view.modelOptions, view.effortOptions, view.modelReason, view.effortReason,
        form.specialist, view.specialistOptions, view.specialistNote, view.specialistOff, view.copy]);
      if (shown && signature === lastSignature) return true;
      const active = documentRef.activeElement;
      const keep = active && into.contains(active) ? focusKey(active) : '';
      const caret = keep && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
      options.write(into, renderPage(view));
      lastSignature = signature;
      form.painted = true;
      decorate(into, Boolean(view.writeReason), view.copy.locked);
      const target = form.focusTask ? into.querySelector(`#${ID.task}`) : (keep && into.querySelector(keep));
      form.focusTask = false;
      if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
      if (caret && target && typeof target.setSelectionRange === 'function') target.setSelectionRange(caret[0], caret[1]); // the list arrives while the owner types
      return true;
    }

    function requestOf() {
      const task = form.task;
      const title = form.title.trim();
      if (!task.trim() || utf8Bytes(task) > MAX_TASK_BYTES || Array.from(title).length > MAX_TITLE_CODE_POINTS || CONTROL_RE.test(title)) return null;
      const copy = copyChoice(getState() || {}, pickedSpecialist(), form.copy);
      return { sessionId: form.sessionId, launchId: form.launchId, task, ...(title ? { title } : {}), ...(form.model ? { model: form.model } : {}),
        ...(form.effort && form.effort !== 'default' ? { effort: form.effort } : {}), mode: form.mode, ...(form.specialist ? { specialist: form.specialist } : {}),
        ...(copy.checked && !copy.locked ? { fork: true } : {}),
        ...(form.sharedFolder ? { confirmedShared: true, sharedFolder: form.sharedFolder } : {}) };
    }

    async function confirmShared(mine, folder) {
      const yes = await askSharedFolder(folder, { windowRef, documentRef, confirm: deps.confirm });
      if (form !== mine) return;
      mine.pending = false;
      mine.launchId = newLaunchId();
      mine.sharedFolder = yes ? String(folder || '') : '';
      if (yes) { await submit(); return; }
      onChange();
      host?.querySelector('[data-subagent-launch-start]')?.focus?.({ preventScroll: true });
    }

    async function submit() {
      if (!form || form.pending) return;
      if (form.specialistsFor !== projectOf(form)) { onChange(); return; } // the page shows the new project's list first
      readForm();
      const mine = form;
      const api = bridge();
      const request = requestOf();
      if (!request || typeof (api && api.launchHelper) !== 'function') {
        mine.error = errorCopy(request ? 'disabled' : 'invalid');
        onChange();
        return;
      }
      mine.pending = true;
      mine.error = '';
      onChange();
      let res;
      try { res = await api.launchHelper(request); } catch { res = { ok: false, reason: 'unavailable', thrown: true }; }
      if (form !== mine) return; // closed or moved to another chat meanwhile: the list shows the helper through its own refresh
      if (res && res.ok === true) {
        const helperSessionId = String(res.helperSessionId || '');
        close();
        announce(jt('chat.subagentLauncher.started', 'Helper started.'), `subagent-launch:${mine.launchId}`);
        onChange(); // Restore the list before the asynchronous detail read, including when that read fails.
        if (helperSessionId) openHelperSession(helperSessionId);
        return;
      }
      if (res && res.reason === 'confirm_shared' && res.folder && res.folder !== mine.sharedFolder) { await confirmShared(mine, res.folder); return; }
      const reason = String((res && res.reason) || 'unavailable').slice(0, 40);
      log('WARN', 'subagent_launcher.refused', { reason });
      mine.pending = false;
      mine.sharedFolder = ''; // the confirmation was for that one try
      mine.error = errorCopy(reason);
      // The same id with the same arguments returns the first answer, so a refusal needs a fresh id. A failed call may have been
      // answered unseen: it keeps its id, so a retry replays that answer rather than starting a second helper.
      if (!(res && res.thrown)) mine.launchId = newLaunchId();
      onChange();
    }

    // ---- Events: bound once per host, in the host's own listeners (the rail only routes New helper and the paint) ----

    function onClick(event) {
      const target = event.target;
      const hit = (selector) => (target && target.closest ? target.closest(selector) : null);
      if (!form) return;
      if (hit('.inv-segmented-option[aria-disabled="true"]')) { event.preventDefault(); event.stopPropagation(); return; }
      // A locked box (or its label) never ticks: cancelling the click undoes it.
      if (hit('.helpers-launch-copy--off')) { event.preventDefault(); return; }
      if (hit('[data-subagent-launch-start]')) { event.preventDefault(); void submit(); return; }
      if (hit('[data-subagent-launch-cancel], [data-subagent-launch-back]')) { event.preventDefault(); dismiss(); }
    }

    function onKeydown(event) {
      if (!form || event.isComposing) return;
      const target = event.target;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); return; }
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && target && target.id === ID.task) { event.preventDefault(); event.stopPropagation(); void submit(); return; }
      const option = target && target.closest ? target.closest('.inv-segmented-option') : null;
      if (!option || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      if (option.closest('.inv-segmented').querySelector('[aria-disabled="true"]') === null) return; // Write is on: the shared handler moves and picks
      // The shared handler would select the greyed Write: move focus only, so its reason can be read.
      event.preventDefault();
      event.stopPropagation();
      const buttons = [...option.closest('.inv-segmented').querySelectorAll('.inv-segmented-option')];
      const at = buttons.indexOf(option);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (at + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }

    function onInput(event) {
      if (form && event.target && event.target.id === ID.task && host) updateCounter(host);
    }

    function onModeChange(event) {
      if (!form || !event.target?.closest?.(`[data-inv-segmented="${ID.mode}"]`)) return;
      readForm();
      form.mode = event.detail?.value === 'write' ? 'write' : 'read';
      onChange();
      host?.querySelector(`[data-inv-segmented="${ID.mode}"] [aria-checked="true"]`)?.focus?.({ preventScroll: true });
    }

    function onSelectChange(event) {
      if (!form || !event.target || ![ID.model, ID.specialist, ID.copy].includes(event.target.id)) return;
      readForm();
      onChange();
    }

    function bind(into) {
      if (boundHost === into) return;
      unbind();
      into.addEventListener('click', onClick);
      into.addEventListener('keydown', onKeydown, true);
      into.addEventListener('input', onInput);
      into.addEventListener('change', onSelectChange);
      into.addEventListener('inv-segmented-change', onModeChange);
      boundHost = into;
    }
    function unbind() {
      if (!boundHost) return;
      boundHost.removeEventListener('click', onClick);
      boundHost.removeEventListener('keydown', onKeydown, true);
      boundHost.removeEventListener('input', onInput);
      boundHost.removeEventListener('change', onSelectChange);
      boundHost.removeEventListener('inv-segmented-change', onModeChange);
      boundHost = null;
    }

    function dispose() { close(); unbind(); host = null; }

    return { close, dispose, isOpen, open, paint };
  }

  return { MAX_TASK_BYTES, askSharedFolder, createLauncher, errorCopy, newLaunchIdFor, renderPage, utf8Bytes };
});
