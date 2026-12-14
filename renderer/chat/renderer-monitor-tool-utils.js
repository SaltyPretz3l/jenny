(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererMonitorToolUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  function fallbackNormalizeString(value) {
    return String(value || '').trim();
  }

  const fallbackEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function normalizeMonitorMetadata(value, normalizeStringImpl) {
    const normalizeString = typeof normalizeStringImpl === 'function'
      ? normalizeStringImpl
      : fallbackNormalizeString;
    const monitor = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const events = Array.isArray(monitor.events)
      ? monitor.events
        .filter((event) => event && typeof event === 'object' && !Array.isArray(event))
        .map((event) => ({
          sequence: Number.isFinite(Number(event.sequence)) ? Number(event.sequence) : 0,
          stream: normalizeString(event.stream || 'stdout') || 'stdout',
          text: String(event.text || ''),
          timestamp: normalizeString(event.timestamp),
          elapsedMs: Number.isFinite(Number(event.elapsed_ms)) ? Number(event.elapsed_ms) : 0,
        }))
      : [];
    return {
      monitorId: normalizeString(monitor.monitor_id),
      description: normalizeString(monitor.description),
      state: normalizeString(monitor.state || 'running') || 'running',
      persistent: monitor.persistent === true,
      timeoutMs: Number.isFinite(Number(monitor.timeout_ms)) ? Number(monitor.timeout_ms) : 0,
      eventCount: Number.isFinite(Number(monitor.event_count)) ? Number(monitor.event_count) : events.length,
      // Producer drops plus lines Electron trimmed for retention (MON-13): both are missing from the card.
      droppedEventCount: [monitor.dropped_event_count, monitor.display_dropped_event_count]
        .reduce((total, value) => total + (Number.isFinite(Number(value)) ? Number(value) : 0), 0),
      terminalReason: normalizeString(monitor.terminal_reason),
      exitCode: monitor.exit_code != null && Number.isFinite(Number(monitor.exit_code)) ? Number(monitor.exit_code) : null,
      events,
    };
  }

  function renderMonitorPanelHtml(monitor, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const escapeHtml = typeof opts.escapeHtml === 'function'
      ? opts.escapeHtml
      : fallbackEscapeHtml;
    const description = monitor.description || opts.summary
      || jt('chat.toolShell.monitorDefaultTitle', 'Monitor');
    const timeoutLabel = monitor.timeoutMs > 0 ? `${Math.round(monitor.timeoutMs / 1000)}s` : '';
    const metaParts = [
      monitor.state,
      timeoutLabel ? jt('chat.toolShell.monitorTimeout', 'timeout {duration}', { duration: timeoutLabel }) : '',
      monitor.persistent ? jt('chat.toolShell.monitorPersistent', 'persistent') : '',
      jtn('chat.toolShell.monitorEventCount', monitor.eventCount, { count: monitor.eventCount }, '{count} event', '{count} events'),
      monitor.droppedEventCount > 0 ? jt('chat.toolShell.monitorDroppedCount', '{count} dropped', { count: monitor.droppedEventCount }) : '',
      monitor.terminalReason,
      monitor.exitCode != null ? jt('chat.toolShell.monitorExitCode', 'exit {code}', { code: monitor.exitCode }) : '',
    ].filter(Boolean);
    const eventLines = monitor.events.length
      ? monitor.events.map((event) => `
          <div class="tool-monitor-event" data-monitor-stream="${escapeHtml(event.stream)}">
            <span class="tool-monitor-event-stream">${escapeHtml(event.stream)}</span>
            <span class="tool-monitor-event-text">${escapeHtml(event.text)}</span>
          </div>
        `).join('')
      : `<div class="tool-call-empty">${escapeHtml(jt('chat.toolShell.noMonitorEvents', 'No monitor events recorded yet.'))}</div>`;
    return `
      <div class="tool-monitor-panel" data-monitor-state="${escapeHtml(monitor.state)}">
        <div class="tool-monitor-heading">
          <div class="tool-monitor-description">${escapeHtml(description)}</div>
          <div class="tool-monitor-meta">${escapeHtml(metaParts.join(' | '))}</div>
        </div>
        <div class="tool-monitor-events">
          ${eventLines}
        </div>
      </div>`;
  }

  return {
    normalizeMonitorMetadata,
    renderMonitorPanelHtml,
  };
});
