/**
 * renderer/shell/renderer-settings-changed-log.js
 *
 * Pure markup builder for the "Recent changes" view of Settings > Changed settings
 * (row 202, slice S2). Renders day-grouped change rows, Put back actions, and the
 * Clear confirm strip using only inventory primitives (actionButton, statusRow).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsChangedLog = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var escape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function whoLine(entry) {
    var page = entry.pageLabel;
    if (entry.who === 'jenny') return jt('settings.changed.whoJenny', '{page} · changed by Jenny', { page: page });
    if (entry.who === 'reset') return jt('settings.changed.whoReset', '{page} · put back by a reset', { page: page });
    if (entry.who === 'put_back') return jt('settings.changed.whoPutBack', '{page} · put back by you', { page: page });
    return jt('settings.changed.whoYou', '{page} · changed by you', { page: page });
  }

  function clearStripHtml(actionButton, clearRunning) {
    var title = jt('settings.changed.clearConfirmTitle', 'Clear the list of recent changes?');
    var body = jt('settings.changed.clearConfirmBody', 'Your settings stay as they are. Only this record of when they changed is removed.');
    return '<div class="projects-confirm" role="group" aria-label="' + escape(title) + '"><p><strong>' + escape(title) + '</strong></p>'
      + '<p>' + escape(body) + '</p>'
      + '<div class="settings-actions">'
      + actionButton({ id: 'changed-log-clear-confirm', label: jt('settings.changed.clear', 'Clear'), variant: 'danger', size: 'sm', disabled: clearRunning })
      + actionButton({ id: 'changed-log-clear-cancel', label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm', disabled: clearRunning })
      + '</div></div>';
  }

  function logRowHtml(entry, index, actionButton, busy) {
    var name = actionButton({
      plain: true,
      className: 'settings-row-link settings-changed-name',
      label: entry.label,
      dataset: { 'changed-jump': entry.settingId },
    });
    var title = jt('settings.changed.logValues', 'Was: {before}. Now: {after}.', { before: entry.beforeText, after: entry.afterText });
    var undo = entry.canPutBack
      ? actionButton({
        id: 'changed-log-putback-' + index,
        label: jt('settings.changed.putBack', 'Put back'),
        ariaLabel: jt('settings.changed.putBackAria', 'Put {label} back to {value}', { label: entry.label, value: entry.beforeText }),
        title: jt('settings.changed.putBackAria', 'Put {label} back to {value}', { label: entry.label, value: entry.beforeText }),
        variant: 'ghost',
        size: 'sm',
        disabled: busy,
        dataset: { 'changed-putback': entry.id },
      })
      : '';
    return '<div class="settings-changed-row settings-changed-row--log" data-changed-log-id="' + escape(entry.id) + '">'
      + '<span class="settings-changed-time">' + escape(entry.timeLabel) + '</span>'
      + '<div class="settings-changed-text"><span class="settings-changed-title">' + name + '</span>'
      + '<p class="settings-changed-where">' + escape(whoLine(entry)) + '</p></div>'
      + '<span class="settings-changed-values" title="' + escape(title) + '">'
      + '<span class="settings-changed-default">' + escape(entry.beforeText) + '</span>'
      + '<span class="settings-changed-arrow" aria-hidden="true">→</span>'
      + '<span class="settings-changed-now">' + escape(entry.afterText) + '</span></span>'
      + '<span class="settings-changed-undo">' + undo + '</span></div>';
  }

  function buildRecentChangesHtml(options) {
    var o = options || {};
    var model = o.model || { entries: [], days: [], count: 0 };
    var status = o.status || 'ok';
    var actionButton = o.actionButton;
    var statusRow = o.statusRow;
    var busy = Boolean(o.busy);
    var clearOpen = Boolean(o.clearOpen);
    var clearRunning = Boolean(o.clearRunning);
    var message = String(o.message || '');

    var content;
    if (status === 'pending' && model.count === 0) {
      content = statusRow({ tone: 'pending', message: jt('settings.changed.logLoading', 'Loading recent changes…'), spinner: true, compact: true });
    } else if (status === 'error' && model.count === 0) {
      content = statusRow({ tone: 'warning', message: jt('settings.changed.logError', "Couldn't load recent changes."), compact: true })
        + '<div class="settings-actions">' + actionButton({ id: 'changed-log-retry', label: jt('settings.changed.retry', 'Try again'), size: 'sm' }) + '</div>';
    } else if (model.count === 0) {
      content = '<p class="settings-note settings-changed-empty-log">' + escape(jt('settings.changed.logEmpty', 'No changes recorded yet.')) + '</p>';
    } else {
      var idx = 0;
      content = model.days.map(function (day) {
        var rows = day.entries.map(function (entry) {
          var html = logRowHtml(entry, idx, actionButton, busy);
          idx += 1;
          return html;
        }).join('');
        return '<h5 class="settings-changed-day">' + escape(day.dayLabel) + '</h5>' + rows;
      }).join('');
    }

    var clearBtn = actionButton({
      id: 'changed-log-clear',
      label: jt('settings.changed.clear', 'Clear'),
      variant: 'ghost',
      size: 'sm',
      disabled: model.count === 0 || clearRunning || busy,
    });

    return '<div class="settings-group settings-group--flush settings-changed-log" role="group" aria-labelledby="changedRecentHeading">'
      + '<div class="settings-group-bar"><h4 class="settings-group-heading" id="changedRecentHeading">'
      + escape(jt('settings.changed.recentHeading', 'Recent changes')) + '</h4>' + clearBtn + '</div>'
      + '<p class="settings-group-copy">'
      + escape(jt('settings.changed.recentDescription', 'What changed in Settings and when, newest first. Jenny keeps the last 200 changes or 30 days, whichever is fewer.')) + '</p>'
      + (clearOpen && model.count > 0 ? clearStripHtml(actionButton, clearRunning) : '')
      + (message ? statusRow({ tone: 'danger', message: message, compact: true, ariaLive: 'polite' }) : '')
      + content
      + '<p class="settings-note settings-changed-foot">'
      + escape(jt('settings.changed.recentFoot', 'Changes made outside Settings, such as in Quick Settings or the message box, are not recorded here. They still show under "Different from default".')) + '</p>'
      + '</div>';
  }

  return { buildRecentChangesHtml: buildRecentChangesHtml };
});
