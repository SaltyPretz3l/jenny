/* The Mark up editor's DOM (row 279), on the image viewer's surround and toolbar classes. Behaviour belongs to
 * renderer/features/renderer-picture-markup.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.inventoryPictureMarkup = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const SVG = 'http://www.w3.org/2000/svg';
  const ICONS = {
    crop: 'M7 3v14h14M3 7h14v14',
    cover: 'M4 8h16v8H4z',
    arrow: 'M5 19 19 5M10 5h9v9',
    box: 'M4 6h16v12H4z',
    text: 'M5 6h14M12 6v13',
    undo: 'M8 5 4 9l4 4M4 9h10a5 5 0 0 1 0 10h-3',
    redo: 'm16 5 4 4-4 4M20 9H10a5 5 0 0 0 0 10h3',
    close: 'M6 6l12 12M18 6 6 18',
  };
  // Each group of the toolbar; `words` shows the label, the others show it as a tooltip.
  const TOOLBAR = [
    [{ action: 'crop', icon: 'crop', words: true }, { action: 'cover', icon: 'cover', words: true }],
    [{ action: 'arrow', icon: 'arrow' }, { action: 'box', icon: 'box' }, { action: 'text', icon: 'text' }],
    [{ action: 'undo', icon: 'undo', keys: 'Control+Z' }, { action: 'redo', icon: 'redo', keys: 'Control+Y' }],
    [{ action: 'cancel', words: true }, { action: 'done', words: true, primary: true }],
  ];

  function createView(documentRef, labels) {
    const node = (tag, classNames = [], attributes = {}) => {
      const made = documentRef.createElement(tag);
      made.classList.add(...classNames);
      for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
      return made;
    };
    const buttons = [];
    function icon(name) {
      const svg = documentRef.createElementNS(SVG, 'svg');
      for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(key, value);
      const path = documentRef.createElementNS(SVG, 'path');
      path.setAttribute('d', ICONS[name]);
      if (name === 'cover') path.setAttribute('fill', 'currentColor');
      svg.append(path);
      return svg;
    }
    function button({ action, icon: name, words = false, primary = false, keys = '' }) {
      const made = node('button', [words ? 'image-viewer-text' : 'image-viewer-icon', ...(primary ? ['image-viewer-text--primary'] : [])]);
      made.type = 'button';
      made.dataset.pictureMarkupAction = action;
      made.title = labels[`${action}Tip`] || labels[action];
      made.setAttribute('aria-label', labels[action]);
      if (keys) made.setAttribute('aria-keyshortcuts', keys);
      if (name) made.append(icon(name));
      if (words) made.append(labels[action]);
      buttons.push(made);
      return made;
    }

    const root = node('div', ['image-viewer', 'picture-markup'], { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'pictureMarkupTitle' });
    root.id = 'pictureMarkup';
    const title = node('h2'); title.id = 'pictureMarkupTitle';
    const meta = node('p', ['image-viewer-meta']);
    const heading = node('div', ['image-viewer-heading']); heading.append(title, meta);
    const actions = node('div', ['image-viewer-actions']); actions.append(button({ action: 'close', icon: 'close', keys: 'Escape' }));
    const header = node('header', ['image-viewer-header']); header.append(heading, actions);

    const stage = node('div', ['image-viewer-stage', 'image-viewer-stage--markup'], { role: 'group', tabindex: '0' });
    stage.setAttribute('aria-label', labels.stage);
    const canvas = node('canvas', ['image-markup-canvas'], { 'aria-hidden': 'true' });
    const hint = node('p', ['image-viewer-status'], { role: 'status', 'aria-live': 'polite' });
    const pill = node('div', ['image-viewer-pill'], { role: 'toolbar' });
    pill.setAttribute('aria-label', labels.tools);
    const tools = node('div', ['image-viewer-pill-group', 'image-markup-tools']);
    TOOLBAR.forEach((group, index) => {
      if (index) tools.append(node('span', ['image-viewer-rule'], { 'aria-hidden': 'true' }));
      tools.append(...group.map(button));
    });
    pill.append(tools);
    stage.append(canvas, hint, pill);
    root.append(header, stage);
    return { root, stage, canvas, title, meta, hint, pill, buttons };
  }

  // The field a person types a mark's words into, placed over the picture.
  function createWords(documentRef, { label, placeholder, maxLength }) {
    const input = documentRef.createElement('input');
    input.type = 'text';
    input.className = 'image-markup-text';
    input.dir = 'auto';
    input.maxLength = maxLength;
    input.placeholder = placeholder;
    input.setAttribute('aria-label', label);
    return input;
  }

  return { createView, createWords };
});
