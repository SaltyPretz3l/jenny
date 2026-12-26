'use strict';

// Files in a channel or a direct message from a phone with Full control (row 277, G23): a post with files the phone
// uploaded, and one file of a post to look at. The team's own limits hold: 4 MiB a file (remote-assets.js), eight in a post.
const crypto = require('node:crypto');
const { TEAM_FILE_SCOPE } = require('./remote-assets');
const { remoteError } = require('./remote-errors');
const { JENNY_TOKEN, ids, askWire, channelKind, projectOfChannel } = require('./remote-team-projection');

const PICTURE_NAME = /\.(png|jpe?g|webp|gif)$/i;
const PICTURE_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

function createRemoteTeamFiles({ door, assets }) {
  const { callFull, op, assertMayWrite } = door;

  async function send(actor, params) {
    try {
      assertMayWrite(params.team_id, projectOfChannel(params.channel_id));
      const direct = channelKind(params.channel_id) === 'dm';
      if (direct && params.text.includes(JENNY_TOKEN)) throw remoteError('invalid_request', 'jenny_not_in_dm');
      const files = params.asset_ids.map((id) => assets.carried(actor, id, TEAM_FILE_SCOPE));
      const where = { team_id: params.team_id, channel_id: params.channel_id };
      const sent = [];
      // One after another: the team's client holds only a few uploads at a time.
      for (const file of files) {
        const answer = await callFull('chatUpload', { ...where, upload_id: crypto.randomUUID(), name: file.name, bytes: file.bytes });
        sent.push(answer.attachment?.id);
      }
      const answer = await callFull('chatPost', {
        ...where, text: direct ? params.text : askWire(params.text), attachment_ids: sent,
        ...(params.thread_root_id === undefined ? {} : { thread_root_id: params.thread_root_id }),
      });
      return { message_id: ids.message(answer.message_id) };
    } finally {
      // Posted or refused, none is left to fill what this phone may hold.
      for (const id of params.asset_ids) assets.drop(actor, id);
    }
  }

  async function picture(actor, params, where) {
    const found = PICTURE_URL.exec((await callFull('chatAttachmentImage', where)).data_url);
    if (!found) throw remoteError('invalid_request', 'attachment_not_image');
    return { kind: 'image', mime: found[1], ...assets.stage(actor, { bytes: Buffer.from(found[2], 'base64'), name: params.name, mime: found[1] }) };
  }

  async function text(params, where) {
    const answer = await callFull('chatAttachmentText', { ...where, name: params.name });
    return { kind: 'text', text: String(answer.text || ''), truncated: answer.truncated === true };
  }

  // A picture is drawn, a text is read; anything else opens on the PC.
  async function open(actor, params) {
    const where = { team_id: params.team_id, channel_id: params.channel_id, attachment_id: params.file_id };
    try {
      return PICTURE_NAME.test(params.name) ? await picture(actor, params, where) : await text(params, where);
    } catch (err) {
      if (err?.detail === 'attachment_not_image' || err?.detail === 'attachment_not_text') return { kind: 'other' };
      throw err;
    }
  }

  return Object.freeze({ 'team.channel.send_files': op(send), 'team.channel.file': op(open) });
}

module.exports = { createRemoteTeamFiles };
