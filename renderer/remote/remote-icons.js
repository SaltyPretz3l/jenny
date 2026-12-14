'use strict';

// Built-in static SVG icons for the phone page chrome (row 229 v1.1 polish).
// Only closed constant markup lives here; caller strings are never interpolated into HTML.
const { fromHtml } = require('./remote-dom');

const SVG_OPEN = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
const SVG_SM = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';

const ICONS = Object.freeze({
  back: `${SVG_OPEN}<path d="M12.5 4.5L7 10l5.5 5.5"/></svg>`,
  plus: `${SVG_OPEN}<path d="M10 4.5v11M4.5 10h11"/></svg>`,
  mic: `${SVG_OPEN}<rect x="7" y="2.8" width="6" height="9.2" rx="3"/><path d="M4.5 9.8a5.5 5.5 0 0 0 11 0M10 15.3v2.4M7.4 17.7h5.2"/></svg>`,
  send: `${SVG_OPEN}<path d="M10 15.5V4.8M5.2 9.4L10 4.5l4.8 4.9"/></svg>`,
  stop: '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><rect x="5.5" y="5.5" width="9" height="9" rx="2"/></svg>',
  play: '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M6.5 4.5l9 5.5-9 5.5V4.5z"/></svg>',
  check: `${SVG_OPEN}<path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>`,
  x: `${SVG_OPEN}<path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/></svg>`,
  copy: `${SVG_SM}<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5"/></svg>`,
  chevDown: `${SVG_SM}<path d="M4.2 6.2L8 10l3.8-3.8"/></svg>`,
  chevRight: `${SVG_SM}<path d="M6.2 4.2L10 8l-3.8 3.8"/></svg>`,
  diff: `${SVG_SM}<path d="M9.5 1.8H4a1.2 1.2 0 0 0-1.2 1.2v10A1.2 1.2 0 0 0 4 14.2h8a1.2 1.2 0 0 0 1.2-1.2V5.5L9.5 1.8z"/><path d="M9.5 1.8v3.7h3.7M6 8.5h4M8 6.5v4M6 12h4"/></svg>`,
  arrowDown: `${SVG_SM}<path d="M8 3v10M4.5 9.5L8 13l3.5-3.5"/></svg>`,
});

const SMALL_ICONS = new Set(['copy', 'chevDown', 'chevRight', 'diff', 'arrowDown']);

function icon(doc, name, extraClass = '') {
  if (!Object.prototype.hasOwnProperty.call(ICONS, name)) throw new Error(`remote-icons: unknown icon ${name}`);
  const node = fromHtml(doc, ICONS[name]);
  node.setAttribute('data-rp-icon', name);
  const classes = ['rp-ico'];
  if (SMALL_ICONS.has(name)) classes.push('rp-ico--sm');
  if (extraClass) classes.push(extraClass);
  node.setAttribute('class', classes.join(' '));
  return node;
}

module.exports = { icon, ICON_NAMES: Object.freeze(Object.keys(ICONS)) };
