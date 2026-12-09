'use strict';

const { t } = require('../i18n-main');
const {
  isReminderDue,
  reminderDueAt,
} = require('../shell-config-followups-schema');
const { normalizeNotificationSettings } = require('../shell-config-notifications-schema');

const MAX_FAILURE_MESSAGES = 32;

function createReminderNotifier({
  isAppMuted = () => false,
  getShellConfigService,
  getMainWindow,
  notificationFactory,
  isSupported,
  isEnabled = () => true,
  sendBridgeEvent,
  log,
  // Row 85 (D4): a due `action: "jenny_turn"` reminder goes to this port
  // instead of the toast, after lastFiredAt/lastDueAt are persisted. The port
  // returns { handled: false } (flag off, no Jenny chat) to fall back to the
  // plain toast, so a check degrades to a notification, never to an action.
  onJennyTurnDue = null,
  holdJennyTurn = () => false, // a paused Jenny chat keeps a due one-off check unpersisted until Resume (Q5)
  // Called after a fired time is saved: Home's reminder list hears of a change only through a push, so a
  // done one-off would keep its Turn off until a reload (gate run 2026-12-08). A throw is logged, never raised.
  onRemindersPersisted = () => {},
  powerMonitor = null,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  intervalMs = 30000,
} = {}) {
  const snoozedUntilById = new Map();
  const loggedFailureMessages = new Set();
  let timer = null;
  let firstTickAfterStart = false;
  let observedConfigService = null;
  let observedMainWindow = null;
  let observedWebContents = null;
  let loadFinishedListener = null;
  let rendererReadyAfterMs = null;
  let unsupportedLogged = false;

  function logFailure(event, error) {
    const message = String(error?.message || error).slice(0, 240);
    const key = `${event}:${message}`;
    if (loggedFailureMessages.has(key)) return;
    if (loggedFailureMessages.size >= MAX_FAILURE_MESSAGES) {
      loggedFailureMessages.delete(loggedFailureMessages.values().next().value);
    }
    loggedFailureMessages.add(key);
    try {
      log('WARN', event, { message });
    } catch (_logError) {
      // A diagnostic sink failure must not escape the synchronous poller.
    }
  }

  function openReminder(reminderId) {
    const mainWindow = getMainWindow?.();
    if (!mainWindow || mainWindow.isDestroyed?.()) return;
    if (mainWindow.isMinimized?.()) mainWindow.restore?.();
    mainWindow.focus?.();
    sendBridgeEvent('reminders.onOpen', { id: reminderId });
  }

  function isMainWindowFocused() {
    try {
      const mainWindow = getMainWindow?.();
      if (!mainWindow || mainWindow.isDestroyed?.()) return false;
      if (mainWindow.isMinimized?.() === true) return false;
      if (mainWindow.isVisible?.() === false) return false;
      return mainWindow.isFocused?.() === true;
    } catch (_error) {
      return false;
    }
  }

  function readNotificationSettings() {
    try {
      return normalizeNotificationSettings(
        getShellConfigService?.()?.getWindowUiState?.()?.notifications
      );
    } catch (error) {
      logFailure('reminder_notifier.settings_failed', error);
      return normalizeNotificationSettings(null);
    }
  }

  function logInfo(event, details) {
    try {
      log('INFO', event, details);
    } catch (_logError) {
      // A diagnostic sink failure must not escape the synchronous poller.
    }
  }

  function showNotification(title, body, reminderId) {
    // The OS toast honours windowUi.notifications (master switch, reminders
    // category, sound); the in-app reminders.onFired event is unaffected.
    // Every decision leaves a log line so a missing toast can be diagnosed.
    const settings = readNotificationSettings();
    if (isEnabled() !== true) return logInfo('reminder_notifier.suppressed', { reason: 'flag_off' });
    if (settings.enabled === false) return logInfo('reminder_notifier.suppressed', { reason: 'disabled' });
    if (settings.categories.reminders === false) return logInfo('reminder_notifier.suppressed', { reason: 'category_off' });
    // "Only when Jenny is in the background" covers reminders too: the in-app
    // reminders.onFired surface already shows a due reminder in a focused window.
    if (settings.onlyWhenUnfocused === true && isMainWindowFocused()) {
      return logInfo('reminder_notifier.suppressed', { reason: 'focused' });
    }
    try {
      if (isSupported() !== true) {
        if (!unsupportedLogged) {
          unsupportedLogged = true;
          try {
            log('WARN', 'reminder_notifier.unsupported', {});
          } catch (_logError) {
            // A diagnostic sink failure must not escape the synchronous poller.
          }
        }
        return;
      }
    } catch (error) {
      logFailure('reminder_notifier.notification_failed', error);
      return;
    }
    try {
      const notification = notificationFactory({ title, body, silent: settings.sound !== true || isAppMuted() });
      notification?.on?.('click', () => openReminder(reminderId));
      notification?.show?.();
      logInfo('reminder_notifier.shown', { silent: settings.sound !== true });
    } catch (error) {
      logFailure('reminder_notifier.notification_failed', error);
    }
  }

  function announcePersisted() {
    try { onRemindersPersisted(); } catch (error) { logFailure('reminder_notifier.announce_failed', error); }
  }

  function fireReminder(service, reminder, firedAt, extra = {}, persist = true) {
    if (persist) {
      service.upsertReminder({ ...reminder, lastFiredAt: firedAt });
      announcePersisted();
    }
    snoozedUntilById.delete(String(reminder.id || ''));
    sendBridgeEvent('reminders.onFired', {
      id: String(reminder.id || ''),
      label: String(reminder.label || ''),
      prompt: String(reminder.prompt || ''),
      firedAt,
      ...extra,
    });
  }

  function isHeld(reminder) {
    try { return holdJennyTurn(reminder) === true; } catch (_error) { return false; }
  }

  function fireJennyTurn(service, reminder, nowMs, firedAt) {
    const dueAtMs = reminderDueAt(reminder, nowMs) ?? nowMs;
    const stored = { ...reminder, lastFiredAt: firedAt, lastDueAt: new Date(dueAtMs).toISOString() };
    // Persist first: a crash after this line loses at most one occurrence and
    // never runs it twice (the port's idempotency key covers a re-entry too).
    service.upsertReminder(stored);
    announcePersisted();
    let result = null;
    try {
      result = typeof onJennyTurnDue === 'function'
        ? onJennyTurnDue(stored, dueAtMs)
        : null;
    } catch (error) {
      logFailure('reminder_notifier.jenny_turn_failed', error);
    }
    if (result?.handled === true) return;
    showNotification(String(reminder.label || ''), String(reminder.prompt || ''), String(reminder.id || ''));
    fireReminder(service, stored, firedAt, {}, false);
  }

  function clearRendererReadinessObservation() {
    if (loadFinishedListener) {
      observedWebContents?.removeListener?.('did-finish-load', loadFinishedListener);
    }
    observedMainWindow = null;
    observedWebContents = null;
    loadFinishedListener = null;
    rendererReadyAfterMs = null;
  }

  function isRendererReady(mainWindow, nowMs) {
    const webContents = mainWindow.webContents;
    if (!webContents || typeof webContents.isLoading !== 'function') return true;
    if (observedMainWindow !== mainWindow) {
      clearRendererReadinessObservation();
      observedMainWindow = mainWindow;
      observedWebContents = webContents;
      if (typeof webContents.once === 'function') {
        loadFinishedListener = () => {
          loadFinishedListener = null;
          rendererReadyAfterMs = now() + intervalMs;
        };
        webContents.once('did-finish-load', loadFinishedListener);
      }
    }
    if (webContents.isLoading()) return false;
    if (rendererReadyAfterMs == null) rendererReadyAfterMs = nowMs + intervalMs;
    return nowMs >= rendererReadyAfterMs;
  }

  function tick() {
    try {
      const mainWindow = getMainWindow?.();
      if (!mainWindow || mainWindow.isDestroyed?.()) return;
      const nowMs = now();
      if (!Number.isFinite(nowMs)) return;
      if (!isRendererReady(mainWindow, nowMs)) return;
      const isFirstTick = firstTickAfterStart;
      firstTickAfterStart = false;
      const service = getShellConfigService?.();
      const reminders = service?.getState?.()?.proactive?.reminders;
      if (!Array.isArray(reminders)) return;

      const liveIds = new Set(reminders.map((reminder) => String(reminder?.id || '')));
      for (const reminderId of snoozedUntilById.keys()) {
        if (!liveIds.has(reminderId)) snoozedUntilById.delete(reminderId);
      }
      const remindersById = new Map(reminders.map((reminder) => [
        String(reminder?.id || ''), reminder,
      ]));
      const expiredSnoozes = [];
      for (const [reminderId, untilMs] of snoozedUntilById) {
        const reminder = remindersById.get(reminderId);
        if (untilMs <= nowMs && reminder?.enabled !== false) expiredSnoozes.push(reminder);
      }
      const due = reminders.filter((reminder) => {
        const reminderId = String(reminder?.id || '');
        return !snoozedUntilById.has(reminderId) && isReminderDue(reminder, nowMs);
      });
      if (!expiredSnoozes.length && !due.length) return;

      const firedAt = new Date(nowMs).toISOString();
      for (const reminder of expiredSnoozes) {
        showNotification(
          String(reminder.label || ''),
          String(reminder.prompt || ''),
          String(reminder.id || '')
        );
        fireReminder(
          service,
          reminder,
          firedAt,
          {},
          reminder.scheduleType === 'interval_minutes'
        );
      }
      const checks = due.filter((reminder) => reminder.action === 'jenny_turn' && !isHeld(reminder));
      for (const reminder of checks) {
        try { fireJennyTurn(service, reminder, nowMs, firedAt); } catch (error) { logFailure('reminder_notifier.jenny_turn_failed', error); }
      }
      const plain = due.filter((reminder) => reminder.action !== 'jenny_turn');
      const missed = isFirstTick
        ? plain.filter((reminder) => reminder.scheduleType === 'once_at'
          && reminderDueAt(reminder, nowMs) < nowMs)
        : [];
      const missedIds = new Set(missed.map((reminder) => reminder.id));
      if (missed.length) {
        const count = missed.length;
        const title = count === 1
          ? t('main.reminders.missedOne', '1 reminder was due while Jenny was closed')
          : t(
              'main.reminders.missedMany',
              '{count} reminders were due while Jenny was closed',
              { count }
            );
        showNotification(
          title,
          missed.slice(0, 5).map((reminder) => String(reminder.label || '')).join('\n'),
          String(missed[0].id || '')
        );
        for (const reminder of missed) {
          fireReminder(service, reminder, firedAt, { missed: true });
        }
      }
      for (const reminder of plain) {
        if (missedIds.has(reminder.id)) continue;
        showNotification(
          String(reminder.label || ''),
          String(reminder.prompt || ''),
          String(reminder.id || '')
        );
        fireReminder(service, reminder, firedAt);
      }
    } catch (error) {
      logFailure('reminder_notifier.tick_failed', error);
    }
  }

  function onConfigChanged(_state, meta) {
    if (meta?.reason === 'proactive_reminder_deleted') {
      snoozedUntilById.delete(String(meta.reminderId || ''));
    }
  }

  function start() {
    if (timer) return;
    observedConfigService = getShellConfigService?.() || null;
    observedConfigService?.on?.('changed', onConfigChanged);
    firstTickAfterStart = true;
    // A check due during sleep or a locked screen fires on wake, not up to a
    // poll later (D4); the catch-up bound still applies in the port.
    powerMonitor?.on?.('resume', tick);
    powerMonitor?.on?.('unlock-screen', tick);
    tick();
    timer = setIntervalFn(tick, intervalMs);
    timer?.unref?.();
  }

  function stop() {
    if (timer) {
      clearIntervalFn(timer);
      timer = null;
    }
    observedConfigService?.removeListener?.('changed', onConfigChanged);
    observedConfigService = null;
    powerMonitor?.removeListener?.('resume', tick);
    powerMonitor?.removeListener?.('unlock-screen', tick);
    clearRendererReadinessObservation();
    snoozedUntilById.clear();
  }

  function snooze(id, minutes = 10) {
    const reminderId = String(id || '').trim();
    const parsedMinutes = Number(minutes);
    const snoozeMinutes = Number.isFinite(parsedMinutes) && parsedMinutes > 0
      ? Math.floor(parsedMinutes)
      : 10;
    const untilMs = now() + snoozeMinutes * 60000;
    if (reminderId) snoozedUntilById.set(reminderId, untilMs);
    return { id: reminderId, minutes: snoozeMinutes, untilMs };
  }

  return { start, stop, tick, snooze };
}

module.exports = {
  createReminderNotifier,
};
