/* renderer/features/renderer-dashboard-manager-state.js
 * The Home dashboard's state slices: the placeholder seed the first paint reads and the validated
 * appliers for the scheduler, calendar, home config and reminder payloads. Split out of
 * renderer-dashboard-manager.js (row 236 W2.3).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardManagerState = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  // The dashboard's state slices on `state`: the placeholder seed and the validated appliers for each
  // payload the shell bridge pushes. state: the renderer's app state object.
  function createStateAppliers(state) {
    // Placeholder slices so the first paint has shapes to read. The homeConfig
    // seed is deliberately NOT a complete config (no pins/showContextualTips):
    // isCompleteHomeConfig is how the pad writers and Settings tell it from the
    // user's real config, so they load first instead of writing over it.
    function seedDashboardState() {
      if (!asObject(state.scheduler)) {
        state.scheduler = { upcoming: [], running: [], generatedAt: '', relevant: false, lifecycle: null };
      }
      if (!asObject(state.homeConfig)) {
        state.homeConfig = {
          links: [],
          widgets: { order: [], hidden: [] },
          scratchpad: {
            notes: [{ id: 'note-1', title: jt('dashboard.scratchpad.actions.noteOne', 'Note 1'), text: '', updatedAt: '', appendLog: false }],
            activeNoteId: 'note-1',
            settings: { rows: 6, font: 'prose', captureMode: 'append', markdown: false, globalCapture: true },
          },
          calendar: { feeds: [], viewMode: 'agenda' },
          layout: { railWidth: 360 },
          focusMode: false,
        };
      }
      if (!asObject(state.proactive)) {
        state.proactive = { reminders: [], workspaceRoot: '', workspaceRootStatus: { state: 'missing', message: '' } };
      }
      state.homeJournal = asObject(state.homeJournal) || { entries: [] };
      if (!asObject(state.calendar)) {
        state.calendar = {
          generatedAt: '',
          windowStart: '',
          windowEnd: '',
          categories: [],
          instances: [],
          events: [],
          feeds: [],
        };
      }
    }

    function applySchedulerPayload(payload) {
      const source = asObject(payload);
      if (!source) {
        return state.scheduler;
      }
      state.scheduler = {
        upcoming: Array.isArray(source.upcoming) ? source.upcoming : [],
        running: Array.isArray(source.running) ? source.running : [],
        generatedAt: String(source.generatedAt || ''),
        relevant: source.relevant === true,
        lifecycle: asObject(source.lifecycle),
      };
      return state.scheduler;
    }

    function applyCalendarPayload(payload) {
      const source = asObject(payload);
      if (!source) {
        return state.calendar;
      }
      state.calendar = {
        generatedAt: String(source.generatedAt || ''),
        windowStart: String(source.windowStart || ''),
        windowEnd: String(source.windowEnd || ''),
        categories: Array.isArray(source.categories) ? source.categories : [],
        instances: Array.isArray(source.instances) ? source.instances : [],
        events: Array.isArray(source.events) ? source.events : [],
        feeds: Array.isArray(source.feeds) ? source.feeds : [],
      };
      return state.calendar;
    }

    // A mutation reaches Home twice with the same content: the service's
    // 'changed' push and the widget's invoke reply (only generatedAt differs).
    // Applies either way; reports whether the content moved, so the second
    // arrival skips a full repaint.
    let calendarContentKey = '';
    function applyCalendarChange(payload) {
      applyCalendarPayload(payload);
      const key = JSON.stringify({ ...state.calendar, generatedAt: '' });
      if (key === calendarContentKey) return false;
      calendarContentKey = key;
      return true;
    }

    function applyHomeConfigPayload(payload) {
      const source = asObject(payload);
      const scratchpad = asObject(source?.scratchpad);
      if (
        !source
        || !Array.isArray(source.links)
        || !asObject(source.widgets)
        || !scratchpad
        || !Array.isArray(scratchpad.notes)
        || typeof scratchpad.activeNoteId !== 'string'
        || !asObject(scratchpad.settings)
        || !Array.isArray(scratchpad.pins)
        || !asObject(source.calendar)
        || typeof source.focusMode !== 'boolean'
        || typeof source.showContextualTips !== 'boolean'
      ) {
        return state.homeConfig;
      }
      state.homeConfig = {
        links: source.links,
        widgets: source.widgets,
        // Daybook rail width. Passed through (not part of the required shape
        // above) so an older service payload cannot reject the whole config —
        // the daybook controller re-clamps an absent/garbage value to 360.
        layout: asObject(source.layout) || { railWidth: 360 },
        scratchpad,
        calendar: source.calendar,
        focusMode: source.focusMode,
        showContextualTips: source.showContextualTips,
        // Usage widget range (row 98); absent on a payload from an older service.
        ...(asObject(source.usageStats) ? { usageStats: source.usageStats } : {}),
      };
      return state.homeConfig;
    }

    function applyProactivePayload(payload) {
      const source = asObject(payload);
      const proactive = asObject(source?.proactive);
      if (!source || !proactive || !Array.isArray(proactive.reminders)) {
        return state.proactive;
      }
      state.proactive = {
        reminders: proactive.reminders.map((entry) => ({ ...entry })),
        workspaceRoot: String(source.toolsWorkspaceRoot || ''),
        workspaceRootStatus: asObject(source.workspaceRootStatus) || { state: 'missing', message: '' },
      };
      return state.proactive;
    }

    return {
      seedDashboardState: seedDashboardState,
      applySchedulerPayload: applySchedulerPayload,
      applyCalendarPayload: applyCalendarPayload,
      applyCalendarChange: applyCalendarChange,
      applyHomeConfigPayload: applyHomeConfigPayload,
      applyProactivePayload: applyProactivePayload,
    };
  }

  return { asObject: asObject, createStateAppliers: createStateAppliers };
});
