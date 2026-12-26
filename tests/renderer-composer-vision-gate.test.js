'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_IMAGE_ATTACHMENTS,
  HEURISTIC_VISION_SOURCES,
  resolveActiveModelVision,
  resolveActiveModelAbility,
  evaluateComposerVisionGate,
  syncComposerVisionGate,
} = require('../renderer/chat/renderer-composer-vision-gate');
const { createAttachmentQueueController } = require('../renderer/features/renderer-attachment-queue-utils');

function stateWithImages(count, status = {}) {
  return {
    attachments: { queued: Array.from({ length: count }, (_, index) => ({ id: `image-${index}`, kind: 'image' })) },
    modelList: { data: [] },
    status,
    ui: {},
  };
}

test('resolveActiveModelVision resolves status, heuristic, catalog, unknown, and malformed inputs', async (t) => {
  await t.test('status evidence reports unsupported vision', () => {
    assert.deepEqual(resolveActiveModelVision({
      status: { model: 'Qwen', local_runtime: { capabilities: { vision: { available: false, source: 'unsupported' } } } },
    }, {}), { supported: false, source: 'unsupported', modelLabel: 'Qwen' });
  });

  await t.test('status evidence reports supported vision', () => {
    assert.deepEqual(resolveActiveModelVision({
      status: { model: 'Gemma', local_runtime: { capabilities: { vision: { available: true, source: 'runtime' } } } },
    }, {}), { supported: true, source: 'runtime', modelLabel: 'Gemma' });
  });

  await t.test('model-name evidence remains identifiable as heuristic', () => {
    const vision = resolveActiveModelVision({
      status: { model: 'MaybeVision', local_runtime: { capabilities: { vision: { available: false, source: 'model_name' } } } },
    }, {});
    assert.deepEqual(vision, { supported: false, source: 'model_name', modelLabel: 'MaybeVision' });
    assert.equal(HEURISTIC_VISION_SOURCES.has(vision.source), true);
  });

  await t.test('session override resolves a catalog id case-insensitively', () => {
    assert.deepEqual(resolveActiveModelVision({
      status: { model: 'backend-default' },
      modelList: { data: [{ id: 'Vision-Model', capabilities: { vision: true } }] },
    }, { preferredModel: 'vision-model' }), {
      supported: true,
      source: 'catalog',
      modelLabel: 'vision-model',
    });
  });

  await t.test('missing catalog override is unknown', () => {
    assert.deepEqual(resolveActiveModelVision({
      status: { model: 'backend-default' },
      modelList: { data: [] },
    }, { preferredModel: 'missing-model' }), {
      supported: null,
      source: 'unknown',
      modelLabel: 'missing-model',
    });
  });

  await t.test('malformed state fails open as unknown', () => {
    assert.deepEqual(resolveActiveModelVision(null, null), {
      supported: null,
      source: 'unknown',
      modelLabel: 'The active model',
    });
    assert.deepEqual(resolveActiveModelVision({ status: { local_runtime: 'x' } }, {}), {
      supported: null,
      source: 'unknown',
      modelLabel: 'The active model',
    });
    assert.equal(evaluateComposerVisionGate({ state: null }).blocked, false);
    assert.equal(evaluateComposerVisionGate({
      state: { attachments: { queued: [{ kind: 'image' }] }, status: { local_runtime: 'x' } },
    }).blocked, false);
  });
});

test('evaluateComposerVisionGate applies capability and image-cap precedence with approved copy', async (t) => {
  await t.test('zero images has no notice or gate', () => {
    const gate = evaluateComposerVisionGate({ state: stateWithImages(0, { model: 'Qwen' }) });
    assert.deepEqual({ blocked: gate.blocked, notice: gate.notice, tone: gate.tone, sendReason: gate.sendReason, imageCount: gate.imageCount }, {
      blocked: false, notice: '', tone: '', sendReason: '', imageCount: 0,
    });
  });

  await t.test('evidence-backed unsupported vision blocks', () => {
    const gate = evaluateComposerVisionGate({ state: stateWithImages(1, {
      model: 'Qwen',
      local_runtime: { capabilities: { vision: { available: false, source: 'unsupported' } } },
    }) });
    assert.equal(gate.blocked, true);
    assert.equal(gate.notice, "Qwen can't see images. Switch to a vision model or remove the image.");
    assert.equal(gate.tone, 'warning');
    assert.equal(gate.sendReason, 'Remove the image or choose a vision model to send.');
  });

  await t.test('heuristic unsupported vision warns without blocking', () => {
    const gate = evaluateComposerVisionGate({ state: stateWithImages(1, {
      model: 'MaybeVision',
      local_runtime: { capabilities: { vision: { available: false, source: 'model_name' } } },
    }) });
    assert.equal(gate.blocked, false);
    assert.equal(gate.notice, 'MaybeVision may not support images. If the reply fails, switch to a vision model.');
    assert.equal(gate.tone, 'warning');
    assert.equal(gate.sendReason, '');
  });

  await t.test('no picture number blocks while the window is unknown', () => {
    assert.equal(evaluateComposerVisionGate({ state: stateWithImages(MAX_IMAGE_ATTACHMENTS) }).blocked, false);
  });

  await t.test('pictures past the room block, and the tray says it', () => {
    // 8000 tokens, 1024 kept for the reply: nine pictures of 768.
    const gate = evaluateComposerVisionGate({ state: stateWithImages(11, { model: 'Vision', effective_context_length: 8000 }) });
    assert.equal(gate.blocked, true);
    assert.equal(gate.inTray, true);
    assert.equal(gate.notice, '9 of 11 fit. Vision has room for about 7k tokens here.');
    assert.equal(gate.sendReason, 'Remove 2 images to send.');
    assert.equal(evaluateComposerVisionGate({ state: stateWithImages(9, { model: 'Vision', effective_context_length: 8000 }) }).blocked, false);
    // The window is the loaded model's: a chat that picked another model is not judged by it.
    const other = { state: stateWithImages(11, { model: 'Vision', effective_context_length: 8000 }), runtimePreferences: { preferredModel: 'Big' } };
    assert.equal(evaluateComposerVisionGate(other).blocked, false);
  });
});

test('syncComposerVisionGate applies send state and owner-scoped notices', () => {
  const calls = { reasons: [], notices: [], clears: [] };
  const sendButton = {
    disabled: false,
    removeAttribute(name) { delete this[name]; },
  };
  const reasonNode = {};
  const state = stateWithImages(1, {
    model: 'Qwen',
    local_runtime: { capabilities: { vision: { available: false, source: 'unsupported' } } },
  });
  const callbacks = {
    sendButton,
    reasonNode,
    syncDisabledReason: (...args) => calls.reasons.push(args),
    setComposerStatusNotice: (...args) => calls.notices.push(args),
    clearComposerStatusNotice: (...args) => calls.clears.push(args),
  };

  syncComposerVisionGate({ state, ...callbacks });
  assert.equal(sendButton.disabled, true);
  assert.equal(sendButton.title, 'Remove the image or choose a vision model to send.');
  assert.deepEqual(calls.reasons.at(-1), [sendButton, reasonNode, 'Remove the image or choose a vision model to send.']);
  assert.deepEqual(calls.notices.at(-1), [
    "Qwen can't see images. Switch to a vision model or remove the image.",
    { owner: 'attachments.vision', tone: 'warning', at: 0 },
  ]);

  state.ui.composerStatusNoticeOwner = 'attachments.vision';
  syncComposerVisionGate({ state, ...callbacks });
  assert.equal(calls.notices.length, 2);
  state.ui.composerStatusNotice = 'Working';
  state.ui.composerStatusNoticeOwner = 'another-owner';
  state.ui.composerStatusNoticeAt = 5;
  syncComposerVisionGate({ state, ...callbacks });
  assert.equal(calls.notices.length, 2);
  assert.equal(state.ui.composerStatusNotice, 'Working');
  assert.equal(state.ui.composerStatusNoticeAt, 5);

  state.attachments.queued = [];
  syncComposerVisionGate({ state, ...callbacks });
  assert.equal(Object.hasOwn(sendButton, 'title'), false);
  assert.deepEqual(calls.clears.at(-1), [{ owner: 'attachments.vision' }]);
});

test('the tray says how many fit, so the status line stays quiet while Send is off', () => {
  const notices = []; const clears = [];
  const sendButton = { disabled: false };
  const gate = syncComposerVisionGate({ state: stateWithImages(11, { model: 'Vision', effective_context_length: 8000 }), sendButton,
    setComposerStatusNotice: (text) => notices.push(text), clearComposerStatusNotice: () => clears.push(1) });
  assert.deepEqual([gate.blocked, sendButton.disabled, notices, clears.length], [true, true, [], 1]);
});

test('attachment queue mutations re-render composer state after the tray', () => {
  const calls = [];
  const state = { attachments: { queued: [] } };
  const controller = createAttachmentQueueController({
    state,
    windowRef: {},
    callbacks: {
      renderAttachmentTray: () => calls.push('tray'),
      renderComposerState: () => calls.push('composer'),
    },
  });

  controller.mergePreparedAttachments({
    accepted: [{ id: 'a', kind: 'image', assetPath: 'C:\\x\\a.png' }],
  });
  controller.removeQueuedAttachment('a');
  controller.resetAttachmentQueue();

  assert.deepEqual(calls, [
    'tray', 'composer',
    'tray', 'composer',
    'tray', 'composer',
  ]);
});

test('resolveActiveModelVision fails open while no model is resolved or loaded', async (t) => {
  await t.test('empty backend model with an unsupported capability entry is unknown, not a block', () => {
    // Live-app repro (2026-09-01): fresh profile, "Using backend default", nothing loaded yet —
    // the runtime reports vision {available:false, source:'unsupported'} for the absent model.
    const state = stateWithImages(1, {
      model: '',
      local_runtime: { model: { id: null, loaded: false }, capabilities: { vision: { available: false, source: 'unsupported' } } },
    });
    assert.deepEqual(resolveActiveModelVision(state, {}), { supported: null, source: 'unknown', modelLabel: 'The active model' });
    assert.equal(evaluateComposerVisionGate({ state, runtimePreferences: {} }).blocked, false);
  });

  await t.test('a named but not-yet-loaded model is unknown', () => {
    const state = stateWithImages(1, {
      model: 'gemma4-vision:12b',
      local_runtime: { model: { id: 'gemma4-vision:12b', loaded: false }, capabilities: { vision: { available: false, source: 'unsupported' } } },
    });
    assert.equal(resolveActiveModelVision(state, {}).supported, null);
    assert.equal(evaluateComposerVisionGate({ state, runtimePreferences: {} }).notice, '');
  });

  await t.test('a not-yet-loaded model the catalog marks text-only blocks before the send', () => {
    // Gate 2026-10-14 F10: the image was sent and refused after the fact.
    const state = stateWithImages(1, {
      model: 'm',
      local_runtime: { model: { id: 'm', loaded: false }, capabilities: { vision: { available: false, source: 'unsupported' } } },
    });
    state.modelList.data = [{ id: 'm', capabilities: { vision: false } }];
    assert.equal(evaluateComposerVisionGate({ state, runtimePreferences: {} }).blocked, true);
    // Unknown is never treated as "no": a row without the flag still fails open.
    state.modelList.data = [{ id: 'm', capabilities: { thinking: true } }];
    assert.equal(evaluateComposerVisionGate({ state, runtimePreferences: {} }).blocked, false);
    state.modelList.data = [{ id: 'm' }];
    assert.equal(resolveActiveModelVision(state, {}).supported, null);
  });

  await t.test('a loaded model with an unsupported entry still blocks', () => {
    const state = stateWithImages(1, {
      model: 'text-only',
      local_runtime: { model: { id: 'text-only', loaded: true }, capabilities: { vision: { available: false, source: 'unsupported' } } },
    });
    assert.equal(evaluateComposerVisionGate({ state, runtimePreferences: {} }).blocked, true);
  });
});

test('a session-override catalog row with capabilities but no vision flag warns softly', () => {
  // Live catalog shape (Ollama): vision is stamped only when true; gpt-oss:20b carries
  // capabilities {thinking, reasoning_effort} and no vision key.
  const state = stateWithImages(1, { model: '' });
  state.modelList.data = [{ id: 'gpt-oss:20b', engine_type: 'ollama', capabilities: { thinking: true } }];
  const vision = resolveActiveModelVision(state, { preferredModel: 'gpt-oss:20b' });
  assert.deepEqual(vision, { supported: false, source: 'catalog_absent', modelLabel: 'gpt-oss:20b' });
  const gate = evaluateComposerVisionGate({ state, runtimePreferences: { preferredModel: 'gpt-oss:20b' } });
  assert.equal(gate.blocked, false);
  assert.equal(gate.notice, 'gpt-oss:20b may not support images. If the reply fails, switch to a vision model.');
  // A row with no capabilities object at all stays unknown.
  state.modelList.data = [{ id: 'ornith:9b', engine_type: 'ollama', capabilities: null }];
  assert.equal(resolveActiveModelVision(state, { preferredModel: 'ornith:9b' }).source, 'unknown');
});

function stateWithQueue(kinds, status = {}) {
  return {
    attachments: { queued: kinds.map((kind, index) => ({ id: `${kind}-${index}`, kind })) },
    modelList: { data: [] },
    status,
    ui: {},
  };
}

function loadedStatus(capabilities, model = 'Omni') {
  return { model, local_runtime: { model: { id: model, loaded: true }, capabilities } };
}

const VISION_OK = { vision: { available: true, source: 'server_props' } };

test('audio clips block only on positive evidence that the model cannot listen', async (t) => {
  await t.test('server_props false blocks with the approved copy', () => {
    const state = stateWithQueue(['audio'], loadedStatus({ audio: { available: false, source: 'server_props' } }));
    const gate = evaluateComposerVisionGate({ state, runtimePreferences: {} });
    assert.equal(gate.blocked, true);
    assert.equal(gate.tone, 'warning');
    assert.equal(gate.notice, "Omni can't listen to audio. Switch to a model that can or remove the clip.");
    assert.equal(gate.sendReason, 'Remove the audio clip or choose a model that can listen to send.');
    assert.equal(gate.audio.supported, false);
  });

  await t.test('an absent audio entry is unknown and never blocks', () => {
    const state = stateWithQueue(['audio'], loadedStatus({ vision: { available: true, source: 'runtime' } }));
    const gate = evaluateComposerVisionGate({ state, runtimePreferences: {} });
    assert.equal(gate.blocked, false);
    assert.equal(gate.notice, '');
    assert.equal(gate.audio.supported, null);
  });

  await t.test('an unsupported source is not evidence of absence', () => {
    const state = stateWithQueue(['audio'], loadedStatus({ audio: { available: false, source: 'unsupported' } }));
    const gate = evaluateComposerVisionGate({ state, runtimePreferences: {} });
    assert.equal(gate.blocked, false);
    assert.equal(gate.audio.supported, null);
  });

  await t.test('available audio passes', () => {
    const state = stateWithQueue(['audio'], loadedStatus({ audio: { available: true, source: 'server_props' } }));
    const gate = evaluateComposerVisionGate({ state, runtimePreferences: {} });
    assert.equal(gate.blocked, false);
    assert.equal(gate.audio.supported, true);
    assert.equal(gate.audio.source, 'server_props');
  });

  await t.test('a pending preferred model uses the catalog row, and only an explicit false blocks', () => {
    const state = stateWithQueue(['audio'], { model: 'backend-default' });
    state.modelList.data = [{ id: 'pending-model', capabilities: { audio: false } }];
    const prefs = { preferredModel: 'pending-model' };
    assert.equal(evaluateComposerVisionGate({ state, runtimePreferences: prefs }).blocked, true);
    assert.deepEqual(resolveActiveModelAbility(state, prefs, 'audio'), { supported: false, source: 'catalog', modelLabel: 'pending-model' });
    state.modelList.data = [{ id: 'pending-model', capabilities: { thinking: true } }];
    assert.equal(evaluateComposerVisionGate({ state, runtimePreferences: prefs }).blocked, false);
    assert.equal(resolveActiveModelAbility(state, prefs, 'audio').supported, null);
    state.modelList.data = [{ id: 'pending-model', capabilities: { audio: true } }];
    assert.equal(resolveActiveModelAbility(state, prefs, 'audio').supported, true);
  });

  await t.test('a not-yet-loaded model with a status audio entry is unknown, and malformed input fails open', () => {
    const state = stateWithQueue(['audio'], {
      model: 'm',
      local_runtime: { model: { id: 'm', loaded: false }, capabilities: { audio: { available: false, source: 'server_props' } } },
    });
    assert.equal(evaluateComposerVisionGate({ state, runtimePreferences: {} }).blocked, false);
    assert.equal(resolveActiveModelAbility(null, null, 'audio').supported, null);
  });
});

test('video entries gate on vision stills, never on heuristics, and stay out of the image cap', async (t) => {
  await t.test('known no-vision blocks a video with the approved copy', () => {
    const state = stateWithQueue(['video'], loadedStatus({ vision: { available: false, source: 'server_props' } }));
    const gate = evaluateComposerVisionGate({ state, runtimePreferences: {} });
    assert.equal(gate.blocked, true);
    assert.equal(gate.tone, 'warning');
    assert.equal(gate.notice, "Omni can't see video stills. Switch to a vision model or remove the video.");
    assert.equal(gate.sendReason, 'Remove the video or choose a vision model to send.');
    assert.equal(gate.imageCount, 0);
  });

  await t.test('heuristic-false vision neither blocks a video nor warns', () => {
    const state = stateWithQueue(['video'], loadedStatus({ vision: { available: false, source: 'model_name' } }));
    const gate = evaluateComposerVisionGate({ state, runtimePreferences: {} });
    assert.equal(gate.blocked, false);
    assert.equal(gate.notice, '');
  });

  await t.test('unknown vision never blocks a video', () => {
    const gate = evaluateComposerVisionGate({ state: stateWithQueue(['video'], { model: 'Omni' }), runtimePreferences: {} });
    assert.equal(gate.blocked, false);
    assert.equal(gate.video.supported, null);
  });

  await t.test('a video is not a picture, but its stills take the room pictures would', () => {
    const status = { ...loadedStatus(VISION_OK), effective_context_length: 8000 };
    const alone = evaluateComposerVisionGate({ state: stateWithQueue(['image', 'image'], status), runtimePreferences: {} });
    assert.deepEqual([alone.blocked, alone.imageCount], [false, 2]);
    const both = evaluateComposerVisionGate({ state: stateWithQueue(['image', 'image', 'video'], status), runtimePreferences: {} });
    assert.deepEqual([both.blocked, both.imageCount], [true, 2]);
  });
});

test('gate order: image blocks win over audio and video blocks', () => {
  const status = loadedStatus({
    vision: { available: false, source: 'server_props' },
    audio: { available: false, source: 'server_props' },
  });
  const gate = evaluateComposerVisionGate({ state: stateWithQueue(['image', 'audio', 'video'], status), runtimePreferences: {} });
  assert.equal(gate.blocked, true);
  assert.equal(gate.notice, "Omni can't see images. Switch to a vision model or remove the image.");
  const audioFirst = evaluateComposerVisionGate({ state: stateWithQueue(['audio', 'video'], status), runtimePreferences: {} });
  assert.equal(audioFirst.notice, "Omni can't listen to audio or see video. Switch to a model that can, or remove them.", 'row 143 S4: both kinds blocked read as one sentence');
});

test('every gate result carries the audio and video ability shapes, including on the noGate and catch paths', () => {
  const unknown = { supported: null, source: 'unknown', modelLabel: 'The active model' };
  const empty = evaluateComposerVisionGate({ state: null });
  assert.deepEqual(empty.audio, unknown);
  assert.deepEqual(empty.video, unknown);
  const plain = evaluateComposerVisionGate({ state: stateWithImages(0, { model: 'Qwen' }) });
  assert.equal(plain.audio.supported, null);
  assert.equal(plain.video.supported, null);
  const thrown = evaluateComposerVisionGate({ state: {}, queued: [{ get kind() { throw new Error('boom'); } }] });
  assert.deepEqual(thrown.audio, unknown);
  assert.equal(thrown.blocked, false);
});

test('resolveActiveModelVideo ability reads its own status entry and catalog key', () => {
  const state = stateWithQueue([], loadedStatus({ video: { available: true, source: 'server_props' } }));
  assert.deepEqual(resolveActiveModelAbility(state, {}, 'video'), { supported: true, source: 'server_props', modelLabel: 'Omni' });
  assert.equal(resolveActiveModelAbility(state, {}, 'audio').supported, null);
  assert.equal(resolveActiveModelVision(state, {}).supported, null);
});

// Row 143 S4: the gate reports every blocked kind (for the tray), whichever notice wins.
const NO_VISION = { vision: { available: false, source: 'server_props' } };
const NO_AUDIO = { audio: { available: false, source: 'server_props' } };

test('row 143 S4: both audio and video blocked gives the combined notice and send reason', () => {
  const gate = evaluateComposerVisionGate({ state: stateWithQueue(['audio', 'video'], loadedStatus({ ...NO_VISION, ...NO_AUDIO })), runtimePreferences: {} });
  assert.equal(gate.blocked, true);
  assert.equal(gate.notice, "Omni can't listen to audio or see video. Switch to a model that can, or remove them.");
  assert.equal(gate.sendReason, 'Remove the audio and the video, or choose a model that can take them, to send.');
  assert.deepEqual(gate.blockedKinds, ['audio', 'video']);
  assert.equal(gate.blockedReasons.audio, "Omni can't listen to audio. Switch to a model that can or remove the clip.");
  assert.equal(gate.blockedReasons.video, "Omni can't see video stills. Switch to a vision model or remove the video.");
  const audioOnly = evaluateComposerVisionGate({ state: stateWithQueue(['audio', 'video'], loadedStatus({ ...NO_AUDIO, vision: { available: true, source: 'server_props' } })), runtimePreferences: {} });
  assert.equal(audioOnly.notice, "Omni can't listen to audio. Switch to a model that can or remove the clip.");
  assert.deepEqual(audioOnly.blockedKinds, ['audio']);
});

test('row 143 S4: blockedKinds follow the evidence, not the winning notice', async (t) => {
  await t.test('an image block wins the notice but audio and video are still listed, in order', () => {
    const gate = evaluateComposerVisionGate({ state: stateWithQueue(['video', 'audio', 'image'], loadedStatus({ ...NO_VISION, ...NO_AUDIO })), runtimePreferences: {} });
    assert.equal(gate.notice, "Omni can't see images. Switch to a vision model or remove the image.");
    assert.deepEqual(gate.blockedKinds, ['image', 'audio', 'video']);
    assert.equal(gate.blockedReasons.image, "Omni can't see images. Switch to a vision model or remove the image.");
  });

  await t.test('a heuristic vision source adds neither image nor video', () => {
    const state = stateWithQueue(['image', 'video'], loadedStatus({ vision: { available: false, source: 'model_name' } }));
    const gate = evaluateComposerVisionGate({ state, runtimePreferences: {} });
    assert.equal(gate.blocked, false);
    assert.deepEqual(gate.blockedKinds, []);
    assert.deepEqual(gate.blockedReasons, {});
  });

  await t.test('images there is no room for are not a blocked kind', () => {
    const state = stateWithQueue(['image', 'image'], { ...loadedStatus({ vision: { available: true, source: 'server_props' } }), effective_context_length: 2000 });
    const gate = evaluateComposerVisionGate({ state, runtimePreferences: {} });
    assert.equal(gate.blocked, true);
    assert.deepEqual(gate.blockedKinds, []);
  });

  await t.test('unknown evidence and the noGate and catch paths carry empty fields', () => {
    assert.deepEqual(evaluateComposerVisionGate({ state: stateWithQueue(['audio', 'video'], loadedStatus({})), runtimePreferences: {} }).blockedKinds, []);
    const empty = evaluateComposerVisionGate({ state: null });
    assert.deepEqual([empty.blockedKinds, empty.blockedReasons], [[], {}]);
    const thrown = evaluateComposerVisionGate({ state: {}, queued: [{ get kind() { throw new Error('boom'); } }] });
    assert.deepEqual([thrown.blockedKinds, thrown.blockedReasons], [[], {}]);
  });
});

test('row 143 S4: syncComposerVisionGate stores the block for the tray and writes only on a change', () => {
  const state = stateWithQueue(['audio'], loadedStatus(NO_AUDIO));
  let writes = 0;
  let held = null;
  Object.defineProperty(state.ui, 'composerMediaBlock', { get: () => held, set: (value) => { writes += 1; held = value; }, enumerable: true });
  syncComposerVisionGate({ state });
  assert.deepEqual(state.ui.composerMediaBlock, { kinds: ['audio'], reasons: { audio: "Omni can't listen to audio. Switch to a model that can or remove the clip." } });
  assert.equal(writes, 1);
  syncComposerVisionGate({ state });
  syncComposerVisionGate({ state });
  assert.equal(writes, 1, 'an unchanged frame writes nothing');
  state.status = loadedStatus({ audio: { available: true, source: 'server_props' } });
  syncComposerVisionGate({ state });
  assert.equal(state.ui.composerMediaBlock, null);
  assert.equal(writes, 2);
  syncComposerVisionGate({ state });
  assert.equal(writes, 2);
  assert.doesNotThrow(() => syncComposerVisionGate({ state: { ...state, ui: undefined } }), 'no ui object: nothing stored');
});
