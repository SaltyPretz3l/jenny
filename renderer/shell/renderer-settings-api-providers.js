/* renderer/shell/renderer-settings-api-providers.js
 *
 * Settings > Models API-key providers (row 78): one row per provider, plus an
 * "Add provider" row, under Cloud providers in Engines and providers; each
 * row's editor lives in its Manage drawer. The main process owns instances,
 * keys and discovery (services/backend/api-provider-service.js); this
 * controller registers the rows, owns the view state of the open drawer, the
 * bridge subscription and the actions. A key goes out once through the
 * write-only setKey; it is never stored here, and the state the main process
 * sends carries only hasKey.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsApiProviders = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const viewModule = (typeof globalThis !== 'undefined' && globalThis.rendererSettingsApiProvidersView)
    || (typeof require === 'function' ? require('./renderer-settings-api-providers-view') : null);

  const SERVICES_READY_EVENT = 'model-library-services-ready';
  const HOST_ID = 'apiProvidersDrawerHost';
  const ADD_ID = 'api-add';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback
    || ((key, fallback, params) => (params ? String(fallback).replace(/\{(\w+)\}/g, (m, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : m)) : fallback));

  // Fields whose value and focus survive a repaint (a push can land mid-typing).
  const KEPT_FIELDS = [
    'api-provider-key', 'api-provider-name', 'api-provider-search', 'api-provider-add-model', 'api-custom',
    'api-provider-credit', 'api-provider-warn',
  ];

  function normalizeState(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: source.enabled === true,
      localOnly: source.localOnly === true,
      presets: Array.isArray(source.presets) ? source.presets : [],
      maxInstances: Number.isInteger(source.maxInstances) ? source.maxInstances : 0,
      instances: (Array.isArray(source.instances) ? source.instances : []).map((instance) => ({
        ...instance,
        models: Array.isArray(instance?.models) ? instance.models : [],
        discovery: instance?.discovery && typeof instance.discovery === 'object'
          ? instance.discovery : { fetchedAt: null, error: null, rows: [] },
      })),
    };
  }

  function emptyDraft() {
    return { label: '', endpoint: '', transport: 'openai_chat_completions_v1', authProfile: 'api_key_bearer' };
  }

  function createApiProvidersController(options = {}) {
    const windowRef = options.windowRef || (typeof globalThis !== 'undefined' ? globalThis.window || globalThis : null);
    const documentRef = options.documentRef || windowRef?.document || null;
    const inventory = options.inventory || windowRef?.inventory || globalThis.inventory || {};
    const getBridge = typeof options.getBridge === 'function'
      ? options.getBridge : () => windowRef?.jennyShell?.apiProviders || null;
    const getServices = () => {
      if (typeof options.services === 'function') return options.services() || null;
      const module = windowRef?.modelLibraryServices;
      return module && typeof module.shared === 'function' ? module.shared({ documentRef, windowRef }) : null;
    };
    const refreshComposerModels = typeof options.refreshComposerModels === 'function'
      ? options.refreshComposerModels
      : () => windowRef?.rendererSnapshotRefresh?.instance?.refreshSnapshots?.();
    // Tune… on a model row and Open Console: the shell owns both; resolved when clicked.
    const openModelTuning = typeof options.openModelTuning === 'function'
      ? options.openModelTuning
      : (modelId, trigger) => windowRef?.rendererModelTuningDrawerController?.open?.(modelId, trigger);
    const openConsole = typeof options.openConsole === 'function'
      ? options.openConsole
      : () => (windowRef?.rendererShellRecoveryActions || globalThis.rendererShellRecoveryActions)?.openConsoleBilling?.(windowRef);
    const view = viewModule.createView({
      inventory,
      textField: (opts) => (windowRef?.inventoryTextField || globalThis.inventoryTextField)?.(opts) || '',
      selectField: (opts) => (windowRef?.inventorySelectField || globalThis.inventorySelectField)?.(opts) || '',
    });
    let state = normalizeState(null);
    const ui = {
      editing: '', replacingKey: '', pinOpen: '', confirmRemove: '', query: '', busy: '',
      addPreset: '', customDraft: null, errors: {},
      creditEditing: '', cacheTtlPending: {},
    };
    let generation = 0;
    let disposed = false;
    let bound = false;
    let unsubscribe = null;
    let host = null; // the open drawer's body host, a fresh node per open
    const hostCleanups = [];
    const registered = new Map(); // row id -> what the table shows of it that only a re-register can change
    const listeners = [];

    function instanceById(id) {
      return state.instances.find((instance) => instance.id === id) || null;
    }

    function keptFieldKey(element) {
      for (const name of KEPT_FIELDS) {
        const value = element?.getAttribute?.(`data-${name}`);
        if (value !== null && value !== undefined) return `${name}=${value}`;
      }
      return '';
    }

    function captureFields() {
      const kept = new Map();
      for (const element of host?.querySelectorAll('input') || []) {
        const key = keptFieldKey(element);
        // A disabled field holds no typing: after the first credit it renders enabled with $5.00.
        if (key && !element.disabled) kept.set(key, element.value);
      }
      const active = documentRef?.activeElement;
      const inHost = host?.contains(active);
      // A segmented option has no field key: the group and the option's value find it again.
      const group = inHost ? active.closest?.('[data-api-provider-cache-ttl]') : null;
      return {
        kept, focused: inHost ? keptFieldKey(active) : '',
        option: group ? { instanceId: group.getAttribute('data-api-provider-cache-ttl'), value: active.getAttribute('data-value') } : null,
      };
    }

    function restoreFields(snapshot) {
      for (const element of host?.querySelectorAll('input') || []) {
        const key = keptFieldKey(element);
        // A disabled field (Warn me below once the credit is cleared) takes the new state, not the old text.
        if (key && snapshot.kept.has(key) && !element.disabled) element.value = snapshot.kept.get(key);
        if (key && key === snapshot.focused) element.focus();
      }
      if (snapshot.option) {
        const group = [...host?.querySelectorAll('[data-api-provider-cache-ttl]') || []]
          .find((node) => node.getAttribute('data-api-provider-cache-ttl') === snapshot.option.instanceId);
        [...group?.querySelectorAll('[data-value]') || []].find((node) => node.getAttribute('data-value') === snapshot.option.value)?.focus();
      }
    }

    function applySearch() {
      const query = ui.query.trim().toLowerCase();
      for (const row of host?.querySelectorAll('[data-api-model]') || []) {
        row.hidden = Boolean(query) && !row.getAttribute('data-api-model').toLowerCase().includes(query);
      }
    }

    function rowEntry(instance, index) {
      return {
        id: `api:${instance.id}`, kind: 'cloud', order: 30 + index, name: instance.label, what: viewModule.hostOf(instance.endpoint),
        getStatus: () => {
          const current = instanceById(instance.id);
          return current ? view.rowStatus(current, state.localOnly) : { text: '', tone: 'off', set: true };
        },
        renderDrawer: (body) => openDrawerHost(body, { 'data-api-provider-instance': instance.id }, instance.id),
        onDrawerClose: () => { ui.editing = ''; closeEditorState(); },
      };
    }

    function addEntry() {
      return {
        id: ADD_ID, kind: 'cloud', order: 999, inSummary: false,
        name: jt('settings.apiProviders.addRowName', 'Add provider'),
        what: jt('settings.apiProviders.addRowWhat', 'Your own key, or any compatible endpoint'),
        actionLabel: jt('settings.apiProviders.addRowAction', 'Add…'),
        drawerTitle: jt('settings.apiProviders.addLabel', 'Add a provider'),
        getStatus: () => view.addStatus(state.instances.length),
        renderDrawer: (body) => openDrawerHost(body, { 'data-api-provider-add': '' }, ''),
        onDrawerClose: () => { ui.customDraft = null; delete ui.errors.add; },
      };
    }

    function openDrawerHost(body, attributes, editing) {
      const node = documentRef.createElement('div');
      node.id = HOST_ID;
      for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
      body.replaceChildren(node);
      ui.editing = editing;
      closeEditorState();
      render();
    }

    // One row per provider, then the add row; the rows follow the state, and are absent while the feature is off.
    function syncRows() {
      const svc = getServices();
      if (!svc) return null;
      const wanted = state.enabled ? [...state.instances.map(rowEntry), addEntry()] : [];
      const ids = new Set(wanted.map((entry) => entry.id));
      for (const id of [...registered.keys()]) {
        if (!ids.has(id)) { svc.unregister(id); registered.delete(id); }
      }
      for (const entry of wanted) {
        const signature = `${entry.order}|${entry.name}|${entry.what}`;
        if (registered.get(entry.id) !== signature || !svc.has(entry.id)) {
          svc.register(entry);
          registered.set(entry.id, signature);
        } else {
          svc.refresh(entry.id);
        }
      }
      return svc;
    }

    // A drawer host is a fresh node on every open: listeners follow the node the page has now.
    function syncHost() {
      const node = documentRef?.getElementById?.(HOST_ID) || null;
      if (node === host) return host;
      for (const cleanup of hostCleanups.splice(0)) cleanup();
      host = node;
      if (host?.addEventListener) {
        for (const [type, handler] of [['click', onClick], ['input', onInput], ['change', onChange], ['keydown', onKeyDown], ['inv-segmented-change', onSegmentedChange]]) {
          host.addEventListener(type, handler);
          hostCleanups.push(() => node.removeEventListener(type, handler));
        }
      }
      return host;
    }

    function render() {
      if (disposed || typeof inventory.settingsField !== 'function') return;
      syncRows();
      if (!syncHost()) return;
      if (!ui.addPreset) ui.addPreset = state.presets[0]?.id || viewModule.CUSTOM_PRESET_ID;
      if (ui.editing && !instanceById(ui.editing)) ui.editing = '';
      const snapshot = captureFields();
      const id = host.getAttribute('data-api-provider-instance');
      const instance = id ? instanceById(id) : null;
      host.innerHTML = id ? (instance ? view.instanceDrawer(instance, ui, state.localOnly) : '') : view.addDrawer(state, ui);
      restoreFields(snapshot);
      applySearch();
    }

    function adopt(raw) {
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.instances)) return false;
      state = normalizeState(raw);
      return true;
    }

    async function refresh() {
      const ticket = ++generation;
      try {
        const result = await getBridge()?.getState?.();
        if (!disposed && ticket === generation) adopt(result);
      } catch (_error) { /* the group renders nothing until a state arrives */ }
      render();
    }

    function refreshComposerSoon() {
      if (!disposed) Promise.resolve().then(refreshComposerModels).catch(() => {});
    }

    // One action at a time; the main process pushes the new state, and a
    // refused action shows its coded message under the editor or the add row.
    async function run(kind, errorScope, task) {
      if (disposed || ui.busy) return null;
      ui.busy = kind;
      delete ui.errors[errorScope];
      render();
      let result = null;
      try {
        result = await task(getBridge());
        if (result && result.ok === false && kind !== `discover:${errorScope}`) {
          ui.errors[errorScope] = viewModule.errorText(result.code, instanceById(errorScope)?.label, result.status);
        }
      } catch (_error) {
        ui.errors[errorScope] = viewModule.errorText('');
      } finally {
        ui.busy = '';
        render();
      }
      return result;
    }

    // A number field reads '' for text the browser cannot parse: that is an invalid entry, not "clear".
    function inputValue(selector) {
      const input = host?.querySelector(selector);
      return input?.validity?.badInput ? 'invalid' : String(input?.value || '');
    }

    function closeEditorState() {
      ui.replacingKey = '';
      ui.pinOpen = '';
      ui.confirmRemove = '';
      ui.query = '';
      ui.creditEditing = '';
    }

    async function saveKey(instanceId) {
      const field = host?.querySelector(`[data-api-provider-key="${instanceId}"]`);
      const key = String(field?.value || '').trim();
      if (!key) {
        ui.errors[instanceId] = viewModule.errorText('invalid_key');
        render();
        return;
      }
      // Another action in flight: keep the pasted key in the field rather than drop it.
      if (disposed || ui.busy) return;
      if (field) field.value = '';
      const result = await run('key', instanceId, (bridge) => bridge.setKey({ instanceId, key }));
      if (result?.ok) {
        ui.replacingKey = '';
        // A fresh key with nothing listed yet loads the list straight away, unless Force local stops it.
        const instance = instanceById(instanceId);
        if (instance && !instance.discovery.fetchedAt && !instance.discoveryBlocked) void discover(instanceId);
        else render();
      }
    }

    function discover(instanceId) {
      return run(`discover:${instanceId}`, instanceId, (bridge) => bridge.discover({ instanceId }));
    }

    async function addProvider() {
      if (ui.addPreset === viewModule.CUSTOM_PRESET_ID) {
        if (!ui.customDraft) {
          ui.customDraft = emptyDraft();
          render();
          host?.querySelector('[data-api-custom="label"]')?.focus?.();
          return;
        }
      }
      const request = ui.addPreset === viewModule.CUSTOM_PRESET_ID
        ? { presetId: viewModule.CUSTOM_PRESET_ID, ...ui.customDraft }
        : { presetId: ui.addPreset };
      const result = await run('add', 'add', (bridge) => bridge.addInstance(request));
      if (result?.ok) {
        ui.customDraft = null;
        closeEditorState();
        // Close the add drawer and open the new provider's: its row exists once the state has arrived.
        const rowId = `api:${result.instanceId}`;
        if (!getServices()?.has(rowId)) await refresh();
        await Promise.resolve();
        if (!disposed && getServices()?.open(rowId)) host?.querySelector(`[data-api-provider-key="${result.instanceId}"]`)?.focus?.();
      }
    }

    // The credit estimate: the dollar field's text (empty clears it) goes out with the stored warning level.
    async function saveCredit(instanceId) {
      const instance = instanceById(instanceId);
      const scope = `${instanceId}:credit`;
      if (!instance || disposed || ui.busy) return;
      const parsed = viewModule.parseUsd(inputValue(`[data-api-provider-credit="${instanceId}"]`));
      if (!parsed.ok) {
        ui.errors[scope] = viewModule.invalidAmountText();
        render();
        return;
      }
      // The service keeps the current warning level (or its $5.00 default) when none is sent.
      const result = await run('credit', scope, async (bridge) => {
        const reply = await bridge.setCredit({ instanceId, amountUsd: parsed.value });
        if (reply?.ok) ui.creditEditing = '';
        return reply;
      });
      if (result?.ok) (host?.querySelector('[data-action="apiProvidersCreditUpdate"]') || host?.querySelector(`[data-api-provider-credit="${instanceId}"]`))?.focus?.();
    }

    // Warn me below: only the level changes; the service keeps the count (amountUsd left out).
    async function saveWarn(instanceId) {
      const credit = instanceById(instanceId)?.credit;
      const scope = `${instanceId}:warn`;
      if (!credit || disposed) return;
      const parsed = viewModule.parseUsd(inputValue(`[data-api-provider-warn="${instanceId}"]`));
      if (!parsed.ok || parsed.value === null) {
        ui.errors[scope] = viewModule.invalidAmountText();
        render();
        return;
      }
      if (parsed.value === credit.warnUsd) {
        if (ui.errors[scope]) { delete ui.errors[scope]; render(); }
        return;
      }
      await run('warn', scope, (bridge) => bridge.setCredit({ instanceId, warnUsd: parsed.value }));
    }

    function pinValue(selector) {
      const value = Number.parseInt(inputValue(selector), 10);
      return Number.isFinite(value) && value > 0 ? value : undefined;
    }

    const ACTIONS = {
      apiProvidersSaveKey: (id) => saveKey(id),
      apiProvidersReplaceKey: (id) => { ui.replacingKey = id; render(); host?.querySelector(`[data-api-provider-key="${id}"]`)?.focus?.(); },
      apiProvidersCancelReplace: () => { ui.replacingKey = ''; render(); },
      apiProvidersClearKey: (id) => run('key', id, (bridge) => bridge.clearKey({ instanceId: id })),
      apiProvidersDiscover: (id) => discover(id),
      apiProvidersLimits: (_id, target) => {
        const model = target.getAttribute('data-model') || '';
        ui.pinOpen = ui.pinOpen === model ? '' : model;
        render();
      },
      apiProvidersSavePin: (_id, target) => {
        // Read before run() repaints the row.
        const pin = { contextLength: pinValue('#apiProvidersPinContext'), maxOutputTokens: pinValue('#apiProvidersPinOutput') };
        return run('pin', ui.editing, (bridge) => bridge.setModelPin({
          instanceId: ui.editing, modelId: target.getAttribute('data-model'), pin,
        }));
      },
      apiProvidersClearPin: (_id, target) => run('pin', ui.editing, (bridge) => bridge.setModelPin({
        instanceId: ui.editing, modelId: target.getAttribute('data-model'), pin: {},
      })).then(() => { ui.pinOpen = ''; render(); }),
      apiProvidersTune: (_id, target) => openModelTuning(target.getAttribute('data-model') || '', target),
      apiProvidersOpenConsole: () => openConsole(),
      apiProvidersCreditUpdate: (id) => {
        ui.creditEditing = id;
        render();
        host?.querySelector(`[data-api-provider-credit="${id}"]`)?.focus?.();
      },
      apiProvidersCreditCancel: (id) => {
        ui.creditEditing = '';
        delete ui.errors[`${id}:credit`];
        render();
        host?.querySelector('[data-action="apiProvidersCreditUpdate"]')?.focus?.();
      },
      apiProvidersCreditSave: (id) => saveCredit(id),
      apiProvidersAddModel: async (id) => {
        const modelId = inputValue(`[data-api-provider-add-model="${id}"]`).trim();
        if (!modelId) return;
        const result = await run('model', id, (bridge) => bridge.setModelEnabled({ instanceId: id, modelId, enabled: true }));
        const field = host?.querySelector(`[data-api-provider-add-model="${id}"]`);
        if (result?.ok && field) field.value = '';
      },
      apiProvidersRemoveAsk: (id) => { ui.confirmRemove = id; render(); },
      apiProvidersRemoveCancel: () => { ui.confirmRemove = ''; render(); },
      apiProvidersRemoveConfirm: async (id) => {
        const result = await run('remove', id, (bridge) => bridge.removeInstance({ instanceId: id }));
        if (result?.ok) {
          ui.editing = '';
          closeEditorState();
          render();
        }
      },
      apiProvidersAdd: () => addProvider(),
      apiProvidersCustomSubmit: () => addProvider(),
      apiProvidersCustomCancel: () => { ui.customDraft = null; delete ui.errors.add; render(); },
    };

    function onClick(event) {
      const target = event?.target?.closest?.('[data-action]');
      if (!target || target.disabled || !host?.contains?.(target)) return;
      const handler = ACTIONS[target.getAttribute('data-action')];
      if (handler) void handler(target.getAttribute('data-instance') || '', target);
    }

    function onInput(event) {
      const target = event?.target;
      if (target?.hasAttribute?.('data-api-provider-search')) {
        ui.query = target.value;
        applySearch();
      } else if (target?.hasAttribute?.('data-api-custom') && ui.customDraft) {
        ui.customDraft[target.getAttribute('data-api-custom')] = target.value;
      }
    }

    function onChange(event) {
      const target = event?.target;
      if (!target?.getAttribute) return;
      const toggle = target.getAttribute('data-api-model-toggle');
      if (toggle !== null && ui.editing) {
        void run('model', ui.editing, (bridge) => bridge.setModelEnabled({
          instanceId: ui.editing, modelId: toggle, enabled: target.checked === true,
        }));
      } else if (target.hasAttribute('data-api-provider-preset')) {
        ui.addPreset = target.value;
        if (ui.addPreset !== viewModule.CUSTOM_PRESET_ID) ui.customDraft = null;
        delete ui.errors.add;
        render();
      } else if (target.hasAttribute('data-api-custom') && ui.customDraft) {
        ui.customDraft[target.getAttribute('data-api-custom')] = target.value;
        if (target.getAttribute('data-api-custom') === 'transport') {
          ui.customDraft.authProfile = viewModule.TRANSPORT_AUTH[target.value]?.[0] || 'api_key_bearer';
          render();
        }
      } else if (target.hasAttribute('data-api-provider-warn')) {
        void saveWarn(target.getAttribute('data-api-provider-warn'));
      } else if (target.hasAttribute('data-api-provider-name')) {
        const instanceId = target.getAttribute('data-api-provider-name');
        const label = String(target.value || '').trim();
        if (label && label !== instanceById(instanceId)?.label) {
          void run('rename', instanceId, (bridge) => bridge.renameInstance({ instanceId, label }));
        }
      }
    }

    // The prompt cache lifetime saves at once; the value shows while the call runs and falls back if it fails.
    function onSegmentedChange(event) {
      const instanceId = event?.target?.getAttribute?.('data-api-provider-cache-ttl');
      const instance = instanceId ? instanceById(instanceId) : null;
      if (!instance || instance.cacheTtlSupported !== true) return;
      const cacheTtl = event.detail?.value === '5m' ? '5m' : '1h';
      if (disposed || ui.busy || cacheTtl === (instance.cacheTtl === '5m' ? '5m' : '1h')) {
        render();
        return;
      }
      ui.cacheTtlPending[instanceId] = cacheTtl;
      void run('cache', `${instanceId}:cache`, async (bridge) => {
        try {
          return await bridge.setCacheTtl({ instanceId, cacheTtl });
        } finally {
          delete ui.cacheTtlPending[instanceId];
        }
      });
    }

    function onKeyDown(event) {
      if (event.key !== 'Enter') return;
      const target = event.target;
      const keyFor = target?.getAttribute?.('data-api-provider-key');
      const modelFor = target?.getAttribute?.('data-api-provider-add-model');
      const creditFor = target?.getAttribute?.('data-api-provider-credit');
      const warnFor = target?.getAttribute?.('data-api-provider-warn');
      if (creditFor) {
        event.preventDefault();
        void saveCredit(creditFor);
      } else if (warnFor) {
        event.preventDefault();
        void saveWarn(warnFor);
      } else if (keyFor) {
        event.preventDefault();
        void saveKey(keyFor);
      } else if (modelFor) {
        event.preventDefault();
        void ACTIONS.apiProvidersAddModel(modelFor);
      } else if (target?.hasAttribute?.('data-api-custom')) {
        event.preventDefault();
        void addProvider();
      }
    }

    function onChanged(raw) {
      if (disposed) return;
      generation += 1;
      if (adopt(raw)) refreshComposerSoon();
      render();
    }

    function bind() {
      if (bound || disposed) return;
      bound = true;
      if (documentRef?.addEventListener) {
        documentRef.addEventListener(SERVICES_READY_EVENT, render);
        listeners.push(() => documentRef.removeEventListener(SERVICES_READY_EVENT, render));
      }
      try {
        const maybe = getBridge()?.onChanged?.(onChanged);
        if (typeof maybe === 'function') unsubscribe = maybe;
      } catch (_error) { /* the group still refreshes on bind */ }
      void refresh();
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      try { unsubscribe?.(); } catch (_error) { /* best effort */ }
      for (const cleanup of listeners.splice(0)) cleanup();
      for (const cleanup of hostCleanups.splice(0)) cleanup();
      host = null;
      for (const id of registered.keys()) getServices()?.unregister(id);
      registered.clear();
    }

    return { bind, dispose, refresh, render, getState: () => normalizeState(state), ui };
  }

  function bindApiProvidersSettings(windowRef, registerCleanup) {
    const controller = createApiProvidersController({ windowRef, documentRef: windowRef.document });
    controller.bind();
    registerCleanup(() => controller.dispose());
    return controller;
  }

  return { bindApiProvidersSettings, createApiProvidersController, normalizeState };
});
