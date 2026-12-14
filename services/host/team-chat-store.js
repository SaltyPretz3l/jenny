'use strict';

// The host-side team chat store (row 123 slice 2a-1, TEAM_CHAT_SPEC "Store").
// A pure module: no HTTP, no authorization (slice 2a-3 authorizes before it
// calls in), no timers, no network. Actor ids are plain inputs and a missing
// or malformed one is refused, never defaulted.
//
//   <profile>/team-chat/index.json               channel list
//   <profile>/team-chat/<channel_id>/channel.json counters, segment index, requests
//   <profile>/team-chat/<channel_id>/seg-<n>.json  up to 500 messages or 1 MiB
//   <profile>/team-chat/<channel_id>/read.json     per-member read state
//
// Write order (channel.json is the commit point of every message change):
//   post    [the cleaned old head, when rolling past a head that still holds
//           dropped messages], the head segment, the root's segment for a
//           reply, then channel.json
//   edit    the message's segment, then channel.json
//   prune   channel.json, then unlink the removed segments (best effort); a
//           prune is a whole commit on its own
//   create  channel.json, then index.json (a custom channel too: team-chat-manage.js)
//   remove  index.json, then the channel's folders (a project channel, E67, or an archived custom channel, row
//           173: team-chat-remove.js)
// A crash before channel.json leaves the previous commit: on load a message at
// or past next_seq is dropped (a retry creates it once), an unreferenced new
// segment is a stray, a revision past channel.rev rolls forward so none is
// reused, reply counts are recounted, and strays are swept after the channel's
// next commit. Failures: a refusal, a transient I/O error or a failed first
// write answer without latching; so does a sharing lock (EBUSY, EPERM, EACCES)
// writing a file of a channel the store holds after earlier files landed (H15: every earlier write was
// that channel's segment or a whole prune commit, so the channel reloads from
// its committed channel.json as after a crash); corruption in one channel's
// segments or read.json breaks only that channel; corruption in index.json or
// a channel.json, or any other failure after a file was written, latches the
// store until restart. Nothing mutates a channel document in place: every commit
// builds a new one by shallow spread. Logs carry ids, sizes and counts only.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const durable = require('./durable-json');
const { assertSafeFile } = require('./path-guard');
const { hostFailure } = require('../../server/api-contract');
const { safeLogger } = require('../../server/team/safe-logger');
const schema = require('./team-chat-schema');
const retention = require('./team-chat-retention');
const channels = require('./team-chat-channel');
const files = require('./team-chat-files');
const { createTeamChatReadState } = require('./team-chat-read-state');
const { createTeamChatReads } = require('./team-chat-reads');
const { createTeamChatMarks } = require('./team-chat-marks');
const { createTeamChatLoader, yieldToEventLoop } = require('./team-chat-loader');
const { createTeamChatBlobOps, createTeamChatBlobs } = require('./team-chat-blobs');
const { createTeamChatRoom } = require('./team-chat-room');
const { createTeamChatRemove } = require('./team-chat-remove');
const { createTeamChatManage } = require('./team-chat-manage');
const { createTeamChatJennyPrefs } = require('./team-chat-jenny-prefs');
const { createTeamChatWrites } = require('./team-chat-writes');

const { LIMITS, SCHEMA_VERSION } = schema;
const { checked, corrupt, isSharingLock, isTransient, logChannel, refuse } = files;
const INDEX_FILE = 'index.json';
const CHANNEL_FILE = 'channel.json';
const HARD = LIMITS.SEGMENT_HARD_MAX_BYTES;

const iso = (ms) => new Date(ms).toISOString();
const { logCode } = durable; // null, a fixed token (corrupt(), readFailure), or an fs code word

class TeamChatStore {
  constructor({
    profileDir, clock = Date.now, randomBytes = crypto.randomBytes, logger = null,
    assertSafePath = assertSafeFile, fileOps = {}, limits = {}, yieldTo = yieldToEventLoop,
  } = {}) {
    if (typeof profileDir !== 'string' || !path.isAbsolute(profileDir)) {
      throw new TypeError('TeamChatStore requires an absolute profileDir.');
    }
    if (typeof assertSafePath !== 'function') throw new TypeError('TeamChatStore requires a path guard.');
    if (typeof yieldTo !== 'function') throw new TypeError('TeamChatStore requires a yield function.');
    this.dir = path.join(profileDir, 'team-chat');
    this._clock = clock;
    this._randomBytes = randomBytes;
    this._log = safeLogger(logger);
    this._limits = retention.resolveLimits(limits);
    const ops = {
      readJson: fileOps.readJson || durable.readJson,
      writeText: fileOps.writeText || durable.writeText,
      removeFile: fileOps.removeFile || ((target) => fs.unlinkSync(target)),
      listDir: fileOps.listDir || ((target) => fs.readdirSync(target)),
    };
    this._files = files.createFileIo({ guard: assertSafePath, ops, log: this._log });
    // Slice 2c host: attachment blobs under team-chat/blobs (team-chat-blobs.js).
    this._blobs = createTeamChatBlobs({ dir: this.dir, guard: assertSafePath, clock, randomBytes, log: this._log });
    this._io = {
      readSegment: (channelId, n) => this._readSegment(channelId, n),
      listDir: (channelId) => this._files.list(path.join(this.dir, channelId)),
    };
    this._index = null;
    this._channels = new Map();
    this._broken = null;
    this._chain = Promise.resolve();
    // Slice 2a-3b: the yielding first load (team-chat-loader.js). At most one
    // load per channel; `_waiting` holds mutations waiting for one.
    this._yieldTo = yieldTo;
    this._loads = new Map();
    this._waiting = new Set();
    this._tails = new Map();
    this._loadFailures = new Map();
    // The prune reports of the mutation running now, so a failure after a
    // committed prune still carries them.
    this._pruned = [];

    const ctx = this._createStoreContext();
    const pick = (keys) => {
      const slice = {};
      for (const key of keys) {
        const desc = Object.getOwnPropertyDescriptor(ctx, key);
        if (!desc) throw new Error(`TeamChatStore missing context key: ${key}`);
        Object.defineProperty(slice, key, desc);
      }
      return slice;
    };
    this._loader = createTeamChatLoader(pick([
      'chain', 'channels', 'clock', 'io', 'loadFailures', 'loads', 'log', 'open', 'readSegment', 'tails', 'waiting', 'yieldTo',
    ]));
    this._reads = createTeamChatReads(pick([
      'blobs', 'broken', 'channel', 'channelDoc', 'channels', 'find', 'index', 'io', 'materialize', 'readOp', 'rootEntry',
    ]));
    this._readState = createTeamChatReadState(pick([
      'afterLoad', 'channel', 'channelDoc', 'clock', 'file', 'files', 'find', 'mutate', 'readOp', 'rootEntry', 'tails',
    ]));
    this._marks = createTeamChatMarks(pick([
      'afterLoad', 'channel', 'find', 'materialize', 'mutate', 'nowIso', 'readOp', 'requestKey', 'rewrite',
    ]));
    this._blobOps = createTeamChatBlobOps(pick([
      'afterLoad', 'blobs', 'channel', 'channelDoc', 'ensureLoaded', 'file', 'find', 'forgetWrite', 'makeRoom', 'mutate', 'pruned', 'readOp', 'roomFits',
    ]));
    this._room = createTeamChatRoom(pick([
      'afterLoads', 'blobs', 'blobsReady', 'channels', 'clock', 'commitChannel', 'dropBlobs', 'file', 'files', 'limits', 'loadChannel', 'log', 'mutate', 'pruned', 'sweep', 'totalBytes',
    ]));
    this._remove = createTeamChatRemove(pick([
      'blobs', 'channels', 'dir', 'files', 'index', 'loadFailures', 'log', 'mutate', 'setIndex',
    ]));
    this._manage = createTeamChatManage(pick([
      'channelDoc', 'channels', 'clock', 'commitChannel', 'create', 'log', 'mutate', 'randomBytes', 'replay', 'requestKey',
    ]));
    this._jennyPrefs = createTeamChatJennyPrefs(pick([
      'channelDoc', 'clock', 'commitProfile', 'mutate',
    ]));
    this._writes = createTeamChatWrites(pick([
      'afterLoad', 'blobs', 'blobsReady', 'channel', 'clock', 'commitChannel', 'file', 'files', 'find', 'io', 'limits', 'log', 'makeRoom', 'markTarget', 'mutate', 'postAttachments', 'randomBytes', 'replay', 'requestKey', 'rootEntry', 'sweep', 'withAttachments',
    ]));
  }

  _createStoreContext() {
    const store = this;
    return {
      dir: this.dir,
      clock: () => store._clock(),
      randomBytes: this._randomBytes,
      log: this._log,
      get limits() { return store._limits; },
      files: this._files,
      blobs: this._blobs,
      io: this._io,
      yieldTo: this._yieldTo,
      get index() { return store._index; },
      setIndex: (index) => { store._index = index; },
      get channels() { return store._channels; },
      get broken() { return store._broken; },
      get chain() { return store._chain; },
      get pruned() { return store._pruned; },
      loads: this._loads,
      waiting: this._waiting,
      tails: this._tails,
      get loadFailures() { return store._loadFailures; },
      file: (channelId, name) => store._file(channelId, name),
      nowIso: () => store._nowIso(),
      open: () => store.open(),
      mutate: (fn) => store._mutate(fn),
      readOp: (fn) => store._readOp(fn),
      channel: (channelId) => store._channel(channelId),
      channelDoc: (channelId) => store._channelDoc(channelId),
      loadChannel: (state) => store._loadChannel(state),
      readSegment: (channelId, n) => store._readSegment(channelId, n),
      find: (state, messageId) => store._find(state, messageId),
      rootEntry: (state, messageId) => store._rootEntry(state, messageId),
      materialize: (state, entries) => store._materialize(state, entries),
      requestKey: (input) => store._requestKey(input),
      replay: (state, key, digest) => store._replay(state, key, digest),
      create: (channelId, participants, profile) => store._create(channelId, participants, profile),
      commitChannel: (state, nextDoc) => store._commitChannel(state, nextDoc),
      forgetWrite: (filePath) => store._forgetWrite(filePath),
      sweep: (state) => store._sweep(state),
      // Cross-collaborator hooks resolved lazily through composed instances.
      ensureLoaded: (channelId) => store._loader.ensureLoaded(channelId),
      afterLoad: (channelId, start) => store._loader.afterLoad(channelId, start),
      afterLoads: (start) => store._loader.afterLoads(start),
      blobsReady: (state) => store._blobOps.blobsReady(state),
      postAttachments: (state, actorId, ids) => store._blobOps.postAttachments(state, actorId, ids),
      withAttachments: (state, records, append) => store._blobOps.withAttachments(state, records, append),
      dropBlobs: (state, gone) => store._blobOps.dropBlobs(state, gone),
      roomFits: (delta, upload, freed) => store._room.roomFits(delta, upload, freed),
      makeRoom: (state, protectedNs, incoming, delta, upload) => store._room.makeRoom(state, protectedNs, incoming, delta, upload),
      totalBytes: () => store._reads.totalBytes(),
      markTarget: (state, messageId) => store._marks.markTarget(state, messageId),
      commitProfile: (state, nextDoc) => store._manage.commitProfile(state, nextDoc),
      rewrite: (state, key, digest, found, change, pinsAfter) => store._writes.rewrite(state, key, digest, found, change, pinsAfter),
    };
  }

  _file(channelId, name) { return path.join(this.dir, channelId, name); }

  _nowIso() { return iso(this._clock()); }

  // ------------------------------------------------------------ failure

  _brokenFailure() { return hostFailure('persistence', this._broken); }

  _fail(error, stage) {
    if (this._files.written === 0) {
      if (error?.refusal) return error.refusal;
      if (error?.duringWrite || isTransient(error)) {
        if (error.duringWrite) this._forgetWrite(error.filePath);
        this._log('WARN', 'team_chat.io_failed', { stage, code: logCode(error.code) });
        return hostFailure('persistence', 'team_chat_store_failed');
      }
      const state = error?.brokenReason && error.channelId ? this._channels.get(error.channelId) : null;
      if (state) {
        state.broken = error.brokenReason;
        this._log('ERROR', 'team_chat.channel_broken', { channel_id: logChannel(error.channelId), reason: state.broken,
          cause: logCode(error.cause) });
        return hostFailure('persistence', state.broken);
      }
    } else if (error?.duringWrite && isSharingLock(error) && this._forgetWrite(error.filePath)) {
      this._log('WARN', 'team_chat.io_failed', { stage, code: logCode(error.code), written: this._files.written });
      return hostFailure('persistence', 'team_chat_store_failed');
    }
    this._broken = error?.brokenReason || 'team_chat_store_failed';
    this._index = null;
    this._channels = new Map();
    this._loadFailures = new Map();
    this._log('ERROR', 'team_chat.broken', { stage, reason: this._broken, cause: logCode(error?.cause),
      code: logCode(error?.code), written: this._files.written });
    return this._brokenFailure();
  }

  // A failed write may still have landed (durable-json fsyncs the directory
  // after the rename), so memory stops vouching for that channel: the next
  // access reloads it, dropping an uncommitted message, marking a dirty head
  // and rolling a revision forward. index.json and a new channel need nothing:
  // torn create covers them. True when the file belongs to a channel the store holds.
  _forgetWrite(filePath) {
    const state = typeof filePath === 'string'
      ? this._channels.get(path.relative(this.dir, filePath).split(path.sep)[0]) : undefined;
    if (!state) return false;
    Object.assign(state, { loaded: false, entries: undefined, byId: undefined, threads: undefined, head: null,
      headDirty: false, read: undefined });
    return true;
  }

  // ------------------------------------------------------------ open and load

  // Loads index.json and every channel.json. Idempotent; never writes.
  open() {
    if (this._broken) return this._brokenFailure();
    if (this._index) return { ok: true };
    this._files.written = 0;
    try {
      const stored = this._files.read(path.join(this.dir, INDEX_FILE), LIMITS.INDEX_MAX_BYTES);
      const index = stored || this._rebuiltIndex();
      checked(schema.validateIndexDoc(index));
      const states = new Map();
      for (const entry of index.channels) {
        const doc = this._files.read(this._file(entry.channel_id, CHANNEL_FILE), LIMITS.CHANNEL_MAX_BYTES);
        if (doc === null) throw corrupt('channel_missing');
        checked(schema.validateChannelDoc(doc, entry.channel_id));
        states.set(entry.channel_id, channels.newState(schema.currentChannelDoc(doc)));
      }
      this._blobs.open((channelId) => states.has(channelId));
      this._index = index;
      this._channels = states;
      return { ok: true };
    } catch (error) {
      return this._fail(error, 'open');
    }
  }

  // An absent index.json (review round two, R07-F02; X4-F04 chat half): rebuilt in memory from the channel folders,
  // each by its own channel.json (the next create writes it). A channel folder without channel.json, or a blob
  // folder no channel folder lists, cannot be rebuilt: corruption `index_missing`, which latches the store with
  // nothing read further, removed or rewritten. A tree with neither is a new store.
  _rebuiltIndex() {
    const named = (dir) => (fs.existsSync(dir) ? this._files.list(dir).filter((name) => schema.channelKind(name) !== null) : []);
    const found = named(this.dir).map((channelId) => {
      const doc = this._files.read(this._file(channelId, CHANNEL_FILE), LIMITS.CHANNEL_MAX_BYTES);
      if (doc === null) throw corrupt('index_missing');
      checked(schema.validateChannelDoc(doc, channelId));
      return { channel_id: channelId, kind: doc.kind, created_at: doc.created_at };
    });
    const listed = new Set(found.map((entry) => entry.channel_id));
    if (named(path.join(this.dir, 'blobs')).some((channelId) => !listed.has(channelId))) throw corrupt('index_missing');
    found.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1
      : a.channel_id < b.channel_id ? -1 : 1));
    if (found.length > 0) this._log('WARN', 'team_chat.index_rebuilt', { channels: found.length });
    return { schema_version: SCHEMA_VERSION, channels: found };
  }

  _loadChannel(state) {
    let outcome;
    try {
      outcome = channels.loadChannel(state, this._io);
    } catch (error) {
      if (error?.brokenReason) error.channelId = state.doc.channel_id;
      throw error;
    }
    if (outcome.strays > 0 || outcome.rolledForward > 0) {
      this._log('WARN', 'team_chat.reconciled', { channel_id: logChannel(state.doc.channel_id), strays: outcome.strays,
        rolled_forward: outcome.rolledForward });
    }
  }

  _readSegment(channelId, n) {
    const segment = this._files.read(this._file(channelId, `seg-${n}.json`), HARD);
    const result = segment === null ? { ok: false, reason: 'segment_missing' } : schema.validateSegmentDoc(segment, channelId, n);
    if (!result.ok) throw Object.assign(corrupt(result.reason, result.schema), { channelId });
    this._blobs.note(channelId, segment);
    return segment;
  }

  // The channel document only (no segment load): read state, archive, listing.
  _channelDoc(channelId) {
    if (schema.channelKind(channelId) === null) refuse('forbidden', 'team_chat_not_found');
    const state = this._channels.get(channelId);
    if (!state) refuse('forbidden', 'team_chat_not_found');
    if (state.broken) refuse('persistence', state.broken);
    return state;
  }

  _channel(channelId) {
    const state = this._channelDoc(channelId);
    const failed = state.loaded ? undefined : this._loader.takeLoadFailure(channelId);
    if (failed !== undefined) throw failed;
    this._loadChannel(state);
    return state;
  }

  _find(state, messageId) { return channels.findMessage(state, messageId, this._io); }

  _materialize(state, entries) { return channels.materialize(state, entries, this._io); }

  // ------------------------------------------------------------ plumbing

  _mutate(fn) {
    const run = () => {
      const loaded = this.open();
      if (!loaded.ok) return loaded;
      this._files.written = 0;
      this._pruned = [];
      try {
        return fn();
      } catch (error) {
        const failure = this._fail(error, 'mutate');
        return this._pruned.length > 0 ? { ...failure, pruned: this._pruned } : failure;
      }
    };
    const result = this._chain.then(run, run);
    this._chain = result.catch(() => undefined);
    return result;
  }

  _readOp(fn) {
    const loaded = this.open();
    if (!loaded.ok) return loaded;
    this._files.written = 0;
    try {
      return fn();
    } catch (error) {
      return this._fail(error, 'read');
    }
  }

  _requestKey(input) {
    if (!schema.isMemberId(input.actorId) || !schema.isDeviceId(input.deviceId)
      || typeof input.requestId !== 'string' || !schema.PATTERNS.token.test(input.requestId)) {
      refuse('invalid', 'team_chat_request_invalid');
    }
    return { actorId: input.actorId, deviceId: input.deviceId, requestId: input.requestId };
  }

  _replay(state, key, digest) {
    const entry = channels.findRequest(state.doc, key, this._clock());
    if (!entry) return null;
    if (entry.digest !== digest) refuse('conflict', 'request_payload_changed');
    return { ok: true, ...entry.result, replayed: true, pruned: [] };
  }

  // The thread root a message id names: itself, or the root of a reply.
  _rootEntry(state, messageId) {
    const found = schema.isMessageId(messageId) ? state.byId.get(messageId) : undefined;
    if (!found) refuse('forbidden', 'team_chat_not_found');
    return found.root === null ? found : state.byId.get(found.root);
  }

  _commitChannel(state, nextDoc) {
    this._files.write(this._file(nextDoc.channel_id, CHANNEL_FILE), nextDoc, LIMITS.CHANNEL_MAX_BYTES);
    state.doc = nextDoc;
  }

  // Removes strays left by a torn write, never a segment the channel now lists.
  _sweep(state) {
    if (state.strays.length === 0) return;
    const listed = new Set(state.doc.segments.map((meta) => `seg-${meta.n}.json`));
    state.strays = state.strays.filter((name) => !listed.has(name)
      && !this._files.remove(this._file(state.doc.channel_id, name), state.doc.channel_id));
  }

  // ------------------------------------------------------------ channels

  createChannel(input = {}) {
    return this._mutate(() => this._create(input.channelId, null));
  }

  // The direct conversation of `memberIds` (2 to 8 distinct member ids, the caller included): its id comes from
  // the participants alone, the participants are stored with the channel and never change. An existing one
  // answers its id and changes nothing.
  openDirect(input = {}) {
    return this._mutate(() => {
      const participants = Array.isArray(input.memberIds) ? [...input.memberIds].sort() : null;
      if (!schema.isParticipantList(participants)) refuse('invalid', 'team_chat_request_invalid');
      return this._create(schema.dmChannelId(participants), participants);
    });
  }

  // The members of a stored direct conversation, or null (not a direct channel, no stored participants, an
  // unknown id, a store that is not open or is latched). Synchronous, never loads or writes: the audience rule
  // asks it on every check.
  participantsOf(channelId) {
    const state = this._broken || !this._index || typeof channelId !== 'string' ? undefined : this._channels.get(channelId);
    return state?.doc.participants ?? null;
  }

  // `profile(createdAt)` answers a custom channel's or a project sub-channel's own fields (team-chat-manage.js); no
  // other channel takes one.
  _create(channelId, participants, profile = null) {
    const kind = schema.channelKind(channelId);
    if (kind === null || (kind === 'dm' && participants === null)
      || (kind === 'channel' || kind === 'project_sub') !== (profile !== null)) {
      refuse('forbidden', 'team_chat_not_found');
    }
    const existing = this._channels.get(channelId);
    if (existing) return { ok: true, channel_id: channelId, kind, created: false, rev: existing.doc.rev };
    const folded = channelId.toLowerCase();
    if ([...this._channels.keys()].some((other) => other.toLowerCase() === folded)) {
      refuse('invalid', 'team_chat_request_invalid');
    }
    if (this._channels.size >= LIMITS.CHANNELS_MAX) refuse('limit', 'team_chat_storage_limit');
    const createdAt = iso(this._clock());
    const doc = { ...schema.emptyChannelDoc(channelId, kind, createdAt, participants), ...(profile ? profile(createdAt) : {}) };
    if (!schema.validateChannelDoc(doc, channelId).ok) throw corrupt('channel_build_invalid');
    this._files.write(this._file(channelId, CHANNEL_FILE), doc, LIMITS.CHANNEL_MAX_BYTES);
    const index = { schema_version: SCHEMA_VERSION,
      channels: [...this._index.channels, { channel_id: channelId, kind, created_at: createdAt }] };
    this._files.write(path.join(this.dir, INDEX_FILE), index, LIMITS.INDEX_MAX_BYTES);
    this._index = index;
    this._channels.set(channelId, channels.newState(doc));
    this._log('INFO', 'team_chat.channel_created', { kind, channel_id: logChannel(channelId) });
    return { ok: true, channel_id: channelId, kind, created: true, rev: doc.rev };
  }

  // ------------------------------------------------------------ composed collaborator facades

  // Loader (team-chat-loader.js)
  ensureLoaded(channelId) { return this._loader.ensureLoaded(channelId); }
  isLoading(channelId) { return this._loader.isLoading(channelId); }
  settled() { return this._loader.settled(); }

  // Reads (team-chat-reads.js)
  totalBytes() { return this._reads.totalBytes(); }
  brokenReason() { return this._reads.brokenReason(); }
  channelHeader(channelId) { return this._reads.channelHeader(channelId); }
  channelInfo(channelId) { return this._reads.channelInfo(channelId); }
  listChannels() { return this._reads.listChannels(); }
  getMessage(channelId, messageId) { return this._reads.getMessage(channelId, messageId); }
  history(channelId, options) { return this._reads.history(channelId, options); }
  changedAfter(channelId, options) { return this._reads.changedAfter(channelId, options); }
  thread(channelId, options) { return this._reads.thread(channelId, options); }
  segmentBefore(channelId, beforeSeq) { return this._reads.segmentBefore(channelId, beforeSeq); }
  recentMessages(channelId, options) { return this._reads.recentMessages(channelId, options); }
  rootIdOf(channelId, messageId) { return this._reads.rootIdOf(channelId, messageId); }

  // Read state (team-chat-read-state.js)
  markRead(input) { return this._readState.markRead(input); }
  markReadLoads(input) { return this._readState.markReadLoads(input); }
  setNotify(input) { return this._readState.setNotify(input); }
  follow(input) { return this._readState.follow(input); }
  readState(channelId, memberId) { return this._readState.readState(channelId, memberId); }
  threadMembers(channelId, rootId) { return this._readState.threadMembers(channelId, rootId); }
  readPositions(channelId) { return this._readState.readPositions(channelId); }
  readStates(channelId) { return this._readState.readStates(channelId); }

  // Message writes (team-chat-writes.js)
  post(input) { return this._writes.post(input); }
  edit(input) { return this._writes.edit(input); }
  delete(input) { return this._writes.delete(input); }

  // Marks (team-chat-marks.js)
  react(input) { return this._marks.react(input); }
  pin(input) { return this._marks.pin(input); }
  pinned(channelId) { return this._marks.pinned(channelId); }
  edits(channelId, messageId) { return this._marks.edits(channelId, messageId); }

  // Attachment blobs (team-chat-blobs.js)
  uploadPrecheck(channelId, memberId) { return this._blobOps.uploadPrecheck(channelId, memberId); }
  stageAttachment(input) { return this._blobOps.stageAttachment(input); }
  discardAttachment(id) { return this._blobOps.discardAttachment(id); }
  stagedAttachmentCount(memberId) { return this._blobOps.stagedAttachmentCount(memberId); }
  sweepStagedAttachments() { return this._blobOps.sweepStagedAttachments(); }
  readAttachment(channelId, attachmentId) { return this._blobOps.readAttachment(channelId, attachmentId); }

  // Retention (team-chat-room.js)
  applyRetention() { return this._room.applyRetention(); }

  // Channel removal (team-chat-remove.js)
  removeChannel(input) { return this._remove.removeChannel(input); }
  removeProjectSubChannels(input) { return this._remove.removeProjectSubChannels(input); }
  removeDeadProjectChannels(input) { return this._remove.removeDeadProjectChannels(input); }

  // Channel profile & management (team-chat-manage.js)
  createCustomChannel(input) { return this._manage.createCustomChannel(input); }
  createSubChannel(input) { return this._manage.createSubChannel(input); }
  updateChannel(input) { return this._manage.updateChannel(input); }
  archiveChannel(input) { return this._manage.archiveChannel(input); }

  // Channel Jenny settings (team-chat-jenny-prefs.js)
  setJenny(input) { return this._jennyPrefs.setJenny(input); }
}

module.exports = { TeamChatStore };
