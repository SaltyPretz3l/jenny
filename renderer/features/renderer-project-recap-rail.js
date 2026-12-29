/**
 * renderer/features/renderer-project-recap-rail.js
 *
 * Controller for the personal project Recap rail (row 280, `project_recap` mode
 * of #artifactReviewPanel). Lazily loaded on first open; never runs background
 * work and never writes recap text to disk or localStorage.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-project-recap-rail-render'),
      require('./renderer-task-rail-render'),
      require('../inventory/action-button'),
      require('../../shared/string-utils'),
    );
    return;
  }
  root.rendererProjectRecapRail = factory(
    root.rendererProjectRecapRailRender,
    root.rendererTaskRailRender,
    root.inventoryActionButton,
    root.stringUtils,
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (renderModule, taskRenderModule, actionButtonModule, stringUtilsModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback
    || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const GENERAL_PROJECT_ID = 'project_general';
  // Why a summary did not come, where the reader can do something about it.
  const SAID_REASONS = new Set(['all_chats_locked', 'no_model_loaded', 'force_local_blocked', 'chat_busy',
    'team_model_active', 'preempted', 'context_too_small']);
  function noop() {}

  const newProjectState = () => ({
    facts: null,
    loading: false,
    loaded: false,
    error: false,
    fetchSeq: 0,
    summaryState: 'idle', // 'idle' | 'writing' | 'done' | 'error'
    summary: null,
    summaryError: '',
    summaryRequestId: '',
    snagsOpen: false,
  });

  function createProjectRecapRail(deps) {
    const d = deps || {};
    const state = d.state;
    if (!state || typeof state !== 'object') throw new Error('renderer-project-recap-rail: state dep is required');
    const windowRef = d.windowRef || globalRef.window || globalRef;
    const rr = renderModule || globalRef.rendererProjectRecapRailRender || {};
    const taskRender = taskRenderModule || globalRef.rendererTaskRailRender || {};
    const actionButton = actionButtonModule || globalRef.inventoryActionButton;
    const strUtils = stringUtilsModule || globalRef.stringUtils || {};
    const escapeHtml = typeof d.escapeHtml === 'function' ? d.escapeHtml : strUtils.escapeHtml;
    const setSanitizedHtml = typeof d.setSanitizedHtml === 'function' ? d.setSanitizedHtml : strUtils.setSanitizedHtml;
    const panelEl = d.dom?.artifactReviewPanel || null;
    const openArtifactRail = typeof d.openArtifactRail === 'function' ? d.openArtifactRail : noop;
    const renderArtifactReviewPanel = typeof d.renderArtifactReviewPanel === 'function' ? d.renderArtifactReviewPanel : noop;
    const openNotes = typeof d.openNotes === 'function' ? d.openNotes : () => { openArtifactRail('notes'); renderArtifactReviewPanel(); };
    const activateWorkspaceSession = typeof d.activateWorkspaceSession === 'function' ? d.activateWorkspaceSession : noop;
    const setActiveView = typeof d.setActiveView === 'function' ? d.setActiveView : noop;
    const openChanges = typeof d.openChanges === 'function' ? d.openChanges : null;
    const getProjectSwitcher = typeof d.getProjectSwitcher === 'function' ? d.getProjectSwitcher : null;
    const appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : noop;
    const showToastMessage = typeof d.showToastMessage === 'function' ? d.showToastMessage : noop;
    const now = typeof d.now === 'function' ? d.now : () => Date.now();
    const storage = () => { try { return windowRef.localStorage || null; } catch (_error) { return null; } };

    const projects = new Map();
    let overrideProjectId = '';
    let overrideSessionId = '';
    let lastRenderedProjectId = '';
    let switcher = null;
    let switcherRequested = false;
    let panelListenersBound = false;
    let reqCounter = 0;
    let disposed = false;

    const recapApi = () => windowRef?.jennyShell?.projectRecap || null;
    const isRecapMode = () => state.ui?.artifactReview?.mode === 'project_recap';
    const isOpen = () => {
      const prefs = state.ui?.artifactReview || {};
      return isRecapMode() && prefs.enabled === true && prefs.collapsed !== true && !panelEl?.classList?.contains('hidden');
    };

    function activeChatProjectId() {
      const sid = String(state.currentSessionId || '').trim();
      if (!sid) return '';
      const session = (Array.isArray(state.sessions) ? state.sessions : [])
        .find((entry) => String(entry?.id || '').trim() === sid);
      return session ? String(session.project_id || '').trim() || GENERAL_PROJECT_ID : '';
    }

    function projectId() {
      const sid = String(state.currentSessionId || '').trim();
      if (overrideProjectId && sid && sid !== overrideSessionId) {
        overrideProjectId = '';
        overrideSessionId = '';
      }
      return overrideProjectId || activeChatProjectId();
    }

    function projectName(pid) {
      if (!switcherRequested && getProjectSwitcher) {
        switcherRequested = true;
        Promise.resolve(getProjectSwitcher())
          .then((found) => { switcher = found || null; return switcher?.refresh?.(); })
          .then(() => { if (!disposed) repaint(projectId()); })
          .catch(noop);
      }
      const named = switcher?.projectById?.(pid)?.name;
      if (named) return String(named);
      return pid === GENERAL_PROJECT_ID ? jt('projects.switcher.generalName', 'General') : pid;
    }

    const projectState = (pid) => projects.get(pid) || projects.set(pid, newProjectState()).get(pid);

    function openCountFor(pid) {
      return typeof taskRender?.buildTaskRows === 'function'
        ? taskRender.openTaskCount(taskRender.buildTaskRows(state), pid)
        : 0;
    }

    function buildModel(pid, ps) {
      return {
        projectId: pid,
        projectName: ps.facts?.projectName || projectName(pid),
        openCount: openCountFor(pid),
        facts: ps.facts,
        loading: ps.loading,
        error: ps.error,
        summaryState: ps.summaryState,
        summary: ps.summary,
        summaryError: ps.summaryError,
        snagsOpen: ps.snagsOpen,
      };
    }

    function writeHtml(host, html) {
      if (!host) return;
      if (typeof setSanitizedHtml === 'function') {
        // Never pass windowRef.DOMPurify as `purifier`: markdown-utils attaches
        // the `hardenAttributes` hook (stripping all classes) to the page's
        // DOMPurify, whereas setSanitizedHtml's built-in `ownPurifier` creates
        // a hook-free instance per window.
        setSanitizedHtml(host, html, {
          config: { ADD_ATTR: ['aria-description', 'aria-expanded', 'aria-checked', 'role', 'tabindex', 'dir'] },
        });
      } else {
        host.textContent = '';
      }
    }

    function captureFocus() {
      const active = panelEl?.ownerDocument?.activeElement;
      if (!active || !panelEl || !panelEl.contains(active)) return null;
      if (active.dataset?.value && active.closest?.('[data-inv-segmented="project-tab-side"]')) {
        return { kind: 'segment', value: active.dataset.value };
      }
      if (active.tagName === 'SUMMARY' && active.closest?.('[data-recap-snags="1"]')) {
        return { kind: 'snags' };
      }
      const action = active.dataset?.action;
      if (action) {
        return {
          kind: 'action',
          action,
          session: active.dataset.recapSession || '',
          task: active.dataset.recapTask || '',
        };
      }
      return { kind: 'rail' };
    }

    function restoreFocus(snap) {
      if (!snap || !panelEl) return;
      if (snap.kind === 'segment') {
        taskRender.focusSide?.(panelEl, snap.value);
        return;
      }
      let target = null;
      if (snap.kind === 'snags') {
        target = panelEl.querySelector('[data-recap-snags="1"] > summary');
      } else if (snap.kind === 'action') {
        const buttons = [...panelEl.querySelectorAll(`[data-action="${snap.action}"]`)];
        target = buttons.find((el) => (snap.session ? el.dataset.recapSession === snap.session : true)
          && (snap.task ? el.dataset.recapTask === snap.task : true)) || buttons[0] || null;
        if (!target && snap.action === 'recap-summarize') target = panelEl.querySelector('[data-action="recap-stop-summary"]');
        if (!target && snap.action === 'recap-stop-summary') target = panelEl.querySelector('[data-action="recap-summarize"]');
      }
      if (target && !target.disabled && typeof target.focus === 'function') {
        target.focus();
      } else {
        rr.focusRail?.(panelEl);
      }
    }

    function cancelOtherSummaries(keepPid) {
      for (const [otherPid, otherState] of projects.entries()) {
        if (otherPid === keepPid || !otherState.summaryRequestId) continue;
        cancelActiveSummary(otherState);
        if (otherState.summaryState === 'writing') {
          otherState.summaryState = otherState.summary ? 'done' : 'idle';
          otherState.summaryError = '';
        }
      }
    }

    function paint(host, pid, ps) {
      const html = typeof rr.renderRecapRailSurface === 'function'
        ? rr.renderRecapRailSurface(buildModel(pid, ps), { escapeHtml, actionButton, now: now() })
        : '';
      writeHtml(host, html);
    }

    function renderRailContent(surface) {
      const host = rr.prepareSurface(surface);
      if (!host) return false;
      const pid = projectId();
      if (lastRenderedProjectId && lastRenderedProjectId !== pid) cancelOtherSummaries(pid);
      lastRenderedProjectId = pid;
      if (!pid) {
        writeHtml(host, rr.renderNoProject({ escapeHtml }));
        return true;
      }
      const ps = projectState(pid);
      taskRender.rememberSide?.(pid, 'project_recap', storage());
      if (!ps.loaded && !ps.loading) void fetchFacts(pid);
      paint(host, pid, ps);
      return true;
    }

    function repaint(pid) {
      if (disposed || !pid || pid !== projectId() || !isOpen()) return;
      const current = panelEl?.querySelector?.('.pr-rail');
      if (current?.parentElement) {
        const focusSnap = captureFocus();
        const scrollTop = current.querySelector('.pr-body')?.scrollTop || 0;
        paint(current.parentElement, pid, projectState(pid));
        const nextBody = panelEl.querySelector('.pr-body');
        if (nextBody && scrollTop > 0) nextBody.scrollTop = scrollTop;
        restoreFocus(focusSnap);
      } else {
        renderArtifactReviewPanel();
      }
    }

    async function fetchFacts(pid) {
      if (disposed || !pid) return null;
      const ps = projectState(pid);
      const api = recapApi();
      if (typeof api?.getFacts !== 'function') {
        ps.loading = false;
        ps.loaded = true;
        ps.error = true;
        repaint(pid);
        return null;
      }
      ps.loading = true;
      ps.error = false;
      ps.fetchSeq += 1;
      const seq = ps.fetchSeq;
      repaint(pid);
      const result = await Promise.resolve().then(() => api.getFacts(pid)).catch(() => null);
      if (disposed || seq !== ps.fetchSeq) return null;
      ps.loading = false;
      ps.loaded = true;
      if (result?.ok === true && result.facts) {
        ps.facts = result.facts;
        ps.error = false;
      } else {
        ps.error = true;
        appendClientLog('WARN', 'project_recap.facts_failed', { reason: String(result?.reason || 'exception').slice(0, 40) });
      }
      repaint(pid);
      return ps.facts;
    }

    function cancelActiveSummary(ps) {
      if (!ps.summaryRequestId) return;
      const reqId = ps.summaryRequestId;
      ps.summaryRequestId = '';
      try { Promise.resolve(recapApi()?.cancelSummary?.(reqId)).catch(noop); } catch (_error) { /* best effort */ }
    }

    async function summarize(pid) {
      if (disposed || !pid) return false;
      const ps = projectState(pid);
      if (ps.summaryState === 'writing') return false;
      const api = recapApi();
      if (typeof api?.summarize !== 'function') return false;
      reqCounter += 1;
      const reqId = `recap_${Date.now()}_${reqCounter}`;
      const shown = ps.facts?.summaryAvailability;
      const expectedModel = String(shown?.model || '');
      const expectedLocal = shown?.isLocal === true;
      ps.summaryRequestId = reqId;
      ps.summaryState = 'writing';
      ps.summaryError = '';
      repaint(pid);
      const result = await Promise.resolve().then(() => api.summarize(pid, { requestId: reqId, expectedModel, expectedLocal })).catch(() => null);
      if (disposed || ps.summaryRequestId !== reqId) return false;
      ps.summaryRequestId = '';
      if (result?.ok === true && result.summary) {
        ps.summaryState = 'done';
        ps.summary = {
          markdown: String(result.summary.markdown || ''),
          sections: result.summary.sections || null,
          model: String(result.model || ''),
          scope: result.scope || null,
          generatedAt: result.generatedAt || '',
        };
        ps.summaryError = '';
      } else if (result?.reason === 'cancelled') {
        ps.summaryState = ps.summary ? 'done' : 'idle';
        ps.summaryError = '';
      } else if (result?.reason === 'model_changed') {
        // Another model was chosen since: the prompt names it, and nothing went to it.
        ps.summary = null;
        ps.summaryState = 'idle';
        void fetchFacts(pid);
      } else {
        ps.summaryState = 'error';
        ps.summaryError = SAID_REASONS.has(result?.reason)
          ? rr.summaryReasonText(result.reason)
          : jt('projectRecap.summary.failed', 'Jenny couldn’t finish this summary. Observed facts above are unaffected.');
      }
      repaint(pid);
      return ps.summaryState === 'done';
    }

    function stopSummary(pid) {
      const ps = projects.get(pid);
      if (!ps) return;
      cancelActiveSummary(ps);
      ps.summaryState = ps.summary ? 'done' : 'idle';
      ps.summaryError = '';
      repaint(pid);
    }

    async function copyText(text) {
      if (!text) return;
      try {
        if (windowRef?.jennyShell?.clipboard?.writeText) {
          await windowRef.jennyShell.clipboard.writeText(text);
        } else if (windowRef?.navigator?.clipboard?.writeText) {
          await windowRef.navigator.clipboard.writeText(text);
        }
        showToastMessage(jt('team.catchUp.copied', 'Copied'));
      } catch (_error) {
        appendClientLog('WARN', 'project_recap.copy_failed', {});
      }
    }

    async function switchSide(side, { taskId = '' } = {}) {
      const pid = projectId();
      const activePid = activeChatProjectId();
      if (side === 'tasks') {
        if (!state.ui || typeof state.ui !== 'object') state.ui = {};
        if (!state.ui.taskRail || typeof state.ui.taskRail !== 'object') state.ui.taskRail = {};
        if (pid) state.ui.taskRail.scope = pid === activePid ? 'current' : pid;
        if (taskId) state.ui.taskRail.expandedTaskId = taskId;
        if (pid) taskRender.rememberSide?.(pid, 'tasks', storage());
        openArtifactRail('tasks');
        renderArtifactReviewPanel();
        if (!disposed) {
          const taskBtn = taskId ? [...(panelEl?.querySelectorAll?.('[data-action="task-rail-toggle"]') || [])]
            .find((el) => el.dataset?.taskId === taskId) : null;
          if (taskBtn && typeof taskBtn.focus === 'function') taskBtn.focus();
          else taskRender.focusSide?.(panelEl, 'tasks');
        }
        return;
      }
      if (side === 'notes') {
        if (pid && pid !== activePid) {
          const targetChat = projects.get(pid)?.facts?.recentChats?.[0]?.id;
          if (targetChat) await Promise.resolve(activateWorkspaceSession(targetChat));
        }
        const notesPid = activeChatProjectId() || pid;
        if (notesPid) taskRender.rememberSide?.(notesPid, 'notes', storage());
        await Promise.resolve(openNotes());
        if (!disposed) taskRender.focusSide?.(panelEl, 'notes');
      }
    }

    async function locateMissingFolder(pid) {
      if (!pid || !getProjectSwitcher) return;
      try {
        if (!switcher) switcher = await Promise.resolve(getProjectSwitcher());
        if (typeof switcher?.locateProjectFolder === 'function') {
          await switcher.locateProjectFolder(pid, { openAfter: false });
          if (!disposed) void fetchFacts(pid);
        }
      } catch (_error) {
        appendClientLog('WARN', 'project_recap.locate_failed', {});
      }
    }

    function handleSegmentedChange(event) {
      if (disposed || !isRecapMode() || event.detail?.id !== 'project-tab-side') return;
      const value = event.detail.value;
      if (value === 'tasks' || value === 'notes') void switchSide(value);
    }

    function handleToggle(event) {
      if (disposed || !isRecapMode()) return;
      const details = event.target;
      if (!details || details.dataset?.recapSnags !== '1') return;
      const pid = projectId();
      if (!pid) return;
      const ps = projectState(pid);
      ps.snagsOpen = details.open === true;
      const meta = details.querySelector('summary .pr-row__meta');
      if (meta) meta.textContent = ps.snagsOpen ? jt('projectRecap.snags.hide', 'Hide') : jt('projectRecap.snags.show', 'Show');
    }

    function handleClick(event) {
      if (disposed || !isRecapMode()) return;
      const button = event.target?.closest?.('[data-action]');
      if (!button || button.disabled) return;
      const action = String(button.dataset.action || '');
      if (!action.startsWith('recap-')) return;
      const pid = projectId();
      if (!pid) return;
      const ps = projectState(pid);
      if (action === 'recap-refresh') {
        cancelActiveSummary(ps);
        if (ps.summaryState === 'writing') ps.summaryState = ps.summary ? 'done' : 'idle';
        void fetchFacts(pid);
      } else if (action === 'recap-summarize') {
        void summarize(pid);
      } else if (action === 'recap-stop-summary') {
        stopSummary(pid);
      } else if (action === 'recap-copy') {
        void copyText(rr.buildPlainCopyText(buildModel(pid, ps)));
      } else if (action === 'recap-copy-summary') {
        void copyText(ps.summary?.markdown || '');
      } else if (action === 'recap-open-chat') {
        const sid = String(button.dataset.recapSession || '').trim();
        if (sid) activateWorkspaceSession(sid);
      } else if (action === 'recap-open-tasks') {
        void switchSide('tasks', { taskId: String(button.dataset.recapTask || '').trim() });
      } else if (action === 'recap-open-notes') {
        void switchSide('notes');
      } else if (action === 'recap-locate-folder') {
        void locateMissingFolder(pid);
      } else if (action === 'recap-open-changes') {
        if (openChanges && pid === activeChatProjectId()) openChanges();
        else setActiveView('ide');
      } else if (action === 'recap-open-tests') {
        setActiveView('ide');
        Promise.resolve().then(() => {
          windowRef?.rendererIdeWorkbenchWiring?.getActive?.()?.workbench?.revealView?.('test-runner');
        }).catch(noop);
      }
    }

    function bind() {
      if (panelListenersBound || !panelEl || disposed) return;
      panelListenersBound = true;
      panelEl.addEventListener('click', handleClick);
      panelEl.addEventListener('inv-segmented-change', handleSegmentedChange);
      panelEl.addEventListener('toggle', handleToggle, true);
    }

    function open(explicitProjectId) {
      if (disposed) return false;
      const target = typeof explicitProjectId === 'string' && explicitProjectId.trim() ? explicitProjectId.trim() : '';
      if (target) {
        overrideProjectId = target;
        overrideSessionId = String(state.currentSessionId || '').trim();
      } else {
        overrideProjectId = '';
        overrideSessionId = '';
      }
      const pid = projectId();
      cancelOtherSummaries(pid);
      lastRenderedProjectId = pid;
      openArtifactRail('project_recap', { focus: false, userAsked: true });
      if (pid) void fetchFacts(pid);
      renderArtifactReviewPanel();
      return true;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      for (const ps of projects.values()) cancelActiveSummary(ps);
      projects.clear();
      if (panelListenersBound && panelEl) {
        panelEl.removeEventListener('click', handleClick);
        panelEl.removeEventListener('inv-segmented-change', handleSegmentedChange);
        panelEl.removeEventListener('toggle', handleToggle, true);
        panelListenersBound = false;
      }
    }

    return {
      bind,
      open,
      isOpen,
      refresh: () => { const pid = projectId(); return pid ? fetchFacts(pid) : Promise.resolve(null); },
      summarize: () => { const pid = projectId(); return pid ? summarize(pid) : Promise.resolve(false); },
      stopSummary: () => { const pid = projectId(); if (pid) stopSummary(pid); },
      renderRailContent,
      dispose,
    };
  }

  function connectProjectRecap(ctx) {
    const ctrl = createProjectRecapRail({
      state: ctx.state,
      windowRef: ctx.windowRef,
      dom: { artifactReviewPanel: ctx.resolveArtifactReviewPanelEl() },
      escapeHtml: ctx.escapeHtml,
      openArtifactRail: (mode, options) => ctx.ensureArtifactSurface()?.openArtifactRail?.(mode, options),
      renderArtifactReviewPanel: () => ctx.ensureArtifactSurface()?.renderArtifactReviewPanel?.(),
      openNotes: () => ctx.openNotes?.(),
      activateWorkspaceSession: (sid) => ctx.callbacks?.activateWorkspaceSession?.(sid),
      openChanges: () => ctx.openChanges?.(),
      setActiveView: (...args) => ctx.setActiveView?.(...args),
      getProjectSwitcher: () => ctx.callbacks?.getProjectSwitcher?.(),
      appendClientLog: (...args) => ctx.appendClientLog?.(...args),
      showToastMessage: (...args) => ctx.showToastMessage?.(...args),
    });
    ctrl.bind();
    ctx.registerCleanup?.(() => ctrl.dispose());
    return ctrl;
  }

  return { createProjectRecapRail, connectProjectRecap };
});
