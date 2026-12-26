/* renderer/chat/renderer-composer-vision-gate.js
 * Whether this message's attachments can be sent to the chat's model: can it see or hear them, and has it room for the
 * pictures. There is no fixed picture number (row 275): a send is stopped only when it would really fail, by tokens (the
 * next-send estimate the context meter shows) or by the 20 MB a request carries. The tray (renderer-sidebar-utils.js) reads the same.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-context-usage-model'), require('./renderer-context-preview'));
    return;
  }
  root.rendererComposerVisionGate = factory(root.rendererContextUsageModel, root.rendererContextPreview);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (usage, preview) {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  // Must equal sidecar/ai/engines/vision_input.py MAX_VISION_ATTACHMENTS (tests/attachment-image-cap-parity.test.js pins it).
  const MAX_IMAGE_ATTACHMENTS = 20;
  const GATE_OWNER = 'attachments.vision';
  const HEURISTIC_VISION_SOURCES = new Set(['model_name', 'name_heuristic', 'heuristic', 'catalog_absent']);
  function unknownVision(modelLabel = jt('composer.visionGate.activeModel', 'The active model')) {
    return { supported: null, source: 'unknown', modelLabel };
  }

  // Must equal sidecar/ai/engines/vision_input.py MAX_VISION_AGGREGATE_BYTES (tests/attachment-image-cap-parity.test.js).
  const MAX_TOTAL_BYTES = 20_000_000;
  // Kept free: a reply, and of an old chat's messages what remains after they are compacted to make room.
  const REPLY_SHARE = 0.1;
  const MIN_REPLY_TOKENS = 1024;
  const KEPT_MESSAGES_SHARE = 0.2;
  const SMALLER_EDGES = Object.freeze([1536, 1024, 512]);

  const isPicture = (entry) => String(entry?.kind || '').trim() === 'image';
  const longestEdge = (entry) => Math.max(Number(entry?.width) || 0, Number(entry?.height) || 0);

  // The model this chat will send to: the one given, else the chat's own pick.
  const pickedModel = (state, sessionId, given) => String(given || (Array.isArray(state?.sessions) ? state.sessions : []).find((entry) => entry?.id === sessionId)?.preferred_model || '').trim();

  // { room, capacity, imageLimit }: tokens left for pictures, the model's window and the most one picture takes; null for what is not known. What is known is the
  // loaded model's: a chat that picked another one has no number until that one is loaded.
  function roomFor(state, sessionId, others, picked) {
    const loaded = String(state?.status?.model || '').trim();
    if (picked && loaded && picked !== loaded) return { room: null, capacity: null, imageLimit: null };
    const data = preview.latest(sessionId)?.data;
    const read = data ? preview.project(data) : null;
    const current = read && !(read.model && loaded && read.model !== loaded);
    const known = current ? read : { used: null, capacity: null, detail: null };
    const imageLimit = current ? data.image_token_limit : null;
    const capacity = known.capacity || usage.normalizePositiveInteger(state?.status?.effective_context_length) || null;
    if (!capacity) return { room: null, capacity: null, imageLimit };
    const messages = known.detail?.categories.find((entry) => entry.key === 'messages')?.tokens || 0;
    const fixed = Math.max((known.used || 0) - messages, 0) + Math.min(messages, capacity * KEPT_MESSAGES_SHARE);
    const reply = Math.max(MIN_REPLY_TOKENS, capacity * REPLY_SHARE);
    return { room: Math.max(Math.floor(capacity - fixed - reply - usage.estimateAttachmentTokens(others)), 0), capacity, imageLimit };
  }

  // The picture as it would be at `edge` pixels on its longest side.
  function scaled(entry, edge) {
    const longest = longestEdge(entry);
    if (!longest || longest <= edge) return entry;
    const ratio = edge / longest;
    return { ...entry, width: Math.round(entry.width * ratio), height: Math.round(entry.height * ratio), sizeBytes: Math.round((Number(entry.sizeBytes) || 0) * ratio * ratio) };
  }

  // The first pictures, in order, that fit both limits.
  function countFitting(pictures, room, imageLimit) {
    let tokens = 0;
    let bytes = 0;
    for (let index = 0; index < pictures.length; index += 1) {
      tokens += usage.estimateImageTokens(pictures[index], imageLimit);
      bytes += Number(pictures[index].sizeBytes) || 0;
      if (bytes > MAX_TOTAL_BYTES) return { fits: index, reason: 'size' };
      if (room !== null && tokens > room) return { fits: index, reason: 'room' };
    }
    return { fits: pictures.length, reason: '' };
  }

  // The largest size that makes every picture fit, else the smallest one when it helps at all, else 0.
  function smallerEdge(pictures, room, fits, imageLimit) {
    if (fits === pictures.length) return 0;
    const at = (edge) => countFitting(pictures.map((entry) => scaled(entry, edge)), room, imageLimit).fits;
    const all = SMALLER_EDGES.find((edge) => at(edge) === pictures.length);
    if (all) return all;
    const last = SMALLER_EDGES[SMALLER_EDGES.length - 1];
    return at(last) > fits ? last : 0;
  }

  // null without pictures.
  function measure({ state, sessionId = state?.currentSessionId, queued, preferredModel } = {}) {
    const list = Array.isArray(queued) ? queued : [];
    const pictures = list.filter(isPicture);
    if (!pictures.length) return null;
    const { room, capacity, imageLimit } = roomFor(state, sessionId, list.filter((entry) => !isPicture(entry)), pickedModel(state, sessionId, preferredModel));
    const { fits, reason } = countFitting(pictures, room, imageLimit);
    return { count: pictures.length, fits, over: pictures.length - fits, reason, room, capacity,
      tokens: pictures.reduce((sum, entry) => sum + usage.estimateImageTokens(entry, imageLimit), 0), smallerEdge: smallerEdge(pictures, room, fits, imageLimit) };
  }

  // "4.8k of 32k tokens"; without a window, "4.8k tokens".
  function costText(fit) {
    const tokens = preview.formatTokens(fit.tokens);
    return fit.capacity
      ? jtn('composer.pictures.cost', fit.count, { count: fit.count, tokens, capacity: preview.formatTokens(fit.capacity) }, '{count} picture · about {tokens} of {capacity} tokens', '{count} pictures · about {tokens} of {capacity} tokens')
      : jtn('composer.pictures.costNoWindow', fit.count, { count: fit.count, tokens }, '{count} picture · about {tokens} tokens', '{count} pictures · about {tokens} tokens');
  }

  const fitText = (fit) => jt('composer.pictures.fit', '{fits} of {count} fit.', { fits: fit.fits, count: fit.count });
  const whyText = (fit, model) => (fit.reason === 'size'
    ? jt('composer.pictures.overSize', 'Together they are over the 20 MB one message can carry.')
    : jt('composer.pictures.overRoom', '{model} has room for about {room} tokens here.', { model, room: preview.formatTokens(fit.room) }));

  // A pasted picture arrives as "image.png" from every program: "Picture N.png" instead, N past any in the names given.
  function pastedName(names, extension) {
    const template = jt('attachments.pastedPictureName', 'Picture {number}');
    const [before, after] = template.split('{number}');
    const highest = names.reduce((most, name) => {
      const stem = String(name || '').replace(/\.[A-Za-z0-9]{1,5}$/, '');
      const number = stem.startsWith(before) && stem.endsWith(after || '') ? stem.slice(before.length, stem.length - (after || '').length) : '';
      return /^\d{1,6}$/.test(number) ? Math.max(most, Number(number)) : most;
    }, 0);
    return `${before}${highest + 1}${after || ''}.${extension}`;
  }

  function findCatalogEntry(state, id) {
    const entries = Array.isArray(state?.modelList?.data) ? state.modelList.data : [];
    const entryId = (entry) => String(entry?.id || entry?.name || entry?.model || '');
    return entries.find((entry) => entryId(entry) === id)
      || entries.find((entry) => entryId(entry).toLowerCase() === id.toLowerCase());
  }

  // Status evidence for one ability. Vision keeps every reported source; audio
  // and video have no heuristic, so only a server answer (true, or false from
  // server_props) is evidence and anything else (e.g. "unsupported") is unknown.
  function statusAbility(entry, ability, modelLabel) {
    if (!entry || typeof entry !== 'object' || typeof entry.available !== 'boolean') return null;
    const source = String(entry.source || '').trim().toLowerCase();
    if (ability !== 'vision' && !entry.available && source !== 'server_props') return unknownVision(modelLabel);
    return { supported: entry.available, source: source || 'status', modelLabel };
  }

  // A pending model (nothing loaded yet): only the catalog's explicit "no" is known.
  function pendingAbility(state, preferred, backendModel, ability, modelLabel) {
    const pending = preferred || backendModel;
    return pending && findCatalogEntry(state, pending)?.capabilities?.[ability] === false
      ? { supported: false, source: 'catalog', modelLabel }
      : unknownVision(modelLabel);
  }

  function loadedAbility(state, ability, modelLabel) {
    const fromStatus = statusAbility(state?.status?.local_runtime?.capabilities?.[ability], ability, modelLabel);
    if (fromStatus) return fromStatus;
    const legacy = ability === 'vision' ? state?.status?.active_model_capabilities?.vision : undefined;
    return typeof legacy === 'boolean'
      ? { supported: legacy, source: 'status', modelLabel }
      : unknownVision(modelLabel);
  }

  function catalogAbility(state, preferred, ability, modelLabel) {
    const catalogEntry = findCatalogEntry(state, preferred);
    if (typeof catalogEntry?.capabilities?.[ability] === 'boolean') {
      return { supported: catalogEntry.capabilities[ability], source: 'catalog', modelLabel };
    }
    // Catalog rows only stamp vision when a probe/family/name matched (see
    // sidecar catalog.py _entry_supports_vision); a row with capabilities but
    // no vision flag is a soft "probably not" — warn, never block. Audio and
    // video have no such heuristic: an absent key is unknown.
    if (ability === 'vision' && catalogEntry?.capabilities && typeof catalogEntry.capabilities === 'object') {
      return { supported: false, source: 'catalog_absent', modelLabel };
    }
    return unknownVision(modelLabel);
  }

  // ability: 'vision' | 'audio' | 'video'. Returns { supported: true|false|null, source, modelLabel }.
  function resolveActiveModelAbility(state, runtimePreferences, ability) {
    try {
      const preferred = String(runtimePreferences?.preferredModel || '').trim();
      const backendModel = String(state?.status?.model || '').trim();
      const modelLabel = preferred || backendModel || jt('composer.visionGate.activeModel', 'The active model');
      if (preferred === '' || preferred === backendModel) {
        // No model resolved or loaded yet: the send itself triggers the lazy
        // load, so there is nothing to judge — fail open (sidecar stays the authority).
        // Only the catalog's explicit "no" is known before the load;
        // without it the image was sent and refused after the fact (gate
        // 2026-10-14 F10).
        if (!backendModel || state?.status?.local_runtime?.model?.loaded === false) {
          return pendingAbility(state, preferred, backendModel, ability, modelLabel);
        }
        return loadedAbility(state, ability, modelLabel);
      }
      return catalogAbility(state, preferred, ability, modelLabel);
    } catch (_error) {
      return unknownVision();
    }
  }

  function resolveActiveModelVision(state, runtimePreferences) {
    return resolveActiveModelAbility(state, runtimePreferences, 'vision');
  }

  function noGate(vision = unknownVision(), imageCount = 0, audio = unknownVision(), video = unknownVision()) {
    return { blocked: false, notice: '', tone: '', sendReason: '', imageCount, vision, audio, video, blockedKinds: [], blockedReasons: {} };
  }

  function countKind(queued, kind) {
    return (Array.isArray(queued) ? queued : []).filter((entry) => String(entry?.kind || '').trim() === kind).length;
  }

  function blockedGate(notice, sendReason, base) {
    return { ...base, blocked: true, notice, tone: 'warning', sendReason };
  }

  // Images first: known-no-vision (blocks), then the room for them. Heuristic-no-vision only warns.
  function evaluateImageGate(base, fit) {
    const { imageCount, vision } = base;
    if (imageCount === 0) return null;
    if (visionKnownNo(vision)) {
      return blockedGate(
        cannotSeeImagesText(vision),
        jt('composer.visionGate.removeOrChooseVisionModel', 'Remove the image or choose a vision model to send.'),
        base,
      );
    }
    if (!fit?.over) return null;
    // The tray under the message box says this with its two buttons, so the status line stays quiet (inTray).
    return { ...blockedGate(
      `${fitText(fit)} ${whyText(fit, vision.modelLabel)}`,
      jtn('composer.visionGate.removeImagesToSend', fit.over, { count: fit.over }, 'Remove {count} image to send.', 'Remove {count} images to send.'),
      base,
    ), inTray: true };
  }

  const visionKnownNo = (vision) => vision.supported === false && !HEURISTIC_VISION_SOURCES.has(vision.source);

  function cannotSeeImagesText(vision) {
    return jt('composer.visionGate.cannotSeeImages', "{model} can't see images. Switch to a vision model or remove the image.", { model: vision.modelLabel });
  }

  function cannotHearText(audio) {
    return jt('composer.mediaGate.cannotHear', "{model} can't listen to audio. Switch to a model that can or remove the clip.", { model: audio.modelLabel });
  }

  function cannotSeeVideoText(vision) {
    return jt('composer.mediaGate.cannotSeeVideo', "{model} can't see video stills. Switch to a vision model or remove the video.", { model: vision.modelLabel });
  }

  // Row 143 S4: every queued kind the model is known not to take, whichever notice wins.
  // An image there is no room for is not here (it keeps its own mark).
  function blockedMedia(base, counts) {
    const { vision, audio } = base;
    const blockedKinds = [];
    const blockedReasons = {};
    if (counts.image > 0 && visionKnownNo(vision)) {
      blockedKinds.push('image');
      blockedReasons.image = cannotSeeImagesText(vision);
    }
    if (counts.audio > 0 && audio.supported === false) {
      blockedKinds.push('audio');
      blockedReasons.audio = cannotHearText(audio);
    }
    if (counts.video > 0 && visionKnownNo(vision)) {
      blockedKinds.push('video');
      blockedReasons.video = cannotSeeVideoText(vision);
    }
    return { blockedKinds, blockedReasons };
  }

  // Audio and video block only on positive evidence; unknown and heuristic never block.
  function evaluateMediaGate(base) {
    const { audio, vision } = base;
    const noHear = base.blockedKinds.includes('audio');
    const noSee = base.blockedKinds.includes('video');
    if (noHear && noSee) {
      return blockedGate(
        jt('composer.mediaGate.cannotHearOrSee', "{model} can't listen to audio or see video. Switch to a model that can, or remove them.", { model: audio.modelLabel }),
        jt('composer.mediaGate.removeAudioAndVideoToSend', 'Remove the audio and the video, or choose a model that can take them, to send.'),
        base,
      );
    }
    if (noHear) {
      return blockedGate(
        cannotHearText(audio),
        jt('composer.mediaGate.removeAudioToSend', 'Remove the audio clip or choose a model that can listen to send.'),
        base,
      );
    }
    if (noSee) {
      return blockedGate(
        cannotSeeVideoText(vision),
        jt('composer.mediaGate.removeVideoToSend', 'Remove the video or choose a vision model to send.'),
        base,
      );
    }
    return null;
  }

  // `queued` (split view W2-2b): the queue being sent (a pane's own); default the live one.
  // A video needs vision (stills); its own native `video` ability is resolved for later slices and does not gate yet.
  function evaluateComposerVisionGate({
    state,
    runtimePreferences,
    queued = state?.attachments?.queued,
    sessionId = state?.currentSessionId,
  } = {}) {
    try {
      const vision = resolveActiveModelVision(state, runtimePreferences);
      const audio = resolveActiveModelAbility(state, runtimePreferences, 'audio');
      const video = resolveActiveModelAbility(state, runtimePreferences, 'video');
      const imageCount = countKind(queued, 'image');
      const audioCount = countKind(queued, 'audio');
      const videoCount = countKind(queued, 'video');
      const base = { ...noGate(vision, imageCount, audio, video), ...blockedMedia({ vision, audio }, { image: imageCount, audio: audioCount, video: videoCount }) };
      const blockedImages = evaluateImageGate(base, measure({ state, sessionId, queued, preferredModel: runtimePreferences?.preferredModel }));
      if (blockedImages) return blockedImages;
      const blockedByMedia = evaluateMediaGate(base);
      if (blockedByMedia) return blockedByMedia;
      if (imageCount > 0 && vision.supported === false) {
        return {
          ...base,
          notice: jt('composer.visionGate.mayNotSupportImages', '{model} may not support images. If the reply fails, switch to a vision model.', { model: vision.modelLabel }),
          tone: 'warning',
        };
      }
      return base;
    } catch (_error) {
      return noGate();
    }
  }

  function sameMediaBlock(a, b) {
    if (!a || !b) return !a && !b;
    return a.kinds.length === b.kinds.length
      && a.kinds.every((kind, index) => kind === b.kinds[index] && a.reasons[kind] === b.reasons[kind]);
  }

  // Row 143 S4: the tray greys the blocked kinds; a write only when the block changed.
  function storeMediaBlock(state, gate) {
    if (!state?.ui || typeof state.ui !== 'object') return;
    const next = gate.blockedKinds.length ? { kinds: [...gate.blockedKinds], reasons: { ...gate.blockedReasons } } : null;
    if (!sameMediaBlock(state.ui.composerMediaBlock, next)) state.ui.composerMediaBlock = next;
  }

  function syncComposerVisionGate({
    state,
    runtimePreferences,
    sendButton,
    reasonNode,
    syncDisabledReason,
    setComposerStatusNotice,
    clearComposerStatusNotice,
    sessionId,
  } = {}) {
    const gate = evaluateComposerVisionGate({ state, runtimePreferences, sessionId });
    storeMediaBlock(state, gate);
    if (gate.blocked && sendButton) sendButton.disabled = true;
    if (gate.blocked && sendButton) sendButton.title = gate.sendReason;
    if (!gate.blocked && sendButton) sendButton.removeAttribute?.('title');
    if (typeof syncDisabledReason === 'function') {
      syncDisabledReason(sendButton, reasonNode, gate.sendReason);
    }
    syncGateNotice({ state, gate, sessionId, setComposerStatusNotice, clearComposerStatusNotice });
    return gate;
  }

  // The one notice slot, for the gate's line. `paneSessionId` names a second pane's chat: its line is keyed to it, and
  // neither pane replaces or takes down the line the other one put up (JB-509).
  function syncGateNotice({ state, gate, sessionId = '', paneSessionId = '', setComposerStatusNotice, clearComposerStatusNotice }) {
    const ui = state?.ui || {};
    const owner = String(ui.composerStatusNoticeOwner || '').trim();
    const shownFor = String(ui.composerStatusNoticeSessionId || '').trim();
    const visible = globalThis.rendererPaneVisibilityUtils?.isSessionVisibleInAnyPane;
    const otherPanes = owner === GATE_OWNER && (shownFor
      ? shownFor !== (paneSessionId || sessionId) && visible?.(state, shownFor) === true
      : Boolean(paneSessionId));
    if (otherPanes) return;
    const notice = gate.inTray ? '' : gate.notice;
    if (!notice) {
      if (!paneSessionId || owner === GATE_OWNER) clearComposerStatusNotice?.({ owner: GATE_OWNER });
      return;
    }
    if (owner && owner !== GATE_OWNER) return;
    // A keyed write repaints its pane, which comes back here: the same line is not written twice.
    if (paneSessionId && shownFor === paneSessionId && ui.composerStatusNotice === notice) return;
    setComposerStatusNotice?.(notice, { owner: GATE_OWNER, tone: gate.tone, at: 0, ...(paneSessionId ? { sessionId: paneSessionId } : {}) });
  }

  return {
    MAX_IMAGE_ATTACHMENTS,
    MAX_TOTAL_BYTES,
    HEURISTIC_VISION_SOURCES,
    resolveActiveModelVision,
    resolveActiveModelAbility,
    evaluateComposerVisionGate,
    syncComposerVisionGate,
    syncGateNotice,
    measure,
    costText,
    fitText,
    whyText,
    pastedName,
  };
});
