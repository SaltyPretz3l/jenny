/* Team tab: the keyboard focus across redraws and the keys of the view (row 123; moved out of renderer-team-tab.js in
 * slice 3-10, which also added the shared projects to it: the project region to F6 and project rows to Alt+Arrow).
 *
 * - Focus keys: a control is the same one after a redraw when its id matches, or its action and the member, team,
 *   channel, project or conversation it acts on (and its place among controls that share all of that). `capture`
 *   before a redraw, `restore` after: the control that had the focus keeps it; one that is busy gets it back when its
 *   answer is in; one that is gone hands it to the switcher, so the focus never drops to the page. The timeline, the
 *   composer and the project region are never replaced by a render and keep their own focus.
 * - The New message / New channel view (`newView`): `track` (before a view is shown) notes the control that opened it and counts a
 *   session; `close` hands the focus back to that control (found again by its key if a redraw replaced it), else to the Direct
 *   messages heading's toggle, the Back control or the switcher: never the page. `session()` tells a started request whether the
 *   view it was sent from is still the one open.
 * - Keys: F6 and Shift+F6 cycle the column, the notice, the timeline, the composer, the picker, an open thread and the
 *   project region (skipping a region that is not shown); Ctrl+F focuses search; Alt+Up/Down moves between column
 *   rows, over the rows of a folded project; the arrow keys on the switcher open its menu. In an open project conversation
 *   Ctrl+F opens that conversation's find instead (row 175 item 8). Alt+Shift+Down and Up open the next and previous
 *   channel or direct message with unread messages, in the list's order and round; with none it says so.
 *
 * `createTabFocus(deps)`: `container()`, `live()` (the tab's page state: `owedFocus`, `menuOpen`), `frame()`, `isNew(id)` (a
 * channel id that is one of the two New views) and the tab's own `openMenu` and `focusSearch`. SWITCH_ID and CONTROLS are the tab's too (one copy, here). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamTabFocus = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const SWITCH_ID = 'teamTabSwitch';
  const CONTROLS = '[data-team-action], [data-team-tab-action], [data-team-channel], [data-team-notice]';
  const NAV_ROWS = '[data-team-tab-action="overview"], [data-team-channel], [data-team-project-row], [data-team-tab-action="gpu"], [data-team-tab-action="person-message"]:not(:disabled)';
  const FRAME_REGIONS = '[data-team-region="timeline"], [data-team-region="composer"], [data-team-region="thread"], [data-team-region="search"], [data-team-region="picker"], [data-team-region="project"]';

  const LAUNCH_FALLBACKS = ['[data-team-tab-action="section-fold"][data-section="directs"]', '[data-team-tab-action="back"]', '#' + SWITCH_ID];

  function createTabFocus({ container, live, frame, openMenu, focusSearch, isNew = () => false }) {
    function keyOf(el) {
      const d = el.dataset || {};
      return { action: d.teamAction || '', tab: d.teamTabAction || '', member: d.memberId || '', team: d.teamId || '', channel: d.teamChannel || '', notice: d.teamNotice || '',
        project: d.projectId || '', session: d.sessionId || '' };
    }
    const FIELDS = ['action', 'tab', 'member', 'team', 'channel', 'notice', 'project', 'session'];
    function sameControl(el, key) {
      const k = keyOf(el);
      return FIELDS.every((field) => k[field] === key[field]);
    }
    function controls(key) { return Array.from(container().querySelectorAll(CONTROLS)).filter((el) => sameControl(el, key)); }
    function focusKey(el) {
      const key = { id: el.id || '', ...keyOf(el), nth: 0 };
      if (!key.id) key.nth = Math.max(0, controls(key).indexOf(el));
      return key;
    }
    function findControl(key) {
      const root = container();
      if (key.id) { const el = root.ownerDocument.getElementById(key.id); return el && root.contains(el) ? el : null; }
      const same = controls(key);
      return same[key.nth] || same[0] || null;
    }

    function capture() {
      const root = container();
      const doc = root.ownerDocument;
      const active = doc.activeElement;
      let key = null;
      const inside = Boolean(active && active !== doc.body && root.contains(active));
      if (inside && !active.closest(FRAME_REGIONS)) key = focusKey(active);
      else if (!active || active === doc.body) key = live().owedFocus;
      live().owedFocus = null;
      return { key, active, inside };
    }

    // Focus the person moved out of the view, or that is still on a node that stayed, is left alone.
    function restore({ key, active, inside }) {
      if (!key || (inside && active.isConnected)) return;
      const again = findControl(key);
      if (again && again.disabled) { live().owedFocus = key; return; }
      const root = container();
      const next = again || root.querySelector('#' + SWITCH_ID) || root.querySelector('button:not([disabled])');
      if (next && typeof next.focus === 'function') next.focus({ preventScroll: true });
    }

    // ---- the New views: where they were opened from, and whether the one a request came from is still open
    let launcher = null;
    let session = 0;
    const usable = (el) => Boolean(el && el.isConnected && !el.disabled && (typeof el.checkVisibility !== 'function' || el.checkVisibility()));
    function launcherOf(from) {
      const root = container();
      const el = from || root.ownerDocument.activeElement;
      if (!el || el === root.ownerDocument.body || !root.contains(el) || el.closest('[data-team-region="picker"]')) return null;
      return { el, key: el.matches(CONTROLS) ? focusKey(el) : null };
    }
    const newView = {
      track(was, next, from = null) { if (isNew(next) && next !== was) { session += 1; launcher = launcherOf(from) || (isNew(was) ? launcher : null); } },
      session: () => session,
      // True when the focus was placed.
      close() {
        session += 1;
        const root = container();
        const from = launcher;
        launcher = null;
        const again = from && from.key ? findControl(from.key) : null;
        const next = [again, from && from.el, ...LAUNCH_FALLBACKS.map((selector) => root.querySelector(selector))].find(usable);
        if (!next) return false;
        next.focus({ preventScroll: true });
        return true;
      },
    };

    function cycleRegions(back) {
      const f = frame();
      if (!f) return false;
      const doc = container().ownerDocument;
      const firstButton = (el) => el && el.querySelector('button:not([disabled]), [tabindex="0"]');
      const shown = (el) => typeof el.checkVisibility !== 'function' || el.checkVisibility();
      const regions = [
        { root: f.panel, target: () => (f.search.active() ? f.search.focusTarget() : f.panel.querySelector('[data-team-channel][aria-current="true"]') || firstButton(f.panel)) },
        { root: f.regions.notice, target: () => firstButton(f.regions.notice) },
        { root: f.shell.querySelector('[data-team-region="timeline"]'), target: () => f.timeline.focusTarget() },
        { root: f.shell.querySelector('[data-team-region="composer"]'), target: () => f.composer.focusTarget() },
        { root: f.picker && f.shell.querySelector('[data-team-region="picker"]'), target: () => f.picker.focusTarget() },
        { root: f.thread && f.thread.logRoot, target: () => f.thread.focusTarget() },
        { root: f.thread && f.thread.composerRoot, target: () => f.thread.composerTarget() },
        { root: f.project && f.shell.querySelector('[data-team-region="project"]'), target: () => f.project.focusTarget() },
      ].filter((region) => region.root && shown(region.root) && region.target());
      if (!regions.length) return false;
      const at = regions.findIndex((region) => region.root.contains(doc.activeElement));
      const next = regions[(at + (back ? -1 : 1) + regions.length) % regions.length];
      next.target().focus();
      return true;
    }

    // A dialog or a menu that is open keeps its keys.
    function covered() {
      const doc = container().ownerDocument;
      return live().menuOpen || live().notifyOpen
        || Array.from(doc.querySelectorAll('[aria-modal="true"], [role="menu"]')).some((el) => !el.closest('.hidden, [hidden], [inert], [aria-hidden="true"]'));
    }
    let said = null; // the polite line, outside every region a render replaces
    function say(text) {
      const root = container();
      if (!said || said.parentNode !== root) {
        said = Object.assign(root.ownerDocument.createElement('p'), { className: 'sr-only' });
        said.setAttribute('aria-live', 'polite');
        said.setAttribute('data-team-caughtup', '');
        root.appendChild(said);
      }
      said.textContent = '';
      const node = said;
      root.ownerDocument.defaultView.setTimeout(() => { node.textContent = text; }, 50); // a region new to the page is read once it holds still
    }
    function nextUnread(step) {
      const scope = (frame() && frame().panel) || container();
      // A folded section stands for the rows it hides: its head takes the focus, and its label says what waits inside.
      const folded = (el) => el.classList.contains('team-label-fold') && Boolean(el.parentElement.querySelector('.team-count'));
      const list = Array.from(scope.querySelectorAll('[data-team-channel], .team-label-fold[aria-expanded="false"]')).filter((el) => el.dataset.teamChannel !== undefined || folded(el));
      const here = container().ownerDocument.activeElement; // a head reached by this key: on from there
      const at = here && list.includes(here) && folded(here) ? list.indexOf(here) : list.findIndex((el) => el.getAttribute('aria-current') === 'true');
      for (let i = 1; i <= list.length; i += 1) {
        const from = at < 0 && step < 0 ? 0 : at;
        const row = list[(((from + step * i) % list.length) + list.length) % list.length];
        if (folded(row)) { if (row !== here) row.focus(); return; }
        if (row.dataset.unread === 'true' && row.getAttribute('aria-current') !== 'true') {
          row.click();
          const composer = frame() && frame().composer; // the row that had the focus is drawn anew: the next press needs a place to start
          if (composer) composer.focus();
          return;
        }
      }
      say(jt('team.log.caughtUp', 'No unread channels or direct messages'));
    }

    function onKeydown(event) {
      if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || covered()) return;
        event.preventDefault();
        nextUnread(event.key === 'ArrowUp' ? -1 : 1);
        return;
      }
      if (event.key === 'F6' && !event.ctrlKey && !event.altKey) {
        if (cycleRegions(event.shiftKey)) event.preventDefault();
        return;
      }
      const f = frame();
      if (f && (event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 'f' || event.key === 'F')) {
        event.preventDefault();
        // Row 259 (D4 A): Ctrl+Shift+F focuses Team-wide sidebar search from any surface; Ctrl+F opens inline find (Project Chat or Channel/DM), falling back to sidebar search.
        if (event.shiftKey) { focusSearch(event.target); return; }
        const shown = f.project;
        if (shown && typeof shown.openFind === 'function' && shown.openFind()) return;
        const cf = f.channelFind;
        if (cf && typeof cf.open === 'function' && cf.open()) return;
        focusSearch(event.target);
        return;
      }
      if (f && event.key === 'F3' && !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const cf = f.channelFind;
        if (cf && typeof cf.isOpen === 'function' && cf.isOpen()) {
          event.preventDefault();
          cf.step(event.shiftKey ? -1 : 1);
          return;
        }
        const shown = f.project;
        if (shown && typeof shown.stepFind === 'function' && shown.stepFind(event.shiftKey ? -1 : 1)) {
          event.preventDefault();
          return;
        }
      }
      const row = event.target && event.target.closest ? event.target.closest(NAV_ROWS) : null;
      if (row && event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        // The rows under a folded project or hidden region are not shown, so they are skipped.
        const scope = (f && f.panel) || container();
        const list = Array.from(scope.querySelectorAll(NAV_ROWS))
          .filter((el) => el === row || (!el.disabled && !el.closest('.team-proj[data-open="false"] .team-proj__kids') && !el.closest('[hidden]')));
        const index = list.indexOf(row) + (event.key === 'ArrowUp' ? -1 : 1);
        event.preventDefault();
        (list[Math.max(0, Math.min(index, list.length - 1))] || row).focus();
        return;
      }
      // Arrow keys on the switcher open its menu (the menu itself handles the keys once it is open).
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const target = event.target && event.target.closest ? event.target.closest('#' + SWITCH_ID) : null;
      if (!target || live().menuOpen) return;
      event.preventDefault();
      openMenu();
    }

    return { capture, restore, onKeydown, newView };
  }

  return { createTabFocus, SWITCH_ID, CONTROLS };
});
