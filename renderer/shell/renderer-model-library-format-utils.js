/* Pure formatting and identity helpers for the Model Library. Split out of
 * the former renderer-model-library.js (retired 2026-09-21), which sat at the 1015-line cap:
 * these helpers have no state, no DOM, and no dependency on the controller, so
 * they are the cohesive block to move rather than shrinking new feature code. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererModelLibraryFormatUtils = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  function formatHumanSize(bytes) {
    var n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) {
      return '';
    }
    if (n >= 1024 * 1024 * 1024) {
      return (Math.round((n / (1024 * 1024 * 1024)) * 10) / 10) + ' GB';
    }
    if (n >= 1024 * 1024) {
      return (Math.round((n / (1024 * 1024)) * 10) / 10) + ' MB';
    }
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  function formatBytesShort(bytes) {
    var n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) {
      return '';
    }
    if (n >= 1024 * 1024 * 1024) {
      return (Math.round((n / (1024 * 1024 * 1024)) * 10) / 10) + 'GB';
    }
    if (n >= 1024 * 1024) {
      return (Math.round((n / (1024 * 1024)) * 10) / 10) + 'MB';
    }
    return Math.max(1, Math.round(n / 1024)) + 'KB';
  }

  // Ollama treats tags case-insensitively and a bare name as `:latest`, so the
  // loaded model ("gemma3") and its list id ("gemma3:latest") must compare
  // equal — the in-use guard is defeatable otherwise. Mirrors the IPC-handler
  // guard's canonicalization (services/main/ipc-registration/engines-ipc.js models.delete).
  function canonicalOllamaTag(value) {
    var tag = String(value || '').trim().toLowerCase();
    if (!tag) {
      return '';
    }
    var lastSegment = tag.slice(tag.lastIndexOf('/') + 1);
    return lastSegment.indexOf(':') === -1 ? tag + ':latest' : tag;
  }

  function boundedErrorMessage(error, fallback) {
    var raw = String(error && error.message ? error.message : error || '').trim();
    var strip = (globalThis.stringUtils && globalThis.stringUtils.stripIpcErrorPrefix)
      || (typeof require === 'function' ? require('../../shared/string-utils').stripIpcErrorPrefix : null);
    var message = typeof strip === 'function' ? strip(raw) : raw;
    if (!message) return fallback;
    return message
      .replace(/\b[A-Za-z]:\\[^\s]+/g, '[local path]')
      .replace(/\b(token|secret|password|api[_-]?key)\s*[=:]\s*[^\s,;]+/gi, '$1=[redacted]')
      .slice(0, 240);
  }

  // Managed llama-server launch codes -> copy that names the fix, for the card
  // after a failed Use and the Tune drawer after a failed restart. Reads the RAW
  // message (before boundedErrorMessage); null for anything else. A missing
  // build's token is only main's own: the build tag it derived from the folder
  // (b\d{3,9}) or 'runtime'; whatever trails it never reaches the copy.
  function llamaServerFailureText(message, modelId) {
    var text = String(message == null ? '' : message);
    var model = String(modelId == null ? '' : modelId);
    var missing = /\bllama_server_runtime_missing:(b\d{3,9}|runtime)\b/.exec(text);
    if (missing) {
      return missing[1] === 'runtime'
        ? jt('models.library.runtime.buildMissingUnnamed', 'Could not start {model}: its llama-server build is missing. Choose a build in Tune.', { model: model })
        : jt('models.library.runtime.buildMissing', 'Could not start {model}: its llama-server build ({folder}) is missing. Choose a build in Tune.', { model: model, folder: missing[1] });
    }
    if (/\bllama_server_model_file_missing\b/.test(text)) {
      return jt('models.library.runtime.modelFileMissing', 'Could not start {model}: its file was moved or deleted. Put it back, or remove the model from the list.', { model: model });
    }
    if (/\bllama_server_binary_not_found\b/.test(text)) {
      return jt('models.library.runtime.noBuild', 'Could not start {model}: no llama-server build was found. Choose a build in Tune.', { model: model });
    }
    var refused = /\bllama_server_bad_argument:(--?[a-z0-9][a-z0-9-]{0,60})(?![\w-])/i.exec(text);
    if (refused) {
      return jt('models.library.runtime.badArgument', 'Could not start {model}: its llama-server build does not know {argument}. Change Extra arguments in Tune.', { model: model, argument: refused[1] });
    }
    // Row 262: the projector tail first, or the optional template tail below would take the bare prefix.
    // No build is named here: the failure alone is no evidence of which build reads the projector.
    var projector = /\bllama_server_model_unsupported:(bundled|custom):projector\b/.exec(text);
    if (projector) {
      return projector[1] === 'bundled'
        ? jt('models.library.runtime.bundledCantReadProjector', 'Could not start {model}: the bundled llama-server can\'t read this model\'s vision projector. Choose a build that can in Tune.', { model: model })
        : jt('models.library.runtime.buildCantReadProjector', 'Could not start {model}: its llama-server build can\'t read this model\'s vision projector. Choose a build that can in Tune.', { model: model });
    }
    var unsupported = /\bllama_server_model_unsupported:(bundled|custom)(:chat_template)?\b/.exec(text);
    if (!unsupported) return null;
    if (unsupported[2]) {
      return unsupported[1] === 'bundled'
        ? jt('models.library.runtime.bundledCantReadTemplate', 'Could not start {model}: the bundled llama-server can\'t read this model\'s chat template. Choose a newer build in Tune.', { model: model })
        : jt('models.library.runtime.buildCantReadTemplate', 'Could not start {model}: its llama-server build can\'t read this model\'s chat template. Choose a newer build in Tune.', { model: model });
    }
    return unsupported[1] === 'bundled'
      ? jt('models.library.runtime.bundledCantRead', 'Could not start {model}: the bundled llama-server can\'t read this file\'s format. Choose a build that can in Tune.', { model: model })
      : jt('models.library.runtime.buildCantRead', 'Could not start {model}: its llama-server build can\'t read this file\'s format. Choose a build that can in Tune.', { model: model });
  }

  // The same sentence for an error line outside the library ('... for "m": llama_server_bad_argument:--x');
  // '' for any other line, or when no model is named.
  function badArgumentSentence(message, modelId) {
    var text = String(message == null ? '' : message);
    var model = modelId || (/(?:for|Model) "([^"]+)"/.exec(text) || [])[1];
    return model && /\bllama_server_bad_argument:/.test(text) ? llamaServerFailureText(text, model) || '' : '';
  }

  // Row 142: only a launch code that is about the build (it can't read the file, or it is
  // gone) earns "Use build N" buttons; memory, port or file failures never do.
  function isBuildFailure(message) {
    return /\bllama_server_(?:model_unsupported:(?:bundled|custom)|runtime_missing:(?:b\d{3,9}|runtime))\b/.test(String(message == null ? '' : message));
  }

  return {
    isBuildFailure: isBuildFailure,
    formatHumanSize: formatHumanSize,
    formatBytesShort: formatBytesShort,
    canonicalOllamaTag: canonicalOllamaTag,
    boundedErrorMessage: boundedErrorMessage,
    llamaServerFailureText: llamaServerFailureText,
    badArgumentSentence: badArgumentSentence,
  };
});
