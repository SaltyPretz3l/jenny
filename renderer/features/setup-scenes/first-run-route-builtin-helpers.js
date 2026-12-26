/**
 * renderer/features/setup-scenes/first-run-route-builtin-helpers.js
 *
 * Row 261 (Section 1): Pure formatting & refusal-reason helpers for the
 * built-in engine first-run route (destination + free space + tight-drive
 * suggestion, actual refusal sentences, and external-scan result markup).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererFirstRunRouteBuiltinHelpers = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback
    || function (k, d, p) {
      return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) {
        return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m;
      }) : d;
    };

  var NAME = /^[A-Za-z0-9._-]{1,96}$/;
  var FITS = { fits: true, small_card: true, unknown_card: true };

  function positive(value) {
    var number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  }

  function lastSegment(value) {
    var parts = String(value || '').split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  // Copied from renderer/shell/renderer-model-library-folders.js: llama.cpp loads a split model from its
  // first shard, so any shard stands for its "-00001-of-NNNNN" sibling.
  function firstShardPath(filePath) {
    return String(filePath == null ? '' : filePath).replace(/-\d{5}(-of-\d{5}\.gguf)$/i, '-00001$1');
  }

  // Copied from the same file: main keeps lastPickDir only for an absolute folder.
  function usableFolder(dir) {
    var value = typeof dir === 'string' ? dir.trim() : '';
    return /^(?:[a-z]:[\\/]|[\\/])/i.test(value) ? value : '';
  }

  // "owner/repo", also from "hf.co/owner/repo" or "https://huggingface.co/owner/repo" (as model-library-hf.js reads it).
  function repoOf(address) {
    var rest = String(address == null ? '' : address).trim().replace(/^https?:\/\//i, '').replace(/^(?:hf\.co|huggingface\.co)\//i, '').replace(/\/$/, '');
    var parts = rest.split('/');
    return parts.length === 2 && parts.every(function (part) { return NAME.test(part) && !/^\.+$/.test(part); }) ? parts.join('/') : '';
  }

  // The offer as the row reads it, or null: untrusted fields typed and bounded.
  function cleanPick(raw) {
    var source = raw && typeof raw === 'object' ? raw : null;
    if (!source) return null;
    var repo = repoOf(source.hfAddress);
    var versionId = typeof source.versionId === 'string' && NAME.test(source.versionId) ? source.versionId : '';
    if (!repo || !versionId) return null;
    var label = typeof source.label === 'string' ? source.label.trim().slice(0, 96) : '';
    return {
      label: label || String(source.id || versionId).slice(0, 96), repo: repo, versionId: versionId,
      downloadBytes: positive(source.downloadBytes), fit: FITS[source.fit] ? source.fit : 'unknown_card', cardBytes: positive(source.vramBytes),
    };
  }

  function refusalMessage(refusal, modelLabel, formatSize) {
    var r = refusal && typeof refusal === 'object' ? refusal : {};
    var reason = String(r.reason || '').trim();
    var sizeFn = typeof formatSize === 'function' ? formatSize : function () { return ''; };
    if (reason === 'no_space') {
      var need = sizeFn(r.needBytes);
      var free = sizeFn(r.freeBytes);
      if (need && free) {
        return jt(
          'setup.firstRun.builtin.refuseNoSpaceDetail',
          'Not enough free space to download {model}. Needs {need}, only {free} free. Change the download folder or free up space, then try again.',
          { model: modelLabel, need: need, free: free }
        );
      }
      return jt(
        'setup.firstRun.builtin.refuseNoSpace',
        'Not enough free space to download {model}. Change the download folder or free up space, then try again.',
        { model: modelLabel }
      );
    }
    if (reason === 'exists' || reason === 'name_taken') {
      return jt(
        'setup.firstRun.builtin.refuseDuplicate',
        '{model} is already in your library or another file with that name is in the folder.',
        { model: modelLabel }
      );
    }
    if (reason === 'folder_rejected' || reason === 'invalid_destination') {
      return jt(
        'setup.firstRun.builtin.refuseInvalidDest',
        'The chosen download folder could not be used. Pick a regular local folder and try again.'
      );
    }
    if (reason === 'sha256_mismatch' || reason === 'size_mismatch' || reason === 'no_checksum') {
      return jt(
        'setup.firstRun.builtin.refuseIntegrity',
        'The downloaded file for {model} did not pass verification. Try again.',
        { model: modelLabel }
      );
    }
    if (reason === 'library_full') {
      return jt(
        'setup.firstRun.builtin.refuseLibraryFull',
        'Your model library is full. Remove a model in Settings, then try again.'
      );
    }
    if (reason === 'save_failed') {
      return jt(
        'setup.firstRun.builtin.refuseSaveFailed',
        'Jenny downloaded {model} but could not add it to your library. The file is kept in the download folder.',
        { model: modelLabel }
      );
    }
    if (reason === 'busy') {
      return jt(
        'setup.firstRun.builtin.refuseBusy',
        'Another model download is already running. Wait for it to finish or cancel it first.'
      );
    }
    if (reason === 'local_only') {
      return jt(
        'setup.firstRun.builtin.localOnlyLine',
        'Local only is on, so Jenny downloads nothing. Turn it off in Settings to download.'
      );
    }
    return jt(
      'setup.firstRun.builtin.downloadFailed',
      'The download of {model} stopped. Check your internet connection, then try again.',
      { model: modelLabel }
    );
  }

  function destinationNoteHtml(destInfo, esc, formatSize, buttonFn) {
    if (!destInfo || !destInfo.destination) return '';
    var freeText = destInfo.freeBytes != null ? formatSize(destInfo.freeBytes) : '';
    var line = freeText
      ? jt('setup.firstRun.builtin.destLineWithFree', 'Saves to {dest} ({free} free).', { dest: destInfo.destination, free: freeText })
      : jt('setup.firstRun.builtin.destLine', 'Saves to {dest}.', { dest: destInfo.destination });
    var html = '<p class="setup-scene-note first-run-dest-note">' + esc(line) + ' '
      + buttonFn(jt('setup.firstRun.builtin.changeDest', 'Change'), 'builtin.changeDest', 'ghost') + '</p>';
    if (destInfo.tight && destInfo.suggestedDrive && destInfo.suggestedDrive.suggestedPath) {
      var altFree = formatSize(destInfo.suggestedDrive.freeBytes);
      html += '<p class="setup-scene-note first-run-dest-suggest">'
        + esc(jt(
          'setup.firstRun.builtin.destTightSuggest',
          'Space is tight on this drive. {path} has {free} free.',
          { path: destInfo.suggestedDrive.suggestedPath, free: altFree }
        )) + ' '
        + buttonFn(
          jt('setup.firstRun.builtin.useSuggestedDrive', 'Use {drive}', { drive: destInfo.suggestedDrive.drive }),
          'builtin.useSuggestedDest',
          'ghost'
        ) + '</p>';
    }
    return html;
  }

  function skipExplanation(reason) {
    if (reason === 'helper_or_non_chat') return jt('setup.firstRun.builtin.skipHelper', 'helper or embedding file');
    if (reason === 'partial_download') return jt('setup.firstRun.builtin.skipPartial', 'incomplete download');
    if (reason === 'incomplete_split_model') return jt('setup.firstRun.builtin.skipIncompleteSplit', 'missing split shards');
    if (reason === 'unsafe_link_outside_root') return jt('setup.firstRun.builtin.skipUnsafeLink', 'link outside cache folder');
    return jt('setup.firstRun.builtin.skipUnsupported', 'unsupported model file');
  }

  function externalScanHtml(scanState, esc, formatSize, radioGroup, buttonFn) {
    if (!scanState || scanState.status === 'idle') return '';
    if (scanState.status === 'scanning') {
      return '<p class="setup-scene-note">' + esc(jt('setup.firstRun.builtin.scanningExternal', 'Checking LM Studio and Hugging Face folders…')) + '</p>';
    }
    if (scanState.status === 'error') {
      return '<p class="first-run-problem" role="alert">' + esc(jt('setup.firstRun.builtin.scanExternalFailed', 'Could not check LM Studio or Hugging Face folders. You can still choose a file manually.')) + '</p>';
    }
    var candidates = Array.isArray(scanState.candidates) ? scanState.candidates : [];
    var skipped = Array.isArray(scanState.skipped) ? scanState.skipped : [];
    var parts = [];
    if (!candidates.length) {
      parts.push('<p class="setup-scene-note">' + esc(jt('setup.firstRun.builtin.scanExternalEmpty', 'No compatible GGUF models were found in standard LM Studio or Hugging Face folders.')) + '</p>');
    } else {
      parts.push('<p class="setup-scene-note">' + esc(jt('setup.firstRun.builtin.scanExternalFound', 'Found local GGUF models (used in place; Jenny does not grant chat access to these folders):')) + '</p>');
      parts.push(candidates.map(function (item) {
        var meta = [item.sourceLabel || item.source, formatSize(item.sizeBytes), item.shardCount > 1 ? item.shardCount + ' parts' : ''].filter(Boolean).join(' · ');
        var input = radioGroup ? radioGroup.choiceInput({
          type: 'radio', name: 'firstRunExternalModel', value: item.path, checked: item.path === scanState.selectedPath,
        }) : '';
        return '<label class="first-run-model">' + input + '<span class="first-run-model-copy"><span>' + esc(item.name) + '</span>'
          + (meta ? '<span class="first-run-model-meta">' + esc(meta) + '</span>' : '') + '</span></label>';
      }).join(''));
      parts.push('<div class="first-run-actions">'
        + buttonFn(jt('setup.firstRun.builtin.confirmExternal', 'Use selected model'), 'builtin.confirmExternal', 'primary', !scanState.selectedPath)
        + buttonFn(jt('setup.firstRun.builtin.dismissExternal', 'Cancel'), 'builtin.dismissExternal', 'ghost')
        + '</div>');
    }
    if (skipped.length) {
      var summary = skipped.slice(0, 3).map(function (s) { return s.name + ' (' + skipExplanation(s.reason) + ')'; }).join(', ');
      parts.push('<p class="setup-scene-note">' + esc(jt('setup.firstRun.builtin.scanExternalSkipped', 'Skipped: {items}', { items: summary })) + '</p>');
    }
    return parts.join('');
  }

  function installedModelsHtml(existingList, existing, esc, formatSize, radioGroup, modelLine) {
    if (existingList.length > 1 && radioGroup) {
      return existingList.map(function (item) {
        var meta = [formatSize(item.bytes), item._firstRunRecommended ? jt('setup.firstRun.ollama.recommended', 'recommended') : ''].filter(Boolean).join(' · ');
        return '<label class="first-run-model">' + radioGroup.choiceInput({
          type: 'radio', name: 'firstRunBuiltinModel', value: item.tag, checked: item.tag === existing.tag,
        }) + '<span class="first-run-model-copy"><span>' + esc(item.tag) + '</span>'
          + (meta ? '<span class="first-run-model-meta">' + esc(meta) + '</span>' : '') + '</span></label>';
      }).join('');
    }
    return modelLine(existing.tag, [formatSize(existing.bytes), existing._firstRunRecommended ? jt('setup.firstRun.ollama.recommended', 'recommended') : ''].filter(Boolean).join(' · '));
  }

  function createDestinationAndScanController(opts) {
    var call = opts.call;
    var isDisposed = opts.isDisposed;
    var isDownloading = opts.isDownloading;
    var onDestRefusal = opts.onDestRefusal;
    var reloadDest = opts.reloadDest;
    var onExternalChange = opts.onExternalChange;
    var onConfirmPath = opts.onConfirmPath;
    var externalScan = { status: 'idle', candidates: [], skipped: [], selectedPath: '' };
    return {
      getExternalScan: function () { return externalScan; },
      dismissExternal: function () {
        externalScan = { status: 'idle', candidates: [], skipped: [], selectedPath: '' };
        onExternalChange();
      },
      selectExternal: function (pathValue) {
        externalScan.selectedPath = String(pathValue || '');
        onExternalChange();
      },
      changeDestination: function () {
        if (isDisposed() || isDownloading()) return;
        call('llamaServer', 'chooseDownloadDestination').then(function (res) {
          if (isDisposed() || !res) return;
          if (res.ok === false) { onDestRefusal(res); return; }
          if (res.picked) void reloadDest();
        });
      },
      useSuggestedDestination: function (destInfo) {
        var suggested = destInfo && destInfo.suggestedDrive && destInfo.suggestedDrive.suggestedPath;
        if (isDisposed() || !suggested || isDownloading()) return;
        call('llamaServer', 'setDownloadDestination', { path: suggested }).then(function (res) {
          if (isDisposed() || !res) return;
          if (res.ok === false) { onDestRefusal(res); return; }
          if (res.ok === true) void reloadDest();
        });
      },
      scanExternal: function () {
        if (isDisposed() || externalScan.status === 'scanning') return;
        externalScan = { status: 'scanning', candidates: [], skipped: [], selectedPath: '' };
        onExternalChange();
        call('llamaServer', 'scanExternalModelLocations').then(function (res) {
          if (isDisposed()) return;
          if (!res || res.ok !== true) {
            externalScan = { status: 'error', candidates: [], skipped: [], selectedPath: '' };
          } else {
            var list = Array.isArray(res.candidates) ? res.candidates : [];
            externalScan = {
              status: 'done',
              candidates: list,
              skipped: Array.isArray(res.skipped) ? res.skipped : [],
              selectedPath: list[0] ? list[0].path : '',
            };
          }
          onExternalChange();
        });
      },
      confirmExternalSelection: function () {
        var chosenPath = externalScan.selectedPath;
        if (isDisposed() || !chosenPath) return;
        externalScan = { status: 'idle', candidates: [], skipped: [], selectedPath: '' };
        onConfirmPath(chosenPath);
      },
    };
  }

  function recommendationHtml(pick, cardGb, esc, formatSize) {
    var bold = function (text) { return '<strong>' + esc(text) + '</strong>'; };
    var params = { model: bold(pick.label), size: esc(formatSize(pick.downloadBytes)), n: esc(cardGb) };
    if (pick.fit === 'small_card' && cardGb > 0) {
      return jt('setup.firstRun.builtin.recommendSmallCard', 'This computer\'s graphics card has {n} GB of memory, too little for the model Jenny usually suggests. {model} (a {size} download) fits. Its answers are simpler.', params);
    }
    if (pick.fit === 'fits' && cardGb > 0) {
      return jt('setup.firstRun.builtin.recommendFits', 'Recommended for this computer: {model}, a {size} download that fits your {n} GB graphics card.', params);
    }
    if (pick.fit === 'fits') {
      return jt('setup.firstRun.builtin.recommendPlain', 'Recommended for this computer: {model}, a {size} download.', params);
    }
    return jt('setup.firstRun.builtin.recommendUnknownCard', 'Jenny could not read this computer\'s graphics card, so she suggests a small model that runs almost anywhere: {model}, a {size} download.', params);
  }

  function problemDetailHtml(phase, problem, problemLine, actions, chooseAnother) {
    var name = problem.file || jt('setup.firstRun.builtin.thatFile', 'that file');
    if (phase === 'addfailed') {
      return problemLine(jt('setup.firstRun.builtin.addFailed', 'Jenny could not add {file}. Try again, or choose another file.', { file: name })) + actions(chooseAnother('primary'));
    }
    return problemLine(problem.kind === 'helper'
      ? jt('setup.firstRun.builtin.notModelHelper', 'Jenny cannot run {file}. It is a helper file that goes with a model, not the model itself. Choose the model\'s own .gguf file.', { file: name })
      : jt('setup.firstRun.builtin.notModelGeneric', 'Jenny cannot run {file}. It is not a model file she can read. Choose a .gguf model file.', { file: name }))
      + actions(chooseAnother('primary'));
  }

  function fileDetailHtml(file, cardGb, esc, formatSize, note, modelLine, actions, chooseAnother) {
    var sizeText = formatSize(file.bytes);
    if (file.fit === 'slow') {
      return note(esc(jt('setup.firstRun.builtin.tooBig', '{file}{size} is too large for your graphics card. It will still run, but part of it sits in ordinary memory, so replies will be slow.', {
        file: file.name, size: sizeText ? ' (' + sizeText + ')' : '',
      }))) + actions(chooseAnother());
    }
    var meta = [sizeText, file.fit === 'fits' ? jt('setup.firstRun.builtin.fitsCard', 'fits your {n} GB graphics card', { n: cardGb }) : ''].filter(Boolean).join(' · ');
    return modelLine(file.name, meta)
      + note(esc(jt('setup.firstRun.builtin.keepsFile', 'Jenny uses the file where it is. If you move or delete the file, Jenny can\'t run it.')))
      + actions(chooseAnother('ghost'));
  }

  return {
    NAME: NAME,
    positive: positive,
    cleanPick: cleanPick,
    firstShardPath: firstShardPath,
    lastSegment: lastSegment,
    repoOf: repoOf,
    usableFolder: usableFolder,
    createDestinationAndScanController: createDestinationAndScanController,
    destinationNoteHtml: destinationNoteHtml,
    externalScanHtml: externalScanHtml,
    fileDetailHtml: fileDetailHtml,
    installedModelsHtml: installedModelsHtml,
    problemDetailHtml: problemDetailHtml,
    recommendationHtml: recommendationHtml,
    refusalMessage: refusalMessage,
    skipExplanation: skipExplanation,
  };
});
