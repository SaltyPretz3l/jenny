'use strict';

const fs = require('fs');

const { createRejectedEntry } = require('../attachment-service');
const { t } = require('../i18n-main');
const { imageMimeTypeFromBytes } = require('../attachment-asset-store');
const { smallerPicture } = require('../attachment-picture-resize');
const { isSafeToDecode } = require('../image-pixel-guard');
const { MEDIA_AUDIO_EXTENSIONS, MEDIA_VIDEO_EXTENSIONS, prepareMixedEntries } = require('../attachment-media-intake');
const { ensureSessionAttachmentAuthority } = require('../projects/session-attachment-authority');

function createAttachmentIpcHandlers({ backendService, shellConfigService, dialog, getMainWindow,
  prepareAttachmentEntries, attachmentAssetStore, processRef, isChildPath, log,
  isMediaAttachmentsEnabled = () => false, getMediaWorker = null }) {
  // Row 143: with the flag on and a worker available, audio and video paths take the
  // async decode intake; otherwise everything goes to the sync path, which rejects both.
  const mediaEnabled = () => typeof getMediaWorker === 'function' && isMediaAttachmentsEnabled() === true;
  async function prepareEntries(paths, options) {
    if (!mediaEnabled()) return prepareAttachmentEntries(paths, options);
    return prepareMixedEntries(paths, {
      prepareSync: (rest) => prepareAttachmentEntries(rest, options),
      getMediaWorker, assetStore: attachmentAssetStore, log,
    });
  }
  function captureImport(scope) {
    const owner = backendService?.projectAuthority ? ensureSessionAttachmentAuthority(backendService) : null;
    return { owner, token: owner?.captureImportScope(scope?.session_id || '') };
  }
  function publishImport(captured, result) {
    const images = (result?.accepted || []).filter(entry => ['image', 'audio', 'video'].includes(entry.kind));
    try {
      if (images.length && backendService?.projectAuthority && !captured.owner) {
        throw new Error(t('main.attachments.assetUnavailable', 'attachment asset is unavailable'));
      }
      captured.owner?.registerImportedAssets(captured.token, result.accepted);
      return result;
    } catch (error) {
      // Only this operation's freshly imported assets are eligible for cleanup.
      attachmentAssetStore?.deleteAssets(images.map(entry => entry.assetPath));
      throw error;
    }
  }
  // The real path of a queued picture this chat imported, else a refusal.
  function ownPicturePath(captured, request) {
    const picture = { id: String(request?.id || ''), kind: 'image', assetPath: String(request?.assetPath || '') };
    const assetPath = attachmentAssetStore?.resolveManagedAssetRealPath(picture.assetPath, { kind: 'image' });
    // As in publishImport: with project access on, no owner to ask means no (JB-397).
    const mine = captured.owner ? captured.owner.importedInScope(captured.token, picture) : !backendService?.projectAuthority;
    if (!assetPath || !mine) throw new Error(t('main.attachments.assetUnavailable', 'attachment asset is unavailable'));
    return assetPath;
  }
  return {
    'attachments.pick': async (_, scope = {}) => {
      const captured = captureImport(scope);
      const result = await dialog.showOpenDialog(getMainWindow(), {
        title: t('main.dialog.attachments.title', 'Select attachments'),
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: t('main.dialog.attachments.supportedFiles', 'Supported attachments'),
            extensions: [
              'txt', 'md', 'markdown', 'js', 'cjs', 'mjs', 'ts', 'tsx', 'jsx', 'json', 'css', 'html',
              'htm', 'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'py', 'rb', 'go', 'rs', 'java', 'kt',
              'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'php', 'sh', 'ps1', 'sql', 'csv', 'log',
              'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp',
              ...(mediaEnabled()
                ? [...new Set([...MEDIA_AUDIO_EXTENSIONS, ...MEDIA_VIDEO_EXTENSIONS])].map((extension) => extension.slice(1))
                : []),
            ],
          },
          { name: t('main.dialog.attachments.allFiles', 'All files'), extensions: ['*'] },
        ],
      });
      if (result.canceled) {
        return { accepted: [], rejected: [] };
      }
      return publishImport(captured, await prepareEntries(result.filePaths, {
        cwd: processRef.cwd(),
        assetStore: attachmentAssetStore,
      }));
    },
    // Reached only from the preload (never exposed to the page): the paths are
    // what webUtils resolved from Files the user dropped, as user-granted as a
    // picker selection, so they get the picker's rules instead of the root check.
    'attachments.prepareDroppedPaths': async (_, filePaths, scope = {}) => {
      const captured = captureImport(scope);
      const paths = (Array.isArray(filePaths) ? filePaths : [])
        .filter((filePath) => typeof filePath === 'string' && filePath.trim());
      return publishImport(captured, await prepareEntries(paths, {
        cwd: processRef.cwd(),
        assetStore: attachmentAssetStore,
      }));
    },
    'attachments.prepare': async (_, filePaths, scope = {}) => {
      const captured = captureImport(scope);
      const allowedRoots = [];
      const authorityOwner = backendService?.projectAuthority;
      const sessionId = String(scope?.session_id || '').trim();
      let authority = null;
      if (authorityOwner && sessionId) {
        try { authority = authorityOwner.captureSession(sessionId); } catch {
          // An unavailable filesystem scope leaves no allowed root, so every
          // page-supplied path is rejected. Dropped files use prepareDroppedPaths.
        }
      }
      const workspaceRoot = authorityOwner ? authority?.root_path : shellConfigService.getState().toolsWorkspaceRoot;
      const assertAuthority = authority ? () => {
        const current = authorityOwner.captureSession(sessionId);
        if (current.project_id !== authority.project_id) throw new Error(t('error.project.stale', 'Project access changed. Review the project before trying again.'));
        authorityOwner.requireCurrent(authority);
      } : null;
      if (workspaceRoot) {
        allowedRoots.push(workspaceRoot);
      }
      const safePaths = [];
      const rejectedOutsideRoots = [];
      for (const filePath of Array.isArray(filePaths) ? filePaths : []) {
        if (allowedRoots.some((root) => isChildPath(root, filePath))) {
          safePaths.push(filePath);
          continue;
        }
        // Filtered paths must still produce a rejected entry: dropping them
        // silently makes the whole drag-drop surface look like a no-op.
        rejectedOutsideRoots.push(createRejectedEntry(
          filePath,
          authorityOwner
            ? workspaceRoot
              ? t('main.attachments.outsideProject', 'File is outside this session’s project folder, so it cannot be attached.')
              : t('main.attachments.projectRootRequired', 'Bind a project folder before attaching dropped text files.')
            : workspaceRoot
            ? 'File is outside the tools workspace root, so it cannot be attached.'
            : 'Set a tools workspace root in Settings before attaching dropped files.'
        ));
      }
      const prepared = await prepareEntries(safePaths, {
        cwd: workspaceRoot || processRef.cwd(),
        assetStore: attachmentAssetStore,
        ...(authorityOwner ? { textRoot: workspaceRoot || null, assertAuthority } : {}),
      });
      return publishImport(captured, {
        ...prepared,
        rejected: [...rejectedOutsideRoots, ...(prepared.rejected || [])],
      });
    },
    'attachments.saveImageAsset': (_, payload, scope = {}) => {
      const captured = captureImport(scope);
      const byteLength = payload?.bytes?.byteLength ?? payload?.bytes?.length ?? null;
      const bytesKind = payload?.bytes == null ? 'missing' : (Buffer.isBuffer(payload.bytes) ? 'buffer' : (ArrayBuffer.isView(payload.bytes) ? 'view' : (payload.bytes instanceof ArrayBuffer ? 'arraybuffer' : (Array.isArray(payload.bytes) ? 'array' : typeof payload.bytes))));
      if (!attachmentAssetStore) {
        if (typeof log === 'function') { log('WARN', 'attachments.save_image_asset', { ok: false, reason: 'store_unavailable', bytesKind, byteLength, mimeType: payload?.mimeType || '', sourceKind: payload?.sourceKind || '' }); }
        throw new Error('Image attachments are unavailable.');
      }
      try {
        const result = attachmentAssetStore.saveImageBuffer(payload?.bytes, {
          mimeType: payload?.mimeType, displayName: payload?.displayName,
          sourceKind: payload?.sourceKind, captureMeta: payload?.captureMeta,
        });
        publishImport(captured, { accepted: [result], rejected: [] });
        if (typeof log === 'function') { log('INFO', 'attachments.save_image_asset', { ok: true, bytesKind, byteLength, mimeType: payload?.mimeType || '', sourceKind: payload?.sourceKind || '', id: result?.id || '' }); }
        return result;
      } catch (error) {
        if (typeof log === 'function') { log('WARN', 'attachments.save_image_asset', { ok: false, bytesKind, byteLength, mimeType: payload?.mimeType || '', sourceKind: payload?.sourceKind || '', message: error?.message || String(error) }); }
        throw error;
      }
    },
    // Row 279: the bytes of a queued picture for the Mark up editor. The page cannot export a canvas drawn from a file: picture.
    'attachments.readPicture': async (_, request, scope = {}) => {
      const bytes = await fs.promises.readFile(ownPicturePath(captureImport(scope), request));
      if (!isSafeToDecode(bytes)) throw new Error('Picture cannot be opened.');
      return { bytes, mimeType: imageMimeTypeFromBytes(bytes) };
    },
    // Row 275: a smaller copy of a queued picture; the page swaps it in and releases the original.
    'attachments.makePictureSmaller': async (_, request, scope = {}) => {
      const captured = captureImport(scope);
      const assetPath = ownPicturePath(captured, request);
      const smaller = await smallerPicture(assetPath, request?.maxEdge);
      const result = attachmentAssetStore.saveImageBuffer(smaller.bytes, {
        mimeType: smaller.mimeType, displayName: request?.displayName, sourceKind: request?.sourceKind,
      });
      publishImport(captured, { accepted: [result], rejected: [] });
      return result;
    },
    'attachments.releaseAssets': (_, assetPaths) => {
      if (!attachmentAssetStore) {
        return { deletedCount: 0, deletedPaths: [] };
      }
      const result = attachmentAssetStore.deleteAssets(assetPaths);
      backendService?.sessionAttachmentAuthority?.revokeAssetPaths(result.deletedPaths || []);
      return result;
    },
  };
}

module.exports = { createAttachmentIpcHandlers };
