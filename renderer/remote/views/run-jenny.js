'use strict';

// The screens for running Jenny from a phone with Full control (row 277, Wave 3), and the card of Settings that opens
// them. Each screen is a file of its own; this one only names them.
const { el } = require('../remote-dom');
const { card, cardRow } = require('../remote-places');
const { createProjectsView } = require('./projects-view');
const { createSchedulesView } = require('./schedules-view');
const { createJennySettingsView } = require('./jenny-settings-view');
const { createModelsView } = require('./models-view');
const { createConnectionsView } = require('./connections-view');
const { createRulesView } = require('./rules-view');

const RUN_VIEWS = Object.freeze({
  projects: createProjectsView,
  schedules: createSchedulesView,
  'jenny-settings': createJennySettingsView,
  models: createModelsView,
  connections: createConnectionsView,
  rules: createRulesView,
});

function runPlaces(jt) {
  return [
    ['projects', 'folder', jt('remote.pwa.run.projects', 'Projects')],
    ['schedules', 'clock', jt('remote.pwa.run.schedules', 'Schedules')],
    ['models', 'chip', jt('remote.pwa.run.models', 'Models')],
    ['connections', 'plug', jt('remote.pwa.run.connections', 'Connections')],
    ['memory', 'memory', jt('remote.pwa.run.memory', 'Memory')],
    ['usage', 'chart', jt('remote.pwa.run.usage', 'Usage')],
    ['rules', 'lock', jt('remote.pwa.run.rules', 'Saved permissions')],
    ['jenny-settings', 'gear', jt('remote.pwa.run.settings', "Jenny's settings")],
  ];
}

// `{ root, setOn }`: the rows are grey without Full control, with the reason under the card.
function runCard(doc, { nav, jt }) {
  const rows = runPlaces(jt).map(([route, iconName, label]) => {
    const row = cardRow(doc, { iconName, label, data: { run: route } });
    row.addEventListener('click', () => nav.go(route, { name: label }));
    return row;
  });
  const why = el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.pc.needsFull', 'Needs Full control, which you turn on at your PC.') });
  const root = el(doc, 'section', {}, [
    el(doc, 'h2', { className: 'rp-subhead', text: jt('remote.pwa.run.heading', 'Jenny on your PC') }), card(doc, rows), why,
  ]);
  return {
    root,
    setOn(on) {
      why.hidden = on;
      for (const row of rows) row.disabled = !on;
    },
  };
}

module.exports = { RUN_VIEWS, runCard };
