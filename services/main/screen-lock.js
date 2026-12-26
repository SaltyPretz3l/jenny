'use strict';

/** Whether Windows (or the desktop session) is locked, when no program can be used with the mouse and keyboard. A state
 * the platform cannot report counts as unlocked: the computer helper still refuses input at the lock screen itself. */
function isScreenLocked(powerMonitor) {
  try { return powerMonitor?.getSystemIdleState?.(60) === 'locked'; } catch (_error) { return false; }
}

module.exports = { isScreenLocked };
