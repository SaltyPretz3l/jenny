'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { REMOVAL_CHOICES } = require('../services/data-lifecycle/data-lifecycle-service');
const { UNINSTALL_CHANNELS, UNINSTALL_EXIT_CODES } = require('../services/data-lifecycle/uninstall-contract');
const {
  UNINSTALL_DOCUMENT_PATH,
  createUninstallAssistantWindow,
  exitCodeForRemovalMode,
  isUninstallAssistantMode,
  normalizeRemovalOptions,
} = require('../services/main/uninstall-assistant-main');

class FakeWebContents extends EventEmitter {
  send() {}
}

class FakeBrowserWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.webContents = new FakeWebContents();
    this.destroyed = false;
    FakeBrowserWindow.created = this;
  }

  isDestroyed() { return this.destroyed; }
  loadFile(file, options) { this.loadedFile = file; this.loadOptions = options; return Promise.resolve(); }
  show() {}
}

test('uninstall assistant mode and fixed exit-code contract are explicit', () => {
  assert.equal(isUninstallAssistantMode(['electron', '.', '--uninstall-assistant']), true);
  assert.equal(isUninstallAssistantMode(['electron', '.']), false);
  assert.equal(exitCodeForRemovalMode(REMOVAL_CHOICES.APP_ONLY), UNINSTALL_EXIT_CODES.APP_ONLY);
  assert.equal(exitCodeForRemovalMode(REMOVAL_CHOICES.ARCHIVE_AND_REMOVE), UNINSTALL_EXIT_CODES.ARCHIVE_AND_REMOVE);
  assert.equal(exitCodeForRemovalMode(REMOVAL_CHOICES.PERMANENT), UNINSTALL_EXIT_CODES.PERMANENT);
  assert.equal(exitCodeForRemovalMode('arbitrary'), UNINSTALL_EXIT_CODES.HELPER_FAILURE);
});

test('removal payload normalization rejects arbitrary choices and paths', () => {
  assert.equal(normalizeRemovalOptions({ choice: 'delete:C:\\' }), null);
  assert.deepEqual(normalizeRemovalOptions({
    choice: REMOVAL_CHOICES.PERMANENT,
    confirmation: 'REMOVE JENNY',
    removeWorkspaceData: true,
    path: 'C:\\unexpected',
  }), {
    choice: REMOVAL_CHOICES.PERMANENT,
    confirmation: 'REMOVE JENNY',
    archive: null,
    removeWorkspaceData: true,
    removeSkills: false,
    removeStorageModels: false,
  });
  // Row 103: only an explicit boolean true selects ~/.companion/skills.
  for (const value of [true, 'true', 1, undefined]) {
    assert.equal(normalizeRemovalOptions({ choice: REMOVAL_CHOICES.PERMANENT, removeSkills: value }).removeSkills,
      value === true);
  }
  assert.equal(normalizeRemovalOptions({
    choice: REMOVAL_CHOICES.ARCHIVE_AND_REMOVE,
    archive: { encrypted: true, passphrase: 'long enough pass', passphraseConfirmation: '' },
  }), null);
});

test('uninstall window projects appearance and the resolved UI language into its query', () => {
  const previousOverride = process.env.JENNY_UI_LANGUAGE;
  delete process.env.JENNY_UI_LANGUAGE;
  try {
    const service = new EventEmitter();
    service.preferencesStore = { read: () => ({ appearance: { paletteId: 'paper' } }) };
    service.shellConfigService = { getUiLanguage: () => 'qps-ploc' };
    const handlers = new Map();
    createUninstallAssistantWindow({
      app: { exit() {} },
      BrowserWindow: FakeBrowserWindow,
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      service,
      rootDir: process.cwd(),
      parent: 'installer',
    });

    assert.deepEqual(FakeBrowserWindow.created.loadOptions.query, {
      parent: 'installer',
      jennyAppearance: JSON.stringify({ paletteId: 'paper' }),
      jennyUiLanguage: 'qps-ploc',
    });
  } finally {
    if (previousOverride === undefined) delete process.env.JENNY_UI_LANGUAGE;
    else process.env.JENNY_UI_LANGUAGE = previousOverride;
  }
});

// JB-006: the assistant's archive (its own createArchive and the archive step of
// prepareRemoval) writes only to the default root or the folder picked in main's dialog,
// and a plain archive needs main's own warning answered with its first button.
const PICKED_ROOT = path.join(os.tmpdir(), 'jenny-uninstall-picked');
const DEFAULT_ARCHIVE_ROOT = path.join(os.tmpdir(), 'Jenny Archives');

function assistantHarness({ response = 0, throwing = false } = {}) {
  const handlers = new Map();
  const calls = [];
  const shown = [];
  let clock = 1_000;
  const service = new EventEmitter();
  service.createArchive = async (options) => { calls.push({ kind: 'archive', options }); return { ok: true, status: 'archive_verified' }; };
  service.prepareRemoval = async (options) => { calls.push({ kind: 'removal', options }); return { ok: true, status: 'removed', removalMode: options.choice }; };
  createUninstallAssistantWindow({
    app: { exit() {} },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [PICKED_ROOT] }),
      showMessageBox: async (_window, options) => {
        shown.push(options);
        if (throwing) throw new Error('no dialog');
        return { response };
      },
    },
    service,
    rootDir: process.cwd(),
    getDefaultArchiveRoot: () => DEFAULT_ARCHIVE_ROOT,
    now: () => clock,
  });
  const window = FakeBrowserWindow.created;
  const url = pathToFileURL(UNINSTALL_DOCUMENT_PATH).href;
  window.webContents.mainFrame = { url };
  window.webContents.getURL = () => url;
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const invoke = (channel, payload) => handlers.get(channel)(event, payload);
  return {
    calls,
    shown,
    advance: (ms) => { clock += ms; },
    choose: () => invoke(UNINSTALL_CHANNELS.chooseArchiveDestination),
    create: (payload) => invoke(UNINSTALL_CHANNELS.createArchive, payload),
    removeWithArchive: (archive) => invoke(UNINSTALL_CHANNELS.prepareRemoval, {
      choice: REMOVAL_CHOICES.ARCHIVE_AND_REMOVE, archive,
    }),
  };
}

const encryptedTo = (destinationRoot) => ({
  encrypted: true, passphrase: 'correct horse', passphraseConfirmation: 'correct horse', destinationRoot,
});

test('the assistant archives only to the default root or the folder picked in main\'s dialog', async () => {
  const harness = assistantHarness();
  for (const attempt of [() => harness.create(encryptedTo(PICKED_ROOT)), () => harness.removeWithArchive(encryptedTo(PICKED_ROOT))]) {
    const refused = await attempt();
    assert.equal(refused.ok, false);
    assert.equal(refused.error.reason, 'destination_not_chosen');
    assert.equal(refused.error.code, 'CMP-DATA-0001');
  }
  assert.equal(harness.calls.length, 0, 'the service never ran');
  assert.equal((await harness.create(encryptedTo(''))).ok, true);
  assert.equal((await harness.create(encryptedTo(DEFAULT_ARCHIVE_ROOT))).ok, true);
  const chosen = await harness.choose();
  assert.equal(chosen.status, 'selected');
  assert.equal(chosen.destinationRoot, PICKED_ROOT);
  assert.equal((await harness.create(encryptedTo(PICKED_ROOT))).ok, true);
  assert.equal((await harness.removeWithArchive(encryptedTo(PICKED_ROOT))).ok, true);
  assert.deepEqual(harness.calls.map((call) => call.kind), ['archive', 'archive', 'archive', 'removal']);
  assert.equal(harness.shown.length, 0, 'an encrypted archive asks nothing more');
});

test('the assistant refuses an expired pick', async () => {
  const harness = assistantHarness();
  await harness.choose();
  harness.advance(10 * 60 * 1000 + 1);
  assert.equal((await harness.create(encryptedTo(PICKED_ROOT))).error.reason, 'destination_not_chosen');
  assert.equal(harness.calls.length, 0);
});

test('a plain assistant archive runs only when the owner answers main\'s warning with its first button', async () => {
  const declined = assistantHarness({ response: 1 });
  for (const attempt of [
    () => declined.create({ encrypted: false, destinationRoot: '' }),
    () => declined.removeWithArchive({ encrypted: false, destinationRoot: '' }),
  ]) {
    const result = await attempt();
    assert.equal(result.ok, true);
    assert.equal(result.status, 'canceled');
  }
  assert.equal(declined.calls.length, 0);
  assert.equal(declined.shown[0].type, 'warning');
  assert.equal(declined.shown[0].cancelId, 1);
  assert.ok(declined.shown[0].detail.includes(DEFAULT_ARCHIVE_ROOT));

  const accepted = assistantHarness({ response: 0 });
  assert.equal((await accepted.create({ encrypted: false, destinationRoot: '' })).status, 'archive_verified');
  assert.equal((await accepted.removeWithArchive({ encrypted: false, destinationRoot: '' })).status, 'removed');
  assert.equal(accepted.calls.length, 2);

  const throwing = assistantHarness({ throwing: true });
  assert.equal((await throwing.create({ encrypted: false, destinationRoot: '' })).status, 'canceled');
  assert.equal(throwing.calls.length, 0);
});
