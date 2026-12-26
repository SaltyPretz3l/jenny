/* renderer/chat/renderer-subagent-monitor-tabs.js -- the helper detail's Overview | Transcript | Diff tabs (row 257 2C, UMD).

   Loaded lazily by the monitor controller (like renderer-subagent-controls.js); the view reads it at call time and shows the
   Overview alone while it is not there yet. A child has the tabs when it has a transcript, is live or has its own chat; Diff is always one of
   them, enabled for a helper that writes (an `access` of write, or a worktree; its edits are renderer-subagent-edits.js's) and disabled, with the reason, for one that reads. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/segmented-control'), require('../../shared/string-utils'));
    return;
  }
  root.rendererSubagentMonitorTabs = factory(root.inventorySegmentedControl || null, root.stringUtils || {});
})(typeof globalThis !== 'undefined' ? globalThis : this, function (segmentedControl, stringUtils) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = stringUtils.escapeHtml;

  const VIEWS = ['overview', 'transcript', 'diff'];

  // A running child gets the tabs before its first entry, so they do not appear mid-run; so does a helper whose own
  // chat is still to be read (it has a session or work id, and that chat was not cleared).
  const hasTabs = (child) => Boolean(child) && (child.transcript?.length > 0 || !child.terminal
    || Boolean((child.helperSessionId || child.helperId) && !child.pruned));
  const writes = (child) => Boolean(child) && (child.access === 'write' || Boolean(child.worktree));
  const readOnlyReason = () => jt('chat.subagentMonitor.diffReadOnly', 'This helper can only read, so it has no changes.');

  // The tab a child shows: the chosen one, Overview when it has no tabs or its Diff is not available.
  function viewOf(child, views) {
    if (!hasTabs(child)) return 'overview';
    const chosen = views && typeof views.get === 'function' ? views.get(child.key) : '';
    return chosen === 'diff' && !writes(child) ? 'overview' : (VIEWS.includes(chosen) ? chosen : 'overview');
  }

  function viewSwitch(child, current) {
    if (!hasTabs(child)) return '';
    const canDiff = writes(child);
    return segmentedControl?.({
      id: 'subagent-view',
      ariaLabel: jt('chat.subagentMonitor.viewAriaLabel', 'Helper view'),
      value: current,
      className: 'subagent-view-switch',
      dataset: { 'subagent-view': child.key },
      options: [
        { value: 'overview', label: jt('chat.subagentMonitor.viewOverview', 'Overview') },
        { value: 'transcript', label: jt('chat.subagentMonitor.viewTranscript', 'Transcript') },
        { value: 'diff', label: jt('chat.subagentMonitor.viewDiff', 'Diff'), disabled: !canDiff, ...(canDiff ? {} : { tooltip: readOnlyReason() }) },
      ],
    }) || '';
  }

  // The Diff tab: the helper's worktree section (`worktreeSection` is the view's own), or one sentence saying why there is none.
  function renderDiff(child, worktreeSection) {
    if (!writes(child)) return `<p class="subagent-step-note">${escapeHtml(readOnlyReason())}</p>`;
    return worktreeSection(child)
      || `<p class="subagent-step-note">${escapeHtml(jt('chat.subagentMonitor.diffNone', 'No changes recorded for this helper yet.'))}</p>`;
  }

  return { VIEWS, hasTabs, readOnlyReason, renderDiff, viewOf, viewSwitch, writes };
});
