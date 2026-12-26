/* Team tab: the Live tab's "Point" (row 271): the person clicks a
 * spot on the page, picture or model on show, and the words that name it go into the message box. Nothing is sent. What a
 * page or a model says of itself is other people's data: it only ever becomes text. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamProjectLivePoint = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const DRAG_PX = 5; // a press that moved further turned the model; it did not point
  const NAME_MAX = 80;
  const str = (v) => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, NAME_MAX) : '');

  /** Where in the picture a click landed, in whole percent, or null beside it. The picture is drawn whole (`object-fit: contain`). */
  function imageSpot(img, clientX, clientY) {
    const box = img.getBoundingClientRect();
    const style = img.ownerDocument.defaultView.getComputedStyle(img);
    const pad = (side) => Number.parseFloat(style.getPropertyValue('padding-' + side)) || 0;
    const [left, top] = [box.left + pad('left'), box.top + pad('top')];
    const [width, height] = [box.width - pad('left') - pad('right'), box.height - pad('top') - pad('bottom')];
    if (!(width > 0) || !(height > 0)) return null;
    const [w, h] = [img.naturalWidth || width, img.naturalHeight || height];
    const scale = Math.min(width / w, height / h);
    const x = (clientX - left - (width - w * scale) / 2) / (w * scale);
    const y = (clientY - top - (height - h * scale) / 2) / (h * scale);
    return x < 0 || x > 1 || y < 0 || y > 1 ? null : { across: Math.round(x * 100), down: Math.round(y * 100) };
  }

  /** The words that name the spot, ending where the person goes on typing; '' when the pick says nothing. */
  function referenceText(path, kind, pick) {
    if (!path || !pick) return '';
    if (kind === 'image') return jt('team.live.refImage', '{path}, at {across}% across and {down}% down: ', { path, across: pick.across, down: pick.down });
    if (kind === 'model') {
      const name = str(pick.name);
      return name ? jt('team.live.refPart', '{path}, part “{name}”: ', { path, name })
        : jt('team.live.refPoint', '{path}, at ({x}, {y}, {z}): ', { path, x: pick.x, y: pick.y, z: pick.z });
    }
    const [element, inside, text] = [str(pick.element), str(pick.inside), str(pick.text)];
    if (!element) return '';
    const spot = inside ? jt('team.live.refInside', '{element} in {inside}', { element, inside }) : element;
    return text ? jt('team.live.refElement', '{path}, “{text}” ({spot}): ', { path, text, spot }) : jt('team.live.refPlain', '{path}, {spot}: ', { path, spot });
  }

  /** `o`: { el (the pane), layers, button, status, stage, may(), onPoint(text), changed() }. */
  function createPointer(o) {
    const { el, layers, button, stage } = o;
    let on = false;
    let press = null;

    const why = () => (!o.may() ? jt('team.live.pointReader', 'Only people who can write in this project can point.')
      : !stage.path() ? jt('team.live.pointNothing', 'There is nothing to point at yet.') : '');

    function paint() {
      if (on && why()) { stop(); return; }
      const reason = why();
      button.setAttribute('aria-pressed', String(on));
      // Not `disabled`: the reason must be reachable by the mouse and the keyboard.
      if (reason) button.setAttribute('aria-disabled', 'true'); else button.removeAttribute('aria-disabled');
      button.title = reason || jt('team.live.pointTitle', 'Pick a spot and tell Jenny what to change');
    }
    function set(next) {
      if (next === on) return;
      on = next;
      press = null;
      layers.toggleAttribute('data-pointing', on);
      stage.setPick(on ? take : null);
      o.changed();
    }
    const stop = () => set(false);

    // `pick`: null for Escape inside the page.
    function take(pick) {
      if (!on) return;
      const words = referenceText(stage.path(), stage.kind(), pick);
      if (!words && pick) return; // nothing nameable there: keep pointing
      stop();
      if (words) o.onPoint(words); else button.focus({ preventScroll: true });
    }

    function toggle() {
      if (!on && why()) return;
      set(!on);
      if (on) o.status.textContent = hint();
    }
    const hint = () => jt('team.live.pointHint', 'Click what you want changed. Esc stops.');

    const onDown = (event) => { press = { x: event.clientX, y: event.clientY }; };
    function onClick(event) {
      const kind = stage.kind();
      if (!on || kind === 'page' || (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > DRAG_PX)) return;
      const img = kind === 'image' ? event.target : null;
      const pick = img ? (img.tagName === 'IMG' ? imageSpot(img, event.clientX, event.clientY) : null) : stage.pickModel(event.clientX, event.clientY);
      if (pick) take(pick);
    }
    // Escape stops pointing first; the column's own Escape is the next press.
    function onKey(event) {
      if (!on || event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      take(null);
    }
    layers.addEventListener('pointerdown', onDown, true);
    layers.addEventListener('click', onClick);
    el.addEventListener('keydown', onKey);

    return {
      on: () => on, toggle, stop, paint, hint,
      dispose() {
        stop();
        layers.removeEventListener('pointerdown', onDown, true);
        layers.removeEventListener('click', onClick);
        el.removeEventListener('keydown', onKey);
      },
    };
  }

  return { createPointer, referenceText, imageSpot };
});
