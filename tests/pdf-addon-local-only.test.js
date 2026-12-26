'use strict';

// new-test-file: tests/pdf-addon-service.test.js would pass the 600-line growth cap.
// PDF add-on under Local only (JB-415): no download starts or keeps running.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { PdfAddonService } = require('../services/pdf-addon-service');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');
const { holdEventLoopUntilTestsFinish } = require('./helpers/event-loop-hold');

holdEventLoopUntilTestsFinish(test);
test.afterEach(async () => { await cleanupTrackedResources(); });

const ACCEPT = Object.freeze({ licenseAccepted: true });
const VERSION = '1.27.2.2';
const FILENAME = `pymupdf-${VERSION}-cp310-abi3-win_amd64.whl`;
const BYTES = Buffer.alloc(4096, 5);

function buildService({ isLocalOnly, fetchImpl }) {
  const userDataPath = createTrackedTempDir('jenny-pdf-local-only-');
  const service = new PdfAddonService({
    userDataPath, isPackaged: true, platform: 'win32', arch: 'x64', fetchImpl, isLocalOnly,
    manifest: { package: 'PyMuPDF', version: VERSION, minimumPythonVersion: '3.10', platforms: { 'win32-x64': {
      filename: FILENAME, url: `https://files.pythonhosted.org/packages/aa/bb/${FILENAME}`,
      sizeBytes: BYTES.length, sha256: crypto.createHash('sha256').update(BYTES).digest('hex') } } },
  });
  return { service, addonRoot: path.join(userDataPath, 'addons', 'pdf') };
}

test('Local only refuses the download before any request, without a state change', async () => {
  let fetches = 0;
  const { service, addonRoot } = buildService({ isLocalOnly: () => true, fetchImpl: async () => { fetches += 1; } });
  assert.throws(() => service.install(ACCEPT), (error) => error.reason === 'local_only');
  assert.equal(fetches, 0);
  assert.equal(service.getState().state, 'not_installed');
  assert.equal(service.getState().reason, '');
  assert.equal(fs.existsSync(addonRoot), false);
});

test('Local only turned on mid-download ends the install with local_only and no staging left', async () => {
  let local = false;
  const { service, addonRoot } = buildService({
    isLocalOnly: () => local,
    fetchImpl: async () => ({
      ok: true, status: 200, headers: { get: () => String(BYTES.length) },
      body: (async function* body() { local = true; yield BYTES.subarray(0, 100); yield BYTES.subarray(100); })(),
    }),
  });
  service.install(ACCEPT);
  await service.whenSettled();
  assert.equal(service.getState().state, 'failed');
  assert.equal(service.getState().reason, 'local_only');
  assert.deepEqual(fs.readdirSync(addonRoot).filter((name) => name.startsWith('.staging')), []);
});
