/**
 * renderer/features/setup-scenes/first-run-route-ollama.js
 *
 * The Ollama row of the first-run sheet (row 191, C5). It follows the route
 * contract the sheet shares with its three rows: createRoute(deps) returns
 * { id, title, description, mount, dispose, presence, view, handleAction,
 * handleInput, commit }. The check / install / cancel machine is
 * ollama-setup-model.js; the model list and the
 * download come from the same sources the Model Library scene reads.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererFirstRunRouteOllama = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn)
    || function (key, count, params, one, other) { return jt.call(null, key, count === 1 ? one : other, params); };
  var sceneUtils = (root && root.rendererSetupSceneUtils)
    || (typeof require === 'function' ? require('./scene-utils') : null);
  var dep = sceneUtils && sceneUtils.resolveDependency;
  var badge = dep && dep('inventoryBadge', '../../inventory/badge');
  var spinner = dep && dep('inventorySpinner', '../../inventory/spinner');
  var progressBar = dep && dep('inventoryProgressBar', '../../inventory/progress-bar');
  var actionButton = dep && dep('inventoryActionButton', '../../inventory/action-button');
  var checkboxLib = dep && dep('inventoryCheckbox', '../../inventory/checkbox');
  var radioGroup = dep && dep('inventoryRadioGroup', '../../inventory/radio-group');
  var formatUtils = dep && dep('rendererModelLibraryFormatUtils', '../../shell/renderer-model-library-format-utils');
  var daemonView = dep && dep('rendererOllamaDaemonView', './ollama-daemon-view');
  var setupModel = dep && dep('rendererOllamaSetupModel', './ollama-setup-model');
  if (!badge || !spinner || !progressBar || !actionButton || !checkboxLib || !radioGroup
    || !formatUtils || !daemonView || !setupModel) {
    throw new Error('first-run-route-ollama: missing required dependency');
  }

  // A card with less memory than this cannot run the models Jenny usually suggests (the
  // catalog's daily tier starts near 7.5 GB of VRAM).
  var SMALL_CARD_MB = 8192;
  var DEFAULT_MANUAL_URL = 'https://ollama.com/download';
  var OPT_IN_ID = 'first-run-ollama-optin';
  var MARK = '';
  var PROBLEM_STATES = ['dlfailed', 'installfailed', 'stopped', 'old', 'port', 'checkfailed', 'unverified'];
  var NO_TRAY_STATES = ['checking', 'installing', 'cancelfailed', 'installfailed', 'checkfailed'];
  var LEGACY_ACTIONS = ['recheck', 'stopUserDaemon', 'copyDaemonCommand'];

  function formatGb(megabytes) {
    var value = Number(megabytes);
    return Number.isFinite(value) && value > 0 ? String(Math.round((value / 1024) * 10) / 10) : '';
  }

  function sizeOfMb(megabytes) {
    var value = Number(megabytes);
    return value > 0 ? formatUtils.formatHumanSize(value * 1024 * 1024) : '';
  }

  function createRoute(deps) {
    var d = deps || {};
    var setupService = d.setupService || null;
    var shellState = d.shellState || {};
    var windowRef = d.windowRef || root;
    var appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : function () {};
    var persistPreferredModel = typeof d.persistPreferredModel === 'function' ? d.persistPreferredModel : function () { return Promise.resolve(null); };
    var markStep = typeof d.markStep === 'function' ? d.markStep : function () { return Promise.resolve(); };
    var openExternal = typeof d.openExternal === 'function' ? d.openExternal : null;
    var onChange = typeof d.onChange === 'function' ? d.onChange : function () {};
    var isLocalOnly = typeof d.isLocalOnly === 'function' ? d.isLocalOnly : function () { return false; };
    var esc = typeof d.escapeHtml === 'function' ? d.escapeHtml : sceneUtils.escapeHtml;
    var disposed = false;

    function notify() {
      if (!disposed) onChange();
    }

    // ---- the model list and the download -------------------------------------------------

    var catalog = setupModel.createCatalog({
      setupService: setupService, shellState: shellState, windowRef: windowRef, appendClientLog: appendClientLog,
      onChange: notify, isRunning: function () { return model.view.phase === 'running'; },
    });
    var picked = catalog.picked;
    var installedCards = catalog.installed;
    var downloadableCards = catalog.downloadable;
    var suggestion = catalog.suggestion;
    var activePull = catalog.activePull;

    // ---- the Ollama check and install ------------------------------------------------------

    function onModelChange(kind) {
      if (kind !== 'progress') {
        var v = model.view;
        if (v.phase === 'checking') catalog.forget();
        // An older Ollama holding the port (Linux): go straight to the stop help.
        if (v.phase === 'upgradeRequired' && v.ollama.daemon && !v.managedFallback) {
          model.useManagedFallback();
          return;
        }
        if (v.phase === 'running') catalog.requestOnce();
      }
      notify();
    }

    var model = setupModel.createModel({
      setupService: setupService, appendClientLog: appendClientLog, windowRef: windowRef, onChange: onModelChange,
    });

    function status() {
      var v = model.view;
      switch (v.phase) {
        case 'checking': return 'checking';
        case 'installing': return v.cancelFailed ? 'cancelfailed' : 'installing';
        case 'error': return v.failure && v.failure.kind === 'install' ? 'installfailed' : 'checkfailed';
        case 'missingInstallable': return 'missing';
        case 'missingManual': return 'manual';
        case 'stopped': return 'stopped';
        case 'unverified': return 'unverified';
        case 'upgradeRequired': return v.ollama.daemon ? 'port' : 'old';
        default: break;
      }
      var pull = activePull();
      if (pull) return pull.status === 'running' ? 'downloading' : 'dlfailed';
      if (catalog.failed && catalog.failed()) return 'checkfailed';
      if (!catalog.loaded()) return 'checking';
      return installedCards().length ? 'ready' : 'nomodel';
    }

    function manualUrl() {
      return model.view.installPlan.manualFallbackUrl || DEFAULT_MANUAL_URL;
    }

    function openManual() {
      if (openExternal) { openExternal(manualUrl()); return; }
      // window.open is routed to the system browser by the main window's navigation guard.
      if (windowRef && typeof windowRef.open === 'function') windowRef.open(manualUrl(), '_blank');
    }

    // ---- markup ------------------------------------------------------------------------------

    function button(name, label, options) {
      var o = options || {};
      return actionButton({
        label: label, variant: o.variant || 'secondary', size: 'sm', disabled: o.disabled === true,
        title: o.title || '', ariaDescription: o.disabled && o.title ? o.title : '',
        attrs: { 'data-action': 'ollama.' + name },
      });
    }

    function actions(html) { return '<div class="first-run-actions">' + html + '</div>'; }
    function note(text) { return '<p class="setup-scene-note">' + esc(text) + '</p>'; }
    function noteHtml(html) { return '<p class="setup-scene-note">' + html + '</p>'; }
    function problem(text) { return '<p class="first-run-problem" role="alert">' + esc(text) + '</p>'; }

    // A sentence whose {model} is set in bold: the model name is escaped, the rest is the translation.
    function boldModel(text, name) {
      return esc(text).split(MARK).join('<strong>' + esc(name) + '</strong>');
    }

    function modelLine(group, value, meta, checked) {
      return '<label class="first-run-model">' + radioGroup.choiceInput({ type: 'radio', name: group, value: value, checked: checked })
        + '<span class="first-run-model-copy"><span>' + esc(value) + '</span>'
        + (meta ? '<span class="first-run-model-meta">' + esc(meta) + '</span>' : '')
        + '</span></label>';
    }

    function fitText(card) {
      var hardware = catalog.hardware();
      if (card.fitState === 'fits' && hardware.budgetMb > 0) {
        return jt('setup.firstRun.ollama.fitsCard', 'fits your {gb} GB graphics card', { gb: formatGb(hardware.budgetMb) });
      }
      return card.fitState === 'cpu' || card.fitState === 'over' ? String(card.fitLabel || '') : '';
    }

    function installedLines() {
      return installedCards().map(function (card) {
        var meta = [formatUtils.formatHumanSize(card.sizeBytes), fitText(card)];
        if (card._firstRunRecommended === true || card.recommended === true) meta.push(jt('setup.firstRun.ollama.recommended', 'recommended'));
        return modelLine('firstRunModel', card.tag, meta.filter(Boolean).join(' · '), card.tag === picked.model);
      }).join('');
    }

    function otherLines() {
      if (!picked.others) return '';
      return downloadableCards().map(function (card) {
        return modelLine('firstRunDownload', card.tag, [sizeOfMb(card.downloadSizeMb), fitText(card)].filter(Boolean).join(' · '), card.tag === picked.download);
      }).join('');
    }

    function recommendationHtml() {
      var sug = suggestion();
      if (!sug) return note(jt('setup.firstRun.ollama.noSuggestion', 'Jenny has no model to suggest right now. Check again in a moment.'));
      var hardware = catalog.hardware();
      var params = { model: MARK, size: sizeOfMb(sug.downloadSizeMb), gb: formatGb(hardware.budgetMb) };
      var text;
      if (!hardware.detected || !(hardware.budgetMb > 0)) {
        text = jt('setup.firstRun.ollama.recUnknown', "Jenny could not read this computer's graphics card, so she suggests a small model that runs almost anywhere: {model}, a {size} download.", params);
      } else if (hardware.budgetMb < SMALL_CARD_MB) {
        text = jt('setup.firstRun.ollama.recSmall', "This computer's graphics card has {gb} GB of memory, too little for the model Jenny usually suggests. {model} (a {size} download) fits. Its answers are simpler.", params);
      } else if (sug.fitState === 'fits') {
        text = jt('setup.firstRun.ollama.recFits', 'Recommended for this computer: {model}, a {size} download that fits your {gb} GB graphics card.', params);
      } else {
        text = jt('setup.firstRun.ollama.recPlain', 'Recommended for this computer: {model}, a {size} download.', params);
      }
      return noteHtml(boldModel(text, sug.tag));
    }

    function localOnlyNote(show) {
      return show ? note(localOnlyText()) : '';
    }

    function localOnlyText() {
      return jt('setup.firstRun.ollama.localOnly', 'Local only is on, so Jenny downloads nothing. Turn it off in Settings to download.');
    }

    function optIn(label) {
      return checkboxLib.checkbox({
        id: OPT_IN_ID, label: label, checked: model.view.optInInstall, disabled: isLocalOnly(),
      });
    }

    function tickTooltip() {
      return jt('setup.firstRun.ollama.tickTooltip', 'Tick the box above to allow the download.');
    }

    function installButton(label, options) {
      var o = options || {};
      var lo = isLocalOnly();
      var off = lo || !model.view.optInInstall || o.disabled === true;
      return button(o.action || 'install', label, {
        variant: 'primary', disabled: off,
        title: lo ? localOnlyText() : off ? (o.tooltip || tickTooltip()) : '',
      });
    }

    function sizeSuffix() {
      return sizeOfMb(model.view.installPlan.sizeBytes / (1024 * 1024));
    }

    function progressHtml(percent, label, text) {
      return progressBar({ value: percent, max: 100, label: label })
        + '<p class="first-run-progress-text">' + esc(text) + '</p>';
    }

    function trayHtml() {
      if (!model.view.trayStatus || model.view.trayStatus.detected !== true) return '';
      return note(jt('setup.ollamaGate.trayWarning', 'The Ollama tray app or Startup shortcut can interrupt Jenny’s managed engine.'))
        + actions(button('quitTrayApp', jt('setup.ollamaGate.quitTrayApp', 'Quit tray app'))
          + button('disableTrayStartup', jt('setup.ollamaGate.disableStartupShortcut', 'Disable Startup shortcut'))
          + button('restartManagedEngine', jt('setup.ollamaGate.restartJennyEngine', 'Restart Jenny engine')));
    }

    function recheck(label, primary) {
      return button('recheck', label, { variant: primary ? 'primary' : 'ghost' });
    }

    function downloadingHtml() {
      var pull = activePull();
      var percent = Math.round(Number(pull.percent) || 0);
      var size = formatUtils.formatHumanSize(pull.totalBytes) || sizeOfMb((downloadableCards().filter(function (card) { return card.tag === pull.tag; })[0] || {}).downloadSizeMb);
      return progressHtml(percent, jt('setup.firstRun.ollama.downloadProgress', 'Download progress'),
        jt('setup.firstRun.ollama.downloadLine', '{model} · {pct}% of {size}', { model: pull.tag, pct: percent, size: size }))
        + (pull.cancelFailed ? problem(jt('setup.firstRun.ollama.cancelDownloadFailed', 'Cancel failed. Try again, or wait for the download to finish.')) : '')
        + actions(button('cancelDownload', jt('setup.firstRun.ollama.cancelDownload', 'Cancel download')));
    }

    function downloadButtons(label) {
      var lo = isLocalOnly();
      return button('download', label, { variant: 'primary', disabled: lo, title: lo ? localOnlyText() : '' })
        + (picked.others ? '' : button('more', jt('setup.firstRun.ollama.seeOther', 'See other models'), { variant: 'ghost' }));
    }

    // Ollama's own message can hold paths and addresses, so only its known causes are put into words.
    function pullProblem(pull) {
      var cause = String(pull.message || '');
      if (/no space|not enough (?:disk )?space|disk (?:is )?full|ENOSPC/i.test(cause)) {
        return jt('setup.firstRun.ollama.downloadNoSpace', 'Not enough free space to download {model}. Free some space, then try again.', { model: pull.tag });
      }
      if (/newer version of ollama/i.test(cause)) {
        return jt('setup.firstRun.ollama.downloadNeedsUpdate', '{model} needs a newer version of Ollama. Update Ollama, then try again.', { model: pull.tag });
      }
      return jt('setup.firstRun.ollama.downloadFailed', 'The download of {model} stopped. Check your internet connection, then try again.', { model: pull.tag });
    }

    function detailFor(s) {
      var v = model.view;
      var lo = isLocalOnly();
      var version = v.ollama.version || '';
      var minimum = v.ollama.minimumVersion || v.installPlan.minimumVersion || '0.30.10';
      var size = sizeSuffix();
      var body = '';
      if (s === 'checking') {
        body = note(jt('setup.firstRun.ollama.checkingText', "Jenny's engine is still starting. This takes a few seconds; the list fills in on its own."));
      } else if (s === 'ready') {
        body = installedLines();
      } else if (s === 'nomodel') {
        body = recommendationHtml() + otherLines() + localOnlyNote(lo)
          + (suggestion() ? actions(downloadButtons(jt('setup.firstRun.ollama.download', 'Download {model}', { model: picked.download }))) : actions(recheck(jt('setup.firstRun.ollama.checkAgain', 'Check again'), true)));
      } else if (s === 'downloading') {
        body = downloadingHtml();
      } else if (s === 'dlfailed') {
        body = problem(pullProblem(activePull()))
          + otherLines() + localOnlyNote(lo)
          + actions(button('download', jt('setup.firstRun.ollama.tryAgain', 'Try again'), { variant: 'primary', disabled: lo, title: lo ? localOnlyText() : '' })
            + (picked.others ? '' : button('more', jt('setup.firstRun.ollama.seeOther', 'See other models'), { variant: 'ghost' })));
      } else if (s === 'missing') {
        body = note(size
          ? jt('setup.firstRun.ollama.notInstalledText', 'Ollama is the program that runs models on your computer. Jenny can install it for you (about {size}), or you can install it yourself and come back.', { size: size })
          : jt('setup.firstRun.ollama.notInstalledTextNoSize', 'Ollama is the program that runs models on your computer. Jenny can install it for you, or you can install it yourself and come back.'))
          + optIn(jt('setup.firstRun.ollama.installTick', 'Download and install Ollama from ollama.com')) + localOnlyNote(lo)
          + actions(installButton(jt('setup.firstRun.ollama.installButton', 'Install Ollama'))
            + recheck(jt('setup.firstRun.ollama.installedCheckAgain', 'I installed it, check again')));
      } else if (s === 'installing' || s === 'cancelfailed') {
        var percent = Math.round(Number(v.progressPercent) || 0);
        body = progressHtml(percent, jt('setup.firstRun.ollama.installProgress', 'Install progress'),
          v.progressLabel || jt('setup.firstRun.ollama.installPreparing', 'Preparing download…'))
          + (s === 'cancelfailed' ? problem(jt('setup.firstRun.ollama.cancelFailed', 'Cancel failed. Try again, or wait for the install to finish.')) : '')
          + actions(button('cancel', s === 'cancelfailed' ? jt('setup.firstRun.ollama.retryCancel', 'Retry cancel') : jt('common.cancel', 'Cancel')));
      } else if (s === 'installfailed') {
        body = problem(jt('setup.firstRun.ollama.installFailed', 'Ollama install did not complete.')) + localOnlyNote(lo)
          + actions(installButton(jt('setup.firstRun.ollama.tryAgain', 'Try again'), { action: 'installAgain' })
            + button('openManual', jt('setup.firstRun.ollama.installYourself', 'Install it yourself from ollama.com'), { variant: 'ghost' })
            + recheck(jt('setup.firstRun.ollama.installedCheckAgain', 'I installed it, check again')));
      } else if (s === 'stopped') {
        body = note(jt('setup.firstRun.ollama.stoppedText', 'Ollama is installed but not running. Start Ollama, then check again.'))
          + actions(button('startOllama', jt('setup.firstRun.ollama.startOllama', 'Start Ollama'), { variant: 'primary' })
            + recheck(jt('setup.firstRun.ollama.checkAgain', 'Check again')));
      } else if (s === 'unverified') {
        body = note(jt('setup.ollamaGate.versionUnverified', 'Jenny could not verify the running Ollama version. Restart or upgrade Ollama, then re-check.'))
          + actions(recheck(jt('setup.firstRun.ollama.checkAgain', 'Check again'), true));
      } else if (s === 'old') {
        body = note(jt('setup.firstRun.ollama.oldText', 'Ollama {version} is too old. Jenny needs version {min} or newer.', { version: version, min: minimum }))
          + (v.installPlan.available
            ? optIn(size ? jt('setup.firstRun.ollama.updateTick', 'Download and update Ollama from ollama.com ({size})', { size: size })
              : jt('setup.firstRun.ollama.updateTickNoSize', 'Download and update Ollama from ollama.com')) + localOnlyNote(lo)
              + actions(installButton(jt('setup.firstRun.ollama.updateButton', 'Update Ollama')))
            : actions(button('openManual', jt('setup.firstRun.ollama.openDownload', 'Open ollama.com/download')) + recheck(jt('setup.firstRun.ollama.checkAgain', 'Check again'))));
      } else if (s === 'manual') {
        body = note(jt('setup.firstRun.ollama.manualText', 'Jenny has no installer for this computer. Install Ollama from ollama.com/download, then check again.'))
          + actions(button('openManual', jt('setup.firstRun.ollama.openDownload', 'Open ollama.com/download'))
            + recheck(jt('setup.firstRun.ollama.checkAgain', 'Check again')));
      } else if (s === 'port') {
        var portFree = v.ollama.port && v.ollama.port.state === 'free';
        body = note(jt('setup.firstRun.ollama.portText', 'An older Ollama is already running on this computer, so Jenny cannot install her own until it is stopped.'))
          + '<div class="setup-hw-daemon-body">' + daemonView.fallback(v) + '</div>'
          + optIn(jt('setup.firstRun.ollama.installTick', 'Download and install Ollama from ollama.com')) + localOnlyNote(lo)
          + actions(installButton(jt('setup.firstRun.ollama.installButton', 'Install Ollama'), {
            disabled: !portFree || !v.installPlan.available,
            tooltip: jt('setup.firstRun.ollama.portTooltip', 'Turns on when port 11434 is free and the box is ticked.'),
          }));
      } else if (s === 'checkfailed') {
        body = problem(jt('setup.firstRun.ollama.checkFailedText', 'Jenny could not check for Ollama.'))
          + actions(recheck(jt('setup.firstRun.ollama.checkAgain', 'Check again'), true));
      }
      return NO_TRAY_STATES.indexOf(s) === -1 ? body + trayHtml() : body;
    }

    function badgeFor(s) {
      var mk = function (tone, text) { return badge({ tone: tone, size: 'sm', text: text }); };
      if (s === 'checking') {
        return spinner({ size: 'sm', label: jt('setup.firstRun.ollama.checkingLabel', 'Checking') })
          + ' <span class="first-run-model-meta">' + esc(jt('setup.firstRun.ollama.checkingBadge', 'Checking…')) + '</span>';
      }
      if (s === 'ready') {
        var count = installedCards().length;
        return mk('success', jtn('setup.firstRun.ollama.modelsFound', count, { n: count }, '{n} model found', '{n} models found'));
      }
      if (s === 'nomodel') return mk('warning', jt('setup.firstRun.ollama.noModelsBadge', 'No models yet'));
      if (s === 'downloading') return mk('pending', jt('setup.firstRun.ollama.downloadingBadge', 'Downloading'));
      if (s === 'dlfailed') return mk('danger', jt('setup.firstRun.ollama.downloadStoppedBadge', 'Download stopped'));
      if (s === 'missing' || s === 'manual') return mk('muted', jt('setup.firstRun.ollama.notInstalledBadge', 'Not installed'));
      if (s === 'installing' || s === 'cancelfailed') return mk('pending', jt('setup.firstRun.ollama.installingBadge', 'Installing'));
      if (s === 'installfailed') return mk('danger', jt('setup.firstRun.ollama.installFailedBadge', 'Install failed'));
      if (s === 'stopped') return mk('warning', jt('setup.firstRun.ollama.notRunningBadge', 'Not running'));
      if (s === 'old' || s === 'port') return mk('warning', jt('setup.firstRun.ollama.needsUpdateBadge', 'Needs an update'));
      if (s === 'checkfailed') return mk('warning', jt('setup.firstRun.ollama.couldNotCheckBadge', 'Could not check'));
      return '';
    }

    function reasonFor(s) {
      switch (s) {
        case 'checking': return jt('setup.firstRun.ollama.reasonChecking', "Waiting for Jenny's engine to finish starting.");
        case 'nomodel': return jt('setup.firstRun.ollama.reasonNoModels', 'Download a model to start.');
        case 'downloading': return jt('setup.firstRun.ollama.reasonDownloading', 'Starts when the download finishes. It keeps going if you set up later.');
        case 'dlfailed': return jt('setup.firstRun.ollama.reasonDownloadFailed', 'Try the download again, or pick another option.');
        case 'missing': case 'manual': case 'installfailed': return jt('setup.firstRun.ollama.reasonInstall', 'Install Ollama, or pick another option.');
        case 'installing': case 'cancelfailed': return jt('setup.firstRun.ollama.reasonInstalling', 'Installing Ollama. Next you pick a model.');
        case 'stopped': return jt('setup.firstRun.ollama.reasonStopped', 'Start Ollama, or pick another option.');
        case 'old': return jt('setup.firstRun.ollama.reasonOld', 'Update Ollama, or pick another option.');
        case 'port': return jt('setup.firstRun.ollama.reasonPort', 'Update or stop the older Ollama, or pick another option.');
        default: return jt('setup.firstRun.ollama.reasonCheckAgain', 'Check again, or pick another option.');
      }
    }

    // ---- the route contract ------------------------------------------------------------------

    function presence() {
      var s = status();
      if (s === 'checking' || s === 'checkfailed') return 'unknown';
      if (s === 'ready') return 'ready';
      return s === 'missing' || s === 'manual' || s === 'installfailed' ? 'absent' : 'present';
    }

    function view() {
      var s = status();
      var ready = s === 'ready' && Boolean(picked.model);
      return {
        glyph: ready ? 'success' : PROBLEM_STATES.indexOf(s) !== -1 ? 'warning' : 'pending',
        badgeHtml: badgeFor(s),
        detailHtml: detailFor(s),
        ready: ready,
        topScore: ready && typeof catalog.topScore === 'function' ? catalog.topScore() : 0,
        startTarget: ready ? picked.model : '',
        reason: ready ? '' : reasonFor(s),
        unavailableReason: '',
      };
    }

    var handlers = {
      install: function () { return isLocalOnly() ? null : model.install(); },
      installAgain: function () { return isLocalOnly() ? null : model.install(); },
      recheck: function () { return model.detect(); },
      cancel: function () { return model.cancelInstall(); },
      download: function () { return isLocalOnly() ? null : catalog.startDownload(); },
      more: function () { picked.others = true; catalog.sync(); notify(); },
      cancelDownload: function () { return catalog.cancelDownload(); },
      openManual: openManual,
      quitTrayApp: function () { return model.remediateTray('quitTrayApp'); },
      disableTrayStartup: function () { return model.remediateTray('disableStartupShortcut'); },
      restartManagedEngine: function () { return model.remediateTray('restartEngine'); },
      startOllama: function () { return model.remediateTray('restartEngine'); },
      stopUserDaemon: function () { return model.stopUserDaemon(); },
      copyDaemonCommand: function (target) {
        var shell = windowRef && windowRef.jennyShell;
        var write = shell && shell.clipboard && shell.clipboard.writeText;
        return write ? write.call(shell.clipboard, target && target.dataset ? target.dataset.command || '' : '') : null;
      },
    };

    function handleAction(actionId, target) {
      var id = String(actionId || '');
      var own = id.indexOf('ollama.') === 0;
      var name = own ? id.slice('ollama.'.length) : id;
      if (!Object.prototype.hasOwnProperty.call(handlers, name) || (!own && LEGACY_ACTIONS.indexOf(id) === -1)) return false;
      var failed = function (error) {
        appendClientLog('WARN', 'setup.ollama_engine_action_failed', { action: name, code: String(error && error.code || '') });
      };
      try {
        Promise.resolve(handlers[name](target)).catch(failed);
      } catch (error) {
        failed(error);
      }
      return true;
    }

    function handleInput(event) {
      var target = event && event.target;
      if (!target) return false;
      if (target.id === OPT_IN_ID) {
        if (!isLocalOnly()) model.setOptIn(target.checked === true);
        return true;
      }
      var key = target.name === 'firstRunModel' ? 'model' : target.name === 'firstRunDownload' ? 'download' : '';
      if (!key) return false;
      var value = String(target.value || '');
      if (!value) return false;
      if (key === 'model') picked.userSelectedModel = true;
      if (key === 'download') picked.userSelectedDownload = true;
      if (picked[key] === value) return true; // input and change both fire for one click
      picked[key] = value;
      notify();
      return true;
    }

    function commit() {
      if (!view().ready) return Promise.reject(new Error('The Ollama row has no model to start with.'));
      var tag = picked.model;
      return Promise.resolve(persistPreferredModel(tag)).then(function () { return markStep('localModel', 'done'); }).then(function () {});
    }

    return {
      id: 'ollama',
      title: function title() { return jt('setup.firstRun.ollama.title', 'Ollama on this computer'); },
      description: function description() { return jt('setup.firstRun.ollama.description', 'The usual choice. Jenny finds it and its models for you.'); },
      mount: function mount() {
        disposed = false;
        catalog.watchBackend();
        model.start();
        void model.detect();
      },
      dispose: function dispose() {
        if (disposed) return;
        disposed = true;
        model.dispose();
        catalog.dispose();
      },
      presence: presence,
      view: view,
      handleAction: handleAction,
      handleInput: handleInput,
      commit: commit,
    };
  }

  return { createRoute: createRoute };
});
