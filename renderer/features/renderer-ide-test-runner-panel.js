/* renderer/features/renderer-ide-test-runner-panel.js — content renderer for the
 * Workspace IDE bottom panel's "Test Runner" view AND the S18 config-authoring
 * surface. Render-only off the injected getState() snapshot
 * ({ configs, history:{byConfig}, activeRun, activeConfigId }); every action
 * (run / abort / save) routes through injected callbacks, so the renderer never
 * touches child_process or IPC directly. Models the other bottom-panel content
 * renderers (renderer-ide-run-scripts etc.): paints into getMountEl(), guards a
 * content key so an idle re-render never clobbers in-progress form input.
 *
 * Wired into renderer-ide-controller.js through renderer-ide-test-runner-wiring.js,
 * which owns the cached state snapshot + the bridge and injects render() as the
 * bottom panel's renderTestRunner (mirrors how the 'run' view routes to
 * run-scripts). The panel itself stays render-only off the injected snapshot.
 *
 * Verification gate (variant B, "persistent gate header"): one thin strip above
 * the list names the gate configuration, shows the latest Jenny-run verdict,
 * and carries the on-failure mode; rows gain a gate dot and a "by Jenny · 2m
 * ago" attribution. Designation and mode are ordinary config writes through the
 * same saveConfigs action -- the store (normalizeConfigs) is what enforces
 * "at most one gate", not this panel. All copy/derivation lives in
 * renderer-ide-test-runner-gate-utils.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-ide-test-runner-history-strip.js'),
      require('./renderer-ide-test-runner-gate-utils.js')
    );
    return;
  }
  root.rendererIdeTestRunnerPanel = factory(root.rendererIdeTestRunnerHistoryStrip, root.rendererIdeTestRunnerGateUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (historyStripModule, gateUtilsModule) {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const windowRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const renderTestRunnerHistoryStrip = historyStripModule
    && typeof historyStripModule.renderTestRunnerHistoryStrip === 'function'
    ? historyStripModule.renderTestRunnerHistoryStrip
    : null;
  // A fixed in-repo module loaded before this one (script manifest order).
  const gateUtils = gateUtilsModule;
  const { recordsFor: historyFor, lastRecord } = gateUtils;

  // 'skipped': a Jenny run that never started because the user's own run held the lock.
  const STATUS_LABELS = {
    ...gateUtils.VERDICT_LABELS,
    none: jt('ide.testRunner.neverRun', 'Never run'),
  };
  // Main could not confirm a stopped run's process tree died (it still holds
  // the run): its own state, never collapsed into idle or plain running.
  const STOP_UNCONFIRMED_LABEL = jt('ide.runScripts.statusStopUnconfirmed', 'stop unconfirmed');

  // List/header controls whose data attribute names the equivalent control across a re-render.
  const FOCUS_ATTRS = ['run', 'abort', 'remove', 'show-output', 'gate-config', 'gate-mode'].map((name) => `data-test-runner-${name}`);

  const defaultEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function isStopUnconfirmed(state, configId) {
    const last = lastRecord(state, configId);
    return Boolean(last) && last.terminationConfirmed === false;
  }

  function lastStatus(state, configId) {
    const last = lastRecord(state, configId);
    return last ? String(last.status || 'none') : 'none';
  }

  function createIdeTestRunnerPanel(deps = {}) {
    const getMountEl = typeof deps.getMountEl === 'function' ? deps.getMountEl : () => null;
    const getState = typeof deps.getState === 'function' ? deps.getState : () => null;
    const actions = deps.actions || {};
    const getRunOutput = typeof deps.getRunOutput === 'function' ? deps.getRunOutput : () => null; // F6: kept output gates Show output
    const actionButton = typeof deps.actionButton === 'function'
      ? deps.actionButton
      : (typeof windowRef.inventoryActionButton === 'function' ? windowRef.inventoryActionButton : null);
    const textField = typeof deps.textField === 'function'
      ? deps.textField
      : (typeof windowRef.inventoryTextField === 'function' ? windowRef.inventoryTextField : null);
    const selectField = typeof deps.selectField === 'function'
      ? deps.selectField
      : (typeof windowRef.inventorySelectField === 'function' ? windowRef.inventorySelectField : null);
    const escapeHtml = typeof deps.escapeHtml === 'function' ? deps.escapeHtml : defaultEscapeHtml;
    // Injectable clock so attribution ("2m ago") is deterministic under test.
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();

    let boundHost = null;
    // Optimistic baseline for composing rapid mutations: saveConfigs is
    // fire-and-forget and the canonical getState() snapshot only catches up after
    // an IPC round-trip, so two quick add/removes would otherwise both read the
    // same stale snapshot and the second would overwrite the first. Each mutation
    // records its result here; render() drops the overlay once getState() reflects
    // the change (canonical truth wins).
    let pendingConfigs = null;
    // The panel root this instance last painted in full (see swapBody).
    let paintedRoot = null;

    function currentConfigs() {
      if (Array.isArray(pendingConfigs)) {
        return pendingConfigs;
      }
      const state = getState() || {};
      return Array.isArray(state.configs) ? state.configs : [];
    }

    // The three row actions share one shape (size 'sm' + variant/class/label/
    // ariaLabel/dataset); centralize the actionButton call + availability guard.
    function buildActionButton(opts) {
      if (typeof actionButton !== 'function') {
        return '';
      }
      return actionButton({
        variant: opts.variant,
        size: 'sm',
        className: opts.className,
        label: opts.label,
        ariaLabel: opts.ariaLabel,
        title: opts.title || opts.ariaLabel,
        disabled: opts.disabled === true,
        dataset: opts.dataset,
      });
    }

    function buildRunButton(config, runDisabled, isRunning) {
      return buildActionButton({
        variant: 'ghost',
        className: 'ide-test-runner-panel__run',
        label: isRunning ? jt('ide.testRunner.runningEllipsis', 'Running…') : jt('ide.testRunner.run', 'Run'),
        ariaLabel: jt('ide.testRunner.runConfig', 'Run {label}', { label: config.label || config.id }),
        disabled: runDisabled,
        dataset: { 'test-runner-run': config.id },
      });
    }

    function buildShowOutputButton(config) {
      return buildActionButton({
        variant: 'ghost', className: 'ide-test-runner-panel__show-output',
        label: jt('ide.testRunner.showOutput', 'Show output'),
        ariaLabel: jt('ide.testRunner.showOutputFor', 'Show output for {label}', { label: config.label || config.id }),
        dataset: { 'test-runner-show-output': config.id },
      });
    }

    // UIUX-033: a live run on this config disables Remove — the backend
    // already refuses this write (CONFIG_ACTIVE_RUN), but a client-side guard
    // avoids even the optimistic-removal round trip: the row must never flash
    // out of the list while the process is still running. Stop lives only on
    // buildActiveRunCard, which stays reachable independent of this row.
    function buildRemoveButton(config, removeDisabled) {
      return buildActionButton({
        variant: 'ghost',
        className: 'ide-test-runner-panel__remove',
        label: jt('common.remove', 'Remove'),
        ariaLabel: jt('ide.testRunner.removeConfig', 'Remove {label}', { label: config.label || config.id }),
        disabled: removeDisabled === true,
        dataset: { 'test-runner-remove': config.id },
      });
    }

    // "by Jenny · 2m ago" beside the status pill. Empty when nothing has run.
    function buildAttribution(state, id) {
      const attribution = gateUtils.attributionFor(lastRecord(state, id), now());
      if (!attribution.text) return '';
      return `<span class="ide-test-runner-panel__by" data-initiator="${escapeHtml(attribution.initiator)}">${escapeHtml(attribution.text)}</span>`;
    }

    function buildRow(config, state) {
      const id = config.id;
      const activeRun = state.activeRun || null;
      const isRunning = Boolean(activeRun) && String(state.activeConfigId || '') === id;
      const runDisabled = Boolean(activeRun);
      const unconfirmed = isStopUnconfirmed(state, id);
      const status = isRunning && !unconfirmed ? 'running' : lastStatus(state, id);
      // The gate is marked with a filled dot before the label -- never a
      // left-border bar (design law).
      const gateDot = config.gate === true
        ? '<span class="ide-test-runner-panel__gate-dot" role="img" aria-label="' + escapeHtml(jt('ide.testRunner.verificationGate', 'Verification gate')) + '" title="' + escapeHtml(jt('ide.testRunner.verificationGate', 'Verification gate')) + '"></span>'
        : '';
      return `<div class="ide-test-runner-panel__row" data-config-id="${escapeHtml(id)}"${config.gate === true ? ' data-gate="1"' : ''}>`
        + `<span class="ide-test-runner-panel__label">${gateDot}${escapeHtml(config.label || id)}</span>`
        + `<span class="ide-test-runner-panel__status" data-status="${escapeHtml(status)}">${escapeHtml(STATUS_LABELS[status] || status)}</span>`
        + (unconfirmed ? `<span class="ide-test-runner-panel__status" data-status="unconfirmed">${escapeHtml(STOP_UNCONFIRMED_LABEL)}</span>` : '')
        + buildAttribution(state, id)
        + `<span class="ide-test-runner-panel__cmd">${escapeHtml(config.command || '')}</span>`
        + '<span class="ide-test-runner-panel__row-actions">'
        + (getRunOutput(id) ? buildShowOutputButton(config) : '')
        + buildRunButton(config, runDisabled, isRunning)
        + buildRemoveButton(config, isRunning)
        + '</span>'
        + '</div>';
    }

    function buildField(id, label, placeholder, maxLength, dataset) {
      if (typeof textField !== 'function') {
        return '';
      }
      return textField({
        id,
        label,
        placeholder,
        maxLength,
        dataset,
        ariaLabel: label,
        className: 'ide-test-runner-panel__field',
      });
    }

    function buildForm() {
      const add = typeof actionButton === 'function'
        ? actionButton({
          variant: 'primary',
          size: 'sm',
          className: 'ide-test-runner-panel__add',
          label: jt('ide.testRunner.addTest', 'Add test'),
          ariaLabel: jt('ide.testRunner.addTestConfiguration', 'Add test configuration'),
          title: jt('ide.testRunner.addTestConfigurationTitle', 'Add a test configuration'),
          dataset: { 'test-runner-add': '1' },
        })
        : '';
      return '<div class="ide-test-runner-panel__form">'
        + '<div class="ide-test-runner-panel__form-title">' + escapeHtml(jt('ide.testRunner.newConfiguration', 'New configuration')) + '</div>'
        + buildField('ideTestRunnerFieldId', 'Id', 'unit', 64)
        + buildField('ideTestRunnerFieldLabel', 'Label', jt('ide.testRunner.unitTests', 'Unit tests'), 80)
        + buildField('ideTestRunnerFieldCommand', 'Command', 'npm test', 1000, { ltr: 'true' })
        + buildField('ideTestRunnerFieldCwd', jt('ide.testRunner.workingDir', 'Working dir'), jt('ide.testRunner.workspaceRoot', '(workspace root)'), 300, { ltr: 'true' })
        // Why a save dropped the new entry (invalid or duplicate id, ...). Set
        // imperatively after the save resolves; hidden while empty.
        + '<div class="ide-test-runner-panel__form-note" role="status" hidden></div>'
        + add
        + '</div>';
    }

    function buildGateHeader(state, configs) {
      return gateUtils.buildGateHeaderMarkup({ configs, state, selectField, escapeHtml });
    }

    // Every field the markup reads must be here or the panel will not repaint
    // when it changes. Gate designation, mode, and run attribution are part of
    // this key -- and deliberately NOT part of configsSig below.
    function computeKey(state, configs) {
      return JSON.stringify([
        configs.map((c) => [
          c && c.id,
          c && c.label,
          c && c.command,
          c && c.cwd,
          c && c.gate === true,
          c && c.gateOnFailure,
          (getRunOutput(c && c.id) || {}).runId || '',
          historyFor(state, c && c.id).slice(-30).map((run) => run && [
            run.status, run.durationMs, run.startedAt, run.passedCount, run.failedCount,
            run.initiator, run.gateAttempt, run.skipReason, run.terminationConfirmed,
          ]),
        ]),
        state.activeRun || null,
        state.activeConfigId || null,
      ]);
    }

    function mountHistory(host, state, configs) {
      if (!renderTestRunnerHistoryStrip) return;
      const rows = host.querySelectorAll('.ide-test-runner-panel__row[data-config-id]');
      configs.filter((config) => config && config.id).forEach((config, index) => {
        const strip = renderTestRunnerHistoryStrip(host.ownerDocument, historyFor(state, config.id));
        if (strip && rows[index]) rows[index].appendChild(strip);
      });
    }

    // UIUX-033: a Stop control bound to the RUN itself (activeRun/
    // activeConfigId), not to a config row's presence in `configs`. Always
    // renders while a run is active, even for a configId that no longer
    // resolves to any entry in the list. It is the ONLY Stop (a per-row copy
    // duplicated it and could vanish with the row).
    function buildActiveRunCard(state, configs) {
      const activeRun = state.activeRun || null;
      if (!activeRun) {
        return '';
      }
      const activeConfigId = String(state.activeConfigId || '');
      const config = configs.find((c) => c && c.id === activeConfigId) || null;
      const label = config ? (config.label || config.id) : (activeConfigId || jt('ide.testRunner.removedConfiguration', 'a removed configuration'));
      const unconfirmed = isStopUnconfirmed(state, activeConfigId);
      const stopBtn = buildActionButton({
        variant: 'danger',
        className: 'ide-test-runner-panel__active-run-stop',
        label: jt('ide.testRunner.stop', 'Stop'),
        ariaLabel: jt('ide.testRunner.stopConfig', 'Stop {label}', { label }),
        dataset: { 'test-runner-abort': activeConfigId || 'active' },
      });
      return `<div class="ide-test-runner-panel__active-run${unconfirmed ? ' ide-test-runner-panel__active-run--unconfirmed' : ''}" role="status">`
        + `<span class="ide-test-runner-panel__active-run-label">${escapeHtml(jt('ide.testRunner.runningLabel', 'Running: {label}', { label }))}</span>`
        + (unconfirmed ? `<span class="ide-test-runner-panel__status" data-status="unconfirmed">${escapeHtml(STOP_UNCONFIRMED_LABEL)}</span>` : '')
        + stopBtn
        + '</div>';
    }

    // A state push (a run starting/finishing, Jenny's gate runs) swaps only the
    // header/card/list region in front of the add-config form, which stays the
    // same node (typed values, focus, form note survive). A focused list control
    // hands focus to its equivalent; a clicked Run that is now disabled hands it
    // to the Stop that appeared, and a Stop gone with its run back to that Run.
    // False when a sibling view replaced the shared host (full repaint needed).
    function swapBody(host, body) {
      const formEl = paintedRoot && paintedRoot.parentNode === host && host.childElementCount === 1
        ? paintedRoot.querySelector(':scope > .ide-test-runner-panel__form') : null;
      if (!formEl) return false;
      const active = host.ownerDocument.activeElement;
      const attr = active && !formEl.contains(active) && paintedRoot.contains(active)
        ? FOCUS_ATTRS.find((name) => active.hasAttribute(name)) : null;
      const value = attr ? active.getAttribute(attr) : null;
      while (formEl.previousSibling) formEl.previousSibling.remove();
      formEl.insertAdjacentHTML('beforebegin', body);
      if (!attr) return true;
      const find = (name, v) => Array.from(paintedRoot.querySelectorAll(`[${name}]`)).find((el) => el.getAttribute(name) === v) || null;
      let target = find(attr, value);
      if (!target || target.disabled) {
        target = attr === 'data-test-runner-abort' ? find('data-test-runner-run', value) : paintedRoot.querySelector('[data-test-runner-abort]');
      }
      if (target && !target.disabled) target.focus();
      return true;
    }

    function render() {
      const host = getMountEl();
      if (!host) {
        return;
      }
      ensureBound(host);
      const state = getState() || {};
      const configs = Array.isArray(state.configs) ? state.configs : [];
      const key = computeKey(state, configs);
      // Skip the rebuild when nothing observable changed so an idle re-render
      // never clobbers in-progress authoring-form input — BUT only while our panel
      // is still mounted. The bottom-panel content host is shared across views, so
      // a sibling view (terminal/problems/run) may have replaced our markup since
      // the last render; if so, repaint even when the state key is unchanged.
      if (host.__trPanelKey === key && host.querySelector('.ide-test-runner-panel')) {
        return;
      }
      host.__trPanelKey = key;
      // Drop the optimistic overlay only when the CANONICAL configs actually change
      // (the echo of our write, or an external edit) — NOT on an activeRun/status
      // key change (a run started/finished), which would otherwise strand a second
      // in-flight authoring mutation on a stale pre-save baseline (data loss).
      const configsSig = JSON.stringify(configs.map((c) => [c && c.id, c && c.label, c && c.command, c && c.cwd]));
      if (host.__trPanelConfigsSig !== configsSig) {
        host.__trPanelConfigsSig = configsSig;
        pendingConfigs = null;
      }
      const rows = configs.filter((c) => c && c.id).map((c) => buildRow(c, state)).join('');
      const body = buildGateHeader(state, configs)
        + buildActiveRunCard(state, configs)
        + '<div class="ide-test-runner-panel__list">'
        + (rows || '<div class="ide-test-runner-panel__empty">' + escapeHtml(jt('ide.testRunner.noConfigurations', 'No test configurations yet.')) + '</div>')
        + '</div>';
      if (!swapBody(host, body)) {
        host.innerHTML = '<div class="ide-test-runner-panel">' + body + buildForm() + '</div>';
        paintedRoot = host.firstElementChild;
      }
      mountHistory(host, state, configs);
    }

    // WIDE-032: fire the write, and if it comes back refused or rejected, roll
    // the local composition baseline back to what it was before this mutation -
    // otherwise a swallowed failure would strand later add/remove calls on a
    // phantom edit that was never actually persisted. Guarded by reference
    // identity so a rollback can never clobber a NEWER mutation that already
    // superseded this one while the write was in flight.
    function saveAndReconcile(next, baseline) {
      if (typeof actions.saveConfigs !== 'function') {
        return null;
      }
      const outcome = actions.saveConfigs(next);
      if (outcome && typeof outcome.then === 'function') {
        return outcome.then((result) => {
          if (result && result.ok === false && pendingConfigs === next) {
            pendingConfigs = baseline;
          }
          return result;
        });
      }
      return null;
    }

    function setFormNote(text) {
      const host = getMountEl();
      const note = host ? host.querySelector('.ide-test-runner-panel__form-note') : null;
      if (!note) return;
      note.textContent = text || '';
      note.hidden = !text;
    }

    function clearForm(host) {
      ['#ideTestRunnerFieldId', '#ideTestRunnerFieldLabel', '#ideTestRunnerFieldCommand', '#ideTestRunnerFieldCwd']
        .forEach((sel) => {
          const el = host.querySelector(sel);
          if (el) el.value = '';
        });
    }

    function handleAdd() {
      const host = getMountEl();
      if (!host) {
        return;
      }
      const read = (sel) => {
        const el = host.querySelector(sel);
        return el ? String(el.value || '').trim() : '';
      };
      const id = read('#ideTestRunnerFieldId');
      const command = read('#ideTestRunnerFieldCommand');
      // The id + command are the only required fields; an empty add is a no-op.
      if (!id || !command) {
        return;
      }
      // A duplicate never reaches the store: the user's mental model is "I
      // already have a `unit`", so say exactly that instead of a silent drop.
      if (currentConfigs().some((c) => c && c.id === id)) {
        setFormNote(gateUtils.describeRejection({ id, reason: 'duplicate_id' }));
        return;
      }
      setFormNote('');
      const baseline = pendingConfigs;
      const next = currentConfigs().concat([{
        id,
        label: read('#ideTestRunnerFieldLabel'),
        command,
        cwd: read('#ideTestRunnerFieldCwd'),
      }]);
      pendingConfigs = next;
      const outcome = saveAndReconcile(next, baseline);
      if (!outcome) {
        return;
      }
      // Clear on CONFIRMED success only: a refused save keeps the user's input
      // for correction, and a normalize-drop (invalid id) says why.
      outcome.then((result) => {
        if (!result || result.ok === false) {
          return;
        }
        const rejection = Array.isArray(result.rejected)
          ? result.rejected.find((entry) => entry && String(entry.id || '') === id)
          : null;
        if (rejection) {
          setFormNote(gateUtils.describeRejection(rejection));
          return;
        }
        const live = getMountEl();
        if (live) {
          clearForm(live);
          setFormNote('');
        }
      });
    }

    // Gate designation: rewrite the `gate` flag across the set (at most one
    // true) and keep the on-failure mode with whichever row holds it. The
    // header's mode select is the workspace's choice, so it follows the gate
    // to a new configuration rather than resetting.
    function handleGateConfigChange(configId, modeHint) {
      const previousGate = gateUtils.findGate(currentConfigs());
      const mode = String(modeHint || (previousGate && previousGate.gateOnFailure) || 'retry');
      const baseline = pendingConfigs;
      const next = currentConfigs().map((c) => {
        const isGate = Boolean(configId) && c && c.id === configId;
        return { ...c, gate: isGate, gateOnFailure: isGate ? mode : '' };
      });
      pendingConfigs = next;
      saveAndReconcile(next, baseline);
    }

    function handleGateModeChange(mode) {
      const gate = gateUtils.findGate(currentConfigs());
      if (!gate) {
        return;
      }
      const baseline = pendingConfigs;
      const next = currentConfigs().map((c) => (c && c.id === gate.id ? { ...c, gateOnFailure: mode } : c));
      pendingConfigs = next;
      saveAndReconcile(next, baseline);
    }

    function onChange(event) {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') {
        return;
      }
      const host = getMountEl();
      if (target.closest('[data-test-runner-gate-config]')) {
        const modeEl = host ? host.querySelector('[data-test-runner-gate-mode]') : null;
        handleGateConfigChange(String(target.value || ''), modeEl ? String(modeEl.value || '') : '');
        return;
      }
      if (target.closest('[data-test-runner-gate-mode]')) {
        handleGateModeChange(String(target.value || 'retry'));
      }
    }

    function handleRemove(configId) {
      if (!configId) {
        return;
      }
      // UIUX-033: refuse client-side (defense-in-depth alongside the backend's
      // CONFIG_ACTIVE_RUN refusal) — never even attempt to compose a save that
      // would drop the configuration with a live run.
      const state = getState() || {};
      if (state.activeRun && String(state.activeConfigId || '') === configId) {
        return;
      }
      const baseline = pendingConfigs;
      const next = currentConfigs().filter((c) => c && c.id !== configId);
      pendingConfigs = next;
      saveAndReconcile(next, baseline);
    }

    function configIdOf(node) {
      const row = node && typeof node.closest === 'function' ? node.closest('[data-config-id]') : null;
      return row ? String(row.dataset.configId || '') : '';
    }

    function onClick(event) {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') {
        return;
      }
      if (target.closest('[data-test-runner-add]')) {
        handleAdd();
        return;
      }
      const removeBtn = target.closest('[data-test-runner-remove]');
      if (removeBtn && !removeBtn.disabled) {
        handleRemove(configIdOf(removeBtn));
        return;
      }
      if (removeBtn) {
        return;
      }
      const showBtn = target.closest('[data-test-runner-show-output]');
      if (showBtn) {
        actions.showOutput?.(configIdOf(showBtn));
        return;
      }
      const abortBtn = target.closest('[data-test-runner-abort]');
      if (abortBtn) {
        if (typeof actions.abort === 'function') {
          actions.abort();
        }
        return;
      }
      const runBtn = target.closest('[data-test-runner-run]');
      if (runBtn && !runBtn.disabled) {
        const id = configIdOf(runBtn);
        if (id && typeof actions.runConfig === 'function') {
          actions.runConfig(id);
        }
      }
    }

    function ensureBound(host) {
      if (!host || host.dataset.trPanelBound === '1') {
        return;
      }
      host.dataset.trPanelBound = '1';
      boundHost = host;
      host.addEventListener('click', onClick);
      host.addEventListener('change', onChange);
    }

    function bindEvents() {
      ensureBound(getMountEl());
    }

    // A workspace-root switch must not carry the old root's add-form draft into
    // the new one: drop the kept form so the next render repaints it empty.
    function resetForRoot() {
      paintedRoot = null;
      pendingConfigs = null;
      const host = getMountEl();
      if (host) host.__trPanelKey = null;
    }

    function dispose() {
      if (boundHost) {
        boundHost.removeEventListener('click', onClick);
        boundHost.removeEventListener('change', onChange);
        delete boundHost.dataset.trPanelBound;
        boundHost = null;
      }
    }

    return { render, bindEvents, dispose, resetForRoot };
  }

  // STATUS_LABELS is exported for focused panel tests.
  return { createIdeTestRunnerPanel, STATUS_LABELS };
});
