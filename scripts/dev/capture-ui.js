'use strict';
/* global window, document */
// `window` and `document` appear only inside page.evaluate()/waitForFunction() callbacks,
// which run in the renderer's browser context — not in this Node process.

// Owner-run UI screenshot harness.
//
// OWNER-RUN ONLY. This opens a real window and needs playwright-core, so it is
// deliberately not wired into `npm test` / `run_all` / `check:all` and must not
// be launched by autonomous agents (no-auto-GUI-smoke policy). Regenerate the
// deterministic captures with the recipe in
// docs/operations/MANUAL_TEST_MATRIX.md ("UI screenshot capture harness").

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  waitForCaptureReady,
  DEFAULT_TIMEOUT_MS,
} = require('./capture-readiness');
const {
  CAPTURE_SCENARIOS,
  tabElementId,
  outputFileName,
  assertScenariosValid,
} = require('./capture-scenarios');

// Lives in scripts/dev/ (moved from the repo root 2026-09-25); the app root is two up.
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_OUTPUT_DIR = path.join(REPO_ROOT, 'docs', 'captures');
const NAV_TIMEOUT_MS = 30_000;

// Seed a fresh throwaway profile so captures never touch the real %APPDATA%
// profile and always start from a deterministic, setup-complete state (as in the GUI smoke harness).
function seedProfile() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-ui-capture-'));
  const profile = path.join(base, 'profile');
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(
    path.join(profile, 'shell-config.json'),
    JSON.stringify(
      {
        version: 22,
        preferredEngineType: 'replay',
        toolsWorkspaceRoot: workspace,
        setup: { seen: true, dismissed: true, setupComplete: true },
      },
      null,
      2
    ),
    'utf8'
  );
  return { base, profile, workspace };
}

function scrubbedJennyEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('JENNY_'))
  );
}

// Wire the pure readiness gate to a live Playwright page. Each poll does ONE
// renderer round-trip inside the injected sleep(): it reads backendPhase and
// drains freshly-appended client-log event names, projecting them to strings so
// capture-readiness.js stays decoupled from the log-entry shape. readBackendPhase
// and drainEvents then serve the values cached from that round-trip.
async function pollReadiness(page, timeoutMs) {
  const events = [];
  await waitForCaptureReady({
    readBackendPhase: () => page.__lastPhase || '',
    drainEvents: () => events.splice(0, events.length),
    timeoutMs,
    pollIntervalMs: 250,
    sleep: async (ms) => {
      const snapshot = await page.evaluate(() => {
        const agent = window.__jennyAgent;
        if (!agent) {
          return { phase: '', events: [] };
        }
        const drained = agent.drainClientLogs().map((entry) => String(entry.event || ''));
        return { phase: agent.getStateSnapshot().backendPhase, events: drained };
      });
      page.__lastPhase = snapshot.phase;
      for (const event of snapshot.events) {
        events.push(event);
      }
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  });
}

async function navigateToView(page, view) {
  await page.click(`#${tabElementId(view)}`);
  await page.waitForFunction(
    (expected) => window.__jennyAgent.getStateSnapshot().activeView === expected,
    view,
    { timeout: NAV_TIMEOUT_MS }
  );
}

async function runCapture(options = {}) {
  const outputDir = options.outputDir || DEFAULT_OUTPUT_DIR;
  const scenarios = options.scenarios || CAPTURE_SCENARIOS;
  const readyTimeoutMs = options.readyTimeoutMs || DEFAULT_TIMEOUT_MS;
  assertScenariosValid(scenarios);
  fs.mkdirSync(outputDir, { recursive: true });

  // Lazy so `node --check scripts/dev/capture-ui.js` and requiring the module for its
  // exports never force playwright-core (a devDependency) to resolve.
  const { _electron: electron } = require('playwright-core');

  const { buildPreloadBundle } = require('../build/build-preload');
  const { resolveLaunch } = require('../../start');
  buildPreloadBundle();
  const { base, profile } = seedProfile();
  const launch = resolveLaunch({
    argv: [],
    cwd: REPO_ROOT,
    env: {
      ...scrubbedJennyEnv(),
      JENNY_AGENT_DEV: '1',
      JENNY_USER_DATA_DIR: profile,
      JENNY_WINDOW_REVEAL_INACTIVE: '1',
      ELECTRON_ENABLE_LOGGING: '1',
    },
  });
  const app = await electron.launch({
    args: ['.', ...launch.forwardedArgs],
    cwd: REPO_ROOT,
    env: launch.env,
  });
  const written = [];
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => Boolean(window.__jennyAgent), null, {
      timeout: readyTimeoutMs,
    });
    await pollReadiness(page, readyTimeoutMs);

    for (const scenario of scenarios) {
      await navigateToView(page, scenario.view);
      if (scenario.settingsSection) {
        await page.evaluate((sectionId) => {
          document.getElementById(`settingsNav-${sectionId}`)?.click();
        }, scenario.settingsSection);
        await page.waitForFunction(
          (sectionId) => document.querySelector(`[data-settings-section="${sectionId}"]`)?.classList.contains('settings-section-active'),
          scenario.settingsSection,
          { timeout: NAV_TIMEOUT_MS }
        );
      }
      const outPath = path.join(outputDir, outputFileName(scenario));
      await page.screenshot({ path: outPath });
      written.push(outPath);
      console.log(`captured ${scenario.name} -> ${outPath}`);
    }
  } finally {
    try {
      await app.close();
    } catch (_error) {
      // Already closed.
    }
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch (_error) {
      // Windows can briefly hold log handles; the temp dir is harmless.
    }
  }
  return written;
}

module.exports = {
  runCapture,
  seedProfile,
  navigateToView,
  pollReadiness,
  DEFAULT_OUTPUT_DIR,
};

if (require.main === module) {
  runCapture().then(
    (written) => {
      console.log(`UI capture complete: ${written.length} screenshot(s).`);
      process.exit(0);
    },
    (error) => {
      console.error(`UI capture failed: ${error && error.message ? error.message : error}`);
      process.exit(1);
    }
  );
}
