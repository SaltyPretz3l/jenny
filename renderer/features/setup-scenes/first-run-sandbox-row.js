/* renderer/features/setup-scenes/first-run-sandbox-row.js - optional Docker sandbox toggle inside the first-run sheet (row 214 D1 A). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererFirstRunSandboxRow = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var fallbackJt = function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var jt = function (k, d, p) { return ((globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || fallbackJt)(k, d, p); };
  var sceneUtils = (root && root.rendererSetupSceneUtils)
    || (typeof require === 'function' ? require('./scene-utils') : null);
  var escapeHtml = sceneUtils && sceneUtils.escapeHtml ? sceneUtils.escapeHtml : function (v) { return String(v || ''); };
  var toggleSwitch = sceneUtils && sceneUtils.resolveDependency
    ? sceneUtils.resolveDependency('inventoryToggleSwitch', '../../inventory/toggle-switch') : null;

  var CONTROL_ID = 'firstRunCommandSandbox';

  function createSandboxRow(options) {
    var opts = options || {};
    var bridge = opts.bridge || null;
    var variant = opts.variant || 'first';
    var onChange = typeof opts.onChange === 'function' ? opts.onChange : function () {};
    var visible = false;
    var enabled = true;
    var committed = false;
    var disposed = false;

    function mount() {
      if (variant !== 'first' || !bridge || typeof bridge.getState !== 'function') return;
      Promise.resolve().then(function () { return bridge.getState(); }).then(function (state) {
        if (disposed || !state || state.setupOffer !== true || visible) return;
        visible = true;
        onChange();
      }).catch(function () { /* inert if bridge is unavailable */ });
    }

    function toggle() {
      if (!visible) return false;
      enabled = !enabled;
      onChange();
      return true;
    }

    function html() {
      if (!visible || variant !== 'first') return '';
      var title = jt('setup.firstRun.sandboxTitle', 'Run commands in a Docker sandbox');
      var help = jt('setup.firstRun.sandboxHelp', 'Docker was found on this PC. Commands a model asks for run offline instead of directly on your computer.');
      var note = jt('setup.firstRun.sandboxNote', 'Prepares after you finish setup. Change anytime in Settings \u203A Tools.');
      var switchHtml = toggleSwitch && typeof toggleSwitch.toggleSwitch === 'function'
        ? toggleSwitch.toggleSwitch({
          id: CONTROL_ID, domId: CONTROL_ID, bare: true, checked: enabled,
          labelledBy: CONTROL_ID + 'Label', describedBy: CONTROL_ID + 'Help',
        }) : '';
      return '<div class="fr-sandbox-row">'
        + '<div><p id="' + CONTROL_ID + 'Label" class="fr-sandbox-title">' + escapeHtml(title) + '</p>'
        + '<p id="' + CONTROL_ID + 'Help" class="fr-sandbox-help">' + escapeHtml(help) + '</p></div>'
        + switchHtml
        + '<p class="fr-sandbox-note">' + escapeHtml(note) + '</p></div>';
    }

    // Fire-and-forget once acceptance succeeds: never blocks finishing setup if Docker is stopped or busy.
    function commit() {
      if (!visible || committed || variant !== 'first' || !bridge || typeof bridge.setEnabled !== 'function') return;
      committed = true;
      try {
        Promise.resolve(bridge.setEnabled({ enabled: enabled })).catch(function () { /* Settings > Tools shows state/Retry */ });
      } catch (_error) { /* Settings > Tools shows state/Retry */ }
    }

    function dispose() {
      disposed = true;
    }

    return {
      mount: mount,
      toggle: toggle,
      html: html,
      commit: commit,
      dispose: dispose,
      isVisible: function () { return visible; },
      isEnabled: function () { return enabled; },
    };
  }

  return { createSandboxRow: createSandboxRow, CONTROL_ID: CONTROL_ID };
});
