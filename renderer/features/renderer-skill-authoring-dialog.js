/* renderer/features/renderer-skill-authoring-dialog.js — Row 281 ("Save what worked as a skill") centered review & edit dialog (UMD, lazy-loaded). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSkillAuthoringDialog = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) {
    return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d;
  };
  const MAX_SKILL_BYTES = 15 * 1024;
  const COMMAND_RE = /^[a-z][a-z0-9-]{0,31}$/;
  const RESERVED_COMMANDS = new Set([
    'help', 'context', 'compact', 'note', 'remember', 'forget', 'memory',
    'image', 'handoff', 'linked', 'activity', 'save-skill',
  ]);
  const utf8Bytes = (text) => (typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(String(text || '')).length : Buffer.byteLength(String(text || ''), 'utf8'));

  function slugify(value) {
    const cleaned = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
    if (!cleaned) return '';
    return (/^[a-z]/.test(cleaned) ? cleaned : `skill-${cleaned}`).slice(0, 32).replace(/-+$/g, '');
  }

  const stringUtils = globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null);
  const { escapeHtml } = stringUtils;

  function uiPrimitives(win) {
    const load = (name, path) => win?.[name] || globalThis[name] || (typeof require === 'function' ? require(path) : null);
    return {
      actionButton: load('inventoryActionButton', '../inventory/action-button'),
      textField: load('inventoryTextField', '../inventory/text-field'),
      segmented: load('inventorySegmentedControl', '../inventory/segmented-control'),
      toggleSwitch: load('inventoryToggleSwitch', '../inventory/toggle-switch')?.toggleSwitch,
      setSanitizedHtml: (win?.stringUtils || stringUtils).setSanitizedHtml,
    };
  }

  function unavailabilityReason(code) {
    const map = {
      no_model_loaded: jt('skills.authoring.reason.noModel', 'No model loaded — write it by hand or load a model first.'),
      chat_busy: jt('skills.authoring.reason.busy', 'Jenny is still replying — wait for the turn to finish or write it by hand.'),
      chat_locked: jt('skills.authoring.reason.locked', 'This chat is in Offline lockdown — switch to a local model to draft with Jenny.'),
      force_local_blocked: jt('skills.authoring.reason.forceLocal', 'Force local is on — switch to a local model to draft with Jenny.'),
      scripted_engine: jt('skills.authoring.reason.scripted', 'Drafting is unavailable on a test engine — write the steps by hand.'),
      sidecar_not_ready: jt('skills.authoring.reason.notReady', 'Backend is starting up — write by hand or try again in a moment.'),
      team_model_active: jt('skills.authoring.reason.teamModel', 'Drafting is unavailable while a Team model is active.'),
      empty_chat: jt('skills.authoring.reason.empty', 'This chat has no messages to draft from yet.'),
    };
    return map[code] || jt('skills.authoring.reason.unavailable', 'Drafting is unavailable right now — write the steps by hand.');
  }

  function estimateSerializedBytes(draft) {
    const pairs = [
      ['name', JSON.stringify(String(draft.name || '').trim())],
      draft.description ? ['description', JSON.stringify(String(draft.description || '').trim())] : null,
      ['command', String(draft.command || '').trim()],
      draft.autoIndex
        ? (draft.whenToUse ? ['whenToUse', JSON.stringify(String(draft.whenToUse || '').trim())] : null)
        : ['autoIndex', 'false'],
    ].filter(Boolean);
    const lines = ['---', ...pairs.map(([k, v]) => k + ': ' + v)];
    const tools = String(draft.allowedTools || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (tools.length) {
      lines.push('allowedTools:');
      for (const tool of tools) lines.push('  - ' + tool);
    }
    lines.push('---', '');
    return utf8Bytes(lines.join('\n') + '\n' + String(draft.instructions || '').trim() + '\n');
  }

  let activeCleanup = null;

  function openSkillAuthoringDialog(options = {}) {
    const win = options.windowRef || globalThis;
    const doc = options.documentRef || win.document;
    const shell = options.shell || win.jennyShell;
    const skillsApi = shell?.skills;
    if (!doc || !skillsApi) return Promise.resolve({ ok: false, reason: 'unavailable' });

    if (typeof activeCleanup === 'function') activeCleanup();

    const mode = options.editingId ? 'edit' : (options.sessionId ? 'chat' : 'new');
    const returnFocusEl = options.returnFocusTo || doc.activeElement || null;
    const ui = uiPrimitives(win);
    const existingEntries = Array.isArray(options.existingEntries) ? options.existingEntries : [];
    const onSaved = typeof options.onSaved === 'function' ? options.onSaved : null;
    const showToast = typeof options.showToastMessage === 'function' ? options.showToastMessage : null;

    const model = {
      mode,
      sessionId: String(options.sessionId || '').trim(),
      editingId: String(options.editingId || '').trim(),
      expectedDigest: '',
      chatTitle: '',
      chatLocked: false,
      scope: options.initialScope === 'project' ? 'project' : 'user',
      scopes: {
        user: { enabled: true, path: '~/.companion/skills', priorCount: 0 },
        project: { available: false, enabled: false, projectId: '', projectName: '', path: '', priorCount: 0 },
      },
      draftStatus: mode === 'chat' ? 'loading' : 'idle', // loading | drafting | drafted | unavailable | error | idle
      draftReason: '',
      draftModel: '',
      draftRequestId: '',
      draft: {
        name: '',
        command: '',
        description: '',
        instructions: '',
        autoIndex: false,
        whenToUse: '',
        allowedTools: '',
      },
      commandTouched: mode === 'edit',
      userEdited: false,
      pendingDraft: null,
      confirmRedraft: false,
      loadingEdit: mode === 'edit',
      moreOpen: false,
      saving: false,
      errors: {},
      formError: '',
      closed: false,
    };

    const backdrop = doc.createElement('div');
    backdrop.className = 'sk-dialog-backdrop';
    backdrop.setAttribute('data-skill-authoring-backdrop', '');
    doc.body.appendChild(backdrop);

    let resolvePromise;
    const donePromise = new Promise((resolve) => { resolvePromise = resolve; });

    function cancelInFlightDraft() {
      if (!model.draftRequestId) return;
      const reqId = model.draftRequestId;
      model.draftRequestId = '';
      if (typeof skillsApi.cancelDraft === 'function') {
        Promise.resolve(skillsApi.cancelDraft(reqId)).catch(() => {});
      }
    }

    function close(result = { ok: false, cancelled: true }) {
      if (model.closed) return;
      model.closed = true;
      cancelInFlightDraft();
      doc.removeEventListener('keydown', onKeydown, true);
      backdrop.remove();
      if (activeCleanup === close) activeCleanup = null;
      try { returnFocusEl?.focus?.({ preventScroll: true }); } catch (_e) { /* noop */ }
      resolvePromise(result);
    }
    activeCleanup = close;

    function validateClient() {
      const errs = {};
      const name = String(model.draft.name || '').trim();
      const command = String(model.draft.command || '').trim().toLowerCase().replace(/^\//, '');
      const instructions = String(model.draft.instructions || '').trim();
      if (!name) errs.name = jt('skills.authoring.err.nameRequired', 'Give the skill a short name.');
      else if (name.length > 80) errs.name = jt('skills.authoring.err.nameLong', 'Keep the name under 80 characters.');
      if (!command) errs.command = jt('skills.authoring.err.cmdRequired', 'Choose a slash command.');
      else if (!COMMAND_RE.test(command)) errs.command = jt('skills.authoring.err.cmdPattern', 'Start with a lowercase letter and use only lowercase letters, numbers, and hyphens (max 32).');
      else if (RESERVED_COMMANDS.has(command)) errs.command = jt('skills.authoring.err.cmdReserved', '/{cmd} is a built-in Jenny command. Pick another command.', { cmd: command });
      else {
        const hit = existingEntries.find((e) => e && e.id !== model.editingId && String(e.command || '').toLowerCase() === command);
        if (hit) errs.command = jt('skills.authoring.err.cmdConflict', '/{cmd} is already used by "{name}".', { cmd: command, name: hit.name || hit.id });
      }
      if (String(model.draft.description || '').trim().length > 240) {
        errs.description = jt('skills.authoring.err.descLong', 'Keep the description under 240 characters.');
      }
      if (!instructions) errs.instructions = jt('skills.authoring.err.bodyRequired', 'Write the steps or guidance Jenny should follow.');
      const bytes = estimateSerializedBytes(model.draft);
      if (bytes > MAX_SKILL_BYTES) {
        errs.instructions = jt('skills.authoring.err.tooLarge', 'Skill file is {kb} KB; keep it at 15.0 KB or less.', { kb: (bytes / 1024).toFixed(1) });
      }
      return { ok: Object.keys(errs).length === 0, errs, bytes };
    }

    function scopeDisclosureText() {
      const slug = String(model.draft.command || 'my-skill').trim() || 'my-skill';
      if (model.scope === 'project') {
        const p = model.scopes.project;
        const rel = `${p.projectName || 'project'}/.jenny/skills/${slug}/SKILL.md`;
        if (p.enabled) return jt('skills.authoring.scope.projectOn', 'Saves to {path}.', { path: rel });
        if (p.priorCount > 0) {
          return jt('skills.authoring.scope.projectOffWithExisting', 'Saves to {path} and turns Project skills on for every project (also enables {count} existing skill(s) in that folder, and the skills other projects keep in theirs).', { path: rel, count: p.priorCount });
        }
        return jt('skills.authoring.scope.projectOff', 'Saves to {path} and turns Project skills on for every project, so the skills other projects keep in their folders load too.', { path: rel });
      }
      const u = model.scopes.user;
      const rel = `~/.companion/skills/${slug}/SKILL.md`;
      if (u.enabled) return jt('skills.authoring.scope.userOn', 'Saves to {path}.', { path: rel });
      if (u.priorCount > 0) {
        return jt('skills.authoring.scope.userOffWithExisting', 'Saves to {path} and turns Personal skills on (also enables {count} existing skill(s) in that folder).', { path: rel, count: u.priorCount });
      }
      return jt('skills.authoring.scope.userOff', 'Saves to {path} and turns Personal skills on.', { path: rel });
    }

    function draftStripHtml() {
      if (model.mode !== 'chat') return '';
      if (model.draftStatus === 'loading' || model.draftStatus === 'drafting') {
        const label = jt('skills.authoring.drafting', 'Drafting from “{title}”…', { title: model.chatTitle || jt('common.chat', 'this chat') });
        return `<div class="sk-draft-bar" data-sk-draft-bar="drafting" role="status" aria-live="polite">`
          + `<span class="sk-draft-bar-left"><span class="status-dot status-dot--active" aria-hidden="true"></span><span>${escapeHtml(label)}</span></span>`
          + ui.actionButton({ id: 'sk-draft-stop', label: jt('common.stop', 'Stop'), variant: 'ghost', size: 'sm', dataset: { 'sk-action': 'stop-draft' } })
          + '</div>';
      }
      if (model.pendingDraft) {
        return `<div class="sk-draft-bar" data-sk-draft-bar="pending" role="status" aria-live="polite">`
          + `<span class="sk-draft-bar-left"><span class="status-dot status-dot--ready" aria-hidden="true"></span><span>${escapeHtml(jt('skills.authoring.draftReadyPreserved', 'Jenny finished a draft while you typed.'))}</span></span>`
          + '<span class="sk-foot-actions">'
          + ui.actionButton({ id: 'sk-draft-apply', label: jt('skills.authoring.applyDraft', 'Apply draft'), variant: 'secondary', size: 'sm', dataset: { 'sk-action': 'apply-pending-draft' } })
          + ui.actionButton({ id: 'sk-draft-dismiss', label: jt('common.dismiss', 'Dismiss'), variant: 'ghost', size: 'sm', dataset: { 'sk-action': 'dismiss-pending-draft' } })
          + '</span></div>';
      }
      if (model.confirmRedraft) {
        return `<div class="sk-draft-bar" data-sk-draft-bar="confirm-redraft" role="group">`
          + `<span class="sk-draft-bar-left"><span>${escapeHtml(jt('skills.authoring.confirmRedraft', 'Replace your edits with a fresh draft?'))}</span></span>`
          + '<span class="sk-foot-actions">'
          + ui.actionButton({ id: 'sk-redraft-go', label: jt('skills.authoring.replaceEdits', 'Replace'), variant: 'secondary', size: 'sm', dataset: { 'sk-action': 'confirm-redraft' } })
          + ui.actionButton({ id: 'sk-redraft-cancel', label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm', dataset: { 'sk-action': 'cancel-redraft' } })
          + '</span></div>';
      }
      if (model.draftStatus === 'drafted') {
        const msg = jt('skills.authoring.drafted', 'Drafted from “{title}” ({model}, off-transcript).', { title: model.chatTitle || jt('common.chat', 'this chat'), model: model.draftModel || 'Jenny' });
        return `<div class="sk-draft-bar" data-sk-draft-bar="drafted" role="status" aria-live="polite">`
          + `<span class="sk-draft-bar-left"><span class="status-dot status-dot--ready" aria-hidden="true"></span><span>${escapeHtml(msg)}</span></span>`
          + ui.actionButton({ id: 'sk-draft-redraft', label: jt('skills.authoring.redraft', 'Redraft'), variant: 'ghost', size: 'sm', dataset: { 'sk-action': 'redraft' } })
          + '</div>';
      }
      if (model.draftStatus === 'unavailable') {
        const reason = unavailabilityReason(model.draftReason);
        return `<div class="sk-draft-bar" data-sk-draft-bar="unavailable">`
          + `<span class="sk-draft-bar-left"><span class="status-dot" aria-hidden="true"></span><span id="sk-draft-reason">${escapeHtml(reason)}</span></span>`
          + ui.actionButton({
            id: 'sk-draft-btn', label: jt('skills.authoring.draftWithJenny', 'Draft with Jenny'), variant: 'secondary', size: 'sm',
            title: reason, attrs: { 'aria-disabled': 'true', 'aria-describedby': 'sk-draft-reason' }, dataset: { 'sk-action': 'redraft' },
          })
          + '</div>';
      }
      if (model.draftStatus === 'error') {
        const errMsg = jt('skills.authoring.draftFailed', 'Jenny couldn’t draft this skill. You can still write it by hand or try again.');
        return `<div class="sk-draft-bar sk-draft-bar--error" data-sk-draft-bar="error" role="alert">`
          + `<span class="sk-draft-bar-left"><span class="status-dot status-dot--error" aria-hidden="true"></span><span>${escapeHtml(errMsg)}</span></span>`
          + ui.actionButton({ id: 'sk-draft-retry', label: jt('common.tryAgain', 'Try again'), variant: 'ghost', size: 'sm', dataset: { 'sk-action': 'redraft' } })
          + '</div>';
      }
      return `<div class="sk-draft-bar" data-sk-draft-bar="idle">`
        + `<span class="sk-draft-bar-left"><span class="status-dot" aria-hidden="true"></span><span>${escapeHtml(jt('skills.authoring.draftStopped', 'Draft stopped — edit by hand or try drafting again.'))}</span></span>`
        + ui.actionButton({ id: 'sk-draft-again', label: jt('skills.authoring.draftWithJenny', 'Draft with Jenny'), variant: 'secondary', size: 'sm', dataset: { 'sk-action': 'redraft' } })
        + '</div>';
    }

    function whereHtml() {
      if (model.mode === 'edit') {
        const label = model.scope === 'project'
          ? jt('skills.authoring.whereProjectNamed', 'This project ({name})', { name: model.scopes.project.projectName || 'project' })
          : jt('skills.authoring.wherePersonal', 'Personal');
        return `<div class="sk-field"><span class="sk-field-label">${escapeHtml(jt('skills.authoring.where', 'Where'))}</span>`
          + `<p class="sk-fixed">${escapeHtml(label)}</p></div>`;
      }
      const hasProj = model.scopes.project.available === true;
      const projLabel = hasProj && model.scopes.project.projectName
        ? jt('skills.authoring.whereProjectNamed', 'This project ({name})', { name: model.scopes.project.projectName })
        : jt('skills.authoring.whereProject', 'This project');
      return `<div class="sk-field"><span class="sk-field-label">${escapeHtml(jt('skills.authoring.where', 'Where'))}</span>`
        + ui.segmented({
          id: 'sk-where', ariaLabel: jt('skills.authoring.where', 'Where'), value: model.scope,
          describedBy: hasProj ? 'sk-scope-note' : 'sk-where-reason',
          options: [
            { value: 'user', label: jt('skills.authoring.wherePersonal', 'Personal') },
            { value: 'project', label: projLabel, disabled: !hasProj },
          ],
        })
        + (hasProj ? '' : `<p class="sk-help" id="sk-where-reason">${escapeHtml(jt('skills.authoring.projectNeedsFolder', '“This project” needs a project with a folder.'))}</p>`)
        + `<p class="sk-help" id="sk-scope-note">${escapeHtml(scopeDisclosureText())}</p>`
        + (model.chatLocked ? `<p class="sk-help" data-sk-locked-note>${escapeHtml(jt('skills.authoring.lockedNote', 'This chat is in Offline lockdown. The saved skill is not: other chats can load it, also with a cloud model.'))}</p>` : '')
        + '</div>';
    }

    function render() {
      if (model.closed) return;
      const bytes = estimateSerializedBytes(model.draft);
      const kb = (bytes / 1024).toFixed(1);
      const overBytes = bytes > MAX_SKILL_BYTES;
      const heading = model.mode === 'edit'
        ? jt('skills.authoring.editHeading', 'Edit {name}', { name: model.draft.name || model.editingId })
        : model.mode === 'chat'
          ? jt('skills.authoring.saveHeading', 'Save as skill')
          : jt('skills.authoring.newHeading', 'New skill');
      const cmdPreview = String(model.draft.command || 'command').trim() || 'command';
      const footHint = model.draft.autoIndex
        ? jt('skills.authoring.footAutoOn', 'Can also be suggested automatically when skill selection is on.')
        : jt('skills.authoring.footManual', 'Runs only when you ask for /{cmd}.', { cmd: cmdPreview });
      const errHtml = (field) => (model.errors[field] ? `<p class="sk-error" id="sk-err-${field}" role="alert">${escapeHtml(model.errors[field])}</p>` : '');

      const html = ''
        + `<div class="sk-dialog" role="dialog" aria-modal="true" aria-labelledby="sk-dialog-title" data-skill-authoring-dialog>`
        + `  <div class="sk-form-head"><h2 id="sk-dialog-title">${escapeHtml(heading)}</h2>`
        + ui.actionButton({ id: 'sk-close', label: '\u00d7', ariaLabel: jt('common.close', 'Close'), title: jt('common.close', 'Close'), variant: 'ghost', size: 'sm', dataset: { 'sk-action': 'close' } })
        + '  </div>'
        + '  <div class="sk-dialog-body">'
        + draftStripHtml()
        + (model.formError ? `<p class="sk-error" role="alert" style="margin-block-end:12px">${escapeHtml(model.formError)}</p>` : '')
        + '    <div class="sk-row-2">'
        + `      <div class="sk-field">`
        + ui.textField({ id: 'sk-name', label: jt('skills.authoring.name', 'Name'), value: model.draft.name, maxLength: 80, describedBy: model.errors.name ? 'sk-err-name' : '', dataset: { 'sk-field': 'name' } })
        + errHtml('name') + '</div>'
        + `      <div class="sk-field"><div class="sk-field-label-row"><span class="sk-field-label">${escapeHtml(jt('skills.authoring.command', 'Command'))}</span><span class="sk-field-meta" data-sk-cmd-preview>${escapeHtml(jt('skills.authoring.typeCommand', 'Type /{cmd}', { cmd: cmdPreview }))}</span></div>`
        + ui.textField({ id: 'sk-command', ariaLabel: jt('skills.authoring.command', 'Command'), value: model.draft.command, maxLength: 32, describedBy: model.errors.command ? 'sk-err-command' : '', dataset: { 'sk-field': 'command' } })
        + errHtml('command') + '</div>'
        + '    </div>'
        + whereHtml()
        + `    <div class="sk-field">`
        + ui.textField({ id: 'sk-description', label: jt('skills.authoring.description', 'One-line description'), value: model.draft.description, maxLength: 240, placeholder: jt('skills.authoring.descriptionPlaceholder', 'What this skill does when you run it'), describedBy: model.errors.description ? 'sk-err-description' : '', dataset: { 'sk-field': 'description' } })
        + errHtml('description') + '</div>'
        + `    <div class="sk-field"><div class="sk-field-label-row"><span class="sk-field-label">${escapeHtml(jt('skills.authoring.instructions', 'Instructions'))}</span><span class="sk-field-meta${overBytes ? ' sk-field-meta--over' : ''}" data-sk-bytes>${escapeHtml(jt('skills.authoring.sizeCounter', '{kb} / 15 KB', { kb }))}</span></div>`
        + ui.textField({ id: 'sk-instructions', ariaLabel: jt('skills.authoring.instructions', 'Instructions'), value: model.draft.instructions, multiline: true, rows: 7, className: 'sk-textarea-field', describedBy: model.errors.instructions ? 'sk-err-instructions' : '', dataset: { 'sk-field': 'instructions' } })
        + errHtml('instructions') + '</div>'
        + `    <details class="sk-more" data-sk-more${model.moreOpen ? ' open' : ''}>`
        + `      <summary>${escapeHtml(jt('skills.authoring.moreOptions', 'More options (Allowed tools, auto-suggest: {state})', { state: model.draft.autoIndex ? jt('common.on', 'On') : jt('common.off', 'Off') }))}</summary>`
        + '      <div class="sk-more-body">'
        + '        <div class="sk-auto-row">'
        + `          <div><span class="sk-field-label">${escapeHtml(jt('skills.authoring.autoSuggestLabel', 'Let Jenny suggest this skill automatically'))}</span>`
        + `          <p class="sk-help">${escapeHtml(jt('skills.authoring.autoSuggestHelp', 'Off by default: runs only when you type /{cmd} or pick it in Ctrl+K.', { cmd: cmdPreview }))}</p></div>`
        + (ui.toggleSwitch?.({ id: 'sk-auto-index', checked: model.draft.autoIndex, label: jt('skills.authoring.autoSuggestLabel', 'Let Jenny suggest this skill automatically') }) || '')
        + '        </div>'
        + `        <div class="sk-field">`
        + ui.textField({ id: 'sk-when', label: jt('skills.authoring.whenToUse', 'When to use'), value: model.draft.whenToUse, maxLength: 240, disabled: !model.draft.autoIndex, hint: model.draft.autoIndex ? '' : jt('skills.authoring.whenOnlyAuto', 'Used only when automatic suggestion is on.'), dataset: { 'sk-field': 'whenToUse' } })
        + '</div>'
        + `        <div class="sk-field">`
        + ui.textField({ id: 'sk-tools', label: jt('skills.authoring.allowedTools', 'Allowed tools (optional, comma-separated)'), value: model.draft.allowedTools, placeholder: jt('skills.authoring.allowedToolsPlaceholder', 'Leave blank to use any tool in the chat'), describedBy: model.errors.allowedTools ? 'sk-err-allowedTools' : '', dataset: { 'sk-field': 'allowedTools' } })
        + errHtml('allowedTools') + '</div>'
        + '      </div>'
        + '    </details>'
        + '  </div>'
        + '  <div class="sk-form-foot">'
        + `    <span class="sk-help" style="margin:0" data-sk-foot-hint>${escapeHtml(footHint)}</span>`
        + '    <div class="sk-foot-actions">'
        + ui.actionButton({ id: 'sk-cancel', label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm', dataset: { 'sk-action': 'close' } })
        + ui.actionButton({
          id: 'sk-save', label: model.saving ? jt('common.saving', 'Saving…') : jt('skills.authoring.saveSkill', 'Save skill'),
          variant: 'primary', size: 'sm', disabled: model.saving || model.loadingEdit, ariaBusy: model.saving, dataset: { 'sk-action': 'save' },
        })
        + '    </div>'
        + '  </div>'
        + '</div>';
      ui.setSanitizedHtml(backdrop, html, {
        config: { ADD_ATTR: ['open', 'hidden', 'dir', 'aria-invalid', 'aria-describedby', 'aria-busy', 'aria-disabled', 'aria-modal', 'aria-labelledby', 'aria-label', 'aria-checked', 'role', 'tabindex'] },
      });
      for (const field of Object.keys(model.errors)) {
        backdrop.querySelector(`[data-sk-field="${field}"]`)?.setAttribute('aria-invalid', 'true');
      }
    }

    function syncLiveReadouts() {
      const cmd = String(model.draft.command || 'command').trim() || 'command';
      const preview = backdrop.querySelector('[data-sk-cmd-preview]');
      if (preview) preview.textContent = jt('skills.authoring.typeCommand', 'Type /{cmd}', { cmd });
      const scopeNote = backdrop.querySelector('#sk-scope-note');
      if (scopeNote) scopeNote.textContent = scopeDisclosureText();
      const foot = backdrop.querySelector('[data-sk-foot-hint]');
      if (foot && !model.draft.autoIndex) foot.textContent = jt('skills.authoring.footManual', 'Runs only when you ask for /{cmd}.', { cmd });
      const bytesEl = backdrop.querySelector('[data-sk-bytes]');
      if (bytesEl) {
        const bytes = estimateSerializedBytes(model.draft);
        bytesEl.textContent = jt('skills.authoring.sizeCounter', '{kb} / 15 KB', { kb: (bytes / 1024).toFixed(1) });
        bytesEl.classList.toggle('sk-field-meta--over', bytes > MAX_SKILL_BYTES);
      }
    }

    function applyDraftValues(draftObj, modelName) {
      model.draftStatus = 'drafted';
      model.draftModel = String(modelName || '');
      model.pendingDraft = null;
      model.confirmRedraft = false;
      model.draft.name = draftObj.name || model.draft.name;
      model.draft.command = draftObj.command || slugify(model.draft.name);
      model.draft.description = draftObj.description || '';
      model.draft.instructions = draftObj.instructions || '';
      model.draft.allowedTools = Array.isArray(draftObj.allowedTools) ? draftObj.allowedTools.join(', ') : '';
      model.draft.autoIndex = false;
      model.userEdited = false;
      model.errors = {};
    }

    async function runDraft({ forceApply = false } = {}) {
      if (model.mode !== 'chat' || !model.sessionId || typeof skillsApi.draftFromChat !== 'function') return;
      cancelInFlightDraft();
      const reqId = `skill_draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      model.draftRequestId = reqId;
      model.draftStatus = 'drafting';
      model.draftReason = '';
      model.pendingDraft = null;
      model.confirmRedraft = false;
      render();
      try {
        const result = await skillsApi.draftFromChat({ sessionId: model.sessionId, requestId: reqId });
        if (model.closed || model.draftRequestId !== reqId) return;
        model.draftRequestId = '';
        if (result?.ok === true && result.draft) {
          if (model.userEdited && !forceApply) {
            model.pendingDraft = { draft: result.draft, model: String(result.model || '') };
            model.draftStatus = 'idle';
            render();
            return;
          }
          applyDraftValues(result.draft, result.model);
          render();
          backdrop.querySelector('#sk-name')?.focus?.();
          return;
        }
        const reason = String(result?.reason || '');
        if (reason === 'cancelled') {
          model.draftStatus = 'idle';
        } else if (['no_model_loaded', 'chat_busy', 'chat_locked', 'force_local_blocked', 'scripted_engine', 'sidecar_not_ready', 'team_model_active', 'empty_chat'].includes(reason)) {
          model.draftStatus = 'unavailable';
          model.draftReason = reason;
        } else {
          model.draftStatus = 'error';
        }
        render();
      } catch (_err) {
        if (model.closed || model.draftRequestId !== reqId) return;
        model.draftRequestId = '';
        model.draftStatus = 'error';
        render();
      }
    }

    async function handleSave() {
      if (model.saving) return;
      const check = validateClient();
      if (!check.ok) {
        model.errors = check.errs;
        model.formError = '';
        render();
        const firstField = Object.keys(check.errs)[0];
        backdrop.querySelector(`[data-sk-field="${firstField}"]`)?.focus?.();
        return;
      }
      model.saving = true;
      model.errors = {};
      model.formError = '';
      render();
      try {
        const payload = {
          scope: model.scope,
          ...(model.sessionId ? { session_id: model.sessionId } : {}),
          ...(model.scopes.project.projectId && !model.sessionId ? { project_id: model.scopes.project.projectId } : {}),
          ...(model.editingId ? { editingId: model.editingId, expectedDigest: model.expectedDigest } : {}),
          draft: {
            name: model.draft.name,
            command: model.draft.command,
            description: model.draft.description,
            instructions: model.draft.instructions,
            autoIndex: model.draft.autoIndex === true,
            whenToUse: model.draft.autoIndex ? model.draft.whenToUse : '',
            allowedTools: String(model.draft.allowedTools || ''),
          },
        };
        const result = await skillsApi.save(payload);
        if (model.closed) return;
        model.saving = false;
        if (result?.ok === true) {
          const cmd = result.skill?.command || model.draft.command;
          if (onSaved) onSaved(result);
          if (showToast) {
            showToast(jt('skills.authoring.savedToast', 'Saved /{cmd}', { cmd }), {
              title: jt('skills.notifications.title', 'Skills'),
              tone: 'success',
              ...(typeof options.onUseSkill === 'function' ? {
                actions: [{
                  id: 'skills-use-saved',
                  label: jt('skills.authoring.useCommand', 'Use /{cmd}', { cmd }),
                  onClick: () => options.onUseSkill(result.skill),
                }],
              } : {}),
            });
          }
          close({ ok: true, skill: result.skill, scopeActivated: result.scopeActivated === true });
          return;
        }
        model.errors = result?.errors && typeof result.errors === 'object' ? result.errors : {};
        if (model.errors.allowedTools) model.moreOpen = true;
        model.formError = Object.keys(model.errors).length ? '' : String(result?.message || jt('skills.authoring.saveFailed', 'Could not save this skill.'));
        render();
        const firstErr = Object.keys(model.errors)[0];
        if (firstErr) backdrop.querySelector(`[data-sk-field="${firstErr}"]`)?.focus?.();
      } catch (error) {
        if (model.closed) return;
        model.saving = false;
        model.formError = String(error?.message || jt('skills.authoring.saveFailed', 'Could not save this skill.'));
        render();
      }
    }

    backdrop.addEventListener('input', (event) => {
      const el = event.target?.closest?.('[data-sk-field]');
      if (!el) return;
      const field = el.dataset.skField;
      model.draft[field] = el.value;
      model.userEdited = true;
      if (field === 'command') model.commandTouched = true;
      if (field === 'name' && !model.commandTouched && model.mode !== 'edit') {
        model.draft.command = slugify(el.value);
        const cmdEl = backdrop.querySelector('#sk-command');
        if (cmdEl) cmdEl.value = model.draft.command;
      }
      if (model.errors[field]) {
        delete model.errors[field];
        el.removeAttribute('aria-invalid');
        backdrop.querySelector(`#sk-err-${field}`)?.remove();
      }
      syncLiveReadouts();
    });

    backdrop.addEventListener('toggle', (event) => {
      if (event.target?.matches?.('[data-sk-more]')) model.moreOpen = event.target.open;
    }, true);

    backdrop.addEventListener('inv-segmented-change', (event) => {
      if (event.detail?.id === 'sk-where' && (event.detail.value === 'user' || event.detail.value === 'project')) {
        model.scope = event.detail.value;
        syncLiveReadouts();
      }
    });

    backdrop.addEventListener('inv-toggle-change', (event) => {
      if (event.detail?.id === 'sk-auto-index') {
        model.draft.autoIndex = event.detail.checked === true;
        model.moreOpen = true;
        render();
        backdrop.querySelector('[data-inv-toggle="sk-auto-index"]')?.focus?.();
      }
    });

    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop && !model.userEdited) {
        close();
        return;
      }
      const btn = event.target?.closest?.('[data-sk-action]');
      if (!btn || btn.getAttribute('aria-disabled') === 'true' || btn.disabled) return;
      const action = btn.dataset.skAction;
      if (action === 'close') close();
      else if (action === 'save') void handleSave();
      else if (action === 'stop-draft') { cancelInFlightDraft(); model.draftStatus = 'idle'; render(); }
      else if (action === 'apply-pending-draft' && model.pendingDraft) {
        applyDraftValues(model.pendingDraft.draft, model.pendingDraft.model);
        render();
        backdrop.querySelector('#sk-name')?.focus?.();
      } else if (action === 'dismiss-pending-draft') {
        model.pendingDraft = null;
        render();
      } else if (action === 'confirm-redraft') {
        void runDraft({ forceApply: true });
      } else if (action === 'cancel-redraft') {
        model.confirmRedraft = false;
        render();
      } else if (action === 'redraft') {
        const hasContent = Boolean(String(model.draft.instructions || '').trim() || String(model.draft.description || '').trim());
        if (model.userEdited && hasContent) {
          model.confirmRedraft = true;
          render();
        } else {
          void runDraft({ forceApply: true });
        }
      }
    });

    function onKeydown(event) {
      if (model.closed) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        // Edits are not dropped by one key: the first Escape goes to Cancel, the next one leaves.
        const cancel = model.userEdited ? [...backdrop.querySelectorAll('[data-sk-action="close"]')].pop() : null;
        if (cancel && doc.activeElement !== cancel) cancel.focus();
        else close();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        void handleSave();
        return;
      }
      if (event.key === 'Tab') {
        const focusables = [...backdrop.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), summary, [tabindex="0"]')];
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    }
    doc.addEventListener('keydown', onKeydown, true);

    render();
    backdrop.querySelector('#sk-name')?.focus?.();

    (async () => {
      try {
        if (model.mode === 'edit') {
          const res = await skillsApi.readForEdit({ id: model.editingId });
          if (model.closed) return;
          model.loadingEdit = false;
          if (!res?.ok || !res.skill) {
            model.formError = String(res?.message || jt('skills.authoring.loadFailed', 'Could not load that skill for editing.'));
            render();
            return;
          }
          model.scope = res.skill.scope === 'project' ? 'project' : 'user';
          if (res.skill.projectName) model.scopes.project.projectName = res.skill.projectName;
          model.expectedDigest = String(res.skill.digest || '');
          model.draft = {
            name: res.skill.draft.name || '',
            command: res.skill.draft.command || '',
            description: res.skill.draft.description || '',
            instructions: res.skill.draft.instructions || '',
            autoIndex: res.skill.draft.autoIndex === true,
            whenToUse: res.skill.draft.whenToUse || '',
            allowedTools: Array.isArray(res.skill.draft.allowedTools) ? res.skill.draft.allowedTools.join(', ') : '',
          };
          render();
          backdrop.querySelector('#sk-name')?.focus?.();
          return;
        }
        const prep = typeof skillsApi.prepareDraft === 'function'
          ? await skillsApi.prepareDraft({ sessionId: model.sessionId })
          : { ok: true, scopes: model.scopes, draftAvailability: { available: false, reason: 'no_chat' }, starter: model.draft };
        if (model.closed) return;
        if (!prep?.ok) {
          model.formError = String(prep?.message || jt('skills.authoring.prepareFailed', 'Skill authoring is not available right now.'));
          model.draftStatus = 'idle';
          render();
          return;
        }
        if (prep.scopes) model.scopes = prep.scopes;
        if (model.scope === 'project' && !model.scopes.project?.available) model.scope = 'user';
        model.chatTitle = String(prep.chatTitle || '');
        model.chatLocked = prep.chatLocked === true;
        if (prep.starter) {
          model.draft.name = prep.starter.name || '';
          model.draft.command = prep.starter.command || '';
          model.draft.allowedTools = Array.isArray(prep.starter.allowedTools) ? prep.starter.allowedTools.join(', ') : '';
        }
        if (model.mode === 'chat') {
          if (prep.draftAvailability?.available === true) {
            void runDraft();
            return;
          }
          model.draftStatus = 'unavailable';
          model.draftReason = String(prep.draftAvailability?.reason || 'unavailable');
        }
        render();
        backdrop.querySelector('#sk-name')?.focus?.();
      } catch (_err) {
        if (model.closed) return;
        model.draftStatus = model.mode === 'chat' ? 'error' : 'idle';
        render();
      }
    })();

    return donePromise;
  }

  return {
    estimateSerializedBytes,
    openSkillAuthoringDialog,
    slugify,
    unavailabilityReason,
  };
});
