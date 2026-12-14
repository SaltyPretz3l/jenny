/* renderer/features/renderer-artifacts-surface-controller-images.js - the image artifacts' loaded
 * data URLs, in-flight and failed sets, preview URL resolution and the generated-image read.
 * Split out of renderer-artifacts-surface-controller.js (row 236 W3.4); that controller wires it.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererArtifactsSurfaceControllerImages = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function createArtifactImageStore(env) {
    const {
      state,
      artifactOperationTarget,
      isImageArtifact,
      renderArtifactsPanel,
      renderArtifactReviewPanel,
      formatError,
    } = env;
    const failedImageArtifactKeys = new Set();
    const loadedImageArtifactDataUrls = new Map();
    const loadingImageArtifactDataKeys = new Set();
    const MAX_IMAGE_ARTIFACT_DATA_URL_ENTRIES = 8;
    const MAX_IMAGE_ARTIFACT_DATA_URL_CHARS = 32 * 1024 * 1024;

    function isLocalArtifactAssetPath(raw) {
      const normalized = String(raw || '').trim();
      if (!normalized) return false;
      if (/^\\\\/.test(normalized)) return false;
      if (/^\/\//.test(normalized)) return false;
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalized) && !/^[a-zA-Z]:[\\/]/.test(normalized)) {
        return false;
      }
      if (/^[a-zA-Z]:[\\/]/.test(normalized)) return true;
      if (/^\//.test(normalized)) return true;
      return false;
    }
    function toFileAssetUrl(assetPath) {
      const normalized = String(assetPath || '').trim();
      if (!normalized) return '';
      if (!isLocalArtifactAssetPath(normalized)) return '';
      const absolutePath = normalized.replace(/\\/g, '/').replace(/^([^/])/, '/$1');
      const encodedPath = encodeURI(absolutePath)
        .replace(/#/g, '%23')
        .replace(/\?/g, '%3F')
        .replace(/'/g, '%27')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29');
      return `file://${encodedPath}`;
    }
    function imageArtifactDataKey(artifact) {
      const sessionId = String(artifact?.sessionId || '').trim();
      const artifactId = String(artifact?.image?.artifactId || artifact?.id || '').trim();
      return sessionId && artifactId ? `${sessionId}:${artifactId}` : '';
    }
    function imageArtifactFailureKey(sessionId, artifactId) {
      const session = String(sessionId || '').trim();
      const artifact = String(artifactId || '').trim();
      return session && artifact ? `${session}:${artifact}` : '';
    }
    function isGeneratedImageArtifactReadRequired(artifact) {
      return isImageArtifact(artifact)
        && String(artifact?.sourceKind || '').trim() === 'generated_artifact'
        && (
          artifact?.image?.requiresArtifactRead === true
          || (
            !String(artifact?.image?.assetPath || '').trim()
            && String(artifact?.status || '').trim().toLowerCase() === 'available'
          )
        );
    }
    function resolveImagePreviewUrl(artifact) {
      const assetPath = String(artifact?.image?.assetPath || '').trim();
      if (assetPath) return toFileAssetUrl(assetPath);
      const dataKey = imageArtifactDataKey(artifact);
      const dataUrl = dataKey ? loadedImageArtifactDataUrls.get(dataKey) || '' : '';
      // Re-insert on read, so eviction drops the least recently shown image.
      if (dataUrl) { loadedImageArtifactDataUrls.delete(dataKey); loadedImageArtifactDataUrls.set(dataKey, dataUrl); }
      return dataUrl;
    }
    // keepLoaded: an artifact id's image bytes never change, so a session refresh keeps the
    // loaded and in-flight images (no reload flash, no duplicate read) and only retries failures.
    function clearImageArtifactDataForSession(sessionId, { keepLoaded = false } = {}) {
      const key = String(sessionId || '').trim();
      if (!key) return;
      if (!keepLoaded) {
        for (const dataKey of [...loadedImageArtifactDataUrls.keys()]) if (dataKey.startsWith(`${key}:`)) loadedImageArtifactDataUrls.delete(dataKey);
        for (const dataKey of [...loadingImageArtifactDataKeys]) if (dataKey.startsWith(`${key}:`)) loadingImageArtifactDataKeys.delete(dataKey);
      }
      for (const failureKey of [...failedImageArtifactKeys]) if (failureKey.startsWith(`${key}:`)) failedImageArtifactKeys.delete(failureKey);
    }
    function pruneLoadedImageArtifactDataUrls() {
      let totalChars = 0;
      for (const value of loadedImageArtifactDataUrls.values()) totalChars += String(value || '').length;
      while (
        loadedImageArtifactDataUrls.size > MAX_IMAGE_ARTIFACT_DATA_URL_ENTRIES
        || totalChars > MAX_IMAGE_ARTIFACT_DATA_URL_CHARS
      ) {
        const oldest = loadedImageArtifactDataUrls.entries().next();
        if (oldest.done) break;
        const [key, value] = oldest.value;
        loadedImageArtifactDataUrls.delete(key);
        totalChars -= String(value || '').length;
      }
    }

    const isLive = (token) => artifactOperationTarget.isCurrent(token) || artifactOperationTarget.matchesSelection(token);
    async function loadGeneratedImageArtifactAsset(artifact) {
      if (!isGeneratedImageArtifactReadRequired(artifact)) return;
      const dataKey = imageArtifactDataKey(artifact);
      const failureKey = imageArtifactFailureKey(artifact?.sessionId, artifact?.id);
      if (
        !dataKey
        || loadedImageArtifactDataUrls.has(dataKey)
        || loadingImageArtifactDataKeys.has(dataKey)
        || failedImageArtifactKeys.has(failureKey)
      ) return;
      const token = artifactOperationTarget.capture(artifact.sessionId, artifact.id);
      loadingImageArtifactDataKeys.add(dataKey);
      state.artifacts.loading = true;
      state.artifacts.lastError = '';
      renderArtifactsPanel();
      renderArtifactReviewPanel();
      try {
        const artifactId = String(artifact?.image?.artifactId || artifact?.id || '').trim();
        const payload = await window.jennyShell.artifacts.read(artifact.sessionId, artifactId);
        // Both are false for a disposed target. A re-selection of this same
        // image bumps the generation, but this read is still what it shows.
        if (!isLive(token)) return;
        const dataUrl = String(payload?.asset_data_url || payload?.assetDataUrl || '').trim();
        if (/^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/u.test(dataUrl)) {
          loadedImageArtifactDataUrls.set(dataKey, dataUrl);
          pruneLoadedImageArtifactDataUrls();
          failedImageArtifactKeys.delete(failureKey);
        } else {
          failedImageArtifactKeys.add(failureKey);
        }
      } catch (error) {
        if (!isLive(token)) return;
        failedImageArtifactKeys.add(failureKey);
        state.artifacts.lastError = formatError(error, jt('artifacts.errors.imageLoadFailed', 'Image artifact load failed.'));
      } finally {
        loadingImageArtifactDataKeys.delete(dataKey);
        if (isLive(token)) {
          state.artifacts.loading = false;
          renderArtifactsPanel();
          renderArtifactReviewPanel();
        }
      }
    }
    function handleImagePreviewError(event) {
      const preview = event?.target;
      if (!preview || !preview.classList?.contains('artifact-preview-image')) return;
      // The image that failed owns the key, whatever is selected by now.
      const [sessionId, ...artifactId] = String(preview.closest?.('[data-artifact-key]')?.dataset.artifactKey || '').split(':');
      const failureKey = imageArtifactFailureKey(sessionId, artifactId.join(':'));
      if (failureKey) failedImageArtifactKeys.add(failureKey);
      renderArtifactsPanel();
      renderArtifactReviewPanel();
    }

    function resetImageArtifactState() {
      failedImageArtifactKeys.clear();
      loadedImageArtifactDataUrls.clear();
      loadingImageArtifactDataKeys.clear();
    }

    function pruneImageArtifactDataForSessions(validSessionIds) {
      const allowed = validSessionIds instanceof Set
        ? validSessionIds
        : new Set((Array.isArray(validSessionIds) ? validSessionIds : []).map((entry) => String(entry || '').trim()).filter(Boolean));
      for (const dataKey of [...loadedImageArtifactDataUrls.keys()]) {
        const sessionId = dataKey.split(':')[0] || '';
        if (!allowed.has(sessionId)) loadedImageArtifactDataUrls.delete(dataKey);
      }
      for (const dataKey of [...loadingImageArtifactDataKeys]) {
        const sessionId = dataKey.split(':')[0] || '';
        if (!allowed.has(sessionId)) loadingImageArtifactDataKeys.delete(dataKey);
      }
      for (const failureKey of [...failedImageArtifactKeys]) {
        const sessionId = failureKey.split(':')[0] || '';
        if (!allowed.has(sessionId)) failedImageArtifactKeys.delete(failureKey);
      }
    }
    // Reads for the renderer deps and the selection reset.
    const isImageArtifactLoading = (artifact) => loadingImageArtifactDataKeys.has(imageArtifactDataKey(artifact));
    const hasImageArtifactLoadFailed = (artifact) => failedImageArtifactKeys.has(imageArtifactFailureKey(artifact?.sessionId, artifact?.id));
    const forgetImageArtifactFailure = (sessionId, artifactId) => failedImageArtifactKeys.delete(imageArtifactFailureKey(sessionId, artifactId));

    return {
      toFileAssetUrl,
      isGeneratedImageArtifactReadRequired,
      resolveImagePreviewUrl,
      clearImageArtifactDataForSession,
      loadGeneratedImageArtifactAsset,
      handleImagePreviewError,
      resetImageArtifactState,
      pruneImageArtifactDataForSessions,
      isImageArtifactLoading,
      hasImageArtifactLoadFailed,
      forgetImageArtifactFailure,
    };
  }

  return { createArtifactImageStore };
});
