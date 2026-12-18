/**
 * renderer/shell/renderer-settings-changed-section.js
 *
 * The "Changed settings" page (row 202, slice S1): draws a ready-made model
 * (which settings differ from their defaults) and handles its clicks. It decides
 * nothing about what is listed and reads or writes no store: the caller passes
 * the model and the callbacks (reveal, revert, copy, retry).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsChangedSection = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  var escape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  var logViewModule = (typeof globalThis !== 'undefined' && globalThis.rendererSettingsChangedLog)
    || (typeof require === 'function' ? require('./renderer-settings-changed-log.js') : null);
  var COPIED_MS = 2000;

  function reasonOf(error) {
    if (error && typeof error.message === 'string' && error.message) return error.message;
    return String(error == null ? '' : error);
  }

  function createChangedSettingsPage(deps) {
    var d = deps || {};
    var host = d.host;
    var actionButton = d.inventory.actionButton;
    var statusRow = d.inventory.statusRow;
    var rawSegmented = d.inventory.segmentedControl;
    var segmentedControl = typeof rawSegmented === 'function' ? rawSegmented : (rawSegmented && rawSegmented.segmentedControl);
    var initSegmented = (rawSegmented && rawSegmented.initSegmentedHandlers) || (segmentedControl && segmentedControl.initSegmentedHandlers);
    var buildRecentHtml = (d.logView && d.logView.buildRecentChangesHtml)
      || (logViewModule && logViewModule.buildRecentChangesHtml)
      || null;
    var hasRecentView = typeof d.getRecentModel === 'function' && typeof segmentedControl === 'function' && typeof buildRecentHtml === 'function';
    var setTimer = d.setTimer || function (fn, ms) { return globalThis.setTimeout(fn, ms); };
    var clearTimer = d.clearTimer || function (id) { globalThis.clearTimeout(id); };

    var activeView = 'defaults';
    var uninstallSegmented = null;
    var summaryMessage = '';
    var resetMessage = '';
    var logMessage = '';
    var copied = false;
    var copyTimer = null;
    var resetOpen = false;
    var resetRunning = false;
    var revertRunning = false;
    var clearOpen = false;
    var clearRunning = false;
    var putBackRunning = false;
    var lastHtml = null;
    var disposed = false;

    function switchHtml() {
      if (!hasRecentView) return '';
      return '<div class="settings-changed-switch" data-changed-switch>' + segmentedControl({
        id: 'changesViewSwitch',
        ariaLabel: jt('settings.changed.viewSwitchAria', 'What to show'),
        value: activeView,
        options: [
          { value: 'defaults', label: jt('settings.changed.tabDefaults', 'Different from default') },
          { value: 'recent', label: jt('settings.changed.tabRecent', 'Recent changes') },
        ],
      }) + '</div>';
    }

    host.innerHTML = '<div class="settings-card-header"><h3 data-changed-heading tabindex="-1">'
      + escape(jt('settings.changed.title', 'Changed settings')) + '</h3></div>'
      + '<p class="settings-copy">' + escape(jt('settings.changed.description', 'Every setting that is not the way Jenny ships it. Click a name to go to it.')) + '</p>'
      + switchHtml()
      + '<div class="settings-changed-body" data-changed-body></div>';
    var heading = host.querySelector('[data-changed-heading]');
    var body = host.querySelector('[data-changed-body]');

    // ── markup ──────────────────────────────────────────────────────────

    function danger(message) {
      return statusRow({ tone: 'danger', message: message, compact: true, ariaLive: 'polite' });
    }

    function rowHtml(entry) {
      var tag = entry.restart
        ? '<span class="settings-field-meta"><span class="settings-field-tag" data-tone="restart">'
          + escape(jt('settings.field.tagRestart', 'Restart to apply')) + '</span></span>'
        : '';
      var name = actionButton({
        plain: true,
        className: 'settings-row-link settings-changed-name',
        label: entry.label,
        dataset: { 'changed-jump': entry.id },
      });
      var title = jt('settings.changed.values', 'Default: {default}. Now: {value}.', { default: entry.defaultText, value: entry.valueText });
      return '<div class="settings-changed-row" data-changed-id="' + escape(entry.id) + '"' + (entry.reason ? ' data-unavailable="true"' : '') + '>'
        + '<div class="settings-changed-text"><span class="settings-changed-title">' + name + tag + '</span>'
        + (entry.reason ? '<p class="settings-field-reason">' + escape(entry.reason) + '</p>' : '') + '</div>'
        + '<span class="settings-changed-values" title="' + escape(title) + '">'
        + '<span class="settings-changed-default">' + escape(entry.defaultText) + '</span>'
        + '<span class="settings-changed-arrow" aria-hidden="true">→</span>'
        + '<span class="settings-changed-now">' + escape(entry.valueText) + '</span></span>'
        + '<span class="settings-field-revert-slot">' + (typeof d.revertHtml === 'function' ? d.revertHtml(entry) : '') + '</span></div>';
    }

    function groupHtml(group) {
      return '<div class="settings-group settings-changed-group" role="group" data-changed-page="' + escape(group.page) + '" aria-label="' + escape(group.label) + '">'
        + '<h4 class="settings-group-heading">' + escape(group.label) + '<span class="settings-changed-count">' + group.entries.length + '</span></h4>'
        + '<div class="settings-changed-rows">' + group.entries.map(rowHtml).join('') + '</div></div>';
    }

    function countText(model, limits) {
      var n = { count: model.count };
      if (limits === 'pending') {
        return model.count === 1
          ? jt('settings.changed.countSoFarOne', '{count} setting differs from its default so far', n)
          : jt('settings.changed.countSoFarMany', '{count} settings differ from their defaults so far', n);
      }
      return model.count === 1
        ? jt('settings.changed.countOne', '{count} setting differs from its default', n)
        : jt('settings.changed.countMany', '{count} settings differ from their defaults', n);
    }

    function resetLabel(model) {
      if (model.resettable === model.count && model.count > 1) {
        return jt('settings.changed.resetAll', 'Reset all {count} settings', { count: model.count });
      }
      return model.resettable === 1
        ? jt('settings.changed.resetSomeOne', 'Reset {count} setting', { count: 1 })
        : jt('settings.changed.resetSomeMany', 'Reset {count} settings', { count: model.resettable });
    }

    function names(entries) { return entries.map(function (entry) { return entry.label; }).join(', '); }

    function stripHtml(model) {
      var able = model.entries.filter(function (entry) { return !entry.reason; });
      var stuck = model.entries.filter(function (entry) { return entry.reason; });
      var restart = able.filter(function (entry) { return entry.descriptor && entry.descriptor.restartRequired === true; });
      var title = model.resettable === 1
        ? jt('settings.changed.confirmTitleOne', 'Put {count} setting back to its default?', { count: 1 })
        : jt('settings.changed.confirmTitleMany', 'Put {count} settings back to their defaults?', { count: model.resettable });
      var lines = [jt('settings.changed.confirmBody', 'Each one goes back to the way Jenny ships it. This cannot be undone: to get a value back you set it again by hand.')];
      if (stuck.length) {
        lines.push(stuck.length === 1
          ? jt('settings.changed.confirmStuckOne', '{count} setting stays as it is, because it cannot be changed right now: {names}.', { count: 1, names: names(stuck) })
          : jt('settings.changed.confirmStuckMany', '{count} settings stay as they are, because they cannot be changed right now: {names}.', { count: stuck.length, names: names(stuck) }));
      }
      if (restart.length) lines.push(jt('settings.changed.confirmRestart', '{names} changes back after a restart.', { names: names(restart) }));
      var label = resetLabel(model);
      return '<div class="projects-confirm" role="group" aria-label="' + escape(title) + '"><p><strong>' + escape(title) + '</strong></p>'
        + lines.map(function (line) { return '<p>' + escape(line) + '</p>'; }).join('')
        + '<div class="settings-actions">'
        + actionButton({ id: 'changed-reset-confirm', label: label, variant: 'danger', size: 'sm', disabled: resetRunning })
        + actionButton({ id: 'changed-reset-cancel', label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm', disabled: resetRunning })
        + '</div></div>';
    }

    function limitsHtml(limits) {
      if (limits !== 'pending' && limits !== 'error') return '';
      var line = limits === 'pending'
        ? statusRow({ tone: 'pending', message: jt('settings.changed.limitsPending', 'Checking the Limits page…'), spinner: true, compact: true })
        : statusRow({ tone: 'warning', message: jt('settings.changed.limitsError', "Couldn't check the Limits page, so its settings are not in this list."), compact: true })
          + '<div class="settings-actions">' + actionButton({ id: 'changed-retry', label: jt('settings.changed.retry', 'Try again'), size: 'sm' }) + '</div>';
      return '<div class="settings-group settings-changed-group settings-changed-pending" role="group"><h4 class="settings-group-heading">'
        + escape(jt('settings.changed.limitsHeading', 'Limits')) + '</h4>' + line + '</div>';
    }

    function resetHtml(model, limits) {
      var pending = limits === 'pending';
      return '<div class="settings-group settings-changed-reset" role="group"><h4 class="settings-group-heading">'
        + escape(jt('settings.changed.resetHeading', 'Reset')) + '</h4><div class="settings-actions">'
        + actionButton({
          id: 'changed-reset',
          label: resetLabel(model),
          disabled: pending || model.resettable === 0 || resetRunning,
          title: pending ? jt('settings.changed.resetWait', 'Wait until the Limits page has been checked.') : '',
        })
        + '</div>' + (resetOpen ? stripHtml(model) : '') + (resetMessage ? danger(resetMessage) : '') + '</div>';
    }

    function footHtml() {
      return '<p class="settings-note settings-changed-foot">' + escape(jt('settings.changed.foot',
        'Not in this list: per-model tuning, API providers, MCP connections, skills, Home links and Team settings, and the folders and program paths on the Editor and Tools pages. They have no single default to compare with. API keys are never shown.')) + '</p>';
    }

    function bodyHtml(model, limits) {
      if (model.count === 0 && limits === 'ok') {
        return '<p class="settings-note settings-changed-empty">'
          + escape(jt('settings.changed.empty', 'Nothing is changed. Every setting on these pages is the way Jenny ships it.')) + '</p>' + footHtml();
      }
      var copyButton = actionButton({
        id: 'changed-copy',
        label: copied ? jt('settings.changed.copied', 'Copied') : jt('settings.changed.copy', 'Copy as text'),
        variant: 'ghost',
        size: 'sm',
        className: 'settings-changed-copy',
        disabled: limits === 'pending' || model.count === 0,
      });
      return '<div class="settings-group settings-group--flush settings-changed-summary" role="group" aria-labelledby="changedSummaryHeading">'
        + '<div class="settings-group-bar"><h4 class="settings-group-heading" id="changedSummaryHeading">' + escape(countText(model, limits)) + '</h4>' + copyButton + '</div>'
        + (summaryMessage ? danger(summaryMessage) : '') + '</div>'
        + model.groups.map(groupHtml).join('')
        + limitsHtml(limits)
        + (model.count > 0 ? resetHtml(model, limits) : '')
        + footHtml();
    }

    // ── render ──────────────────────────────────────────────────────────

    function escapeAttr(value) {
      return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }

    function focusSelector(active) {
      if (!active || !body.contains(active)) return '';
      var putback = active.getAttribute('data-changed-putback');
      if (putback) return '[data-changed-putback="' + escapeAttr(putback) + '"]';
      var action = active.getAttribute('data-action');
      if (action) return '[data-action="' + escapeAttr(action) + '"]';
      var jump = active.getAttribute('data-changed-jump');
      return jump ? '[data-changed-jump="' + escapeAttr(jump) + '"]' : '';
    }

    function render() {
      if (disposed) return;
      var html;
      if (activeView === 'recent' && hasRecentView) {
        var recentModel = d.getRecentModel();
        if (recentModel.count === 0) clearOpen = false;
        html = buildRecentHtml({
          model: recentModel,
          status: typeof d.getLogStatus === 'function' ? d.getLogStatus() : 'ok',
          actionButton: actionButton,
          statusRow: statusRow,
          busy: putBackRunning || resetRunning || revertRunning || clearRunning,
          clearOpen: clearOpen,
          clearRunning: clearRunning,
          message: logMessage,
        });
      } else {
        var model = d.getModel();
        if (model.resettable === 0) resetOpen = false;
        html = bodyHtml(model, d.getLimitsStatus());
      }
      if (html === lastHtml) return;
      var keep = focusSelector(host.ownerDocument.activeElement);
      lastHtml = html;
      body.innerHTML = html;
      var again = keep ? body.querySelector(keep) : null;
      if (again && typeof again.focus === 'function') again.focus();
    }

    function focusEl(el) { if (el && typeof el.focus === 'function') el.focus(); }
    function focusAction(id) { focusEl(host.querySelector('[data-action="' + id + '"]')); }

    // ── interactions ────────────────────────────────────────────────────

    function succeeded() {
      summaryMessage = '';
      resetMessage = '';
      if (typeof d.onChanged === 'function') d.onChanged();
    }

    function onRevertClick(button) {
      if (button.disabled || button.getAttribute('aria-disabled') === 'true' || revertRunning || resetRunning) return;
      var id = button.getAttribute('data-setting-revert');
      var entries = d.getModel().entries;
      var index = entries.findIndex(function (entry) { return entry.id === id; });
      if (index < 0) return;
      var entry = entries[index];
      var neighbours = [entries[index + 1], entries[index - 1]].filter(Boolean).map(function (e) { return e.id; });
      revertRunning = true;
      var attempt;
      try { attempt = Promise.resolve(d.revert(entry)); } catch (error) { attempt = Promise.reject(error); }
      attempt.then(function () {
        revertRunning = false;
        if (disposed) return;
        succeeded();
        render();
        var target = null;
        neighbours.some(function (nid) {
          target = Array.prototype.find.call(host.querySelectorAll('[data-changed-jump]'), function (el) { return el.getAttribute('data-changed-jump') === nid; });
          return Boolean(target);
        });
        focusEl(target || heading);
      }, function (error) {
        revertRunning = false;
        if (disposed) return;
        summaryMessage = jt('settings.changed.revertFailed', "Couldn't put back {label}: {message}", { label: entry.label, message: reasonOf(error) });
        render();
      });
    }

    function onCopyClick() {
      var attempt;
      try { attempt = Promise.resolve(d.copy(d.copyText())); } catch (error) { attempt = Promise.reject(error); }
      attempt.then(function () {
        if (disposed) return;
        summaryMessage = '';
        copied = true;
        if (copyTimer !== null) clearTimer(copyTimer);
        copyTimer = setTimer(function () {
          copyTimer = null;
          copied = false;
          render();
        }, COPIED_MS);
        render();
        focusAction('changed-copy');
      }, function () {
        if (disposed) return;
        copied = false;
        summaryMessage = jt('settings.changed.copyFailed', "Couldn't copy. Select the list and copy it by hand.");
        render();
        focusAction('changed-copy');
      });
    }

    function closeStrip() {
      resetOpen = false;
      render();
      focusAction('changed-reset');
    }

    async function runReset() {
      if (resetRunning) return;
      var todo = d.getModel().entries.filter(function (entry) { return !entry.reason; });
      resetRunning = true;
      render();
      var done = 0;
      var failure = null;
      for (var i = 0; i < todo.length && !failure && !disposed; i += 1) {
        try {
          await d.revert(todo[i]);
          done += 1;
        } catch (error) {
          failure = { entry: todo[i], error: error };
        }
      }
      resetRunning = false;
      if (disposed) return;
      resetOpen = false;
      if (!failure) {
        succeeded();
        render();
        focusEl(heading);
        return;
      }
      resetMessage = jt('settings.changed.resetPartial', 'Put back {done} of {total}. {label} could not be changed: {message}',
        { done: done, total: todo.length, label: failure.entry.label, message: reasonOf(failure.error) });
      if (typeof d.onChanged === 'function') d.onChanged();
      render();
      focusAction('changed-reset');
    }

    function setView(next) {
      if (!hasRecentView || (next !== 'defaults' && next !== 'recent') || next === activeView) return;
      activeView = next;
      resetOpen = false;
      clearOpen = false;
      logMessage = '';
      if (typeof d.onViewChange === 'function') d.onViewChange(activeView);
      render();
    }

    function closeClearStrip() {
      clearOpen = false;
      render();
      focusAction('changed-log-clear');
    }

    function onPutBackClick(button) {
      if (button.disabled || putBackRunning || resetRunning || revertRunning || clearRunning || typeof d.putBack !== 'function') return;
      var id = button.getAttribute('data-changed-putback');
      var entries = (d.getRecentModel().entries) || [];
      var entry = entries.find(function (item) { return item.id === id; });
      if (!entry || !entry.canPutBack) return;
      putBackRunning = true;
      logMessage = '';
      render();
      var attempt;
      try { attempt = Promise.resolve(d.putBack(entry)); } catch (error) { attempt = Promise.reject(error); }
      attempt.then(function () {
        putBackRunning = false;
        if (disposed) return;
        succeeded();
        render();
        focusEl(host.querySelector('[data-changed-log-id] [data-changed-jump]') || heading);
      }, function (error) {
        putBackRunning = false;
        if (disposed) return;
        logMessage = jt('settings.changed.putBackFailed', "Couldn't put back {label}: {message}", { label: entry.label, message: reasonOf(error) });
        render();
      });
    }

    function runClearLog() {
      if (clearRunning || typeof d.clearLog !== 'function') return;
      clearRunning = true;
      logMessage = '';
      render();
      var attempt;
      try { attempt = Promise.resolve(d.clearLog()); } catch (error) { attempt = Promise.reject(error); }
      attempt.then(function () {
        clearRunning = false;
        if (disposed) return;
        clearOpen = false;
        succeeded();
        render();
        focusEl(heading);
      }, function (error) {
        clearRunning = false;
        if (disposed) return;
        clearOpen = false;
        logMessage = jt('settings.changed.clearFailed', "Couldn't clear recent changes: {message}", { message: reasonOf(error) });
        render();
        focusAction('changed-log-clear');
      });
    }

    function onSegmentedChange(event) {
      var detail = event && event.detail;
      if (!detail || detail.id !== 'changesViewSwitch') return;
      setView(detail.value);
    }

    function onClick(event) {
      var target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      var putback = target.closest('[data-changed-putback]');
      if (putback && host.contains(putback)) {
        event.stopPropagation();
        onPutBackClick(putback);
        return;
      }
      var back = target.closest('[data-setting-revert]');
      if (back && host.contains(back)) {
        event.stopPropagation();
        onRevertClick(back);
        return;
      }
      var jump = target.closest('[data-changed-jump]');
      if (jump && host.contains(jump)) {
        d.reveal(jump.getAttribute('data-changed-jump'));
        return;
      }
      var button = target.closest('[data-action]');
      if (!button || !host.contains(button) || button.disabled) return;
      var action = button.getAttribute('data-action');
      if (action === 'changed-copy') onCopyClick();
      else if (action === 'changed-retry') d.retryLimits();
      else if (action === 'changed-log-retry') { if (typeof d.retryLog === 'function') d.retryLog(); }
      else if (action === 'changed-log-clear') {
        if (clearOpen || clearRunning) return;
        clearOpen = true;
        logMessage = '';
        render();
        focusAction('changed-log-clear-cancel');
      } else if (action === 'changed-log-clear-cancel') {
        if (!clearRunning) closeClearStrip();
      } else if (action === 'changed-log-clear-confirm') {
        runClearLog();
      } else if (action === 'changed-reset') {
        if (resetOpen || resetRunning) return;
        resetOpen = true;
        resetMessage = '';
        render();
        focusAction('changed-reset-cancel');
      } else if (action === 'changed-reset-cancel') {
        if (!resetRunning) closeStrip();
      } else if (action === 'changed-reset-confirm') {
        runReset();
      }
    }

    function onKeydown(event) {
      if (event.key !== 'Escape') return;
      var target = event.target;
      if (!target || typeof target.closest !== 'function' || !target.closest('.projects-confirm')) return;
      if (activeView === 'recent' && clearOpen && !clearRunning) {
        event.stopPropagation();
        closeClearStrip();
      } else if (activeView === 'defaults' && resetOpen && !resetRunning) {
        event.stopPropagation();
        closeStrip();
      }
    }

    if (hasRecentView && typeof initSegmented === 'function' && host.ownerDocument && !host.ownerDocument.__invSegmentedHandlersInstalled) {
      uninstallSegmented = initSegmented(host) || null;
    }
    host.addEventListener('click', onClick);
    host.addEventListener('keydown', onKeydown);
    host.addEventListener('inv-segmented-change', onSegmentedChange);

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof uninstallSegmented === 'function') uninstallSegmented();
      uninstallSegmented = null;
      host.removeEventListener('click', onClick);
      host.removeEventListener('keydown', onKeydown);
      host.removeEventListener('inv-segmented-change', onSegmentedChange);
      if (copyTimer !== null) clearTimer(copyTimer);
      copyTimer = null;
    }

    return { render: render, dispose: dispose, getView: function () { return activeView; } };
  }

  return {
    createChangedSettingsPage: createChangedSettingsPage,
  };
});
