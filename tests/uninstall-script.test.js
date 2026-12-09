'use strict';

const { after, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createTerminalService,
  deleteVerifiedClone,
  inspectCloneRoot,
  removeGeneratedDependencies,
  removeVerifiedCloneShortcut,
  resolveProfilePath,
  runCli: runCliWithEnv,
  runTerminalFlow,
} = require('../scripts/uninstall');
const { UNINSTALL_EXIT_CODES } = require('../services/data-lifecycle/uninstall-contract');
const { removeTreeSync } = require('../services/fs-remove-no-follow');

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-uninstall-script-'));
}

// runCli defaults rootPath to this checkout and, past a removal exit code,
// offers to delete its node_modules and the clone itself. Every runCli call
// here names this empty directory instead, so a regression in the code under
// test cannot reach the real checkout.
const SCRATCH_CLONE_ROOT = makeTempRoot();
after(() => fs.rmSync(SCRATCH_CLONE_ROOT, { recursive: true, force: true }));
// The profile path resolves through the moved-profile marker, so every run names a scratch
// APPDATA instead of reading the owner's real one.
const SCRATCH_ENV = { APPDATA: SCRATCH_CLONE_ROOT, XDG_CONFIG_HOME: SCRATCH_CLONE_ROOT };
const runCli = (options) => runCliWithEnv({ env: SCRATCH_ENV, ...options });

describe('clone uninstall helpers', () => {
  it('resolves only platform-specific Jenny profile roots', () => {
    assert.equal(resolveProfilePath('win32', { APPDATA: 'C:\\Users\\A\\AppData\\Roaming' }, 'C:\\Users\\A'), 'C:\\Users\\A\\AppData\\Roaming\\jenny');
    // Literals, not path.join(...) of the same inputs: computing the expectation
    // the way production computes it asserted nothing, and made these two cases
    // answer differently depending on the host's separator.
    assert.equal(resolveProfilePath('darwin', {}, '/Users/a'), '/Users/a/Library/Application Support/jenny');
    assert.equal(resolveProfilePath('linux', { XDG_CONFIG_HOME: '/tmp/config' }, '/home/a'), '/tmp/config/jenny');
  });

  it('resolves a moved profile through the tombstone, JENNY_PROFILE_DIR and JENNY_USER_DATA_DIR, in that order', () => {
    const root = makeTempRoot();
    try {
      const appData = path.join(root, 'Roaming');
      const moved = path.join(root, 'moved');
      const viaVariable = path.join(root, 'via-variable');
      const override = path.join(root, 'override');
      fs.mkdirSync(path.join(appData, 'jenny'), { recursive: true });
      fs.writeFileSync(path.join(appData, 'jenny', 'profile-moved.json'), JSON.stringify({ movedTo: moved }));
      assert.equal(resolveProfilePath('win32', { APPDATA: appData }, root), moved);
      assert.equal(resolveProfilePath('win32', { APPDATA: appData, JENNY_PROFILE_DIR: viaVariable }, root), viaVariable);
      assert.equal(resolveProfilePath('win32', { APPDATA: appData, JENNY_PROFILE_DIR: viaVariable, JENNY_USER_DATA_DIR: override }, root), override);
      fs.writeFileSync(path.join(appData, 'jenny', 'profile-moved.json'), '{not json');
      assert.equal(resolveProfilePath('win32', { APPDATA: appData }, root), path.join(appData, 'jenny'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('says the legacy folder remains when the profile moved, and cleans only the moved profile', { skip: process.platform !== 'win32' }, async () => {
    const root = makeTempRoot();
    try {
      const appData = path.join(root, 'Roaming');
      const moved = path.join(root, 'moved');
      const cleaned = [];
      const output = [];
      const result = await runCli({
        rootPath: SCRATCH_CLONE_ROOT,
        env: { APPDATA: appData, JENNY_PROFILE_DIR: moved },
        launchAssistant: () => UNINSTALL_EXIT_CODES.PERMANENT,
        detectRunning: () => ({ inUse: false, evidence: '' }),
        cleanupData: async ({ userDataPath }) => { cleaned.push(userDataPath); return { ok: true }; },
        prompter: { ask: async () => 'no', close() {} },
        output: { write: (value) => output.push(value) },
      });
      assert.equal(result, UNINSTALL_EXIT_CODES.PERMANENT);
      assert.deepEqual(cleaned, [moved]);
      assert.equal(output.length, 1);
      assert.ok(output[0].includes(path.join(appData, 'jenny')), output[0]);
      assert.match(output[0], /left in place/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes only known generated clone children and retains symlinks', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-uninstall-script-'));
    try {
      fs.mkdirSync(path.join(root, 'node_modules'));
      fs.mkdirSync(path.join(root, 'source'));
      const removed = removeGeneratedDependencies(root);
      assert.deepEqual(removed, ['node_modules']);
      assert.equal(fs.existsSync(path.join(root, 'source')), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // `npm link` and workspace packages sit in node_modules as junctions to the user's own source folders.
  // Node's rm answers a transient Windows EPERM on a junction with stat() and empties the target.
  function plantLinkedPackage(parent) {
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep'), 'linked source');
    const clone = path.join(parent, 'clone');
    fs.mkdirSync(path.join(clone, 'node_modules', 'real-pkg'), { recursive: true });
    fs.writeFileSync(path.join(clone, 'node_modules', 'real-pkg', 'index.js'), '');
    const link = path.join(clone, 'node_modules', 'linked-pkg');
    fs.symlinkSync(outside, link, 'junction');
    return { outside, clone, link };
  }

  function flakyLinkUnlink(failed) {
    const realUnlinkSync = fs.unlinkSync;
    return (target) => {
      if (fs.lstatSync(target).isSymbolicLink() && !failed.has(target)) {
        failed.add(target);
        throw Object.assign(new Error('transient lock'), { code: 'EPERM' });
      }
      return realUnlinkSync.call(fs, target);
    };
  }

  it('removes node_modules without entering a linked-package junction, even when unlinking it fails transiently', (t) => {
    const parent = makeTempRoot();
    try {
      const { outside, clone, link } = plantLinkedPackage(parent);
      t.mock.method(fs, 'rmSync', () => { throw new Error('Node rm follows junctions after EPERM'); });
      const failed = new Set();
      const removed = removeGeneratedDependencies(clone, { fsImpl: { ...fs, unlinkSync: flakyLinkUnlink(failed) } });
      t.mock.restoreAll();
      assert.deepEqual(removed, ['node_modules']);
      assert.deepEqual([...failed], [link]);
      assert.equal(fs.existsSync(path.join(clone, 'node_modules')), false);
      assert.deepEqual(fs.readdirSync(outside), ['keep']);
    } finally {
      removeTreeSync(parent);
    }
  });

  it('deletes a verified clone without entering a linked-package junction, even when unlinking it fails transiently', (t) => {
    const parent = makeTempRoot();
    const cwd = process.cwd();
    try {
      const { outside, clone, link } = plantLinkedPackage(parent);
      const root = fs.realpathSync.native(clone);
      t.mock.method(fs, 'rmSync', () => { throw new Error('Node rm follows junctions after EPERM'); });
      const failed = new Set();
      t.mock.method(fs, 'unlinkSync', flakyLinkUnlink(failed));
      const result = deleteVerifiedClone(root, 'clone', { ok: true, clean: true, root, directoryName: 'clone' });
      t.mock.restoreAll();
      assert.deepEqual(result, { ok: true, removed: root });
      assert.deepEqual([...failed].map((p) => p.toLowerCase()), [path.join(root, 'node_modules', 'linked-pkg').toLowerCase()]);
      assert.equal(fs.existsSync(link), false);
      assert.equal(fs.existsSync(clone), false);
      assert.deepEqual(fs.readdirSync(outside), ['keep']);
    } finally {
      process.chdir(cwd);
      removeTreeSync(parent);
    }
  });

  it('fails clone deletion closed for dirty state or wrong typed directory', () => {
    const root = path.join(os.tmpdir(), 'jenny-clone-fixture');
    assert.deepEqual(deleteVerifiedClone(root, 'jenny-clone-fixture', {
      ok: true, clean: false, root, directoryName: 'jenny-clone-fixture',
    }), { ok: false, reason: 'git_worktree_dirty' });
    assert.deepEqual(deleteVerifiedClone(root, 'wrong', {
      ok: true, clean: true, root, directoryName: 'jenny-clone-fixture',
    }), { ok: false, reason: 'directory_confirmation_mismatch' });
  });

  it('requires a canonical Git root and origin before clone deletion is offered', () => {
    const root = makeTempRoot();
    try {
      fs.mkdirSync(path.join(root, '.git'));
      fs.mkdirSync(path.join(root, 'services', 'data-lifecycle'), { recursive: true });
      fs.writeFileSync(path.join(root, 'services', 'data-lifecycle', 'uninstall-contract.js'), 'module.exports = {};');
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
        name: 'jenny',
        main: 'main.js',
        repository: { url: 'https://github.com/SaltyPretz3l/jenny.git' },
      }));
      const inspectWithOrigin = (origin) => inspectCloneRoot(root, {
        execFileSync: (_file, args) => {
          if (args[0] === 'rev-parse') return root;
          if (args[0] === 'remote') return origin;
          if (args[0] === 'status') return '';
          throw new Error('unexpected git command');
        },
      });
      assert.equal(inspectWithOrigin('https://example.com/not-jenny.git').reason, 'git_identity_mismatch');
      assert.equal(inspectWithOrigin('git@github.com:SaltyPretz3l/jenny.git').ok, true);
      // The private dev clone's origin is SaltyPretz3l/jenny-src after the 2026-08 repo
      // rename (the public distribution repo took the bare `jenny` name).
      assert.equal(inspectWithOrigin('https://github.com/SaltyPretz3l/jenny-src.git').ok, true);
      assert.equal(inspectWithOrigin('https://github.com/SaltyPretz3l/jenny-site.git').reason, 'git_identity_mismatch');
      assert.equal(inspectWithOrigin('https://github.com/SaltyPretz3l/jenny-dist.git').reason, 'git_identity_mismatch');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a forged inspection that names a different clone root', () => {
    const parent = makeTempRoot();
    try {
      const requestedRoot = path.join(parent, 'requested');
      const otherRoot = path.join(parent, 'other');
      fs.mkdirSync(requestedRoot);
      fs.mkdirSync(otherRoot);
      const result = deleteVerifiedClone(requestedRoot, 'other', {
        ok: true,
        clean: true,
        root: otherRoot,
        directoryName: 'other',
      });
      assert.deepEqual(result, { ok: false, reason: 'unsafe_clone_root' });
      assert.equal(fs.existsSync(requestedRoot), true);
      assert.equal(fs.existsSync(otherRoot), true);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('removes only a Windows desktop shortcut proven to target this clone', () => {
    const root = makeTempRoot();
    try {
      const shortcutPath = path.join(root, 'Jenny.lnk');
      const legacyShortcutPath = path.join(root, 'Jenny Shell.lnk');
      const cloneRoot = path.join(root, 'clone');
      fs.mkdirSync(cloneRoot);
      fs.writeFileSync(shortcutPath, 'fixture');
      fs.writeFileSync(legacyShortcutPath, 'fixture');
      const ownedDetails = (name) => ({
        shortcutPath: path.join(root, name),
        target: path.join(cloneRoot, 'launch-jenny.cmd'),
        workingDirectory: cloneRoot,
      });
      const owned = removeVerifiedCloneShortcut(cloneRoot, {
        platform: 'win32',
        inspectShortcut: ownedDetails,
      });
      assert.equal(owned.removed, true);
      assert.equal(fs.existsSync(shortcutPath), false);
      // The pre-rename "Jenny Shell" shortcut is cleared in the same pass.
      assert.equal(fs.existsSync(legacyShortcutPath), false);

      fs.writeFileSync(shortcutPath, 'fixture');
      const foreign = removeVerifiedCloneShortcut(cloneRoot, {
        platform: 'win32',
        inspectShortcut: () => ({ shortcutPath, target: 'C:\\Other\\app.exe', workingDirectory: 'C:\\Other' }),
      });
      assert.equal(foreign.reason, 'shortcut_not_owned');
      assert.equal(fs.existsSync(shortcutPath), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses the terminal uninstall before opening any store while Jenny is running', async () => {
    let serviceCreated = false;
    let cleanupCount = 0;
    let promptCount = 0;
    let closed = false;
    const output = [];
    const probed = [];
    const result = await runCli({
      rootPath: SCRATCH_CLONE_ROOT,
      argv: ['--terminal'],
      launchAssistant: () => { throw new Error('the assistant must not launch for --terminal'); },
      detectRunning: (profilePath) => { probed.push(profilePath); return { inUse: true, evidence: 'lockfile' }; },
      createService: () => { serviceCreated = true; return {}; },
      cleanupData: async () => { cleanupCount += 1; return { ok: true }; },
      prompter: {
        ask: async () => { promptCount += 1; return 'yes'; },
        close() { closed = true; },
      },
      output: { write: (value) => output.push(value) },
    });
    assert.equal(result, UNINSTALL_EXIT_CODES.HELPER_FAILURE);
    assert.equal(serviceCreated, false);
    assert.equal(cleanupCount, 0);
    assert.equal(promptCount, 0);
    assert.equal(closed, true);
    assert.deepEqual(output, ['Jenny is still running. Close Jenny, then run the uninstall again.\n']);
    assert.deepEqual(probed, [resolveProfilePath(process.platform, SCRATCH_ENV)]);
  });

  it('refuses profile cleanup when Jenny starts after the flow chose removal', async () => {
    const states = [{ inUse: false, evidence: '' }, { inUse: true, evidence: 'lockfile' }];
    let cleanupCount = 0;
    let promptCount = 0;
    const output = [];
    const result = await runCli({
      rootPath: SCRATCH_CLONE_ROOT,
      argv: ['--terminal'],
      detectRunning: () => states.shift(),
      createService: () => ({
        getOverview: async () => ({ workspace: { available: false } }),
        prepareRemoval: async () => ({ ok: true }),
      }),
      cleanupData: async () => { cleanupCount += 1; return { ok: true }; },
      prompter: {
        ask: async (question) => { promptCount += 1; return /Choose/.test(question) ? '3' : 'REMOVE JENNY'; },
        close() {},
      },
      output: { write: (value) => output.push(value) },
    });
    assert.equal(result, UNINSTALL_EXIT_CODES.HELPER_FAILURE);
    assert.equal(cleanupCount, 0);
    // Only the flow's own prompts ran: no shortcut removal and no clone cleanup prompts.
    assert.equal(promptCount, 2);
    assert.match(output.join(''), /Jenny is still running\. Close Jenny, then run the uninstall again\.\n$/);
  });

  it('refuses the post-assistant profile cleanup while Jenny is running', async () => {
    let cleanupCount = 0;
    let promptCount = 0;
    const output = [];
    const result = await runCli({
      rootPath: SCRATCH_CLONE_ROOT,
      launchAssistant: () => UNINSTALL_EXIT_CODES.PERMANENT,
      detectRunning: () => ({ inUse: true, evidence: 'lockfile' }),
      cleanupData: async () => { cleanupCount += 1; return { ok: true }; },
      prompter: {
        ask: async () => { promptCount += 1; return 'yes'; },
        close() {},
      },
      output: { write: (value) => output.push(value) },
    });
    assert.equal(result, UNINSTALL_EXIT_CODES.HELPER_FAILURE);
    assert.equal(cleanupCount, 0);
    assert.equal(promptCount, 0);
    assert.deepEqual(output, ['Jenny is still running. Close Jenny, then run the uninstall again.\n']);
  });

  it('cleans the profile after the assistant when Jenny is not running', async () => {
    let cleanupCount = 0;
    const result = await runCli({
      rootPath: SCRATCH_CLONE_ROOT,
      launchAssistant: () => UNINSTALL_EXIT_CODES.ARCHIVE_AND_REMOVE,
      detectRunning: () => ({ inUse: false, evidence: '' }),
      cleanupData: async () => { cleanupCount += 1; return { ok: true }; },
      prompter: { ask: async () => 'no', close() {} },
      output: { write() {} },
    });
    assert.equal(result, UNINSTALL_EXIT_CODES.ARCHIVE_AND_REMOVE);
    assert.equal(cleanupCount, 1);
  });

  it('the terminal service forwards the workspace removal scope to the real cleanup', async () => {
    const root = makeTempRoot();
    try {
      const profilePath = path.join(root, 'profile');
      const homeDir = path.join(root, 'home');
      const workspaceRoot = path.join(root, 'workspace');
      fs.mkdirSync(profilePath, { recursive: true });
      fs.mkdirSync(path.join(workspaceRoot, '.jenny', 'artifacts'), { recursive: true });
      fs.mkdirSync(path.join(workspaceRoot, '.jenny', 'notes'));
      fs.writeFileSync(path.join(workspaceRoot, '.jenny', 'notes', 'keep.md'), 'keep');
      const service = createTerminalService({
        profilePath, documentsPath: path.join(root, 'Documents'), homeDir,
      });

      const archived = await service.prepareForRemoval({
        choice: 'archive_and_remove', removeWorkspaceData: true, workspaceRemovalScope: 'archived', workspaceRoot,
      });
      assert.equal(archived.ok, true);
      assert.equal(fs.existsSync(path.join(workspaceRoot, '.jenny', 'artifacts')), false);
      assert.equal(fs.readFileSync(path.join(workspaceRoot, '.jenny', 'notes', 'keep.md'), 'utf8'), 'keep');

      const permanent = await service.prepareForRemoval({
        choice: 'permanent', removeWorkspaceData: true, workspaceRemovalScope: 'all', workspaceRoot,
      });
      assert.equal(permanent.ok, true);
      assert.equal(fs.existsSync(path.join(workspaceRoot, '.jenny')), false);
      assert.equal(fs.existsSync(profilePath), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not fall back to terminal or offer clone cleanup after helper failure', async () => {
    let serviceCreated = false;
    let promptCount = 0;
    const result = await runCli({
      rootPath: SCRATCH_CLONE_ROOT,
      launchAssistant: () => UNINSTALL_EXIT_CODES.HELPER_FAILURE,
      createService: () => { serviceCreated = true; return {}; },
      prompter: {
        ask: async () => { promptCount += 1; return 'yes'; },
        close() {},
      },
    });
    assert.equal(result, UNINSTALL_EXIT_CODES.HELPER_FAILURE);
    assert.equal(serviceCreated, false);
    assert.equal(promptCount, 0);
  });

  it('stops before clone cleanup prompts when external data cleanup is incomplete', async () => {
    let promptCount = 0;
    const result = await runCli({
      rootPath: SCRATCH_CLONE_ROOT,
      launchAssistant: () => UNINSTALL_EXIT_CODES.PERMANENT,
      detectRunning: () => ({ inUse: false, evidence: '' }),
      cleanupData: async () => ({ ok: false, status: 'incomplete' }),
      prompter: {
        ask: async () => { promptCount += 1; return 'yes'; },
        close() {},
      },
    });
    assert.equal(result, UNINSTALL_EXIT_CODES.HELPER_FAILURE);
    assert.equal(promptCount, 0);
  });

  it('keeps permanent workspace cleanup as a separate default-off terminal choice', async () => {
    const answers = ['3', 'REMOVE JENNY', 'yes'];
    let removalOptions = null;
    const result = await runTerminalFlow({
      prompter: { ask: async () => answers.shift() },
      service: {
        getOverview: async () => ({ workspace: { available: true } }),
        prepareRemoval: async (options) => {
          removalOptions = options;
          return { ok: true };
        },
      },
      output: { write() {} },
    });
    assert.equal(result.exitCode, UNINSTALL_EXIT_CODES.PERMANENT);
    assert.deepEqual(removalOptions, {
      choice: 'permanent',
      confirmation: 'REMOVE JENNY',
      removeWorkspaceData: true,
    });
  });

  it('offers app-only preservation after a terminal archive failure', async () => {
    const answers = ['1', '', 'yes', '3'];
    const calls = [];
    const output = [];
    const result = await runTerminalFlow({
      prompter: {
        ask: async () => answers.shift(),
        askHidden: async () => { throw new Error('plain archive should not ask for a passphrase'); },
      },
      service: {
        documentsPath: 'Documents',
        getOverview: async () => ({ workspace: { available: false } }),
        prepareRemoval: async (options) => {
          calls.push(options);
          return options.choice === 'app_only'
            ? { ok: true, status: 'data_preserved' }
            : { ok: false, error: { reason: 'insufficient_space' } };
        },
      },
      output: { write: (value) => output.push(value) },
    });
    assert.equal(result.exitCode, UNINSTALL_EXIT_CODES.APP_ONLY);
    assert.deepEqual(calls.map((item) => item.choice), ['archive_and_remove', 'app_only']);
    assert.match(output.join(''), /Archive failed safely: insufficient_space/);
  });
});
