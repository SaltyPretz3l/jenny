'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { buildProfileSidecarEnv } = require('../services/backend/sidecar-profile-env');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

test('an empty profile path yields no env', () => {
  assert.deepEqual(buildProfileSidecarEnv(''), {});
  assert.deepEqual(buildProfileSidecarEnv(undefined), {});
});

test('the logs folder is created and handed to the sidecar; no tessdata key without the file', () => {
  const profile = createTrackedTempDir('jenny-profile-env-');
  const env = buildProfileSidecarEnv(profile);
  const logs = path.join(profile, 'logs');
  assert.deepEqual(env, { JENNY_SIDECAR_LOG_DIR: logs });
  assert.equal(fs.statSync(logs).isDirectory(), true);
});

test('JENNY_TESSDATA_DIR is set only when eng.traineddata is a file', () => {
  const profile = createTrackedTempDir('jenny-profile-env-ocr-');
  const tessdata = path.join(profile, 'tessdata');
  fs.mkdirSync(tessdata);
  assert.equal('JENNY_TESSDATA_DIR' in buildProfileSidecarEnv(profile), false);

  fs.mkdirSync(path.join(tessdata, 'eng.traineddata'));
  assert.equal('JENNY_TESSDATA_DIR' in buildProfileSidecarEnv(profile), false);

  fs.rmdirSync(path.join(tessdata, 'eng.traineddata'));
  fs.writeFileSync(path.join(tessdata, 'eng.traineddata'), 'x');
  assert.equal(buildProfileSidecarEnv(profile).JENNY_TESSDATA_DIR, tessdata);
});

test('a failing mkdir drops the log key and never throws', () => {
  const profile = path.join(os.tmpdir(), 'jenny-profile-env-never-created');
  const fsApi = {
    mkdirSync() {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
    statSync() {
      throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    },
  };
  assert.deepEqual(buildProfileSidecarEnv(profile, { fsApi }), {});
});
