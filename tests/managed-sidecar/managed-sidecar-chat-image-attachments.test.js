'use strict';

const { jpegStill } = require('../helpers/jpeg-still');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  startManagedSidecarChatStream,
} = require('../../services/backend/managed-sidecar-chat');
const {
  buildManagedChatRequest,
  createManagedChatServiceStub,
} = require('../helpers/managed-sidecar-chat-lifecycle-helpers');
const {
  cleanupTrackedResources,
  createTrackedTempDir,
} = require('../helpers/resource-cleanup');
const {
  SessionAttachmentAuthority,
  ensureSessionAttachmentAuthority,
} = require('../../services/projects/session-attachment-authority');
const { AttachmentAssetStore } = require('../../services/attachment-asset-store');
const { prepareManagedSession } = require('../../services/backend/managed-sidecar-session-preflight');

const { pngBytes } = require('../helpers/png-bytes');

// A minimal valid 16 kHz mono PCM16 WAV (44-byte header).
function wavBytes(label) {
  const pcm = Buffer.alloc(3200);
  pcm.write(label.slice(0, 16), 0, 'latin1');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function mediaStore() {
  const store = new AttachmentAssetStore({
    rootDir: createTrackedTempDir('jenny-managed-media-'),
  });
  return {
    store,
    image: (name) => store.saveImageBufferSync(
      pngBytes(`image-${name}`),
      { displayName: `${name}.png`, mimeType: 'image/png', sourceKind: 'file' }
    ),
    audio: (name) => store.saveAudioBufferSync(wavBytes(name), {
      displayName: `${name}.wav`, sourceKind: 'file', durationMs: 1000,
    }),
  };
}

// A desktop-shaped service whose one attachment authority counts its admissions.
function preflightService(store) {
  const sessions = new Map();
  const created = [];
  const sessionStore = {
    getSessionSummary: (id) => sessions.get(id) || null,
    createSessionWithId(id) {
      const record = { id, project_id: 'project_general', created_at: '2026-12-06T00:00:00.000Z' };
      sessions.set(id, record);
      created.push(id);
      return record;
    },
  };
  const authority = new SessionAttachmentAuthority({ sessionStore, attachmentAssetStore: store });
  const admissions = [];
  const authorize = authority.authorizeManagedSend.bind(authority);
  authority.authorizeManagedSend = (attachments, context) => {
    admissions.push(attachments.map((entry) => entry.kind));
    return authorize(attachments, context);
  };
  const service = {
    sessionStore, attachmentAssetStore: store, projectAuthority: {}, sessionAttachmentAuthority: authority,
    featureFlags: { media_attachments: true },
  };
  return { service, authority, admissions, created };
}

const preflightArgs = (attachments) => ({
  sessionId: '', prompt: 'Listen to this', attachments, normalizedInteractiveResponse: null, normalizedPreferences: {},
});

test.afterEach(async () => {
  await cleanupTrackedResources();
});

for (const { engineType, modelId } of [
  { engineType: 'openai-compatible', modelId: 'C:/models/vision.gguf' },
  { engineType: 'chatgpt', modelId: 'gpt-5.2' },
]) {
  test(`image attachment reaches chat.send in assist mode on ${engineType}`, async () => {
    const service = createManagedChatServiceStub();
    const tempDir = createTrackedTempDir(`jenny-managed-${engineType}-image-`);
    const realImagePath = path.join(tempDir, 'capture.png');
    fs.writeFileSync(realImagePath, Buffer.from('image-bytes'));
    service.attachmentAssetStore = {
      resolveManagedAssetRealPath() {
        return realImagePath;
      },
    };
    const sessionId = `session_${engineType}_image`;
    service.sessionStore.createSessionWithId(sessionId, {
      project_id: 'project_general',
      created_at: '2026-09-09T00:00:00.000Z',
      session_incarnation: `inc_${engineType}_image`,
    });
    const attachment = {
      id: `att_${engineType}_image`,
      kind: 'image',
      assetPath: path.join(tempDir, 'logical.png'),
      displayName: 'capture.png',
      mimeType: 'image/png',
    };
    const attachmentAuthority = ensureSessionAttachmentAuthority(service);
    attachmentAuthority.registerImportedImages(
      attachmentAuthority.captureImportScope(sessionId),
      [attachment]
    );
    service._resolveModel = async () => modelId;
    let chatSendCount = 0;
    let chatSendParams = null;
    service.sidecarClient = {
      async chatSend(params, options = {}) {
        chatSendCount += 1;
        chatSendParams = params;
        options.onNotification({ method: 'chat.token', params: { delta: 'Seen.' } });
        options.onNotification({ method: 'chat.done', params: {} });
        return { status: 'completed' };
      },
    };

    const stream = await startManagedSidecarChatStream(service, buildManagedChatRequest({
      sessionId,
      prompt: 'Describe this image',
      runtimePreferredModel: modelId,
      attachments: [attachment],
    }));
    const controller = service.activeStreams.get(stream.streamId);
    assert.ok(controller, 'active stream controller must exist before settle');
    await controller._pendingPromise;

    assert.equal(chatSendCount, 1);
    assert.equal(chatSendParams.attachments.length, 1);
    assert.equal(chatSendParams.attachments[0].kind, 'image');
    assert.equal(chatSendParams.mode, 'assist');
  });
}

test('preflight admits an image and an audio clip in one authority call and returns both', () => {
  const { store, image, audio } = mediaStore();
  const { service, authority, admissions, created } = preflightService(store);
  const picture = image('both'); const clip = audio('both');
  authority.registerImportedAssets(authority.captureImportScope(), [picture, clip]);

  const prepared = prepareManagedSession(service, preflightArgs([picture, clip]));

  assert.deepEqual(admissions, [['image', 'audio']]);
  assert.deepEqual(prepared.imageAttachments.map((entry) => entry.id), [picture.id]);
  assert.deepEqual(prepared.audioAttachments.map((entry) => entry.id), [clip.id]);
  assert.deepEqual(created, [prepared.resolvedSessionId]);
});

test('preflight admits an audio clip alone', () => {
  const { store, audio } = mediaStore();
  const { service, authority, admissions, created } = preflightService(store);
  const clip = audio('alone');
  authority.registerImportedAssets(authority.captureImportScope(), [clip]);

  const prepared = prepareManagedSession(service, preflightArgs([clip]));

  assert.deepEqual(admissions, [['audio']]);
  assert.deepEqual(prepared.imageAttachments, []);
  assert.equal(prepared.audioAttachments.length, 1);
  assert.equal(created.length, 1);
});

test('preflight refuses an audio clip outside the managed audio folder before creating a session', () => {
  const { store, audio } = mediaStore();
  const { service, authority, created } = preflightService(store);
  const clip = audio('outside');
  authority.registerImportedAssets(authority.captureImportScope(), [clip]);
  const outside = path.join(createTrackedTempDir('jenny-managed-outside-'), 'clip.wav');
  fs.writeFileSync(outside, wavBytes('outside'));

  assert.throws(() => prepareManagedSession(service, preflightArgs([{ ...clip, assetPath: outside }])),
    /app-managed local asset store/);
  assert.deepEqual(created, []);
  assert.throws(() => prepareManagedSession({
    sessionStore: service.sessionStore, featureFlags: { media_attachments: true },
  }, preflightArgs([clip])), /app-managed local asset store/);
});

test('preflight leaves out audio with the flag off, a voice clip, and a non-WAV clip', () => {
  const { store, audio } = mediaStore();
  const { service, authority, admissions } = preflightService(store);
  const clip = audio('legacy');
  authority.registerImportedAssets(authority.captureImportScope(), [clip]);
  for (const [label, svc, entry] of [
    ['flag off', { ...service, featureFlags: { media_attachments: false } }, clip],
    ['voice clip', service, { ...clip, sourceKind: 'microphone' }],
    ['non-WAV', service, { ...clip, mimeType: 'audio/webm' }],
  ]) {
    const prepared = prepareManagedSession(svc, preflightArgs([entry]));
    assert.deepEqual(prepared.audioAttachments, [], label);
  }
  assert.deepEqual(admissions, [], 'nothing was admitted');
});

test('a send with three audio clips is refused before the sidecar', () => {
  const { store, audio } = mediaStore();
  const { service, authority, created } = preflightService(store);
  const clips = [audio('one'), audio('two'), audio('three')];
  authority.registerImportedAssets(authority.captureImportScope(), clips);
  assert.throws(() => prepareManagedSession(service, preflightArgs(clips)), /Up to 2 audio clips per message/);
  assert.deepEqual(created, []);
});

test('an image and an audio clip reach chat.send as image then audio entries without transcript fields', async () => {
  const service = createManagedChatServiceStub();
  const { store, image, audio } = mediaStore();
  service.attachmentAssetStore = store;
  service.featureFlags = { ...service.featureFlags, media_attachments: true };
  const sessionId = 'session_media_wire';
  service.sessionStore.createSessionWithId(sessionId, {
    project_id: 'project_general', created_at: '2026-09-09T00:00:00.000Z', session_incarnation: 'inc_media_wire',
  });
  const picture = image('wire'); const clip = { ...audio('wire'), transcriptText: 'secret words', transcriptStatus: 'ready', transcriptLanguage: 'en' };
  const authority = ensureSessionAttachmentAuthority(service);
  authority.registerImportedAssets(authority.captureImportScope(sessionId), [picture, clip]);
  service._resolveModel = async () => 'gpt-5.2';
  let chatSendParams = null;
  service.sidecarClient = {
    async chatSend(params, options = {}) {
      chatSendParams = params;
      options.onNotification({ method: 'chat.token', params: { delta: 'Heard.' } });
      options.onNotification({ method: 'chat.done', params: {} });
      return { status: 'completed' };
    },
  };

  const stream = await startManagedSidecarChatStream(service, buildManagedChatRequest({
    sessionId, prompt: 'Describe both', runtimePreferredModel: 'gpt-5.2', attachments: [picture, clip],
  }));
  await service.activeStreams.get(stream.streamId)._pendingPromise;

  assert.equal(chatSendParams.attachments.length, 2);
  assert.deepEqual(chatSendParams.attachments[0], {
    id: picture.id, kind: 'image', displayName: picture.displayName, mimeType: picture.mimeType,
    sizeBytes: picture.sizeBytes, width: picture.width || 0, height: picture.height || 0,
    assetPath: picture.assetPath, sourceKind: 'file',
  });
  assert.deepEqual(chatSendParams.attachments[1], {
    id: clip.id, kind: 'audio', displayName: clip.displayName, mimeType: 'audio/wav',
    sizeBytes: clip.sizeBytes, durationMs: 1000, assetPath: clip.assetPath, sourceKind: 'file',
  });
  const summary = service.serviceLogs.find((entry) => entry.event === 'chat.performance_turn_summary');
  assert.equal(summary.details.audio_attachment_count, 1);
  assert.equal(summary.details.image_attachment_count, 1);
});

// Row 143 S3: a video goes to the sidecar as its stills, listed by main from the stored group.
const JPEG_STILL = jpegStill();
function saveVideo(store, name) {
  return store.saveVideoDerivatives({
    stills: Array.from({ length: 8 }, (_, index) => Buffer.concat([JPEG_STILL, Buffer.from(`${name}-${index}`)])),
    wav: wavBytes(name), displayName: `${name}.mp4`, durationMs: 8000, width: 64, height: 36,
  });
}

test('preflight admits an image, a clip and a video in one authority call', () => {
  const { store, image, audio } = mediaStore();
  const { service, authority, admissions } = preflightService(store);
  const picture = image('trio'); const clip = audio('trio'); const video = saveVideo(store, 'trio');
  authority.registerImportedAssets(authority.captureImportScope(), [picture, clip, video]);
  const prepared = prepareManagedSession(service, preflightArgs([picture, clip, video]));
  assert.deepEqual(admissions, [['image', 'audio', 'video']]);
  assert.deepEqual(prepared.videoAttachments.map((entry) => entry.id), [video.id]);
  assert.equal(prepared.videoAttachments[0].stillPaths.length, 8);
});

test('preflight refuses a video with the flag off, two videos, or a group that is not one', () => {
  const { store } = mediaStore();
  const { service, authority, admissions, created } = preflightService(store);
  const first = saveVideo(store, 'one'); const second = saveVideo(store, 'two');
  authority.registerImportedAssets(authority.captureImportScope(), [first, second]);
  const before = created.length;
  // Flag off, the entry is refused, never persisted unchecked (deleting it later acts on its group).
  assert.throws(() => prepareManagedSession({ ...service, featureFlags: { media_attachments: false } }, preflightArgs([first])),
    /Video attachments are turned off/);
  assert.deepEqual(admissions, []);
  assert.throws(() => prepareManagedSession(service, preflightArgs([first, second])), /One video per message/);
  const sound = store.resolveVideoGroup(first.assetPath).soundPath;
  assert.throws(() => prepareManagedSession(service, preflightArgs([{ ...first, assetPath: sound }])),
    /Video attachments must come from the app-managed local asset store/);
  assert.equal(created.length, before, 'a refused send creates no session');
});

test('a video reaches chat.send as its eight stills in order, without its soundtrack', async () => {
  const service = createManagedChatServiceStub();
  const { store } = mediaStore();
  service.attachmentAssetStore = store;
  service.featureFlags = { ...service.featureFlags, media_attachments: true };
  const sessionId = 'session_video_wire';
  service.sessionStore.createSessionWithId(sessionId, {
    project_id: 'project_general', created_at: '2026-12-12T00:00:00.000Z', session_incarnation: 'inc_video_wire',
  });
  const video = saveVideo(store, 'wire');
  const authority = ensureSessionAttachmentAuthority(service);
  authority.registerImportedAssets(authority.captureImportScope(sessionId), [video]);
  service._resolveModel = async () => 'gpt-5.2';
  let chatSendParams = null;
  service.sidecarClient = {
    async chatSend(params, options = {}) {
      chatSendParams = params;
      options.onNotification({ method: 'chat.done', params: {} });
      return { status: 'completed' };
    },
  };
  const stream = await startManagedSidecarChatStream(service, buildManagedChatRequest({
    sessionId, prompt: 'What happens?', runtimePreferredModel: 'gpt-5.2', attachments: [{ ...video, stillPaths: ['C:/forged.jpg'] }],
  }));
  await service.activeStreams.get(stream.streamId)._pendingPromise;
  const group = store.resolveVideoGroup(video.assetPath);
  assert.deepEqual(chatSendParams.attachments, [{
    id: video.id, kind: 'video', displayName: 'wire.mp4', durationMs: 8000, sourceKind: 'file',
    stills: group.stills.map((assetPath) => ({ assetPath, mimeType: 'image/jpeg' })),
  }]);
  const summary = service.serviceLogs.find((entry) => entry.event === 'chat.performance_turn_summary');
  assert.equal(summary.details.video_attachment_count, 1);
});

test('a turn Jenny started does not name a chat; the first typed message still does', () => {
  const { store } = mediaStore();
  const { service } = preflightService(store);
  const titles = [];
  service.sessionStore.createSessionWithId = (id, { title }) => { titles.push(title); return { id }; };
  const send = (extra) => prepareManagedSession(service, { ...preflightArgs([]), sessionId: '', visiblePrompt: 'Woken by a report from Ferry', ...extra });
  send({ applicationTurn: 'wake' });
  send({ visiblePrompt: 'Plan the ferry trip' });
  assert.deepEqual(titles, ['New Chat', 'Plan the ferry trip']);
});
