(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererComposerVisionGate = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  // Must equal sidecar/ai/engines/vision_input.py MAX_VISION_ATTACHMENTS (tests/attachment-image-cap-parity.test.js pins it).
  const MAX_IMAGE_ATTACHMENTS = 4;
  const HEURISTIC_VISION_SOURCES = new Set(['model_name', 'name_heuristic', 'heuristic', 'catalog_absent']);
  function unknownVision(modelLabel = jt('composer.visionGate.activeModel', 'The active model')) {
    return { supported: null, source: 'unknown', modelLabel };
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

  // Images first: the cap, then known-no-vision (blocks) and heuristic-no-vision (warns).
  function evaluateImageGate(base, maxImages) {
    const { imageCount, vision } = base;
    if (imageCount > maxImages) {
      const excess = imageCount - maxImages;
      return blockedGate(
        jt('composer.visionGate.tooManyImages', 'Up to {max} images per message. Remove {excess} to send.', { max: maxImages, excess }),
        jtn('composer.visionGate.removeImagesToSend', excess, { count: excess }, 'Remove {count} image to send.', 'Remove {count} images to send.'),
        base,
      );
    }
    if (imageCount === 0 || !visionKnownNo(vision)) return null;
    return blockedGate(
      cannotSeeImagesText(vision),
      jt('composer.visionGate.removeOrChooseVisionModel', 'Remove the image or choose a vision model to send.'),
      base,
    );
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
  // An image over the cap is not here (it keeps its over-limit mark).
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
    maxImages = MAX_IMAGE_ATTACHMENTS,
    queued = state?.attachments?.queued,
  } = {}) {
    try {
      const vision = resolveActiveModelVision(state, runtimePreferences);
      const audio = resolveActiveModelAbility(state, runtimePreferences, 'audio');
      const video = resolveActiveModelAbility(state, runtimePreferences, 'video');
      const imageCount = countKind(queued, 'image');
      const audioCount = countKind(queued, 'audio');
      const videoCount = countKind(queued, 'video');
      const base = { ...noGate(vision, imageCount, audio, video), ...blockedMedia({ vision, audio }, { image: imageCount, audio: audioCount, video: videoCount }) };
      const blockedImages = evaluateImageGate(base, maxImages);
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
  } = {}) {
    const gate = evaluateComposerVisionGate({ state, runtimePreferences });
    storeMediaBlock(state, gate);
    if (gate.blocked && sendButton) sendButton.disabled = true;
    if (gate.blocked && sendButton) sendButton.title = gate.sendReason;
    if (!gate.blocked && sendButton) sendButton.removeAttribute?.('title');
    if (typeof syncDisabledReason === 'function') {
      syncDisabledReason(sendButton, reasonNode, gate.sendReason);
    }
    const noticeOwner = String(state?.ui?.composerStatusNoticeOwner || '').trim();
    if (gate.notice && (!noticeOwner || noticeOwner === 'attachments.vision')) {
      if (typeof setComposerStatusNotice === 'function') {
        setComposerStatusNotice(gate.notice, { owner: 'attachments.vision', tone: gate.tone, at: 0 });
      }
    } else if (!gate.notice && typeof clearComposerStatusNotice === 'function') {
      clearComposerStatusNotice({ owner: 'attachments.vision' });
    }
    return gate;
  }

  return {
    MAX_IMAGE_ATTACHMENTS,
    HEURISTIC_VISION_SOURCES,
    resolveActiveModelVision,
    resolveActiveModelAbility,
    evaluateComposerVisionGate,
    syncComposerVisionGate,
  };
});
