'use strict';

// Row 216 step 1.2: the renderer turns a saved attachment path straight into a
// file:// URL, so a conversation written before the profile moved must reach it
// with paths under the current root, without its history file changing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTrackedTempDir, cleanupTrackedResources } = require('./helpers/resource-cleanup');
const { AttachmentAssetStore } = require('../services/attachment-asset-store');
const { viewWithCurrentAssetPaths } = require('../services/backend/session-asset-path-view');
const { getSessionMessages } = require('../services/backend/backend-sessions');

test.afterEach(cleanupTrackedResources);

function movedProfile() {
  const base = createTrackedTempDir('jenny-asset-path-view-');
  const oldRoot = path.join(base, 'old-profile', 'attachments');
  const store = new AttachmentAssetStore({ rootDir: path.join(base, 'new-profile', 'attachments') });
  const imagesDir = store.ensureKindDir('image');
  const file = path.join(imagesDir, '1700000000000_aaaaaaaaaaaa.png');
  fs.writeFileSync(file, 'png');
  return { base, oldRoot, store, file, saved: path.join(oldRoot, 'images', path.basename(file)) };
}

test('old-root attachment and tool-image paths map to the current root on a copy', () => {
  const { store, file, saved } = movedProfile();
  const outside = 'D:\\Pictures\\holiday.png';
  const messages = [
    { id: 'm1', role: 'user', attachments: [{ id: 'a1', kind: 'image', assetPath: saved, path: outside }] },
    { id: 'm2', kind: 'tool_result', tool_result: { tool_name: 'python', trusted_attachment_refs: [{ id: 't1', kind: 'chart', asset_path: saved }] } },
    { id: 'm3', role: 'user', attachments: [{ id: 'a2', kind: 'image', assetPath: file }] },
    { id: 'm4', role: 'assistant', content: 'no attachments' },
  ];
  const before = JSON.stringify(messages);

  const view = viewWithCurrentAssetPaths(messages, store);

  assert.equal(view[0].attachments[0].assetPath, file);
  assert.equal(view[0].attachments[0].path, outside, 'only the asset path keys change');
  assert.equal(view[1].tool_result.trusted_attachment_refs[0].asset_path, file);
  assert.equal(view[1].tool_result.tool_name, 'python');
  assert.equal(view[2], messages[2], 'a current-root message is passed through untouched');
  assert.equal(view[3], messages[3]);
  assert.equal(JSON.stringify(messages), before, 'the stored messages are never mutated');
});

test('paths the store does not recognise are left exactly as saved', () => {
  const { base, oldRoot, store } = movedProfile();
  const unknown = [
    path.join(base, 'elsewhere', 'images', 'x.png'),
    path.join(oldRoot, 'images', 'sub', 'x.png'),
    `${path.join(oldRoot, 'images', 'x')}${path.sep}..${path.sep}y.png`,
  ];
  const messages = unknown.map((assetPath, index) => ({ id: `m${index}`, attachments: [{ id: `a${index}`, assetPath }] }));
  const view = viewWithCurrentAssetPaths(messages, store);
  view.forEach((message, index) => assert.equal(message, messages[index], unknown[index]));
  assert.equal(viewWithCurrentAssetPaths(messages, null), messages, 'no store, no view');
});

test('getSessionMessages hands the renderer current-root paths and turn events alike', async () => {
  const { store, file, saved } = movedProfile();
  const stored = [{ id: 'm1', role: 'user', turn_id: 't1', attachments: [{ id: 'a1', kind: 'image', assetPath: saved }] }];
  const service = {
    attachmentAssetStore: store,
    sessionStore: {
      getSession: () => ({
        messages: stored,
        turn_events: [{ type: 'tool_result', tool_result: { trusted_attachment_refs: [{ id: 'r1', kind: 'image', asset_path: saved }] } }],
        turn_event_log_version: 1,
        active_turn: null,
      }),
    },
  };

  const result = await getSessionMessages(service, 'sess_1');

  assert.equal(result.data[0].attachments[0].assetPath, file);
  assert.equal(result.turn_events[0].tool_result.trusted_attachment_refs[0].asset_path, file);
  assert.equal(stored[0].attachments[0].assetPath, saved, 'history is read, never rewritten');
});
