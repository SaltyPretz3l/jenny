'use strict';

// A fake Desktop team service for the Remote Control team tests (row 229 R4.1):
// `handle(method, payload)` records every call and answers canned data shaped
// like services/team's own answers. Every object it returns is tainted with
// fields a phone must never see, so a projection that spreads is caught.
const TEAM = 'team_crew';
const ME = 'member_me';
const ANA = 'member_ana';
const BOB = 'member_bob';
const PROJECT = 'project_p1';
const READ_PROJECT = 'project_p2';
const SESSION = 'sess_one';
const SESSION_TWO = 'sess_two';
const MSG1 = `msg_${'0'.repeat(25)}1`;
const MSG2 = `msg_${'0'.repeat(25)}2`;
const QUEUE = `q_${'0'.repeat(25)}1`;
const CHAN = Object.freeze({
  team: 'chan_team',
  dm: `chan_dm_${'a'.repeat(64)}`,
  project: `chan_${PROJECT}`, // a project channel is `chan_<project_id>`
  sub: `chan_psub_${PROJECT}_aaaaaaaaaaaaaaaa`,
  custom: 'chan_c_aaaaaaaaaaaaaaaa',
  archived: 'chan_c_bbbbbbbbbbbbbbbb',
});

const HOSTILE = Object.freeze({
  device_id: 'device_HOSTILE_ID',
  device_fingerprint: 'HOSTILE_FINGERPRINT',
  path: 'C:\\HOSTILE\\path',
  private_key: 'HOSTILE_PRIVATE_KEY',
  invite_token: 'HOSTILE_INVITE_TOKEN',
  relay_token: 'HOSTILE_RELAY_TOKEN',
  host_secret: 'HOSTILE_HOST_SECRET',
});

function taint(value) {
  if (Array.isArray(value)) return value.map(taint);
  if (ArrayBuffer.isView(value)) return value;
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = taint(item);
    return { ...out, ...HOSTILE };
  }
  return value;
}

const STAMP = '2026-12-09T10:00:00.000Z';

function statusRow(overrides = {}) {
  return {
    team_id: TEAM, team_name: 'Crew', state: 'online', reason: null, code: null, since: 1, member_id: ME, device_id: 'device_1',
    display_name: 'Me', label: null, role: 'member', member_state: 'active', path: 'C:\\sock', device_fingerprint: null, ...overrides,
  };
}

const member = (id, name) => ({ member_id: id, display_name: name, role: 'member', state: 'online', last_seen_at: null });

function channel(id, kind, extra = {}) {
  return {
    channel_id: id, kind, archived: false, rev: 1, last_seq: 4, floor_seq: 0, last_read_seq: 1, notify: 'all', unread: 0,
    unread_capped: false, mention: false, reads: [], pin_count: 0, ...extra,
  };
}

function overview(overrides = {}) {
  return {
    ok: true,
    channels: [
      channel(CHAN.team, 'team', { name: 'Team', topic: '', created_by: ME, archived_by: null, changes: [], unread: 2, mention: true }),
      channel(CHAN.dm, 'dm', { participants: [ME, ANA], unread: 1 }),
      channel(CHAN.project, 'project', { audience: [ME, ANA], unread: 3 }),
      channel(CHAN.sub, 'project_sub', { name: 'Design', topic: '', created_by: ME, archived_by: null, changes: [], project_id: PROJECT, audience: [ME] }),
      channel(CHAN.archived, 'channel', { name: 'Old', topic: '', created_by: ME, archived_by: ME, changes: [], archived: true, unread: 9 }),
    ],
    outbox: [],
    members: [member(ME, 'Me'), member(ANA, 'Ana'), member(BOB, 'Bob')],
    reaction_emoji: ['\u{1F44D}'],
    ...overrides,
  };
}

function projectList(overrides = {}) {
  return {
    ok: true,
    team_id: TEAM,
    projects: [
      { id: PROJECT, name: 'Apollo', root_revision: 1, role: 'writer' },
      { id: READ_PROJECT, name: 'Zeus', root_revision: 1, role: 'reader' },
    ],
    files_supported: true,
    projects_truncated: false,
    conversations: [
      {
        session_id: SESSION, title: 'Plan the launch', project_id: PROJECT, updated_at: STAMP, message_count: 3,
        waiting: { approvals: 1, questions: 0, since: STAMP },
      },
      { session_id: SESSION_TWO, title: 'Read only talk', project_id: READ_PROJECT, updated_at: STAMP },
    ],
    conversations_truncated: false,
    activity: { [SESSION]: { approvals: 1, running: true } },
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    ok: true,
    snapshot: {
      cursor: 5,
      session: { session_id: SESSION, title: 'Plan the launch', revision: 'rev_1', plan_mode: false },
      messages: [
        {
          id: 'm1', role: 'user', kind: 'team_message', content: 'hello team', timestamp: STAMP, author: { kind: 'member', member_id: ANA },
          mentions: [], refs: [], reactions: { '\u{1F44D}': [ME, ANA] }, edited_at: null, edits: [], deleted: null, reply_count: 2, last_reply_at: STAMP,
        },
        { id: 'm2', role: 'user', content: '@Jenny do it', timestamp: STAMP, turn_id: 't1', author: { kind: 'member', member_id: ANA } },
        { id: 'm3', role: 'assistant', content: 'Done', timestamp: STAMP, turn_id: 't1' },
      ],
      message_count: 3,
      has_more: true,
      next_before_message_id: 'm1',
      active_turn: { stream_id: 'stream_1', turn_id: 't1', status: 'running' },
      pending_approvals: [{
        approval_id: 'appr_1', decision_revision: 'drev_1', stream_id: 'stream_1', tool_name: 'write_file', prompter_member_id: ANA,
        call_id: 'call_1', summary: 'Write notes.md', policy_scope: 'x', policy_consequence: 'y', reason: 'z', requested_reviewer: null,
        protected_path: null,
        exact_approval: { schema_version: 1, fields: [{ name: 'path', text: 'notes.md' }, { name: 'content', text: 'hello' }], bytes: 12, sha256: 'a'.repeat(64) },
      }],
      pending_questions: [],
      receipts: [],
      live_projection: { text: 'LIVE_PROJECTION_SECRET' },
      control: { member_id: ME, expires_at: 1 },
      viewers: [ME],
      queue: [{ queue_id: QUEUE, member_id: ME, prompt: 'SECRET QUEUED PROMPT', board_id: null, attachment_ids: [], created_at: STAMP, position: 1 }],
      gpu_wait: null,
      threads: [{ root_id: 'm1', root_kind: 'message', reply_count: 2, last_reply_at: STAMP, rev: 3 }],
      parked_approvals: [{
        approval_id: 'appr_p', decision_revision: 'parked_1', stream_id: 'stream_0', call_id: 'call_0', tool_name: 'edit_file', summary: 'Edit a.js',
        prompter_member_id: ANA, requested_reviewer: null, protected_path: null, state: 'parked', decision: null, parked_at: STAMP,
        expires_at: STAMP, target_path: 'a.js',
      }],
      review: { mode: 'any_writer', sole_writer: false },
      ...overrides,
    },
  };
}

const message = (id, seq, text, extra = {}) => ({
  id, channel_id: CHAN.team, seq, rev: 1, author: { kind: 'member', member_id: ANA }, created_at: STAMP, edited_at: null, text,
  thread_root_id: null, reply_count: 0, last_reply_at: null, mentions: [], refs: [], attachments: [], edits: [], reactions: {},
  pinned: null, deleted: null, served_by: null, ...extra,
});

function defaults() {
  return {
    status: () => ({ ok: true, teams: [statusRow()], sharing: null, pools: null }),
    chatOverview: () => overview(),
    chatHistory: () => ({
      ok: true,
      messages: [
        message(MSG1, 1, 'lunch at one?', { reactions: { '\u{1F44D}': [ME] }, reply_count: 1 }),
        message(MSG2, 2, 'On it.', { author: { kind: 'jenny', member_id: ANA }, served_by: BOB, scope_note: { source: 'window', messages: 3, project_files: false } }),
      ],
      has_more: true,
    }),
    chatThread: () => ({ ok: true, root: message(MSG1, 1, 'lunch at one?'), replies: [message(MSG2, 3, 'yes', { thread_root_id: MSG1 })], has_more: false }),
    chatPost: () => ({ ok: true, entry_id: `out_${'0'.repeat(20)}` }),
    chatReact: () => ({ ok: true, rev: 4 }),
    chatDmOpen: () => ({ ok: true, channel_id: CHAN.dm }),
    projectList: () => projectList(),
    projectConversations: () => ({
      ok: true, conversations: [{ session_id: SESSION, title: 'Plan the launch', project_id: PROJECT, updated_at: STAMP, waiting: { approvals: 1, questions: 2 } }],
    }),
    conversationOpen: () => snapshot(),
    conversationClose: () => ({ ok: true }),
    conversationMessagePost: () => ({ ok: true, message_id: MSG1, revision: 'rev_2' }),
    conversationSend: () => ({ ok: true, revision: 'rev_3', turn_id: 't9' }),
    conversationQueueRemove: () => ({ ok: true, queue_id: QUEUE, size: 0, revision: 'rev_4' }),
    conversationThreadRead: (payload) => (payload.root_id
      ? {
        ok: true, rev: 1,
        thread: {
          root_id: payload.root_id, root_kind: 'message', created_at: STAMP, reply_count: 1, last_reply_at: STAMP,
          replies: [{ id: `thr_${'0'.repeat(26)}`, author: { kind: 'member', member_id: ANA }, text: 'side talk', created_at: STAMP, edited_at: null, edits: [], reactions: {}, deleted: null }],
        },
      }
      : { ok: true, rev: 1, threads: [{ root_id: 'm1', root_kind: 'message', reply_count: 1, last_reply_at: STAMP, rev: 1 }] }),
    conversationThreadPost: () => ({ ok: true, root_id: 'm1', reply_id: `thr_${'0'.repeat(26)}`, reply_count: 2, rev: 2 }),
    conversationDecide: () => ({ ok: true, revision: 'rev_5' }),
  };
}

// `answers` replaces a method's answer: a value, or a function of the payload.
function createFakeTeamService(answers = {}) {
  const table = { ...defaults(), ...answers };
  const calls = [];
  const holders = []; // the holder each call named (JB-004: Remote Control holds conversations apart from Desktop)
  const service = {
    calls,
    holders,
    set(method, answer) { table[method] = answer; },
    async handle(method, payload, options) {
      calls.push({ method, payload: JSON.parse(JSON.stringify(payload ?? null)) });
      holders.push(options?.holder);
      const answer = table[method];
      if (answer === undefined) return { ok: false, error: { code: 'invalid_request', reason: 'team_request_invalid' } };
      const value = typeof answer === 'function' ? answer(payload) : answer;
      return taint(value);
    },
  };
  return service;
}

const HOSTILE_KEYS = Object.keys(HOSTILE);
const HOSTILE_VALUES = Object.values(HOSTILE);

// Throws when a serialized answer holds a hostile field name or value.
function assertNoHostile(value, assert, label = 'answer') {
  const json = JSON.stringify(value);
  for (const key of HOSTILE_KEYS) assert.equal(json.includes(`"${key}":`), false, `${label} carries ${key}`);
  for (const secret of HOSTILE_VALUES) assert.equal(json.includes(secret), false, `${label} carries ${secret}`);
  for (const secret of ['LIVE_PROJECTION_SECRET', 'SECRET QUEUED PROMPT']) assert.equal(json.includes(secret), false, `${label} carries ${secret}`);
}

module.exports = {
  TEAM, ME, ANA, BOB, PROJECT, READ_PROJECT, SESSION, SESSION_TWO, MSG1, MSG2, QUEUE, CHAN, STAMP,
  createFakeTeamService, assertNoHostile, taint, statusRow, overview, projectList, snapshot, message, channel, member,
};
