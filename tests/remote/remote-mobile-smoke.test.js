'use strict';

// Fast deterministic unit tests for the headless mobile Remote Control smoke harness
// (scripts/tests/remote-mobile-env.js + remote-mobile-smoke.js): CLI parsing, mobile
// layout invariant assertions, and loopback server startup/pairing with zero browser launch.
// new-test-file: covers the new autonomous mobile PWA smoke runner added for row 229.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  DEVICE_PROFILES,
  parseCliArgs,
  startRemoteMobileServer,
} = require('../../scripts/tests/remote-mobile-env');
const { assertLayoutInvariants } = require('../../scripts/tests/remote-mobile-smoke');

test('parseCliArgs defaults to all engines on iphone + iphone-se and validates flags cleanly', () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.engine, 'all');
  assert.deepEqual(defaults.devices, ['iphone', 'iphone-se']);
  assert.equal(defaults.build, true);
  assert.equal(defaults.requireWebkit, false);
  assert.ok(defaults.screenshotsDir.endsWith('remote-mobile'));

  const custom = parseCliArgs([
    '--engine=webkit',
    '--devices=iphone,ipad',
    '--no-build',
    '--no-screenshots',
    '--require-webkit',
  ]);
  assert.equal(custom.engine, 'webkit');
  assert.deepEqual(custom.devices, ['iphone', 'ipad']);
  assert.equal(custom.build, false);
  assert.equal(custom.screenshotsDir, '');
  assert.equal(custom.requireWebkit, true);

  assert.throws(() => parseCliArgs(['--engine=firefox']), /Invalid --engine/);
  assert.throws(() => parseCliArgs(['--devices=nokia']), /Unknown device/);
  assert.throws(() => parseCliArgs(['--bogus']), /Unknown option/);
  assert.ok(DEVICE_PROFILES.iphone.viewport.width === 393);
  assert.ok(DEVICE_PROFILES['iphone-se'].viewport.width === 375);
  assert.ok(DEVICE_PROFILES.ipad.splitLayout === true);
});

test('assertLayoutInvariants catches iOS <16px focus-zoom, horizontal overflow, right-edge clipping, and Stop/Send overlap', () => {
  const healthy = {
    innerWidth: 393,
    scrollWidth: 393,
    inputs: [{ selector: 'textarea#rp-message', fontSize: 16 }],
    composer: {
      field: { left: 12, right: 381 },
      buttons: [
        { action: 'plus', left: 17, right: 61, width: 44, height: 44 },
        { action: 'mic', left: 284, right: 328, width: 44, height: 44 },
        { action: 'send', left: 332, right: 376, width: 44, height: 44 },
      ],
      stopVisible: false,
      sendVisible: true,
    },
  };
  assert.doesNotThrow(() => assertLayoutInvariants(healthy, 'ok'));

  assert.throws(
    () => assertLayoutInvariants({ ...healthy, scrollWidth: 412 }, 'overflow'),
    /horizontal overflow/
  );
  assert.throws(
    () => assertLayoutInvariants({ ...healthy, inputs: [{ selector: 'textarea', fontSize: 15 }] }, 'zoom'),
    /focus-zoom/
  );
  assert.throws(
    () => assertLayoutInvariants({
      ...healthy,
      composer: {
        ...healthy.composer,
        buttons: [{ action: 'send', left: 356, right: 400, width: 44, height: 44 }],
      },
    }, 'clip'),
    /clipped on right/
  );
  assert.throws(
    () => assertLayoutInvariants({
      ...healthy,
      composer: { ...healthy.composer, stopVisible: true, sendVisible: true },
    }, 'overlap'),
    /both visible/
  );
});

test('startRemoteMobileServer serves the real built PWA on loopback and issues valid pairing URLs', async (t) => {
  const server = await startRemoteMobileServer({ build: false });
  t.after(() => server.dispose());
  assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const pairUrl = await server.openPairUrl();
  assert.ok(pairUrl.startsWith(`${server.origin}/#pair=`));

  const res = await fetch(`${server.origin}/`, { headers: { Host: new URL(server.origin).host } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<main id="app"><\/main>/);
  await server.resetDevices();
});
