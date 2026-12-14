// new-test-file: services/main/archive-destination-gate.js is a new surface (JB-006's archive destination and plain-archive question); its runtime wiring case lives here because data-lifecycle-ipc-registration.test.js is at the 600-line cap.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const { createArchiveDestinationGate, PICK_TTL_MS } = require('../services/main/archive-destination-gate');
const { getBridgeChannel } = require('../services/ipc-contract');
const { MAIN_DOCUMENT_PATH } = require('../services/main/ipc-sender-authorization');
const { registerDataLifecycleRuntime } = require('../services/main/data-lifecycle-ipc-registration');

const PICKED = path.join(os.tmpdir(), 'jenny-picked-archives');
const DEFAULT_ROOT = path.join(os.tmpdir(), 'Jenny Archives');

function harness({ response = 0, picked = PICKED, throwing = false, platform = process.platform } = {}) {
  let clock = 1_000;
  const shown = [];
  const opened = [];
  const win = { id: 'window' };
  const dialogImpl = {
    showOpenDialog: async (owner, options) => {
      opened.push({ owner, options });
      return picked ? { canceled: false, filePaths: [picked] } : { canceled: true, filePaths: [] };
    },
    showMessageBox: async (owner, options) => {
      shown.push({ owner, options });
      if (throwing) throw new Error('dialog gone');
      return { response };
    },
  };
  const gate = createArchiveDestinationGate({
    dialogImpl,
    getWindow: () => win,
    getDefaultRoot: () => DEFAULT_ROOT,
    now: () => clock,
    platform,
  });
  return { gate, shown, opened, win, advance: (ms) => { clock += ms; } };
}

const encrypted = (destinationRoot) => ({ encrypted: true, passphrase: 'p', passphraseConfirmation: 'p', destinationRoot });

test('a folder the page names is refused until the owner picked it in the main dialog', async () => {
  const { gate, opened, win } = harness();
  const refused = await gate.admit('s1', encrypted(PICKED));
  assert.equal(refused.ok, false);
  assert.equal(refused.error.reason, 'destination_not_chosen');
  assert.equal(refused.error.code, 'CMP-DATA-0001');
  const chosen = await gate.chooseDestination('s1');
  assert.equal(opened[0].owner, win);
  assert.equal(chosen.status, 'selected');
  assert.equal(chosen.destinationRoot, PICKED);
  assert.equal(await gate.admit('s1', encrypted(PICKED)), null);
  assert.equal(await gate.admit('s1', encrypted(PICKED)), null, 'a pick is not consumed by one archive');
  assert.equal((await gate.admit('s2', encrypted(PICKED))).error.reason, 'destination_not_chosen', 'another sender has no pick');
  assert.equal((await gate.admit('s1', encrypted(path.join(PICKED, 'nested')))).error.reason, 'destination_not_chosen');
});

test('the default archive root and an empty destination need no pick', async () => {
  const { gate } = harness();
  assert.equal(await gate.admit('s1', encrypted('')), null);
  assert.equal(await gate.admit('s1', encrypted(DEFAULT_ROOT)), null);
});

test('a pick expires after its TTL, an empty pick leaves it and the next pick replaces it', async () => {
  const expiring = harness();
  await expiring.gate.chooseDestination('s1');
  expiring.advance(PICK_TTL_MS + 1);
  assert.equal((await expiring.gate.admit('s1', encrypted(PICKED))).error.reason, 'destination_not_chosen');

  const canceling = harness();
  await canceling.gate.chooseDestination('s1');
  canceling.gate.recordPick('s1', '');
  assert.equal(await canceling.gate.admit('s1', encrypted(PICKED)), null);

  const replacing = harness();
  await replacing.gate.chooseDestination('s1');
  replacing.gate.recordPick('s1', path.join(os.tmpdir(), 'other'));
  assert.equal((await replacing.gate.admit('s1', encrypted(PICKED))).error.reason, 'destination_not_chosen');
  assert.equal(await replacing.gate.admit('s1', encrypted(path.join(os.tmpdir(), 'other'))), null);
});

test('a canceled folder dialog keeps the earlier pick, which the page still shows (review of JB-006)', async () => {
  const answers = [{ canceled: false, filePaths: [PICKED] }, { canceled: true, filePaths: [] }];
  const gate = createArchiveDestinationGate({ dialogImpl: { showOpenDialog: async () => answers.shift() } });
  await gate.chooseDestination('s1');
  assert.equal(await gate.admit('s1', encrypted(PICKED)), null);
  const canceled = await gate.chooseDestination('s1');
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.destinationRoot, '');
  assert.equal(await gate.admit('s1', encrypted(PICKED)), null);
});

test('the comparison ignores case only on win32', async () => {
  const win32 = harness({ platform: 'win32' });
  await win32.gate.chooseDestination('s1');
  assert.equal(await win32.gate.admit('s1', encrypted(PICKED.toUpperCase())), null);
  const posix = harness({ platform: 'linux' });
  await posix.gate.chooseDestination('s1');
  if (PICKED.toUpperCase() !== PICKED) {
    assert.equal((await posix.gate.admit('s1', encrypted(PICKED.toUpperCase()))).error.reason, 'destination_not_chosen');
  }
});

test('a plain archive needs the owner to answer the main dialog; only the first button proceeds', async () => {
  const yes = harness({ response: 0 });
  assert.equal(await yes.gate.admit('s1', { encrypted: false, destinationRoot: '' }), null);
  const { owner, options } = yes.shown[0];
  assert.equal(owner, yes.win);
  assert.equal(options.type, 'warning');
  assert.equal(options.defaultId, 1);
  assert.equal(options.cancelId, 1);
  assert.equal(options.noLink, true);
  assert.equal(options.buttons.length, 2);
  assert.ok(options.detail.includes(DEFAULT_ROOT), 'an empty destination names the default folder');

  const no = harness({ response: 1 });
  await no.gate.chooseDestination('s1');
  const canceled = await no.gate.admit('s1', { encrypted: false, destinationRoot: PICKED });
  assert.equal(canceled.ok, true);
  assert.equal(canceled.status, 'canceled');
  assert.ok(no.shown[0].options.detail.includes(PICKED), 'the picked folder is named');

  const throwing = harness({ throwing: true });
  assert.equal((await throwing.gate.admit('s1', { encrypted: false, destinationRoot: '' })).status, 'canceled');

  const missing = createArchiveDestinationGate({});
  assert.equal((await missing.admit('s1', { encrypted: false, destinationRoot: '' })).status, 'canceled');
});

test('an encrypted archive shows no extra dialog and a refused destination asks nothing', async () => {
  const { gate, shown } = harness();
  assert.equal(await gate.admit('s1', encrypted('')), null);
  assert.equal((await gate.admit('s1', { encrypted: false, destinationRoot: PICKED })).error.reason, 'destination_not_chosen');
  assert.equal(shown.length, 0);
});

test('picks stay bounded', async () => {
  const { gate } = harness();
  for (let index = 0; index < 100; index += 1) gate.recordPick(`s${index}`, PICKED);
  assert.ok(gate.size() <= 16);
  assert.equal(await gate.admit('s99', encrypted(PICKED)), null, 'the newest pick is kept');
});

function trustedSender() {
  const url = pathToFileURL(MAIN_DOCUMENT_PATH).href;
  const mainFrame = { url };
  const webContents = { id: 1, mainFrame, isDestroyed: () => false, getURL: () => url };
  return { window: { webContents, isDestroyed: () => false }, event: { sender: webContents, senderFrame: mainFrame } };
}

test('runtime registration accepts the default archive root the overview shows', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-data-ipc-default-root-'));
  try {
    const handlers = new Map();
    const trusted = trustedSender();
    const registration = registerDataLifecycleRuntime({
      handle: (channel, handler) => handlers.set(channel, handler),
    }, {
      app: { getPath: (name) => path.join(root, name), isPackaged: false },
      backendService: { sessionStore: { listSessions: () => [], flushAsync: async () => {} }, stop: async () => {} },
      attachmentStore: null,
      shellConfigService: { getState: () => ({}) },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      getMainWindow: () => trusted.window,
      sendBridgeEvent: () => {},
      log: () => {},
      homeDir: path.join(root, 'home'),
    });
    const archived = [];
    registration.service.createArchive = async (options) => { archived.push(options); return { ok: true, status: 'archive_verified' }; };
    const overview = await registration.service.getOverview();
    const create = handlers.get(getBridgeChannel('dataLifecycle.createArchive', 'invoke'));
    assert.equal((await create(trusted.event, encrypted(overview.defaultArchiveRoot))).ok, true);
    assert.equal((await create(trusted.event, encrypted(path.join(root, 'elsewhere')))).error.reason, 'destination_not_chosen');
    assert.equal(archived.length, 1);
    registration.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
