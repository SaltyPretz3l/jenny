'use strict';

// Built-in static SVG icons for the phone page chrome (row 229 v1.1 polish). A meaning the desktop also draws
// takes the desktop's shape. Only closed constant markup lives here; caller strings are never interpolated into HTML.
const { fromHtml } = require('./remote-dom');

const SVG_OPEN = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
const SVG_SM = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';

// The desktop's glyphs are drawn on a 16 grid; these keep that grid at the phone's larger size.
const SVG_DESK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';

const ICONS = Object.freeze({
  back: `${SVG_DESK}<path d="M10 3.5L5.5 8l4.5 4.5"/></svg>`,
  plus: `${SVG_DESK}<path d="M8 3v10M3 8h10"/></svg>`,
  mic: `${SVG_DESK}<rect x="6" y="2" width="4" height="7.5" rx="2"/><path d="M3.75 7.5a4.25 4.25 0 0 0 8.5 0M8 11.75V14"/></svg>`,
  send: `${SVG_OPEN}<path d="M10 15.5V4.8M5.2 9.4L10 4.5l4.8 4.9"/></svg>`,
  stop: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1"/></svg>',
  play: '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M6.5 4.5l9 5.5-9 5.5V4.5z"/></svg>',
  check: `${SVG_DESK}<path d="M3.5 8.5l3 3 6-6.5"/></svg>`,
  x: `${SVG_DESK}<path d="M4 4l8 8M12 4l-8 8"/></svg>`,
  copy: `${SVG_SM}<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h6.5a1 1 0 0 1 1 1v.5"/></svg>`,
  chevDown: `${SVG_SM}<path d="m4 6 4 4 4-4"/></svg>`,
  chevRight: `${SVG_SM}<path d="m6 4 4 4-4 4"/></svg>`,
  diff: `${SVG_SM}<path d="M9.5 1.8H4a1.2 1.2 0 0 0-1.2 1.2v10A1.2 1.2 0 0 0 4 14.2h8a1.2 1.2 0 0 0 1.2-1.2V5.5L9.5 1.8z"/><path d="M9.5 1.8v3.7h3.7M6 8.5h4M8 6.5v4M6 12h4"/></svg>`,
  arrowDown: `${SVG_SM}<path d="M8 3v10M4.5 9.5L8 13l3.5-3.5"/></svg>`,
  // Files and search: the desktop's file tree, its search field and its lock. It draws no link of its own.
  search: `${SVG_DESK}<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L13 13"/></svg>`,
  folder: `${SVG_DESK}<path d="M2 4.5h4l1.5 1.5H14v7H2z"/></svg>`,
  file: `${SVG_DESK}<path d="M4 2h5l3 3v9H4z"/><path d="M9 2v3h3"/></svg>`,
  link: `${SVG_DESK}<path d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1"/></svg>`,
  gear: `${SVG_DESK}<circle cx="8" cy="8" r="2"/><path d="M6.8 3.5L7.0 1.8L9.0 1.8L9.2 3.5L10.4 3.9L11.7 2.9L13.1 4.3L12.1 5.7L12.5 6.8L14.2 7.0L14.2 9.0L12.5 9.2L12.1 10.3L13.1 11.7L11.7 13.1L10.4 12.1L9.2 12.5L9.0 14.2L7.0 14.2L6.8 12.5L5.7 12.1L4.3 13.1L2.9 11.7L3.9 10.3L3.5 9.2L1.8 9.0L1.8 7.0L3.5 6.8L3.9 5.6L2.9 4.3L4.3 2.9L5.6 3.9Z"/></svg>`,
  filter: `${SVG_DESK}<path d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3"/></svg>`,
  chat: `${SVG_DESK}<path d="M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z"/></svg>`,
  team: `${SVG_DESK}<circle cx="6" cy="6" r="2.2"/><path d="M2 13c0-2.2 1.8-3.6 4-3.6S10 10.8 10 13M10.5 4.2a2 2 0 0 1 0 3.8M11.6 9.6c1.5.4 2.4 1.6 2.4 3.4"/></svg>`,
  pc: `${SVG_DESK}<rect x="2.5" y="3" width="11" height="7.5" rx="1.2"/><path d="M1.5 13h13"/></svg>`,
  shield: `${SVG_DESK}<path d="M8 1.8l5 1.8v4c0 3.2-2.1 5.3-5 6.6-2.9-1.3-5-3.4-5-6.6v-4z"/></svg>`,
  bell: `${SVG_DESK}<path d="M4.2 11V7.2a3.8 3.8 0 0 1 7.6 0V11l1 1.2H3.2z"/><path d="M6.8 14h2.4"/></svg>`,
  image: `${SVG_DESK}<rect x="2.4" y="3.2" width="11.2" height="9.6" rx="1.4"/><path d="m3 11.2 3-3 2.3 2.3 2-1.8 2.7 2.7"/><circle cx="10.6" cy="6" r=".9"/></svg>`,
  theme: `${SVG_DESK}<circle cx="8" cy="8" r="5.6"/><path d="M8 2.4v11.2"/></svg>`,
  text: `${SVG_DESK}<path d="M3 4h10M8 4v9"/></svg>`,
  home: `${SVG_DESK}<path d="M2.5 7.5L8 3l5.5 4.5M4 6.5V13h8V6.5"/></svg>`,
  signOut: `${SVG_DESK}<path d="M6.5 13H3V3h3.5M10 5l3 3-3 3M13 8H6.5"/></svg>`,
  terminal: `${SVG_DESK}<rect x="2" y="3" width="12" height="10" rx="1.4"/><path d="M4.8 6.3L6.6 8l-1.8 1.7M8.4 10h2.8"/></svg>`,
  pen: `${SVG_DESK}<path d="M10.8 2.8l2.4 2.4L6 12.4l-3 .6.6-3z"/></svg>`,
  // Managing a chat: the desktop's chat menu.
  more: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></svg>',
  pin: `${SVG_DESK}<path d="M5.5 2.5h5M6.3 2.5v4L4.5 9h7L9.7 6.5v-4M8 9v4.5"/></svg>`,
  archive: `${SVG_DESK}<path d="M2 3.5h12v3H2zM3 6.5V13h10V6.5M6.5 9h3"/></svg>`,
  trash: `${SVG_DESK}<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5L5 13h6l.5-8.5"/></svg>`,
  branch: `${SVG_DESK}<circle cx="4.5" cy="4" r="1.5"/><circle cx="4.5" cy="12" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5.5v5M11.5 7c0 2.5-4 2-6 3.8"/></svg>`,
  redo: `${SVG_DESK}<path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3"/></svg>`,
  clock: `${SVG_DESK}<circle cx="8" cy="8" r="5.6"/><path d="M8 4.8V8l2.2 1.6"/></svg>`,
  chip: `${SVG_DESK}<rect x="4" y="4" width="8" height="8" rx="1.4"/><path d="M6.3 1.8V4M9.7 1.8V4M6.3 12v2.2M9.7 12v2.2M1.8 6.3H4M1.8 9.7H4M12 6.3h2.2M12 9.7h2.2"/></svg>`,
  plug: `${SVG_DESK}<path d="M5.5 1.8v3M10.5 1.8v3M3.8 4.8h8.4v2.4a4.2 4.2 0 0 1-8.4 0zM8 11.4v2.8"/></svg>`,
  upload: `${SVG_DESK}<path d="M8 10.5V3M4.8 6L8 2.8 11.2 6M3 11v2.2h10V11"/></svg>`,
  download: `${SVG_DESK}<path d="M8 2.8v7.5M4.8 7.2L8 10.4l3.2-3.2M3 11v2.2h10V11"/></svg>`,
  undo: `${SVG_DESK}<path d="M3 8a5 5 0 1 0 1.6-3.7M3 2.5v3h3"/></svg>`,
  // What Jenny keeps and the owner's own pages; the ticket is the desktop's.
  calendar: `${SVG_DESK}<rect x="2.5" y="3.5" width="11" height="10" rx="1.4"/><path d="M2.5 6.8h11M5.5 2v3M10.5 2v3"/></svg>`,
  board: `${SVG_DESK}<rect x="2" y="2.5" width="5.2" height="4.2" rx="1"/><rect x="8.8" y="9.3" width="5.2" height="4.2" rx="1"/><path d="M7.2 4.6h2.7a1.5 1.5 0 0 1 1.5 1.5v3.2"/></svg>`,
  memory: `${SVG_DESK}<path d="M4.5 2.5h7v11L8 10.8l-3.5 2.7z"/></svg>`,
  chart: `${SVG_DESK}<path d="M3.5 13V9M8 13V3M12.5 13V6.5"/></svg>`,
  ticket: `${SVG_DESK}<path d="M2.5 5h11v2a1 1 0 0 0 0 2v2h-11V9a1 1 0 0 0 0-2zM9.5 5v6"/></svg>`,
  smile: `${SVG_DESK}<circle cx="8" cy="8" r="5.6"/><path d="M5.7 9.4a2.7 2.7 0 0 0 4.6 0M6.2 6.4h.01M9.8 6.4h.01"/></svg>`,
  person: `${SVG_DESK}<circle cx="8" cy="5.4" r="2.4"/><path d="M3.4 13.2c0-2.4 2-3.9 4.6-3.9s4.6 1.5 4.6 3.9"/></svg>`,
  ribbon: `${SVG_DESK}<path d="M4.5 2.5h7v11L8 10.75 4.5 13.5Z"/></svg>`,
  lock: `${SVG_DESK}<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>`,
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
