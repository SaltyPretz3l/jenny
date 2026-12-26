/* renderer/shell/renderer-settings-changed-page.js - Settings > Changed settings (row 202 S1): the wiring.
 *
 * Reads every setting through the store that owns it (the field binding's registries; the Limits page's two
 * bridges), feeds renderer-settings-changed-model.js, draws through renderer-settings-changed-section.js and
 * paints the rail's count. Nothing runs at app start-up, and the Limits page is first read once Settings is
 * on screen. Spec: row 202's settings change list spec.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsChangedPage = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? p[n] : m; }) : d; };
  var ENGINE_PREFIX = 'advancedTuningField-';
  var PAGE_ID = 'changes';

  function load(name, path) {
    return globalThis[name] || (typeof require === 'function' ? require(path) : null);
  }
  function clone(value) { return JSON.parse(JSON.stringify(value || {})); }

  /* The Limits page keeps its values behind two bridges: engine tuning (only overrides are stored) and runtime
   * limits (defaults come from the running app). Status: idle (never read), pending (first read running), ok,
   * error. A re-read keeps the last good values on screen; a read already running is shared, not repeated. */
  function createLimitsSource(getShell, getEngineType) {
    var status = 'idle';
    var engine = null; // { values, keys }
    var runtime = null; // { configured, defaults }
    var inFlight = null;
    var generation = 0;
    function engineKey(d) { return d.id.slice(ENGINE_PREFIX.length); }
    function runtimePath(d) { return String(d.key || '').split('.'); }
    function reload() {
      if (inFlight) return inFlight;
      var shell = getShell() || {};
      var token = ++generation;
      if (!engine) status = 'pending';
      var tuning = shell.engineTuning;
      var session = shell.sessionRuntime;
      if (!tuning || typeof tuning.getState !== 'function' || !session || typeof session.getSnapshot !== 'function') {
        status = 'error';
        return Promise.resolve(status);
      }
      inFlight = Promise.all([tuning.getState(), session.getSnapshot({ view: 'runs', limit: 1 })]).then(function (answers) {
        if (token !== generation) return status;
        var tuned = answers[0];
        var snap = answers[1];
        if (!tuned || !Array.isArray(tuned.fields) || !snap || snap.ok !== true) throw new Error('limits_unreadable');
        engine = { values: clone(tuned.values), keys: tuned.fields.map(function (f) { return f.key; }) };
        runtime = {
          configured: clone(Object.assign({}, snap.lanes && snap.lanes.configured_limits, { resources: snap.resources && snap.resources.configured_limits })),
          defaults: (snap.limit_defaults && snap.limit_defaults.defaults) || {},
        };
        status = 'ok';
        return status;
      }).catch(function () {
        if (token !== generation) return status;
        engine = null;
        runtime = null;
        status = 'error';
        return status;
      }).then(function (result) {
        if (token === generation) inFlight = null;
        return result;
      });
      return inFlight;
    }
    function owns(d) { return d.adapterId === 'engineTuning' || d.adapterId === 'runtimeLimits'; }
    function read(d) {
      if (!engine) return { known: false };
      if (d.adapterId === 'engineTuning') {
        var key = engineKey(d);
        if (engine.keys.indexOf(key) === -1) return { known: false };
        // The Limits page hides the Ollama timeout on another engine; so does this list.
        var type = getEngineType ? getEngineType() : '';
        if (key === 'ollamaRequestTimeoutSeconds' && type && type !== 'ollama') return { known: false };
        return { known: true, value: Object.prototype.hasOwnProperty.call(engine.values, key) ? engine.values[key] : d.default };
      }
      var path = runtimePath(d);
      var value = runtime.configured[path[0]] && runtime.configured[path[0]][path[1]];
      return Number.isInteger(value) ? { known: true, value: value } : { known: false };
    }
    function liveDefault(d) {
      if (d.adapterId !== 'runtimeLimits' || !runtime) return undefined;
      var path = runtimePath(d);
      return runtime.defaults[path[0]] ? runtime.defaults[path[0]][path[1]] : undefined;
    }
    // Writes one limit and keeps the acknowledged value, so a Reset all needs no re-read between writes.
    function write(d, value) {
      var shell = getShell() || {};
      if (d.adapterId === 'engineTuning') {
        var key = engineKey(d);
        var isDefault = value === d.default;
        return Promise.resolve(shell.engineTuning && shell.engineTuning.update({ key: key, value: isDefault ? null : value })).then(function (result) {
          if (!result || result.status !== 'applied') {
            throw new Error(result && result.reason === 'active_stream'
              ? jt('settings.advanced.finishCurrentReply', 'Finish the current reply first.')
              : jt('settings.advanced.updateFailed', 'Engine settings update failed.'));
          }
          if (engine) {
            if (isDefault) delete engine.values[key];
            else engine.values[key] = value;
          }
        });
      }
      var path = runtimePath(d);
      if (!runtime || !Number.isInteger(value)) return Promise.reject(new Error(jt('runtime.limits.failed', "Limits weren't saved. They changed elsewhere or were refused; review and save again.")));
      var patch = {};
      patch[path[0]] = {};
      patch[path[0]][path[1]] = value;
      return Promise.resolve(shell.sessionRuntime && shell.sessionRuntime.updateLimits({ expected_limits: clone(runtime.configured), patch: patch })).then(function (result) {
        var saved = result && result.ok === true ? result.configured_limits : null;
        if (!saved || !Number.isInteger(saved[path[0]] && saved[path[0]][path[1]])) {
          void reload();
          throw new Error(jt('runtime.limits.failed', "Limits weren't saved. They changed elsewhere or were refused; review and save again."));
        }
        runtime.configured = clone(saved);
      });
    }
    function revert(d) {
      return write(d, d.adapterId === 'engineTuning' ? d.default : liveDefault(d));
    }
    return {
      reload: reload, owns: owns, read: read, liveDefault: liveDefault, write: write, revert: revert,
      status: function () { return status; },
      dispose: function () { generation += 1; inFlight = null; },
    };
  }

  /* Bounded recent-changes log (row 202 S2): loaded lazily on first visit to Recent changes. */
  function createLogSource(getShell) {
    var status = 'idle';
    var entries = [];
    var inFlight = null;
    var generation = 0;
    function reload() {
      if (inFlight) return inFlight;
      var shell = getShell() || {};
      var api = shell.settingsChangeLog;
      var token = ++generation;
      if (status === 'idle') status = 'pending';
      if (!api || typeof api.list !== 'function') {
        status = 'error';
        return Promise.resolve(status);
      }
      inFlight = Promise.resolve(api.list()).then(function (result) {
        if (token !== generation) return status;
        if (!result || result.ok !== true || !Array.isArray(result.entries)) throw new Error('log_unreadable');
        entries = result.entries;
        status = 'ok';
        return status;
      }).catch(function () {
        if (token !== generation) return status;
        status = 'error';
        return status;
      }).then(function (result) {
        if (token === generation) inFlight = null;
        return result;
      });
      return inFlight;
    }
    function record(entry) {
      var api = getShell()?.settingsChangeLog;
      if (!api || typeof api.record !== 'function') return Promise.resolve();
      return Promise.resolve(api.record(entry)).catch(function () {});
    }
    function clear() {
      var api = getShell()?.settingsChangeLog;
      if (!api || typeof api.clear !== 'function') return Promise.reject(new Error('log_unavailable'));
      return Promise.resolve(api.clear()).then(function (result) {
        if (!result || result.ok !== true) throw new Error((result && result.reason) || 'clear_failed');
        entries = [];
        status = 'ok';
      });
    }
    return {
      reload: reload,
      record: record,
      clear: clear,
      entries: function () { return entries; },
      status: function () { return status; },
      dispose: function () { generation += 1; inFlight = null; },
    };
  }

  function createChangedSettingsController(deps) {
    var state = deps.state;
    var doc = deps.documentRef;
    var win = deps.windowRef || globalThis;
    var descriptors = load('rendererSettingsFieldDescriptors', './renderer-settings-field-descriptors.js');
    var binding = load('rendererSettingsFieldBinding', './renderer-settings-field-binding.js');
    var registry = load('rendererSettingsSectionRegistry', './renderer-settings-section-registry.js');
    var navUtils = load('rendererSettingsNavUtils', './renderer-settings-nav-utils.js');
    var modelUtils = load('rendererSettingsChangedModel', './renderer-settings-changed-model.js');
    var sectionUtils = load('rendererSettingsChangedSection', './renderer-settings-changed-section.js');
    var host = doc && doc.getElementById('changesSettingsSection');
    if (!host || !descriptors || !binding || !registry || !modelUtils || !sectionUtils) return null;
    var limits = createLimitsSource(function () { return win.jennyShell || null; }, function () {
      return String(state.status?.engine || state.status?.engine_type || state.modelList?.engine_type || '').toLowerCase();
    });
    var logSource = createLogSource(function () { return win.jennyShell || null; });
    var version = '';
    var page = null;
    var painting = null; // the model of the repaint in progress, built once for the page and the badge

    // The reason and the restart tag the setting's own row shows (rowReasons), with the reasons a page supplies.
    function contextReason(d) {
      if (d.enabledWhen) return globalThis.rendererSettingsNotificationsSection?.unavailableReason?.(d, state) || '';
      if (d.id === 'appearanceTeamDensitySelect' && globalThis.rendererSettingsUtils?.teamSettingsApply?.(state) !== true) {
        return jt('settings.teamDensity.noTeam', 'Join or host a team to use this.');
      }
      return undefined;
    }
    function reasons(d) { return binding.rowReasons(d, { disabledReason: contextReason(d) }); }
    function readValue(d) {
      if (limits.owns(d)) return limits.read(d);
      if (d.adapterId === 'skills' && state.skills?.loaded !== true) return { known: false }; // still the boot seed
      var owner = binding.settingsRegistryFor(d.adapterId);
      if (!owner || !owner.has(d.adapterId)) return { known: false };
      return { known: true, value: owner.read(d) };
    }
    function pageOrder() {
      var flags = (state.features && state.features.featureFlags) || {};
      var order = [];
      registry.getSettingsGroups().forEach(function (group) {
        (group.sections || []).forEach(function (section) {
          if (section.id === PAGE_ID || (section.featureFlag && flags[section.featureFlag] !== true)) return;
          order.push(section.id);
        });
      });
      return order;
    }
    function buildModel() {
      return modelUtils.buildChangedModel({
        descriptors: descriptors.listSettingDescriptors(),
        readValue: readValue,
        liveDefault: limits.liveDefault,
        reasonFor: function (d) { return reasons(d).reason; },
        restartOwed: function (d) { var tag = reasons(d).tag; return Boolean(tag && tag.tone === 'restart'); },
        pageOf: function (d) { return registry.normalizeSettingsSectionId(d.sectionId); },
        pageOrder: pageOrder(),
        pageLabel: function (id) { return (registry.getSettingsSectionDefinition(id) || {}).label || id; },
        labelOf: function (d) { return binding.resolveSettingCopy(d).label; },
        isModified: descriptors.isSettingModified,
        describeValue: descriptors.describeSettingDefaultValue,
        words: { on: jt('common.on', 'On'), off: jt('common.off', 'Off') },
      });
    }
    function model() { return painting || buildModel(); }
    function buildRecentModel() {
      return modelUtils.buildRecentChangesModel({
        rawEntries: logSource.entries(),
        getDescriptor: descriptors.getSettingDescriptor,
        readValue: readValue,
        liveDefault: limits.liveDefault,
        reasonFor: function (d) { return reasons(d).reason; },
        pageOf: function (d) { return registry.normalizeSettingsSectionId(d.sectionId); },
        pageOrder: pageOrder(),
        pageLabel: function (id) { return (registry.getSettingsSectionDefinition(id) || {}).label || id; },
        labelOf: function (d) { return binding.resolveSettingCopy(d).label; },
        describeValue: descriptors.describeSettingDefaultValue,
        words: { on: jt('common.on', 'On'), off: jt('common.off', 'Off') },
        use24HourTime: Boolean(state.use24HourTime),
        localeTag: globalThis.jennyI18n?.tag?.() || undefined,
        dayLabels: {
          today: jt('common.today', 'Today'),
          yesterday: jt('common.yesterday', 'Yesterday'),
        },
      });
    }
    function limitsStatus() { return limits.status() === 'idle' ? 'pending' : limits.status(); }
    function logStatus() { return logSource.status() === 'idle' ? 'pending' : logSource.status(); }
    function copyText() {
      var current = model();
      var tag = globalThis.jennyI18n?.tag?.() || undefined;
      var date = new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date());
      var app = version ? 'Jenny ' + version : 'Jenny';
      var header = current.count === 1
        ? jt('settings.changed.copyHeaderOne', '{app}: {count} changed setting, {date}', { app: app, count: current.count, date: date })
        : jt('settings.changed.copyHeaderMany', '{app}: {count} changed settings, {date}', { app: app, count: current.count, date: date });
      return modelUtils.formatChangedText(current, { header: header, typedText: jt('settings.changed.typedText', '(your own text, not copied)') });
    }
    function copy(text) {
      var board = win.jennyShell && win.jennyShell.clipboard;
      return board && typeof board.writeText === 'function' ? Promise.resolve(board.writeText(text)) : Promise.reject(new Error('clipboard_unavailable'));
    }
    function writeValue(d, value, label) {
      if (limits.owns(d)) return limits.write(d, value);
      var owner = binding.settingsRegistryFor(d.adapterId);
      if (!owner) return Promise.reject(new Error(jt('settings.chatUi.confirmError', 'The saved setting could not be confirmed.')));
      var before = owner.read(d);
      return owner.write(d, value).then(function () {
        // As the setting's own row does: a restart-bound setting joins or leaves the Restart to apply bar.
        if (d.restartRequired) globalThis.rendererSettingsFoundation?.restartList?.track?.(d.id, label, before, value);
      });
    }
    function revert(entry) {
      var d = entry.descriptor;
      var before = entry.value;
      var target = limits.owns(d) ? (d.adapterId === 'engineTuning' ? d.default : limits.liveDefault(d)) : d.default;
      return writeValue(d, target, entry.label).then(function () {
        if (before !== target) void logSource.record({ settingId: d.id, before: before, after: target, who: 'reset' });
      });
    }
    function putBack(entry) {
      var d = entry.descriptor;
      if (!limits.owns(d) && typeof descriptors.validateSettingValue === 'function') {
        var check = descriptors.validateSettingValue(d, entry.before);
        if (!check.ok) return Promise.reject(new Error(check.error || jt('settings.chatUi.confirmError', 'The saved setting could not be confirmed.')));
      }
      var current = readValue(d);
      var before = current && current.known ? current.value : entry.after;
      return writeValue(d, entry.before, entry.label).then(function () {
        var afterRead = readValue(d);
        if (afterRead && afterRead.known && afterRead.value === before && before !== entry.before) return undefined;
        return logSource.record({ settingId: d.id, before: before, after: entry.before, who: 'put_back' });
      }).then(function () {
        return logSource.reload();
      });
    }
    function onScreen() { return state.ui && state.ui.activeView === 'settings'; }
    function pageShown() { return onScreen() && registry.normalizeSettingsSectionId(state.ui.activeSettingsSection) === PAGE_ID; }
    // Every Settings repaint: the rail's number always, the page's markup only while it is open.
    function render() {
      if (!page || !onScreen()) return;
      if (limits.status() === 'idle') { void refreshLimits(); return; }
      painting = buildModel();
      try {
        if (pageShown()) page.render();
        var settled = limits.status() === 'ok' || limits.status() === 'error';
        navUtils?.setNavItemBadge?.(doc, PAGE_ID, settled && painting.count ? String(painting.count) : '', 'count');
      } finally { painting = null; }
    }
    function refreshLog() {
      var pending = logSource.reload();
      if (logSource.status() === 'pending') render();
      return pending.then(render);
    }
    function refreshLimits() {
      if (!version) {
        Promise.resolve(win.jennyShell?.updates?.getState?.()).then(function (payload) {
          version = String((payload && payload.currentVersion) || '');
        }).catch(function () {});
      }
      var pending = limits.reload();
      if (state.skills?.loaded !== true && typeof deps.refreshSkills === 'function') {
        pending = Promise.all([pending, Promise.resolve(deps.refreshSkills()).catch(function () {})]);
      }
      if (limits.status() === 'pending') render();
      if (logSource.status() !== 'idle' || (page && page.getView && page.getView() === 'recent')) {
        void refreshLog();
      }
      return pending.then(render);
    }

    var segmentedMod = win.inventorySegmentedControl || (typeof require === 'function' ? require('../inventory/segmented-control.js') : null);
    page = sectionUtils.createChangedSettingsPage({
      host: host,
      getModel: model,
      getRecentModel: buildRecentModel,
      getLimitsStatus: limitsStatus,
      getLogStatus: logStatus,
      revertHtml: function (entry) {
        return binding.buildSettingRevertHtml(entry.descriptor, entry.value, { liveDefault: entry.liveDefault, disabled: Boolean(entry.reason) });
      },
      revert: revert,
      putBack: putBack,
      clearLog: function () { return logSource.clear(); },
      retryLog: function () { void refreshLog(); },
      onViewChange: function (view) { if (view === 'recent') void refreshLog(); },
      reveal: function (id) {
        if (deps.revealSetting && deps.revealSetting(id)) return;
        var d = descriptors.getSettingDescriptor(id);
        if (d && typeof deps.openSection === 'function') deps.openSection(registry.normalizeSettingsSectionId(d.sectionId));
      },
      copy: copy,
      copyText: copyText,
      retryLimits: function () { void refreshLimits(); },
      onChanged: function () { if (typeof deps.renderSettings === 'function') deps.renderSettings(); else render(); },
      inventory: {
        actionButton: win.inventoryActionButton?.actionButton || win.inventoryActionButton,
        statusRow: win.inventoryStatusRow?.statusRow || win.inventoryStatusRow,
        segmentedControl: segmentedMod?.segmentedControl || segmentedMod,
      },
    });

    return {
      render: render,
      refreshLimits: refreshLimits,
      refreshLog: refreshLog,
      dispose: function () {
        limits.dispose();
        logSource.dispose();
        if (page) page.dispose();
        page = null;
      },
    };
  }

  return { createChangedSettingsController: createChangedSettingsController, createLimitsSource: createLimitsSource };
});
