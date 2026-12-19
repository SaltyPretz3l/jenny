'use strict';

// Throwaway profile + sample workspace for one demo clip recording.
//
// Builds on the dev capture-ui seedProfile() (replay engine, setup complete, the
// workspace root already pointed at the sibling workspace dir), then opens the
// window maximized at the recording zoom (window-state.json + windowUi),
// materializes the ledger-cli fixture, commits it, applies WORKING_TREE_EDIT so
// the IDE gutter has a modified hunk, and seeds the history the clips are
// framed by (demo-sessions.js): past chats in the sidebar, written through the
// app's own session store; a week of calendar events; and a project-scoped
// Home grant so the calendar clip's writes run without an approval stop. The
// scene's replay script is copied in with its relative
// date tokens resolved against `now`. Everything lives under a temp dir that
// cleanupDemoProfile() removes.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { normalizeState } = require('../../services/shell-config-state');
const { ElectronSessionStore } = require('../../services/backend/electron-session-store');
const { ToolPermissionStore } = require('../../services/tools/tool-permission-store');
const { ProjectStore } = require('../../services/projects/project-store');
const { ProjectService } = require('../../services/projects/project-service');
const { ProjectWorkspacePool } = require('../../services/projects/project-workspace-pool');
const { RECORDING, replayScriptPath: resolveReplayScriptPath } = require('./demo-scenes');
const { WORKING_TREE_EDIT, materialize } = require('./demo-fixture');
const { DEMO_MODEL, buildSeededSessions, buildSeededCalendarEvents } = require('./demo-sessions');
const { resolveDateTokens, localDateStamp } = require('./demo-dates');
const { resolveTokens } = require('./demo-scene-drivers');
const { DISCLOSURE_VERSION } = require('../../shared/setup-disclosure');

const CALENDAR_STORE_FILE = 'home-calendar.json';
const CALENDAR_STORE_VERSION = 1;
const ownedDemoDirectories = new Map();

function ownDirectory(directory) {
  const stat = fs.statSync(directory);
  ownedDemoDirectories.set(directory, { realPath: fs.realpathSync(directory), dev: stat.dev, ino: stat.ino });
  return directory;
}

// The sample project lives at a neutral, readable path rather than under the
// temp profile: the IDE terminal's prompt prints the workspace path, and a
// %TEMP% path would put the recording machine's user name into every clip.
function demoWorkspaceDir({ parentDir = process.platform === 'win32'
  ? process.env.PUBLIC || 'C:\\Users\\Public' : os.tmpdir() } = {}) {
  // Atomic allocation never reuses another recording's or a user's directory.
  return ownDirectory(fs.mkdtempSync(path.join(parentDir, 'ledger-cli-')));
}

function runGit(workspace, args) {
  const result = childProcess.spawnSync('git', args, {
    cwd: workspace,
    stdio: 'pipe',
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || String(result.stderr || '').trim();
    throw new Error(`demo fixture git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

// Past chats for the history sidebar. The store assigns ids and writes the
// current split layout; the timestamps it stamps are "now", so the seeded
// ages are patched into the flushed files afterwards (the sidebar groups by
// updated_at, the session by created_at).
function seedDemoSessions(profile, now = Date.now(), projectId) {
  const targetProjectId = String(projectId || '').trim();
  if (!targetProjectId) throw new TypeError('Seeded demo sessions require a project id.');
  const storePath = path.join(profile, 'sessions.json');
  const store = new ElectronSessionStore(storePath, { writeDebounceMs: 0 });
  const seeded = [];
  try {
    for (const entry of buildSeededSessions(now)) {
      const summary = store.createSession({ title: entry.title, projectId: targetProjectId });
      if (!summary || !summary.id) {
        throw new Error(`demo profile: could not create seeded session "${entry.title}"`);
      }
      for (const message of entry.messages) {
        store.appendMessage(summary.id, message);
      }
      if (entry.pinned) {
        store.setSessionMeta(summary.id, { pinned: true });
      }
      seeded.push({ id: summary.id, entry });
    }
    store.flush();
  } finally {
    store.dispose();
  }

  const sessionsDir = path.join(profile, 'sessions');
  const indexPath = path.join(sessionsDir, '_index.json');
  const index = readJson(indexPath);
  for (const { id, entry } of seeded) {
    const stamps = {
      created_at: entry.createdAt,
      updated_at: entry.updatedAt,
      session_start_date: localDateStamp(new Date(entry.createdAt)),
      last_model_used: DEMO_MODEL,
    };
    const sessionPath = path.join(sessionsDir, `${id}.json`);
    const payload = readJson(sessionPath);
    Object.assign(payload.session, stamps);
    writeJson(sessionPath, payload);
    if (!index.sessions || !index.sessions[id]) {
      throw new Error(`demo profile: seeded session ${id} missing from the session index`);
    }
    Object.assign(index.sessions[id], stamps);
  }
  writeJson(indexPath, index);
  return seeded.map(({ id }) => id);
}

function seedDemoCalendar(profile, now = Date.now()) {
  writeJson(path.join(profile, CALENDAR_STORE_FILE), {
    version: CALENDAR_STORE_VERSION,
    events: buildSeededCalendarEvents(now),
  });
}

function seedDemoToolPolicy(profile, workspace) {
  if (!workspace) throw new TypeError('Demo tool policy requires its explicit workspace.');
  const projectService = new ProjectService({
    store: new ProjectStore(path.join(profile, 'projects.json')),
  });
  const created = projectService.create({ name: 'Ledger CLI' });
  if (!created.ok) throw new Error(`Demo project creation failed: ${created.reason}`);
  const bound = projectService.bindRoot(created.project.id, workspace, {
    expectedRevision: created.project.root_revision,
  });
  if (!bound.ok) throw new Error(`Demo project binding failed: ${bound.reason}`);
  const capture = new ProjectWorkspacePool({ projectService }).capture(created.project.id);
  if (!capture.ok) throw new Error(`Demo project authority failed: ${capture.reason}`);
  const store = new ToolPermissionStore(path.join(profile, 'tool-permissions.json'));
  store.setPolicy('home', 'ask');
  store.grantAlwaysAllow('home', {}, capture.authority);
  return capture.authority;
}

// The scene's replay script with its {{date+N}} / {{weekday+N}} and scene tokens
// (e.g. {{fixtureUrl}}) resolved, written next to the profile so the repo copy stays static.
function materializeReplayScript(scene, base, now, tokens = {}) {
  const sourcePath = resolveReplayScriptPath(scene);
  if (!sourcePath) {
    return null;
  }
  const resolved = resolveTokens(resolveDateTokens(fs.readFileSync(sourcePath, 'utf8'), now), tokens);
  JSON.parse(resolved); // a token must never break the script
  const targetPath = path.join(base, path.basename(sourcePath));
  fs.writeFileSync(targetPath, resolved, 'utf8');
  return targetPath;
}

function seedDemoProfile(scene, { recording = RECORDING, now = Date.now(), tokens = {}, mockLlmBaseUrl = null, mockLlmModel = null } = {}) {
  const { base, profile } = require('../dev/capture-ui').seedProfile();
  ownDirectory(base);
  let workspace;
  try {
    workspace = demoWorkspaceDir();
    return populateDemoProfile(scene, { base, profile, workspace, recording, now, tokens, mockLlmBaseUrl, mockLlmModel });
  } catch (error) {
    cleanupDemoProfile({ base, workspace });
    throw error;
  }
}

function populateDemoProfile(scene, { base, profile, workspace, recording, now, tokens = {}, mockLlmBaseUrl = null, mockLlmModel = null }) {
  // Maximized window (the app's full-screen look) at the recording zoom.
  writeJson(path.join(profile, 'window-state.json'), {
    version: 1,
    normalBounds: { x: 80, y: 60, width: 1600, height: 930 },
    isMaximized: recording.maximized === true,
    displayId: null,
    updatedAt: new Date(now).toISOString(),
  });
  const shellConfigPath = path.join(profile, 'shell-config.json');
  // Migrate the v22 seed to the current version FIRST (tips off, pane layout
  // seeded), then pin the intentional recording zoom so no later default-flip
  // migration (v57 moved a stored 100 to 110) runs over it at app load.
  const shellConfig = normalizeState(readJson(shellConfigPath));
  shellConfig.windowUi = { ...shellConfig.windowUi, appZoomPercent: recording.appZoomPercent };
  shellConfig.toolsWorkspaceRoot = workspace;
  // The one-time "How Jenny works" disclosure and the one-time Docker command
  // sandbox offer toast are marked done up front so neither covers or blocks
  // clicks in the demo capture.
  shellConfig.commandSandbox = {
    ...shellConfig.commandSandbox,
    enabled: false,
    intro: 'done',
  };
  shellConfig.setup = {
    ...shellConfig.setup,
    acknowledgedVersion: DISCLOSURE_VERSION,
    acknowledgedAt: new Date(now).toISOString(),
    steps: { ...shellConfig.setup?.steps, acknowledgement: 'done' },
  };
  if (mockLlmBaseUrl) {
    let parsedPort = 8033;
    try { parsedPort = Number(new URL(mockLlmBaseUrl).port) || 8033; } catch (_err) { /* default */ }
    shellConfig.preferredEngineType = 'openai-compatible';
    shellConfig.localEngines = {
      ...shellConfig.localEngines,
      openaiCompatible: {
        ...shellConfig.localEngines?.openaiCompatible,
        port: parsedPort,
        apiUrl: mockLlmBaseUrl,
      },
    };
    if (mockLlmModel) {
      shellConfig.offlineIntelligence = {
        ...shellConfig.offlineIntelligence,
        preferredLocalModel: mockLlmModel,
      };
    }
  }
  writeJson(shellConfigPath, shellConfig);

  const projectAuthority = seedDemoToolPolicy(profile, workspace);
  seedDemoSessions(profile, now, projectAuthority.project_id);
  seedDemoCalendar(profile, now);

  materialize(workspace);
  runGit(workspace, ['-c', 'core.autocrlf=false', 'init', '-q']);
  runGit(workspace, [
    '-c', 'core.autocrlf=false',
    '-c', 'user.name=Demo',
    '-c', 'user.email=demo@localhost',
    'add', '-A',
  ]);
  runGit(workspace, [
    '-c', 'core.autocrlf=false',
    '-c', 'user.name=Demo',
    '-c', 'user.email=demo@localhost',
    'commit', '-q', '-m', 'Initial ledger-cli',
  ]);

  const editPath = path.join(workspace, ...WORKING_TREE_EDIT.path.split('/'));
  const original = fs.readFileSync(editPath, 'utf8');
  const occurrences = original.split(WORKING_TREE_EDIT.find).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `demo fixture edit target ${WORKING_TREE_EDIT.path} must contain the expected text exactly once (found ${occurrences})`
    );
  }
  fs.writeFileSync(
    editPath,
    original.replace(WORKING_TREE_EDIT.find, WORKING_TREE_EDIT.replace),
    'utf8'
  );

  return {
    base,
    profile,
    workspace,
    projectId: projectAuthority.project_id,
    now,
    replayScriptPath: materializeReplayScript(scene, base, now, tokens),
  };
}

// The board clip's starting board for the demo project, written through the
// app's own board service before launch: the entry point, one command, the
// parser and the ledger file with their arrows, plus the rule they share.
// Aliases follow add order (n1, f2, f3, f4, f5); the board replay script's
// proposal names them.
async function seedDemoBoard(profile, projectId) {
  const crypto = require('node:crypto');
  const { createBoardStore } = require('../../services/boards/board-store');
  const { createBoardService } = require('../../services/boards/board-service');
  const service = createBoardService({
    store: createBoardStore({ userDataPath: profile }),
    makeId: () => crypto.randomUUID(),
  });
  const made = await service.create({ projectId, name: 'How a command runs' });
  if (!made.ok) throw new Error(`demo board create: ${made.reason}`);
  const boardId = made.board.id;
  const id = () => crypto.randomUUID();
  const [rule, entry, add, parser, ledger] = [id(), id(), id(), id(), id()];
  const card = (cardId, kind, x, y, data) => ({ op: 'card.add', card: { id: cardId, kind, x, y, data } });
  const arrow = (from, to, label, style = 'solid') => ({
    op: 'connector.add',
    connector: { id: id(), from, to, label, style, ends: 'end' },
  });
  const applied = await service.apply({
    boardId,
    batch: {
      batch_id: 'demo-seed-1',
      board_id: boardId,
      ops: [
        card(rule, 'note', 340, -220, { text: 'Amounts are stored as integer cents' }),
        card(entry, 'file', 0, 120, { path: 'src/index.js', title: '' }),
        card(add, 'file', 340, 0, { path: 'src/commands/add.js', title: '' }),
        card(parser, 'file', 680, 0, { path: 'src/parser.js', title: '' }),
        card(ledger, 'file', 680, 220, { path: 'src/ledger-file.js', title: '' }),
        arrow(entry, add, 'dispatches'),
        arrow(add, parser, 'parses with'),
        arrow(add, ledger, 'appends via'),
        arrow(rule, parser, '', 'dashed'),
      ],
    },
  });
  if (!applied.ok) throw new Error(`demo board apply: ${applied.reason} ${applied.detail || ''}`.trim());
  return boardId;
}

function cleanupDemoProfile({ base, workspace }) {
  for (const dir of [base, workspace]) {
    const owned = ownedDemoDirectories.get(dir);
    if (!owned) continue;
    try {
      // Do not follow a replaced root or an ancestor redirected by a junction.
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || fs.realpathSync(dir) !== owned.realPath
        || stat.dev !== owned.dev || stat.ino !== owned.ino) continue;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (_error) {
      // Leave the directory intact if Windows retains handles beyond the bounded retries.
    } finally {
      ownedDemoDirectories.delete(dir);
    }
  }
}

module.exports = {
  seedDemoProfile,
  seedDemoBoard,
  cleanupDemoProfile,
  demoWorkspaceDir,
  seedDemoSessions,
  seedDemoCalendar,
  seedDemoToolPolicy,
  materializeReplayScript,
};
