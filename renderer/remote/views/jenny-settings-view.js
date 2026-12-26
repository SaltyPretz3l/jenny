'use strict';

// Jenny's settings from a phone with Full control (row 277, G14): the PC's closed list, one card for each group. A
// switch moves, and a value changes, only after the PC has answered.
const { el } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, switchRow, statusLine,
} = require('../remote-places');
const toggleSwitch = require('../../inventory/toggle-switch');
const { createRunScreen, addNote } = require('./run-parts');
const {
  sectionsOf, knownSettings, optionWords, needsWindow, refusalWords,
} = require('./jenny-settings-words');

// Sends one change, or answers null when the PC refused it or one is already on its way.
const change = (screen, key, value, control, line = null) => screen.once(key, () => screen.send('settings.change', { key, value }, { line }), control);

function wordOf(row, value, jt) {
  const own = optionWords(jt)[row.key];
  if (own && Object.hasOwn(own, value)) return own[value];
  return row.options?.find((option) => option.value === value)?.label ?? String(value);
}

function openChoice(doc, row, screen) {
  const line = statusLine(doc);

  async function pick(value, node) {
    if (value !== row.value && !await change(screen, row.key, value, node, line)) return;
    sheet.close();
  }

  const choices = (row.options || []).map((option) => optionRow(doc, {
    label: wordOf(row, option.value, screen.jt),
    pressed: option.value === row.value,
    data: { pick: option.value, key: `pick:${option.value}` },
    onPick: (event) => { void pick(option.value, event.currentTarget); },
  }));
  const sheet = openSheet(doc, screen.host(), { title: row.label, children: [card(doc, choices), line] });
  // A long list (languages, sizes) starts at the present choice. Both boxes are measured, so the sheet's way in does
  // not matter.
  const present = sheet.panel.querySelector('[aria-pressed="true"]');
  if (!present) return;
  const box = present.getBoundingClientRect();
  sheet.panel.scrollTop += box.top - sheet.panel.getBoundingClientRect().top - (sheet.panel.clientHeight - box.height) / 2;
}

// `off`: a notification choice while notifications are off altogether.
function settingNode(doc, row, screen, off) {
  const { jt } = screen;
  const { iconName, label } = row;
  const key = `setting:${row.key}`;
  if (!row.available) {
    const grey = cardRow(doc, { iconName, label, data: { key } });
    addNote(doc, grey, needsWindow(jt));
    grey.disabled = true;
    return grey;
  }
  if (row.kind === 'boolean') {
    const { root, track } = switchRow(doc, {
      id: `rp-setting-${row.key}`, iconName, label, onTap: (next) => { void change(screen, row.key, next, track); },
    });
    root.setAttribute('data-key', key);
    toggleSwitch.setChecked(track, row.value === true);
    toggleSwitch.setDisabled(track, off);
    return root;
  }
  const node = cardRow(doc, { iconName, label, value: wordOf(row, row.value, jt), data: { key } });
  if (row.key === 'ui_language') addNote(doc, node, jt('remote.pwa.jennySettings.restart', 'Changes after Jenny restarts.'));
  node.addEventListener('click', () => openChoice(doc, row, screen));
  return node;
}

function draw(doc, data, screen) {
  const { jt } = screen;
  const known = knownSettings(jt);
  const sent = new Map(data.settings.map((row) => [row.key, row]));
  const rows = [
    ...known.filter(([key]) => sent.has(key)).map(([key, section, iconName, label]) => ({
      ...sent.get(key), section, iconName, label,
    })),
    ...data.settings.filter((row) => !known.some(([key]) => key === row.key)).map((row) => ({ ...row, section: 'more', iconName: 'gear' })),
  ];
  const muted = sent.get('notifications_enabled')?.value === false;
  const isOff = (row) => muted && row.available && row.section === 'alerts' && row.key !== 'notifications_enabled';
  return sectionsOf(jt).flatMap(([section, title]) => {
    const mine = rows.filter((row) => row.section === section);
    if (!mine.length) return [];
    return [
      el(doc, 'h2', { className: 'rp-subhead', text: title }),
      card(doc, mine.map((row) => settingNode(doc, row, screen, isOff(row)))),
      mine.some(isOff)
        ? el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.jennySettings.turnOn', 'Turn on Notifications to change these.') })
        : null,
    ];
  });
}

const createJennySettingsView = createRunScreen({ operation: 'settings.list', draw, wordsOf: refusalWords });

module.exports = { createJennySettingsView };
