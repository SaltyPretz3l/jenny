/**
 * renderer/features/setup-scenes/scene-utils.js
 *
 * Shared setup-scene and tile helpers.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererSetupSceneUtils = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';
  function resolveDependency(globalKey, requirePath) {
    if (root && typeof root[globalKey] !== 'undefined') {
      return root[globalKey];
    }
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        return null;
      }
    }
    return null;
  }

  function getStepModal() {
    return resolveDependency('inventoryStepModal', '../../inventory/step-modal');
  }

  var escapeHtml = resolveDependency('stringUtils', '../../../shared/string-utils').escapeHtml;

  // Canonical renderer setup registry. Tile order, persistence names, and
  // user-facing counts are projections of this one table so adding an optional
  // step cannot silently drift another surface.
  // The saved setup steps (row 191: the first-run sheet draws none of them). Kept for the stored state's keys
  // and the health rule: `snake` is the persisted name, `health` says what the step counts toward.
  var SETUP_STEP_REGISTRY = Object.freeze([
    Object.freeze({ id: 'workspaceRoot', snake: 'workspace_root', order: 0, health: 'workspace' }),
    Object.freeze({ id: 'localModel', snake: 'local_model', order: 1, health: 'model' }),
    Object.freeze({ id: 'endpoint', snake: 'endpoint', order: 2, health: 'model' }),
    Object.freeze({ id: 'personality', snake: 'personality', order: 3, health: 'optional' }),
    Object.freeze({ id: 'skills', snake: 'skills', order: 4, health: 'optional' }),
    Object.freeze({ id: 'capabilities', snake: 'capabilities', order: 5, health: 'optional' }),
  ]);
  var STEPS = Object.freeze(SETUP_STEP_REGISTRY.reduce(function buildStepMap(result, spec) {
    result[spec.id] = spec;
    return result;
  }, {}));
  // Bump only when the disclosure text changes materially (canonical source: shared/setup-disclosure.js).
  var setupDisclosure = resolveDependency('jennySetupDisclosure', '../../../shared/setup-disclosure');
  var DISCLOSURE_VERSION = (setupDisclosure && setupDisclosure.DISCLOSURE_VERSION) || '1';
  var STEP_ORDER = Object.freeze(SETUP_STEP_REGISTRY.map(function readId(spec) { return spec.id; }));

  function snakeStepKey(camelKey) {
    var spec = STEPS[camelKey];
    return spec ? spec.snake : String(camelKey || '');
  }

  function isTerminalStatus(status) {
    return status === 'done' || status === 'skipped';
  }

  // UIUX-005: renderer-side twin of services/shell-config-setup-state.js's
  // computeSetupHealth (that module runs in the main process / Node tests
  // only -- it is never script-tagged into the browser renderer). Required
  // for HEALTH is model access via EITHER localModel or endpoint; a route that
  // is merely 'skipped' still falls short of 'complete'. The folder is optional.
  function requiredModelStepStatus(steps) {
    var localModel = (steps && steps.localModel) || 'pending';
    var endpoint = (steps && steps.endpoint) || 'pending';
    if (localModel === 'done' || endpoint === 'done') return 'done';
    var localTerminal = isTerminalStatus(localModel);
    var endpointTerminal = isTerminalStatus(endpoint);
    if (localTerminal && endpointTerminal) return 'skipped';
    return 'pending';
  }

  function computeSetupHealth(setup) {
    var steps = (setup && setup.steps && typeof setup.steps === 'object' && !Array.isArray(setup.steps))
      ? setup.steps
      : {};
    var required = { model: requiredModelStepStatus(steps) };
    var pendingSteps = [];
    var skippedSteps = [];
    Object.keys(required).forEach(function (key) {
      var status = required[key];
      if (status === 'done') return;
      if (status === 'skipped') { skippedSteps.push(key); return; }
      pendingSteps.push(key);
    });
    var state = 'complete';
    if (pendingSteps.length > 0) {
      state = 'pending';
    } else if (skippedSteps.length > 0) {
      state = 'degraded';
    }
    return { state: state, pendingSteps: pendingSteps, skippedSteps: skippedSteps };
  }

  function renderStepModalHtml(opts) {
    var stepModal = getStepModal();
    if (stepModal && typeof stepModal.renderStepModal === 'function') {
      return stepModal.renderStepModal(opts || {});
    }
    return '';
  }

  function bindActionDelegation(rootEl, handlers) {
    if (!rootEl || !handlers) return function noop() {};
    function onClick(event) {
      if (!event || !event.target || typeof event.target.closest !== 'function') return;
      var target = event.target.closest('[data-step-modal-action]')
        || event.target.closest('[data-action]');
      if (!target) return;
      var actionId = target.getAttribute('data-step-modal-action')
        || target.getAttribute('data-action');
      if (!actionId || typeof handlers[actionId] !== 'function') return;
      if (target.disabled === true) return;
      event.preventDefault();
      try {
        Promise.resolve(handlers[actionId](event, target)).catch(function logHandlerError(error) {
          if (typeof handlers.__onError === 'function') {
            handlers.__onError(error, actionId);
          }
        });
      } catch (error) {
        if (typeof handlers.__onError === 'function') {
          handlers.__onError(error, actionId);
        }
      }
    }
    rootEl.addEventListener('click', onClick);
    return function off() {
      rootEl.removeEventListener('click', onClick);
    };
  }

  return {
    escapeHtml: escapeHtml,
    resolveDependency: resolveDependency,
    renderStepModalHtml: renderStepModalHtml,
    bindActionDelegation: bindActionDelegation,
    STEPS: STEPS,
    SETUP_STEP_REGISTRY: SETUP_STEP_REGISTRY,
    DISCLOSURE_VERSION: DISCLOSURE_VERSION,
    STEP_ORDER: STEP_ORDER,
    snakeStepKey: snakeStepKey,
    isTerminalStatus: isTerminalStatus,
    computeSetupHealth: computeSetupHealth,
  };
});
