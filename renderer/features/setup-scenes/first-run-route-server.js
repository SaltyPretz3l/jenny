/**
 * renderer/features/setup-scenes/first-run-route-server.js
 *
 * First-run sheet route: "A server on your network" (row 191, C7).
 * Check an address, pick one of the server's models, save both on commit.
 * A raw failure code or raw error text never reaches the page.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererFirstRunRouteServer = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var sceneUtils = (root && root.rendererSetupSceneUtils)
    || (typeof require === 'function' ? require('./scene-utils') : null);
  var resolveDependency = sceneUtils && sceneUtils.resolveDependency;
  function inventory(globalKey, path) { return resolveDependency ? resolveDependency(globalKey, path) : null; }
  var actionButton = inventory('inventoryActionButton', '../../inventory/action-button');
  var badge = inventory('inventoryBadge', '../../inventory/badge');
  var spinner = inventory('inventorySpinner', '../../inventory/spinner');
  var urlField = inventory('inventoryUrlField', '../../inventory/url-field');
  var selectField = inventory('inventorySelectField', '../../inventory/select-field');
  var radioGroup = inventory('inventoryRadioGroup', '../../inventory/radio-group');
  var formatUtils = inventory('rendererModelLibraryFormatUtils', '../../shell/renderer-model-library-format-utils');

  var URL_ID = 'firstRunServerUrl';
  var TYPE_ID = 'firstRunServerType';
  var MODEL_NAME = 'firstRunServerModel';
  var PLACEHOLDER = 'http://127.0.0.1:11434';
  var ENGINE_DEFAULT_URLS = {
    ollama: 'http://127.0.0.1:11434',
    vllm: 'http://127.0.0.1:8000/v1',
    'openai-compatible': 'http://127.0.0.1:8033/v1',
  };
  // Codes the check can return, grouped by the sentence they get.
  var PUBLIC_CODES = { non_local_endpoint: true, invalid_url: true };

  function formatSize(bytes) {
    if (formatUtils && typeof formatUtils.formatHumanSize === 'function') return formatUtils.formatHumanSize(bytes);
    var n = Number(bytes);
    return Number.isFinite(n) && n > 0 ? (Math.round((n / (1024 * 1024 * 1024)) * 10) / 10) + ' GB' : '';
  }

  function hostOf(address, engineType) {
    var text = String(address || '').trim() || ENGINE_DEFAULT_URLS[engineType] || PLACEHOLDER;
    try { return new URL(text).hostname; } catch (_error) { /* try with a scheme */ }
    try { return new URL('http://' + text).hostname; } catch (_error2) { return text; }
  }

  function createRoute(deps) {
    var d = deps || {};
    var setupState = d.state || {};
    var shellState = d.shellState || {};
    var setupService = d.setupService || null;
    var escapeHtml = typeof d.escapeHtml === 'function' ? d.escapeHtml : (sceneUtils && sceneUtils.escapeHtml) || String;
    var onChange = typeof d.onChange === 'function' ? d.onChange : function () {};
    var applySnapshot = typeof d.applySnapshot === 'function' ? d.applySnapshot : function () {};
    var appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : function () {};
    var persistPreferredModel = typeof d.persistPreferredModel === 'function'
      ? d.persistPreferredModel : function () { return Promise.resolve(null); };

    var readiness = setupState.readiness && setupState.readiness.endpoint ? setupState.readiness.endpoint : {};
    var savedEngine = ENGINE_DEFAULT_URLS[readiness.engineType] ? readiness.engineType : '';
    var savedModel = String(shellState.offline && shellState.offline.preferredLocalModel
      || setupState.preferredLocalModel || setupState.preferredModelTag
      || setupState.raw && setupState.raw.preferred_local_model || '').trim();
    var engineType = savedEngine || 'ollama';
    var apiUrl = ENGINE_DEFAULT_URLS[engineType];
    // A saved, working endpoint with a model chosen already lets the owner start a chat.
    var preexisting = readiness.ready === true && !!savedModel;
    var phase = 'idle'; // idle | checking | connected | failed
    var failCode = '';
    var models = [];
    var picked = '';
    var checked = { engineType: engineType, apiUrl: apiUrl };
    var generation = 0;
    var disposed = true;

    function ready() { return phase === 'connected' && !!picked || preexisting && phase === 'idle'; }

    function button(id, label, variant, extra) {
      var o = extra || {};
      return actionButton ? actionButton({
        label: label, variant: variant, size: 'sm', disabled: o.disabled === true, title: o.title,
        attrs: { 'data-action': id },
      }) : '';
    }

    function fieldsHtml(busy) {
      return '<div class="first-run-fields">'
        + (urlField ? urlField({
          id: URL_ID, label: jt('setup.firstRun.server.addressLabel', 'Address'), value: apiUrl, placeholder: PLACEHOLDER,
          hint: jt('setup.firstRun.server.addressHint', 'An address on this computer or your home network.'), disabled: busy,
        }) : '')
        + (selectField ? selectField({
          id: TYPE_ID, label: jt('setup.firstRun.server.typeLabel', 'Server type'), value: engineType, disabled: busy,
          options: [
            { value: 'ollama', label: jt('setup.firstRun.server.typeOllama', 'Ollama') },
            { value: 'vllm', label: jt('setup.firstRun.server.typeVllm', 'vLLM') },
            { value: 'openai-compatible', label: jt('setup.firstRun.server.typeOpenAi', 'OpenAI-compatible') },
          ],
        }) : '')
        + '</div>';
    }

    function actionsHtml(inner) { return '<div class="first-run-actions">' + inner + '</div>'; }
    function noteHtml(text) { return '<p class="setup-scene-note">' + escapeHtml(text) + '</p>'; }
    function problemHtml(text) { return '<p class="first-run-problem" role="alert">' + escapeHtml(text) + '</p>'; }
    function badgeOf(tone, text) { return badge ? badge({ tone: tone, text: text, size: 'sm' }) : ''; }

    function shownAddress() { return checked.apiUrl || ENGINE_DEFAULT_URLS[checked.engineType] || PLACEHOLDER; }

    // The one sentence for each failure; never the code or the server's own text.
    function failure() {
      if (failCode === 'empty_catalog') {
        return { badge: badgeOf('warning', jt('setup.firstRun.server.noModelsBadge', 'No models')), tone: 'note',
          text: jt('setup.firstRun.server.noModels', 'Jenny reached the server, but it has no models yet. Add a model on the server, then check again.'),
          reason: jt('setup.firstRun.server.reasonNoModels', 'The server needs a model before Jenny can start.') };
      }
      var out = { badge: badgeOf('danger', jt('setup.firstRun.server.notReached', 'Not reached')), tone: 'problem',
        reason: jt('setup.firstRun.server.reasonNotReached', 'Jenny could not reach the server.') };
      if (PUBLIC_CODES[failCode]) {
        out.text = jt('setup.firstRun.server.publicAddress', 'Use an address on this computer or your home network.');
      } else if (failCode === 'ollama_address') {
        out.text = jt('setup.firstRun.server.ollamaAddress', 'Jenny can use Ollama only at http://127.0.0.1:11434. For another address, choose OpenAI-compatible.');
      } else if (failCode === 'this_computer_only') {
        out.text = jt('setup.firstRun.server.thisComputerOnly', 'This server type works only on this computer. For a server on your home network, choose OpenAI-compatible.');
      } else if (failCode === 'model_loading') {
        out.badge = badgeOf('warning', jt('setup.firstRun.server.notReached', 'Not reached'));
        out.tone = 'note';
        out.text = jt('setup.firstRun.server.stillLoading', 'The server is still loading its model. Wait for it to finish, then check again.');
      } else if (failCode === 'request_timeout') {
        out.text = jt('setup.firstRun.server.timedOut', '{address} took too long to answer. Check that the server is running, then try again.', { address: shownAddress() });
      } else {
        out.text = jt('setup.firstRun.server.couldNotReach', 'Jenny could not reach {address}. Check the address and that the server is running, then try again.', { address: shownAddress() });
      }
      return out;
    }

    function modelLine(model) {
      var size = model.sizeBytes == null ? '' : formatSize(model.sizeBytes);
      var input = radioGroup ? radioGroup.choiceInput({ type: 'radio', name: MODEL_NAME, value: model.id, checked: model.id === picked }) : '';
      return '<label class="first-run-model">' + input + '<span class="first-run-model-copy"><span>' + escapeHtml(model.id) + '</span>'
        + (size ? '<span class="first-run-model-meta">' + escapeHtml(size) + '</span>' : '') + '</span></label>';
    }

    function startTarget() {
      if (phase === 'connected' && picked) return picked + ' ' + jt('setup.firstRun.server.onHost', 'on {host}', { host: hostOf(checked.apiUrl, checked.engineType) });
      return preexisting && phase === 'idle' ? savedModel : '';
    }

    function view() {
      var v = { glyph: 'pending', badgeHtml: '', detailHtml: '', ready: ready(), startTarget: startTarget(), reason: '', unavailableReason: '' };
      var checkLabel = jt('setup.firstRun.server.check', 'Check connection');
      if (phase === 'checking') {
        v.badgeHtml = (spinner ? spinner({ label: jt('setup.firstRun.server.checking', 'Checking…'), size: 'sm' }) : '')
          + ' <span class="first-run-model-meta">' + escapeHtml(jt('setup.firstRun.server.checking', 'Checking…')) + '</span>';
        v.detailHtml = fieldsHtml(true) + actionsHtml(button('server.check', checkLabel, 'primary',
          { disabled: true, title: jt('setup.firstRun.server.checkingTooltip', 'Checking the server.') }));
        v.reason = jt('setup.firstRun.server.reasonChecking', 'Checking the server.');
      } else if (phase === 'connected') {
        v.glyph = 'success';
        v.badgeHtml = badgeOf('success', jt('setup.firstRun.server.connected', 'Connected'));
        v.detailHtml = noteHtml(jt('setup.firstRun.server.connectedTo', 'Connected to {host}. Pick the model to start with:', { host: hostOf(checked.apiUrl, checked.engineType) }))
          + models.map(modelLine).join('')
          + actionsHtml(button('server.change', jt('setup.firstRun.server.change', 'Change address'), 'ghost'));
      } else if (phase === 'failed') {
        var f = failure();
        v.glyph = 'warning';
        v.badgeHtml = f.badge;
        v.detailHtml = fieldsHtml(false) + (f.tone === 'problem' ? problemHtml(f.text) : noteHtml(f.text))
          + actionsHtml(button('server.check', jt('setup.firstRun.server.checkAgain', 'Check again'), 'primary'));
        v.reason = f.reason;
      } else {
        if (preexisting) {
          v.glyph = 'success';
          v.badgeHtml = badgeOf('success', jt('setup.firstRun.server.connected', 'Connected'));
        } else {
          v.reason = jt('setup.firstRun.server.reasonFirst', 'Check the connection to start.');
        }
        v.detailHtml = fieldsHtml(false) + actionsHtml(button('server.check', checkLabel, preexisting ? 'ghost' : 'primary'));
      }
      return v;
    }

    function finish(token, result) {
      if (disposed || token !== generation) return;
      if (apiUrl.trim() !== checked.apiUrl || engineType !== checked.engineType) return;
      var list = result && result.ok === true && Array.isArray(result.models) ? result.models.filter(function (m) {
        return m && typeof m.id === 'string' && m.id;
      }) : [];
      if (result && result.ok === true && list.length) {
        phase = 'connected';
        models = list;
        picked = list[0].id;
      } else {
        phase = 'failed';
        failCode = result && result.ok === true ? 'empty_catalog' : String(result && result.code || '');
        models = [];
        picked = '';
      }
      onChange();
    }

    function startCheck() {
      if (phase === 'checking' || !setupService) return Promise.resolve(true);
      preexisting = false;
      phase = 'checking';
      failCode = '';
      checked = { engineType: engineType, apiUrl: apiUrl.trim() };
      var token = ++generation;
      onChange();
      var request;
      try {
        request = Promise.resolve(setupService.validateEndpoint({ engineType: checked.engineType, apiUrl: checked.apiUrl }));
      } catch (error) {
        request = Promise.reject(error);
      }
      return request.then(function (result) { finish(token, result); }, function () {
        appendClientLog('WARN', 'setup.first_run_server_check_failed', {});
        finish(token, { ok: false, code: 'request_failed' });
      }).then(function () { return true; });
    }

    function handleAction(actionId) {
      if (actionId === 'server.check') return startCheck();
      if (actionId === 'server.change') {
        phase = 'idle';
        models = [];
        picked = '';
        onChange();
        return true;
      }
      return false;
    }

    function handleInput(event) {
      var target = event && event.target;
      if (!target) return;
      if (target.name === MODEL_NAME) {
        if (models.some(function (m) { return m.id === target.value; }) && target.value !== picked) {
          picked = target.value;
          onChange();
        }
        return;
      }
      if (target.id !== URL_ID && target.id !== TYPE_ID) return;
      if (target.id === TYPE_ID) {
        var next = String(target.value || '');
        if (!ENGINE_DEFAULT_URLS[next] || next === engineType) return;
        // Follow the type's usual address only while the owner has not typed their own.
        if (!apiUrl.trim() || apiUrl === ENGINE_DEFAULT_URLS[engineType]) {
          apiUrl = ENGINE_DEFAULT_URLS[next];
          var fields = typeof target.closest === 'function' ? target.closest('.first-run-fields') : null;
          var urlEl = fields && fields.querySelector('#' + URL_ID);
          if (urlEl) urlEl.value = apiUrl;
        }
        engineType = next;
      } else {
        apiUrl = String(target.value || '');
      }
      // Typing never re-renders (it would drop focus); only an in-flight answer for another address is cancelled.
      if (phase === 'checking' && (apiUrl.trim() !== checked.apiUrl || engineType !== checked.engineType)) {
        generation += 1;
        phase = 'idle';
        onChange();
      }
    }

    function commit() {
      if (!ready()) return Promise.reject(new Error('server_route_not_ready'));
      var model = phase === 'connected' ? picked : savedModel;
      var saveStep = phase === 'connected' && setupService
        ? Promise.resolve(setupService.saveEndpoint({ engineType: checked.engineType, apiUrl: checked.apiUrl })).then(function (saved) {
          if (!(saved && saved.result && saved.result.ok === true)) throw new Error('server_endpoint_not_saved');
          if (saved.snapshot) applySnapshot(saved.snapshot);
        })
        : Promise.resolve();
      return saveStep.then(function () { return persistPreferredModel(model); }).then(function (persisted) {
        if (persisted && persisted.ok === false) throw new Error('server_model_not_saved');
        if (persisted === null) appendClientLog('WARN', 'setup.persist_preferred_model_unavailable', {});
      });
    }

    return {
      id: 'server',
      title: function title() { return jt('setup.firstRun.server.title', 'A server on your network'); },
      description: function description() { return jt('setup.firstRun.server.description', 'Point Jenny at a model server on this computer or your home network.'); },
      mount: function mount() { disposed = false; },
      dispose: function dispose() { disposed = true; generation += 1; },
      presence: function presence() { return ready() ? 'ready' : 'absent'; },
      view: view,
      handleAction: handleAction,
      handleInput: handleInput,
      commit: commit,
    };
  }

  return { createRoute: createRoute };
});
