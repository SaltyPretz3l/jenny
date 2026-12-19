'use strict';

// Row 261 (Section 3): Comprehensive tests for General per-chat scratch authority
// and safe, verifiable, restartable Make project promotion.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { GeneralScratchService } = require('../services/projects/general-scratch-service');
const { GENERAL_PROJECT_ID } = require('../services/projects/project-schema');

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-general-scratch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataPath = path.join(root, 'profile');
  fs.mkdirSync(userDataPath, { recursive: true });

  const sessions = new Map([
    ['sess_chat_a', { id: 'sess_chat_a', project_id: GENERAL_PROJECT_ID, general_scratch_enabled: true, archived: false }],
    ['sess_chat_b', { id: 'sess_chat_b', project_id: GENERAL_PROJECT_ID, general_scratch_enabled: true, archived: false }],
    ['sess_text_only', { id: 'sess_text_only', project_id: GENERAL_PROJECT_ID, general_scratch_enabled: true, archived: false }],
    ['sess_primary', { id: 'sess_primary', project_id: GENERAL_PROJECT_ID, primary_chat: true }],
    ['sess_in_project', { id: 'sess_in_project', project_id: 'proj_existing' }],
  ]);

  const projects = [];
  let projSeq = 1;
  const projectService = {
    list: () => projects.slice(),
    create: ({ name }) => {
      const p = { id: `proj_${projSeq++}`, name, root_path: null, root_revision: 0 };
      projects.push(p);
      return { ok: true, project: p };
    },
    bindRoot: (id, rootPath) => {
      const p = projects.find((entry) => entry.id === id);
      if (!p) return { ok: false, reason: 'not_found' };
      p.root_path = path.resolve(rootPath);
      p.root_revision += 1;
      return { ok: true, project: p };
    },
  };

  let idle = true;
  const service = new GeneralScratchService({
    userDataPath,
    getSession: (id) => sessions.get(id) || null,
    projectService,
    assignSessionToProject: async (sessionId, projectId) => {
      const s = sessions.get(sessionId);
      if (!s) return { ok: false, reason: 'not_found' };
      s.project_id = projectId;
      return { ok: true };
    },
    isSessionIdle: () => idle,
  });

  return { root, userDataPath, sessions, projects, projectService, service, setIdle: (v) => { idle = v; } };
}

test('lazy per-chat isolation: text-only chat leaves no directory; two chats stay isolated; cross-chat and rootless refused', (t) => {
  const { service } = makeFixture(t);

  // Text-only chat never calls ensureScratchAuthority -> zero directory on disk
  assert.equal(service.listScratchFiles('sess_text_only').exists, false);

  // Rootless refusal (null/empty authority never grants permission)
  assert.throws(() => service.resolveScratchFilePath(null, 'a.txt'), /rootless_refused|authority is required/i);
  assert.throws(() => service.resolveScratchFilePath({ kind: 'project', rootPath: '' }, 'a.txt'), /authority is required/i);

  // Primary chat and project-bound chat are refused
  assert.throws(() => service.ensureScratchAuthority('sess_primary'), /Primary Jenny chat/);
  assert.throws(() => service.ensureScratchAuthority('sess_in_project'), /not an ordinary General chat/);

  // Two chats get separate isolated scratch folders
  const authA = service.ensureScratchAuthority('sess_chat_a');
  const authB = service.ensureScratchAuthority('sess_chat_b');
  assert.notEqual(authA.rootPath, authB.rootPath);

  const fileA = service.resolveScratchFilePath(authA, 'notes.md');
  fs.writeFileSync(fileA, 'from chat A', 'utf8');

  // Cross-chat traversal and absolute host path denied
  assert.throws(() => service.resolveScratchFilePath(authA, '../sess_chat_b/secret.txt'), /escapes/i);
  assert.throws(() => service.resolveScratchFilePath(authA, '../../shell-config.json'), /escapes/i);
  assert.throws(() => service.resolveScratchFilePath(authB, fileA), /inside this chat/i);

  assert.equal(service.listScratchFiles('sess_chat_a').files.length, 1);
  assert.equal(service.listScratchFiles('sess_chat_b').files.length, 0);
});

test('junction/symlink inside scratch or destination is refused', (t) => {
  const { root, service } = makeFixture(t);
  const authA = service.ensureScratchAuthority('sess_chat_a');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope', 'utf8');

  const linkDir = path.join(authA.rootPath, 'linked');
  try {
    fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (_error) {
    return; // skip if OS forbids symlink/junction
  }
  assert.throws(() => service.resolveScratchFilePath(authA, 'linked/secret.txt'), /symlink|junction/i);
  const listed = service.listScratchFiles('sess_chat_a');
  assert.ok(listed.skipped.some((s) => s.reason === 'symlink_refused'));
});

test('Make project copies, verifies SHA-256, binds project, cleans unchanged copies, and keeps concurrently edited files with recovery path', async (t) => {
  const { root, sessions, service } = makeFixture(t);
  const authA = service.ensureScratchAuthority('sess_chat_a');
  const cleanFile = service.resolveScratchFilePath(authA, 'src/app.js');
  const editedFile = service.resolveScratchFilePath(authA, 'notes.txt');
  fs.mkdirSync(path.dirname(cleanFile), { recursive: true });
  fs.writeFileSync(cleanFile, 'console.log("ok");\n', 'utf8');
  fs.writeFileSync(editedFile, 'v1', 'utf8');

  const dest = path.join(root, 'MyNewProject');
  const res = await service.promoteScratchToProject({
    sessionId: 'sess_chat_a',
    destinationPath: dest,
    projectName: 'MyNewProject',
    beforeCleanupHook: async ({ realSrcDir }) => {
      // Simulate concurrent edit and extra file created right before cleanup
      fs.writeFileSync(editedFile, 'v2-concurrent-edit', 'utf8');
      fs.writeFileSync(path.join(realSrcDir, 'extra.txt'), 'late arrival', 'utf8');
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.copiedCount, 2);
  assert.equal(sessions.get('sess_chat_a').project_id, res.project.id);
  // Promoted files exist in destination and can be reopened & edited
  assert.equal(fs.readFileSync(path.join(dest, 'src', 'app.js'), 'utf8'), 'console.log("ok");\n');
  assert.equal(fs.readFileSync(path.join(dest, 'notes.txt'), 'utf8'), 'v1');
  fs.writeFileSync(path.join(dest, 'src', 'app.js'), 'console.log("edited");\n', 'utf8');
  assert.equal(fs.readFileSync(path.join(dest, 'src', 'app.js'), 'utf8'), 'console.log("edited");\n');

  // Unchanged copy was removed; concurrently modified and extra files were KEPT with visible recoveryDir
  assert.equal(fs.existsSync(cleanFile), false);
  assert.equal(fs.existsSync(editedFile), true);
  assert.equal(fs.readFileSync(editedFile, 'utf8'), 'v2-concurrent-edit');
  assert.ok(res.recoveryDir);
  assert.ok(res.keptFiles.some((k) => k.relPath === 'notes.txt' && k.reason === 'modified_during_promotion'));
  assert.ok(res.keptFiles.some((k) => k.relPath === 'extra.txt' && k.reason === 'extra_file_during_promotion'));
});

test('Make project refuses conflicts, busy session, unsafe nesting, and interrupted promotion is restartable without duplicate projects', async (t) => {
  const { root, userDataPath, projects, service, setIdle } = makeFixture(t);
  const authA = service.ensureScratchAuthority('sess_chat_a');
  fs.writeFileSync(service.resolveScratchFilePath(authA, 'a.txt'), 'hello', 'utf8');

  // Busy session refused
  setIdle(false);
  assert.equal((await service.promoteScratchToProject({ sessionId: 'sess_chat_a', destinationPath: path.join(root, 'p1') })).reason, 'session_busy');
  setIdle(true);

  // Unsafe nesting inside profile refused
  assert.equal((await service.promoteScratchToProject({ sessionId: 'sess_chat_a', destinationPath: path.join(userDataPath, 'nested') })).reason, 'unsafe_nesting');

  // Non-empty existing destination refused
  const nonEmpty = path.join(root, 'existing');
  fs.mkdirSync(nonEmpty, { recursive: true });
  fs.writeFileSync(path.join(nonEmpty, 'other.txt'), 'keep me', 'utf8');
  assert.equal((await service.promoteScratchToProject({ sessionId: 'sess_chat_a', destinationPath: nonEmpty })).reason, 'destination_not_empty');

  // Interrupted promotion: simulate a prior crash after project creation + file copy (journal written, session not yet assigned)
  const dest = path.join(root, 'RestartableProj');
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'a.txt'), 'hello', 'utf8');
  const preProj = projects.length;
  const created = service._projectService.create({ name: 'RestartableProj' });
  service._projectService.bindRoot(created.project.id, dest);
  fs.writeFileSync(path.join(authA.rootPath, '.jenny-promotion.json'), JSON.stringify({
    projectId: created.project.id,
    destinationPath: dest,
    state: 'bound',
  }), 'utf8');

  const resumed = await service.promoteScratchToProject({ sessionId: 'sess_chat_a', destinationPath: dest });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.project.id, created.project.id);
  assert.equal(projects.length, preProj + 1, 'no duplicate project created on resume');
  assert.equal(fs.existsSync(authA.rootPath), false, 'clean scratch folder removed once all files verified');
});

test('scratch survives archive, supports Save files export before deletion, and never deletes ordinary project files', async (t) => {
  const { root, sessions, service } = makeFixture(t);
  const authB = service.ensureScratchAuthority('sess_chat_b');
  fs.writeFileSync(service.resolveScratchFilePath(authB, 'draft.md'), '# Draft', 'utf8');

  // Archive chat: scratch remains intact
  sessions.get('sess_chat_b').archived = true;
  assert.equal(service.listScratchFiles('sess_chat_b').files.length, 1);

  // Failed export (unsafe nesting) preserves scratch work
  const failedExport = service.exportScratchFiles('sess_chat_b', service.getScratchRootPath());
  assert.equal(failedExport.ok, false);
  assert.equal(service.listScratchFiles('sess_chat_b').files.length, 1);

  // Valid export copies files out safely
  const exportDir = path.join(root, 'SavedFiles');
  const exported = service.exportScratchFiles('sess_chat_b', exportDir);
  assert.equal(exported.ok, true);
  assert.equal(exported.exportedCount, 1);
  assert.equal(fs.readFileSync(path.join(exportDir, 'draft.md'), 'utf8'), '# Draft');

  // Delete scratch removes only chat B's folder, never ordinary project files
  const ordinaryProjFile = path.join(root, 'ordinary.txt');
  fs.writeFileSync(ordinaryProjFile, 'safe', 'utf8');
  const del = await service.deleteScratchForSession('sess_chat_b');
  assert.equal(del.deleted, true);
  assert.equal(service.listScratchFiles('sess_chat_b').exists, false);
  assert.equal(fs.existsSync(ordinaryProjFile), true);
});

test('SessionExecutionAuthority lazily creates isolated General scratch on first file tool call and refuses primary/non-file tools', (t) => {
  const { service } = makeFixture(t);
  const { SessionExecutionAuthority } = require('../services/backend/session-execution-authority');
  const projectAuthority = {
    captureSession: (sessionId) => ({
      project_id: GENERAL_PROJECT_ID,
      root_path: null,
      root_id: null,
      root_revision: 0,
      device_id: null,
      inode: null,
      _sessionId: sessionId,
    }),
    requireCurrent: () => {},
  };
  const sea = new SessionExecutionAuthority({
    projectAuthority,
    permissionStore: { getSnapshot: () => ({ version: 3, legacy_policies: {}, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ tools_knowledge_enabled: false, knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
    generalScratchService: service,
  });

  // Eligible ordinary General chat: capture does NOT create any directory yet (text-only leaves zero dirs)
  const binding = sea.captureSession('sess_chat_a', { requestId: 'req_1', approvalMode: 'auto_run' });
  assert.equal(service.listScratchFiles('sess_chat_a').exists, false);

  const ctx = sea.toExecutionContext(binding);
  // First typed file tool call lazily creates and grants the isolated per-chat scratch root
  const granted = sea.checkRuntimeOperation(binding, {
    api_version: '2026-10-15',
    schema_version: 1,
    phase: 'check',
    request_id: 'req_1',
    session_id: 'sess_chat_a',
    authority_revision: ctx.authority_revision,
    operation_id: 'op_1',
    tool_name: 'read_file',
    arguments: { path: 'notes.md' },
  });
  assert.equal(granted.status, 'granted');
  assert.equal(service.listScratchFiles('sess_chat_a').exists, true);
  assert.equal(sea.currentRootPath(binding), service.listScratchFiles('sess_chat_a').scratchDir);

  // Non-file workspace tools (e.g. run_command) remain refused in General scratch
  const refusedCmd = sea.checkRuntimeOperation(binding, {
    api_version: '2026-10-15',
    schema_version: 1,
    phase: 'check',
    request_id: 'req_1',
    session_id: 'sess_chat_a',
    authority_revision: ctx.authority_revision,
    operation_id: 'op_2',
    tool_name: 'run_command',
    arguments: { command: 'echo hi' },
  });
  assert.equal(refusedCmd.status, 'rejected');

  // Primary Jenny chat stays rootless and never acquires General scratch
  const primaryBinding = sea.captureSession('sess_primary', { requestId: 'req_2', approvalMode: 'auto_run' });
  const primaryCtx = sea.toExecutionContext(primaryBinding);
  const refusedPrimary = sea.checkRuntimeOperation(primaryBinding, {
    api_version: '2026-10-15',
    schema_version: 1,
    phase: 'check',
    request_id: 'req_2',
    session_id: 'sess_primary',
    authority_revision: primaryCtx.authority_revision,
    operation_id: 'op_3',
    tool_name: 'read_file',
    arguments: { path: 'notes.md' },
  });
  assert.equal(refusedPrimary.status, 'rejected');
  assert.equal(service.listScratchFiles('sess_primary').exists, false);
});

test('mid-copy interrupted promotion (copying journal written before file copy) resumes cleanly without destination_not_empty', async (t) => {
  const { root, service } = makeFixture(t);
  const authA = service.ensureScratchAuthority('sess_chat_a');
  fs.writeFileSync(service.resolveScratchFilePath(authA, 'f1.txt'), 'one', 'utf8');
  fs.writeFileSync(service.resolveScratchFilePath(authA, 'f2.txt'), 'two', 'utf8');

  // Simulate crash after copying f1.txt (journal already written in 'copying' state before project creation)
  const dest = path.join(root, 'MidCopyResume');
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'f1.txt'), 'one', 'utf8');
  fs.writeFileSync(path.join(authA.rootPath, '.jenny-promotion.json'), JSON.stringify({
    projectId: null,
    destinationPath: dest,
    state: 'copying',
  }), 'utf8');

  const res = await service.promoteScratchToProject({ sessionId: 'sess_chat_a', destinationPath: dest });
  assert.equal(res.ok, true);
  assert.equal(fs.readFileSync(path.join(dest, 'f1.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(dest, 'f2.txt'), 'utf8'), 'two');
});

test('legacy chats stay rootless and Save files never replaces existing files', (t) => {
  const { root, sessions, service } = makeFixture(t);
  sessions.set('old_chat', { project_id: GENERAL_PROJECT_ID });
  assert.equal(service.isEligibleGeneralSession('old_chat'), false);
  for (const name of ['list_dir', 'glob_files', 'move_file']) assert.equal(service.isToolAllowedInScratch(name), true);
  const src = service.ensureScratchAuthority('sess_chat_a').rootPath;
  fs.writeFileSync(path.join(src, 'notes'), 'new');
  const dest = path.join(root, 'export');
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, 'notes'), 'old');
  assert.equal(service.exportScratchFiles('sess_chat_a', dest).ok, false);
  assert.equal(fs.readFileSync(path.join(dest, 'notes'), 'utf8'), 'old');
});

test('new General chat retains scratch eligibility across a store reload', (t) => {
  const { ElectronSessionStore } = require('../services/backend/electron-session-store');
  const { userDataPath } = makeFixture(t);
  const file = path.join(userDataPath, 'sessions.json');
  const store = new ElectronSessionStore(file, { writeDebounceMs: 0 });
  const { id } = store.createSession({ title: 'New chat' });
  store.flush();
  const reloaded = new ElectronSessionStore(file, { writeDebounceMs: 0 });
  const scratch = new GeneralScratchService({ userDataPath, getSession: (key) => reloaded.getSessionSummary(key) });
  assert.equal(scratch.isEligibleGeneralSession(id), true);
  assert.equal(scratch.listScratchFiles(id).exists, false);
});

test('committed deletion removes empty scratch while the deletion actor is still busy', async (t) => {
  const { service, sessions, setIdle } = makeFixture(t);
  const id = 'sess_chat_a';
  const { rootPath } = service.ensureScratchAuthority(id);
  setIdle(false);
  assert.equal((await service.deleteScratchForSession(id, { afterCommit: true })).ok, false);
  sessions.delete(id);
  assert.equal((await service.deleteScratchForSession(id, { afterCommit: true })).deleted, true);
  assert.equal(fs.existsSync(rootPath), false);
});

test('JB-194: exportScratchFiles enforces COPYFILE_EXCL, per-file link checks, and unsafe_source refusal', (t) => {
  const { root, userDataPath, sessions } = makeFixture(t);
  const id = 'sess_chat_a';
  const copyCalls = [];
  let linkTargetPrefix = '';
  let injectRaceTarget = false;
  let injectSkippedSource = false;

  const baseFs = fs;
  const wrappedFs = {
    ...baseFs,
    lstatSync(p, opts) {
      const normalized = path.normalize(String(p));
      if (injectSkippedSource && normalized.endsWith(`${path.sep}link.txt`)) {
        return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false, size: 0 };
      }
      if (linkTargetPrefix && normalized.startsWith(linkTargetPrefix) && normalized.endsWith(`${path.sep}sub`)) {
        return { isSymbolicLink: () => true, isDirectory: () => true, isFile: () => false, size: 0 };
      }
      return baseFs.lstatSync(p, opts);
    },
    mkdirSync(p, opts) {
      baseFs.mkdirSync(p, opts);
      if (injectRaceTarget && path.normalize(String(p)).endsWith(`${path.sep}sub`)) {
        baseFs.writeFileSync(path.join(p, 'file.txt'), 'raced');
      }
    },
    copyFileSync(src, dst, mode) {
      copyCalls.push({ src, dst, mode });
      return baseFs.copyFileSync(src, dst, mode);
    },
  };

  const service = new GeneralScratchService({
    userDataPath,
    fsImpl: wrappedFs,
    getSession: (sid) => sessions.get(sid) || null,
    isSessionIdle: () => true,
  });
  const src = service.ensureScratchAuthority(id).rootPath;
  fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(src, 'sub', 'file.txt'), 'hello');

  // 1. Clean empty export passes COPYFILE_EXCL to copyFileSync.
  const dest1 = path.join(root, 'empty-export-1');
  fs.mkdirSync(dest1);
  const okRes = service.exportScratchFiles(id, dest1);
  assert.equal(okRes.ok, true);
  assert.equal(copyCalls.length, 1);
  assert.equal(copyCalls[0].mode, fs.constants.COPYFILE_EXCL);

  // 2. TOCTOU race creating the target file after empty check fails via COPYFILE_EXCL (EEXIST).
  const dest2 = path.join(root, 'empty-export-2');
  fs.mkdirSync(dest2);
  injectRaceTarget = true;
  const raceRes = service.exportScratchFiles(id, dest2);
  injectRaceTarget = false;
  assert.equal(raceRes.ok, false);
  assert.equal(raceRes.reason, 'EEXIST');
  assert.equal(fs.readFileSync(path.join(dest2, 'sub', 'file.txt'), 'utf8'), 'raced');

  // 3. Target ancestor turning into a link is refused with unsafe_target.
  const dest3 = path.join(root, 'empty-export-3');
  fs.mkdirSync(dest3);
  linkTargetPrefix = path.normalize(dest3);
  const linkRes = service.exportScratchFiles(id, dest3);
  linkTargetPrefix = '';
  assert.equal(linkRes.ok, false);
  assert.equal(linkRes.reason, 'unsafe_target');

  // 4. Symlink/non-regular entry in scratch is refused with unsafe_source.
  fs.writeFileSync(path.join(src, 'link.txt'), 'skipped');
  const dest4 = path.join(root, 'empty-export-4');
  fs.mkdirSync(dest4);
  injectSkippedSource = true;
  const srcRes = service.exportScratchFiles(id, dest4);
  injectSkippedSource = false;
  assert.equal(srcRes.ok, false);
  assert.equal(srcRes.reason, 'unsafe_source');
});
