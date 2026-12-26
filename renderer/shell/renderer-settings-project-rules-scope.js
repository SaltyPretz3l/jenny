/* renderer/shell/renderer-settings-project-rules-scope.js - Settings > Permissions > Rules for one project (row 252).
 * The one Project select of File access, Terminal commands and MCP tools, plus the two helpers those groups share:
 * placing a group in the card and repainting one without losing focus or the caret.
 * The groups are painted by their own modules; this one only says which project they are about. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsProjectRulesScope = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const GROUP_ID = 'permissionsProjectRulesGroup';
  const HEADING_ID = 'permissionsProjectRulesHeading';
  const SELECT_ID = 'file-access-project';

  const state = { projects: null, projectId: '', version: 0, host: null, ctx: null };

  function slots() {
    return globalThis.rendererSettingsV2Surfaces
      || (typeof require === 'function' ? require('./renderer-settings-v2-surfaces') : null);
  }

  function reset() {
    Object.assign(state, { projects: null, projectId: '', host: null, ctx: null });
    state.version += 1;
  }

  const selected = () => (state.projects || []).find((project) => project.id === state.projectId) || null;

  // A settings group of the card: before Project hooks and Saved rules, in the order the groups are first asked for.
  function ensureGroup(card, id, headingId, isList) {
    let host = card.querySelector(`#${id}`);
    if (host) return host;
    host = card.ownerDocument.createElement('div');
    host.id = id;
    host.className = 'settings-group';
    if (isList) host.classList.add('file-access-group'); // the lists share File access's row styles
    host.setAttribute('role', 'group');
    host.setAttribute('aria-labelledby', headingId);
    const before = card.querySelector('#permissionsProjectHooksGroup')
      || card.querySelector('#permissionsRulesHeading')?.closest('.settings-group');
    if (before && before.parentNode) before.parentNode.insertBefore(host, before); else card.appendChild(host);
    return host;
  }

  // The same control in a repainted group: by id, else by its action and the record it acts on.
  function focusKey(element) {
    if (element.id) return (other) => other.id === element.id;
    const { action, ruleId, exclusionId } = element.dataset;
    if (!action) return null;
    return (other) => other.dataset.action === action && other.dataset.ruleId === ruleId && other.dataset.exclusionId === exclusionId;
  }

  function repaint(host, markup) {
    if (!host) return;
    const active = host.ownerDocument.activeElement;
    const match = active && host.contains(active) ? focusKey(active) : null;
    const caret = match && active.tagName === 'INPUT' ? [active.selectionStart, active.selectionEnd] : null;
    if (!slots().paintSlot(host, markup) || !match) return;
    const next = [...host.querySelectorAll('[id], [data-action]')].find(match);
    if (!next) return;
    next.focus();
    if (caret) next.setSelectionRange(caret[0], caret[1]);
  }

  // A caller changed the group's DOM by hand: its next repaint writes unconditionally.
  const touched = (host) => slots().forgetSlot(host);

  function markup() {
    const { escapeHtml, selectField } = state.ctx;
    const projects = state.projects || [];
    const unread = state.projects === null;
    const none = !unread && !projects.length;
    const label = jt('settings.fileAccess.project', 'Project');
    const options = none
      ? [{ value: '', label: jt('settings.fileAccess.noProject', 'No project has a folder yet') }]
      : projects.map((project) => ({ value: project.id, label: `${project.name} · ${project.root_path}` }));
    return `<h4 class="settings-group-heading" id="${HEADING_ID}">${escapeHtml(jt('settings.projectRules.heading', 'Rules for one project'))}</h4>`
      + `<p class="settings-group-copy">${escapeHtml(jt('settings.projectRules.description', 'The three lists below apply only in this project\'s chats.'))}</p>`
      + `<div class="file-access-scope">${escapeHtml(jt('settings.fileAccess.scope', 'This computer'))}</div>`
      + selectField({ id: SELECT_ID, label, ariaLabel: label, value: state.projectId, options, disabled: none || unread })
      + (none
        ? `<div class="settings-note">${escapeHtml(jt('settings.fileAccess.noProjectHelp', 'A rule belongs to one project. Create a project with a folder in Settings › Projects first.'))}</div>`
        : '');
  }

  const paint = () => { if (state.ctx) repaint(state.host, markup()); };

  function bind(host) {
    if (host.dataset.projectRulesBound === '1') return;
    host.dataset.projectRulesBound = '1';
    host.addEventListener('change', (event) => {
      if (event.target?.id !== SELECT_ID) return;
      const projectId = event.target.value;
      if (projectId === state.projectId || !(state.projects || []).some((project) => project.id === projectId)) return;
      state.projectId = projectId;
      state.ctx?.onChange();
    });
  }

  // ctx: { card, escapeHtml, selectField, onChange }
  function attach(ctx) {
    state.ctx = ctx;
    state.host = ensureGroup(ctx.card, GROUP_ID, HEADING_ID, false);
    bind(state.host);
    paint();
  }

  // Lists the projects with a folder and keeps the choice. False when a newer call owns the answer.
  async function load(projectsApi, activeProjectId) {
    const version = ++state.version;
    let listed;
    try { listed = await projectsApi?.list?.(); } catch (_error) { listed = null; }
    if (version !== state.version) return false;
    state.projects = (Array.isArray(listed?.projects) ? listed.projects : [])
      .filter((project) => project && project.id && typeof project.root_path === 'string' && project.root_path.trim());
    if (!state.projects.some((project) => project.id === state.projectId)) {
      const preferred = state.projects.find((project) => project.id === activeProjectId) || state.projects[0];
      state.projectId = preferred ? preferred.id : '';
    }
    paint();
    return true;
  }

  // --- what the groups say the same way ---------------------------------------

  const errorText = (error) => String((error && (error.message || error.code)) || jt('settings.fileAccess.errorUnknown', 'Something went wrong.'));
  const staleText = () => jt('settings.fileAccess.stale', 'The list changed. Try again.');
  const saveFailedText = (error) => jt('settings.fileAccess.saveFailed', 'Couldn\'t save: {message}', { message: errorText(error) });
  const removeFailedText = (error) => jt('settings.fileAccess.removeFailed', 'Couldn\'t remove: {message}', { message: errorText(error) });

  const warnChip = (escapeHtml, text) => '<span class="file-access-review"><span class="status-dot status-dot--warn" aria-hidden="true"></span>'
    + `${escapeHtml(text)}</span>`;
  const reviewChip = (escapeHtml) => warnChip(escapeHtml, jt('settings.fileAccess.needsReview', 'Needs review'));

  // A removal's toast; Undo works once.
  function undoToast(showToast, message, id, onUndo) {
    if (typeof showToast !== 'function') return;
    let done = false;
    showToast(message, {
      tone: 'info',
      actions: [{ id, label: jt('common.undo', 'Undo'), kind: 'primary', onClick: () => {
        if (done) return;
        done = true;
        void onUndo();
      } }],
    });
  }

  return {
    attach, load, reset, selected, ensureGroup, repaint, touched,
    errorText, staleText, saveFailedText, removeFailedText, warnChip, reviewChip, undoToast,
    paintSlot: (element, markup) => slots().paintSlot(element, markup),
    projects: () => state.projects,
    projectId: () => state.projectId,
  };
});
