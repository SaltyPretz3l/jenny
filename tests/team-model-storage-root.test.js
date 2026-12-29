'use strict';

// new-test-file: row 216 phase 2, the storage root for team model receiving. services/team/model-team.js keeps its
// offers and rate files in the profile folder but makes the one default receive root under the storage root;
// tests/team-model-team.test.js is at the 600-line cap.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { freeBytesOf } = require('../services/team/model-receive-checks');
const { createModelTeam } = require('../services/team/model-team');
const { createTeamModels } = require('../services/team/team-models');

const TEAM = 'team_abcdefghijklmnop';
const ME = 'member_abcdefghijklmnop';
const OLIVE = 'member_bcdefghijklmnopq';
const OFFER = `offer_${'o'.repeat(22)}`;
const MAIN = 'Qwen3-8B-Q4_K_M.gguf';

const MANIFEST = { request_id: 'req_seven', audience: { kind: 'member', member_id: ME }, display_name: 'Qwen three',
  files: [{ name: MAIN, size: 4096, sha256: 'a'.repeat(64), segments: ['a'.repeat(64)] }],
  provenance: { licence: '', source_url: null, note: '' } };
const SUMMARY = { offer_id: OFFER, sender_member_id: OLIVE, audience: 'member', display_name: 'Qwen three', files: 1,
  total_bytes: 4096, state: 'open' };

function stubManager() {
  const roster = [{ member_id: ME, display_name: 'Mika Member', role: 'member', state: 'active' },
    { member_id: OLIVE, display_name: 'Olive Owner', role: 'owner', state: 'active' }];
  return {
    snapshot: () => ({ state: 'online', member_state: 'active', member_id: ME, display_name: 'Mika Member', role: 'member' }),
    command: async (operation) => {
      if (operation === 'team.members.list') return { ok: true, members: roster };
      if (operation === 'team.model.offers') return { ok: true, offers: [SUMMARY], transfers: [] };
      if (operation === 'team.model.offer.read') return { ok: true, offer: SUMMARY, manifest: MANIFEST };
      return { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_not_found' } };
    },
    onEvent: () => () => {},
    borrow: () => ({ online: false, link: null }),
  };
}

function folders(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-model-storage-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const userDataPath = path.join(base, 'profile');
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(userDataPath);
  fs.mkdirSync(storageRoot);
  return { base, userDataPath, storageRoot };
}

async function acceptInto(t, { userDataPath, storageRoot, receiveRoot }) {
  const team = createModelTeam({ teamId: TEAM, manager: stubManager(), userDataPath, ...(storageRoot ? { storageRoot } : {}),
    roots: () => [{ path: receiveRoot, display: receiveRoot }], hasher: { hash: async () => { throw new Error('unused'); } },
    discovery: async () => [], push: () => {}, log: () => {} });
  team.start();
  t.after(() => team.stop());
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  await team.call('modelOfferRead', { team_id: TEAM, offer_id: OFFER });
  return team.call('modelAccept', { team_id: TEAM, offer_id: OFFER, root_index: 0 });
}

test('an accept makes the default receive root under the storage root, not under the profile folder', async (t) => {
  const { userDataPath, storageRoot } = folders(t);
  const receiveRoot = path.join(storageRoot, 'models');
  await acceptInto(t, { userDataPath, storageRoot, receiveRoot });
  assert.equal(fs.statSync(receiveRoot).isDirectory(), true, 'the default root under the storage root is made');
  assert.equal(fs.existsSync(path.join(userDataPath, 'models')), false, 'nothing is made under the profile folder');
});

test('a receive root under the profile folder is no longer the default once a storage root is set', async (t) => {
  const { userDataPath, storageRoot } = folders(t);
  const receiveRoot = path.join(userDataPath, 'models');
  const answer = await acceptInto(t, { userDataPath, storageRoot, receiveRoot });
  assert.equal(answer.error?.reason, 'model_root_invalid');
  assert.equal(fs.existsSync(receiveRoot), false, 'a missing root that is not the default is never made');
});

test('without a storage root the default receive root is under the profile folder as before', async (t) => {
  const { userDataPath } = folders(t);
  const receiveRoot = path.join(userDataPath, 'models');
  await acceptInto(t, { userDataPath, receiveRoot });
  assert.equal(fs.statSync(receiveRoot).isDirectory(), true);
});

test('the team models service passes its storage root on to each team', async (t) => {
  const { userDataPath, storageRoot } = folders(t);
  const receiveRoot = path.join(storageRoot, 'models');
  const manager = stubManager();
  const models = createTeamModels({ userDataPath, storageRoot, managerOf: () => manager,
    sources: { list: async () => [], roots: () => [{ path: receiveRoot, display: receiveRoot }] } });
  t.after(() => models.stopAll());
  await models.call('modelState', { team_id: TEAM });
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  await models.call('modelOfferRead', { team_id: TEAM, offer_id: OFFER });
  await models.call('modelAccept', { team_id: TEAM, offer_id: OFFER, root_index: 0 });
  assert.equal(fs.statSync(receiveRoot).isDirectory(), true);
  assert.equal(fs.existsSync(path.join(userDataPath, 'models')), false);
});

test('free space of a folder not made yet is its nearest existing folder\'s; any other failure stays unknown', () => {
  const asked = [];
  const statfsSync = (at) => { asked.push(at); if (path.basename(at) !== 'there') throw Object.assign(new Error('x'), { code: 'ENOENT' }); return { bavail: 5, bsize: 2 }; };
  const base = path.join(path.parse(process.cwd()).root, 'there');
  assert.equal(freeBytesOf(path.join(base, 'a', 'b'), { statfsSync }), 10);
  assert.equal(asked.length, 3);
  assert.equal(freeBytesOf(base, { statfsSync: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }), null);
  assert.equal(freeBytesOf(base, { statfsSync: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } }), null, 'ends at the drive');
});
