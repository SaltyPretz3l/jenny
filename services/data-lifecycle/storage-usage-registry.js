'use strict';

// Closed category registry for the "Your data" page (row 95). Every profile
// child under userData belongs to exactly one category:
//   chats      sessions, shadow store, turn journal, attachments, todo lists,
//              the conversation index, and background-memory/ipc-payloads
//   artifacts  <workspace>/.jenny/{artifacts,tool-results,quarantine}
//   jenny_other <workspace>/.jenny/* outside Jenny's known stores (size only, never cleared)
//   logs       logs, diagnostics (and ~/.companion/logs, ~/.companion/sidecar.log)
//   caches     Chromium caches, compile-cache, image-engine-scratch
//   leftovers  exports (reset/export copies) and the owned derived files
//   engines    engines/*, image-models.json (+ .part): removed per model, never here.
//              With a separate storage root (row 216 phase 2) the folders are the root's
//              models, engines and runtimes; image-models.json stays in the profile.
//   personal   everything else: config, personality, notes, calendar, secure
//              state, memory databases, session-runtime work records, Chromium
//              state (Cookies, Local Storage, ...), pid/process files, and any
//              profile child this registry does not know (size only, never cleared)
// A child a later feature adds therefore defaults to the one category that can
// never be cleared. `categoryForUserDataChild` is the mapping the guard test pins.

const path = require('node:path');
const { DERIVED_INDEX_CHILDREN } = require('./derived-indexes');
const { KNOWN_USER_DATA_CHILDREN, KNOWN_RUNTIME_CHILDREN } = require('./cleanup-service');
const { STORAGE_ROOT_CHILDREN, isWithinOrEqual } = require('./storage-root-paths');

const CATEGORY_IDS = Object.freeze(['chats', 'artifacts', 'jenny_other', 'logs', 'caches', 'leftovers', 'engines', 'personal']);
const CLEARABLE_IDS = Object.freeze(['chats', 'artifacts', 'logs', 'caches', 'leftovers']);

// Verified workspace `.jenny/` children owned by Jenny across sidecar/ and services/.
// Anything else inside `<workspace>/.jenny/` is measured under `jenny_other` (size only, never cleared).
const KNOWN_WORKSPACE_JENNY_CHILDREN = Object.freeze([
  'artifacts',
  'backups',
  'omissions',
  'omissions.db',
  'quarantine',
  'tool-results',
  'trash',
  'scratch',
  'workspace',
  'workspace-recovery.json',
  'artifact-manifest.json',
  '.gitignore',
  'scheduled_tasks.json',
  'skills',
  'models',
  '.restore-staging',
]);
const KNOWN_WORKSPACE_JENNY_SET = new Set(KNOWN_WORKSPACE_JENNY_CHILDREN.map((name) => name.toLowerCase()));

function isKnownWorkspaceJennyChild(name) {
  return KNOWN_WORKSPACE_JENNY_SET.has(String(name || '').toLowerCase());
}

const CONVERSATION_INDEX_CHILDREN = Object.freeze(DERIVED_INDEX_CHILDREN.filter((name) => name.startsWith('conversation-index.db')));

const CHATS_CHILDREN = Object.freeze([
  'sessions', 'sessions.json', 'session-shadow', 'session-shadow.json',
  'turn-event-journal.json', 'turn-event-journal.json.journal',
  'attachments', 'todo-lists', ...CONVERSATION_INDEX_CHILDREN,
]);
const LOGS_CHILDREN = Object.freeze(['logs', 'diagnostics']);
// Chromium-owned directories are cleared through the session API, never removed.
const BROWSER_CACHE_CHILDREN = Object.freeze(['Cache', 'Code Cache']);
// The GPU process holds these open: the session API does not empty them while Jenny runs.
const GRAPHICS_CACHE_CHILDREN = Object.freeze(['GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache']);
const COMPILE_CACHE_CHILD = 'compile-cache';
const IMAGE_SCRATCH_CHILD = 'image-engine-scratch';
const CACHES_CHILDREN = Object.freeze([...BROWSER_CACHE_CHILDREN, ...GRAPHICS_CACHE_CHILDREN, COMPILE_CACHE_CHILD, IMAGE_SCRATCH_CHILD]);
const LEFTOVERS_CHILDREN = Object.freeze(['exports']);
const ENGINES_CHILDREN = Object.freeze(['engines', 'image-models.json', 'image-models.json.part']);

const USER_DATA_CLAIMS = Object.freeze({
  chats: CHATS_CHILDREN,
  logs: LOGS_CHILDREN,
  caches: CACHES_CHILDREN,
  leftovers: LEFTOVERS_CHILDREN,
  engines: ENGINES_CHILDREN,
});

// A subtree of a personal child (background-memory) that the chats category counts.
const BACKGROUND_MEMORY_CHILD = 'background-memory';
const IPC_PAYLOADS_CHILD = 'ipc-payloads';

const CLAIMED_BY_NAME = new Map();
for (const [categoryId, names] of Object.entries(USER_DATA_CLAIMS)) {
  for (const name of names) CLAIMED_BY_NAME.set(name.toLowerCase(), categoryId);
}

function categoryForUserDataChild(name) {
  return CLAIMED_BY_NAME.get(String(name || '').toLowerCase()) || 'personal';
}

// The Chromium cache directories a clear empties, as measure roots.
function browserCacheRoots(userDataPath) {
  return BROWSER_CACHE_CHILDREN.map((name) => ({ path: path.join(userDataPath, name) }));
}

function isCategoryId(value) {
  return typeof value === 'string' && CATEGORY_IDS.includes(value);
}

function isClearableCategory(value) {
  return CLEARABLE_IDS.includes(value);
}

function runtimeChildCategory(name) {
  return name === 'logs' || name === 'sidecar.log' ? 'logs' : 'personal';
}

// A name this registry has never listed still resolves (personal), but the
// guard test also needs to know the claimed set is a subset of the known one.
function listClaimedNames() {
  return [...CLAIMED_BY_NAME.keys()];
}

function userDataRootsFor(categoryId, ctx) {
  const { userDataPath } = ctx;
  const join = (name) => path.join(userDataPath, name);
  if (categoryId === 'personal') {
    const derived = new Set(ctx.derivedNames || []);
    const names = new Set([...KNOWN_USER_DATA_CHILDREN, ...(ctx.userDataEntries || [])]);
    return [...names]
      .filter((name) => categoryForUserDataChild(name) === 'personal' && !derived.has(name))
      .map((name) => ({
        path: join(name),
        exclude: name === BACKGROUND_MEMORY_CHILD ? [path.join(join(name), IPC_PAYLOADS_CHILD)] : [],
      }));
  }
  const roots = (USER_DATA_CLAIMS[categoryId] || [])
    // A separate storage root owns the engines folder (and models, runtimes); the profile keeps the image-model files.
    .filter((name) => !(categoryId === 'engines' && ctx.storageRoot && name === 'engines'))
    .map((name) => ({ path: join(name), exclude: [] }));
  if (categoryId === 'engines' && ctx.storageRoot) {
    for (const name of STORAGE_ROOT_CHILDREN) roots.push({ path: path.join(ctx.storageRoot, name), exclude: [] });
  }
  // The folder model downloads go to when it is apart from both (a new profile's `Jenny Models`): counted, never
  // removed. One that holds either (a home folder) is left out, or that one's files would count twice.
  if (categoryId === 'engines' && ctx.modelsDir && ![userDataPath, ctx.storageRoot].some((base) => base
    && (isWithinOrEqual(base, ctx.modelsDir) || isWithinOrEqual(ctx.modelsDir, base)))) {
    roots.push({ path: ctx.modelsDir, exclude: [] });
  }
  if (categoryId === 'chats') roots.push({ path: path.join(userDataPath, BACKGROUND_MEMORY_CHILD, IPC_PAYLOADS_CHILD), exclude: [] });
  if (categoryId === 'leftovers') {
    for (const name of ctx.derivedNames || []) roots.push({ path: join(name), exclude: [] });
  }
  return roots;
}

// Roots whose size the category reports. `ctx`: { userDataPath, runtimePath,
// workspaceRoot, userDataEntries (top-level names present), derivedNames,
// storageRoot ('' unless a models folder of its own) }.
function categoryRoots(categoryId, ctx) {
  const { runtimePath = '', workspaceRoot = '' } = ctx;
  if (categoryId === 'artifacts') {
    if (!workspaceRoot) return [];
    return ['artifacts', 'tool-results', 'quarantine']
      .map((name) => ({ path: path.join(workspaceRoot, '.jenny', name), exclude: [] }));
  }
  if (categoryId === 'jenny_other') {
    if (!workspaceRoot) return [];
    const entries = Array.isArray(ctx.workspaceJennyEntries) ? ctx.workspaceJennyEntries : [];
    return entries
      .filter((name) => !isKnownWorkspaceJennyChild(name))
      .map((name) => ({ path: path.join(workspaceRoot, '.jenny', name), exclude: [] }));
  }
  const roots = userDataRootsFor(categoryId, ctx);
  if (runtimePath && (categoryId === 'logs' || categoryId === 'personal')) {
    for (const name of KNOWN_RUNTIME_CHILDREN) {
      if (runtimeChildCategory(name) === categoryId) roots.push({ path: path.join(runtimePath, name), exclude: [] });
    }
  }
  return roots;
}

// Where Open folder goes, most specific first: { base, segments } below a base
// the service owns. The last candidate is the profile root (the fallback).
function primaryFolderCandidates(categoryId, ctx) {
  const { userDataPath, workspaceRoot = '', storageRoot = '' } = ctx;
  if (categoryId === 'artifacts') {
    return workspaceRoot
      ? [{ base: workspaceRoot, segments: ['.jenny', 'artifacts'] }, { base: workspaceRoot, segments: ['.jenny'] }]
      : [];
  }
  if (categoryId === 'jenny_other') {
    return workspaceRoot
      ? [{ base: workspaceRoot, segments: ['.jenny'] }]
      : [];
  }
  if (categoryId === 'engines' && storageRoot) {
    return [{ base: storageRoot, segments: ['engines'] }, { base: storageRoot, segments: [] }];
  }
  const specific = {
    chats: 'sessions',
    logs: 'logs',
    leftovers: 'exports',
    engines: 'engines',
  }[categoryId];
  return [
    ...(specific ? [{ base: userDataPath, segments: [specific] }] : []),
    { base: userDataPath, segments: [] },
  ];
}

// `%APPDATA%\jenny` on win32 when that is the real prefix, otherwise the real path.
function displayLocation(targetPath, { platform = process.platform, env = process.env } = {}) {
  const real = String(targetPath || '');
  if (!real) return '';
  const appData = String(env?.APPDATA || '').trim();
  if (platform !== 'win32' || !appData) return real;
  const prefix = path.win32.join(appData, 'jenny');
  const resolved = path.win32.resolve(real);
  const relative = path.win32.relative(prefix, resolved);
  if (relative.startsWith('..') || path.win32.isAbsolute(relative)) return real;
  return relative ? `%APPDATA%\\jenny\\${relative}` : '%APPDATA%\\jenny';
}

module.exports = {
  CATEGORY_IDS,
  COMPILE_CACHE_CHILD,
  IMAGE_SCRATCH_CHILD,
  KNOWN_WORKSPACE_JENNY_CHILDREN,
  browserCacheRoots,
  categoryForUserDataChild,
  categoryRoots,
  displayLocation,
  isCategoryId,
  isClearableCategory,
  isKnownWorkspaceJennyChild,
  listClaimedNames,
  primaryFolderCandidates,
};
