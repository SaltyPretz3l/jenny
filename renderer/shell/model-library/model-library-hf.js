/* Row 205 C5/C6: a pasted Hugging Face address lists the repo's versions (what each needs from this card,
 * which fits best) as ordinary Library rows under the separator line, and downloads one into Jenny's models
 * folder. Every request is the main process's (llamaServer.listHfGgufRepo, startHfGgufDownload,
 * hfGgufDownloadStatus, cancelHfGgufDownload): the renderer names a repo and a version id, nothing else. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./model-library-view'),
      require('../renderer-model-library-format-utils'),
      require('../../inventory/action-button'),
      require('../../inventory/progress-bar'),
      require('../../inventory/spinner')
    );
    return;
  }
  root.modelLibraryHf = factory(root.modelLibraryView, root.rendererModelLibraryFormatUtils, root.inventoryActionButton,
    root.inventoryProgressBar, root.inventorySpinner);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (view, formatUtils, actionButton, progressBar, spinner) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  if (!view || typeof view.buildLibraryPullRow !== 'function' || typeof view.libraryFitCell !== 'function' || typeof view.formatContext !== 'function'
    || !formatUtils || typeof formatUtils.formatHumanSize !== 'function'
    || typeof actionButton !== 'function' || typeof progressBar !== 'function' || typeof spinner !== 'function') {
    throw new Error('model-library-hf: missing required dependencies');
  }
  var escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../../shared/string-utils') : null)).escapeHtml;

  var NAME = /^[A-Za-z0-9._-]{1,96}$/; // one repo segment, as main's listing checks it
  var VERSION_ID = /^[A-Za-z0-9._-]{1,96}$/; // a quant label, as main's download checks it
  var MAX_VERSIONS = 32;
  var SHOWN_ROWS = 6; // the best-fit row and the next ones, before "Show all"
  var FALLBACK_REFERENCE = 32768; // main's reference context when the trained one is unknown
  var LOOKUP_DELAY_MS = 400;
  var POLL_MS = 1000;
  var IDLE = Object.freeze({ state: 'idle' });

  function noop() {}

  function positive(value) {
    var number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  }

  function size(bytes) { return formatUtils.formatHumanSize(bytes) || '0 KB'; }

  // Hugging Face repo names are case-insensitive, and main reports the casing of its first listing.
  function sameRepo(left, right) { return String(left || '').toLowerCase() === String(right || '').toLowerCase(); }

  function context(tokens) { return view.formatContext(tokens); }

  // "hf.co/<owner>/<repo>" or "huggingface.co/<owner>/<repo>" (http(s):// and a trailing slash or /tree/main
  // allowed), or a bare "<owner>/<repo>". Anything with a ":" left after the scheme is an Ollama tag. '' when not.
  function parseHfAddress(text) {
    if (typeof text !== 'string' || text.length > 512) return '';
    var rest = text.trim();
    var scheme = /^https?:\/\//i.exec(rest);
    if (scheme) rest = rest.slice(scheme[0].length);
    var host = /^(?:hf\.co|huggingface\.co)\//i.exec(rest);
    if (scheme && !host) return '';
    if (host) rest = rest.slice(host[0].length);
    if (!rest || /[\s:?#%\\]/.test(rest)) return '';
    var parts = rest.replace(/\/tree\/main\/?$/, '').replace(/\/$/, '').split('/');
    return parts.length === 2 && parts.every(function (part) { return NAME.test(part) && !/^\.+$/.test(part); }) ? parts.join('/') : '';
  }

  // A listing answer as the rows read it, or null: untrusted fields typed, ids checked, at most 32 versions.
  function cleanListing(result, repo) {
    if (!result || typeof result !== 'object' || result.ok !== true || !Array.isArray(result.versions)) return null;
    var versions = result.versions.filter(function (entry) {
      return entry && typeof entry === 'object' && typeof entry.id === 'string' && VERSION_ID.test(entry.id);
    }).slice(0, MAX_VERSIONS).map(function (entry) {
      return {
        id: entry.id, downloadBytes: positive(entry.downloadBytes), cardBytes: positive(entry.cardBytes), ramBytes: positive(entry.ramBytes),
        needMb: positive(entry.needMb), fitsUpTo: Number.isSafeInteger(entry.fitsUpTo) && entry.fitsUpTo > 0 ? entry.fitsUpTo : 0,
        fitsAtReference: entry.fitsAtReference === true,
      };
    });
    if (!versions.length) return null;
    return {
      ok: true, repo: String(repo || ''), hasProjector: result.hasProjector === true,
      referenceContext: positive(result.referenceContext) || FALLBACK_REFERENCE, budgetMb: positive(result.budgetMb), versions: versions,
    };
  }

  // The best fit: the largest version (the best quality) that fits at the reference context. None on an unknown card.
  function bestFitVersion(listing) {
    if (!listing || !(positive(listing.budgetMb) > 0) || !Array.isArray(listing.versions)) return null;
    return listing.versions.reduce(function (best, entry) {
      return entry && entry.fitsAtReference === true && (!best || positive(entry.downloadBytes) > positive(best.downloadBytes)) ? entry : best;
    }, null);
  }

  // The best fit first, the rest in the order main sent them (smallest first).
  function orderedVersions(listing) {
    var versions = listing && Array.isArray(listing.versions) ? listing.versions : [];
    var best = bestFitVersion(listing);
    return best ? [best].concat(versions.filter(function (entry) { return entry !== best; })) : versions.slice();
  }

  function versionMeta(entry, listing) {
    var parts = [jt('settings.models.library.hf.download', '{download} download', { download: size(entry.downloadBytes) })];
    parts.push(positive(entry.ramBytes) > 0
      ? jt('settings.models.library.hf.cardAndRam', '{card} on the card, {ram} in system memory', { card: size(entry.cardBytes), ram: size(entry.ramBytes) })
      : jt('settings.models.library.hf.card', '{card} on the card', { card: size(entry.cardBytes) }));
    if (positive(listing.budgetMb) > 0) {
      parts.push(entry.fitsUpTo > 0
        ? jt('settings.models.library.hf.fitsUpTo', 'fits up to {context} context', { context: context(entry.fitsUpTo) })
        : jt('settings.models.library.hf.noFit', 'does not fit this card'));
    }
    return parts.join(' · ');
  }

  // One quiet line for a download that did not finish (a refused start, a failure or a cancel).
  function failureText(result) {
    var source = result && typeof result === 'object' ? result : {};
    var reason = typeof source.reason === 'string' ? source.reason : '';
    if (reason === 'no_space') {
      var params = { need: size(source.needBytes), free: size(source.freeBytes) };
      return typeof source.drive === 'string' && /^[A-Za-z0-9:\\/ ._-]{1,32}$/.test(source.drive)
        ? jt('settings.models.library.hf.noSpaceOn', 'Needs {need} free on {drive}; {free} is free.', Object.assign({ drive: source.drive }, params))
        : jt('settings.models.library.hf.noSpace', 'Needs {need} free; {free} is free.', params);
    }
    if (reason === 'exists' || reason === 'name_taken') return jt('settings.models.library.hf.nameTaken', 'A model with this name is already in your Library.');
    if (reason === 'sha256_mismatch') return jt('settings.models.library.hf.checksum', 'The download did not match its published checksum and was deleted. Try again.');
    if (reason === 'local_only') return jt('models.library.runtime.localOnly', 'Local only is on, so Jenny downloads nothing.');
    if (reason === 'library_full') return jt('settings.models.library.hf.libraryFull', 'Your Library already holds as many added models as it can. Remove one from the Library, then download again.');
    if (reason === 'no_checksum' || reason === 'unknown_version' || reason === 'folder_rejected' || reason === 'save_failed' || reason === 'invalid_repo') {
      return jt('settings.models.library.hf.cannotAdd', 'Jenny cannot add this version. Download the file yourself and use Add GGUF file…');
    }
    return jt('settings.models.library.hf.stopped', 'The download stopped. Press Download to continue from where it left off.');
  }

  // How a lookup that brought no listing shows: the pull row alone, the pull row and one line, or the Local only row.
  function lookupView(reason) {
    if (reason === 'local_only') return { localOnly: true, line: '' };
    if (reason === 'network' || reason === 'too_large') {
      return { line: jt('settings.models.library.hf.couldNotRead', 'Could not read this repo’s file list from Hugging Face.') };
    }
    if (reason === 'gated') {
      return { line: jt('settings.models.library.hf.gated', 'This repo needs a Hugging Face sign-in, which Jenny does not use. Download the file yourself and use Add GGUF file…') };
    }
    return { line: '' };
  }

  function link(label, action) {
    return actionButton({ plain: true, className: 'settings-row-link', label: label, dataset: { 'hf-action': action } });
  }

  function quietLine(text, className, item) {
    return '<p class="mp-more mp-more--inlist ' + className + '" data-item="' + item + '"><span class="mp-quiet">' + escapeHtml(text) + '</span></p>';
  }

  function progressHtml(entry, download) {
    var total = positive(download.totalBytes) || positive(entry.downloadBytes);
    var received = Math.min(positive(download.receivedBytes), total || Infinity);
    var percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
    var cancelLabel = jt('settings.models.library.hf.cancelFor', 'Cancel the download of {model}', { model: entry.id });
    return '<div class="model-card-pull-state">' + progressBar({
      value: percent,
      max: 100,
      label: jt('settings.models.library.hf.progressFor', 'Download progress for {model}', { model: entry.id }),
      displayText: jt('settings.models.library.hf.gotOf', '{got} of {total}', { got: size(received), total: size(total) }),
      // Thresholds above 1 suppress the primitive's tone; download progress is neutral, as a pull's is.
      warningThreshold: 2,
      dangerThreshold: 2,
      className: 'model-card-pull-progress',
    }) + actionButton({
      label: jt('common.cancel', 'Cancel'), variant: 'danger', size: 'sm', ariaLabel: cancelLabel, title: cancelLabel,
      className: 'model-card-action', dataset: { 'hf-action': 'cancel' },
    }) + '</div>';
  }

  function versionRow(entry, listing, state) {
    var best = state.best === entry;
    var running = state.download && state.download.versionId === entry.id;
    var failure = state.failure && state.failure.versionId === entry.id ? state.failure.message : '';
    var budgetMb = positive(listing.budgetMb);
    var refContext = context(listing.referenceContext);
    var fit = view.libraryFitCell({
      vramRequiredMb: entry.needMb,
      fitState: budgetMb > 0 ? (entry.needMb > budgetMb ? 'over' : 'fits') : 'unknown',
      fitSource: 'estimated',
      fitLabel: jt('settings.models.library.hf.fitTip', '{need} of {budget} VRAM at {context} context', {
        need: size(entry.needMb * 1048576), budget: size(budgetMb * 1048576), context: refContext,
      }),
    }, budgetMb, false);
    var action = running ? '' : actionButton({
      label: jt('models.library.download', 'Download'), variant: best ? 'primary' : 'secondary', size: 'sm',
      disabled: state.busy, title: state.busy ? jt('settings.models.library.hf.otherRunning', 'Another download is running.') : '',
      ariaLabel: jt('models.library.downloadModel', 'Download {model}', { model: entry.id }),
      className: 'model-card-action', dataset: { 'hf-action': 'download', 'hf-version': entry.id },
    });
    return '<div class="mrow mlib-hf-quant" data-hf-version="' + escapeHtml(entry.id) + '"><div class="mrow-main"><div class="mrow-title">'
      + '<span class="mrow-name" title="' + escapeHtml(entry.id) + '">' + escapeHtml(entry.id) + '</span>'
      + (best ? '<span class="mrow-flag">' + escapeHtml(jt('settings.models.library.hf.bestFit', 'Best fit at {context}', { context: refContext })) + '</span>' : '')
      + '</div><div class="mrow-meta">' + escapeHtml(versionMeta(entry, listing)) + '</div>'
      + (running ? progressHtml(entry, state.download) : '')
      + (failure ? '<div class="model-card-note">' + escapeHtml(failure) + '</div>' : '')
      + '</div>' + fit + '<div class="mrow-actions">' + action + '</div></div>';
  }

  // The rows that stand in for the Pull row while a repo is listed: the separator, the versions (six, then
  // "Show all"; a downloading or failed row always shows), and the closing line. ui: { download, failure, showAll }.
  function buildHfItems(input, ui) {
    var listing = cleanListing(input, input && input.repo);
    if (!listing) return [];
    var opts = ui || {};
    var busy = Boolean(opts.download && opts.download.state === 'running');
    var state = {
      best: null, busy: busy,
      download: busy && sameRepo(opts.download.repo, listing.repo) ? opts.download : null,
      failure: opts.failure && sameRepo(opts.failure.repo, listing.repo) ? opts.failure : null,
    };
    var ordered = orderedVersions(listing);
    state.best = bestFitVersion(listing);
    var shown = ordered.filter(function (entry, index) {
      return opts.showAll === true || index < SHOWN_ROWS
        || (state.download && state.download.versionId === entry.id) || (state.failure && state.failure.versionId === entry.id);
    });
    var items = [{
      key: ':hf-sep',
      html: '<div class="mrow-sep mlib-hf-head" data-item="hf-sep">'
        + escapeHtml(jt('settings.models.library.hf.repoLine', '{repo} on Hugging Face · {count} versions', { repo: listing.repo, count: listing.versions.length }))
        + (listing.hasProjector ? escapeHtml(jt('settings.models.library.hf.visionEach', ' · the vision file comes with each')) : '')
        + ' · ' + link(jt('settings.models.library.hf.viaOllama', 'Pull through Ollama instead'), 'ollama') + '</div>',
    }];
    shown.forEach(function (entry) { items.push({ key: ':hf:' + entry.id, html: versionRow(entry, listing, state) }); });
    if (shown.length < ordered.length) {
      items.push({ key: ':hf-more', html: '<p class="mp-more mp-more--inlist" data-item="hf-more">'
        + link(jt('settings.models.library.hf.showAll', 'Show all {count} versions', { count: ordered.length }), 'show-all') + '</p>' });
    }
    items.push({ key: ':hf-foot', html: quietLine(jt('settings.models.library.hf.foot',
      'Sizes are worked out for a {context} context on this card and are estimates. Files go to Jenny’s models folder and run on llama-server.',
      { context: context(listing.referenceContext) }), 'mlib-hf-foot', 'hf-foot') });
    return items;
  }

  function localOnlyRow(text, repo) {
    return '<div class="mrow mrow--pull" data-item="pull"><div class="mrow-main"><div class="mrow-title"><span class="mrow-name" title="' + escapeHtml(text) + '">'
      + escapeHtml(repo) + '</span></div><div class="mrow-meta">' + escapeHtml(jt('models.library.runtime.localOnly', 'Local only is on, so Jenny downloads nothing.'))
      + '</div></div><div class="mrow-fit"></div><div class="mrow-actions"></div></div>';
  }

  function lookingCell() {
    return '<div class="mrow-fit">' + spinner({ size: 'sm', label: jt('settings.models.library.hf.looking', 'Reading the repo from Hugging Face') }) + '</div>';
  }

  // deps: { bridge() -> the llamaServer bridge, render(), announce(message), finished({ repo, modelTag }), host(),
  //   setTimeoutImpl, clearTimeoutImpl, setIntervalImpl, clearIntervalImpl }
  function createHfController(deps) {
    var d = deps || {};
    var setTimer = d.setTimeoutImpl || function (fn, ms) { return setTimeout(fn, ms); };
    var clearTimer = d.clearTimeoutImpl || function (id) { clearTimeout(id); };
    var setRepeat = d.setIntervalImpl || function (fn, ms) { return setInterval(fn, ms); };
    var clearRepeat = d.clearIntervalImpl || function (id) { clearInterval(id); };
    var render = typeof d.render === 'function' ? d.render : noop;
    var announce = typeof d.announce === 'function' ? d.announce : noop;
    var finished = typeof d.finished === 'function' ? d.finished : noop;
    var cache = new Map(); // repo -> its last listing, for the life of the view
    var current = ''; // the repo the search text names, '' when none
    var answer = { repo: '', reason: '', waiting: false }; // the lookup for `current` that has not brought a listing
    var timer = null;
    var token = 0;
    var poll = null;
    var checking = false;
    var disposed = false;
    var starting = false; // main has not answered startHfGgufDownload yet (it may be listing the repo first)
    var cancelWanted = false; // Cancel pressed while starting: sent once main has the job
    var viaOllama = ''; // "Pull through Ollama instead", until the text changes
    var showAll = '';
    var download = IDLE;
    var failure = null; // { repo, versionId, message }
    var heading = '';

    function call(method, payload) {
      var bridge = typeof d.bridge === 'function' ? d.bridge() : null;
      if (!bridge || typeof bridge[method] !== 'function') return Promise.resolve(null);
      return Promise.resolve().then(function () { return payload === undefined ? bridge[method]() : bridge[method](payload); })
        .catch(function () { return null; });
    }

    // Focus that sat on a control the repaint removed lands on its replacement, never stolen from elsewhere.
    function keepFocus(selector) {
      var host = typeof d.host === 'function' ? d.host() : null;
      var doc = host && host.ownerDocument;
      var active = doc && doc.activeElement;
      if (!doc || (active && active !== doc.body && doc.contains(active))) return;
      var next = host.querySelector(selector);
      if (!next) return;
      try { next.focus({ preventScroll: true }); } catch (_error) { next.focus(); }
    }

    // The search text changed: a new repo is asked for once typing stops; other text cancels the wait.
    function note(text) {
      var repo = parseHfAddress(String(text == null ? '' : text));
      if (repo === current) return;
      current = repo;
      viaOllama = '';
      showAll = '';
      token += 1;
      if (timer !== null) clearTimer(timer);
      timer = null;
      answer = { repo: repo, reason: '', waiting: Boolean(repo) && !cache.has(repo) };
      if (answer.waiting) timer = setTimer(function () { timer = null; ask(repo); }, LOOKUP_DELAY_MS);
    }

    function ask(repo) {
      var mine = ++token;
      call('listHfGgufRepo', { repo: repo }).then(function (result) {
        if (disposed || mine !== token || repo !== current) return; // the text moved on: a stale answer is dropped
        var listing = cleanListing(result, repo);
        if (listing) cache.set(repo, listing);
        answer = { repo: repo, reason: listing ? '' : (result && typeof result.reason === 'string' ? result.reason : 'unavailable'), waiting: false };
        render();
      });
    }

    function rows(pullText) {
      var text = String(pullText == null ? '' : pullText);
      note(text); // only text the Library offers to pull is ever looked up
      var repo = parseHfAddress(text);
      var pull = function (fitHtml) { return { key: ':pull', html: view.buildLibraryPullRow(text, fitHtml) }; };
      if (!repo || viaOllama === repo) return [pull()];
      var listing = cache.get(repo);
      if (listing) {
        heading = context(listing.referenceContext);
        return buildHfItems(listing, { download: download, failure: failure, showAll: showAll === repo });
      }
      if (answer.repo !== repo) return [pull()];
      if (answer.waiting) return [pull(lookingCell())];
      var shown = lookupView(answer.reason);
      if (shown.localOnly) return [{ key: ':pull', html: localOnlyRow(text, repo) }];
      return shown.line ? [pull(), { key: ':hf-note', html: quietLine(shown.line, 'mlib-hf-note', 'hf-note') }] : [pull()];
    }

    function startPolling() {
      if (poll === null && !disposed) poll = setRepeat(function () { void checkStatus(); }, POLL_MS);
    }

    function stopPolling() {
      if (poll !== null) clearRepeat(poll);
      poll = null;
    }

    function stopped(repo, versionId, message) {
      stopPolling();
      download = IDLE;
      failure = { repo: repo, versionId: versionId, message: message };
      announce(message);
      render();
      keepFocus('[data-hf-version="' + versionId + '"] [data-hf-action="download"]');
    }

    function apply(status) {
      if (starting) return; // main has no job for this start yet: an idle or older status says nothing about it
      var source = status && typeof status === 'object' ? status : {};
      var repo = typeof source.repo === 'string' ? parseHfAddress(source.repo) : '';
      var versionId = typeof source.versionId === 'string' && VERSION_ID.test(source.versionId) ? source.versionId : '';
      if (source.state === 'running' && repo && versionId) {
        var same = download.state === 'running' && download.versionId === versionId;
        var before = download;
        download = { state: 'running', repo: repo, versionId: versionId, receivedBytes: positive(source.receivedBytes),
          totalBytes: positive(source.totalBytes) || (same ? download.totalBytes : 0) };
        startPolling();
        // A tick that moved nothing (the checksum pass after the last byte) repaints nothing.
        if (!same || before.receivedBytes !== download.receivedBytes || before.totalBytes !== download.totalBytes) render();
        return;
      }
      var was = download;
      // A status from before this view (or after the end) has nothing to show.
      if (was.state !== 'running') { stopPolling(); return; }
      if (source.state === 'done') {
        stopPolling();
        download = IDLE;
        failure = null;
        var modelTag = typeof source.modelTag === 'string' && source.modelTag.length <= 200 ? source.modelTag : '';
        announce(jt('settings.models.library.hf.done', 'Downloaded {model}.', { model: modelTag || was.versionId }));
        render();
        finished({ repo: was.repo, modelTag: modelTag });
      } else if (source.state === 'failed' || source.state === 'cancelled') {
        stopped(was.repo, was.versionId, failureText(source.state === 'failed' ? source : {}));
      } else {
        stopPolling(); // idle: main no longer has the job
        download = IDLE;
        render();
      }
    }

    function checkStatus() {
      if (checking || disposed) return Promise.resolve();
      checking = true;
      return call('hfGgufDownloadStatus').then(function (status) {
        checking = false;
        if (!disposed) apply(status);
      });
    }

    function startDownload(versionId) {
      var repo = current;
      var listing = cache.get(repo);
      var entry = listing ? listing.versions.find(function (item) { return item.id === versionId; }) : null;
      if (!entry || download.state === 'running' || disposed) return;
      failure = null;
      download = { state: 'running', repo: repo, versionId: entry.id, receivedBytes: 0, totalBytes: entry.downloadBytes };
      announce(jt('settings.models.library.hf.starting', 'Downloading {model} from Hugging Face.', { model: entry.id }));
      render();
      keepFocus('[data-hf-action="cancel"]');
      starting = true;
      cancelWanted = false;
      call('startHfGgufDownload', { repo: repo, versionId: entry.id }).then(function (result) {
        starting = false;
        if (disposed) return;
        if (result && result.ok === true) {
          startPolling();
          if (cancelWanted) cancel();
          return;
        }
        if (result && result.reason === 'busy') { download = IDLE; void checkStatus().then(render); return; } // another one runs: show it
        stopped(repo, entry.id, failureText(result || {}));
      });
    }

    function cancel() {
      if (download.state !== 'running') return;
      if (starting) { cancelWanted = true; return; }
      cancelWanted = false;
      call('cancelHfGgufDownload').then(function () { if (!disposed) void checkStatus(); });
    }

    function handleClick(target) {
      var control = target && typeof target.closest === 'function' ? target.closest('[data-hf-action]') : null;
      if (!control || disposed) return false;
      var action = control.getAttribute('data-hf-action');
      if (action === 'ollama') { viaOllama = current; render(); }
      else if (action === 'show-all') { showAll = current; render(); }
      else if (action === 'download') startDownload(String(control.getAttribute('data-hf-version') || ''));
      else if (action === 'cancel') cancel();
      else return false;
      return true;
    }

    // Opening the Library: one status read, so a download already running shows (and is polled).
    void checkStatus();

    return {
      // The search text of this render; returns the view's stand-in for the Pull row (options.hfRows).
      rowsFor: function (query) { if (parseHfAddress(String(query == null ? '' : query)) !== current) note(''); heading = ''; return rows; },
      // The reference context the VRAM column is drawn for while a list shows, else ''.
      headingContext: function () { return heading; },
      // True while this text shows a version list (Enter then pulls nothing through Ollama).
      listed: function (text) { var repo = parseHfAddress(String(text == null ? '' : text)); return Boolean(repo) && viaOllama !== repo && cache.has(repo); },
      handleClick: handleClick,
      dispose: function () {
        disposed = true;
        if (timer !== null) clearTimer(timer);
        timer = null;
        stopPolling();
      },
    };
  }

  return {
    parseHfAddress: parseHfAddress,
    bestFitVersion: bestFitVersion,
    orderedVersions: orderedVersions,
    versionMeta: versionMeta,
    failureText: failureText,
    buildHfItems: buildHfItems,
    createHfController: createHfController,
  };
});
