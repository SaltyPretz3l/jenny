'use strict';

// Row 223 Phase 3 on the desktop chat client: the two chat methods the channel work adds, and the live frame a Jenny
// reply in a channel streams.
//   chatPsubCreate { project_id, name, topic? } -> { ok, channel_id, rev }   (a project's sub-channel; `chan_psub_*`)
//   chatPromote { channel_id, root_id, project_id, title, note } -> { ok, session_id, message_id, reply_id }
//     ("Continue in Project Chat": a channel thread becomes a new conversation of the project; `reply_id` is the
//     thread reply that links it, or null when it could not be posted)
// Both are online-only host operations, never stored, never queued and never retried by this client. The payloads
// are checked in main (ipc-methods.js); the host decides who may. A refusal is the host's own code and reason; a
// success is rebuilt from checked fields only (host output is untrusted). A create then asks one overview resync and
// waits until the new row is cached, as a custom channel's create does (chat-channels.js).
//
// `checkedJennyStream` is the `team_chat_jenny_stream` event (live only, like typing): exactly its fields
// (the frame's envelope keys aside), or null. The text is a model's words: it is passed as data and never cached.
//
// Row 223 Phase 4, Catch me up: `chatCatchUp { channel_id, root_id? } -> { ok, catch_up_id }` (the project's own is
// projectCatchUp, team-projects.js) and `checkedCatchUp`, the `team_catch_up` frame the asker alone receives (live only:
// never cached, never held back by a resync; a channel's frame only for a listed channel). A frame names a channel or a conversation, never both; its
// text is at most 4,000 code points of a model's words, passed as data. Its `scope` says what the recap read and carries
// `partial: true` (only ever true, absent otherwise) when the source held more than was read.
// `chatCatchUpCancel { channel_id, catch_up_id } -> { ok, cancelled }` ends the asker's own recap; `cancelled` is false
// for an id that is not theirs, not running or already finished (the host never says which).
//
// Row 226: `chatJennyPrefs { channel_id, model?, reasoning_effort?, read_files? } -> { ok, rev, jenny }` changes the
// channel's own Jenny settings (online only, never queued); the answer's settings are the host's shape or the answer is
// invalid. The channel row learns the change from its `team_chat_channel` `jenny` event (chat-cache.js).
//
// Row 226, a channel's daily brief (online only, never queued): `chatBriefGet { channel_id } -> { ok, brief, projects }`,
// `chatBriefSet { channel_id, expected_rev, ...settings } -> { ok, brief }` and `chatBriefRun { channel_id } -> { ok }`.
// A brief is the host's shape (server/team/channel-brief-store.js `isBrief`) or null, each project row its
// `isProjectOption`, at most the team's 64 projects; anything else makes the answer invalid. A set's brief is the
// channel asked; the run's outcome arrives later as a message or a quiet line in the channel.

const { channelKind, isMemberId, isMessageId, isPositive, subChannelProject } = require('../host/team-chat-schema');
const { isPlainObject } = require('../../server/team/member-schema');
const { isSessionId } = require('../../server/team/ids');
const { chatFailure, invalidRequest } = require('./team-errors');
const { isCatchUpId } = require('./ipc-methods-brain');
const { LIMITS } = require('../../server/team/collab-contract');
const { REASON_WORD } = require('../../server/team/reason-word');
const { isJennySettings } = require('../host/team-chat-jenny-prefs');
const { briefView, isBrief, isProjectOption } = require('../../server/team/channel-brief-store');

const invalid = () => invalidRequest('team_chat_answer_invalid');

// The host's reply bound: 16,000 code points (collab-contract.js LIMITS.JENNY_REPLY_MAX_CHARS); a pair is two units.
const STREAM_TEXT_MAX = 16_000;
const STREAM_STATES = Object.freeze(['waiting', 'reading', 'writing', 'done', 'failed']);
const ENVELOPE_KEYS = Object.freeze(['event_type', 'cursor', 'boot_epoch', 'api_version']);
const CONVERSATION_MESSAGE = /^[!-~]{1,256}$/u;

const orNull = (check) => (value) => value === null || check(value);
// Counted without copying the text: at most four frames a second reach every member.
function codePoints(value) {
  let count = 0;
  for (let at = 0; at < value.length; at += 1) { const unit = value.charCodeAt(at); if (unit < 0xdc00 || unit > 0xdfff) count += 1; }
  return count;
}
const textWithin = (max) => (value) => typeof value === 'string' && value.length <= max * 2
  && (typeof value.isWellFormed !== 'function' || value.isWellFormed()) && (value.length <= max || codePoints(value) <= max);
const isStreamText = textWithin(STREAM_TEXT_MAX);
const STREAM_CHECKS = Object.freeze({
  channel_id: (value) => channelKind(value) !== null,
  root_id: isMessageId,
  ask_id: isMessageId,
  state: (value) => STREAM_STATES.includes(value),
  text: orNull(isStreamText),
  position: orNull(isPositive),
  served_by: orNull(isMemberId),
  reason: orNull((value) => typeof value === 'string' && REASON_WORD.test(value)),
  message_id: orNull(isMessageId),
});
const STREAM_KEYS = Object.freeze(Object.keys(STREAM_CHECKS));

// The event as exactly the checked fields (the envelope keys aside), or null: any other key, a missing one or a failing one.
function exactFrame(event, checks) {
  if (!isPlainObject(event)) return null;
  const names = Object.keys(checks);
  const keys = Object.keys(event).filter((key) => !ENVELOPE_KEYS.includes(key));
  if (keys.length !== names.length || !names.every((key) => keys.includes(key))) return null;
  if (!names.every((key) => checks[key](event[key]))) return null;
  return Object.fromEntries(names.map((key) => [key, event[key]]));
}

/** A `team_chat_jenny_stream` event as exactly its fields, or null (any other key, or a field that fails). */
const checkedJennyStream = (event) => exactFrame(event, STREAM_CHECKS);

// The host's delta form of the same event (server/team/channel-jenny.js): `text` is null and a writing frame says what
// was added, `at` (the length in UTF-16 units of the text before it) and `add`; every other state has both null.
const isCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= STREAM_TEXT_MAX * 2;
const DELTA_CHECKS = Object.freeze({ ...STREAM_CHECKS, text: (value) => value === null, at: orNull(isCount), add: orNull(isStreamText) });
const DELTA_THREADS_MAX = 64;

/**
 * Live frames as the renderer takes them, the whole text so far in the nine fields: `take(event)` answers the frame or
 * null. A host that still sends the whole text passes as it is. The text of a thread's reply is held only while it is
 * written (at most DELTA_THREADS_MAX threads, oldest dropped); a frame that does not continue it is dropped, and the
 * ones after it, until the text starts again at 0 or a state frame arrives.
 */
function createJennyFrames() {
  const held = new Map();
  return function take(event) {
    const whole = checkedJennyStream(event);
    if (whole) return whole;
    const frame = exactFrame(event, DELTA_CHECKS);
    if (!frame) return null;
    const { at, add, ...fields } = frame;
    const key = `${frame.channel_id}:${frame.root_id}`;
    const writing = frame.state === 'writing';
    if ((at === null) !== (add === null) || writing !== (at !== null)) return null;
    const before = held.get(key);
    held.delete(key);
    if (!writing) return fields;
    // `null` marks a text that was lost: only a start at 0 picks it up again.
    const text = at === 0 ? add : (typeof before === 'string' && before.length === at && isStreamText(before + add) ? before + add : null);
    held.set(key, text);
    while (held.size > DELTA_THREADS_MAX) held.delete(held.keys().next().value);
    return text === null ? null : { ...fields, text };
  };
}

// Row 223 Phase 4: a Catch me up frame. The text is at most the host's LIMITS.CATCH_UP_MAX_CHARS code points; the states
// are the recap's four; the scope says what the recap read (a thread, the latest messages, or the conversation).
const CATCH_UP_TEXT_MAX = LIMITS.CATCH_UP_MAX_CHARS;
const CATCH_UP_STATES = Object.freeze(['waiting', 'writing', 'done', 'failed']);
const CATCH_UP_SOURCES = Object.freeze(['thread', 'window', 'conversation']);
const isCatchUpScope = (value) => isPlainObject(value) && CATCH_UP_SOURCES.includes(value.source) && isPositive(value.messages)
  && Object.keys(value).every((key) => key === 'source' || key === 'messages' || (key === 'partial' && value.partial === true));
const CATCH_UP_CHECKS = Object.freeze({
  catch_up_id: isCatchUpId,
  channel_id: orNull((value) => channelKind(value) !== null),
  session_id: orNull(isSessionId),
  root_id: orNull(isMessageId),
  state: (value) => CATCH_UP_STATES.includes(value),
  text: orNull(textWithin(CATCH_UP_TEXT_MAX)),
  position: orNull(isPositive),
  served_by: orNull(isMemberId),
  reason: orNull((value) => typeof value === 'string' && REASON_WORD.test(value)),
  scope: orNull(isCatchUpScope),
});

/** A `team_catch_up` event as exactly its ten fields, or null. Exactly one of channel_id and session_id is set; a thread root needs a channel. */
function checkedCatchUp(event) {
  const frame = exactFrame(event, CATCH_UP_CHECKS);
  if (!frame || (frame.channel_id === null) === (frame.session_id === null)) return null;
  return frame.root_id !== null && frame.channel_id === null ? null : frame;
}

// A Catch me up's answer: the id its frames will carry.
const caughtUp = (reply) => (isCatchUpId(reply.catch_up_id) ? { ok: true, catch_up_id: reply.catch_up_id } : invalid());
const cancelledRecap = (reply) => (typeof reply.cancelled === 'boolean' ? { ok: true, cancelled: reply.cancelled } : invalid());
// Row 259 F13: Send an existing channel/thread message to Jenny -> { ok, message_id, root_id }.
const jennyAsked = (reply, params) => (isMessageId(reply.message_id) && reply.message_id === params.message_id
  && isMessageId(reply.root_id) ? { ok: true, message_id: reply.message_id, root_id: reply.root_id } : invalid());
// Row 226: the channel's settings as the host stored them, and the revision of that change.
const jennySet = (reply) => (Number.isSafeInteger(reply.rev) && reply.rev >= 0 && isJennySettings(reply.jenny)
  ? { ok: true, rev: reply.rev, jenny: { ...reply.jenny } } : invalid());

// Row 226: a channel's brief (or none) and the projects a #team or custom channel's brief may name; a saved brief; a run.
const PROJECT_OPTIONS_MAX = 64;
const nextAt = (reply) => (typeof reply.next_at === 'string' && Number.isFinite(Date.parse(reply.next_at)) ? reply.next_at : null); // null from an older host
const briefGot = (reply, params) => ((reply.brief === null || (isBrief(reply.brief) && reply.brief.channel_id === params.channel_id))
  && Array.isArray(reply.projects) && reply.projects.length <= PROJECT_OPTIONS_MAX && reply.projects.every(isProjectOption)
  ? { ok: true, brief: reply.brief === null ? null : briefView(reply.brief), next_at: nextAt(reply), projects: reply.projects.map((row) => ({ ...row })) } : invalid());
const briefSaved = (reply, params) => (isBrief(reply.brief) && reply.brief.channel_id === params.channel_id
  ? { ok: true, brief: briefView(reply.brief), next_at: nextAt(reply) } : invalid());
const briefRan = () => ({ ok: true });

// A new sub-channel's answer: a sub-channel id of the project asked, and its revision.
const psubCreated = (reply, params) => (channelKind(reply.channel_id) === 'project_sub'
  && subChannelProject(reply.channel_id) === params.project_id && Number.isSafeInteger(reply.rev) && reply.rev >= 0
  ? { ok: true, channel_id: reply.channel_id, rev: reply.rev } : invalid());

// The new conversation's id and its seeded message (the conversation's own id, not a chat message id), and the
// thread reply that links it (a chat message id) or null.
const promoted = (reply) => (isSessionId(reply.session_id) && typeof reply.message_id === 'string'
  && CONVERSATION_MESSAGE.test(reply.message_id) && (reply.reply_id === null || isMessageId(reply.reply_id))
  ? { ok: true, session_id: reply.session_id, message_id: reply.message_id, reply_id: reply.reply_id } : invalid());

/**
 * The methods over the client's own `ready` (online, cache loaded), `direct` (one checked command), the cache and
 * `resync` ({ ask, pending, next }, the chat client's floor-paced overview resync, as chat-channels.js takes it).
 */
function createChatCollab({ cache, ready, direct, resync }) {
  async function run(operation, params, check, { waitForRow = false } = {}) {
    const refused = await ready();
    if (refused) return refused;
    const answer = await direct(operation, params, (reply) => (reply && reply.ok === true ? check(reply, params) : chatFailure(reply)));
    if (!answer.ok || !waitForRow) return answer;
    resync.ask();
    while (resync.pending() && !cache.channel(answer.channel_id)) await resync.next();
    return answer;
  }

  return {
    jennyFrame: createJennyFrames(),
    methods: {
      chatPsubCreate: (value) => run('team.chat.psub_create', value, psubCreated, { waitForRow: true }),
      chatPromote: (value) => run('team.chat.promote_to_conversation', value, promoted),
      chatCatchUp: (value) => run('team.chat.catch_up', value, caughtUp),
      chatCatchUpCancel: (value) => run('team.chat.catch_up_cancel', value, cancelledRecap),
      chatAskJenny: (value) => run('team.chat.ask_jenny', value, jennyAsked),
      chatJennyPrefs: (value) => run('team.chat.jenny_prefs', value, jennySet),
      chatBriefGet: (value) => run('team.chat.brief_get', value, briefGot),
      chatBriefSet: (value) => run('team.chat.brief_set', value, briefSaved),
      chatBriefRun: (value) => run('team.chat.brief_run', value, briefRan),
    },
  };
}

module.exports = { checkedCatchUp, checkedJennyStream, createChatCollab };
