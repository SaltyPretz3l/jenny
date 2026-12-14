/* renderer/features/renderer-dashboard-manager-widgets.js
 * The Home dashboard's default cards: builds the scratchpad, calendar, away-digest, usage and
 * open-loops widgets from the injected modules and registers them, plus the reminder deletion the
 * Daybook agenda uses. Split out of renderer-dashboard-manager.js (row 236 W2.3).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-dashboard-manager-state'));
    return;
  }
  root.rendererDashboardManagerWidgets = factory(root.rendererDashboardManagerState);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stateUtils) {
  'use strict';
  const { asObject } = stateUtils;

  function reminderFieldsMatch(expected, echoed) {
    return asObject(echoed)
      && String(echoed.id || '') === String(expected?.id || '')
      && String(echoed.label || '') === String(expected?.label || '')
      && String(echoed.prompt || '') === String(expected?.prompt || '')
      && (echoed.enabled !== false) === (expected?.enabled !== false)
      && String(echoed.createdAt || '') === String(expected?.createdAt || '');
  }

  function uniqueReminderIndex(reminders) {
    if (!Array.isArray(reminders)) return null;
    const byId = new Map();
    for (const reminder of reminders) {
      const id = String(reminder?.id || '');
      if (!id || byId.has(id)) return null;
      byId.set(id, reminder);
    }
    return byId;
  }

  // Builds the Daybook's reminder deletion and registers the default Home cards (scratchpad, calendar,
  // away digest, usage stats, open loops) on the registry. ctx carries everything they read from the manager.
  function createDefaultWidgets(ctx) {
    const { state, shell, documentRef, windowRef, registry, actionButton, appendClientLog, setTimeoutImpl, clearTimeoutImpl,
      nowProvider, clearPendingOrigin, activateWorkspaceSession, setActiveView, renderAll,
      scratchpadModule, scratchpadActionsModule, calendarModule, awayDigestModule, usageStatsModule, loopsModule, awayDigestReader,
      applyHomeConfigPayload, applyCompanionPayload, applyCalendarPayload, applyCalendarChange, applyProactivePayload,
      applyHomeAiPayload, refreshCompanionPayload, repaintIfHomeActive, repaintScratchpadIfHomeActive, requestPinnedNotesRepaint,
      sendScratchpadToChat, pinnedNotesKey, pinnedNotesStructureKey, homeConfigWithoutScratchpadKey } = ctx;
    let scratchpadActions = null;
    let scratchpadWidget = null;
    let awayDigestWidget = null;
    let usageStatsWidget = null;

    // Reminder deletion for the Daybook agenda's Done affordance.
    const reminderActions = {
      remove: async (reminderId) => {
        const removedId = String(reminderId || '');
        const survivingReminders = (Array.isArray(state.proactive?.reminders) ? state.proactive.reminders : [])
          .filter((entry) => String(entry?.id || '') && String(entry.id) !== removedId);
        const payload = await shell?.proactive?.deleteReminder?.(reminderId);
        const reminders = asObject(payload)?.proactive?.reminders;
        const echoedById = uniqueReminderIndex(reminders);
        if (
          !echoedById
          || echoedById.size !== survivingReminders.length
          || echoedById.has(removedId)
          || survivingReminders.some((entry) => (
            !reminderFieldsMatch(entry, echoedById.get(String(entry.id)))
          ))
        ) {
          throw new Error('Reminder deletion was not acknowledged.');
        }
        applyProactivePayload(payload);
        try {
          await refreshCompanionPayload();
        } catch (error) {
          appendClientLog('WARN', 'home.companion_refresh_failed', { message: String(error?.message || error || '') });
        }
        repaintIfHomeActive();
        return payload;
      },
    };

    if (registry) {
      const defaultWidgets = [
        (() => {
          if (!scratchpadModule?.createScratchpadWidget || !scratchpadActionsModule?.createScratchpadActions) {
            return null;
          }
          scratchpadActions = scratchpadActionsModule.createScratchpadActions({
            shell,
            appendClientLog,
            // Lets a save rewrite the whole notes object off live app state.
            getScratchpad: () => state.homeConfig?.scratchpad,
            getHomeConfig: () => state.homeConfig,
            // Repaint on the echo so structural changes (add / delete / rename /
            // switch) reflect; the widget's render-key skip keeps an autosave
            // echo from clobbering an in-focus textarea or rebuilding the strip.
            onHomeConfig: (payload) => {
              // A changed pin set or pinned title drives a full renderAll: the body-level
              // sticky-note overlay sits outside the dashboard repaint scope. A pinned note's
              // text moving alone (an autosave echo) repaints just the overlay; autosaves of
              // unpinned notes pay nothing.
              const prevStructure = pinnedNotesStructureKey(state.homeConfig?.scratchpad);
              const prevPinned = pinnedNotesKey(state.homeConfig?.scratchpad);
              const prevOthers = homeConfigWithoutScratchpadKey(state.homeConfig);
              applyHomeConfigPayload(payload);
              if (homeConfigWithoutScratchpadKey(state.homeConfig) === prevOthers) {
                repaintScratchpadIfHomeActive();
              } else {
                repaintIfHomeActive();
              }
              if (pinnedNotesStructureKey(state.homeConfig?.scratchpad) !== prevStructure) {
                renderAll();
              } else if (pinnedNotesKey(state.homeConfig?.scratchpad) !== prevPinned) {
                requestPinnedNotesRepaint();
              }
            },
            applyCompanionPayload: (payload) => {
              applyCompanionPayload(payload);
              repaintIfHomeActive();
            },
            onCalendarSnapshot: (snapshot) => {
              applyCalendarPayload(snapshot);
              repaintIfHomeActive();
            },
            sendToChat: (text) => sendScratchpadToChat(text),
            setTimeoutImpl,
            clearTimeoutImpl,
          });
          const padWidget = scratchpadModule.createScratchpadWidget({
            actions: scratchpadActions,
            nowProvider: nowProvider,
          });
          scratchpadWidget = padWidget;
          // Daybook: the pad IS the rail. Set here, not in the widget module,
          // so the layout decision stays with the layout owner.
          padWidget.slot = 'rail';
          return padWidget;
        })(),
        // Full-width work surfaces close the grid: calendar, then open loops.
        // applyCalendarPayload/repaintIfHomeActive are hoisted declarations,
        // live by the time the widget's callbacks fire.
        calendarModule?.createCalendarWidget?.({
          shell,
          appendClientLog,
          reminderActions, // the Daybook agenda's reminder Done affordance
          onSnapshot: (payload) => {
            if (applyCalendarChange(payload)) repaintIfHomeActive();
          },
          // Without this the local homeConfig slice (feeds + view mode) lags a
          // refresh after the widget writes config, so a just-saved view toggle
          // or feed would render stale until the next prime.
          onHomeConfig: (payload) => {
            applyHomeConfigPayload(payload);
            repaintIfHomeActive();
          },
          onAiPayload: applyHomeAiPayload, // undo returns fresh journal + reminders
        }),
        // Finished background work sits under the week, before open loops.
        (awayDigestWidget = awayDigestReader && awayDigestModule?.createAwayDigestWidget?.({
          reader: awayDigestReader, actionButton,
          tooltip: windowRef.inventory?.tooltip || null, documentRef, setTimeoutImpl, clearTimeoutImpl,
          callbacks: { appendClientLog, showComposerActionError: null,
            // Same route as continue-session: activate, then leave Home for the chat.
            openSession: async (sessionId) => { clearPendingOrigin(); await activateWorkspaceSession?.(sessionId); setActiveView('chat'); renderAll(); } },
        }) || null),
        // Row 98 Usage section (home_usage_stats kill switch, default on): after the digest, before open loops.
        (usageStatsWidget = usageStatsModule?.createUsageStatsWidget?.({
          shell, documentRef, appendClientLog,
          onHomeConfig: (config) => { applyHomeConfigPayload(config); repaintIfHomeActive(); },
        }) || null),
        loopsModule?.createOpenLoopsWidget?.(),
      ].filter(Boolean);
      for (const widget of defaultWidgets) {
        registry.register(widget);
      }
    }

    return { reminderActions: reminderActions, scratchpadActions: scratchpadActions, scratchpadWidget: scratchpadWidget,
      awayDigestWidget: awayDigestWidget, usageStatsWidget: usageStatsWidget };
  }

  return { createDefaultWidgets: createDefaultWidgets };
});
