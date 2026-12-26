/* renderer/shell/renderer-settings-project-hooks.js - Settings > Permissions > Project hooks (row 244).
 * One group after File access, before Saved rules: the scripts a project's .jenny/hooks.json lists. The owner reviews
 * a hook's command and files in place, trusts exactly that, switches it off or confirms its removal.
 * Everything shown comes from a project file a model can write: all of it is escaped, and no selector is built from it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsProjectHooks = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const defaultEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const CACHE_MS = 5000;
  const GROUP_ID = 'permissionsProjectHooksGroup';
  const SELECT_ID = 'project-hooks-project';
  const LABEL_ID = 'project-hooks-review-label';

  // `known`: describe (or an empty project list) has answered, so the group may be on the card without flashing
  // for someone who has the feature switched off.
  const INITIAL = { projects: null, projectId: '', data: null, review: null, status: 'idle', known: false,
    disabled: false, active: false, fetchedAt: 0, note: '', busy: false, ctx: null, host: null, inFlight: null };
  const state = { ...INITIAL, version: 0 };

  function resetProjectHooksCache() {
    Object.assign(state, INITIAL);
    state.version += 1;
  }

  function slots() {
    return globalThis.rendererSettingsV2Surfaces || (typeof require === 'function' ? require('./renderer-settings-v2-surfaces') : null);
  }

  const failedText = () => jt('settings.projectHooks.actionFailed', 'That didn\'t work. Try again.');
  const changedText = () => jt('settings.projectHooks.changedWhileLooking', 'It changed while you were looking. Check it again.');

  const INVALID_REASONS = {
    unknown_key: () => jt('settings.projectHooks.reasonUnknownKey', 'a setting Jenny does not know'), bad_json: () => jt('settings.projectHooks.reasonBadJson', 'it is not valid JSON'),
    bad_version: () => jt('settings.projectHooks.reasonBadVersion', 'its version must be 1'), duplicate_id: () => jt('settings.projectHooks.reasonDuplicateId', 'two hooks share a name'),
    too_many_hooks: () => jt('settings.projectHooks.reasonTooManyHooks', 'more than 16 hooks'), too_large: () => jt('settings.projectHooks.reasonTooLarge', 'the file is too large'),
    unsafe_path: () => jt('settings.projectHooks.reasonUnsafePath', 'it is a link, not a plain file'), bad_matcher: () => jt('settings.projectHooks.reasonMatcher', 'its matcher'),
    matcher_not_allowed: () => jt('settings.projectHooks.reasonMatcher', 'its matcher'), bad_command: () => jt('settings.projectHooks.reasonCommand', 'its command'),
    bad_files: () => jt('settings.projectHooks.reasonFiles', 'its files list'), bad_event: () => jt('settings.projectHooks.reasonEvent', 'its event'),
    bad_id: () => jt('settings.projectHooks.reasonId', 'its id'), bad_timeout: () => jt('settings.projectHooks.reasonTimeout', 'its time limit'),
  };

  function invalidReason(code) { return Object.hasOwn(INVALID_REASONS, code) ? INVALID_REASONS[code]() : jt('settings.projectHooks.reasonOther', 'it can\'t be read'); }

  function codeText(code) {
    if (code === 'unlisted_file') return jt('settings.projectHooks.codeUnlistedFile', 'It uses a project file that is not in its files list.');
    if (code === 'bad_program') return jt('settings.projectHooks.codeBadProgram', 'Its program must be on PATH, a full path, or a listed file.');
    return jt('settings.projectHooks.codeUnreadable', 'One of its files can\'t be read.');
  }

  function whenText(hook) {
    if (hook.event === 'turn_end') return jt('settings.projectHooks.whenTurnEnd', 'When a reply ends');
    if (hook.event === 'session_start') return jt('settings.projectHooks.whenSessionStart', 'When a chat starts');
    const before = hook.event === 'pre_tool';
    const tools = String(hook.matcher || '').split('|').join(', ');
    if (hook.matcher === '*') return before ? jt('settings.projectHooks.beforeEveryTool', 'Before every tool') : jt('settings.projectHooks.afterEveryTool', 'After every tool');
    return before ? jt('settings.projectHooks.beforeTools', 'Before {tools}', { tools }) : jt('settings.projectHooks.afterTools', 'After {tools}', { tools });
  }

  function agoText(at) {
    const minutes = Math.round((Date.now() - at) / 60000);
    if (!(minutes >= 1)) return jt('settings.projectHooks.justNow', 'just now');
    const [value, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day'];
    return new Intl.RelativeTimeFormat(state.host.ownerDocument.documentElement.lang || 'en').format(-value, unit);
  }

  function runProblem(code) {
    if (code === 'timeout' || code === 'total_timeout') return jt('settings.projectHooks.runTimeout', 'it took too long');
    if (code === 'exit_code') return jt('settings.projectHooks.runExitCode', 'it ended with an error');
    if (code === 'bad_answer' || code === 'output_too_large') return jt('settings.projectHooks.runBadAnswer', 'its answer was not one Jenny understands');
    if (code === 'not_found') return jt('settings.projectHooks.runNotFound', 'its program was not found');
    if (code === 'needs_shell') return jt('settings.projectHooks.runNeedsShell', 'a .cmd or .bat file needs a shell as its program');
    if (code === 'outside_container') return jt('settings.projectHooks.runOutsideContainer', 'the dev container cannot see its folder');
    if (code === 'unlisted_file') return jt('settings.projectHooks.runUnlisted', 'the chat\'s folder has a file it names that is not in its files list');
    if (code === 'cancelled' || code === 'closed') return jt('settings.projectHooks.runStopped', 'it was stopped');
    return jt('settings.projectHooks.runNotStarted', 'it could not start');
  }

  // How a trusted hook's last run since Jenny started went.
  function lastRunText(run) {
    const ago = agoText(run.at);
    if (run.result === 'failed') return jt('settings.projectHooks.lastRunFailed', 'Last run {ago} failed: {reason}', { ago, reason: runProblem(run.code) });
    return jt('settings.projectHooks.lastRun', 'On, last run {ago}, {seconds} s', { ago, seconds: (run.duration_ms / 1000).toFixed(1) });
  }

  function statusText({ off, status, event, last_run: lastRun }) {
    const guard = event === 'pre_tool';
    if (off) return jt('settings.projectHooks.off', 'Off');
    if (status === 'trusted' && lastRun) return lastRunText(lastRun);
    if (status === 'trusted') return jt('settings.projectHooks.on', 'On');
    if (status === 'new') return jt('settings.projectHooks.statusNew', 'New, does not run yet');
    if (status === 'changed') return guard ? jt('settings.projectHooks.changedGuard', 'Changed, so these steps ask you first') : jt('settings.projectHooks.changed', 'Changed, does not run');
    if (status === 'removed') return guard ? jt('settings.projectHooks.removedGuard', 'Removed from the file, so these steps still ask you first') : jt('settings.projectHooks.removed', 'Removed from the file');
    return guard ? jt('settings.projectHooks.unreadableGuard', 'Can\'t be read, so these steps ask you first') : jt('settings.projectHooks.unreadable', 'Can\'t be read, does not run');
  }

  function rowButtons(hook, open) {
    const id = hook.id;
    const button = (action, label, ariaLabel, extra) => state.ctx.actionButton({
      id: `project-hooks-${action}`, label, ariaLabel, variant: 'secondary', size: 'sm', dataset: { 'hook-id': id }, ...extra,
    });
    if (hook.status === 'removed') {
      return button('remove', jt('settings.projectHooks.confirmRemoval', 'Confirm removal'), jt('settings.projectHooks.confirmRemovalAria', 'Confirm removal of {id}', { id }));
    }
    const view = hook.status === 'trusted';
    const blocked = !view && (hook.reviewable === false || hook.status === 'unreadable');
    const first = button('open', view ? jt('settings.projectHooks.view', 'View') : jt('settings.projectHooks.review', 'Review'),
      view ? jt('settings.projectHooks.viewAria', 'View {id}', { id }) : jt('settings.projectHooks.reviewAria', 'Review {id}', { id }),
      { ariaExpanded: open, disabled: blocked, title: blocked ? jt('settings.projectHooks.fixFirst', 'Fix the hook in hooks.json first') : '' });
    return first + (hook.off
      ? button('toggle', jt('settings.projectHooks.turnOn', 'Turn on'), jt('settings.projectHooks.turnOnAria', 'Turn on {id}', { id }))
      : button('toggle', jt('settings.projectHooks.turnOff', 'Turn off'), jt('settings.projectHooks.turnOffAria', 'Turn off {id}', { id })));
  }

  function rowMarkup(hook) {
    const { escapeHtml } = state.ctx;
    const open = state.review?.id === hook.id;
    const marker = !hook.off && hook.status !== 'trusted' ? '<span class="file-access-review"><span class="status-dot status-dot--warn" aria-hidden="true"></span>' + escapeHtml(jt('settings.projectHooks.needsReview', 'Needs review')) + '</span>' : '';
    return `<div class="tools-approval-rule file-access-rule hk-rule" data-hook-id="${escapeHtml(hook.id)}">`
      + `<div class="tools-approval-rule-text"><span class="tools-approval-rule-label"${open ? ` id="${LABEL_ID}"` : ''}>${escapeHtml(hook.id)}</span>`
      + `<span class="tools-approval-rule-detail">${escapeHtml(`${whenText(hook)} · ${statusText(hook)}`)}</span>`
      + (hook.code ? `<span class="tools-approval-rule-detail">${escapeHtml(codeText(hook.code))}</span>` : '')
      + `</div><div class="file-access-rule-actions">${marker}${rowButtons(hook, open)}</div></div>`
      + (open ? reviewMarkup(hook) : '');
  }

  function reviewMarkup(hook) {
    const { escapeHtml, actionButton } = state.ctx;
    const { status, data, changed } = state.review;
    const note = (text) => `<p class="hk-review-note">${escapeHtml(text)}</p>`;
    const label = (text) => `<p class="hk-review-label">${escapeHtml(text)}</p>`;
    // The parser drops one newline after <pre>, so one is added to keep the file's own.
    const code = (text) => `<pre class="hk-code" tabindex="0">\n${escapeHtml(text)}</pre>`;
    const close = actionButton({ id: 'project-hooks-close', label: jt('settings.projectHooks.close', 'Close'), variant: 'ghost', size: 'sm' });
    let body = changed ? note(changedText()) : '';
    let trust = '';
    if (status === 'loading') body += note(jt('settings.projectHooks.loading', 'Loading the hook…'));
    else if (status === 'failed') body += note(jt('settings.projectHooks.reviewFailed', 'The hook could not be read.'));
    else {
      if (hook.status === 'changed' && hook.event === 'pre_tool') { body += note(jt('settings.projectHooks.changedGuardNote', 'This hook changed since you trusted it. Until you review it, the steps it checked ask you first.')); }
      body += label(jt('settings.projectHooks.runs', 'Runs')) + code((data.command || []).join('\n'))
        + note(jt('settings.projectHooks.timeout', 'Stops after {seconds} s', { seconds: data.timeout_seconds }))
        + (data.files || []).map((file) => label(file.path) + (typeof file.text === 'string' ? code(file.text)
          : note(jt('settings.projectHooks.notText', 'This file is not text, so it can\'t be shown.')))).join('')
        + note(jt('settings.projectHooks.sandboxNote', 'It runs as you, on this PC, with no sandbox. If a dev container is open, it runs there. Trust covers exactly what is shown; Jenny cannot check what the script loads or starts.'))
        + note(jt('settings.projectHooks.projectCodeNote', 'Tools such as formatters and linters load settings and plugins from the project, and Jenny can edit those files. While the command sandbox is on, hooks that run after a step or a reply are skipped.'));
      if (hook.status !== 'trusted') { trust = actionButton({ id: 'project-hooks-trust', label: jt('settings.projectHooks.trust', 'Trust this hook'), variant: 'primary', size: 'sm' }); }
    }
    return `<div class="hk-review" role="group" aria-labelledby="${LABEL_ID}">${body}<div class="settings-actions">${trust}${close}</div></div>`;
  }

  function invalidMarkup(problem, hooks) {
    const { escapeHtml } = state.ctx;
    const reason = invalidReason(problem?.code);
    let text = problem?.hook_id
      ? jt('settings.projectHooks.invalidHook', 'No hook runs: “{id}” in .jenny/hooks.json has a mistake ({reason}).', { id: problem.hook_id, reason })
      : jt('settings.projectHooks.invalidFile', 'No hook runs: .jenny/hooks.json has a mistake ({reason}).', { reason });
    if (hooks.some((hook) => hook.event === 'pre_tool' && !hook.off)) { text += ` ${jt('settings.projectHooks.guardsAsk', 'Steps a trusted guard checked ask you first.')}`; }
    return `<div class="settings-note hk-invalid"><span class="status-dot status-dot--warn" aria-hidden="true"></span> ${escapeHtml(text)}</div>`;
  }

  function listMarkup() {
    const { escapeHtml, actionButton } = state.ctx;
    const note = (text) => `<div class="settings-note">${escapeHtml(text)}</div>`;
    const data = state.data;
    let inner = '';
    if (state.status === 'failed') inner = note(jt('settings.projectHooks.loadFailed', 'Hooks could not be loaded.'));
    else if (data) {
      inner = (data.state === 'invalid' ? invalidMarkup(data.problem, data.hooks) : '') + data.hooks.map(rowMarkup).join('');
      if (data.state === 'none') {
        inner += note(jt('settings.projectHooks.none', 'No hooks in this project. Hooks are listed in .jenny/hooks.json.'))
          + '<div class="settings-actions">' + actionButton({ id: 'project-hooks-starter', label: jt('settings.projectHooks.createStarter', 'Create a starter hook'), variant: 'secondary', size: 'sm' }) + '</div>';
      }
    }
    return `<div class="tools-approval-rules file-access-list" aria-live="polite">${inner}</div>` + (state.note ? note(state.note) : '');
  }

  function groupMarkup() {
    const { escapeHtml, actionButton, selectField } = state.ctx;
    const projects = state.projects || [];
    const none = !projects.length;
    const projectLabel = jt('settings.projectHooks.project', 'Project');
    const options = none ? [{ value: '', label: jt('settings.projectHooks.noProject', 'No project has a folder yet') }] : projects.map((project) => ({ value: project.id, label: `${project.name} · ${project.root_path}` }));
    const open = state.data && state.data.state !== 'none' ? actionButton({ id: 'project-hooks-open-file', label: jt('settings.projectHooks.openFile', 'Open hooks.json'), variant: 'secondary', size: 'sm' }) : '';
    return '<div class="file-access-heading-row">'
      + `<h4 class="settings-group-heading" id="permissionsProjectHooksHeading">${escapeHtml(jt('settings.projectHooks.heading', 'Project hooks'))}</h4>`
      + `${open}</div>`
      + `<p class="settings-group-copy">${escapeHtml(jt('settings.projectHooks.description', 'Your own scripts that run while Jenny works in a project. They stay on this PC and are not shared through Git.'))}</p>`
      + selectField({ id: SELECT_ID, label: projectLabel, ariaLabel: projectLabel, value: state.projectId, options, disabled: none })
      + (none
        ? `<div class="settings-note">${escapeHtml(jt('settings.projectHooks.noProjectHelp', 'Hooks belong to one project. Create a project with a folder in Settings › Projects first.'))}</div>`
        : listMarkup());
  }

  const controls = (action) => [...(state.host?.querySelectorAll(`[data-action="project-hooks-${action}"]`) || [])];
  const controlFor = (action, id) => controls(action).find((element) => element.dataset.hookId === id);

  // After File access and before Saved rules, whichever of the groups was painted first.
  function place(card, host) {
    const files = card.querySelector('#permissionsMcpRulesGroup') || card.querySelector('#permissionsFileAccessGroup');
    if (files) {
      if (files.nextSibling !== host) files.parentNode.insertBefore(host, files.nextSibling);
      return;
    }
    if (host.parentNode) return;
    const saved = card.querySelector('#permissionsRulesHeading')?.closest('.settings-group');
    if (saved) saved.parentNode.insertBefore(host, saved); else card.appendChild(host);
  }

  function paint() {
    const host = state.host;
    if (!host || !state.ctx) return;
    if (!state.known || state.disabled) { host.remove(); return; }
    const active = host.ownerDocument.activeElement;
    const kept = active && host.contains(active) ? { id: active.id, action: active.dataset.action, hookId: active.dataset.hookId } : null;
    place(state.ctx.card, host);
    if (!slots().paintSlot(host, groupMarkup()) || !kept) return;
    if (kept.id) host.ownerDocument.getElementById(kept.id)?.focus();
    else if (kept.action) [...host.querySelectorAll('[data-action]')].find((element) => element.dataset.action === kept.action && element.dataset.hookId === kept.hookId)?.focus();
  }

  async function call(method, args) { try { return await state.ctx.api[method](args); } catch (_error) { return null; } }

  // A describe-shaped answer for the selected project.
  function apply(result) {
    state.known = true;
    state.disabled = result?.ok === true && result.enabled === false;
    if (result?.ok !== true) { Object.assign(state, { status: 'failed', data: null, review: null }); return; }
    const hooks = (Array.isArray(result.hooks) ? result.hooks : []).filter((hook) => hook && typeof hook.id === 'string');
    state.status = 'ready';
    state.data = { state: result.state, problem: result.problem, hooks };
    if (state.review && !hooks.some((hook) => hook.id === state.review.id)) state.review = null;
  }

  async function fetchHooks() {
    const version = ++state.version;
    const result = await call('describe', { projectId: state.projectId });
    if (version !== state.version) return;
    state.fetchedAt = Date.now();
    apply(result);
    paint();
  }

  async function refresh() {
    const ctx = state.ctx;
    const version = ++state.version;
    let listed;
    try { listed = await ctx.projectsApi?.list?.(); } catch (_error) { listed = null; }
    if (version !== state.version) return;
    state.fetchedAt = Date.now();
    state.projects = (Array.isArray(listed?.projects) ? listed.projects : []).filter((project) => project && project.id && typeof project.root_path === 'string' && project.root_path.trim());
    if (!state.projects.some((project) => project.id === state.projectId)) {
      const preferred = state.projects.find((project) => project.id === ctx.activeProjectId) || state.projects[0];
      Object.assign(state, { projectId: preferred ? preferred.id : '', data: null, review: null, note: '', status: 'idle' });
    }
    if (state.projectId) { await fetchHooks(); return; }
    // With no project to describe, this only learns whether the feature is off.
    const result = await call('describe', { projectId: '' });
    if (version !== state.version) return;
    state.known = true;
    state.disabled = result?.enabled === false;
    paint();
  }

  async function onProjectChange(projectId) {
    if (projectId === state.projectId || !(state.projects || []).some((project) => project.id === projectId)) return;
    Object.assign(state, { projectId, data: null, review: null, note: '', status: 'loading' });
    paint();
    await fetchHooks();
  }

  // Runs one change. Returns its answer, or null when it must not touch what is now on screen.
  async function change(method, args) {
    if (state.busy) return null;
    state.busy = true;
    state.note = '';
    const projectId = state.projectId;
    const result = await call(method, { projectId, ...args });
    state.busy = false;
    if (projectId !== state.projectId) return null;
    return result || { ok: false };
  }

  // Applies a successful list answer (newer than any describe still in flight); otherwise says it failed.
  function settleChange(result) {
    const ok = result.ok === true;
    if (ok) { state.version += 1; apply(result); } else state.note = failedText();
    paint();
    return ok;
  }

  async function loadReview(id, changed = false) {
    const review = { id, status: 'loading', data: null, changed };
    state.review = review;
    paint();
    const result = await call('review', { projectId: state.projectId, id });
    if (state.review !== review) return;
    review.status = result?.ok === true ? 'ready' : 'failed';
    review.data = result;
    paint();
  }

  function closeReview() {
    const id = state.review?.id;
    state.review = null;
    paint();
    controlFor('open', id)?.focus();
  }

  async function onTrust() {
    const review = state.review;
    if (review?.status !== 'ready') return;
    const result = await change('confirm', { id: review.id, token: review.data.token });
    if (!result) return;
    if (result.code === 'changed') {
      await fetchHooks();
      // The reload closes the review when the hook is gone; the message then goes under the list.
      if (state.review === review) await loadReview(review.id, true);
      else { state.note = changedText(); paint(); }
      return;
    }
    if (result.ok === true && state.review === review) state.review = null;
    if (settleChange(result)) controlFor('open', review.id)?.focus();
  }

  async function onRemove(id) {
    const index = (state.data?.hooks || []).findIndex((hook) => hook.id === id);
    const result = await change('confirmRemoval', { id });
    if (!result || !settleChange(result)) return;
    const next = state.data?.hooks[Math.min(index, state.data.hooks.length - 1)];
    const target = next ? controlFor('open', next.id) || controlFor('remove', next.id) : controls('starter')[0] || controls('open-file')[0];
    target?.focus();
  }

  async function onToggle(id) {
    const hook = state.data?.hooks.find((entry) => entry.id === id);
    if (!hook) return;
    const off = !hook.off;
    const projectId = state.projectId;
    const result = await change('setOff', { id, off });
    if (result && settleChange(result) && off) offerUndo(projectId, id);
  }

  function offerUndo(projectId, id) {
    const { showToast } = state.ctx;
    if (typeof showToast !== 'function') return;
    let done = false;
    const undo = async () => {
      if (done || !state.ctx) return;
      done = true;
      const result = await call('setOff', { projectId, id, off: false });
      if (projectId === state.projectId) settleChange(result || { ok: false });
    };
    showToast(jt('settings.projectHooks.turnedOff', 'Turned off {id}.', { id }), {
      tone: 'info',
      actions: [{ id: 'project-hooks-undo', label: jt('settings.projectHooks.undo', 'Undo'), kind: 'primary', onClick: () => { void undo(); } }],
    });
  }

  async function onOpenFile() {
    const result = await change('openFile', {});
    if (!result) return;
    if (result.ok !== true) state.note = failedText();
    paint();
  }

  async function onStarter() {
    const result = await change('createStarter', {});
    if (!result || !settleChange(result)) return;
    const added = state.data?.hooks.find((hook) => hook.status === 'new');
    if (!added) return;
    const loading = loadReview(added.id);
    controlFor('open', added.id)?.focus();
    await loading;
  }

  const ACTIONS = {
    'project-hooks-open': (id) => (state.review?.id === id ? closeReview() : loadReview(id)),
    'project-hooks-close': closeReview, 'project-hooks-trust': onTrust, 'project-hooks-remove': onRemove,
    'project-hooks-toggle': onToggle, 'project-hooks-open-file': onOpenFile, 'project-hooks-starter': onStarter,
  };

  // One delegated listener set per group element; it reads the live state, so a re-render never rebinds.
  function bind(host) {
    host.addEventListener('click', (event) => {
      const button = event.target?.closest?.('[data-action]');
      if (!button || !host.contains(button) || button.disabled || !state.ctx) return;
      if (Object.hasOwn(ACTIONS, button.dataset.action)) void ACTIONS[button.dataset.action](button.dataset.hookId || '');
    });
    host.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.review || !event.target?.closest?.('.hk-review, .hk-rule')) return;
      event.preventDefault();
      event.stopPropagation();
      closeReview();
    });
    // hooks.json is edited in another program, so coming back to the window reads it again.
    host.ownerDocument.defaultView.addEventListener('focus', () => { if (state.host === host && state.active && host.offsetParent !== null) void load(); });
    host.addEventListener('change', (event) => {
      if (event.target?.id === SELECT_ID && state.ctx) void onProjectChange(event.target.value);
    });
  }

  function ensureHost(card) {
    if (state.host && state.host.ownerDocument === card.ownerDocument) return state.host;
    const host = card.ownerDocument.createElement('div');
    host.id = GROUP_ID;
    host.className = 'settings-group file-access-group';
    host.setAttribute('role', 'group');
    host.setAttribute('aria-labelledby', 'permissionsProjectHooksHeading');
    bind(host);
    return host;
  }

  function resolve(options, name, globalName) {
    if (typeof options[name] === 'function') return options[name];
    const candidate = globalThis.inventory?.[name] || globalThis[globalName];
    return typeof candidate === 'function' ? candidate : null;
  }

  function load() {
    if (state.inFlight) return state.inFlight;
    const run = refresh().finally(() => { if (state.inFlight === run) state.inFlight = null; });
    state.inFlight = run;
    return run;
  }

  // `active: false` (Permissions is not the section on screen) neither paints nor fetches. Returns a promise that
  // settles after the fetch, or null when nothing was started.
  function renderProjectHooks(options) {
    const card = options?.card;
    state.active = Boolean(card) && options.active !== false;
    if (!card || options.active === false || typeof options.api?.describe !== 'function') return null;
    const actionButton = resolve(options, 'actionButton', 'inventoryActionButton');
    const selectField = resolve(options, 'selectField', 'inventorySelectField');
    if (!actionButton || !selectField) return null;
    state.host = ensureHost(card);
    state.ctx = {
      card, api: options.api, projectsApi: options.projectsApi, activeProjectId: String(options.activeProjectId || ''),
      escapeHtml: typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscapeHtml, actionButton, selectField, showToast: options.showToast,
    };
    paint();
    if (!state.inFlight && state.projects && Date.now() - state.fetchedAt < CACHE_MS) return Promise.resolve();
    return load();
  }

  return { renderProjectHooks, resetProjectHooksCache, whenText };
});
