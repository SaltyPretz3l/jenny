(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererPlanModeShortcut = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function handlePlanModeShortcut(event, documentRef) {
    if (!event || event.defaultPrevented || event.repeat || !event.altKey
      || event.ctrlKey || event.metaKey || String(event.key || '').toLowerCase() !== 'p') return false;
    const togglePlanMode = globalThis.rendererRunModeControl?.togglePlanMode;
    if (typeof togglePlanMode !== 'function') return false;
    event.preventDefault();
    togglePlanMode();
    return true;
  }

  // Esc arms one way out: the next key, if it is Shift+Tab, moves focus back as in any other field instead of
  // changing the mode, so the message box never traps the keyboard. Any other key, or leaving the box, disarms it.
  let leaving = null;
  const disarm = () => { leaving = null; };
  const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta']);
  function leavesBox(event) {
    const key = String(event?.key || '');
    if (MODIFIER_KEYS.has(key)) return false;
    const armed = leaving !== null && leaving === event?.target && event.target?.ownerDocument?.activeElement === leaving;
    leaving = key === 'Escape' && !event.isComposing ? event.target : null;
    leaving?.addEventListener?.('blur', disarm, { once: true });
    return armed && key === 'Tab' && event.shiftKey === true;
  }

  function handleRunModeCycleShortcut(event, documentRef) {
    if (leavesBox(event)) return false;
    if (!event || event.defaultPrevented || event.repeat || !event.shiftKey
      || event.ctrlKey || event.altKey || event.metaKey || String(event.key || '') !== 'Tab') return false;
    const cycleRunMode = globalThis.rendererRunModeControl?.cycleRunMode;
    if (typeof cycleRunMode !== 'function') return false;
    event.preventDefault();
    cycleRunMode();
    return true;
  }

  return { handlePlanModeShortcut, handleRunModeCycleShortcut };
});
