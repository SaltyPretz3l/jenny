/* renderer/shell/renderer-settings-v2-surfaces.js
 * Owns paintSlot: the per-element signature guard the Settings hosts use to
 * skip unchanged innerHTML writes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsV2Surfaces = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /*
   * Each host's last-painted signature, keyed by the element in a WeakMap, so:
   *   - re-renders with identical data skip the innerHTML rewrite (keeps focus,
   *     <details> open state and control state a binding patched in place, and
   *     cuts wasted work);
   *   - container removal is GC-safe.
   */
  const lastSignatureByElement = new WeakMap();

  // Writes buildMarkup() into the container only when the signature changed and
  // returns whether it wrote. Without buildMarkup the signature is the markup.
  function paintSlot(container, signature, buildMarkup) {
    if (!container) return false;
    if (lastSignatureByElement.get(container) === signature) return false;
    container.innerHTML = typeof buildMarkup === 'function' ? buildMarkup() : signature;
    lastSignatureByElement.set(container, signature);
    return true;
  }

  // A caller changed the host's DOM by hand: its next paint writes unconditionally.
  function forgetSlot(container) {
    if (container) lastSignatureByElement.delete(container);
  }

  return {
    paintSlot,
    forgetSlot,
  };
});
