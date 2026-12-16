/* The channel composer's bar (audit C1, C2, 4a C5 and X8; spec D2 A and D3 A): the two groups it is made of, the places the Tools chip, the model pill
 * and Ask Jenny are drawn in, and the Send button's label and cue. Split out of renderer-team-composer.js so that file stays under its size cap.
 *
 * - `groupsHtml(left, right)`: the left group (the insert icons; then the divider and the Tools chip once the box has them) and the right group
 *   (the model pill, Ask Jenny and Send, which stay together and at the end when the bar wraps). `footHtml(id)`: the rule under the box, which is the
 *   composer's one hint (`role="status"`), so its words are never cut by the bar's width.
 * - `createBar(root)`: { ensureSlots(on), drawSlot(name, html), setSend(button, label, asking), setAsking(box, on), reset() }. Each place is inserted into its own
 *   group, never relative to the hint, so the hint can live anywhere. A redraw of a place keeps the focus; Send's label is a child span, so the
 *   sparkle that marks "Ask Jenny" survives any number of destination changes.
 * - `sparkHtml()`, `askHtml(label, options)`: the sparkle and Ask Jenny's button. Other renderer modules are found at call time. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamComposerBar = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const inv = () => globalThis.inventory || {};
  const SLOTS = Object.freeze(['tools', 'model', 'ask', 'above']);
  const SPARK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z"/></svg>';

  const sparkHtml = () => '<span class="team-ask-btn__icon" aria-hidden="true">' + SPARK + '</span>';
  const labelHtml = (label) => '<span class="team-composer__btn-label">' + escapeHtml(label) + '</span>';
  // Send, a primary button whose label is a child span (the sparkle is put in front of it while the draft asks).
  const sendHtml = (label, title) => inv().actionButton({ variant: 'primary', size: 'sm', dataset: { 'team-composer': 'send' }, title, trustedHtml: labelHtml(label) });
  // Ask Jenny's own button: tinted, with the sparkle; `why` is the reason it is greyed, or ''.
  function askHtml(label, { why = '', title = '' } = {}) {
    return inv().actionButton({ size: 'sm', className: 'team-ask-btn', disabled: Boolean(why), ariaDescription: why || undefined, title, dataset: { 'team-composer': 'ask' },
      trustedHtml: sparkHtml() + labelHtml(label) });
  }

  const groupsHtml = (left, right) => '<span class="team-composer__left-group">' + left + '</span><span class="team-composer__right-group">' + right + '</span>';
  const footHtml = (id) => '<div class="team-composer__meta-foot"><span class="team-composer__hint team-composer__foot-rule" id="' + escapeHtml(id) + '" role="status"></span></div>';

  function createBar(host) {
    let sigs = {};
    const q = (selector) => host.querySelector(selector);
    const slot = (name) => q('[data-team-box="' + name + '"]');
    const span = (name) => '<span class="team-composer__slot" data-team-box="' + name + '"></span>';

    // The places for the controls: made when the box has them, gone when it has not (a direct conversation).
    function ensureSlots(on) {
      const has = Boolean(slot('tools'));
      if (on === has) return;
      sigs = {};
      if (!on) {
        for (const name of SLOTS) { const el = slot(name); if (el) el.remove(); }
        const sep = q('.team-composer__sep');
        if (sep) sep.remove();
        return;
      }
      q('.team-composer__left-group').insertAdjacentHTML('beforeend', '<span class="team-composer__sep" aria-hidden="true"></span>' + span('tools'));
      q('.team-composer__right-group').insertAdjacentHTML('afterbegin', span('model') + span('ask'));
      q('.team-composer__scope').insertAdjacentHTML('beforebegin', '<div data-team-box="above"></div>'); // above the scope line, which stays next to the box
    }

    // Redraws a place only when its markup changed; an open popover keeps its focus across it.
    function drawSlot(name, html) {
      const el = slot(name);
      if (!el || sigs[name] === html) return;
      sigs[name] = html;
      const active = host.ownerDocument.activeElement;
      const held = active && active !== el && el.contains(active) ? active.id : '';
      el.innerHTML = html;
      const again = held ? el.querySelector('[id="' + held + '"]') : null;
      if (again) again.focus({ preventScroll: true });
    }

    // Send reads Ask Jenny, with the sparkle and the primary cue, while the draft asks; its text area and the button itself stay.
    function setSend(button, label, asking) {
      const text = button.querySelector('.team-composer__btn-label');
      if (text && text.textContent !== label) text.textContent = label;
      const icon = button.querySelector('.team-ask-btn__icon');
      if (asking && !icon) button.insertAdjacentHTML('afterbegin', sparkHtml());
      else if (!asking && icon) icon.remove();
      button.classList.toggle('team-ask-primary', Boolean(asking));
    }

    // The whole box says where Enter goes (with the words in the footer): an accent edge while the draft asks Jenny.
    function setAsking(box, on) {
      if (Boolean(on) === (box.dataset.askingJenny === 'true')) return; // refresh runs per keystroke: write only a change
      box.classList.toggle('team-composer--asking', Boolean(on));
      if (on) box.dataset.askingJenny = 'true'; else delete box.dataset.askingJenny;
    }

    return { ensureSlots, drawSlot, setSend, setAsking, reset: () => { sigs = {}; } };
  }

  return { createBar, groupsHtml, footHtml, sendHtml, askHtml, sparkHtml };
});
