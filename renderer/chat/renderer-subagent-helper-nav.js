/* renderer/chat/renderer-subagent-helper-nav.js -- the helper navigator inside an open helper detail (row 257 2D, UMD).

   A quiet right-hand column (a compact overlay when the detail host is narrow) that switches helpers in one action without going
   back to the list. It owns the markup and the keyboard, the wide/narrow decision (a ResizeObserver on the detail host, never the
   window), the overlay, and what each attempt keeps while it is not the one shown: the reading position and the follow-latest state
   (its tab is the monitor's `views`, its draft the controls'). Groups and rows come from the Helpers list's projection
   (`projectHelpers`); this module never groups on its own. Loaded lazily with the monitor. The controller owns what is open:
   it hands this module the facts (`prepare`), wraps its parts (`apply`), and switches helpers (`activate`). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/action-button'), require('../../shared/string-utils'), require('./renderer-subagent-monitor-model'));
    return;
  }
  root.rendererSubagentHelperNav = factory(root.inventoryActionButton, root.stringUtils, root.rendererSubagentMonitorModel || {});
})(typeof globalThis !== 'undefined' ? globalThis : this, function (actionButton, stringUtils, modelUtils) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const escapeHtml = stringUtils.escapeHtml;

  const WIDE_PX = 720; // the detail host's own width at which the column shows beside the detail
  const ICON_LIST = '<svg class="subagent-monitor-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 4h7M5.5 8h7M5.5 12h7M3 4h.01M3 8h.01M3 12h.01"/></svg>';
  const ROW = '[data-subagent-nav-row]';

  // Which logical helper is the one the monitor shows: by its session, its place in a delegation, or any attempt id it holds.
  function matches(row, sel) {
    if (sel.helperSessionId && row.helperSessionId === sel.helperSessionId) return true;
    if (sel.helperSessionId && (row.earlier || []).some((older) => older.helperSessionId === sel.helperSessionId)) return true; // an earlier attempt of the row's helper (3D)
    if (sel.delegationKey && row.delegationKey === sel.delegationKey && row.childKey === sel.childKey) return true;
    return Boolean(sel.attemptId) && row.attempts.some((attempt) => attempt.attemptId === sel.attemptId);
  }

  const glyph = (row) => (row.group === 'needsYou' ? '<span class="status-dot status-dot--warn"></span>'
    : row.live ? '<span class="status-dot status-dot--active session-rail-dot-pulse"></span>'
      : row.failed && row.terminalReason !== 'owner_stopped' ? '<span class="status-dot status-dot--error"></span>' : '');

  // Only what is out of the ordinary is said beside the name: a plain Running or Completed is the glyph and the group.
  function stateText(row) {
    if (row.stopping) return jt('chat.subagentMonitor.stopping', 'Stopping…');
    const plain = ['running', 'completed', 'background'].map((status) => modelUtils.terminalCopy('', status));
    return row.statusLabel && !plain.includes(row.statusLabel) ? row.statusLabel : '';
  }

  // `c` is the controller's view of itself (see `api` in renderer-subagent-monitor-controller.js) plus the list's projection and cap.
  function createHelperNav(c) {
    const windowRef = c.windowRef;
    const documentRef = c.documentRef || windowRef.document;
    const navId = 'subagentHelperNav' + (c.idSuffix || '');
    const project = c.projectHelpers;
    const cap = Number(c.finishedCap) || 6;
    const getDraft = (id) => (c.controls() && c.controls().getDraft ? c.controls().getDraft(id) : '') || '';
    const rerender = () => c.render();
    const rootOf = () => c.root();
    let token = 0; // the newest choice wins over an older one still reading

    let mode = 'narrow'; // 'wide' | 'narrow'
    let overlayOpen = false;
    let showAll = false;
    let view = null; // the last prepare(): what the markup shows
    let seen = false; // the open helper has been a row of the navigator at least once
    let observer = null;
    let observed = null;
    const collapsed = new Set(); // chats whose wide column the owner hid (per pane, in memory)
    const widened = new Set(); // chats whose inline-card scope the owner widened to the whole chat
    const draftFor = new WeakMap(); // a message field -> the attempt whose draft it shows

    const expanded = () => (mode === 'wide' ? !collapsed.has(view.sessionId) : overlayOpen);

    // ---- The facts the markup needs; returns a signature ('' when no navigator shows) --------------------------------
    function prepare(f) {
      view = null;
      if (f.page !== 'detail' || f.hosted !== 'panel' || !f.selected || typeof project !== 'function') return '';
      const sessionId = String(f.sessionId || '');
      const batch = f.openSource === 'chat' && !f.openKey.startsWith(c.prefix) && !widened.has(sessionId) ? f.openKey : '';
      const projection = project({ messageRows: f.messageRows, runtimeRows: f.runtimeRows });
      const live = (row) => !row.promotedChatId;
      const keep = (row) => live(row) && (!batch || row.delegationKey === batch);
      const groups = { needsYou: projection.needsYou.filter(keep), working: projection.working.filter(keep), finished: projection.finished.filter(keep) };
      const rows = [...groups.needsYou, ...groups.working, ...groups.finished];
      if (rows.length < 2) { // one helper in the card's batch, more in the chat: no navigator, only the way to widen the scope
        if (!batch || [...projection.needsYou, ...projection.working, ...projection.finished].filter(live).length < 2) return '';
        view = { solo: true, sessionId, batch, rows: [], lost: false, selectedId: '' };
        return JSON.stringify(['solo', sessionId]);
      }
      const selected = rows.find((row) => matches(row, f.selected)) || null;
      if (selected) seen = true;
      const batches = [...new Set((f.messageRows || []).map((row) => row.delegationKey))];
      view = { sessionId, groups, rows, count: rows.length, batch, selectedId: selected ? selected.id : '', lost: seen && !selected, batches };
      const sig = JSON.stringify([mode, overlayOpen, collapsed.has(sessionId), showAll, batch, view.selectedId, rows.map((row) => [row.id, row.title, row.statusLabel, row.group, row.live, row.stopping])]);
      return sig;
    }

    // ---- Markup ----------------------------------------------------------------------------------------------------------
    function rowHtml(row, tabStop) {
      const state = stateText(row);
      const attemptNo = row.attempt > 1 ? row.attempt : row.attempts.length;
      const attempt = attemptNo > 1 ? jt('chat.subagentMonitor.list.attemptN', 'Attempt {n}', { n: attemptNo }) : '';
      const index = view.batches.indexOf(row.delegationKey);
      const batch = !view.batch && view.batches.length > 1 && index >= 0 ? jt('chat.subagentMonitor.nav.batchN', 'Batch {n}', { n: index + 1 }) : '';
      const status = state || row.statusLabel;
      return actionButton({
        plain: true, className: 'subagent-nav-row', title: [row.title, status, attempt, batch].filter(Boolean).join(' · '),
        ariaLabel: [row.title, status, batch].filter(Boolean).join(', '), tabIndex: row.id === tabStop ? 0 : -1,
        attrs: { 'aria-current': row.id === view.selectedId }, dataset: { 'subagent-nav-row': row.id },
        trustedHtml: `<span class="subagent-nav-glyph" aria-hidden="true">${glyph(row)}</span><span class="subagent-nav-name">${escapeHtml(row.title)}</span>`
          + (state ? `<span class="subagent-nav-state">${escapeHtml(state)}</span>` : ''),
      });
    }

    function groupHtml(name, label, rows, tabStop, extra = '') {
      return rows.length ? `<div class="subagent-nav-group" role="group" data-subagent-nav-group="${name}" aria-label="${escapeHtml(label)}">`
        + `<div class="subagent-nav-heading">${escapeHtml(label)}</div>${rows.map((row) => rowHtml(row, tabStop)).join('')}${extra}</div>` : '';
    }

    // In a header (solo) a narrow panel shows its icon alone: the page's own actions need the room.
    function widenHtml(solo) {
      const label = jt('chat.subagentMonitor.nav.widen', 'All helpers in this chat');
      return actionButton({
        plain: true, className: solo ? 'subagent-nav-widen subagent-nav-widen--solo' : 'subagent-nav-widen', label, dataset: { 'subagent-nav-widen': '' },
        ...(solo ? { ariaLabel: label, title: label, trustedHtml: `${ICON_LIST}<span class="subagent-nav-widen-text">${escapeHtml(label)}</span>` } : {}),
      });
    }

    function navHtml() {
      const { groups, selectedId } = view;
      const tabStop = selectedId || view.rows[0].id;
      const finished = showAll ? groups.finished : groups.finished.filter((row, index) => index < cap || row.id === selectedId);
      const hidden = groups.finished.length - finished.length;
      const more = showAll && groups.finished.length > cap ? jt('chat.messages.strip.showFewer', 'Show fewer')
        : hidden > 0 ? jtn('chat.subagentMonitor.list.showMore', hidden, { count: hidden }, 'Show {count} more helper', 'Show {count} more helpers') : '';
      const sections = [
        groupHtml('needs', jt('chat.attentionInbox.title', 'Needs you'), groups.needsYou, tabStop),
        groupHtml('working', jt('chat.subagentMonitor.list.groupWorking', 'Working'), groups.working, tabStop),
        groupHtml('finished', jt('backgroundTasks.groupFinished', 'Finished'), finished, tabStop, more
          ? actionButton({ plain: true, className: 'subagent-nav-more', label: more, dataset: { 'subagent-nav-more': '' } }) : ''),
      ].filter(Boolean).map((html, index) => (index ? html.replace('class="subagent-nav-group"', 'class="subagent-nav-group subagent-nav-group--rule"') : html));
      const widen = view.batch ? widenHtml(false) : '';
      const label = view.batch ? jt('chat.subagentMonitor.nav.labelBatch', 'Helpers in this batch') : jt('chat.subagentMonitor.nav.labelChat', 'Helpers in this chat');
      return `<nav class="subagent-nav" id="${navId}" aria-label="${escapeHtml(label)}" data-subagent-nav>${widen}${sections.join('')}</nav>`;
    }

    function toggleHtml() {
      const open = expanded();
      const label = open ? jt('chat.subagentMonitor.nav.hide', 'Hide helper list ({count})', { count: view.count }) : jt('chat.subagentMonitor.nav.show', 'Show helper list ({count})', { count: view.count });
      return actionButton({
        plain: true, className: 'subagent-monitor-icon-button subagent-nav-toggle', ariaLabel: label, title: label, ariaExpanded: open,
        ariaControls: open ? navId : '', dataset: { 'subagent-nav-toggle': '' },
        trustedHtml: `${ICON_LIST}<span class="subagent-nav-count">${view.count}</span>`,
      });
    }

    // The parts with the toggle in each header and the detail inside the split: the main column (body and footer, inert while the
    // overlay covers it) beside the navigator. The composer stays under the detail alone.
    function apply(parts) {
      if (!view) return parts;
      const toggleMarkup = view.solo ? widenHtml(true) : toggleHtml();
      const inject = (html) => (html ? html.replace(/<\/div>$/, () => `${toggleMarkup}</div>`) : html);
      if (view.solo) return { ...parts, header: inject(parts.header), helpersHeader: inject(parts.helpersHeader), runsHeader: inject(parts.runsHeader), backHeader: inject(parts.backHeader) };
      const overlay = mode === 'narrow' && overlayOpen;
      const body = `<div class="subagent-monitor-split" data-subagent-nav-mode="${mode}" data-subagent-nav-open="${overlay}">`
        + `<div class="subagent-monitor-main"${overlay ? ' inert' : ''}>${parts.body}${parts.footer}</div>`
        + (overlay ? '<div class="subagent-nav-scrim" data-subagent-nav-scrim></div>' : '') + (expanded() ? navHtml() : '') + '</div>';
      return { ...parts, header: inject(parts.header), helpersHeader: inject(parts.helpersHeader), runsHeader: inject(parts.runsHeader), backHeader: inject(parts.backHeader), body, footer: '' };
    }

    // ---- Width: the detail host's own, never the window's ---------------------------------------------------------
    function setMode(next) {
      if (next === mode) return;
      mode = next;
      overlayOpen = false; // a resize closes the overlay; the wide choice (per chat) is what comes back
      rerender();
    }
    function release() {
      if (observer) observer.disconnect();
      observer = null;
      observed = null;
    }
    function observe(host) {
      if (!host || host === observed) return;
      release();
      observed = host;
      const Observer = windowRef.ResizeObserver;
      if (typeof Observer === 'function') {
        observer = new Observer((entries) => {
          const entry = entries && entries[entries.length - 1];
          const width = entry && entry.contentRect ? entry.contentRect.width : Number(host.clientWidth) || 0;
          setMode(width >= WIDE_PX ? 'wide' : 'narrow');
        });
        observer.observe(host);
      }
      const width = Number(host.clientWidth) || 0;
      if (width > 0) setMode(width >= WIDE_PX ? 'wide' : 'narrow');
    }

    // The monitor's open helper, as the controller shows it now.
    function prepareFor(model) {
      const child = model && model.selected;
      if (!child) { view = null; return ''; }
      const openKey = c.openKey();
      const sessionId = c.sessionId();
      const source = c.session();
      return prepare({ sessionId, openKey, openSource: c.source(), page: c.page(), hosted: c.hosted(), runtimeRows: source ? source.helpers() : [],
        messageRows: (c.viewUtils.readHelperRuns && c.viewUtils.readHelperRuns(c.messages(), sessionId, c.controls())) || [],
        selected: { delegationKey: openKey.startsWith(c.prefix) ? '' : openKey, childKey: child.key, attemptId: child.attemptId || '', helperSessionId: child.helperSessionId || '' } });
    }
    const attemptKey = (child) => (child ? `${c.sessionId()}|${child.attemptId || `${c.openKey()}:${child.key}`}` : '');

    // One action: the helper the owner chose replaces the open one. What the left attempt keeps (its tab, draft, reading position)
    // stays in memory; a first visit takes the tab the owner was on.
    async function activate(row) {
      const mine = ++token;
      const leaving = c.model() && c.model().selected;
      const target = row.delegationKey ? row.childKey : c.prefix + row.helperSessionId;
      if (leaving && c.views.has(leaving.key) && !c.views.has(target)) c.views.set(target, c.views.get(leaving.key));
      const ok = row.delegationKey ? c.switchTo(row.delegationKey, row.childKey)
        : await c.openSession(row.helperSessionId, { origin: c.source(), opener: c.origin(), keepFocus: true, isCurrent: () => mine === token });
      if (mine !== token) return false;
      if (ok) {
        syncDraft(rootOf());
        c.announce(jt('chat.subagentMonitor.nav.showing', 'Showing {title}', { title: row.title }));
      }
      return ok;
    }

    // After a paint: watch the detail host's width while the navigator shows, and show the draft of the attempt now open.
    function sync() {
      const rootEl = c.hosted() === 'panel' ? rootOf() : null;
      if (rootEl && view && !view.solo && !(documentRef && documentRef.hidden)) observe(rootEl.parentElement); else release();
      syncDraft(rootEl);
    }

    // One polite live region for the page (the list repaints and would wipe a note put into it): the reason is said once.
    function announcePage(text) {
      if (!documentRef || !documentRef.body) return;
      let region = documentRef.getElementById('subagentNavAnnounce');
      if (!region) {
        region = documentRef.createElement('div');
        region.id = 'subagentNavAnnounce';
        region.className = 'sr-only';
        region.setAttribute('role', 'status');
        region.setAttribute('aria-live', 'polite');
        documentRef.body.appendChild(region);
      }
      region.textContent = text;
    }

    // The helper the owner was reading left the chat's list: back to the scoped list, with the reason said once.
    function leaveIfLost() {
      if (!(view && view.lost)) return false;
      seen = false;
      const reason = jt('chat.subagentMonitor.nav.gone', 'That helper is no longer available.');
      const rail = c.rail();
      if (c.source() === 'helpers' && rail && typeof rail.backToHelpers === 'function') {
        rail.backToHelpers();
      } else c.close({ restoreFocus: false });
      announcePage(reason);
      return true;
    }

    // ---- The message field's draft (the reading position is the controls' keepPlace) -------------------------------------
    // A field that now belongs to another attempt shows that attempt's draft (the patch never rewrites a text field's value).
    function syncDraft(rootEl) {
      const field = rootEl && rootEl.querySelector ? rootEl.querySelector('textarea[data-subagent-message]') : null;
      if (!field) return;
      const owner = field.getAttribute('data-subagent-message') || '';
      if (draftFor.get(field) === owner) return;
      draftFor.set(field, owner);
      const draft = owner && owner !== 'true' ? getDraft(owner) : '';
      if (field.value !== draft) field.value = draft;
    }

    // ---- Focus ---------------------------------------------------------------------------------------------------------
    const focusIn = (rootEl, selector) => { const target = rootEl && rootEl.querySelector ? rootEl.querySelector(selector) : null; if (target) target.focus({ preventScroll: true }); };
    const rowSelector = (id) => `[data-subagent-nav-row="${windowRef.CSS && windowRef.CSS.escape ? windowRef.CSS.escape(id) : String(id).replace(/["\\]/g, '\\$&')}"]`;
    // Which navigator control holds focus now, so a repaint can put it back (rows move groups; the patch is by position).
    function captureFocus(rootEl) {
      const active = documentRef && documentRef.activeElement;
      if (!active || !rootEl || !rootEl.contains(active)) return '';
      if (active.hasAttribute('data-subagent-nav-toggle')) return 'toggle';
      return active.hasAttribute('data-subagent-nav-row') ? `row:${active.getAttribute('data-subagent-nav-row')}` : '';
    }
    function restoreFocus(rootEl, token) {
      if (!token || (documentRef && rootEl && rootEl.contains(documentRef.activeElement))) return;
      focusIn(rootEl, token === 'toggle' ? '[data-subagent-nav-toggle]' : rowSelector(token.slice(4)));
    }

    // ---- Actions -----------------------------------------------------------------------------------------------------
    function openOverlay() {
      overlayOpen = true;
      rerender();
      focusIn(rootOf(), view && view.selectedId ? rowSelector(view.selectedId) : ROW);
    }
    function dismissOverlay() {
      if (!overlayOpen) return false;
      overlayOpen = false;
      rerender();
      focusIn(rootOf(), '[data-subagent-nav-toggle]');
      return true;
    }
    function toggle() {
      if (!view) return;
      if (mode === 'narrow') { if (overlayOpen) dismissOverlay(); else openOverlay(); return; }
      if (collapsed.has(view.sessionId)) collapsed.delete(view.sessionId); else collapsed.add(view.sessionId);
      rerender();
      focusIn(rootOf(), '[data-subagent-nav-toggle]');
    }
    async function choose(id) {
      const row = view && view.rows.find((entry) => entry.id === id);
      if (!row) return false;
      const covered = mode === 'narrow' && overlayOpen;
      if (covered) { overlayOpen = false; rerender(); focusIn(rootOf(), '[data-subagent-nav-toggle]'); } // dismissed on selection, focus back on the toggle
      if (row.id === view.selectedId) return true; // the open helper (and its attempt) stays as it is
      const ok = await activate(row);
      focusIn(rootOf(), covered ? '[data-subagent-nav-toggle]' : rowSelector(row.id)); // wide: focus stays on the activated row
      return ok;
    }

    function handleClick(event) {
      const hit = (selector) => (event.target && event.target.closest ? event.target.closest(selector) : null);
      if (hit('[data-subagent-nav-toggle]')) { event.preventDefault(); toggle(); return true; }
      if (hit('[data-subagent-nav-scrim]')) { event.preventDefault(); event.stopPropagation(); dismissOverlay(); return true; } // not passed through
      if (hit('[data-subagent-nav-widen]')) { event.preventDefault(); if (view) widened.add(view.sessionId); rerender(); focusIn(rootOf(), '[data-subagent-nav-toggle]'); return true; }
      if (hit('[data-subagent-nav-more]')) { event.preventDefault(); showAll = !showAll; rerender(); return true; }
      const row = hit(ROW);
      if (row) { event.preventDefault(); void choose(row.getAttribute('data-subagent-nav-row')); return true; }
      return false;
    }

    // Up/Down and Home/End move focus; Enter and Space select. A key typed in the navigator never means "back".
    function handleKeydown(event) {
      const inside = event.target && event.target.closest ? event.target.closest('[data-subagent-nav]') : null;
      if (!inside) return false;
      const row = event.target.closest(ROW);
      if (!row) return event.key === 'Backspace' || event.key === 'ArrowLeft';
      const rows = [...inside.querySelectorAll(ROW)];
      const index = rows.indexOf(row);
      const next = event.key === 'ArrowDown' ? rows[Math.min(rows.length - 1, index + 1)] : event.key === 'ArrowUp' ? rows[Math.max(0, index - 1)]
        : event.key === 'Home' ? rows[0] : event.key === 'End' ? rows[rows.length - 1] : null;
      if (next) {
        event.preventDefault();
        rows.forEach((entry) => entry.setAttribute('tabindex', entry === next ? '0' : '-1'));
        next.focus();
        return true;
      }
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void choose(row.getAttribute('data-subagent-nav-row')); return true; }
      return event.key === 'Backspace' || event.key === 'ArrowLeft';
    }

    function reset() {
      release();
      overlayOpen = false; showAll = false; seen = false; view = null;
    }

    return {
      prepare, prepareFor, apply, sync, leaveIfLost, release, reset, captureFocus, restoreFocus, dismissOverlay, handleClick, handleKeydown,
      isShown: () => Boolean(view),
      dispose() { reset(); collapsed.clear(); widened.clear(); },
    };
  }

  return { WIDE_PX, createHelperNav, matches };
});
