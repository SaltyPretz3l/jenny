/**
 * renderer/features/setup-scenes/scene-first-run-sheet.js
 *
 * The first-run sheet (row 191): "How Jenny works" and "Where replies come from" on one
 * step modal. Three variants: first (accept and choose), changed (the accept text changed),
 * reopened (choose again later). The three rows are separate modules that follow the route
 * contract in row 191's first-run sheet spec; this scene hosts them.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererSetupSceneFirstRunSheet = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var sceneUtils = (root && root.rendererSetupSceneUtils)
    || (typeof require === 'function' ? require('./scene-utils') : null);
  var actionButton = sceneUtils.resolveDependency('inventoryActionButton', '../../inventory/action-button');
  var inventoryBadge = sceneUtils.resolveDependency('inventoryBadge', '../../inventory/badge');
  var escapeHtml = sceneUtils.escapeHtml;
  var sandboxRowMod = sceneUtils.resolveDependency('rendererFirstRunSandboxRow', './first-run-sandbox-row');

  var ROUTE_ORDER = ['ollama', 'builtin', 'server'];
  var ROUTE_GLOBALS = {
    ollama: 'rendererFirstRunRouteOllama',
    builtin: 'rendererFirstRunRouteBuiltin',
    server: 'rendererFirstRunRouteServer',
  };
  var EMPTY_VIEW = { glyph: 'pending', badgeHtml: '', detailHtml: '', ready: false, startTarget: '', reason: '', unavailableReason: '' };

  function glyphHtml(tone) { return sceneUtils.firstRunGlyphHtml(tone, jt); }
  function pointsHtml() { return sceneUtils.firstRunPointsHtml(jt); }

  function cssAttr(value) {
    return String(value).replace(/["\\]/g, '\\$&');
  }

  function createScene(deps) {
    var d = deps || {};
    var variant = d.variant === 'changed' || d.variant === 'reopened' ? d.variant : 'first';
    var appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : function () {};
    var saveAcceptance = typeof d.saveAcceptance === 'function' ? d.saveAcceptance : function () { return Promise.resolve(); };
    var finish = typeof d.finish === 'function' ? d.finish : function () { return Promise.resolve(); };
    var closeModal = typeof d.closeModal === 'function' ? d.closeModal : function () {};
    var routeFactories = d.routeFactories && typeof d.routeFactories === 'object' ? d.routeFactories : null;

    var rootEl = null;
    var disposed = false;
    var mounting = false;
    var routes = {};
    var picked = '';
    var acceptSaved = false;
    var memoryEnabled = sceneUtils.resolveInitialMemoryEnabled(d);
    var memorySaved = variant !== 'first';
    var memoryPicked = false;
    var committedRoute = '';
    var lastDrawn = null; // drawnSignature() of the last render
    var pointerHeld = false;
    var redrawAfterPointer = false;
    var inFlight = false;
    var failure = null;
    var unbind = [];
    var sandboxRow = sandboxRowMod && typeof sandboxRowMod.createSandboxRow === 'function'
      ? sandboxRowMod.createSandboxRow({ bridge: d.commandSandbox, variant: variant, onChange: function () { if (!disposed && rootEl && !pointerHeld) render(); else if (pointerHeld) redrawAfterPointer = true; } }) : null;

    function logRouteProblem(event, id, extra) {
      appendClientLog('WARN', event, Object.assign({ route: id }, extra || {}));
    }

    function isLocalOnly() {
      var shell = d.shellState || {};
      var mode = (shell.offline && shell.offline.mode) || (shell.offlineIntelligence && shell.offlineIntelligence.mode);
      return mode === 'local_only';
    }

    // Jenny's own engine (the sidecar), read from the shell's backend status the way Chat reads it.
    function defaultEngineState() {
      var backend = d.shellState && d.shellState.backend;
      if (!backend || typeof backend !== 'object') return 'running';
      var mod = (root && root.jennyModelLoadFailure)
        || (typeof require === 'function' ? require('../../shared/model-load-failure') : null);
      var phase = mod && typeof mod.resolveBackendRuntimePhase === 'function'
        ? mod.resolveBackendRuntimePhase(backend)
        : String(backend.phase || '').trim().toLowerCase();
      if (phase === 'ready') return 'running';
      return phase === 'failed' ? 'failed' : 'starting';
    }

    function readEngine() {
      var state = typeof d.getEngineState === 'function' ? d.getEngineState() : defaultEngineState();
      return state === 'starting' || state === 'failed' ? state : 'running';
    }

    function createRoutes() {
      ROUTE_ORDER.forEach(function (id) {
        var sceneDeps = Object.assign({}, d, {
          onChange: function onChange() { onRouteChange(id); },
          isLocalOnly: isLocalOnly,
          escapeHtml: escapeHtml,
        });
        var factory = routeFactories && routeFactories[id];
        if (typeof factory !== 'function') {
          var mod = root && root[ROUTE_GLOBALS[id]];
          factory = mod && mod.createRoute;
        }
        if (typeof factory !== 'function') {
          logRouteProblem('setup.first_run_route_missing', id);
          return;
        }
        try {
          routes[id] = factory(sceneDeps);
        } catch (error) {
          logRouteProblem('setup.first_run_route_missing', id, { message: error && error.message ? error.message : String(error) });
        }
      });
    }

    function routeIds() {
      return ROUTE_ORDER.filter(function (id) { return Boolean(routes[id]); });
    }

    function safeCall(id, name, fallback) {
      try {
        var route = routes[id];
        var result = route[name]();
        return result === undefined ? fallback : result;
      } catch (error) {
        logRouteProblem('setup.first_run_route_failed', id, { call: name });
        return fallback;
      }
    }

    function readViews() {
      var views = {};
      routeIds().forEach(function (id) {
        var view = safeCall(id, 'view', EMPTY_VIEW);
        views[id] = Object.assign({}, EMPTY_VIEW, view || {}, { presence: safeCall(id, 'presence', 'unknown') });
      });
      return views;
    }

    function openable(id, views, engine) {
      return engine !== 'failed' && Boolean(views[id]) && views[id].presence !== 'unavailable';
    }

    function chooseOpenId(views, engine) {
      var ids = routeIds().filter(function (id) { return openable(id, views, engine); });
      if (!ids.length) return '';
      if (picked && ids.indexOf(picked) !== -1) return picked;
      if (d.openRoute && ids.indexOf(d.openRoute) !== -1) return d.openRoute;
      var readyIds = ids.filter(function (id) { return views[id].presence === 'ready'; });
      if (readyIds.length > 1) {
        readyIds.sort(function (a, b) {
          var scoreA = Number(views[a] && views[a].topScore) || 0;
          var scoreB = Number(views[b] && views[b].topScore) || 0;
          if (scoreB !== scoreA) return scoreB - scoreA;
          return ids.indexOf(a) - ids.indexOf(b);
        });
      }
      if (readyIds[0]) return readyIds[0];
      var ollama = views.ollama && ids.indexOf('ollama') !== -1 ? views.ollama.presence : '';
      if (ollama === 'present' || ollama === 'unknown') return 'ollama';
      if (ids.indexOf('builtin') !== -1 && !isLocalOnly()) return 'builtin';
      return ids.indexOf('ollama') !== -1 ? 'ollama' : ids[0];
    }

    function rowHtml(id, views, engine, openId) {
      var route = routes[id];
      var view = views[id];
      var unavailable = view.presence === 'unavailable';
      var quiet = engine === 'failed' || unavailable;
      var isOpen = id === openId;
      var tone = quiet ? 'muted'
        : view.glyph === 'success' || view.glyph === 'warning' ? view.glyph
          : isOpen ? 'pending' : 'muted';
      var description = unavailable ? view.unavailableReason : safeCall(id, 'description', '');
      var badge = engine === 'failed' ? ''
        : unavailable ? inventoryBadge({ tone: 'muted', size: 'sm', text: jt('setup.firstRun.notAvailable', 'Not available') })
          : view.badgeHtml;
      var detail = isOpen && !quiet && view.detailHtml
        ? '<div class="first-run-route-detail">' + view.detailHtml + '</div>' : '';
      return '<li class="setup-hub-row" data-route="' + id + '" role="radio" aria-checked="' + (isOpen && !quiet) + '"'
        + (quiet ? ' aria-disabled="true"' : '') + ' tabindex="' + (isOpen && !quiet ? 0 : -1) + '">'
        + glyphHtml(tone)
        + '<div class="setup-hub-row-copy"><div class="setup-hub-row-title">' + escapeHtml(safeCall(id, 'title', '')) + '</div>'
        + '<p class="setup-hub-row-description">' + escapeHtml(description) + '</p></div>'
        + '<div class="setup-hub-row-actions">' + (badge || '') + '</div>' + detail + '</li>';
    }

    function engineProblemHtml() {
      return sceneUtils.firstRunEngineProblemHtml(variant, jt, actionButton);
    }

    function routesHtml(views, engine, openId) {
      return (engine === 'failed' ? engineProblemHtml() : '')
        + '<ul class="first-run-routes setup-hub-list" role="radiogroup" aria-label="'
        + escapeHtml(jt('setup.firstRun.routesTitle', 'Where replies come from')) + '">'
        + routeIds().map(function (id) { return rowHtml(id, views, engine, openId); }).join('') + '</ul>';
    }

    function reasonText(engine, openView) {
      if (engine === 'failed') return jt('setup.firstRun.engineFailedReason', 'Start chatting turns on once Jenny\'s engine is running.');
      if (engine === 'starting') return jt('setup.firstRun.engineStarting', 'Waiting for Jenny\'s engine to finish starting.');
      if (openView && openView.ready) return jt('setup.firstRun.startsWith', 'Starts a chat with {model}.', { model: openView.startTarget });
      return openView ? String(openView.reason || '') : '';
    }

    function problemLineHtml() {
      return '<p class="first-run-reason first-run-reason--problem" role="alert">'
        + escapeHtml(jt('setup.firstRun.saveFailed', 'Could not save your answer. Try again.')) + '</p>';
    }

    function footerLeadHtml(engine, openView) {
      var line = failure
        ? problemLineHtml()
        : '<p class="first-run-reason" aria-live="polite">' + escapeHtml(reasonText(engine, openView)) + '</p>';
      return line + '<span class="first-run-foot-note">'
        + escapeHtml(jt('setup.firstRun.cloudLine', 'Cloud providers are optional and can be added later in Settings.')) + '</span>';
    }

    function label(button, text) {
      return failure && failure.button === button ? jt('common.retry', 'Retry') : text;
    }

    function buildModal(engine, views, openId) {
      var openView = openId ? views[openId] : null;
      var canStart = engine === 'running' && Boolean(openView && openView.ready) && !inFlight;
      var common = { id: 'firstRunSheet', footerLeadHtml: '' };
      if (variant === 'changed') {
        return Object.assign(common, {
          className: 'first-run-sheet first-run-sheet--single',
          title: jt('setup.firstRun.changedTitle', 'How Jenny works has changed'),
          bodyHtml: '<p class="first-run-changed-note">'
            + escapeHtml(jt('setup.firstRun.changedNote', 'This text has changed since you accepted it. Your chats, models and settings are untouched.')) + '</p>'
            + pointsHtml(),
          footerLeadHtml: failure ? problemLineHtml() : '',
          actions: [{ id: 'acceptChanged', label: label('acceptChanged', jt('setup.firstRun.acceptChanged', 'Accept and continue')), variant: 'primary', disabled: inFlight }],
        });
      }
      var lead = footerLeadHtml(engine, openView);
      if (variant === 'reopened') {
        return Object.assign(common, {
          className: 'first-run-sheet first-run-sheet--single',
          title: jt('setup.firstRun.reopenedTitle', 'Choose where replies come from'),
          bodyHtml: routesHtml(views, engine, openId),
          footerLeadHtml: lead,
          actions: [
            { id: 'close', label: jt('setup.firstRun.close', 'Close'), variant: 'secondary', disabled: inFlight },
            { id: 'startChatting', label: label('startChatting', jt('setup.firstRun.startChatting', 'Start chatting')), variant: 'primary', disabled: !canStart },
          ],
        });
      }
      var memoryHtml = typeof sceneUtils.firstRunMemoryDisclosureHtml === 'function'
        ? sceneUtils.firstRunMemoryDisclosureHtml({ jt: jt, memoryEnabled: memoryEnabled, hasReview: typeof d.openMemory === 'function', actionButton: actionButton })
        : '';
      return Object.assign(common, {
        className: 'first-run-sheet',
        eyebrow: jt('setup.firstRun.eyebrow', 'Jenny'),
        title: jt('setup.firstRun.title', 'Welcome to Jenny'),
        bodyHtml: '<div class="first-run-columns"><div><h3 class="first-run-section-title">'
          + escapeHtml(jt('setup.firstRun.howTitle', 'How Jenny works')) + '</h3>' + pointsHtml() + '</div>'
          + '<div class="first-run-routes-column"><h3 class="first-run-section-title">' + escapeHtml(jt('setup.firstRun.routesTitle', 'Where replies come from')) + '</h3>'
          // After the routes, where focus starts, so Tab reaches these before the footer; the grid shows them on the left.
          + routesHtml(views, engine, openId) + '</div><div>' + memoryHtml + (sandboxRow ? sandboxRow.html() : '') + '</div></div>',
        footerLeadHtml: lead,
        actions: [
          { id: 'acceptLater', label: label('acceptLater', jt('setup.firstRun.acceptLater', 'Accept, set up later')), variant: 'secondary', disabled: inFlight },
          { id: 'acceptStart', label: label('acceptStart', jt('setup.firstRun.acceptStart', 'Accept and start chatting')), variant: 'primary', disabled: !canStart },
        ],
      });
    }

    // A re-render replaces every control; return focus (and the caret) to the same one.
    function captureFocus() {
      var doc = rootEl.ownerDocument;
      var active = doc && doc.activeElement;
      if (!active || active === doc.body || !rootEl.contains(active)) return null;
      var selector = '';
      var scope = active.closest ? active.closest('[data-route]') : null;
      var prefix = scope ? 'li[data-route="' + cssAttr(scope.getAttribute('data-route')) + '"] ' : '';
      if (active.id) selector = '[id="' + cssAttr(active.id) + '"]';
      else if (active.hasAttribute('data-step-modal-action')) selector = '[data-step-modal-action="' + cssAttr(active.getAttribute('data-step-modal-action')) + '"]';
      else if (active.hasAttribute('data-action')) {
        selector = prefix + '[data-action="' + cssAttr(active.getAttribute('data-action')) + '"]'
          + (active.tagName === 'INPUT' && active.hasAttribute('value') ? '[value="' + cssAttr(active.getAttribute('value')) + '"]' : '');
      } else if (active.tagName === 'INPUT' && active.name) {
        // A model radio (radio-group markup carries no id): found again by its name and value.
        selector = prefix + 'input[name="' + cssAttr(active.name) + '"]'
          + (active.hasAttribute('value') ? '[value="' + cssAttr(active.getAttribute('value')) + '"]' : '');
      } else if (active === scope) selector = 'li[data-route="' + cssAttr(active.getAttribute('data-route')) + '"]';
      if (!selector) return null;
      var range = null;
      try {
        if (typeof active.selectionStart === 'number') range = [active.selectionStart, active.selectionEnd];
      } catch (_error) { range = null; }
      return { selector: selector, range: range };
    }

    function focusSelector(selector, range) {
      var el = rootEl && selector ? rootEl.querySelector(selector) : null;
      if (!el || typeof el.focus !== 'function' || el.disabled) return;
      try { el.focus({ preventScroll: true }); } catch (_error) { el.focus(); }
      try { if (range && typeof el.setSelectionRange === 'function') el.setSelectionRange(range[0], range[1]); } catch (_error) { /* not a text field */ }
    }

    function render() {
      if (!rootEl || disposed) return;
      var focus = captureFocus();
      var body = rootEl.querySelector('.inv-step-modal-body');
      var scrollTop = body ? body.scrollTop : 0;
      var engine = variant === 'changed' ? 'running' : readEngine();
      var views = variant === 'changed' ? {} : readViews();
      var openId = variant === 'changed' ? '' : chooseOpenId(views, engine);
      lastDrawn = drawnSignature(engine, views, openId);
      rootEl.innerHTML = sceneUtils.renderStepModalHtml(buildModal(engine, views, openId));
      var nextBody = rootEl.querySelector('.inv-step-modal-body');
      if (nextBody && scrollTop) nextBody.scrollTop = scrollTop;
      if (focus) focusSelector(focus.selector, focus.range);
    }

    function currentOpen() {
      var engine = readEngine();
      var views = readViews();
      return { engine: engine, views: views, id: chooseOpenId(views, engine) };
    }

    // What a closed row shows (its glyph, badge and footer facts) plus which row is open: a change in a closed
    // row that alters none of it (a download tick under someone typing in another row) skips the redraw.
    function drawnSignature(engine, views, openId) {
      var rows = {};
      Object.keys(views).forEach(function (id) {
        var v = views[id];
        rows[id] = id === openId ? null : JSON.stringify([v.glyph, v.badgeHtml, v.ready, v.startTarget, v.reason, v.unavailableReason, v.presence]);
      });
      return { engine: engine, openId: openId, rows: rows };
    }

    function onRouteChange(id) {
      if (disposed || !rootEl) return;
      committedRoute = '';
      if (mounting) return;
      if (pointerHeld) { redrawAfterPointer = true; return; }
      if (lastDrawn && variant !== 'changed' && id && id !== lastDrawn.openId) {
        var now = currentOpen();
        var next = drawnSignature(now.engine, now.views, now.id);
        if (next.engine === lastDrawn.engine && next.openId === lastDrawn.openId && next.rows[id] === lastDrawn.rows[id]) return;
      }
      render();
    }

    // The owner changed a choice: what was saved no longer matches, and an old save problem is stale.
    // Returns true when a problem line was showing, so the caller redraws it away.
    function ownerChanged() {
      var hadFailure = Boolean(failure);
      committedRoute = '';
      failure = null;
      return hadFailure;
    }

    function openRow(id, focus) {
      if (inFlight) return;
      var now = currentOpen();
      if (!openable(id, now.views, now.engine)) return;
      if (picked !== id) ownerChanged();
      picked = id;
      render();
      if (focus) focusSelector('li[data-route="' + id + '"]');
    }

    function moveFrom(id, key) {
      var now = currentOpen();
      var ids = routeIds().filter(function (rid) { return openable(rid, now.views, now.engine); });
      if (!ids.length) return;
      var at = ids.indexOf(id);
      var next = key === 'Home' ? ids[0] : key === 'End' ? ids[ids.length - 1]
        : key === 'ArrowDown' ? ids[Math.min(ids.length - 1, at + 1)] : ids[Math.max(0, at - 1)];
      if (at === -1) next = ids[0];
      openRow(next, true);
    }

    async function runStep(step, openId) {
      if (step === 'acceptance') {
        if (acceptSaved) return;
        await saveAcceptance();
        acceptSaved = true;
      } else if (step === 'memory') {
        if (memorySaved) return;
        await sceneUtils.persistFirstRunMemoryPreference(d, memoryEnabled);
        memorySaved = true;
      } else if (step === 'route') {
        if (committedRoute === openId) return;
        var now = currentOpen();
        if (!openId || !routes[openId] || !now.views[openId] || now.views[openId].ready !== true) throw new Error('no ready route');
        await routes[openId].commit();
        committedRoute = openId;
      } else {
        await finish({ started: step === 'finishStarted' });
        if (sandboxRow) sandboxRow.commit(); // last: it restarts the engine, and setup is saved as done only while the engine answers
      }
    }

    async function press(button, steps) {
      if (inFlight || !rootEl) return;
      var openId = currentOpen().id;
      inFlight = true;
      failure = null;
      render();
      var failedStep = '';
      try {
        for (var i = 0; i < steps.length; i += 1) {
          failedStep = steps[i].indexOf('finish') === 0 ? 'finish' : steps[i];
          await runStep(steps[i], openId);
        }
      } catch (_error) {
        appendClientLog('WARN', 'setup.first_run_save_failed', { step: failedStep });
        inFlight = false;
        if (disposed) return;
        failure = { button: button };
        render();
        focusSelector('[data-step-modal-action="' + button + '"]');
        return;
      }
      inFlight = false;
      render();
    }

    var FOOTER_ACTIONS = {
      acceptStart: function () { return press('acceptStart', ['acceptance', 'memory', 'route', 'finishStarted']); },
      acceptLater: function () { return press('acceptLater', ['acceptance', 'memory', 'finishLater']); },
      acceptChanged: function () { return press('acceptChanged', ['acceptance', 'finishLater']); },
      startChatting: function () { return press('startChatting', ['route', 'finishStarted']); },
      close: function () { return closeModal(); },
    };

    var ENGINE_ACTIONS = {
      engineRetry: function () { if (typeof d.onEngineRetry === 'function') return d.onEngineRetry(); },
      engineCopy: function () { if (typeof d.copyDetails === 'function') return d.copyDetails(); },
      engineDiagnostics: function () { if (typeof d.openDiagnostics === 'function') return d.openDiagnostics(); },
      reviewMemory: async function () {
        // The sheet closes for the Memory page, so a choice made here is saved first.
        if (memoryPicked && !memorySaved) await runStep('memory');
        if (typeof d.openMemory === 'function') return d.openMemory();
      },
    };

    function reportAsync(result, event, id, extra) {
      if (result && typeof result.then === 'function') {
        result.then(null, function () { logRouteProblem(event, id, extra); });
      }
    }

    function routeOf(el) {
      var row = el && el.closest ? el.closest('[data-route]') : null;
      var id = row ? row.getAttribute('data-route') : '';
      return id && routes[id] ? { id: id, route: routes[id] } : null;
    }

    function onClick(event) {
      var target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      var footer = target.closest('[data-step-modal-action]');
      if (footer) {
        var run = FOOTER_ACTIONS[footer.getAttribute('data-step-modal-action')];
        if (!run || footer.disabled) return;
        event.preventDefault();
        reportAsync(run(), 'setup.first_run_action_failed', 'sheet');
        return;
      }
      var detail = target.closest('.first-run-route-detail');
      if (detail) {
        var control = target.closest('[data-action]');
        var owner = routeOf(detail);
        if (!control || !owner || !detail.contains(control) || control.disabled) return;
        var staleProblem = ownerChanged();
        picked = owner.id; // using a row chooses it: a later check of another row must not close it
        try {
          var handled = owner.route.handleAction(control.getAttribute('data-action'), control, event);
          if (handled === true && !/^(INPUT|LABEL|SELECT|TEXTAREA)$/.test(control.tagName)) event.preventDefault();
          reportAsync(handled, 'setup.first_run_route_failed', owner.id, { call: 'handleAction' });
        } catch (_error) {
          logRouteProblem('setup.first_run_route_failed', owner.id, { call: 'handleAction' });
        }
        if (staleProblem) render();
        return;
      }
      var sandboxEl = sandboxRow && target.closest('[data-inv-toggle="firstRunCommandSandbox"]');
      if (sandboxEl) { event.preventDefault(); sandboxRow.toggle(); return; }
      var engineControl = target.closest('[data-action]');
      var engineRun = engineControl && ENGINE_ACTIONS[engineControl.getAttribute('data-action')];
      if (engineRun) {
        event.preventDefault();
        reportAsync(engineRun(), 'setup.first_run_action_failed', 'engine');
        return;
      }
      var row = target.closest('li[data-route]');
      if (row) openRow(row.getAttribute('data-route'), true);
    }

    function onInput(event) {
      if (event.target && event.target.id === 'firstRunMemoryToggle') {
        memoryEnabled = Boolean(event.target.checked);
        memorySaved = false;
        memoryPicked = true;
        if (ownerChanged()) render();
        return;
      }
      var detail = event.target && typeof event.target.closest === 'function' ? event.target.closest('.first-run-route-detail') : null;
      var owner = detail && routeOf(detail);
      if (!owner) return;
      var staleProblem = ownerChanged();
      picked = owner.id;
      try {
        reportAsync(owner.route.handleInput(event), 'setup.first_run_route_failed', owner.id, { call: 'handleInput' });
      } catch (_error) {
        logRouteProblem('setup.first_run_route_failed', owner.id, { call: 'handleInput' });
      }
      if (staleProblem) render();
    }

    function onKeydown(event) {
      var row = event.target && event.target.matches && event.target.matches('li[data-route]') ? event.target : null;
      if (!row || event.defaultPrevented) return;
      var id = row.getAttribute('data-route');
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        moveFrom(id, event.key);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openRow(id, true);
      }
    }

    function listen(type, handler) {
      rootEl.addEventListener(type, handler);
      var target = rootEl;
      unbind.push(function () { target.removeEventListener(type, handler); });
    }

    return {
      mount: function mount(rootElement) {
        rootEl = rootElement;
        disposed = false;
        if (variant !== 'changed') {
          if (sandboxRow) sandboxRow.mount();
          createRoutes();
          mounting = true;
          routeIds().forEach(function (id) {
            try { routes[id].mount(); } catch (_error) { logRouteProblem('setup.first_run_route_failed', id, { call: 'mount' }); }
          });
          mounting = false;
        }
        render();
        listen('click', onClick);
        listen('input', onInput);
        listen('change', onInput);
        listen('keydown', onKeydown);
        // A download tick redraws the sheet; held off while a button is pressed, so its click still lands.
        listen('pointerdown', function () { pointerHeld = true; });
        var release = function () {
          if (!pointerHeld) return;
          pointerHeld = false;
          if (!redrawAfterPointer) return;
          redrawAfterPointer = false;
          // After the click has been handled (it fires after pointerup), not before.
          Promise.resolve().then(function () { if (!disposed) render(); });
        };
        var doc = rootEl.ownerDocument;
        if (doc) {
          doc.addEventListener('pointerup', release, true);
          doc.addEventListener('pointercancel', release, true);
          unbind.push(function () { doc.removeEventListener('pointerup', release, true); doc.removeEventListener('pointercancel', release, true); });
        }
        if (variant !== 'changed') focusSelector('li[data-route][tabindex="0"]');
      },
      // The controller calls this when backend status changes.
      // A backend status change: rows that read engine facts once may read them again, then redraw.
      refresh: function refresh() {
        routeIds().forEach(function (id) {
          if (typeof routes[id].refresh !== 'function') return;
          try { routes[id].refresh(); } catch (_error) { logRouteProblem('setup.first_run_route_failed', id, { call: 'refresh' }); }
        });
        render();
      },
      dispose: function dispose() {
        disposed = true;
        if (sandboxRow) sandboxRow.dispose();
        unbind.splice(0).forEach(function (off) { off(); });
        routeIds().forEach(function (id) {
          try { routes[id].dispose(); } catch (_error) { logRouteProblem('setup.first_run_route_failed', id, { call: 'dispose' }); }
        });
        routes = {};
        rootEl = null;
      },
    };
  }

  return { createScene: createScene };
});
