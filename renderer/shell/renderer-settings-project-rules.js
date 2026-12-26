/* renderer/shell/renderer-settings-project-rules.js - Settings > Permissions > Terminal commands and MCP tools
 * (row 252): the command and MCP tool rules of the project chosen above. List, add and edit in an inline form,
 * remove at once with an Undo toast. Rules come from window.jennyShell.tools; this page never tests, starts or
 * refreshes an MCP server. Commands, paths and server names are untrusted text: all of it is escaped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsProjectRules = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const PREVIEW_DELAY_MS = 150;
  const GROUPS = {
    command: { id: 'permissionsCommandRulesGroup', headingId: 'permissionsCommandRulesHeading' },
    mcp: { id: 'permissionsMcpRulesGroup', headingId: 'permissionsMcpRulesHeading' },
  };
  const KINDS = Object.keys(GROUPS);

  const state = {
    projectId: '', data: null, status: 'idle', version: 0, form: null, notes: { command: '', mcp: '' },
    busy: false, ctx: null, hosts: null, timer: null, previewSerial: 0,
  };

  function resolveModule(globalName, path) {
    return globalThis[globalName] || (typeof require === 'function' ? require(path) : null);
  }
  const scope = () => resolveModule('rendererSettingsProjectRulesScope', './renderer-settings-project-rules-scope');
  const formView = () => resolveModule('rendererSettingsProjectRulesForm', './renderer-settings-project-rules-form');

  function stopPreview() {
    clearTimeout(state.timer);
    state.timer = null;
    state.previewSerial += 1;
  }

  function reset() {
    stopPreview();
    Object.assign(state, { projectId: '', data: null, status: 'idle', form: null, notes: { command: '', mcp: '' }, busy: false, ctx: null, hosts: null });
    state.version += 1;
  }

  const readOnly = () => Boolean(state.data?.read_only_reason);
  const ruleById = (id) => (state.data?.rules || []).find((rule) => rule.id === id) || null;
  const toolName = (rule) => rule.tool_label || rule.tool;

  // --- markup ---------------------------------------------------------------

  function rowText(rule) {
    const words = formView().decisionWords();
    if (rule.kind === 'mcp') {
      return {
        label: `${words[rule.decision]}: ${toolName(rule)}`,
        detail: rule.status === 'server_changed'
          ? jt('settings.projectRules.serverChanged', 'The {server} server changed since you allowed this. Jenny asks each time until you save the rule again.', { server: rule.server })
          : jt('settings.projectRules.onServer', 'on {server}', { server: rule.server }),
      };
    }
    const prefix = rule.decision !== 'auto';
    const changed = {
      protection_changed: () => jt('settings.projectRules.protectionChanged', 'Where commands run changed since you allowed this. Jenny asks each time until you save the rule again.'),
      folder_changed: () => jt('settings.projectRules.folderChanged', 'The project\'s folder changed since you allowed this. Jenny asks each time until you save the rule again.'),
    }[rule.status];
    return {
      label: `${words[rule.decision]}: ${rule.command}${prefix ? ' …' : ''}`,
      detail: changed ? changed()
        : prefix ? jt('settings.projectRules.anyArguments', 'and anything typed after it')
          : jt('settings.projectRules.exactCommand', 'this exact command'),
    };
  }

  function rowMarkup(rule) {
    const { escapeHtml, actionButton } = state.ctx;
    const { label, detail } = rowText(rule);
    const stale = Boolean(rule.status) && rule.status !== 'ok';
    const review = stale
      ? scope().reviewChip(escapeHtml)
      : '';
    const button = (action, text, aria, disabled) => actionButton({
      id: `project-rules-${action}`, label: text, variant: 'secondary', size: 'sm', disabled, ariaLabel: aria, title: aria,
      dataset: { 'rule-id': rule.id },
    });
    return `<div class="tools-approval-rule permission-rule" data-rule-id="${escapeHtml(rule.id)}"${stale ? ' data-stale' : ''}`
      + ` title="${escapeHtml(rule.kind === 'mcp' ? `${toolName(rule)} · ${rule.server}` : rule.command)}">`
      + `<div class="tools-approval-rule-text"><span class="tools-approval-rule-label">${escapeHtml(label)}</span>`
      + `<span class="tools-approval-rule-detail">${escapeHtml(detail)}</span></div>`
      + `<div class="file-access-rule-actions">${review}`
      + button('edit', jt('common.edit', 'Edit'), jt('settings.projectRules.editAria', 'Edit: {rule}', { rule: label }), readOnly())
      + button('remove', jt('common.remove', 'Remove'), jt('settings.projectRules.removeAria', 'Remove: {rule}', { rule: label }), false)
      + '</div></div>';
  }

  function headingText(kind) {
    return kind === 'mcp'
      ? jt('settings.projectRules.mcpHeading', 'MCP tools')
      : jt('settings.projectRules.commandHeading', 'Terminal commands');
  }

  function descriptionText(kind) {
    return kind === 'mcp'
      ? jt('settings.projectRules.mcpDescription', 'Single tools on servers you approved in Settings › Extensions.')
      : jt('settings.projectRules.commandDescription', 'Commands Jenny runs in this project\'s chats. Not what you type in a terminal yourself.');
  }

  const noServers = () => state.status === 'ready' && !(state.data.mcp_servers || []).some((server) => server.reviewed);
  const noServersText = () => jt('settings.projectRules.noServers', 'Add and review a server in Settings › Extensions first.');

  function listMarkup(kind, note) {
    const { escapeHtml } = state.ctx;
    if (!state.projectId) return '';
    if (state.status === 'failed') return note(jt('settings.projectRules.loadFailed', 'These rules could not be loaded.'));
    if (!state.data) return note(jt('settings.projectRules.loading', 'Checking this project\'s rules…'));
    const rows = state.data.rules.filter((rule) => rule.kind === kind).map(rowMarkup).join('');
    const form = state.form?.kind === kind
      ? formView().markup(state.ctx, state.form, state.data, !saveReady())
      : '';
    let empty = '';
    if (!rows && !form && !readOnly()) {
      empty = note(kind === 'mcp'
        ? jt('settings.projectRules.mcpEmpty', 'No MCP tool rules yet. Jenny asks before each MCP tool, unless Auto is on or a saved rule covers it.')
        : jt('settings.projectRules.commandEmpty', 'No command rules yet. Jenny asks before each command, unless Auto is on, it only reads, or a saved rule covers it.'));
    }
    const list = `<div class="tools-approval-rules permission-rule-list">${rows}${form}${empty}</div>`;
    const blocked = readOnly()
      ? note(jt('settings.projectRules.readOnly', 'These rules could not be read. Jenny asks before every command and MCP tool until this is fixed.'))
      : kind === 'mcp' && noServers() ? `<div class="settings-note">${escapeHtml(noServersText())}</div>` : '';
    return list + blocked;
  }

  function groupMarkup(kind) {
    const { escapeHtml, actionButton } = state.ctx;
    const note = (text) => `<div class="settings-note">${escapeHtml(text)}</div>`;
    const disabled = state.status !== 'ready' || readOnly() || state.form?.kind === kind || (kind === 'mcp' && noServers());
    return '<div class="file-access-heading-row">'
      + `<h4 class="settings-group-heading" id="${GROUPS[kind].headingId}">${escapeHtml(headingText(kind))}</h4>`
      + actionButton({
        id: `project-rules-add-${kind}`, label: jt('settings.fileAccess.add', 'Add…'), variant: 'secondary', size: 'sm', disabled,
        ariaDescription: kind === 'mcp' && noServers() ? noServersText() : '',
      })
      + '</div>'
      + `<p class="settings-group-copy">${escapeHtml(descriptionText(kind))}</p>`
      + listMarkup(kind, note)
      + `<div class="settings-note file-access-note" aria-live="polite"${state.notes[kind] ? '' : ' hidden'}>${escapeHtml(state.notes[kind])}</div>`;
  }

  function paint() {
    if (!state.ctx) return;
    for (const kind of KINDS) scope().repaint(state.hosts[kind], groupMarkup(kind));
  }

  // --- focus ----------------------------------------------------------------

  function focusIn(kind, selector) {
    const element = state.hosts?.[kind]?.querySelector(selector);
    if (element && !element.disabled) element.focus();
  }
  const focusAdd = (kind) => focusIn(kind, `[data-action="project-rules-add-${kind}"]`);

  // Back to the button that opened the form: the row's Edit, else the group's Add…
  function focusOpener(kind, ruleId) {
    const edit = ruleId && [...state.hosts[kind].querySelectorAll('[data-action="project-rules-edit"]')]
      .find((button) => button.dataset.ruleId === ruleId);
    if (edit) edit.focus(); else focusAdd(kind);
  }

  // --- form -----------------------------------------------------------------

  const saveReady = () => Boolean(state.form) && !state.busy && !readOnly() && formView().canSave(state.form);

  // Typing and choosing change the form in place, so the field keeps its caret.
  function updateForm() {
    const form = state.form;
    const host = form && state.hosts[form.kind];
    const element = host?.querySelector('.permission-rule-form');
    if (!element) return;
    scope().paintSlot(element.querySelector('.permission-rule-preview'), formView().previewFor(state.ctx.escapeHtml, form));
    element.querySelector('[data-action="project-rules-save"]').disabled = !saveReady();
    const group = element.querySelector('.inv-segmented');
    const allow = group.querySelector('[data-value="auto"]');
    const blocked = form.kind === 'command' && formView().allowBlocked(formView().currentPreview(form));
    allow.disabled = blocked;
    if (blocked) allow.setAttribute('aria-disabled', 'true'); else allow.removeAttribute('aria-disabled');
    state.ctx.segmentedControl.sync(group, form.decision);
    scope().touched(host);
  }

  function schedulePreview() {
    const form = state.form;
    stopPreview();
    const command = form.command;
    if (!command.trim()) {
      form.preview = { for: command, state: 'empty' };
      updateForm();
      return;
    }
    updateForm();
    const serial = state.previewSerial;
    state.timer = setTimeout(async () => {
      let result;
      try { result = await state.ctx.api.previewProjectToolRule({ command }); } catch (_error) { result = null; }
      if (serial !== state.previewSerial || state.form !== form) return;
      form.preview = result?.ok === true ? { ...result, for: command } : { for: command, state: 'unreadable', failed: true };
      updateForm();
    }, PREVIEW_DELAY_MS);
  }

  function openForm(kind, rule) {
    if (state.status !== 'ready' || readOnly() || state.busy) return;
    stopPreview();
    const server = rule?.server || (state.data.mcp_servers || []).find((entry) => entry.reviewed)?.name || '';
    state.form = kind === 'mcp'
      ? { kind, id: rule?.id || '', decision: rule?.decision || 'ask', server, tool: rule?.tool || formView().toolsOf(state.data, server)[0]?.name || '' }
      : { kind, id: rule?.id || '', decision: rule?.decision || 'ask', command: rule?.command || '', preview: null };
    state.notes = { command: '', mcp: '' };
    paint();
    focusIn(kind, `#${kind === 'mcp' ? formView().SERVER_ID : formView().COMMAND_ID}`);
    if (kind === 'command') schedulePreview();
  }

  function closeForm() {
    const form = state.form;
    if (!form || state.busy) return;
    stopPreview();
    state.form = null;
    state.notes[form.kind] = '';
    paint();
    focusOpener(form.kind, form.id);
  }

  async function save() {
    const form = state.form;
    if (!saveReady()) return;
    const { showToast } = state.ctx;
    state.busy = true;
    state.notes[form.kind] = '';
    const projectId = state.projectId;
    const what = form.kind === 'mcp' ? { server: form.server, tool: form.tool } : { command: form.command.trim() };
    let result;
    try {
      result = await state.ctx.api.saveProjectToolRule({
        projectId, ...(form.id ? { id: form.id } : {}), kind: form.kind, ...what, decision: form.decision, expectedRevision: state.data.revision,
      });
    } catch (error) { result = { ok: false, error }; }
    state.busy = false;
    if (result?.ok === true) {
      if (state.form === form) state.form = null;
      await load(); // another project's list too: the revision is one for all of them
      if (projectId === state.projectId) focusOpener(form.kind, form.id ? result.rule?.id : '');
      return;
    }
    await refused(form.kind, projectId, result?.error, scope().saveFailedText, showToast);
  }

  // --- remove and undo ------------------------------------------------------

  function removedText(rule, after) {
    const name = rule.kind === 'mcp' ? toolName(rule) : rule.command;
    const tail = {
      auto: () => (rule.kind === 'mcp'
        ? jt('settings.projectRules.afterAllowTool', 'Jenny now uses {name} without asking, because of another rule.', { name })
        : jt('settings.projectRules.afterAllowCommand', 'Jenny now runs {name} without asking, because of another rule.', { name })),
      // Auto and the read-only allowance answer later, per chat, so this promises no card.
      ask: () => (rule.kind === 'mcp'
        ? jt('settings.projectRules.afterAskTool', 'Jenny asks before {name} again, unless Auto is on.', { name })
        : jt('settings.projectRules.afterAskCommand', 'Jenny asks before {name} again, unless Auto is on or it only reads.', { name })),
      deny: () => jt('settings.projectRules.afterNever', 'Another rule still stops {name}.', { name }),
    }[after];
    const removed = jt('settings.projectRules.removed', 'Removed.');
    return tail ? `${removed} ${tail()}` : removed;
  }

  // A refused save, removal or restore: reload a stale list, else say why. After a change of
  // project the list on screen has no place for it, so a toast says it (JB-541).
  async function refused(kind, projectId, error, describe, showToast) {
    const stale = error?.code === 'stale_revision';
    if (stale) await load();
    const words = stale ? scope().staleText() : describe(error);
    if (projectId !== state.projectId) { showToast?.(words, { tone: 'info' }); return; }
    state.notes[kind] = words;
    paint();
  }

  async function remove(ruleId) {
    const rule = ruleById(ruleId);
    if (!rule || state.busy) return;
    const projectId = state.projectId;
    const { api, showToast } = state.ctx;
    state.busy = true;
    state.notes[rule.kind] = '';
    let result;
    try {
      result = await state.ctx.api.removeProjectToolRule({ projectId, id: ruleId, expectedRevision: state.data.revision });
    } catch (error) { result = { ok: false, error }; }
    state.busy = false;
    if (result?.ok !== true) {
      await refused(rule.kind, projectId, result?.error, scope().removeFailedText, showToast);
      return;
    }
    scope().undoToast(showToast, removedText(rule, result.after), 'project-rules-undo', () => restore(rule, projectId, { api, showToast }));
    // Another project is shown, or this one is being read again: read the list and its revision.
    if (projectId !== state.projectId || !state.data) { await load(); return; }
    if (state.form?.id === ruleId) { stopPreview(); state.form = null; }
    state.data.rules = state.data.rules.filter((entry) => entry.id !== ruleId);
    if (Number.isInteger(result.revision)) state.data.revision = result.revision;
    paint();
    focusAdd(rule.kind);
  }

  // Exactly the removed record, so Undo never renews a stale Allow.
  async function restore(rule, projectId, { api, showToast }) {
    let result;
    try {
      // Without its list on screen, the project's revision is asked for first.
      const shown = projectId === state.projectId ? state.data : null;
      const current = shown ? { ok: true, revision: shown.revision } : await api.listProjectToolRules({ projectId });
      result = current?.ok === true
        ? await api.restoreProjectToolRule({ projectId, id: rule.id, expectedRevision: current.revision })
        : current;
    } catch (error) { result = { ok: false, error }; }
    if (result?.ok === true) { await load(); return; }
    await refused(rule.kind, projectId, result?.error, scope().saveFailedText, showToast);
  }

  // --- data -----------------------------------------------------------------

  async function load() {
    if (!state.ctx) return;
    const version = ++state.version;
    const projectId = state.projectId;
    if (!projectId) { state.status = 'idle'; paint(); return; }
    if (!state.data) state.status = 'loading';
    paint();
    let result;
    try { result = await state.ctx.api.listProjectToolRules({ projectId }); } catch (_error) { result = null; }
    if (version !== state.version) return;
    if (result?.ok === true) {
      state.data = {
        revision: Number.isInteger(result.revision) ? result.revision : 0,
        read_only_reason: result.read_only_reason || '',
        rules: (Array.isArray(result.rules) ? result.rules : []).filter((rule) => rule && rule.id && GROUPS[rule.kind]),
        mcp_servers: (Array.isArray(result.mcp_servers) ? result.mcp_servers : []).filter((server) => server && server.name),
      };
      state.status = 'ready';
    } else {
      stopPreview();
      Object.assign(state, { data: null, form: null, status: 'failed' });
    }
    paint();
  }

  // --- wiring ---------------------------------------------------------------

  function onClick(kind, event) {
    const button = event.target?.closest?.('[data-action]');
    if (!button || button.disabled || !state.ctx) return;
    const action = button.dataset.action;
    if (action === `project-rules-add-${kind}`) openForm(kind, null);
    else if (action === 'project-rules-edit') openForm(kind, ruleById(button.dataset.ruleId));
    else if (action === 'project-rules-remove') void remove(button.dataset.ruleId);
    else if (action === 'project-rules-save') void save();
    else if (action === 'project-rules-cancel') closeForm();
  }

  function onKeydown(event) {
    if (!state.form || event.isComposing || !event.target?.closest?.('.permission-rule-form')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeForm();
    } else if (event.key === 'Enter' && event.target.id === formView().COMMAND_ID) {
      event.preventDefault();
      void save();
    }
  }

  function onChange(event) {
    const form = state.form;
    if (!form || form.kind !== 'mcp') return;
    if (event.target.id === formView().SERVER_ID) {
      form.server = event.target.value;
      form.tool = formView().toolsOf(state.data, form.server)[0]?.name || '';
      paint();
    } else if (event.target.id === formView().TOOL_ID) {
      form.tool = event.target.value;
      updateForm();
    }
  }

  function bind(kind, host) {
    if (host.dataset.projectRulesBound === '1') return;
    host.dataset.projectRulesBound = '1';
    state.ctx.segmentedControl.initSegmentedHandlers(host);
    host.addEventListener('click', (event) => onClick(kind, event));
    host.addEventListener('keydown', onKeydown);
    host.addEventListener('change', onChange);
    host.addEventListener('input', (event) => {
      if (!state.form || event.target.id !== formView().COMMAND_ID) return;
      state.form.command = event.target.value;
      schedulePreview();
    });
    host.addEventListener('inv-segmented-change', (event) => {
      if (!state.form) return;
      state.form.decision = event.detail.value;
      updateForm();
    });
  }

  // The two groups go into the card once, after File access. Without the rules API there is nothing to show.
  function attach(options) {
    const textField = options.textField || globalThis.inventory?.textField || globalThis.inventoryTextField
      || (typeof require === 'function' ? require('../inventory/text-field') : null);
    const segmentedControl = options.segmentedControl || globalThis.inventory?.segmentedControl || globalThis.inventorySegmentedControl
      || (typeof require === 'function' ? require('../inventory/segmented-control') : null);
    if (typeof options.api?.listProjectToolRules !== 'function' || !textField || !segmentedControl) {
      state.ctx = null;
      return;
    }
    state.ctx = { ...options, textField, segmentedControl };
    state.hosts = {};
    for (const kind of KINDS) {
      state.hosts[kind] = scope().ensureGroup(options.card, GROUPS[kind].id, GROUPS[kind].headingId, true);
      bind(kind, state.hosts[kind]);
    }
    paint();
  }

  // Another project: open forms close and answers for the old one are dropped.
  function setProject(projectId) {
    if (projectId === state.projectId) return;
    stopPreview();
    Object.assign(state, { projectId, data: null, status: 'idle', form: null, notes: { command: '', mcp: '' } });
    state.version += 1;
    paint();
  }

  return { attach, setProject, load, reset };
});
