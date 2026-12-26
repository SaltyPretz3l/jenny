'use strict';

// The sheet behind the PC-name pill (owner's pick D3 A, row 277): the places of this page beside the chat list.
const { el, button, fromHtml } = require('./remote-dom');
const { icon } = require('./remote-icons');
const { openSheet } = require('./remote-overlay');
const toggleSwitch = require('../inventory/toggle-switch');

const PLACE_ICONS = Object.freeze({ chats: 'chat', team: 'team', home: 'home', 'project-files': 'folder', boards: 'board', settings: 'gear' });

// The glyph at the start of a card's row.
const glyph = (doc, name) => el(doc, 'span', { className: 'rp-set__ico' }, [icon(doc, name)]);

// The heading over a card, and the one line of a screen or a part with nothing in it.
const subhead = (doc, text) => el(doc, 'h2', { className: 'rp-subhead', text });
const quiet = (doc, text) => el(doc, 'p', { className: 'rp-note rp-empty', text });

// A round button that is only its glyph. `more` goes to the button as it is.
const roundButton = (doc, iconName, ariaLabel, { key, ...more } = {}) => button(doc, {
  plain: true, className: 'rp-roundbtn', ariaLabel, dataset: { key }, children: [icon(doc, iconName)], ...more,
});

// Where a refusal is said, next to what was asked. Empty until then.
const statusLine = (doc, role = 'notice') => el(doc, 'p', { className: 'rp-note rp-notice', data: { role }, attrs: { role: 'status' } });

// One line of a card: a glyph, a name, what it is now, and a mark that it opens something.
function cardRow(doc, { iconName, label, value = '', data = {} }) {
  return button(doc, {
    plain: true,
    className: 'rp-set',
    dataset: data,
    children: [
      glyph(doc, iconName),
      el(doc, 'span', { className: 'rp-set__t', text: label }),
      el(doc, 'span', { className: 'rp-set__v', text: value }),
      icon(doc, 'chevRight'),
    ],
  });
}

const card = (doc, rows) => el(doc, 'div', { className: 'rp-card' }, rows);

// One choice of a card: its words, a note under them, and whether it is the one in use.
function optionRow(doc, {
  label, note = '', pressed, disabled = false, data, onPick = null,
}) {
  const row = button(doc, {
    plain: true,
    className: 'rp-opt',
    ariaPressed: pressed,
    disabled,
    dataset: data,
    children: [el(doc, 'span', { className: 'rp-opt__t' }, [label, note ? el(doc, 'span', { className: 'rp-opt__note', text: note }) : null])],
  });
  if (onPick) row.addEventListener('click', onPick);
  return row;
}

// A card row that is a switch: the whole row is its label, so a tap anywhere on it works. `onTap` gets the position asked
// for; the caller moves the switch once the PC has answered.
function switchRow(doc, {
  id, iconName, label, description, onTap,
}) {
  const nameId = `${id}-name`;
  const root = fromHtml(doc, toggleSwitch.toggleSwitch({
    id, label, labelledBy: nameId, className: 'rp-set rp-alerts', ...(description === undefined ? {} : { description, descriptionId: `${id}-why` }),
  }));
  root.querySelector('.inv-toggle-label').setAttribute('id', nameId);
  const track = root.querySelector('[role="switch"]');
  // A card row's order: glyph, words, then the switch at the far end.
  root.prepend(glyph(doc, iconName));
  root.append(track);
  (root.querySelector('.inv-toggle-label-group') || root.querySelector('.inv-toggle-label')).classList.add('rp-set__t');
  track.addEventListener('click', () => onTap(track.getAttribute('aria-checked') !== 'true'));
  return { root, track, why: root.querySelector('.inv-toggle-description') };
}

// places: [{ name, label, value, off }]; the current one is marked, and one that is `off` stays, grey.
function openPlaces(doc, host, { title, places, current, onGo }) {
  const rows = places.map((place) => {
    const row = cardRow(doc, { iconName: PLACE_ICONS[place.name], label: place.label, value: place.value, data: { stop: place.name } });
    if (place.name === current) row.setAttribute('aria-current', 'page');
    row.disabled = place.off === true;
    row.addEventListener('click', () => onGo(place.name, { name: place.label }));
    return row;
  });
  return openSheet(doc, host, { title, children: [card(doc, rows)] });
}

// The part of a sheet that holds fields and buttons.
const pad = (doc, children) => el(doc, 'div', { className: 'rp-sheet__body rp-checkpad' }, children);

module.exports = {
  openPlaces, card, cardRow, optionRow, switchRow, statusLine, glyph, pad, subhead, quiet, roundButton,
};
