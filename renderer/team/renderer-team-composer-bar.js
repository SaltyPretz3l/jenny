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

    // Redraws a place only when its markup changed; an open popover patches in place (via `writer`) or keeps focus across it.
    function drawSlot(name, html, writer) {
      const el = slot(name);
      if (!el || sigs[name] === html) return;
      sigs[name] = html;
      const active = host.ownerDocument.activeElement;
      const held = active && active !== el && el.contains(active) ? active.id : '';
      if (typeof writer === 'function') writer(el, html);
      else el.innerHTML = html;
      if (held && !el.contains(host.ownerDocument.activeElement)) {
        const again = el.querySelector('[id="' + held + '"]');
        if (again) again.focus({ preventScroll: true });
      }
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

  // Sync attributes from a freshly rendered node onto a live node without detaching it.
  function syncAttrs(live, next) {
    for (const name of live.getAttributeNames()) if (!next.hasAttribute(name)) live.removeAttribute(name);
    for (const attr of next.attributes) if (live.getAttribute(attr.name) !== attr.value) live.setAttribute(attr.name, attr.value);
  }

  function patchToolsPopover(livePop, nextPop, doc, toggleApi) {
    const liveHead = livePop.querySelector('.composer-chat-panel-head');
    const nextHead = nextPop.querySelector('.composer-chat-panel-head');
    if (liveHead && nextHead && liveHead.innerHTML !== nextHead.innerHTML) liveHead.innerHTML = nextHead.innerHTML;
    const liveList = livePop.querySelector('.composer-chat-list');
    const nextList = nextPop.querySelector('.composer-chat-list');
    const liveRo = livePop.querySelector(':scope > .team-conv-ro');
    const nextRo = nextPop.querySelector(':scope > .team-conv-ro');
    if (!nextRo) { if (liveRo) liveRo.remove(); } else if (!liveRo) livePop.insertBefore(nextRo, liveList);
    else if (liveRo.outerHTML !== nextRo.outerHTML) { syncAttrs(liveRo, nextRo); liveRo.innerHTML = nextRo.innerHTML; }
    if (liveList && nextList) {
      const liveRows = [...liveList.querySelectorAll('.composer-tool-row')];
      const nextRows = [...nextList.querySelectorAll('.composer-tool-row')];
      const liveCommon = liveList.querySelector('.composer-tool-common');
      const nextCommon = nextList.querySelector('.composer-tool-common');
      const sameShape = liveRows.length === nextRows.length && Boolean(liveCommon) === Boolean(nextCommon)
        && liveRows.every((r, i) => Boolean(r.querySelector('.composer-tool-sub')) === Boolean(nextRows[i].querySelector('.composer-tool-sub')));
      if (!sameShape) {
        liveList.innerHTML = nextList.innerHTML;
      } else {
        if (liveCommon && nextCommon && liveCommon.textContent !== nextCommon.textContent) liveCommon.textContent = nextCommon.textContent;
        liveRows.forEach((row, i) => {
          const nextRow = nextRows[i];
          if (row.dataset.on !== nextRow.dataset.on) row.dataset.on = nextRow.dataset.on;
          if (row.dataset.blocked !== nextRow.dataset.blocked) row.dataset.blocked = nextRow.dataset.blocked;
          const liveSub = row.querySelector('.composer-tool-sub');
          const nextSub = nextRow.querySelector('.composer-tool-sub');
          if (liveSub && nextSub && liveSub.innerHTML !== nextSub.innerHTML) liveSub.innerHTML = nextSub.innerHTML;
          const liveBtn = row.querySelector('[data-pref-members]');
          const nextBtn = nextRow.querySelector('[data-pref-members]');
          if (liveBtn && nextBtn) syncAttrs(liveBtn, nextBtn);
          const liveMem = row.querySelector('.composer-tool-members');
          const nextMem = nextRow.querySelector('.composer-tool-members');
          if (liveMem && nextMem && liveMem.hidden !== nextMem.hidden) liveMem.hidden = nextMem.hidden;
          const liveTrack = row.querySelector('button[role="switch"]');
          const nextTrack = nextRow.querySelector('button[role="switch"]');
          if (liveTrack && nextTrack && toggleApi) {
            toggleApi.setChecked(liveTrack, nextTrack.getAttribute('aria-checked') === 'true');
            toggleApi.setDisabled(liveTrack, nextTrack.disabled);
          }
        });
      }
    }
    const liveFoot = livePop.querySelector('.composer-chat-panel-foot');
    const nextFoot = nextPop.querySelector('.composer-chat-panel-foot');
    if (liveFoot && nextFoot) {
      const liveReset = liveFoot.querySelector('[data-pref-reset]');
      const nextReset = nextFoot.querySelector('[data-pref-reset]');
      if (liveReset && nextReset) syncAttrs(liveReset, nextReset);
      else if (!liveReset && nextReset) liveFoot.prepend(nextReset);
      else if (liveReset && !nextReset) {
        if (doc.activeElement === liveReset) {
          const target = livePop.querySelector('button[role="switch"]:not([disabled])') || livePop;
          if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
        }
        liveReset.remove();
      }
    }
  }

  function patchModelPopover(livePop, nextPop, segmentedApi) {
    const livePicker = livePop.querySelector('.composer-model-picker');
    const nextPicker = nextPop.querySelector('.composer-model-picker');
    if (!livePicker || !nextPicker) { livePop.innerHTML = nextPop.innerHTML; return; }
    const liveList = livePicker.querySelector('.composer-model-picker-list');
    const nextList = nextPicker.querySelector('.composer-model-picker-list');
    const liveRo = livePicker.querySelector(':scope > .team-conv-ro');
    const nextRo = nextPicker.querySelector(':scope > .team-conv-ro');
    if (!nextRo) { if (liveRo) liveRo.remove(); } else if (!liveRo) livePicker.insertBefore(nextRo, liveList);
    else if (liveRo.textContent !== nextRo.textContent) liveRo.textContent = nextRo.textContent;
    if (liveList && nextList && liveList.innerHTML !== nextList.innerHTML) {
      const scroll = liveList.scrollTop;
      liveList.innerHTML = nextList.innerHTML;
      liveList.scrollTop = scroll;
    }
    const liveThink = livePicker.querySelector('.composer-model-picker-thinking');
    const nextThink = nextPicker.querySelector('.composer-model-picker-thinking');
    const liveFooter = livePicker.querySelector('.inv-popover-footer');
    const nextFooter = nextPicker.querySelector('.inv-popover-footer');
    if (!nextThink) { if (liveThink) liveThink.remove(); } else if (!liveThink) livePicker.insertBefore(nextThink, liveFooter);
    else {
      const liveSeg = liveThink.querySelector('.inv-segmented');
      const nextSeg = nextThink.querySelector('.inv-segmented');
      if (liveSeg && nextSeg) {
        const disabled = nextSeg.classList.contains('inv-segmented--disabled');
        liveSeg.classList.toggle('inv-segmented--disabled', disabled);
        if (disabled) liveSeg.setAttribute('aria-disabled', 'true'); else liveSeg.removeAttribute('aria-disabled');
        for (const opt of liveSeg.querySelectorAll('.inv-segmented-option')) {
          opt.disabled = disabled;
          if (disabled) opt.setAttribute('aria-disabled', 'true'); else opt.removeAttribute('aria-disabled');
        }
        const activeOpt = nextSeg.querySelector('.inv-segmented-option--on');
        if (segmentedApi && segmentedApi.sync) segmentedApi.sync(liveSeg, activeOpt ? activeOpt.getAttribute('data-value') : '');
      }
    }
    if (liveFooter && nextFooter && liveFooter.textContent !== nextFooter.textContent) liveFooter.textContent = nextFooter.textContent;
  }

  // Write a toolbar slot's HTML while keeping an already-open Tools/Model control and its `.inv-popover` attached in place.
  function patchControlSlot(container, html, { open, doc, toggleApi, segmentedApi }) {
    if (!container) return;
    if (!open) { container.innerHTML = html; return; }
    const sel = '.team-conv-ctl--' + open;
    const liveCtl = container.querySelector(sel);
    const livePop = liveCtl && liveCtl.querySelector('.inv-popover');
    if (!livePop) { container.innerHTML = html; return; }
    const tpl = doc.createElement('template');
    tpl.innerHTML = html;
    const nextCtl = tpl.content.querySelector(sel);
    const nextPop = nextCtl && nextCtl.querySelector('.inv-popover');
    if (!nextPop) { container.innerHTML = html; return; }
    while (container.firstChild && container.firstChild !== liveCtl) container.firstChild.remove();
    while (liveCtl.nextSibling) liveCtl.nextSibling.remove();
    while (tpl.content.firstChild && tpl.content.firstChild !== nextCtl) container.insertBefore(tpl.content.firstChild, liveCtl);
    while (nextCtl.nextSibling) container.appendChild(nextCtl.nextSibling);
    const liveTrig = liveCtl.firstElementChild;
    const nextTrig = nextCtl.firstElementChild;
    if (liveTrig && nextTrig) {
      syncAttrs(liveTrig, nextTrig);
      if (liveTrig.innerHTML !== nextTrig.innerHTML) liveTrig.innerHTML = nextTrig.innerHTML;
    }
    if (open === 'tools') patchToolsPopover(livePop, nextPop, doc, toggleApi);
    else patchModelPopover(livePop, nextPop, segmentedApi);
  }

  return { createBar, groupsHtml, footHtml, sendHtml, askHtml, sparkHtml, patchControlSlot };
});
