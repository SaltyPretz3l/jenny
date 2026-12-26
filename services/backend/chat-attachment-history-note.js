'use strict';

// A replayed user row carries only its text: the files the user attached to it
// (images, text files, audio) went to the model on that turn and are not sent
// again. Without a note the model then claims nothing was ever attached
// (LFM3 image chat findings F2, 2026-11-13). This names each earlier
// attachment and its kind on the replayed row, so the model can say it cannot
// see the file again instead of denying it exists. Kind-agnostic on purpose:
// any later attachment kind is named from its metadata with no change here.
// An attached image also carries its id: image_generate accepts it as
// source_artifact_id, so "clean up this picture" can edit what the user pasted.

const MAX_NAMED_ATTACHMENTS = 20; // services/attachment-service.js MAX_ATTACHMENTS
const MAX_NAME_CHARS = 80;

const { IMAGE_ATTACHMENT_ID } = require('../attachment-asset-store');
const { isImageAttachment } = require('../attachment-metadata');

const KIND_LABELS = Object.freeze({ text: 'text file' });

function shortName(entry) {
  const name = String(entry?.displayName || '').replace(/\s+/g, ' ').trim() || 'attachment';
  return name.length > MAX_NAME_CHARS ? `${name.slice(0, MAX_NAME_CHARS - 1)}…` : name;
}

function imageId(entry) {
  const id = String(entry?.id || '').trim();
  // Only an id the attachment store minted is named to the model.
  return isImageAttachment(entry) && IMAGE_ATTACHMENT_ID.test(id) ? id : '';
}

function attachmentLabel(entry) {
  const kind = String(entry?.kind || 'text').trim().toLowerCase() || 'text';
  const id = imageId(entry);
  return `${shortName(entry)} (${KIND_LABELS[kind] || kind}${id ? `, id ${id}` : ''})`;
}

// The current turn's images go to the model as pictures with no name: this line
// gives each its id, in the order they are sent.
function currentImageIdNote(images) {
  const named = (Array.isArray(images) ? images : []).filter((entry) => imageId(entry))
    .slice(0, MAX_NAMED_ATTACHMENTS).map((entry) => `${shortName(entry)} (id ${imageId(entry)})`);
  return named.length ? `[Images attached to this message: ${named.join(', ')}]` : '';
}

function attachmentHistoryNote(attachments) {
  const list = Array.isArray(attachments) ? attachments.filter((entry) => entry && typeof entry === 'object') : [];
  if (!list.length) return '';
  const named = list.slice(0, MAX_NAMED_ATTACHMENTS).map(attachmentLabel);
  const more = list.length - named.length;
  const names = more > 0 ? `${named.join(', ')} and ${more} more` : named.join(', ');
  return `[Attached to this message earlier, not shown again and not a project file: ${names}]`;
}

// Plain user rows only: kinded rows (recaps, session mail) and assistant rows
// (generated images) keep their content as it is.
function projectUserAttachmentNote(message, content) {
  // A steered message (row 180) is the person's own words taken mid-turn; other kinds carry no files of theirs.
  const kind = String(message?.kind || '').trim();
  if (message?.role !== 'user' || (kind && kind !== 'steer')) return content;
  const note = attachmentHistoryNote(message.attachments);
  if (!note) return content;
  return content ? `${content}\n\n${note}` : note;
}

module.exports = { attachmentHistoryNote, currentImageIdNote, projectUserAttachmentNote };
