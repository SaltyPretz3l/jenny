/* renderer/shell/renderer-settings-core-renderers.js - Core Settings render helpers. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsCoreRenderers = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function renderSetupSettingsRow(options) {
    const setupSnapshot = options?.setupSnapshot || {};
    const setupSettingsSummary = options?.setupSettingsSummary || null;
    const setupSettingsActions = options?.setupSettingsActions || null;
    const sceneUtils = options?.sceneUtils || ((typeof globalThis !== 'undefined' && globalThis.rendererSetupSceneUtils) || null);
    const actionButton = options?.actionButton || ((typeof globalThis !== 'undefined' && globalThis.inventoryActionButton) || null);
    // UIUX-005: "Setup complete" is derived from step truth (workspaceRoot +
    // a model path actually done), never from the raw setupComplete boolean
    // -- a skip-through wizard run (or an old buggy-path persisted snapshot)
    // must render honest "N of M ... Resume setup" copy instead.
    const health = sceneUtils?.computeSetupHealth?.(setupSnapshot) || { state: 'pending' };
    const isComplete = health.state === 'complete';

    if (setupSettingsSummary) {
      if (!setupSnapshot.loaded) {
        setupSettingsSummary.textContent = jt('settings.shell.setupLoading', 'Loading setup status...');
      } else if (isComplete && options?.hasModel === false) {
        // Setup is accepted and a server answers, but no model is picked: the readiness line above says the same.
        setupSettingsSummary.textContent = jt('settings.shell.setupNoModelChosen', 'No model is chosen yet. Open setup to choose one.');
      } else if (isComplete) {
        setupSettingsSummary.textContent = jt('settings.shell.setupModelReady', 'A model is set up. Open setup to change where replies come from.');
      } else {
        setupSettingsSummary.textContent = jt('settings.shell.setupNoModel', 'No model is set up yet.');
      }
    }
    if (!setupSettingsActions) {
      return;
    }
    const nextLabel = isComplete ? jt('settings.shell.openSetup', 'Open setup') : jt('settings.shell.resumeSetup', 'Resume setup');
    const nextSignature = [
      nextLabel,
      setupSnapshot.loaded ? 'loaded' : 'loading',
    ].join('|');
    const lastSignature = setupSettingsActions.dataset.setupSignature || '';
    if (!actionButton) {
      setupSettingsActions.replaceChildren();
      return;
    }
    if (nextSignature === lastSignature && setupSettingsActions.firstElementChild) {
      return;
    }
    // The overflow <details> must sit BELOW the button row, not inside the
    // flex row - an open <details> stacked inside .settings-actions centers
    // its grown box against the sibling buttons and looks broken.
    setupSettingsActions.innerHTML = [
      '<div class="settings-actions">',
      actionButton({
        id: 'runSetupAgain',
        label: nextLabel,
        variant: 'secondary',
        disabled: !setupSnapshot.loaded,
      }),
      actionButton({
        id: 'settingsOpenSetupHelp',
        label: isComplete ? jt('settings.shell.setupHelp', 'Setup help') : jt('settings.shell.helpWithSetup', 'Help with setup'),
        variant: 'secondary',
      }),
      '</div>',
      '<details class="settings-overflow inv-disclosure--trailing"><summary>' + defaultEscapeHtml(jt('imageViewer.more', 'More')) + '</summary>'
        + '<div class="settings-actions">'
        + actionButton({
          id: 'settingsOpenFactoryReset',
          label: jt('settings.shell.resetOnboarding', 'Reset onboarding'),
          variant: 'danger',
          disabled: !setupSnapshot.loaded,
        })
        + '</div></details>',
    ].join('');
    setupSettingsActions.dataset.setupSignature = nextSignature;
  }

  // --- Settings > Tools > Approval rules -------------------------------------
  // The user's saved approval decisions: per-tool policies ("Always allow" on a
  // call without a path target, or a per-tool deny) and path-scoped auto rules
  // ("Always allow" on a path-bearing call). Removing a row hands the tool
  // back to its default. Rows come from tools.getPermissions on demand rather than
  // renderer state, cached briefly so a Settings repaint is not an IPC round
  // trip; a removal forces a refetch.
  const APPROVAL_RULES_CACHE_MS = 5000;
  const APPROVAL_RULE_REMOVE_ACTION = 'tools-approval-rule-remove';
  const APPROVAL_RULE_CONFIRM_ACTION = 'tools-approval-rule-confirm';
  const APPROVAL_RULE_CANCEL_ACTION = 'tools-approval-rule-cancel';
  const APPROVAL_DECISION_LABELS = Object.freeze({ auto: jt('settings.shell.approvalDecisionAlways', 'Always allow'), ask: jt('settings.shell.approvalDecisionAsk', 'Ask before'), deny: jt('settings.shell.approvalDecisionNever', 'Never allow') });
  const approvalRulesCache = { fetchedAt: 0, saved: null, inFlight: null, version: 0,
    projects: [], reviewExpanded: false, reviewPage: 0, confirming: '' };
  const pendingReviewContainers = new WeakSet();

  const defaultEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  // What a rule or grant matches, in words: a path, an action, or every call.
  function approvalMatchDetail(match) {
    if (match.command_prefix) return jt('settings.shell.approvalRuleAnyArguments', 'any arguments');
    if (match.command_exact) return jt('settings.shell.approvalRuleExactCommand', 'this exact command');
    if (match.path_prefix) return jt('settings.shell.approvalRuleForPath', 'for {path}', { path: match.path_prefix });
    if (match.action) return jt('settings.shell.approvalRuleForAction', 'action {action}', { action: match.action });
    return jt('settings.shell.approvalRulesEveryCall', 'every call');
  }

  // A command rule is named by the command it covers, not the bare tool (row 103).
  const APPROVAL_COMMAND_LABEL_MAX_CHARS = 120;
  function approvalRuleSubject(toolName, match) {
    if (typeof match.command_prefix === 'string' && match.command_prefix) return `${match.command_prefix} …`;
    if (typeof match.command_exact === 'string' && match.command_exact) {
      const exact = match.command_exact;
      return exact.length > APPROVAL_COMMAND_LABEL_MAX_CHARS ? `${exact.slice(0, APPROVAL_COMMAND_LABEL_MAX_CHARS)}…` : exact;
    }
    return toolName;
  }

  // The bare tool id: a per-action id such as "write_file:create" looks up as "write_file".
  const approvalBareTool = (toolName) => String(toolName || '').split(':')[0];

  function buildApprovalRuleRows(saved, projects) {
    const source = saved && typeof saved === 'object' ? saved : {};
    const policies = source.policies && typeof source.policies === 'object' ? source.policies : {};
    // Per-tool policies and rules apply in every project; only a scoped grant names one.
    const everyProject = ' · ' + jt('settings.shell.approvalScopeEveryProject', 'Every project');
    const rows = Object.entries(policies).map(([toolName, decision]) => ({
      kind: 'tool',
      key: toolName,
      decision,
      toolName: approvalBareTool(toolName),
      subject: toolName,
      label: `${APPROVAL_DECISION_LABELS[decision] || decision}: ${toolName}`,
      detail: jt('settings.shell.approvalRulesEveryCall', 'every call') + everyProject,
    }));
    for (const rule of Array.isArray(source.rules) ? source.rules : []) {
      if (!rule || typeof rule !== 'object' || !rule.id) continue;
      const match = rule.match && typeof rule.match === 'object' ? rule.match : {};
      const subject = approvalRuleSubject(match.tool_id || jt('settings.tools.approvalRules.anyTool', 'any tool'), match);
      rows.push({
        kind: 'rule',
        key: String(rule.id),
        decision: rule.decision,
        toolName: approvalBareTool(match.tool_id),
        subject,
        label: `${APPROVAL_DECISION_LABELS[rule.decision] || rule.decision}: ${subject}`,
        detail: approvalMatchDetail(match) + everyProject,
      });
    }
    for (const grant of Array.isArray(source.scoped_grants) ? source.scoped_grants : []) {
      if (!grant?.id || !grant.authority) continue;
      // The project's name, not its id; the folder; then the match in words.
      const project = (Array.isArray(projects) ? projects : []).find((entry) => entry?.id === grant.authority.project_id);
      const match = { path_prefix: grant.path_prefix, ...(grant.match && typeof grant.match === 'object' ? grant.match : {}) };
      const subject = approvalRuleSubject(grant.tool_name, match);
      rows.push({ kind: 'rule', key: String(grant.id), decision: 'auto',
        toolName: approvalBareTool(grant.tool_name), subject,
        label: `${APPROVAL_DECISION_LABELS.auto}: ${subject}`,
        detail: [project?.name || grant.authority.project_id, grant.authority.root_path,
          approvalMatchDetail(match)].filter(Boolean).join(' · ') });
    }
    return rows;
  }

  function resolveActionButton(options) {
    if (typeof options?.actionButton === 'function') return options.actionButton;
    if (typeof globalThis === 'undefined') return null;
    const fromBarrel = globalThis.inventory && globalThis.inventory.actionButton;
    const candidate = fromBarrel || globalThis.inventoryActionButton;
    return typeof candidate === 'function' ? candidate : null;
  }

  // What Jenny does once the row is gone, from the tool's own default (saved.default_decisions).
  function approvalRuleConfirmText(row) {
    const fallback = jt('settings.shell.removeRuleConfirmDefault', "Jenny goes back to this tool's default.");
    const toolDefault = row.toolName ? approvalRulesCache.saved?.default_decisions?.[row.toolName] : null;
    if (toolDefault === 'ask') return jt('settings.shell.removeRuleConfirm', 'Jenny will ask again next time this comes up.');
    if (toolDefault !== 'auto') return fallback;
    return row.decision === 'auto'
      ? jt('settings.shell.removeRuleConfirmStillAuto', 'Jenny still uses {tool} without asking, its default.', { tool: row.subject })
      : jt('settings.shell.removeRuleConfirmDefaultAuto', 'Jenny then uses {tool} without asking, its default.', { tool: row.subject });
  }

  // A removed rule cannot be restored from here (the tools API only clears), so Remove asks first, in a strip under the row.
  function approvalRuleConfirmMarkup(row, escapeHtml, actionButton) {
    const data = { 'rule-kind': row.kind, 'rule-key': row.key };
    return '<div class="projects-confirm" role="group" aria-label="' + escapeHtml(jt('settings.shell.removeRuleConfirmTitle', 'Remove this saved rule?')) + '">'
      + '<p>' + escapeHtml(approvalRuleConfirmText(row)) + '</p><div class="settings-actions">'
      + actionButton({ id: APPROVAL_RULE_CONFIRM_ACTION, label: jt('common.remove', 'Remove'), variant: 'danger', size: 'sm', dataset: data })
      + actionButton({ id: APPROVAL_RULE_CANCEL_ACTION, label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm', dataset: data })
      + '</div></div>';
  }

  function approvalRuleRowsMarkup(rows, escapeHtml, actionButton) {
    if (!rows.length) {
      return '<div class="settings-note tools-approval-rules-empty">' + escapeHtml(jt('settings.shell.approvalRulesEmpty', 'No saved approval rules yet. Choose "Always allow" on an approval card and it shows up here.')) + '</div>';
    }
    return rows.map((row) => {
      const remove = actionButton
        ? actionButton({
          id: APPROVAL_RULE_REMOVE_ACTION,
          label: jt('common.remove', 'Remove'),
          variant: 'secondary',
          size: 'sm',
          ariaLabel: jt('settings.shell.removeApprovalRuleAria', 'Remove rule: {label} {detail}', { label: row.label, detail: row.detail }),
          title: jt('settings.shell.removeApprovalRule', 'Remove this approval rule'),
          dataset: { 'rule-kind': row.kind, 'rule-key': row.key },
        })
        : '';
      return `<div class="tools-approval-rule" data-rule-kind="${escapeHtml(row.kind)}" data-decision="${escapeHtml(row.decision)}">`
        + '<div class="tools-approval-rule-text">'
        + `<span class="tools-approval-rule-label">${escapeHtml(row.label)}</span>`
        + `<span class="tools-approval-rule-detail">${escapeHtml(row.detail)}</span>`
        + `</div>${remove}</div>`
        + (actionButton && approvalRulesCache.confirming === row.kind + ':' + row.key ? approvalRuleConfirmMarkup(row, escapeHtml, actionButton) : '');
    }).join('');
  }

  // The shared signature guard (renderer-settings-v2-surfaces.js), resolved at
  // call time: that module loads after this one in the Settings script manifest.
  function slots() {
    return globalThis.rendererSettingsV2Surfaces
      || (typeof require === 'function' ? require('./renderer-settings-v2-surfaces') : null);
  }
  const REVIEW_PROJECT_SELECTOR = '#permission-review-project';
  // An "Always allow" review decision needs a project with a reviewed folder.
  function syncReviewAutoButtons(container) {
    const selected = approvalRulesCache.projects.find(project => project.id === container.querySelector(REVIEW_PROJECT_SELECTOR)?.value);
    for (const button of container.querySelectorAll('[data-review-id][data-decision="auto"]')) {
      button.disabled = !selected?.root_path || !selected?.authority_key;
    }
  }

  // `active: false` (Tools is not the Settings section on screen) neither paints
  // nor fetches; a caller that omits it, or forces, renders. Returns a promise
  // that settles after the paint, so a caller can move focus into the new rows.
  function renderApprovalRules(options) {
    const container = options?.container;
    if (!container) return null;
    const api = options?.api;
    const escapeHtml = typeof options?.escapeHtml === 'function' ? options.escapeHtml : defaultEscapeHtml;
    const actionButton = resolveActionButton(options);
    const note = (text) => '<div class="settings-note">' + escapeHtml(text) + '</div>';
    if (!api || typeof api.getPermissions !== 'function') {
      slots().paintSlot(container, note(jt('settings.shell.approvalRulesUnavailable', 'Approval rules are unavailable in this window.')));
      return null;
    }
    if (options.active === false && options.force !== true) return approvalRulesCache.inFlight;
    const paint = () => {
      // The chosen project survives a repaint; the markup always offers none.
      const chosen = container.querySelector(REVIEW_PROJECT_SELECTOR)?.value || '';
      const markup = permissionReviewMarkup(options, escapeHtml, actionButton)
        + approvalRuleRowsMarkup(buildApprovalRuleRows(approvalRulesCache.saved, approvalRulesCache.projects), escapeHtml, actionButton);
      if (!slots().paintSlot(container, markup) || !chosen) return;
      const select = container.querySelector(REVIEW_PROJECT_SELECTOR);
      if (!select || ![...select.options].some((option) => option.value === chosen)) return;
      select.value = chosen;
      syncReviewAutoButtons(container);
    };
    const stale = !approvalRulesCache.saved
      || Date.now() - approvalRulesCache.fetchedAt >= APPROVAL_RULES_CACHE_MS;
    if (approvalRulesCache.saved) paint();
    else slots().paintSlot(container, note(jt('settings.shell.approvalRulesLoading', 'Loading approval rules...')));
    if ((!stale || approvalRulesCache.inFlight) && options.force !== true) return approvalRulesCache.inFlight || Promise.resolve();
    const version = ++approvalRulesCache.version;
    approvalRulesCache.inFlight = Promise.resolve()
      .then(() => Promise.all([api.getPermissions(),
        Promise.resolve().then(() => options.projectsApi?.list?.() || null).catch(() => null)]))
      .then(([payload, projects]) => {
        if (version !== approvalRulesCache.version) return;
        const saved = payload && typeof payload === 'object' ? payload.saved : null;
        approvalRulesCache.saved = saved && typeof saved === 'object' ? saved : { policies: {}, rules: [] };
        approvalRulesCache.projects = Array.isArray(projects?.projects) ? projects.projects : [];
        approvalRulesCache.fetchedAt = Date.now();
        paint();
      })
      .catch(() => {
        if (version !== approvalRulesCache.version) return;
        slots().paintSlot(container, note(jt('settings.shell.approvalRulesLoadFailed', 'Approval rules could not be loaded.')));
      })
      .finally(() => {
        if (version === approvalRulesCache.version) approvalRulesCache.inFlight = null;
      });
    return approvalRulesCache.inFlight;
  }

  // Tests reset the module-level cache between cases.
  function resetApprovalRulesCache() {
    approvalRulesCache.saved = null;
    approvalRulesCache.fetchedAt = 0;
    approvalRulesCache.inFlight = null;
    approvalRulesCache.version += 1;
    approvalRulesCache.projects = [];
    approvalRulesCache.reviewExpanded = false;
    approvalRulesCache.reviewPage = 0;
    approvalRulesCache.confirming = '';
  }

  function permissionReviewMarkup(options, escapeHtml, actionButton) {
    const pending = approvalRulesCache.saved?.pending_review;
    if (!Array.isArray(pending) || !pending.length || !actionButton) return '';
    const notice = jt('settings.permissionReview.notice', 'Saved automatic permissions need review before they can apply to a project.');
    const reviewLabel = jt('settings.permissionReview.open', 'Review permissions');
    const selectField = options.selectField || globalThis.inventorySelectField;
    const canReview = !approvalRulesCache.saved?.read_only_reason
      && typeof options.permissionReviewApi?.resolve === 'function';
    let markup = `<div class="settings-note" data-permission-review-notice>${escapeHtml(notice)}</div>`
      + actionButton({ id: 'permission-review-open', label: reviewLabel, title: reviewLabel,
        ariaLabel: reviewLabel, disabled: !canReview, variant: 'secondary' });
    if (approvalRulesCache.reviewExpanded && canReview) {
      const projectLabel = jt('settings.permissionReview.project', 'Project and folder');
      const chooseLabel = jt('settings.permissionReview.choose', 'Choose a project and folder');
      markup += `<div data-permission-review-panel><div class="settings-note">${escapeHtml(
        jt('settings.permissionReview.count', 'Permissions awaiting review: {count}', { count: pending.length })
      )}</div>`;
      if (selectField) markup += selectField({ id: 'permission-review-project', label: projectLabel,
        tooltip: projectLabel, ariaLabel: projectLabel, value: '', options: [
          { value: '', label: chooseLabel },
          ...approvalRulesCache.projects.filter(project => project.root_path && project.authority_key)
            .map(project => ({ value: project.id, label: `${project.name} · ${project.root_path}` })),
        ] });
      const lastPage = Math.floor((pending.length - 1) / 50);
      const page = Math.min(approvalRulesCache.reviewPage, lastPage);
      approvalRulesCache.reviewPage = page;
      for (const record of pending.slice(page * 50, (page + 1) * 50)) {
        const match = record.original_record?.match || { tool_id: record.tool_name,
          ...(record.path_prefix ? { path_prefix: record.path_prefix } : {}) };
        markup += `<div class="tools-approval-rule"><div class="tools-approval-rule-text">`
          + `<span class="tools-approval-rule-label">${escapeHtml(record.tool_name)}</span>`
          + `<span class="tools-approval-rule-detail">${escapeHtml(approvalMatchDetail(match))}</span></div>`;
        for (const decision of ['auto', 'ask', 'deny', 'dismiss']) {
          const label = decision === 'auto'
            ? jt('settings.permissionReview.allow', 'Always allow for this project')
            : decision === 'dismiss'
              ? jt('settings.permissionReview.discard', 'Discard this saved grant')
              : APPROVAL_DECISION_LABELS[decision];
          markup += actionButton({ id: 'permission-review-decide', label, title: label, ariaLabel: label,
            variant: 'secondary', size: 'sm', disabled: decision === 'auto',
            dataset: { 'review-id': record.id, decision } });
        }
        markup += '</div>';
      }
      if (lastPage > 0) {
        for (const [direction, label, disabled] of [
          ['previous', jt('settings.permissionReview.previous', 'Previous permissions'), page === 0],
          ['next', jt('settings.permissionReview.next', 'Next permissions'), page === lastPage],
        ]) markup += actionButton({ id: 'permission-review-page', label, title: label,
          ariaLabel: label, disabled, variant: 'secondary', dataset: { direction } });
      }
      markup += '</div>';
    }
    return markup;
  }

  function bindPermissionReview(options) {
    const { container, registerListener } = options;
    registerListener(container, 'change', event => {
      if (pendingReviewContainers.has(container)) return;
      if (event.target?.id !== 'permission-review-project') return;
      syncReviewAutoButtons(container);
    }, options.listenerOptions);
    registerListener(container, 'click', event => {
      const button = event.target?.closest?.('[data-action="permission-review-open"], [data-action="permission-review-decide"], [data-action="permission-review-page"]');
      if (!button || !container.contains(button) || button.disabled || pendingReviewContainers.has(container)) return;
      if (button.dataset.action === 'permission-review-open') {
        approvalRulesCache.reviewExpanded = true;
        renderApprovalRules(options)?.then?.(() => container.querySelector(REVIEW_PROJECT_SELECTOR)?.focus());
        return;
      }
      if (button.dataset.action === 'permission-review-page') {
        approvalRulesCache.reviewPage = Math.max(0, approvalRulesCache.reviewPage
          + (button.dataset.direction === 'next' ? 1 : -1));
        // A project choice never carries over to another page of grants.
        const select = container.querySelector(REVIEW_PROJECT_SELECTOR);
        if (select) select.value = '';
        renderApprovalRules(options)?.then?.(() => container.querySelector(REVIEW_PROJECT_SELECTOR)?.focus());
        return;
      }
      const decision = button.dataset.decision;
      const projectId = container.querySelector(REVIEW_PROJECT_SELECTOR)?.value;
      const project = approvalRulesCache.projects.find(entry => entry.id === projectId);
      if (decision === 'auto' && (!project?.root_path || !project?.authority_key)) return;
      const request = { review_id: button.dataset.reviewId, decision,
        ...(decision === 'auto' ? { project_id: project.id, expected_root_revision: project.root_revision,
          expected_authority_key: project.authority_key } : {}) };
      const version = approvalRulesCache.version;
      pendingReviewContainers.add(container);
      // Disabled by hand: the settle repaint must rebuild them even when the rows did not change.
      slots().forgetSlot(container);
      for (const control of container.querySelectorAll('[data-review-id]')) control.disabled = true;
      Promise.resolve().then(() => options.permissionReviewApi.resolve(request)).then(result => {
        if (result?.ok === false) {
          const error = new Error(result.error?.message || jt('settings.permissionReview.failed', 'Permission review failed'));
          Object.assign(error, result.error || {});
          throw error;
        }
      })
        .then(() => { pendingReviewContainers.delete(container); return renderApprovalRules({ ...options, force: true }); })
        .catch(error => {
          pendingReviewContainers.delete(container);
          if (version === approvalRulesCache.version) renderApprovalRules({ ...options, force: true });
          options.onError?.(error, jt('settings.permissionReview.failed', 'Permission review failed'));
        });
    }, options.listenerOptions);
  }

  function bindApprovalRules(options) {
    const container = options?.container;
    const registerListener = options?.registerListener;
    const api = options?.api;
    if (!container || typeof registerListener !== 'function') return;
    bindPermissionReview(options);
    const removeSelector = `[data-action="${APPROVAL_RULE_REMOVE_ACTION}"]`;
    const repaint = () => renderApprovalRules({ ...options, container, api });
    // Cancel or Escape closes the strip; focus goes back to the Remove that opened it.
    const closeConfirm = (kind, key) => {
      approvalRulesCache.confirming = '';
      repaint();
      [...container.querySelectorAll(removeSelector)].find((node) => node.dataset.ruleKey === key && node.dataset.ruleKind === kind)?.focus({ preventScroll: true });
    };
    registerListener(container, 'keydown', (event) => {
      const cancel = event.key === 'Escape' && event.target.closest?.('.projects-confirm')
        && container.querySelector(`[data-action="${APPROVAL_RULE_CANCEL_ACTION}"]`);
      if (!cancel) return;
      event.stopPropagation();
      closeConfirm(cancel.dataset.ruleKind, cancel.dataset.ruleKey);
    }, options?.listenerOptions);
    registerListener(container, 'click', (event) => {
      const target = event?.target;
      const found = target && typeof target.closest === 'function'
        ? target.closest(`${removeSelector},[data-action="${APPROVAL_RULE_CONFIRM_ACTION}"],[data-action="${APPROVAL_RULE_CANCEL_ACTION}"]`)
        : null;
      if (!found || !container.contains(found)) return;
      const key = found.dataset.ruleKey;
      if (found.dataset.action === APPROVAL_RULE_REMOVE_ACTION) {
        approvalRulesCache.confirming = found.dataset.ruleKind + ':' + key;
        repaint();
        container.querySelector(`[data-action="${APPROVAL_RULE_CANCEL_ACTION}"]`)?.focus({ preventScroll: true });
        return;
      }
      if (found.dataset.action === APPROVAL_RULE_CANCEL_ACTION) { closeConfirm(found.dataset.ruleKind, key); return; }
      const button = found;
      const method = button.dataset.ruleKind === 'rule' ? 'removePermissionRule' : 'clearPermission';
      const index = [...container.querySelectorAll(removeSelector)].findIndex((node) => node.dataset.ruleKey === key);
      slots().forgetSlot(container);
      button.disabled = true;
      Promise.resolve()
        .then(() => {
          if (!api || typeof api[method] !== 'function') throw new Error(jt('settings.shell.approvalRulesUnavailable', 'Approval rules are unavailable in this window.'));
          return api[method](key);
        })
        .then(() => {
          approvalRulesCache.confirming = '';
          return renderApprovalRules({ ...options, container, api, force: true });
        })
        .then(() => {
          // The repaint replaced the focused button: keep focus in the list
          // (the next rule's Remove, else the list) unless it moved elsewhere.
          const doc = container.ownerDocument;
          const active = doc?.activeElement;
          if (active && active !== doc.body && active.isConnected) return;
          const buttons = container.querySelectorAll(removeSelector);
          const next = buttons[Math.min(index, buttons.length - 1)];
          if (next) { next.focus({ preventScroll: true }); return; }
          if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
          container.focus({ preventScroll: true });
        })
        .catch((error) => {
          button.disabled = false;
          if (typeof options?.onError === 'function') options.onError(error, jt('settings.shell.approvalRuleRemovalFailed', 'Approval Rule Removal Failed'));
        });
    }, options?.listenerOptions);
  }

  // Settings > Tools: name the project the Workspace folder provisioned (the
  // folder IS the project, Projects v2). No timer cache (D21): the list comes
  // from the project switcher's `jenny:projects-changed` event (detail
  // {projects}, the renderer's one project cache), which repaints the line.
  // Only a folder the known list does not name is read once (its commit may
  // just have provisioned the project, F33); a stale completion is dropped.
  const toolsProject = { projects: null, readKey: '', generation: 0, node: null, rootPath: '', rootState: '', windowRef: null };
  function toolsFolderKey(value) {
    return String(value || '').trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  function toolsProjectFolder(project) {
    if (typeof project.root_path === 'string') return project.root_path;
    return typeof project.rootPath === 'string' ? project.rootPath : '';
  }
  function toolsProjectCurrentFlag(project) {
    if (typeof project.is_current === 'boolean') return project.is_current;
    return typeof project.isCurrent === 'boolean' ? project.isCurrent : null;
  }
  function toolsProjectFor(projects, key) {
    const list = Array.isArray(projects) ? projects.filter((project) => project && typeof project === 'object') : [];
    // Main's realpath-aware answer (is_current) wins when the rows carry it.
    if (list.some((project) => toolsProjectCurrentFlag(project) !== null)) {
      return list.find((project) => toolsProjectCurrentFlag(project) === true) || null;
    }
    return list.find((project) => toolsProjectFolder(project) && toolsFolderKey(toolsProjectFolder(project)) === key) || null;
  }
  function handleToolsProjectsChanged(event) {
    const list = event && event.detail && Array.isArray(event.detail.projects) ? event.detail.projects : null;
    toolsProject.generation += 1; // an in-flight read is older than this news
    toolsProject.projects = list && list.length ? list : null;
    toolsProject.readKey = '';
    if (toolsProject.node) paintToolsWorkspaceProject(toolsProject.node, toolsProject.rootPath, toolsProject.rootState);
  }
  function subscribeToolsProjects(windowRef) {
    if (!windowRef || typeof windowRef.addEventListener !== 'function' || toolsProject.windowRef === windowRef) return;
    if (toolsProject.windowRef && typeof toolsProject.windowRef.removeEventListener === 'function') {
      toolsProject.windowRef.removeEventListener('jenny:projects-changed', handleToolsProjectsChanged);
    }
    toolsProject.windowRef = windowRef;
    windowRef.addEventListener('jenny:projects-changed', handleToolsProjectsChanged);
  }
  function paintToolsWorkspaceProject(node, rootPath, rootState) {
    if (!node) return;
    const path = String(rootPath || '').trim();
    Object.assign(toolsProject, { node, rootPath: path, rootState });
    const windowRef = typeof window !== 'undefined' ? window : null;
    subscribeToolsProjects(windowRef);
    if (!path || rootState !== 'ready') { node.hidden = true; node.textContent = ''; return; }
    const key = toolsFolderKey(path);
    const paint = (projects) => {
      const match = toolsProjectFor(projects, key);
      if (!match) { node.hidden = true; node.textContent = ''; return; }
      node.hidden = false;
      node.textContent = jt('settings.tools.workspaceRoot.project', 'Project: {name} · new chats start here', { name: match.name });
    };
    if (toolsProject.projects && (toolsProjectFor(toolsProject.projects, key) || toolsProject.readKey === key)) {
      paint(toolsProject.projects);
      return;
    }
    const api = (windowRef && windowRef.jennyShell && windowRef.jennyShell.projects) || null;
    if (!api || typeof api.list !== 'function') { node.hidden = true; return; }
    const generation = ++toolsProject.generation;
    Promise.resolve().then(() => api.list()).then((result) => {
      if (generation !== toolsProject.generation) return;
      toolsProject.projects = Array.isArray(result?.projects) ? result.projects : [];
      toolsProject.readKey = key;
      if (toolsProject.node === node && toolsFolderKey(toolsProject.rootPath) === key) paint(toolsProject.projects);
    }).catch(() => { if (generation === toolsProject.generation) node.hidden = true; });
  }

  return {
    renderSetupSettingsRow,
    buildApprovalRuleRows,
    renderApprovalRules,
    bindApprovalRules,
    resetApprovalRulesCache,
    paintToolsWorkspaceProject,
  };
});
