'use strict';

/* Golden characterization test for services/shell-config-migrations.js (row 235 W1.3).
 *
 * Exercises representative user profiles at versions v1, v20, v33, v41, v47, v59,
 * and v61 through normalizeState() and serializeState() and pins the exact JSON
 * output against fixtures/shell-config-migration-ladder.golden.json so pruning
 * dead/redundant migration steps cannot alter any user-profile upgrade path.
 * Registered in scripts/tests/run-dist-tests.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { normalizeState, serializeState } = require('../../services/shell-config-state');

const GOLDEN_PATH = path.join(__dirname, 'fixtures', 'shell-config-migration-ladder.golden.json');

function buildLadderFixtures() {
  return {
    v1: {
      version: 1,
      offline_intelligence: { enabled: true },
      workspace_state: { activeSessionId: 's-v1', openSessionIds: ['s-v1'] },
      companion: { mode: 'off' },
      followUps: [{ id: 'fu-1', label: 'Old follow-up', archivedAt: '2026-01-01T00:00:00Z', history: [{ kind: 'created' }] }],
      skills: { bundledEnabled: true, userEnabled: true, projectEnabled: true },
      tips: { enabled: true },
      feature_overrides: {
        auto_dream: true,
        workspace_auto_save: false,
        tips_surface: true,
        token_budget: false,
        memory_extraction: true,
        prompt_cache: true,
      },
      chat_ui: { zoomPercent: 110 },
      local_engines: { ollama: { baseUrl: 'http://127.0.0.1:11434' } },
      onboarding: { completed: true },
      assistant_identity: { agentName: 'Jenny', profile: 'warm', customText: 'Legacy note' },
      codex_cli: { enabled: false },
      jen_e: { legacy: true },
      speech: { enabled: true },
      home: {
        scratchpad: { text: 'v1 scratchpad', updatedAt: '2026-01-01T00:00:00Z' },
        weather: { lat: 40.7, lon: -74.0, units: 'imperial' },
      },
      workspaceIde: {
        openTabs: ['README.md'],
        activeTab: 'README.md',
        railPanel: 'terminal',
      },
      window_ui: { app_zoom_percent: 100 },
      chunk_inactivity_seconds: 90,
      preserve_thinking: true,
      tools_browser_enabled: true,
      tools_workspace_root: 'D:/Work/demo',
      engine_tuning: { maxToolsPerTurn: 40, maxLoopIterations: 12, maxChatLoopIterations: 5 },
    },
    v20: {
      version: 20,
      speech: { enabled: true },
      featureOverrides: {
        auto_dream: true,
        workspace_auto_save: false,
        cost_tracker: true,
        prompt_cache: false,
      },
      home: { scratchpad: { text: 'v20 scratchpad' } },
      workspaceIde: {
        openTabs: ['src/index.js'],
        activeTab: 'src/index.js',
        railPanel: 'explorer',
        fontSize: 15,
      },
      window_ui: { app_zoom_percent: '100' },
      skills: { bundledEnabled: true, userEnabled: true, projectEnabled: true },
      tips: { enabled: true },
      toolsWorkspaceRoot: 'D:/Work/v20',
    },
    v33: {
      version: 33,
      workspaceIde: {
        openTabs: ['app.js'],
        activeTab: 'app.js',
        railPanel: 'search',
        panelLocations: { explorer: 'primary', search: 'primary', changes: 'primary', git: 'primary' },
        secondaryPanelOpen: true,
        secondaryPanel: 'search',
      },
      windowUi: { appZoomPercent: 110 },
      featureOverrides: { workspace_auto_save: false, tips_surface: true },
      tips: { enabled: false },
      followUps: [{ id: 'fu-33', label: 'Keep history', archivedAt: '', history: [{ kind: 'created', at: '2026-06-01T00:00:00Z' }] }],
      toolsWorkspaceRoot: 'D:/Work/v33',
    },
    v41: {
      version: 41,
      workspaceIde: {
        preferences: { fontSize: 14, autoSaveMode: 'afterDelay', autoSaveEnabled: true },
        roots: { 'D:/Work/v41': { openTabs: ['main.js'], activeTab: 'main.js' } },
      },
      skills: { bundledEnabled: true, userEnabled: true, projectEnabled: true },
      featureOverrides: { prompt_cache: true, tool_search: false, tips_surface: true },
      tips: { enabled: true },
      assistantIdentity: { agentName: 'Jenny', profile: 'warm', customText: 'Retire me' },
      temperature: 0.4,
      workspace: {
        activeSessionId: 's1',
        openSessionIds: ['s1', 's2'],
        panes: [
          { id: 'pane-0', sessionId: 's1' },
          { id: 'pane-1', sessionId: 's2' },
        ],
      },
    },
    v47: {
      version: 47,
      workspaceIde: {
        preferences: { fontSize: 13 },
        roots: {},
      },
      skills: { bundledEnabled: true, userEnabled: true, projectEnabled: false },
      temperature: 0.7,
      toolsBrowserEnabled: true,
      defaultRunMode: 'ask',
      windowUi: { appZoomPercent: 100 },
      featureOverrides: { token_budget: false },
      engineTuning: {
        maxLoopIterations: 20,
        tokenBudgetReservedForSummary: 500,
        maxToolsPerTurn: 250,
        maxChatLoopIterations: 5,
      },
    },
    v59: {
      version: 59,
      workspace: {
        activeSessionId: 'a',
        openSessionIds: ['a', 'b'],
        panes: [
          { id: 'pane-0', sessionId: 'a' },
          { id: 'pane-1', sessionId: 'b' },
        ],
      },
      engineTuning: {
        maxToolsPerTurn: 200,
        maxChatLoopIterations: 40,
        maxSubAgentLoopIterations: 30,
      },
    },
    v61: {
      version: 61,
      engineTuning: {
        maxToolsPerTurn: 40,
        cloudMaxToolsPerTurn: 200,
        maxChatLoopIterations: 5,
        maxToolCallsPerSession: 5000,
        maxLoopWallSeconds: 7200,
        maxSubAgentLoopIterations: 60,
      },
    },
  };
}

// POSIX paths must be absolute and independent of the checkout. Freeze both IDs.
const POSIX_ROOTS = [
  ['D:/Work/demo', 'root_1d8849fe6594826d7aeb9b61', 'root_73097143c6f16403b37c448f'],
  ['D:/Work/v20', 'root_4b8a8d98db764561ca37f83c', 'root_37633168c7877b000733bf46'],
  ['D:/Work/v33', 'root_ca20718b3ca257db6e449013', 'root_68058bc4c5a45b050e28035a'],
];

function platformFixture(value) {
  if (process.platform === 'win32') return value;
  let json = JSON.stringify(value);
  for (const [drivePath, windowsId, posixId] of POSIX_ROOTS) {
    json = json.replaceAll(drivePath, drivePath.slice(2)).replaceAll(windowsId, posixId);
  }
  return JSON.parse(json);
}

function runLadder() {
  const fixtures = platformFixture(buildLadderFixtures());
  const results = {};
  for (const [label, raw] of Object.entries(fixtures)) {
    const normalized = normalizeState(raw);
    results[label] = {
      normalized,
      serialized: serializeState(normalized),
    };
  }
  return results;
}

test('shell-config migration ladder produces byte-identical upgrades for v1, v20, v33, v41, v47, v59, and v61', () => {
  const expected = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
  // The frozen golden was recorded on Windows. On POSIX the drive-letter
  // fixtures resolve relative to the checkout, producing different root IDs.
  if (process.platform !== 'win32') {
    for (const { normalized, serialized } of Object.values(expected)) {
      for (const state of [normalized, serialized]) {
        const { rootLru, roots } = state.workspaceIde;
        if (!state.toolsWorkspaceRoot || !rootLru.length) continue;
        const [windowsId] = rootLru;
        assert.deepEqual(rootLru, [windowsId]);
        assert.deepEqual(Object.keys(roots), [windowsId]);
        const hash = createHash('sha256').update(path.resolve(state.toolsWorkspaceRoot)).digest('hex');
        const rootId = `root_${hash.slice(0, 24)}`;
        state.workspaceIde.rootLru = [rootId];
        state.workspaceIde.roots = { [rootId]: roots[windowsId] };
      }
    }
  }
  const actual = JSON.parse(JSON.stringify(runLadder()));
  assert.deepEqual(actual, platformFixture(expected));
});
