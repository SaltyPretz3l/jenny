(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-subagent-monitor-model'),
      require('./renderer-subagent-monitor-view')
    );
    return;
  }
  root.rendererSubagentMonitorController = factory(
    root.rendererSubagentMonitorModel || {},
    root.rendererSubagentMonitorView || {}
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (modelUtils, viewUtils) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const REHOST_EVENT = 'subagent-monitor:rehost';
  const DEFAULT_PANEL_ID = 'artifactReviewPanel';
  const SESSION_PREFIX = 'session:'; // a monitor key for a helper with no delegation in the chat: its own session is the whole monitor

  // One monitor controller per chat pane (tree + child drill-in), hosted in the panel rail or IDE dock aside.
  function createSubagentMonitorController(options = {}) {
    const state = options.state || {};
    const documentRef = options.documentRef || (typeof document !== 'undefined' ? document : null);
    const windowRef = options.windowRef || documentRef?.defaultView || globalThis;
    // Split view: one monitor per pane; omitted reads the focused session and owns every trigger.
    const inspector = options.inspector || null;
    // `idSuffix` keeps a second pane's ids (its title's, the disclosures') unique.
    const idSuffix = String(options.idSuffix || '');
    if (inspector && idSuffix) {
      const titleId = 'subagentInspectorTitle' + idSuffix;
      if (!inspector.id) inspector.id = 'subagentInspector' + idSuffix;
      inspector.setAttribute('aria-labelledby', titleId);
    }
    const getMessages = typeof options.getMessages === 'function' ? options.getMessages : () => [];
    const readSessionId = typeof options.getSessionId === 'function'
      ? () => String(options.getSessionId() || '')
      : () => String(state.currentSessionId || '');
    const ownsTrigger = typeof options.ownsTrigger === 'function' ? options.ownsTrigger : () => true;
    const appendClientLog = typeof options.appendClientLog === 'function' ? options.appendClientLog : () => {};
    // Ensure builds the rail on first need and caches it.
    let ensuredRail = null;
    const resolveRail = (ensure = false) => {
      const known = options.rail || windowRef.rendererSubagentRailHost || ensuredRail;
      if (known || !ensure || typeof windowRef.rendererEnsureSubagentRail !== 'function') return known || null;
      ensuredRail = windowRef.rendererEnsureSubagentRail() || null;
      return ensuredRail;
    };
    let openKey = '';
    let openSessionId = '';
    let selectedKey = '';
    let manualSelection = false;
    let page = 'tree';
    let hosted = ''; // '' (closed) | 'panel' | 'dock' (the pane's own aside)
    let origin = null;
    let openSource = 'chat'; // where the page was opened from: 'runs' | 'chat' | 'session' (the panel's back control)
    let disposed = false;
    let elapsedTimer = null;
    let lastSignature = '';
    let cachedParts = null; let place = null; // place: { key, tab, running } of the helper detail being painted
    // Last model that had children; kept visible if a delegation's report never arrives.
    let lastModel = null;
    let lastAsideHtml = '';
    let lastDockStage = null;
    let hadResponseSelection = false;
    let offControls = null;
    const views = new Map(); // child key -> 'transcript' | 'diff' (Overview when absent)
    let session = null; // row 257 2C: the open helper's own session as a detail source, once its lazy module is there

    const announce = (message) => { const el = contentRoot()?.querySelector?.('[data-subagent-announce]'); if (el) el.textContent = message; };
    // A module the monitor loads on first need (like the controls); the pane repaints once it is there.
    function ensureLazy(src, ready) {
      if (ready() || !windowRef.scriptLoaderUtils?.ensureScript) return Promise.resolve(ready());
      return Promise.resolve(windowRef.scriptLoaderUtils.ensureScript({ src, isReady: ready, log: appendClientLog }))
        .then((ok) => { if (ok && !disposed && openKey) render({ force: true }); return ok === true; }, () => false);
    }
    // What an open monitor needs beyond the first paint: the tabs, Open as full chat (2F), Follow up (3D), its click and key routing and the helper
    // navigator with the list projection it reuses (2D). Each loads once; the pane repaints when one arrives.
    const LAZY = [['renderer/chat/renderer-subagent-monitor-tabs.js', 'rendererSubagentMonitorTabs'], ['renderer/chat/renderer-subagent-open-chat.js', 'rendererSubagentOpenChat'],
      ['renderer/chat/renderer-subagent-monitor-host.js', 'rendererSubagentMonitorHost'], ['renderer/chat/renderer-subagent-helpers-list.js', 'rendererSubagentHelpersList'],
      ['renderer/chat/renderer-subagent-helper-nav.js', 'rendererSubagentHelperNav'], ['renderer/chat/renderer-subagent-follow-up.js', 'rendererSubagentFollowUp'],
      ['renderer/chat/renderer-subagent-edits.js', 'rendererSubagentEdits'], ['renderer/chat/renderer-subagent-monitor-transcript.js', 'rendererSubagentMonitorTranscript']]; // row 257 Wave 4, C7
    const ensureExtras = () => Promise.all([...LAZY.map(([src, name]) => ensureLazy(src, () => Boolean(windowRef[name]))),
      Promise.resolve(windowRef.stylesheetLoaderUtils?.ensureGroup?.('helpers')).catch(() => false).then(() => true)]); // the navigator's lazy sheet
    const ensureSessionModule = () => (windowRef.jennyShell?.subagentControl?.listHelpers
      ? ensureLazy('renderer/chat/renderer-subagent-session-detail.js', () => Boolean(windowRef.rendererSubagentSessionDetail)) : Promise.resolve(false));

    const controls = () => windowRef.rendererSubagentControls || null;
    function subscribeControls() {
      const ctrl = controls();
      if (offControls || typeof ctrl?.onChange !== 'function') return;
      ctrl.bind?.({ windowRef, state });
      offControls = ctrl.onChange(() => { if (!disposed && openKey) render({ force: true }); });
    }
    function ensureControlsLoaded() {
      subscribeControls();
      if (controls() || !windowRef.jennyShell?.subagentControl) return;
      windowRef.scriptLoaderUtils?.ensureScript?.({
        src: 'renderer/chat/renderer-subagent-controls.js',
        isReady: () => Boolean(controls()),
        log: appendClientLog,
      })?.then?.((ok) => { if (ok && !disposed) { subscribeControls(); if (openKey) render({ force: true }); } }, () => {});
    }

    let background = null; // row 257 1E: Background (promote) state; since 2B the chat's background helpers list on the Helpers page only
    function syncBackground() {
      const create = windowRef.rendererSubagentBackgroundList?.createBackgroundList;
      if (typeof create !== 'function' && windowRef.jennyShell?.subagentControl?.promote) { // lazy, like the controls
        windowRef.scriptLoaderUtils?.ensureScript?.({ src: 'renderer/chat/renderer-subagent-background-list.js', isReady: () => Boolean(windowRef.rendererSubagentBackgroundList), log: appendClientLog })?.then?.((ok) => { if (ok && !disposed) syncBackground(); }, () => {});
      }
      background = background || (typeof create === 'function' ? create({ windowRef, documentRef, getSessionId: readSessionId }) : null);
    }

    function currentMessages() {
      return getMessages(readSessionId().trim()) || [];
    }

    function ownTriggers() { // a chat with no delegation data skips the document scan
      const scan = openKey || views.size || !modelUtils.hasDelegationData || currentMessages().some(modelUtils.hasDelegationData);
      return scan ? [...(documentRef?.querySelectorAll?.('[data-subagent-open]') || [])].filter(ownsTrigger) : [];
    }

    // The IDE dock moves the thread stage (and this aside) into #ideChatDock: no artifact panel there.
    function isDockStage() {
      return Boolean(inspector?.closest?.('#ideChatDock'));
    }

    // The artifact panel shows only in the Chat view.
    function chatViewActive() {
      const view = state.ui?.activeView;
      return view == null || view === 'chat';
    }

    function wantsPanel() {
      return !isDockStage() && chatViewActive() && Boolean(resolveRail());
    }

    // The host the inline cards control: the one in use, else the one an open would pick.
    function hostId() {
      const panel = hosted ? hosted === 'panel' : wantsPanel();
      return panel ? (resolveRail()?.PANEL_ID || DEFAULT_PANEL_ID) : (inspector?.id || 'subagentInspector');
    }

    function panelShell() {
      const panel = documentRef?.getElementById?.(resolveRail()?.PANEL_ID || DEFAULT_PANEL_ID);
      return panel?.querySelector?.('.subagent-monitor-shell') || null;
    }

    function contentRoot() {
      if (hosted === 'panel') return panelShell();
      return hosted === 'dock' ? inspector : null;
    }

    // The session source: built once the lazy module and the bridge are there; its list and detail reads start on attach.
    function sessionSource() {
      const mod = windowRef.rendererSubagentSessionDetail;
      if (!session && !disposed && mod?.createSessionSource && windowRef.jennyShell?.subagentControl) {
        session = mod.createSessionSource({
          windowRef, getSessionId: readSessionId, appendClientLog, wantsTranscript: () => page === 'detail' && views.get(selectedKey) === 'transcript', visible: () => !documentRef?.hidden && (hosted !== 'panel' || resolveRail()?.isShown?.() !== false),
          onChange: () => { if (!disposed && openKey) render(); },
          onListRefresh: (rows) => { followUp()?.invalidate(rows); edits()?.refresh(); },
          hasLive: (attemptId) => Boolean(controls()?.getLive?.(attemptId)),
          decorate: (child) => controls()?.overlayChild?.(child, readSessionId()) || child, // receipts and the notice, by the work id
        });
      }
      return session;
    }

    function viewModel(now = Date.now()) {
      if (openKey.startsWith(SESSION_PREFIX)) {
        const child = readSessionId().trim() === openSessionId ? sessionSource()?.childFor(openKey.slice(SESSION_PREFIX.length), now) : null;
        return child ? windowRef.rendererSubagentSessionDetail.monitorFromChild(child) : null;
      }
      const carry = lastModel && lastModel.key === openKey ? lastModel.children : undefined;
      const model = modelUtils.buildMonitorFromMessages?.(currentMessages(), openKey, selectedKey, now, carry) || null;
      const overlaid = model && controls()?.overlayModel ? controls().overlayModel(model, readSessionId().trim()) : model;
      return session ? session.overlay(overlaid, now) : overlaid; // a background helper is spoken for by its own session
    }

    // After a paint: attach the session source to a monitor that has a helper to read, and follow its selected helper.
    function syncSession(model = openKey ? viewModel() : null) {
      if (!model || !(openKey.startsWith(SESSION_PREFIX) || (nav && hosted === 'panel') || model.children.some((child) => child.status === 'background' || child.helperId))) return;
      const source = sessionSource();
      if (!source) { void ensureSessionModule(); return; }
      source.attach();
      source.sync(model);
    }

    function signature(model) {
      if (!model) return '';
      return JSON.stringify({ page, hosted, views: [...views], edits: edits()?.version(), card: approvalView(model.selected)?.parked_id, model: modelUtils.signatureState(model) });
    }

    // Cached markup; unchanged state returns the same strings so the rail skips writes.
    function compute(now) {
      let model = viewModel(now);
      if (model?.childCount) {
        lastModel = model;
      } else if (lastModel && lastModel.key === openKey && readSessionId().trim() === openSessionId
        && (lastModel.terminal || lastModel.detailsUnavailable)) {
        // Messages lost the children (live steps are not persisted), keep last model.
        model = lastModel;
      } else {
        return null;
      }
      if (!manualSelection && model.selectedKey) selectedKey = model.selectedKey;
      const shown = page === 'detail' ? model.selected : null; // what the next paint shows, for the reader's place
      place = shown ? { key: `${openSessionId}|${openKey}|${shown.key}`, tab: views.get(shown.key) || 'overview', running: !shown.terminal } : null;
      const navSignature = navigator()?.prepareFor(model) || '';
      const nextSignature = signature(model) + navSignature;
      if (cachedParts && nextSignature === lastSignature) return { model, parts: cachedParts, changed: false };
      lastSignature = nextSignature;
      cachedParts = viewUtils.renderMonitor?.(model, { page, idSuffix, views, promotions: background?.promotions, followUp: followUp(), edits: edits(), approvalCard }) || { header: '', body: '', footer: '' };
      if (navSignature) cachedParts = nav.apply(cachedParts);
      return { model, parts: cachedParts, changed: true };
    }

    function preserveLiveState(host, write) { // every paint, rail's and aside's: rows, focus, drafts and the reader's place survive
      const run = () => viewUtils.preserveLiveState(host, write);
      if (controls()?.keepPlace) controls().keepPlace(host, place, run); else run();
    }

    function paintAside(parts) {
      if (!inspector) return false;
      const html = `<div class="subagent-monitor-shell" data-subagent-page="${page}">${parts.header}${parts.body}${parts.footer}</div>`;
      inspector.hidden = false;
      inspector.setAttribute('aria-hidden', 'false');
      if (html === lastAsideHtml && inspector.firstElementChild) return false;
      lastAsideHtml = html;
      preserveLiveState(inspector, () => viewUtils.updateMarkup(inspector, html));
      return true;
    }

    function clearAside() {
      lastAsideHtml = '';
      if (!inspector) return;
      inspector.hidden = true;
      inspector.setAttribute('aria-hidden', 'true');
      inspector.replaceChildren();
    }

    function handleSelectionChange() {
      const selection = windowRef.getSelection?.();
      const selected = selection && !selection.isCollapsed && contentRoot()?.contains(selection.anchorNode);
      if (selected) hadResponseSelection = true;
      else if (hadResponseSelection) { hadResponseSelection = false; render({ force: true }); }
    }

    function render(renderOptions = {}) {
      if (disposed || !openKey || !hosted) return false;
      const selection = windowRef.getSelection?.();
      if (selection && !selection.isCollapsed && contentRoot()?.contains(selection.anchorNode)) hadResponseSelection = true;
      if (renderOptions.force) { lastSignature = ''; cachedParts = null; lastAsideHtml = ''; }
      const focused = nav?.captureFocus(contentRoot()) || '';
      const computed = compute(renderOptions.now);
      if (computed && nav?.leaveIfLost()) return false;
      if (!computed) {
        // The pane now shows another chat: the delegation is simply gone, not broken.
        const sessionChanged = readSessionId().trim() !== openSessionId;
        if (!sessionChanged) appendClientLog('WARN', 'subagent_monitor.details_unavailable', { sessionId: readSessionId().slice(0, 30) });
        close({ restoreFocus: !sessionChanged });
        return false;
      }
      if (computed.changed || renderOptions.force) {
        if (hosted === 'panel') { const rail = resolveRail(); rail?.setPage?.(page); rail?.repaint?.({ force: renderOptions.force === true }); } else paintAside(computed.parts);
      } else if (hosted === 'dock') {
        paintAside(computed.parts);
      }
      nav?.restoreFocus(contentRoot(), focused);
      nav?.sync();
      syncOriginExpanded(true);
      syncBackground();
      syncSession(computed.model);
      if (page === 'detail') edits()?.sync(computed.model);
      if (page === 'detail') followUp()?.sync(computed.model); // Follow up's preview, and its draft in the field
      scheduleElapsedTick();
      return computed.changed || renderOptions.force === true;
    }

    // Attaches to the panel rail or falls back to the in-stage aside.
    function attachHost() {
      const snapshot = { key: openKey, page, selectedKey, manualSelection, origin };
      hosted = '';
      if (!isDockStage()) resolveRail(true);
      if (wantsPanel()) {
        hosted = 'panel';
        const opened = resolveRail().open({ handle, sessionId: readSessionId().trim(), key: snapshot.key, page, origin: openSource });
        if (opened) return 'panel';
        // A refused open may have released this controller mid-way.
        openKey = snapshot.key; page = snapshot.page; selectedKey = snapshot.selectedKey;
        manualSelection = snapshot.manualSelection; origin = snapshot.origin;
      }
      hosted = inspector ? 'dock' : '';
      lastSignature = '';
      cachedParts = null;
      render({ force: true });
      return hosted;
    }

    function focusLanding() {
      const rootEl = contentRoot();
      if (!rootEl) return;
      const target = (page === 'detail' ? rootEl.querySelector?.('[data-subagent-back]') : rootEl.querySelector?.('[data-subagent-select][tabindex="0"]'))
        || rootEl.querySelector?.('[data-subagent-close]');
      target?.focus?.();
    }

    function open(key, trigger, openOptions = {}) {
      if (disposed) return false;
      const nextKey = String(key || '').trim();
      if (!nextKey) return false;
      const previousKey = openKey;
      openKey = nextKey;
      selectedKey = '';
      manualSelection = false;
      const model = viewModel();
      if (!model?.childCount) {
        appendClientLog('WARN', 'subagent_monitor.details_unavailable', { sessionId: readSessionId().slice(0, 30) });
        openKey = previousKey;
        return false;
      }
      openSessionId = readSessionId().trim();
      ensureControlsLoaded();
      ensureExtras();
      openSource = openOptions.origin || 'chat';
      selectedKey = model.selectedKey;
      // One child: straight to its drill-in. Several: the tree lands first.
      page = model.childCount === 1 ? 'detail' : 'tree';
      origin = trigger && typeof trigger.focus === 'function' ? trigger : null;
      lastSignature = '';
      cachedParts = null;
      if (hosted === 'dock') clearAside();
      return finishOpen();
    }

    // Both opens end here: host the monitor, then paint its extras and take focus.
    function finishOpen(focus = true) {
      attachHost();
      if (!openKey || !hosted) {
        resetState();
        return false;
      }
      syncOriginExpanded(true);
      syncBackground();
      syncSession();
      scheduleElapsedTick();
      if (focus) focusLanding();
      return true;
    }

    // Opens a helper that has no delegation in this chat's messages (a runtime-only helper), from its own session.
    async function openHelperSession(helperSessionId, openOptions = {}) {
      const id = String(helperSessionId || '').trim();
      const sessionId = readSessionId().trim();
      if (disposed || !id || !sessionId) return false;
      await ensureSessionModule();
      const detail = await sessionSource()?.load(id);
      if (!detail || disposed || readSessionId().trim() !== sessionId || openOptions.isCurrent?.() === false) { appendClientLog('WARN', 'subagent_monitor.session_unavailable', { sessionId: sessionId.slice(0, 30) }); return false; }
      openKey = SESSION_PREFIX + id; openSessionId = sessionId; selectedKey = openKey; manualSelection = false;
      if (openOptions.view) views.set(openKey, openOptions.view); // the merge card's Review edits: the Diff tab
      page = 'detail'; openSource = openOptions.origin || 'chat'; lastModel = null; lastSignature = ''; cachedParts = null;
      origin = openOptions.opener && typeof openOptions.opener.focus === 'function' ? openOptions.opener : null;
      ensureControlsLoaded();
      ensureExtras();
      if (hosted === 'dock') clearAside();
      return finishOpen(openOptions.keepFocus !== true);
    }

    function resetState() {
      openKey = ''; openSessionId = ''; selectedKey = ''; manualSelection = false;
      page = 'tree'; hosted = ''; lastSignature = ''; cachedParts = null; lastModel = null;
      views.clear(); session?.detach(); nav?.reset();
    }

    function close(closeOptions = {}) {
      const wasOpen = Boolean(openKey); const wasKey = openKey; const wasPanel = hosted === 'panel';
      const restoreFocus = closeOptions.restoreFocus !== false && origin !== null; const openedFrom = origin;
      resetState(); clearAside(); syncOriginExpanded(false); clearElapsedTick(); origin = null;
      if (wasPanel) resolveRail()?.close?.({ handle });
      if (restoreFocus) {
        const card = ownTriggers().find((trigger) => trigger.getAttribute('data-subagent-open') === wasKey) || openedFrom;
        const target = card?.isConnected ? card : documentRef?.querySelector?.('[data-chat-node="chatInput"], #chatInput');
        target?.focus?.();
      }
      return wasOpen || Boolean(inspector);
    }

    // Rail ended the record; reset without restoring focus.
    function released() {
      resetState(); clearAside(); syncOriginExpanded(false); clearElapsedTick(); origin = null;
    }

    // Stage moved between Chat and the IDE dock.
    function rehost() {
      if (disposed || !openKey || !hosted) return false;
      lastDockStage = isDockStage();
      if (!lastDockStage && !chatViewActive()) {
        // Stage left the dock while another view is up: close without switching to Chat.
        close({ restoreFocus: false });
        return true;
      }
      const wantPanel = wantsPanel();
      if ((hosted === 'panel') === wantPanel) return render({ force: true });
      if (hosted === 'panel') {
        const rail = resolveRail();
        hosted = '';
        rail?.close?.({ handle }); // an explicit close: the rail never releases this handle for it
      } else {
        clearAside();
      }
      attachHost();
      syncOriginExpanded(Boolean(openKey));
      return true;
    }

    function select(key, focusAfter = true) {
      const nextKey = String(key || '').trim();
      if (!nextKey || !openKey) return false;
      selectedKey = nextKey;
      manualSelection = true;
      page = 'detail';
      render({ force: true });
      if (focusAfter) contentRoot()?.querySelector?.('[data-subagent-back]')?.focus?.();
      return true;
    }

    // Back to the tree, at any width.
    function back() {
      if (!openKey || page !== 'detail') return false;
      page = 'tree';
      render({ force: true });
      contentRoot()?.querySelector?.(`[data-subagent-select="${cssEscape(selectedKey)}"]`)?.focus?.();
      return true;
    }

    function syncOriginExpanded(expanded) {
      const controls = hostId();
      if (origin?.setAttribute) origin.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      for (const trigger of ownTriggers()) {
        const matches = String(trigger.getAttribute('data-subagent-open') || '') === openKey;
        trigger.setAttribute('aria-expanded', expanded && matches ? 'true' : 'false');
        // The inline cards control the host that shows the monitor: the artifact panel in Chat, the pane's aside in the dock.
        if (trigger.getAttribute('aria-controls') !== controls) trigger.setAttribute('aria-controls', controls);
      }
    }

    function reconcile() {
      if (disposed) return false;
      const dockStage = isDockStage();
      if (openKey && lastDockStage !== null && lastDockStage !== dockStage) rehost();
      lastDockStage = dockStage;
      syncOriginExpanded(Boolean(openKey));
      const changed = openKey ? render() : false;
      scheduleElapsedTick();
      return changed;
    }

    // Clicks and keys on the monitor's own content (the panel rail forwards the panel's; the dock aside's arrive through the document
    // listeners). The page controls stay here; the navigator answers its own; the action clicks are the lazy host module's
    // (renderer-subagent-monitor-host.js), which sees the controller through `api`.
    let router = null;
    const api = {
      windowRef, documentRef, state, idSuffix, views, viewUtils, prefix: SESSION_PREFIX, log: appendClientLog, copyAnswer: viewUtils.copyAnswer, announce, select, back, close, render,
      isDisposed: () => disposed, root: () => contentRoot(), sessionId: () => readSessionId().trim(), model: () => viewModel(), messages: currentMessages, hosted: () => hosted, page: () => page,
      source: () => openSource, openKey: () => openKey, origin: () => origin, rail: resolveRail, controls, session: () => session, background: () => background,
      openSession: (id, opts) => openHelperSession(id, opts), followUp: () => followUp(), edits: () => edits(), // the host routes their clicks
      switchTo(key, childKey) { // a helper of another delegation of this chat: the same host, the same origin, no focus move
        const previous = { openKey, selectedKey, manualSelection, lastModel };
        [openKey, selectedKey, manualSelection, lastModel] = [key, childKey, true, null];
        const ok = Boolean(viewModel()?.childCount);
        if (ok) { page = 'detail'; lastSignature = ''; cachedParts = null; finishOpen(false); } else ({ openKey, selectedKey, manualSelection, lastModel } = previous);
        return ok;
      },
    };
    function routing() {
      let mod = windowRef.rendererSubagentMonitorHost; // the lazy script in the app; Node (the tests) resolves it by path
      if (!mod && !windowRef.scriptLoaderUtils && typeof require === 'function') { try { mod = require('./renderer-subagent-monitor-host'); } catch { mod = null; } }
      if (!router && mod) router = mod.createMonitorHost(api);
      return router;
    }
    // An action clicked before the routing module has loaded is held, not lost: replayed once the lazy modules are there, if its
    // control is still on screen for the same monitor; otherwise dropped (and logged).
    const ACTIONS = '[data-subagent-edits], [data-subagent-promote], [data-subagent-stop], [data-subagent-open-chat], [data-subagent-follow-up], [data-subagent-message-send], [data-subagent-jump-latest], [data-subagent-copy], [data-tool-detail-toggle], [data-subagent-show-view], [data-subagent-retry-read]';
    let heldEl = null;
    function holdClick(event) {
      const el = event.target?.closest?.(ACTIONS);
      if (!el) return;
      event.preventDefault();
      if (heldEl === el) return;
      heldEl = el;
      const key = openKey;
      void ensureExtras().then(() => {
        heldEl = null;
        if (!disposed && routing() && el.isConnected && openKey === key) routing().handleClick({ target: el, preventDefault() {} });
        else appendClientLog('INFO', 'subagent_monitor.click_dropped', {});
      });
    }
    function handleClick(event) {
      if (nav?.handleClick(event)) return;
      const control = event.target?.closest?.('[data-subagent-select], [data-subagent-close], [data-subagent-back]');
      if (!control) { if (routing()) routing().handleClick(event); else holdClick(event); return; }
      event.preventDefault();
      if (control.hasAttribute('data-subagent-select')) select(control.getAttribute('data-subagent-select'));
      else if (control.hasAttribute('data-subagent-close')) close();
      else back();
    }
    const handleViewChange = (event) => routing()?.handleViewChange(event);
    // Row 257 3D: the Follow up composer of a finished helper's detail (renderer-subagent-follow-up.js, lazy), one per pane over `api`.
    let followUpInstance = null;
    function followUp() {
      const mod = windowRef.rendererSubagentFollowUp;
      if (!followUpInstance && !disposed && mod) followUpInstance = mod.createFollowUp(api);
      return followUpInstance;
    }

    // Row 257 Wave 4: a writing helper's edits (renderer-subagent-edits.js) and the approval it waits on, both lazy.
    let editsInstance = null;
    function edits() {
      const mod = windowRef.rendererSubagentEdits;
      if (!editsInstance && !disposed && mod) editsInstance = mod.createHelperEdits(api);
      return editsInstance;
    }
    const approvalView = (child) => (child?.helperSessionId ? windowRef.rendererHelperApprovalCard?.cardOf(state, readSessionId(), child.helperSessionId) : null) || null;
    const approvalCard = (child) => { const view = approvalView(child); return view ? windowRef.rendererHelperApprovalCard.cardMarkup(view) : ''; };

    // Row 257 2D: the helper navigator beside an open helper detail (renderer-subagent-helper-nav.js, lazy, with the list projection it reuses).
    let nav = null;
    function navigator() {
      const mod = windowRef.rendererSubagentHelperNav;
      const list = windowRef.rendererSubagentHelpersList;
      if (!nav && !disposed && mod && list) nav = mod.createHelperNav({ ...api, projectHelpers: list.projectHelpers, finishedCap: list.FINISHED_CAP });
      return nav;
    }

    const isEditable = (target) => ['input', 'textarea', 'select'].includes(String(target?.tagName || '').toLowerCase()) || target?.isContentEditable === true;

    function handleKeydown(event) {
      if (!openKey) return;
      const rootEl = contentRoot();
      if (!rootEl) return;
      // In the panel the rail forwards only the panel's own keys.
      const inside = hosted === 'panel' || rootEl.contains?.(event.target);
      if (!inside) return;
      if (event.key === 'Escape') {
        if (event.isComposing) return;
        event.preventDefault();
        if (nav?.dismissOverlay()) return; // the overlay goes first
        if (openSource === 'runs' && hosted === 'panel' && typeof resolveRail()?.backToRuns === 'function') resolveRail().backToRuns(); else close();
        return;
      }
      if (nav?.handleKeydown(event)) return;
      if (controls()?.handleMonitorKeydown?.(event, { child: viewModel()?.selected, sessionId: readSessionId().trim(), rootEl, announce, rerender: () => render({ force: true }) })) return;
      if (event.ctrlKey || event.metaKey || isEditable(event.target)) return;
      // The view switch moves with its own arrows (inv-segmented-change), not "back".
      if (event.target?.closest?.('[data-subagent-view]')) return;
      // Backspace, ArrowLeft (with or without Alt) go back from the drill-in.
      const goBack = event.key === 'Backspace' || event.key === 'ArrowLeft';
      if (page === 'detail' && goBack) {
        event.preventDefault();
        back();
        return;
      }
      const item = event.target?.closest?.('[data-subagent-select]');
      if (!item || !rootEl.contains?.(item)) return;
      const items = [...rootEl.querySelectorAll('[data-subagent-select]')];
      const index = items.indexOf(item);
      const target = { ArrowDown: items[Math.min(items.length - 1, index + 1)], ArrowUp: items[Math.max(0, index - 1)], Home: items[0], End: items[items.length - 1] }[event.key];
      if (event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        select(item.getAttribute('data-subagent-select'));
        return;
      }
      if (target) {
        event.preventDefault();
        items.forEach((entry) => entry.setAttribute('tabindex', entry === target ? '0' : '-1'));
        target.focus();
      }
    }

    function handleDocumentClick(event) {
      const openTrigger = event.target?.closest?.('[data-subagent-open]');
      if (openTrigger && !ownsTrigger(openTrigger)) return;
      if (openTrigger) {
        event.preventDefault();
        open(openTrigger.getAttribute('data-subagent-open'), openTrigger);
        return;
      }
      if (hosted === 'dock' && inspector?.contains?.(event.target)) handleClick(event);
    }

    const handleDocumentKeydown = (event) => { if (hosted === 'dock') handleKeydown(event); };
    function handleDocumentInput(event) {
      if (!openKey || !contentRoot()?.contains?.(event.target)) return;
      if (!followUp()?.handleInput(event)) controls()?.handleMonitorInput?.(event, viewModel()?.selected);
    }

    function applyLiveElapsed(model) {
      const rootEl = contentRoot();
      if (!rootEl || !model) return;
      for (const node of rootEl.querySelectorAll?.('[data-subagent-live-elapsed]') || []) {
        const id = String(node.getAttribute('data-subagent-live-elapsed') || '');
        const ms = id === 'parent' ? model.elapsedMs : model.children.find((child) => `child:${child.key}` === id)?.elapsedMs;
        const text = modelUtils.formatElapsed?.(ms) || '';
        if (text && node.textContent !== text) node.textContent = text;
      }
    }

    function refreshElapsed() {
      elapsedTimer = null;
      if (disposed || documentRef?.hidden) return;
      const now = Date.now();
      let hasActive = false;
      for (const trigger of ownTriggers()) {
        const key = trigger.getAttribute('data-subagent-open');
        const model = modelUtils.buildMonitorFromMessages?.(currentMessages(), key, '', now);
        if (!model || model.terminal) continue;
        hasActive = true;
        trigger.querySelector?.('[data-subagent-elapsed]')?.replaceChildren?.(modelUtils.formatElapsed?.(model.elapsedMs) || '');
      }
      if (openKey) {
        const model = viewModel(now);
        applyLiveElapsed(model);
        if (model && !model.terminal) hasActive = true;
      }
      if (hasActive) scheduleElapsedTick();
    }

    function scheduleElapsedTick() {
      if (disposed || elapsedTimer || documentRef?.hidden) return;
      const hasActive = ownTriggers()
        .some((trigger) => {
          const key = trigger.getAttribute('data-subagent-open');
          return modelUtils.buildMonitorFromMessages?.(currentMessages(), key)?.terminal === false;
        }) || (Boolean(openKey) && lastModel?.key === openKey && lastModel.terminal === false); // a background helper the open monitor shows live
      if (hasActive) { ensureControlsLoaded(); elapsedTimer = windowRef.setTimeout(refreshElapsed, 1000); }
    }

    function clearElapsedTick() {
      if (elapsedTimer != null) windowRef.clearTimeout?.(elapsedTimer);
      elapsedTimer = null;
    }

    function handleVisibilityChange() {
      if (documentRef?.hidden) { clearElapsedTick(); nav?.release(); } // no observer while hidden
      else { scheduleElapsedTick(); nav?.sync(); }
      if (openKey) { syncSession(); if (!documentRef?.hidden) session?.poke(); } // no reads while hidden; catch up when shown
    }

    const cssEscape = (value) => (windowRef.CSS?.escape ? windowRef.CSS.escape(String(value || '')) : String(value || '').replace(/["\\]/g, '\\$&'));

    // What the panel rail sees of this controller.
    const handle = {
      preserveLiveState,
      updateMarkup: viewUtils.updateMarkup,
      isBoundTo: (record) => Boolean(openKey) && hosted === 'panel'
        && record?.key === openKey && record?.sessionId === readSessionId().trim(),
      panelMarkup: () => (openKey && hosted === 'panel' && !disposed ? (compute()?.parts || null) : null),
      handleClick,
      handleKeydown,
      dismissOverlay: () => nav?.dismissOverlay() === true, // Escape's first step (the rail asks before it leaves the page)
      wake: () => { if (openKey) { syncSession(); session?.poke(); } }, // the panel is shown again
      close: () => close(),
      released,
    };

    function bind() {
      if (!documentRef || disposed) return;
      documentRef.addEventListener('click', handleDocumentClick);
      documentRef.addEventListener('keydown', handleDocumentKeydown);
      documentRef.addEventListener('input', handleDocumentInput);
      documentRef.addEventListener('visibilitychange', handleVisibilityChange);
      documentRef.addEventListener('selectionchange', handleSelectionChange);
      documentRef.addEventListener('inv-segmented-change', handleViewChange);
      windowRef.addEventListener?.(REHOST_EVENT, rehost);
      subscribeControls();
      lastDockStage = isDockStage();
      reconcile();
    }

    function dispose() {
      if (disposed) return;
      close({ restoreFocus: false });
      disposed = true; session?.dispose(); nav?.dispose(); followUpInstance?.dispose(); editsInstance?.dispose();
      if (typeof offControls === 'function') { try { offControls(); } catch { /* ignore */ } offControls = null; }
      documentRef?.removeEventListener?.('click', handleDocumentClick);
      documentRef?.removeEventListener?.('keydown', handleDocumentKeydown);
      documentRef?.removeEventListener?.('input', handleDocumentInput);
      documentRef?.removeEventListener?.('visibilitychange', handleVisibilityChange);
      documentRef?.removeEventListener?.('selectionchange', handleSelectionChange);
      documentRef?.removeEventListener?.('inv-segmented-change', handleViewChange);
      windowRef.removeEventListener?.(REHOST_EVENT, rehost);
      clearElapsedTick();
    }

    // True while this pane's monitor is on screen for that chat, in the panel or the dock (the completion toast checks it).
    const isShowing = (sessionId) => Boolean(openKey) && Boolean(hosted) && !disposed && (hosted !== 'panel' || resolveRail()?.isShown?.() !== false) && openSessionId === String(sessionId || '').trim();

    return { REHOST_EVENT, bind, close, dispose, handle, isShowing, open, openHelperSession, reconcile, rehost, render, select, back };
  }

  return { REHOST_EVENT, createSubagentMonitorController };
});
