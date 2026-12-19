/**
 * renderer/inventory/palette-picker.js
 *
 * Inventory grouped mini-theme palette picker primitive (UMD, row 260 D3 A).
 *
 * Renders grouped radio cards (Essentials / Signature / Expressive) with
 * miniature token previews pinned to the resolved palette CSS sheets via
 * tests/appearance-theme-refinement-checkpoint.test.js.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.inventoryPalettePicker = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  // Resolved swatch tokens for every registered palette, pinned to
  // styles/foundation.css and styles/palette-*.css by static parity tests.
  const PALETTE_PREVIEW_SWATCHES = Object.freeze({
    midnight: Object.freeze({
      base: '#0b0d14',
      sidebar: '#191c29',
      surface: '#171a27',
      panel: '#181b28',
      text: '#f3f4fc',
      muted: '#88879d',
      link: '#7a8bff',
      info: '#48d6f0',
      warning: '#f3b537',
      accent: '#6d82ff',
      buttonBg: 'linear-gradient(180deg, #7189ff, #6176f0)',
      buttonText: '#070b24',
      border: 'rgba(112, 118, 147, 0.14)',
    }),
    pewter: Object.freeze({
      base: '#0c0e12',
      sidebar: '#101319',
      surface: '#171a20',
      panel: '#15181f',
      text: '#eef1f7',
      muted: '#848b9a',
      link: '#8aa0c2',
      info: '#7eaad4',
      warning: '#f3b84a',
      accent: '#6a809f',
      buttonBg: '#7187a8',
      buttonText: '#0b1119',
      border: 'rgba(150, 166, 196, 0.14)',
    }),
    obsidian: Object.freeze({
      base: '#0a0a0c',
      sidebar: '#0e0e11',
      surface: '#16161a',
      panel: '#0e0e11',
      text: '#f6f6f7',
      muted: '#898990',
      link: '#39ecff',
      info: '#3df0ff',
      warning: '#f5b13a',
      accent: '#1bd6ff',
      buttonBg: '#1bd6ff',
      buttonText: '#04141b',
      border: 'rgba(255, 255, 255, 0.12)',
    }),
    darkroom: Object.freeze({
      base: '#161517',
      sidebar: '#121113',
      surface: '#201f23',
      panel: '#121113',
      text: '#f0efea',
      muted: '#95929b',
      link: '#b3a6d4',
      info: '#b3a6d4',
      warning: '#c9a96a',
      accent: '#9c8fbe',
      buttonBg: '#9c8fbe',
      buttonText: '#161318',
      border: 'rgba(176, 172, 184, 0.14)',
    }),
    slate: Object.freeze({
      base: '#15181c',
      sidebar: '#121519',
      surface: '#1c2025',
      panel: '#121519',
      text: '#f6f7f9',
      muted: '#a7aeb8',
      link: '#8fc0e4',
      info: '#86c3e4',
      warning: '#d9a860',
      accent: '#7fb6dd',
      buttonBg: '#7fb6dd',
      buttonText: '#0b1a24',
      border: 'rgba(168, 176, 188, 0.14)',
    }),
    chalk: Object.freeze({
      base: '#f3f5f7',
      sidebar: '#e8ecf0',
      surface: '#ffffff',
      panel: '#e8ecf0',
      text: '#15181c',
      muted: '#56606c',
      link: '#1f6fa8',
      info: '#0a5e75',
      warning: '#7c4f00',
      accent: '#1f6fa8',
      buttonBg: '#1f6fa8',
      buttonText: '#ffffff',
      border: 'rgba(21, 24, 28, 0.16)',
    }),
    aurora: Object.freeze({
      base: '#0f1925',
      sidebar: '#0b141e',
      surface: '#16222f',
      panel: '#0b141e',
      text: '#eef4f7',
      muted: '#9aaebe',
      link: '#8ccbe9',
      info: '#74bde0',
      warning: '#f2b765',
      accent: '#5fd3a0',
      buttonBg: '#5fd3a0',
      buttonText: '#04170f',
      border: 'rgba(150, 182, 208, 0.14)',
    }),
    paper: Object.freeze({
      base: '#ebe6dc',
      sidebar: '#e8e1d6',
      surface: '#f6f2eb',
      panel: '#f7f3ec',
      text: '#1f2635',
      muted: '#5d6474',
      link: '#1b4382',
      info: '#0f5c96',
      warning: '#784904',
      accent: '#23539e',
      buttonBg: '#23539e',
      buttonText: '#ffffff',
      border: 'rgba(82, 91, 118, 0.16)',
    }),
    woolly: Object.freeze({
      base: '#e4d8c2',
      sidebar: '#ddd2be',
      surface: '#f5efe4',
      panel: '#f2ebe0',
      text: '#2c2417',
      muted: '#655947',
      link: '#215c17',
      info: '#155382',
      warning: '#6e4804',
      accent: '#388626',
      buttonBg: 'linear-gradient(180deg, #37852a, #2d7a1e)',
      buttonText: '#ffffff',
      border: 'rgba(128, 112, 88, 0.14)',
    }),
    lexicon: Object.freeze({
      base: '#100d11',
      sidebar: '#141117',
      surface: '#171319',
      panel: '#18131a',
      text: '#f3ede4',
      muted: '#8e8275',
      link: '#d9a062',
      info: '#a6b8cf',
      warning: '#e0b072',
      accent: '#c88f52',
      buttonBg: 'linear-gradient(180deg, #d9a062, #c88f52)',
      buttonText: '#1a1008',
      border: 'rgba(184, 164, 143, 0.14)',
    }),
    rocko: Object.freeze({
      base: '#0c1e1b',
      sidebar: '#0d211d',
      surface: '#112824',
      panel: '#142c28',
      text: '#f0e4cc',
      muted: '#659b94',
      link: '#ff9457',
      info: '#3dbfab',
      warning: '#e8b420',
      accent: '#e8641a',
      buttonBg: 'linear-gradient(180deg, #f07228, #e8641a)',
      buttonText: '#2a1004',
      border: 'rgba(61, 191, 171, 0.13)',
    }),
    'jenny-day': Object.freeze({
      base: '#d4e0e3',
      sidebar: '#c4d4d8',
      surface: '#e6eef0',
      panel: '#ecf2f4',
      text: '#0a2329',
      muted: '#495c63',
      link: '#1f4a52',
      info: '#0d5b66',
      warning: '#6c4700',
      accent: '#4fa9b0',
      buttonBg: 'linear-gradient(180deg, #5fc6cd, #4fa9b0)',
      buttonText: '#062029',
      border: 'rgba(10, 35, 41, 0.18)',
    }),
    'jenny-night': Object.freeze({
      base: '#0a1230',
      sidebar: '#0b1535',
      surface: '#142655',
      panel: '#182d62',
      text: '#f0e8ff',
      muted: '#9a95ba',
      link: '#79cdff',
      info: '#29c0ff',
      warning: '#f5cf3a',
      accent: '#ff3d8e',
      buttonBg: 'linear-gradient(180deg, #ff5aa0, #ff3d8e)',
      buttonText: '#2a0516',
      border: 'rgba(255, 90, 160, 0.14)',
    }),
  });

  function sanitizeToken(value, fallback) {
    const normalized = String(value || '').trim();
    return /^[A-Za-z0-9_-]+$/.test(normalized) ? normalized : fallback;
  }

  function swatchStyleAttr(paletteId) {
    const swatch = PALETTE_PREVIEW_SWATCHES[paletteId] || PALETTE_PREVIEW_SWATCHES.slate;
    return [
      `--pp-base:${swatch.base}`,
      `--pp-sidebar:${swatch.sidebar}`,
      `--pp-surface:${swatch.surface}`,
      `--pp-panel:${swatch.panel}`,
      `--pp-text:${swatch.text}`,
      `--pp-muted:${swatch.muted}`,
      `--pp-link:${swatch.link}`,
      `--pp-info:${swatch.info}`,
      `--pp-warning:${swatch.warning}`,
      `--pp-accent:${swatch.accent}`,
      `--pp-button-bg:${swatch.buttonBg}`,
      `--pp-button-text:${swatch.buttonText}`,
      `--pp-border:${swatch.border}`,
    ].join(';');
  }

  function renderCard(preset, selectedId, previewId) {
    const id = sanitizeToken(preset && preset.id, '');
    if (!id) return '';
    const isSelected = id === selectedId;
    const isPreview = Boolean(previewId) && id === previewId && !isSelected;
    const scheme = preset.scheme === 'light' ? 'light' : 'dark';
    const label = String(preset.label || id);
    const cls = 'inv-palette-card'
      + (isSelected ? ' is-selected' : '')
      + (isPreview ? ' is-previewing' : '');
    return '<button type="button"'
      + ' class="' + cls + '"'
      + ' role="radio"'
      + ' aria-checked="' + (isSelected ? 'true' : 'false') + '"'
      + ' tabindex="' + (isSelected ? '0' : '-1') + '"'
      + ' data-palette-card="' + escapeHtml(id) + '"'
      + ' data-palette-scheme="' + escapeHtml(scheme) + '"'
      + ' style="' + escapeHtml(swatchStyleAttr(id)) + '"'
      + '>'
      + '<span class="inv-palette-card__stage" aria-hidden="true">'
      + '<span class="inv-palette-card__sidebar">'
      + '<span class="inv-palette-card__nav-item inv-palette-card__nav-item--active"></span>'
      + '<span class="inv-palette-card__nav-item"></span>'
      + '<span class="inv-palette-card__nav-item inv-palette-card__nav-item--short"></span>'
      + '</span>'
      + '<span class="inv-palette-card__canvas">'
      + '<span class="inv-palette-card__msg">'
      + '<span class="inv-palette-card__line inv-palette-card__line--primary"></span>'
      + '<span class="inv-palette-card__line inv-palette-card__line--muted"></span>'
      + '<span class="inv-palette-card__line inv-palette-card__line--link"></span>'
      + '</span>'
      + '<span class="inv-palette-card__bar">'
      + '<span class="inv-palette-card__pills">'
      + '<span class="inv-palette-card__pill inv-palette-card__pill--info"></span>'
      + '<span class="inv-palette-card__pill inv-palette-card__pill--warn"></span>'
      + '</span>'
      + '<span class="inv-palette-card__cta"></span>'
      + '</span>'
      + '</span>'
      + '</span>'
      + '<span class="inv-palette-card__footer">'
      + '<span class="inv-palette-card__name">' + escapeHtml(label) + '</span>'
      + '<span class="inv-palette-card__check" aria-hidden="true"></span>'
      + '</span>'
      + '</button>';
  }

  function buildPalettePickerMarkup(opts) {
    const o = opts || {};
    const id = sanitizeToken(o.id, 'appearancePalettePicker');
    const selectedId = String(o.value || 'slate');
    const previewId = String(o.previewValue || '');
    const ariaLabel = String(o.ariaLabel || 'Palette');
    const hint = String(o.hint || '').trim();
    const groups = Array.isArray(o.groups) ? o.groups : [];
    const presets = Array.isArray(o.presets) ? o.presets : [];
    const presetMap = new Map(presets.map((preset) => [String(preset.id), preset]));
    const assigned = new Set();

    const sections = groups.map((group) => {
      const groupId = sanitizeToken(group && group.id, '');
      if (!groupId) return '';
      const orderedIds = Array.isArray(group.paletteIds) && group.paletteIds.length
        ? group.paletteIds
        : presets.filter((preset) => preset.group === groupId).map((preset) => preset.id);
      const cards = [];
      for (const paletteId of orderedIds) {
        const preset = presetMap.get(String(paletteId));
        if (!preset || assigned.has(preset.id)) continue;
        assigned.add(preset.id);
        cards.push(renderCard(preset, selectedId, previewId));
      }
      if (!cards.length) return '';
      const headingId = `${id}-group-${groupId}`;
      return '<section class="inv-palette-group" data-palette-group="' + escapeHtml(groupId) + '" role="group" aria-labelledby="' + escapeHtml(headingId) + '">'
        + '<h5 class="inv-palette-group__heading" id="' + escapeHtml(headingId) + '">' + escapeHtml(String(group.label || groupId)) + '</h5>'
        + '<div class="inv-palette-group__grid">' + cards.join('') + '</div>'
        + '</section>';
    }).filter(Boolean);

    const remaining = presets.filter((preset) => !assigned.has(preset.id));
    if (remaining.length) {
      sections.push(
        '<section class="inv-palette-group" data-palette-group="other">'
        + '<div class="inv-palette-group__grid">'
        + remaining.map((preset) => renderCard(preset, selectedId, previewId)).join('')
        + '</div>'
        + '</section>'
      );
    }

    return '<div class="inv-palette-picker" data-palette-picker="' + escapeHtml(id) + '" role="radiogroup" aria-label="' + escapeHtml(ariaLabel) + '">'
      + (hint ? '<p class="inv-palette-picker__hint" data-palette-picker-hint="true">' + escapeHtml(hint) + '</p>' : '')
      + '<div class="inv-palette-picker__groups">' + sections.join('') + '</div>'
      + '</div>';
  }

  function syncPalettePicker(container, selectedId, previewId, opts) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    const selected = String(selectedId || '');
    const preview = String(previewId || '');
    const cards = Array.from(container.querySelectorAll('[data-palette-card]'));
    if (!cards.length) return;
    const doc = container.ownerDocument;
    const activeEl = doc ? doc.activeElement : null;
    const focusInside = Boolean(activeEl && container.contains(activeEl) && activeEl.hasAttribute?.('data-palette-card'));
    const focusedCardId = focusInside ? activeEl.getAttribute('data-palette-card') : '';
    const hasSelected = cards.some((card) => card.getAttribute('data-palette-card') === selected);

    cards.forEach((card, index) => {
      const id = card.getAttribute('data-palette-card') || '';
      const isSelected = id === selected;
      const isPreview = Boolean(preview) && id === preview && !isSelected;
      card.setAttribute('aria-checked', isSelected ? 'true' : 'false');
      card.classList.toggle('is-selected', isSelected);
      card.classList.toggle('is-previewing', isPreview);
      const tabbable = focusInside
        ? id === focusedCardId
        : (hasSelected ? isSelected : index === 0);
      card.setAttribute('tabindex', tabbable ? '0' : '-1');
    });

    if (opts && typeof opts.statusText === 'string') {
      const hintEl = container.querySelector('[data-palette-picker-hint]');
      if (hintEl && hintEl.textContent !== opts.statusText) {
        hintEl.textContent = opts.statusText;
      }
    }
  }

  return Object.freeze({
    PALETTE_PREVIEW_SWATCHES,
    buildPalettePickerMarkup,
    palettePicker: buildPalettePickerMarkup,
    syncPalettePicker,
  });
});
