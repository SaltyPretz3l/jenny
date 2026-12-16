'use strict';

// Unsent Team text on the phone (audit R4, R5). It lives in this closure and nowhere else: never in storage or an address,
// at most DRAFT_MAX entries (the least recently used goes first), keyed by team, kind of room, room and thread so two
// teams that each have a "#team" never share a draft. Sign-out empties it (`clearDrafts`, called from the room view's
// clearScrollMemory, which the page already runs when it tears down) and seals it until the next room mounts, so a screen
// that unmounts after the memory was cleared cannot put its text back.
// A send in flight is tracked beside it: a success drops the stored copy only if it is still exactly the text that went.
const DRAFT_MAX = 20;
const DRAFT_CHARS = 100000; // a kept draft is cut to the size of a message the host takes
const SEP = '\n';
const drafts = new Map();
const inFlight = new Set();
let sealed = false;

// A room is its team, kind (channel, dm or project), and channel or conversation id; a thread adds its root message.
function draftKey(params) {
  const given = params || {};
  const kind = given.room_kind || given.kind || '';
  const room = given.kind === 'project' ? given.session_id : given.channel_id;
  return [given.team_id || '', kind, room || '', given.root_id || ''].join(SEP);
}

function saveDraft(key, text) {
  if (sealed) return;
  drafts.delete(key);
  if (!String(text || '').trim()) return;
  drafts.set(key, String(text).slice(0, DRAFT_CHARS)); // bounded in size as well as in number
  while (drafts.size > DRAFT_MAX) drafts.delete(drafts.keys().next().value);
}

function peekDraft(key) {
  if (!drafts.has(key)) return '';
  const text = drafts.get(key);
  drafts.delete(key);
  drafts.set(key, text);
  return text;
}

function forgetDraft(key) {
  drafts.delete(key);
}

function forgetTeamDrafts(teamId) {
  const prefix = `${teamId}${SEP}`;
  for (const key of [...drafts.keys()]) if (key.startsWith(prefix)) drafts.delete(key);
}

// Keeps only the drafts of the teams still joined.
function keepTeamDrafts(teamIds) {
  const keep = new Set(teamIds);
  for (const key of [...drafts.keys()]) if (!keep.has(key.slice(0, key.indexOf(SEP)))) drafts.delete(key);
}

function clearDrafts() {
  drafts.clear();
  sealed = true;
}

// A room mounting means a signed-in page is showing again.
function unsealDrafts() {
  sealed = false;
}

function beginSend(key, text) {
  const entry = { key, text, listeners: new Set() };
  inFlight.add(entry);
  return entry;
}

function endSend(entry, ok) {
  inFlight.delete(entry);
  if (ok && String(drafts.get(entry.key) || '').trim() === entry.text) drafts.delete(entry.key);
  for (const listener of entry.listeners) listener(ok);
}

// What a leaving room keeps. An empty field over a kept draft whose send is still on its way keeps that draft (JB-039): the
// field was left empty only because the text went out, and if the send fails the text must still be there next time.
function keepDraftOnLeave(key, text) {
  const kept = drafts.get(key);
  if (!String(text || '').trim() && kept && sendingEntry(key, kept)) return;
  saveDraft(key, text);
}

// The send in flight from this room with exactly this text (ignoring the spaces a send trims), if any.
function sendingEntry(key, text) {
  const sent = String(text).trim();
  for (const entry of inFlight) if (entry.key === key && entry.text === sent) return entry;
  return null;
}

module.exports = {
  DRAFT_MAX, draftKey, saveDraft, keepDraftOnLeave, peekDraft, forgetDraft, forgetTeamDrafts, keepTeamDrafts, clearDrafts, unsealDrafts, beginSend, endSend, sendingEntry,
};
