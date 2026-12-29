'use strict';

// Row 278: bookmarks on a chat's messages, an optional `bookmarks` list on the session record. The
// list is projected into the session summary, so a list of every bookmark opens no transcript.
// `excerpt` is the automatic name, taken from the message when it was marked; `name` is what the
// person typed, or ''. Only the store's setMessageBookmark writes the list.

const MAX_BOOKMARKS = 100;
const MAX_NAME_CHARS = 80;
const MAX_ID_CHARS = 200;
const ROLES = new Set(['user', 'assistant']);

const text = (value, max) => (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim().slice(0, max).trim();
const stamp = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value.slice(0, 40) : '');

// The message's first sentence without its Markdown. '' for one with no words.
function automaticName(content) {
  const plain = String(content || '').slice(0, 4000)
    .replace(/^\s*(```|~~~)[^\n]*$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|~~|`+)/g, '')
    .replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?=\s|$|[.,;:!?])/g, '$1');
  const line = plain.split('\n').map((part) => part.trim()).find((part) => /[\p{L}\p{N}]/u.test(part)) || '';
  const sentence = /^.*?[.!?\u3002\uff01\uff1f](?=\s|$)/u.exec(line)?.[0] || line;
  const chars = [...text(sentence, 4000)];
  return chars.length > MAX_NAME_CHARS ? `${chars.slice(0, MAX_NAME_CHARS - 1).join('').trim()}\u2026` : chars.join('');
}

// `messages`: the chat's own rows, or null when the record at hand holds none (an index summary, a stub):
// then nothing is known to be gone.
function normalizeBookmarks(value, messages = null) {
  if (!Array.isArray(value)) return [];
  const present = Array.isArray(messages) ? new Set(messages.map((message) => message?.id)) : null;
  const seen = new Set();
  const kept = [];
  for (const entry of value) {
    const id = typeof entry?.message_id === 'string' ? entry.message_id : '';
    if (!id || id.length > MAX_ID_CHARS || seen.has(id) || !ROLES.has(entry.role) || (present && !present.has(id))) continue;
    seen.add(id);
    kept.push({ message_id: id, name: text(entry.name, MAX_NAME_CHARS), excerpt: text(entry.excerpt, MAX_NAME_CHARS), role: entry.role,
      message_at: stamp(entry.message_at), created_at: stamp(entry.created_at) });
    if (kept.length === MAX_BOOKMARKS) break;
  }
  return kept;
}

// The field of a session record or its summary: absent when there is none, so an unmarked chat stays as it was.
function bookmarkFields(value, messages) {
  const bookmarks = normalizeBookmarks(value, messages);
  return bookmarks.length ? { bookmarks } : {};
}

/* The next list for one change, or a refusal. `on` marks or unmarks; `name` renames ('' goes back to the automatic one);
 * `created_at` puts a removed bookmark back in its old place (Undo). */
function changeBookmarks(session, messageId, { on = true, name, created_at: createdAt } = {}, now = () => new Date().toISOString()) {
  const list = normalizeBookmarks(session.bookmarks, session.messages);
  const at = list.findIndex((entry) => entry.message_id === messageId);
  if (on === false) return { ok: true, bookmarks: list.filter((_entry, index) => index !== at) };
  if (at >= 0) {
    if (typeof name !== 'string') return { ok: true, bookmarks: list };
    return { ok: true, bookmarks: list.map((entry, index) => (index === at ? { ...entry, name: text(name, MAX_NAME_CHARS) } : entry)) };
  }
  const message = session.messages.find((row) => row?.id === messageId);
  if (!message || !ROLES.has(message.role)) return { ok: false, reason: 'message_not_found' };
  if (list.length >= MAX_BOOKMARKS) return { ok: false, reason: 'full' };
  return { ok: true, bookmarks: [...list, { message_id: message.id, name: text(name, MAX_NAME_CHARS), excerpt: automaticName(message.content), role: message.role,
    message_at: stamp(message.timestamp), created_at: stamp(createdAt) || now() }] };
}

// v32: the step adds nothing. The bump keeps an older build from dropping the list.
function repairSessionForV32(session = {}) {
  return session && typeof session === 'object' && !Array.isArray(session) ? { ...session } : {};
}

module.exports = { MAX_BOOKMARKS, automaticName, bookmarkFields, changeBookmarks, normalizeBookmarks, repairSessionForV32 };
