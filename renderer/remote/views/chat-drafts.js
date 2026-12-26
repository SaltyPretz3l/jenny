'use strict';

// What the person has written on the phone that the PC does not have yet (row 229): the unsent text of each chat, and
// the messages on their way. Both live in memory only and go with the page.
const { el } = require('../remote-dom');
const { enter } = require('../remote-motion');
const { icon } = require('../remote-icons');

const MAX_CHATS = 24;
const MAX_CHARS = 64 * 1024;
const drafts = new Map();
// The chat on screen, which takes back text that was sent from an earlier visit to it.
let openChat = null;
let generation = 0;

function keepChatDraft(sessionId, text) {
  drafts.delete(sessionId);
  if (!String(text || '').trim()) return;
  drafts.set(sessionId, String(text).slice(0, MAX_CHARS));
  if (drafts.size > MAX_CHATS) drafts.delete(drafts.keys().next().value);
}

function readChatDraft(sessionId) {
  return drafts.get(sessionId) || '';
}

function forgetChatDraft(sessionId) {
  drafts.delete(sessionId);
}

function clearChatDrafts() {
  drafts.clear();
  generation += 1;
}

// Text a failed send gives back, ahead of anything written since.
function returnedText(text, since) {
  if (!text) return since;
  return String(since || '').trim() ? `${text}\n${since}` : text;
}

// For a send that fails after its chat was left: the text goes to that chat if it is on screen again, with why, and
// else waits for it, unless the phone has signed out since.
function draftKeeper(sessionId, text) {
  const at = generation;
  return (problem) => {
    if (at !== generation) return;
    if (openChat && openChat.sessionId === sessionId) openChat.take(text, problem);
    else keepChatDraft(sessionId, returnedText(text, readChatDraft(sessionId)));
  };
}

// The mounted chat says it is there; `take(text, problem)` gets what a send from before could not deliver.
function takeReturns(sessionId, take) {
  const mine = { sessionId, take };
  openChat = mine;
  return () => { if (openChat === mine) openChat = null; };
}

function pendingNode(doc, { text, files }, jt) {
  const parts = [];
  if (text) parts.push(el(doc, 'p', { className: 'rp-msg rp-msg--you', data: { role: 'msg', from: 'you', pending: 'true' }, text }));
  const media = [];
  const names = [];
  for (const file of files) {
    if (file.kind === 'image' && file.thumbUrl) {
      const img = doc.createElement('img');
      img.setAttribute('data-remote-thumb', '1');
      img.setAttribute('alt', file.name);
      img.src = file.thumbUrl;
      media.push(el(doc, 'span', { className: 'rp-thumb' }, [img]));
    } else if (file.kind === 'audio') {
      media.push(el(doc, 'span', { className: 'rp-voicepill' }, [icon(doc, 'mic', 'rp-ico--sm'), jt('remote.pwa.chat.voiceNote', 'Voice note')]));
    } else {
      names.push(file.name);
    }
  }
  if (media.length) parts.push(el(doc, 'div', { className: 'rp-thumbs rp-thumbs--you' }, media));
  if (names.length) parts.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.chat.attached', 'Attached: {names}', { names: names.join(', ') }) }));
  return el(doc, 'div', { className: 'rp-pending', data: { role: 'pending-msg', pending: 'true' } }, parts);
}

// The bubbles of messages the PC has not yet shown back, and what happens to the field and its chips around them.
function createOutbox(doc, host, {
  jt, sessionId, composer, media, keeper, problemText, onProblem, onChange, reread, onBusy,
}) {
  let entries = [];
  const claimed = new Set();

  function remove(entry, keepFiles = false) {
    if (!entries.includes(entry)) return;
    entries = entries.filter((other) => other !== entry);
    entry.node.remove();
    if (!keepFiles) media.releaseAttachments(entry.files);
  }

  // `messages` is what the room shows at the moment of the send. Sent before the chat was read (`loaded` is false),
  // the message can only be told from the older ones by its text.
  function add(text, files, { messages, loaded }) {
    const last = messages.at(-1);
    const entry = {
      files,
      words: loaded ? null : text,
      lastId: last ? last.message_id : '',
      known: new Set(messages.map((row) => row.message_id)),
      node: pendingNode(doc, { text, files }, jt),
    };
    entries.push(entry);
    host.appendChild(entry.node);
    enter(entry.node, 'rise');
    return entry;
  }

  // Puts a new message on screen in the same frame as the tap. A `typed` one takes the field's text and chips with it.
  // Returns what to do if the PC does not take it: `fail` here, or `toDraft` when the chat has been left. `arrived`
  // says the message is in the conversation, whatever became of the answer.
  function post(text, { typed, messages, loaded }) {
    const files = typed ? media.takeAttachments() : [];
    const entry = add(text, files, { messages, loaded });
    const toDraft = typed ? draftKeeper(sessionId, text) : () => {};
    if (typed) {
      forgetChatDraft(sessionId);
      keeper.hold(() => composer.setValue(''));
    }
    keeper.pin();

    function fail() {
      remove(entry, true);
      if (!typed) return;
      media.restoreAttachments(files);
      composer.setValue(returnedText(text, composer.value()));
    }

    return Object.freeze({ fail, toDraft, arrived: () => entry.arrived === true });
  }

  // Drops each bubble whose real row is now here: a user row that came after what the room showed at the send.
  function settle(messages) {
    for (const entry of [...entries]) {
      const from = messages.findIndex((row) => row.message_id === entry.lastId) + 1;
      const real = messages.slice(from).find((row) => row.role === 'user' && !entry.known.has(row.message_id) && !claimed.has(row.message_id)
        && (entry.words === null || String(row.text || '').trim() === entry.words));
      if (!real) continue;
      claimed.add(real.message_id);
      entry.arrived = true;
      remove(entry);
    }
    return claimed;
  }

  // A steer or a waiting message the PC took: the field empties, unless more was written meanwhile.
  function steerTaken(text, ids) {
    if (composer.value().trim() === text) keeper.hold(() => composer.setValue(''));
    media.clearAttachments(ids);
  }

  // Text sent from an earlier visit to this chat, which the PC did not take.
  function takeBack(text, problem) {
    keeper.hold(() => composer.setValue(returnedText(text, composer.value())));
    onProblem(problem);
    onChange();
  }

  // A refusal never costs an attachment (JB-485).
  function failed(error, { operation, sent, typed, ids }) {
    // Only the answer was lost: the message itself is in the conversation.
    if (sent && sent.arrived()) { void reread(); return; }
    const reason = error && error.reason;
    const busy = reason === 'session_busy';
    if (busy) { onBusy(); void reread(); }
    keeper.hold(() => { if (sent) sent.fail(); });
    // These leave the uploads where they are; after anything else the PC may have used them up.
    const untouched = reason === 'network' || busy || ['steer_images_only', 'too_many_audio'].includes(error?.detail);
    if (typed && ids.length && !untouched) void media.renewAttachments(ids);
    onProblem(problemText(error), busy && typed && operation === 'chat.send');
    if (reason === 'stale_approval') void reread();
  }

  function dispose() {
    for (const entry of [...entries]) remove(entry);
  }

  return Object.freeze({ post, settle, steerTaken, takeBack, failed, dispose });
}

module.exports = {
  keepChatDraft, readChatDraft, forgetChatDraft, clearChatDrafts, returnedText, draftKeeper, takeReturns, createOutbox,
};
