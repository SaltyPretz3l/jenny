'use strict';

// Current-surface screenshot scenario table.

// The permanent toprail order — matches VIEW_TAB_ORDER in the renderer nav and
// the tab element ids the GUI smoke suite drives (#homeTopRailTab, …).
const VIEW_TAB_ORDER = Object.freeze(['home', 'chat', 'ide', 'logs', 'settings']);

// Vocabulary from the removed face/personality era. Any scenario whose name or
// description mentions one of these is a regression toward the stale harness.
const FORBIDDEN_LEGACY_TOKENS = Object.freeze([
  'jenny-vectrex',
  'jennygc2',
  'vectrex',
  'floating jenny',
  'floating face',
  'side sprite',
  'holo border',
  'roam the workspace',
  'jenny face',
]);

// Ordered so a single left-to-right walk of the toprail captures them all.
const CAPTURE_SCENARIOS = Object.freeze([
  Object.freeze({
    name: 'home',
    view: 'home',
    outputBasename: 'ui-capture-home',
    description: 'Home dashboard on a fresh isolated profile.',
  }),
  Object.freeze({
    name: 'chat-empty',
    view: 'chat',
    outputBasename: 'ui-capture-chat-empty',
    description: 'Chat view with no active session — the empty composer state.',
  }),
  Object.freeze({
    name: 'ide',
    view: 'ide',
    outputBasename: 'ui-capture-ide',
    description: 'Workspace IDE shell with the editor surface mounted.',
  }),
  Object.freeze({
    name: 'memory',
    view: 'settings',
    settingsSection: 'memories',
    outputBasename: 'ui-capture-memory',
    description: 'Settings Memory category with approved and pending review sections.',
  }),
  Object.freeze({
    name: 'logs',
    view: 'logs',
    outputBasename: 'ui-capture-logs',
    description: 'Activity Log full-bleed view.',
  }),
  Object.freeze({
    name: 'settings',
    view: 'settings',
    outputBasename: 'ui-capture-settings',
    description: 'Settings surface, opened to its landing section.',
  }),
]);

// The renderer toprail tab element ids follow "<view>TopRailTab". The owner-run driver clicks these.
function tabElementId(view) {
  return `${String(view)}TopRailTab`;
}

function outputFileName(scenario) {
  return `${String(scenario.outputBasename)}.png`;
}

function containsForbiddenToken(text) {
  const haystack = String(text || '').toLowerCase();
  return FORBIDDEN_LEGACY_TOKENS.find((token) => haystack.includes(token.toLowerCase())) || null;
}

// Throws on the first structural or vocabulary violation; returns true when the
// whole table is well-formed. Kept strict so the harness fails fast on a bad
// edit rather than silently capturing garbage.
function assertScenariosValid(scenarios = CAPTURE_SCENARIOS) {
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    throw new Error('capture scenarios must be a non-empty array');
  }
  const names = new Set();
  const basenames = new Set();
  for (const scenario of scenarios) {
    if (!scenario || typeof scenario !== 'object') {
      throw new Error('each capture scenario must be an object');
    }
    const { name, view, outputBasename, description } = scenario;
    if (!name || typeof name !== 'string') {
      throw new Error('each capture scenario needs a non-empty name');
    }
    if (!VIEW_TAB_ORDER.includes(view)) {
      throw new Error(
        `scenario ${name}: view "${view}" is not a current toprail view `
          + `(one of ${VIEW_TAB_ORDER.join(', ')})`
      );
    }
    if (!outputBasename || typeof outputBasename !== 'string') {
      throw new Error(`scenario ${name}: outputBasename is required`);
    }
    if (names.has(name)) {
      throw new Error(`duplicate scenario name "${name}"`);
    }
    if (basenames.has(outputBasename)) {
      throw new Error(`duplicate scenario outputBasename "${outputBasename}"`);
    }
    const forbidden = containsForbiddenToken(`${name} ${description || ''}`);
    if (forbidden) {
      throw new Error(
        `scenario ${name}: forbidden legacy-era token "${forbidden}" `
          + '(the removed face/personality vocabulary must not return)'
      );
    }
    names.add(name);
    basenames.add(outputBasename);
  }
  return true;
}

module.exports = {
  VIEW_TAB_ORDER,
  FORBIDDEN_LEGACY_TOKENS,
  CAPTURE_SCENARIOS,
  tabElementId,
  outputFileName,
  containsForbiddenToken,
  assertScenariosValid,
};
