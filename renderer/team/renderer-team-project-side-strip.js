/* Team tab: the tab strip of a shared conversation's right-hand column (moved out of renderer-team-project-side.js in row 271):
 * which tabs there are and which are greyed with their reason, the active one kept in view, and the edge cues of a strip that
 * scrolls. The column owns what a tab opens.
 *
 * `createStrip({ strip, doc, id, segmented(), actionButton, closeIcon, write(html) })` -> { tabs(), paint({ tab, turns, files, raw }), dispose() }.
 * `write` puts the strip's first markup in (the column's own write). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamProjectSideStrip = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // The strip's order. The Board's column has no strip: it shows Work and Thread only.
  const TABS = Object.freeze(['work', 'live', 'changes', 'files', 'thread']);

  function optionsFor({ turns, files, raw }) {
    const noFiles = jt('team.column.filesNone', 'This team’s host has no project files');
    const live = !files ? noFiles : (raw ? jt('team.column.liveTip', 'See the page, picture or 3D model being worked on')
      : jt('team.column.liveOld', 'This team’s host needs an update before Jenny can show files live'));
    return [
      { value: 'work', label: jt('team.column.work', 'Work'), disabled: !turns, tooltip: turns ? undefined : jt('team.column.workNone', 'Jenny’s work shows here once she has answered') },
      { value: 'live', label: jt('team.column.live', 'Live'), disabled: !files || !raw, tooltip: live },
      { value: 'changes', label: jt('team.column.changes', 'Changes'), disabled: !files, tooltip: files ? jt('team.column.changesTip', 'Files changed in this chat, and a way to put them back') : noFiles },
      { value: 'files', label: jt('team.column.files', 'Files'), disabled: !files, tooltip: files ? undefined : noFiles },
      { value: 'thread', label: jt('team.column.thread', 'Thread') }];
  }

  function createStrip({ strip, doc, id, segmented, actionButton, closeIcon, write }) {
    let sig = '';
    const tabs = () => strip.querySelector('.team-col__tabs');

    // Its bar is hidden (Team UI audit S2), so the active option is brought into view after every draw and resize (by the
    // strip's own scroll offset, so nothing outside it moves), and an edge with more behind it is marked
    // (`data-more-left` / `data-more-right`, physical sides; the stylesheet fades them).
    function cues() {
      const el = tabs();
      if (!el) return;
      const max = el.scrollWidth - el.clientWidth;
      const view = doc.defaultView;
      const rtl = (view && view.getComputedStyle(el).direction === 'rtl') || Boolean(el.closest('[dir="rtl"]'));
      const fromLeft = rtl ? el.scrollLeft + max : el.scrollLeft; // the offset runs 0 to negative in a right-to-left strip
      el.toggleAttribute('data-more-left', max > 1 && fromLeft > 1);
      el.toggleAttribute('data-more-right', max > 1 && fromLeft < max - 1);
    }
    function reveal() {
      const el = tabs();
      const on = el && el.querySelector('.inv-segmented-option[aria-checked="true"]');
      if (on) {
        const box = el.getBoundingClientRect();
        const at = on.getBoundingClientRect();
        if (at.right > box.right) el.scrollLeft += at.right - box.right;
        else if (at.left < box.left) el.scrollLeft -= box.left - at.left;
      }
      cues();
    }
    const Observer = doc.defaultView && doc.defaultView.ResizeObserver;
    const sizer = Observer ? new Observer(reveal) : null;
    if (sizer) sizer.observe(strip);
    strip.addEventListener('scroll', cues, { capture: true, passive: true }); // a scroll does not bubble

    function patch(group, options, tab) {
      for (const opt of options) {
        const btn = group.querySelector('.inv-segmented-option[data-value="' + opt.value + '"]');
        if (!btn) continue;
        btn.disabled = Boolean(opt.disabled);
        if (opt.disabled) btn.setAttribute('aria-disabled', 'true'); else btn.removeAttribute('aria-disabled');
        if (opt.tooltip) btn.title = opt.tooltip; else btn.removeAttribute('title');
      }
      const seg = segmented();
      if (seg && typeof seg.sync === 'function') seg.sync(group, tab);
    }
    function paint({ tab, turns, files, raw }) {
      const next = [tab, turns, files, raw].join('|');
      if (next === sig) return;
      sig = next;
      const options = optionsFor({ turns, files, raw });
      const group = tabs();
      if (group) patch(group, options, tab);
      else {
        const close = jt('team.turn.close', 'Close (Esc)');
        const seg = segmented();
        write((seg ? seg({ id, className: 'inv-segmented--compact team-col__tabs', value: tab, ariaLabel: jt('team.column.label', 'Side panel'), options, maxOptions: TABS.length }) : '')
          + actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: close, title: close, dataset: { 'col-action': 'close' }, trustedHtml: closeIcon }));
      }
      reveal();
    }

    return {
      tabs,
      paint,
      dispose() {
        strip.removeEventListener('scroll', cues, true);
        if (sizer) sizer.disconnect();
      },
    };
  }

  return { TABS, createStrip };
});
