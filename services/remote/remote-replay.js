'use strict';

// Which earlier message a phone may send again (row 277, G7): one it rewrote, or the one that asked for the latest
// reply. The rules are Desktop's (renderer/chat/chat-bubble-action-utils.js `resolveRegenerateRequest`), which a
// service may not load; tests/remote/remote-turns.test.js holds the two to the same answers. Pure: it reads
// stored rows and starts nothing.
const { normalizeTerminalStatus } = require('../backend/generated-chat-lifecycle-contract');

const NOT_REPLIES = new Set([
  'interactive_round_recap', 'proactive_suggestion', 'question_batch', 'slash_command_output', 'memory_note', 'tool_use',
]);
const BUILD_PROMPT = 'Build the accepted plan.';

const word = (value) => (typeof value === 'string' ? value.trim() : '');
const kindOf = (row) => word(row?.kind);
const attachmentsOf = (row) => (Array.isArray(row?.attachments) ? row.attachments : []);
const isAsked = (row) => row?.role === 'user' && kindOf(row) !== 'steer';

// 'complete', 'error' (any way a turn ends badly) or '' (still running, or a word this build does not know).
function endOf(row) {
  const status = normalizeTerminalStatus(row?.status);
  if (!status || status === 'complete') return 'complete';
  return status === 'streaming' || status === 'unknown' ? '' : 'error';
}

// A message the person wrote or a finished reply, so a phone may offer its actions.
function isPlain(row) {
  if (!row || kindOf(row) || word(row.application_turn)) return false;
  return row.role === 'user' || (row.role === 'assistant' && endOf(row) !== '');
}

// Only pictures can be sent again: a text file or a clip was given to the model once and is not kept as one.
function replayedImages(row) {
  return attachmentsOf(row).filter((item) => word(item?.kind) === 'image' && word(item.assetPath)).map((item) => ({
    id: word(item.id),
    kind: 'image',
    displayName: word(item.displayName),
    mimeType: word(item.mimeType),
    sizeBytes: Math.max(Number(item.sizeBytes || 0), 0),
    width: Math.max(Number(item.width || 0), 0),
    height: Math.max(Number(item.height || 0), 0),
    assetPath: word(item.assetPath),
    sourceKind: word(item.sourceKind) || 'file',
  }));
}

// The state of the latest plan between a row and the message before it: accepting a plan adds no message of its own.
function planStateBefore(rows, from) {
  for (let index = from; index >= 0 && !isAsked(rows[index]); index -= 1) {
    if (kindOf(rows[index]) === 'plan_document') return word(rows[index].plan_document?.state || rows[index].plan_document?.transition);
  }
  return '';
}

const modeOf = (state) => (state === 'approved_auto' ? 'auto' : (state === 'approved' ? 'ask' : ''));

// The reply to do again: the last one that failed, when nothing newer was said, else the last finished one.
function latestReply(rows) {
  let newest = true;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index]?.role !== 'assistant') continue;
    const end = NOT_REPLIES.has(kindOf(rows[index])) ? '' : endOf(rows[index]);
    if (end === 'complete' || (end === 'error' && newest)) return { index, failed: end === 'error' };
    newest = false;
  }
  return null;
}

// { prompt, images, messageId, runMode, failed }, or null when there is nothing that can be sent again. An empty
// `messageId` is a message of its own (building an accepted plan); `runMode` is the mode that plan was accepted in.
function replayOfLatest(rows) {
  const target = latestReply(rows);
  if (!target) return null;
  let at = target.index - 1;
  while (at >= 0 && !isAsked(rows[at])) at -= 1;
  const source = rows[at];
  if (!source || word(source.application_turn)) return null;
  const planned = target.failed ? modeOf(planStateBefore(rows, target.index - 1)) : '';
  if (planned) return { prompt: BUILD_PROMPT, images: [], messageId: '', runMode: planned, failed: true };
  const prompt = word(source.content);
  const images = replayedImages(source);
  if (attachmentsOf(source).some((item) => word(item?.kind) === 'text') || (!prompt && !images.length)) return null;
  const retriedBuild = target.failed && prompt === BUILD_PROMPT && !planStateBefore(rows, target.index - 1);
  return {
    prompt, images, messageId: word(source.id), runMode: retriedBuild ? modeOf(planStateBefore(rows, at - 1)) : '', failed: target.failed,
  };
}

// The message a phone rewrote, or null when it is not one of the person's own.
function replayOfEdit(rows, messageId, text) {
  const source = rows.find((row) => row?.id === messageId);
  if (!source || source.role !== 'user' || !isPlain(source)) return null;
  // Its text file would silently be left out of the new turn.
  if (attachmentsOf(source).some((item) => word(item?.kind) === 'text')) return null;
  return { prompt: text, images: replayedImages(source), messageId, runMode: '', failed: false };
}

module.exports = { isPlain, replayOfLatest, replayOfEdit };
