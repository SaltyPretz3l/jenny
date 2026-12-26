/**
 * Model Library › Image engines (UMD): the stable-diffusion.cpp and ComfyUI
 * drawers of the Engines and providers table. Main is reached only through
 * `jennyShell.imageEngine.*`; every path comes from a main-owned dialog. The
 * host's `data-image-engine-part` picks the part drawn; summary() feeds the
 * rows. The capability ships, the model does not: nothing here names a model.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../inventory/action-button'),
      require('../../inventory/status-row'),
      require('../../inventory/select-field')
    );
    return;
  }
  root.modelLibraryImageEngine = factory(root.inventoryActionButton, root.inventoryStatusRow, root.inventorySelectField);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (actionButton, statusRow, selectField) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var REQUIRED_SLOTS = ['diffusion', 'text_encoder', 'vae'];
  var OPTIONAL_SLOTS = ['vision_projector'];
  var ID_RE = /^[a-f0-9]{12}$/;
  var jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  if (typeof actionButton !== 'function' || typeof actionButton.escapeHtml !== 'function'
    || typeof statusRow !== 'function' || typeof selectField !== 'function') {
    throw new Error('model-library-image-engine: missing required dependency');
  }
  var escapeHtml = actionButton.escapeHtml;

  // Row 127: lazy. Only Node may require it (the renderer's is Monaco's AMD loader).
  function comfy() {
    return globalThis.modelLibraryImageEngineComfyui
      || (typeof module === 'object' && module.exports ? require('./model-library-image-engine-comfyui') : null);
  }

  function megabytes(bytes) { return Number(bytes) > 0 && Number.isFinite(Number(bytes)) ? Math.round(Number(bytes) / 1048576) : 0; }

  function gigabytes(bytes) { return Number(bytes) > 0 && Number.isFinite(Number(bytes)) ? (Number(bytes) / 1073741824).toFixed(1) : '0.0'; }

  function installFailureMessage(reason) {
    switch (reason) {
      case 'local_only': return jt('models.library.runtime.localOnly', 'Local only is on, so Jenny downloads nothing.');
      case 'download_failed':
      case 'download_inactivity':
      case 'response_timeout':
      case 'redirect_host_rejected':
      case 'redirect_scheme_rejected':
        return jt('models.library.imageEngine.failedNetwork', 'github.com could not be reached. Nothing was changed.');
      case 'hash_mismatch':
      case 'size_mismatch':
      case 'byte_overflow':
        return jt('models.library.imageEngine.failedFingerprint', 'The download did not match the expected fingerprint and was deleted. Nothing was changed.');
      case 'image_engine_archive_invalid':
        return jt('models.library.imageEngine.failedArchive', 'The downloaded file could not be unpacked. Nothing was changed.');
      case 'image_engine_probe_failed':
      case 'image_engine_path_missing':
        return jt('models.library.imageEngine.failedProbe', 'That file is not a stable-diffusion.cpp build.');
      case 'image_engine_path_rejected':
        return jt('models.library.networkPath', 'Jenny can\'t use network locations here. Map the share to a drive letter, then choose it from that drive.');
      case 'platform_unsupported':
        return jt('models.library.imageEngine.unsupported', 'Not available for this platform yet.');
      default:
        return jt('models.library.imageEngine.failedOther', 'The engine could not be installed. Nothing was changed.');
    }
  }

  function saveFailureMessage(reason) {
    if (reason === 'image_projector_unsupported') return jt('imageEdit.projectorUnsupported', 'Projector unsupported. Choose None or a compatible projector.');
    switch (reason) {
      case 'image_text_encoder_unsupported':
        return jt('models.library.imageEngine.saveEncoderUnsupported', 'That text encoder format is not supported by the engine. Pick a GGUF or bf16 encoder.');
      case 'family_mismatch':
      case 'unknown_family':
        return jt('models.library.imageEngine.saveFamily', 'The diffusion model does not match the chosen family.');
      case 'too_many_sets':
        return jt('models.library.imageEngine.saveTooMany', 'Remove a saved set first (16 at most).');
      case 'root_not_local_path':
        return jt('models.library.networkPath', 'Jenny can\'t use network locations here. Map the share to a drive letter, then choose it from that drive.');
      case 'file_missing':
      case 'name_escapes_root':
      case 'invalid_name':
        return jt('models.library.imageEngine.saveFilesChanged', 'Those files changed since the scan. Rescan the folder.');
      default:
        return jt('models.library.imageEngine.saveFailed', 'The model set could not be saved.');
    }
  }

  function createModelLibraryImageEngineController(options) {
    var opts = options || {};
    var windowRef = opts.windowRef || globalThis;
    var documentRef = opts.documentRef || windowRef.document || null;
    var hostId = String(opts.hostId || '');
    var onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
    var isEnabled = typeof opts.isEnabled === 'function' ? opts.isEnabled : function () { return true; };
    var boundHost = null;
    var boundPart = null;
    var disposed = false;
    var unsubscribe = null;
    // Latest getState answer: engine status, install progress, handoff and sets.
    var engine = null;
    // The last folder scan and the user's slot picks over it.
    var scan = null;
    var picks = { diffusion: '', text_encoder: '', vae: '', vision_projector: '', family: '' };
    var pending = false;
    var confirmRemove = false;
    var confirmClear = false; // "Clear anyway" asks inline first
    var comfyPicks = {}; // recipe id -> slot -> the file name picked among several matches
    var comfyChecking = false; // the folder choose/check is the action in flight
    var comfyLoading = false;
    var clearing = false; // and its clear is the action in flight
    var note = '';
    var generation = 0;
    var lastFocusKey = '';

    function bridge() { return windowRef.jennyShell && typeof windowRef.jennyShell.imageEngine === 'object' ? windowRef.jennyShell.imageEngine : null; }

    function host() { return documentRef && documentRef.getElementById ? documentRef.getElementById(hostId) : null; }

    // Family presets ride along with getState (labels only matter here).
    function families() { return engine && engine.families && typeof engine.families === 'object' ? engine.families : {}; }

    function familyLabel(id) { return families()[id] && families()[id].label ? String(families()[id].label) : String(id || ''); }

    function sets() { return engine && engine.model_sets && Array.isArray(engine.model_sets.sets) ? engine.model_sets.sets : []; }

    function defaultId() { return engine && engine.model_sets && typeof engine.model_sets.default_id === 'string' ? engine.model_sets.default_id : null; }

    // A retained lease a clean-up attempt in this run could not prove ended;
    // only then is the record offered for an unproven clear.
    function cleanupStuck() {
      var handoff = engine && engine.handoff;
      return Boolean(handoff && handoff.retained && !handoff.active && handoff.cleanup && Number(handoff.cleanup.attempts) > 0);
    }

    function clockTime(ms) {
      var i18n = globalThis.jennyI18n || {};
      try {
        return new Date(ms).toLocaleTimeString(typeof i18n.tag === 'function' ? i18n.tag() : undefined,
          Object.assign({ hour: '2-digit' }, typeof i18n.timeOptions === 'function' ? i18n.timeOptions() : {}, { minute: '2-digit' }));
      } catch (_error) { return ''; }
    }

    // What Jenny knows about the stuck render, or the inline confirm in its place.
    function stuckMarkup() {
      if (!cleanupStuck() || (pending && clearing)) return '';
      var record = engine.handoff.cleanup.record || {};
      var text = confirmClear
        ? jt('models.library.imageEngine.clearConfirm', 'Clear without proof? Chat resumes now. A stray image helper would keep its GPU memory until it exits.')
        : Number(record.unresolved) > 0 && Number(record.started_at) > 0
          ? jt('models.library.imageEngine.stuckHelpers', 'Jenny could not check {count} helper processes from {time}.', { count: Number(record.unresolved), time: clockTime(Number(record.started_at)) })
          : jt('models.library.imageEngine.stuckUnknown', 'Jenny could not confirm the last render ended.');
      return '<span class="model-library-image-engine-' + (confirmClear ? 'confirm' : 'help') + '">' + escapeHtml(text) + '</span>';
    }

    function statusModel() {
      var status = engine ? engine.status : 'not_installed';
      var tag = engine && engine.engine_tag ? engine.engine_tag : '';
      if (!engine) return { tone: 'default', message: jt('models.library.imageEngine.loading', 'Checking…'), spinner: true };
      if (status === 'installing') {
        var install = engine.install || {};
        var done = megabytes(install.downloaded_bytes);
        var total = megabytes(install.total_bytes);
        if (install.phase === 'downloading') {
          return {
            tone: 'pending', spinner: true,
            message: total ? jt('models.library.imageEngine.downloading', 'Downloading · {done} of {total} MB', { done: done, total: total })
              : jt('models.library.imageEngine.downloadingStart', 'Downloading…'),
            progress: total ? { value: done, max: total, label: jt('models.library.imageEngine.downloadProgress', 'Download progress') } : null,
          };
        }
        if (install.phase === 'verifying') return { tone: 'pending', spinner: true, message: jt('models.library.imageEngine.verifying', 'Checking the fingerprint…') };
        return { tone: 'pending', spinner: true, message: jt('models.library.imageEngine.installing', 'Unpacking…') };
      }
      // The user's own Cancel is not a failure (F24).
      if (status === 'error' && engine.last_error === 'cancelled') {
        return { tone: 'default', message: jt('models.library.imageEngine.installCancelled', 'Install cancelled.') };
      }
      if (status === 'error') return { tone: 'danger', message: jt('models.library.imageEngine.notInstalledReason', 'Not installed · {reason}', { reason: installFailureMessage(engine.last_error) }) };
      if (cleanupStuck()) {
        if (pending && clearing) return { tone: 'pending', spinner: true, message: jt('models.library.imageEngine.clearing', 'Clearing the render record…') };
        return { tone: 'danger', message: jt('models.library.imageEngine.renderStuck', 'The last render may still be running. Chat models stay paused.') };
      }
      if (engine.handoff && engine.handoff.retained) {
        return { tone: 'warning', message: jt('models.library.imageEngine.cleanupPending', 'The last image did not finish cleanly. Chat models stay paused until it is cleaned up.') };
      }
      if (status === 'custom') {
        return { tone: 'success', message: jt('models.library.imageEngine.custom', 'Using your own sd-cli.exe · {path}', { path: engine.custom_executable || '' }) };
      }
      if (status === 'installed') return { tone: 'success', message: jt('models.library.imageEngine.installed', 'Installed · {tag}', { tag: tag }) };
      return { tone: 'default', message: jt('models.library.imageEngine.notInstalled', 'Not installed') };
    }

    // The table row for a part: { text, tone, set }, or null while the row does not apply.
    function summary(part) {
      if (!engine) return null;
      if (part === 'comfyui') return comfy() ? comfy().summary(engine.comfyui, pending && comfyChecking) : null;
      var model = statusModel();
      var count = sets().filter(function (set) { return set.backend !== 'comfyui'; }).length;
      if (model.tone === 'pending') return { text: model.message, tone: 'busy', set: true };
      if (cleanupStuck() || (engine.handoff && engine.handoff.retained)) return { text: jt('settings.models.services.sdcpp.cleanup', 'Render needs clean-up'), tone: 'warn', set: true };
      if (engine.status === 'error' && engine.last_error !== 'cancelled') return { text: jt('settings.models.services.sdcpp.failed', 'Install failed'), tone: 'warn', set: false };
      if (engine.status !== 'installed' && engine.status !== 'custom') return { text: model.message, tone: 'off', set: false };
      return { text: jtn('settings.models.services.sdcpp.sets', count, { n: count }, 'Installed · {n} model set', 'Installed · {n} model sets'), tone: 'ready', set: true };
    }

    function button(id, label, variant, extra) {
      var config = { id: id, label: label, variant: variant || 'secondary', size: 'sm', disabled: pending || !bridge(), dataset: { 'image-engine-action': id } };
      if (extra) Object.keys(extra).forEach(function (key) { config[key] = extra[key]; });
      return actionButton(config);
    }

    function engineActions() {
      var status = engine ? engine.status : 'not_installed';
      var size = engine ? megabytes(engine.download_size_bytes) : 0;
      var installLabel = size
        ? jt('models.library.imageEngine.install', 'Install engine… ({size} MB)', { size: size })
        : jt('models.library.imageEngine.installNoSize', 'Install engine…');
      var own = button('choose-runtime', jt('models.library.imageEngine.useOwn', 'Use my own sd-cli.exe…'));
      if (cleanupStuck()) {
        return confirmClear
          ? button('force-clear', jt('models.library.imageEngine.clearAnyway', 'Clear anyway'), 'danger') + button('keep-waiting', jt('models.library.imageEngine.keepWaiting', 'Keep waiting'), 'ghost')
          : button('reconcile', jt('models.library.imageEngine.tryAgain', 'Try again')) + button('force-clear-ask', jt('models.library.imageEngine.clearAnywayAsk', 'Clear anyway…'), 'ghost');
      }
      if (engine && engine.handoff && engine.handoff.retained) {
        return button('reconcile', jt('models.library.imageEngine.cleanUp', 'Clean up now'), 'primary');
      }
      if (status === 'installing') return button('cancel-install', jt('common.cancel', 'Cancel'));
      if (status === 'custom') return button('clear-runtime', jt('models.library.imageEngine.stopUsingOwn', 'Stop using it'), 'ghost') + button('install', installLabel);
      if (status === 'installed') {
        if (confirmRemove) {
          return button('confirm-remove', jt('common.remove', 'Remove'), 'danger') + button('keep', jt('models.library.imageEngine.keep', 'Keep it'), 'ghost');
        }
        return button('remove', jt('models.library.imageEngine.remove', 'Remove engine'), 'ghost');
      }
      if (status === 'error' && engine.last_error !== 'cancelled') {
        return button('install', jt('models.library.imageEngine.retry', 'Retry'), 'primary') + own;
      }
      return button('install', installLabel, 'primary') + own;
    }

    function slotSelect(slot, label) {
      var candidates = scan && scan.candidates && Array.isArray(scan.candidates[slot]) ? scan.candidates[slot] : [];
      var choices = candidates.map(function (candidate) {
        return { value: candidate.name, label: candidate.name + ' · ' + jt('models.library.imageEngine.gigabytes', '{size} GB', { size: gigabytes(candidate.size_bytes) }) };
      });
      if (!choices.length) choices = [{ value: '', label: jt('models.library.imageEngine.noneFound', 'None found in this folder') }];
      return selectField({
        id: 'imageEngineSlot-' + slot, label: label, value: picks[slot], options: slot === 'vision_projector' ? [{ value: '', label: jt('imageEdit.none', 'None') }].concat(choices) : choices,
        disabled: pending || !candidates.length, dataset: { 'image-engine-slot': slot },
      });
    }

    function familySelect() {
      var guess = detectedFamily();
      if (guess) {
        return selectField({
          id: 'imageEngineSlot-family', label: jt('models.library.imageEngine.family', 'Family'), value: guess, disabled: true,
          options: [{ value: guess, label: jt('models.library.imageEngine.familyDetected', '{family} (read from the model file)', { family: familyLabel(guess) }) }],
        });
      }
      var choices = Object.keys(families()).map(function (id) { return { value: id, label: familyLabel(id) }; });
      choices.unshift({ value: '', label: jt('models.library.imageEngine.familyPick', 'Choose the model family') });
      return selectField({
        id: 'imageEngineSlot-family', label: jt('models.library.imageEngine.family', 'Family'), value: picks.family,
        options: choices, disabled: pending, dataset: { 'image-engine-slot': 'family' },
      });
    }

    function detectedFamily() {
      var candidates = scan && scan.candidates && Array.isArray(scan.candidates.diffusion) ? scan.candidates.diffusion : [];
      for (var i = 0; i < candidates.length; i += 1) {
        if (candidates[i].name === picks.diffusion) return candidates[i].family_guess || '';
      }
      return '';
    }

    function modelsMarkup() {
      var status = engine ? engine.status : 'not_installed';
      if (status !== 'installed' && status !== 'custom') return '';
      var rootPath = scan && scan.root ? scan.root : '';
      var html = '<div class="model-library-image-engine-folder">'
        + (rootPath ? '<code class="model-library-folders-path">' + escapeHtml(rootPath) + '</code>'
          : '<span class="model-library-folders-empty">' + escapeHtml(jt('models.library.imageEngine.noFolder', 'Choose the folder that holds your diffusion model, text encoder and VAE.')) + '</span>')
        + button('choose-folder', jt('models.library.imageEngine.chooseFolder', 'Choose folder…'))
        + (rootPath ? button('rescan', jt('models.library.imageEngine.rescan', 'Rescan'), 'ghost') : '')
        + '</div>';
      if (scan) {
        html += '<div class="model-library-image-engine-slots">'
          + slotSelect('diffusion', jt('models.library.imageEngine.slotDiffusion', 'Diffusion model'))
          + slotSelect('text_encoder', jt('models.library.imageEngine.slotEncoder', 'Text encoder'))
          + slotSelect('vae', jt('models.library.imageEngine.slotVae', 'VAE'))
          + slotSelect('vision_projector', jt('imageEdit.projector', 'Vision projector (optional, for editing)'))
          + familySelect()
          + '</div>'
          + '<div class="model-library-image-engine-actions">'
          + button('save-set', jt('models.library.imageEngine.saveSet', 'Save model set'), sets().length ? 'secondary' : 'primary', { disabled: pending || !canSave() })
          + '</div>'
          + (scan.truncated ? '<span class="model-library-folders-empty">' + escapeHtml(jt('models.library.imageEngine.truncated', 'The folder has more files than Jenny lists. Move the model files nearer the top.')) + '</span>' : '');
      }
      return html;
    }

    function canSave() {
      return Boolean(picks.diffusion && picks.text_encoder && picks.vae && (detectedFamily() || picks.family));
    }

    function sdcppMarkup() {
      var status = statusModel();
      var notInstalled = !engine || engine.status === 'not_installed' || engine.status === 'error';
      return '<span class="model-library-image-engine-subtitle">' + escapeHtml(jt('models.library.imageEngine.sdcppTitle', 'stable-diffusion.cpp')) + '</span>'
        + statusRow({ tone: status.tone, spinner: status.spinner === true, progress: status.progress || null, compact: true,
          label: jt('models.library.imageEngine.statusLabel', 'Status'), message: status.message, className: 'model-library-image-engine-status' })
        + (confirmRemove ? '<span class="model-library-image-engine-help">' + escapeHtml(jt('models.library.imageEngine.removeConfirm', 'Remove the image engine? Saved model sets stay.')) + '</span>' : '')
        + stuckMarkup()
        + '<div class="model-library-image-engine-actions">' + engineActions() + '</div>'
        + (engine && engine.status === 'installing'
          ? '<span class="model-library-folders-empty">' + escapeHtml(jt('models.library.imageEngine.workingNote', 'Then: verify fingerprint → unpack → ready. Chats keep working meanwhile.')) + '</span>' : '')
        + (notInstalled
          ? '<span class="model-library-folders-empty">' + escapeHtml(jt('models.library.imageEngine.sourceNote', 'Downloads from github.com, checked against a fingerprint built into this version of Jenny. Nothing is sent anywhere.')) + '</span>' : '')
        + modelsMarkup();
    }

    function markup(part) {
      var comfyPart = part === 'comfyui';
      var mine = sets().filter(function (set) { return (set.backend === 'comfyui') === comfyPart; });
      return '<div class="model-library-image-engine">'
        + (comfyPart ? (comfy() ? comfy().blockMarkup({ comfyui: engine && engine.comfyui, sets: sets(), picks: comfyPicks, pending: pending, checking: pending && comfyChecking, button: button }) : '') : sdcppMarkup())
        + (engine && comfy() ? comfy().setsMarkup({ sets: mine, defaultId: defaultId(), recipes: engine.recipes, familyLabel: familyLabel, button: button }) : '')
        + '<span class="model-library-image-engine-note" aria-live="polite">' + escapeHtml(note) + '</span>'
        + '<span class="model-library-folders-empty">' + escapeHtml(jt('models.library.imageEngine.pathNote', 'Folders on this computer or a mapped drive letter. Network paths (\\\\server\\share) are not supported.')) + '</span>'
        + '</div>';
    }

    // Focus survives a re-render: the key names the control, including a
    // per-set button or a slot select, and falls back to the closest live one.
    function focusKeyOf(element) {
      if (!element || typeof element.getAttribute !== 'function') return '';
      var action = element.getAttribute('data-image-engine-action');
      var slot = element.getAttribute('data-image-engine-slot');
      if (action) return 'action:' + action + ':' + (element.getAttribute('data-image-engine-set') || '');
      if (slot) return 'slot:' + slot;
      return '';
    }

    function focusByKey(target, key) {
      if (!key) return;
      var parts = key.split(':');
      var candidate = null;
      if (parts[0] === 'action') {
        var selector = '[data-image-engine-action="' + parts[1] + '"]';
        candidate = target.querySelector(parts[2] ? selector + '[data-image-engine-set="' + parts[2] + '"]' : selector)
          || target.querySelector(selector) || target.querySelector('[data-image-engine-action]:not([disabled])');
      } else if (parts[0] === 'slot') {
        candidate = target.querySelector('[data-image-engine-slot="' + key.slice(5) + '"]'); // a ComfyUI slot key holds colons
      }
      if (candidate && typeof candidate.focus === 'function') candidate.focus();
    }

    function loadComfy() {
      var loader = globalThis.scriptLoaderUtils;
      if (comfy() || comfyLoading || !loader) return;
      comfyLoading = true;
      loader.ensureScript({ src: 'renderer/shell/model-library/model-library-image-engine-comfyui.js', isReady: comfy })
        .then(function (ok) { comfyLoading = false; if (ok) render(); });
    }

    function render() {
      if (disposed) return;
      if (onChange) onChange();
      var target = host();
      if (!target) return;
      if (!isEnabled()) { target.replaceChildren(); return; }
      loadComfy();
      var active = documentRef && documentRef.activeElement;
      var key = active && target.contains(active) ? focusKeyOf(active) : '';
      // A control that disables itself while an action runs still loses focus;
      // remember the last focused control until the next interactive render.
      if (key) lastFocusKey = key;
      target.innerHTML = markup(target.getAttribute('data-image-engine-part')); // 'comfyui' or, by default, stable-diffusion.cpp
      if (!pending && lastFocusKey) {
        focusByKey(target, lastFocusKey);
        lastFocusKey = '';
      }
    }

    function applyState(next) {
      if (disposed || !next || typeof next !== 'object') return;
      engine = next;
      // Main's answer clears the engine-side failure once the engine is back.
      if (engine.status !== 'installed') confirmRemove = false;
      if (!cleanupStuck()) confirmClear = false;
      loadComfy();
      render();
    }

    function refresh() {
      var api = bridge();
      if (disposed || !api || typeof api.getState !== 'function') return Promise.resolve(null);
      var token = ++generation;
      return Promise.resolve().then(function () { return api.getState(); }).then(function (result) {
        if (token !== generation) return null;
        // A refused answer still re-renders so a pending control comes back.
        if (result && result.ok !== false) applyState(result);
        else render();
        return null;
      }).catch(function () {
        if (token === generation) render();
        return null;
      });
    }

    // One action at a time; the outcome is written beside the buttons. An
    // install answers only when the download has finished, so it does not
    // hold the section: progress arrives through onChanged and Cancel must
    // stay clickable meanwhile.
    function invoke(method, payload, onResult, options) {
      var api = bridge();
      var blocking = !(options && options.wait === false);
      if (pending || disposed || !api || typeof api[method] !== 'function') return Promise.resolve(null);
      pending = blocking;
      note = '';
      render();
      return Promise.resolve().then(function () {
        return payload === undefined ? api[method]() : api[method](payload);
      }).then(function (result) {
        if (disposed) return null;
        if (blocking) pending = false;
        if (typeof onResult === 'function') onResult(result || {});
        return refresh();
      }).catch(function () {
        if (disposed) return null;
        if (blocking) pending = false;
        note = jt('models.library.imageEngine.actionFailed', 'That did not work. Try again.');
        render();
        return null;
      });
    }

    function applyScan(result) {
      if (result && result.ok === false) {
        note = result.reason === 'root_not_local_path' || result.reason === 'image_engine_path_rejected'
          ? jt('models.library.networkPath', 'Jenny can\'t use network locations here. Map the share to a drive letter, then choose it from that drive.')
          : result.reason === 'cancelled' ? '' : jt('models.library.imageEngine.scanFailed', 'Could not read that folder.');
        return;
      }
      if (!result || !result.candidates) return;
      scan = { root: result.root, candidates: result.candidates, truncated: result.truncated === true };
      REQUIRED_SLOTS.forEach(function (slot) {
        var list = Array.isArray(scan.candidates[slot]) ? scan.candidates[slot] : [];
        picks[slot] = list.length === 1 || !list.some(function (c) { return c.name === picks[slot]; })
          ? (list.length ? list[0].name : '') : picks[slot];
      });
      OPTIONAL_SLOTS.forEach(function (slot) {
        if (!(scan.candidates[slot] || []).some(function (c) { return c.name === picks[slot]; })) picks[slot] = '';
      });
    }

    function saveSet() {
      if (!scan || !canSave()) return Promise.resolve(null);
      var payload = { root: scan.root, diffusion: picks.diffusion, text_encoder: picks.text_encoder, vae: picks.vae,
        family: detectedFamily() || picks.family, label: '', ...(picks.vision_projector ? { vision_projector: picks.vision_projector } : {}) };
      return invoke('saveModelSet', payload, function (result) {
        note = result.ok === false ? saveFailureMessage(result.reason) : jt('models.library.imageEngine.saved', 'Saved.');
      });
    }

    function saveComfySet(recipeId) {
      var payload = comfy() && comfy().savePayload(engine && engine.comfyui, comfyPicks, recipeId);
      if (!payload) return;
      void invoke('saveComfySet', payload, function (result) {
        note = result.ok === false ? comfy().saveFailureMessage(result.reason) : jt('models.library.imageEngine.saved', 'Saved.');
      });
    }

    function onClick(event) {
      var target = event && event.target && typeof event.target.closest === 'function'
        ? event.target.closest('[data-image-engine-action]') : null;
      if (!target || !host() || !host().contains(target)) return;
      var action = target.getAttribute('data-image-engine-action');
      var setId = target.getAttribute('data-image-engine-set') || '';
      event.preventDefault();
      clearing = action === 'force-clear';
      comfyChecking = action === 'choose-comfy-folder' || action === 'check-comfy-folder';
      switch (action) {
        case 'install': void invoke('install', { confirmed: true }, function (result) {
          if (result.ok === false && result.reason !== 'install_in_progress' && result.reason !== 'cancelled') {
            note = installFailureMessage(result.reason);
          }
        }, { wait: false }); break;
        case 'cancel-install': void invoke('cancelInstall'); break;
        case 'remove': confirmRemove = true; render(); break;
        case 'keep': confirmRemove = false; render(); break;
        case 'confirm-remove': confirmRemove = false; void invoke('remove', { confirmed: true }, function (result) {
          if (result.ok === false) note = jt('models.library.imageEngine.removeFailed', 'The engine could not be removed.');
        }); break;
        case 'choose-runtime': void invoke('chooseRuntime', undefined, function (result) {
          if (result.ok === false && result.reason !== 'cancelled') note = installFailureMessage(result.reason);
        }); break;
        case 'clear-runtime': void invoke('clearRuntime'); break;
        case 'reconcile': void invoke('reconcile', undefined, function (result) {
          if (result.ok === false) note = jt('models.library.imageEngine.cleanUpFailed', 'Clean-up could not confirm the render ended. Restart Jenny if this repeats.');
        }); break;
        case 'force-clear-ask': confirmClear = true; render(); break;
        case 'keep-waiting': confirmClear = false; render(); break;
        case 'force-clear': void invoke('forceClear', { confirmed: true }, function (result) {
          confirmClear = false;
          note = result.ok === false ? jt('models.library.imageEngine.clearFailed', 'The record could not be cleared. Restart Jenny to check again.')
            : jt('models.library.imageEngine.clearedUnproven', 'Record cleared without proof at {time}.', { time: clockTime(Date.now()) });
        }); break;
        case 'choose-folder': void invoke('chooseModelFolder', undefined, applyScan); break;
        case 'rescan': if (scan) void invoke('scanModels', { root: scan.root }, applyScan); break;
        case 'save-set': void saveSet(); break;
        case 'choose-comfy-folder':
        case 'check-comfy-folder': void invoke(action === 'check-comfy-folder' ? 'checkComfyFolder' : 'chooseComfyFolder', undefined, function (result) {
          note = result.ok === false ? comfy().chooseFailureMessage(result.reason) : '';
        }); break;
        case 'add-comfy-set': saveComfySet(setId); break;
        case 'make-default': if (ID_RE.test(setId)) void invoke('setDefaultModelSet', { id: setId }); break;
        case 'remove-set': if (ID_RE.test(setId)) void invoke('removeModelSet', { id: setId }); break;
        default: break;
      }
    }

    function onChangeEvent(event) {
      var target = event && event.target;
      var slot = target && typeof target.getAttribute === 'function' ? target.getAttribute('data-image-engine-slot') : '';
      if (!slot || !host() || !host().contains(target)) return;
      var comfySlot = comfy() && comfy().parseSlot(slot);
      if (comfySlot) {
        comfyPicks[comfySlot.recipe] = Object.assign({}, comfyPicks[comfySlot.recipe], { [comfySlot.slot]: String(target.value || '') });
        render();
        return;
      }
      picks[slot] = String(target.value || '');
      // A different diffusion file may carry a different family.
      if (slot === 'diffusion') picks.family = '';
      render();
    }

    // Live updates also reach the rows while no drawer is open.
    function watch() {
      var api = bridge();
      if (disposed || unsubscribe || !api || typeof api.onChanged !== 'function') return;
      try {
        var maybe = api.onChanged(function (next) {
          if (next && typeof next === 'object' && !Array.isArray(next)) {
            // A change event carries the engine record only; sets and handoff come from getState.
            applyState(Object.assign({}, engine || {}, next));
            void refresh();
          }
        });
        if (typeof maybe === 'function') unsubscribe = maybe;
      } catch (_error) { /* the drawer still works without live updates */ }
    }

    function bind() {
      if (disposed) return;
      var target = host();
      if (!target || target === boundHost) return;
      unbind();
      // The two drawers share this controller: a note or focus key from one part never shows in the other.
      if (target.getAttribute('data-image-engine-part') !== boundPart) { note = ''; lastFocusKey = ''; boundPart = target.getAttribute('data-image-engine-part'); }
      boundHost = target;
      target.addEventListener('click', onClick);
      target.addEventListener('change', onChangeEvent);
      watch();
      // A parent re-render swaps the host; the cached state paints at once
      // and the bridge is only asked again when nothing is cached yet.
      if (engine) render();
      else void refresh();
    }

    function unbind() {
      if (boundHost) {
        boundHost.removeEventListener('click', onClick);
        boundHost.removeEventListener('change', onChangeEvent);
        boundHost = null;
      }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      unbind();
      if (typeof unsubscribe === 'function') {
        try { unsubscribe(); } catch (_error) { /* best effort */ }
      }
      unsubscribe = null;
    }

    return { bind: bind, watch: watch, render: render, refresh: refresh, summary: summary, dispose: dispose, getPicks: function () { return Object.assign({}, picks); } };
  }

  return { createModelLibraryImageEngineController: createModelLibraryImageEngineController, quantOf: function (name) { return comfy() ? comfy().quantOf(name) : ''; } };
});
