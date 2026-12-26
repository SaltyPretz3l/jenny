'use strict';

/* services/tools/builtin/view-picture-tool.js: `view_picture`
 *
 * Look again at a picture the user attached earlier in this chat. The model names it by the id its history note gives,
 * or leaves the id out for the newest one. The file is resolved from this chat's own messages through the managed
 * attachment store (chat-image-file-actions.js), never from a path, and is checked before it is decoded. The picture
 * goes to the model with the next request of this turn only; history keeps the one text line. */

const { chatPictures } = require('../../backend/chat-picture-tool-gate');
const { engineIsLocal } = require('../../backend/run-view-tool-gate');
const { turnView } = require('../../backend/turn-stack-slot');
const { resolveAttachmentImage } = require('../../chat-image-file-actions');
const { isFileSafeToDecode } = require('../../image-pixel-guard');
const { encodePreviewImage } = require('../../preview-vision-image');
const { checkLiveCall } = require('./propose-tool-support');
const { manifestSchema } = require('./tool-result');

const NAME = 'view_picture';
const ID_MAX = 256;
const NONE = 'No picture is attached in this chat.';
const UNKNOWN = 'This chat has no attached picture with that id.';
const NOT_LOCAL = 'An earlier picture goes only to a model on this computer. Ask the user to attach it again.';
const UNREADABLE = 'The picture could not be opened. Ask the user to attach it again.';

const failure = (status, content) => ({
  content, summary: 'Picture', isError: true, metadata: { result_kind: NAME, status },
});

function createViewPictureTool({ readImage = (filePath) => require('electron').nativeImage.createFromPath(filePath) } = {}) {
  return {
    name: NAME, ...manifestSchema(NAME), category: 'builtin', workspaceRequired: false,
    readOnly: true, sideEffecting: false,
    summarize: () => 'Picture',
    async execute(input = {}, context = {}) {
      const keys = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : ['invalid'];
      const wanted = input?.picture_id;
      if (keys.some((key) => key !== 'picture_id') || (wanted !== undefined && (typeof wanted !== 'string' || !wanted.trim() || wanted.length > ID_MAX))) {
        return failure('invalid_input', 'picture_id must be the id of a picture in this chat, or left out.');
      }
      const service = context.backendService;
      const { ok, sessionId } = checkLiveCall(context);
      if (!ok || service?.featureFlags?.tools_view_picture === false) return failure('unavailable', UNREADABLE);
      if (!engineIsLocal(turnView(service, context.streamId))) return failure('unavailable', NOT_LOCAL);
      const pictures = chatPictures(service, sessionId);
      if (!pictures.length) return failure('not_found', NONE);
      const picture = wanted === undefined ? pictures[0] : pictures.find((entry) => entry.id === wanted.trim());
      if (!picture) return failure('not_found', UNKNOWN);
      try {
        const file = resolveAttachmentImage(service, sessionId, picture.id);
        if (!file || !(await isFileSafeToDecode(file.path))) return failure('unreadable', UNREADABLE);
        const native = readImage(file.path);
        const previewImage = native && !native.isEmpty() ? encodePreviewImage(native) : null;
        if (!previewImage) return failure('unreadable', UNREADABLE);
        const line = `Picture ${JSON.stringify(picture.name || 'attachment')} (id ${picture.id}), attached earlier by the user.`;
        return { content: line, summary: 'Picture', isError: false, metadata: { result_kind: NAME, status: 'ok' }, previewImage };
      } catch (_error) {
        return failure('unreadable', UNREADABLE);
      }
    },
  };
}

module.exports = { ...createViewPictureTool(), createViewPictureTool };
