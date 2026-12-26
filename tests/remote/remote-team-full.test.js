'use strict';

// new-test-file: running a team from a phone with Full control (row 277, Wave 5, G22 and G23); remote-team-proxy.test.js
// is at the line cap and holds the conversation subset every phone has. Every call goes through the real router,
// schemas and levels, and every payload is checked against Desktop's own team method table.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const model = require('../../services/boards/board-model');
const { createRemoteAssets } = require('../../services/remote/remote-assets');
const { createRemoteCommandRouter } = require('../../services/remote/remote-command-router');
const { OPERATION_SCHEMAS } = require('../../services/remote/remote-contracts');
const { TEAM_FULL_OPERATION_SCHEMAS } = require('../../services/remote/remote-contracts-team-full');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { createRemoteTeamAdapters } = require('../../services/remote/remote-team-adapters');
const { ALLOWED_TEAM_METHODS, FULL_TEAM_METHODS } = require('../../services/remote/remote-team-methods');
const { createRemoteTeamProxy } = require('../../services/remote/remote-team-proxy');
const { validatePayload } = require('../../services/team/ipc-methods');
const {
  TEAM, ME, ANA, BOB, PROJECT, READ_PROJECT, SESSION, MSG1, CHAN, STAMP, createFakeTeamService, assertNoHostile, statusRow, message, overview, projectList,
} = require('./helpers/fake-team-service');

const PHONE = createDeviceActor({ deviceId: `rdev_${'A'.repeat(16)}`, transport: 'loopback_https', sessionEpoch: 'e1' });
const NEW = 'member_new';
const BOARD = 'board_00000000-0000-4000-8000-000000000001';
const CARD = '00000000-0000-4000-8000-000000000002';
const FILE = `att_${'0'.repeat(25)}1`;
const SUGGESTION = `sug_${'0'.repeat(25)}1`;
const PICTURE = 'a'.repeat(64);
const refusal = (reason, more = {}) => ({ ok: false, error: { code: 'forbidden', reason }, ...more });

const TICKET = {
  number: 7, rev: 3, title: 'Fix login', state: 'doing', assignee: ANA, label: 'bug', due: '2026-12-30', created_by: ME, created_at: STAMP,
  updated_at: STAMP, closed_at: null, comments: 1, suggested: false, following: true, news: { seq: 2 },
};
const WHOLE = {
  ...TICKET, text: 'It\nfails', source: null, chats: [{ session_id: SESSION, title: 'Chat' }, { gone: true }],
  suggestion: { id: SUGGESTION, state: 'review', because: 'Tests pass' }, more: false,
  activity: [{ kind: 'comment', by: ANA, at: STAMP, text: 'On it' }, { kind: 'state', by: ME, at: STAMP, to: 'doing' }],
};

function boardDocument() {
  const board = model.createBoard({ id: BOARD, project_id: PROJECT, name: 'Plan', now: STAMP }).board;
  return model.applyBatch(board, { batch_id: 'b-1', board_id: BOARD, actor: 'owner', ops: [
    { op: 'card.add', card: { id: CARD, kind: 'note', x: 0, y: 0, data: { text: 'Hello' } } }] }, { now: STAMP }).board;
}

function answers() {
  const rows = [
    { member_id: ME, display_name: 'Me', role: 'owner', state: 'active' }, { member_id: ANA, display_name: 'Ana', role: 'member', state: 'active' },
    { member_id: BOB, display_name: 'Bob', role: 'read_only', state: 'revoked' }, { member_id: NEW, display_name: 'New', role: 'member', state: 'pending' },
  ];
  return {
    status: () => ({ ok: true, teams: [statusRow({ role: 'owner' })] }),
    members: () => ({ ok: true, members: rows }),
    inviteList: () => ({ ok: true, invites: [{ invite_id: 'invite_1', kind: 'new_member', role: 'member', member_id: null, created_at: 5, expires_at: 9 },
      { invite_id: 'invite_2', kind: 'add_device', role: 'member', member_id: ME, created_at: 5, expires_at: 9 }] }),
    projectMembers: () => ({ ok: true, members: [{ member_id: ME, role: 'admin' }, { member_id: ANA, role: 'reader' }] }),
    projectCreate: () => ({ ok: true, project_id: PROJECT }),
    conversationCreate: () => ({ ok: true, session: { session_id: SESSION } }),
    projectRules: () => ({ ok: true, project_id: PROJECT, revision: 1, open_request_count: 1,
      rules: [{ rule_seq: 1, tool_name: 'edit_file', folder: 'src', set_by: ME, set_at: 1, use_count: 4, last_used_at: 2, confirmed_at: 1 }],
      requests: [{ request_seq: 3, tool_name: 'write_file', asker_member_id: ANA, asked_at: 8, state: 'open' }, { request_seq: 2, tool_name: 'write_file', asker_member_id: ANA, asked_at: 7, state: 'declined' }] }),
    ticketsMine: () => ({ ok: true, tickets: [{ ...TICKET, project_id: PROJECT }], partial: false }),
    ticketsList: () => ({ ok: true, tickets: [TICKET], next: 'cur_1', counts: { todo: 1, doing: 2, review: 0, done: 4, wont: 0 }, labels: ['bug'] }),
    ticketGet: () => ({ ok: true, ticket: WHOLE }), ticketCreate: () => ({ ok: true, ticket: WHOLE }), ticketUpdate: () => ({ ok: true, ticket: WHOLE }),
    ticketComment: () => ({ ok: true, ticket: WHOLE }), ticketRestore: () => ({ ok: true, ticket: WHOLE }), ticketFollow: () => ({ ok: true, following: false }),
    boardList: () => ({ ok: true, boards: [{ id: BOARD, name: 'Plan', rev: 1, updated_at: STAMP }] }),
    boardCreate: () => ({ ok: true, board: { id: BOARD, name: 'Plan', rev: 0 } }),
    boardOpen: () => ({ ok: true, board: boardDocument(), read_only: false }), boardApply: () => ({ ok: true, rev: 2 }),
    boardProposals: () => ({ ok: true, proposals: [{ id: 'p1', sessionId: SESSION, open: true, changes: [{ n: 1, type: 'note', class: 'addition', state: 'pending', summary: { path: 'src/a.js' } }] }] }),
    boardAssetRead: () => ({ ok: true, bytes: Buffer.from('png'), mime: 'image/png' }),
    chatUpload: () => ({ ok: true, attachment: { id: FILE, name: 'a.bin', mime: 'application/octet-stream', size_bytes: 3, kind: 'file' } }),
    chatPost: () => ({ ok: true, message_id: MSG1 }),
    chatAttachmentImage: () => ({ ok: true, data_url: `data:image/png;base64,${Buffer.from('png').toString('base64')}` }),
    chatAttachmentText: () => ({ ok: true, text: 'line', truncated: false, total_bytes: 4 }),
    ...Object.fromEntries(['memberAdmit', 'memberSetRole', 'memberRevoke', 'inviteRevoke', 'projectRename', 'projectDelete', 'projectAddMember', 'projectSetMember',
      'projectRemoveMember', 'conversationRename', 'conversationDelete', 'conversationMessageReact', 'projectRuleAdd', 'projectRuleRemove', 'projectRuleAnswer',
      'ticketSeen', 'ticketDelete', 'ticketSuggestion', 'boardRename', 'boardDelete', 'boardRestore', 'boardProposalAccept', 'boardProposalReject'].map((name) => [name, () => ({ ok: true })])),
  };
}

function setup(extra = {}, { full = 'on', checked = true } = {}) {
  const service = createFakeTeamService({ ...answers(), ...extra });
  const handle = service.handle.bind(service);
  const raw = [];
  service.handle = (method, payload, options) => { raw.push([method, payload]); return handle(method, payload, options); };
  const access = { state: full, checked, used: [] };
  const proxy = createRemoteTeamProxy({ getService: () => service });
  const assets = createRemoteAssets({ backendService: { featureFlags: {} } });
  const router = createRemoteCommandRouter({
    handlers: { ...proxy.handlers, ...createRemoteTeamAdapters({ door: proxy.door, assets }).handlers },
    fullControl: { stateFor: () => access.state, isChecked: () => access.checked, noteUse: (_actor, action) => access.used.push(action) },
  });
  let at = 0;
  const send = async (operation, params) => (await router.dispatch(PHONE, { v: 1, request_id: `req_${String(++at).padStart(8, '0')}`, operation, params })).data;
  const run = async (operation, params) => { try { return await send(operation, params); } catch (err) { if (!err.reason) throw err; return `${err.reason}/${err.detail}`; } };
  const called = () => service.calls.map((call) => [call.method, call.payload]);
  const clear = () => { service.calls.length = 0; raw.length = 0; };
  return { service, raw, access, assets, run, called, clear };
}

const T = { team_id: TEAM };
const P = { ...T, project_id: PROJECT };
const N = { ...P, number: 7 };
const B = { ...P, board_id: BOARD };
// [command, its params, the changing calls it must make, each with its payload beyond the team].
const CASES = [
  ['team.members.list', T, []],
  ['team.member.admit', { ...T, member_id: NEW }, [['memberAdmit', { member_id: NEW }]]],
  ['team.member.set_role', { ...T, member_id: ANA, role: 'read_only' }, [['memberSetRole', { member_id: ANA, role: 'read_only' }]]],
  ['team.member.remove', { ...T, member_id: ANA }, [['memberRevoke', { member_id: ANA }]]],
  ['team.invite.cancel', { ...T, invite_id: 'invite_1' }, [['inviteRevoke', { invite_id: 'invite_1' }]]],
  ['team.project.create', { ...T, name: 'New one' }, [['projectCreate', { name: 'New one' }]]],
  ['team.project.rename', { ...P, name: 'Other' }, [['projectRename', { project_id: PROJECT, name: 'Other' }]]],
  ['team.project.delete', P, [['projectDelete', { project_id: PROJECT }]]],
  ['team.project.members', P, []],
  ['team.project.conversation.create', { ...P, title: 'Talk' }, [['conversationCreate', { project_id: PROJECT, title: 'Talk' }]]],
  ['team.project.conversation.rename', { ...P, session_id: SESSION, title: 'Talk' }, [['conversationRename', { session_id: SESSION, title: 'Talk' }]]],
  ['team.project.conversation.delete', { ...P, session_id: SESSION }, [['conversationDelete', { session_id: SESSION }]]],
  ['team.project.message.react', { ...P, session_id: SESSION, message_id: 'm1', emoji: '✅', on: true },
    [['conversationMessageReact', { project_id: PROJECT, session_id: SESSION, message_id: 'm1', key: '✅', on: true }]]],
  ['team.project.rules.list', P, []],
  ['team.project.rules.add', { ...P, tool: 'edit_file', folder: 'src' }, [['projectRuleAdd', { project_id: PROJECT, tool_name: 'edit_file', folder: 'src' }]]],
  ['team.project.rules.add', { ...P, tool: 'edit_file', folder: null }, [['projectRuleAdd', { project_id: PROJECT, tool_name: 'edit_file', folder: null }]]],
  ['team.project.rules.remove', { ...P, rule: 1 }, [['projectRuleRemove', { project_id: PROJECT, rule_seq: 1 }]]],
  ['team.project.rules.answer', { ...P, request: 3, allow: true }, [['projectRuleAnswer', { project_id: PROJECT, request_seq: 3, outcome: 'allow' }]]],
  ['team.project.rules.answer', { ...P, request: 3, allow: false, reason: 'Not yet' }, [['projectRuleAnswer', { project_id: PROJECT, request_seq: 3, outcome: 'decline', reason: 'Not yet' }]]],
  ['team.tickets.mine', T, []],
  ['team.tickets.list', { ...P, group: 'open', find: 'login', cursor: 'cur_1' }, []],
  ['team.ticket.get', N, [['ticketSeen', { project_id: PROJECT, number: 7 }]]],
  ['team.ticket.create', { ...P, title: 'New', text: '', assignee: null, due: '2026-12-31' }, [['ticketCreate', { project_id: PROJECT, title: 'New', text: '', assignee: null, due: '2026-12-31' }]]],
  ['team.ticket.update', { ...N, revision: 3, state: 'done', label: null }, [['ticketUpdate', { project_id: PROJECT, number: 7, expected_rev: 3, state: 'done', label: null }]]],
  ['team.ticket.comment', { ...N, text: 'Good' }, [['ticketComment', { project_id: PROJECT, number: 7, text: 'Good' }]]],
  ['team.ticket.follow', { ...N, on: false }, [['ticketFollow', { project_id: PROJECT, number: 7, on: false }]]],
  ['team.ticket.delete', { ...N, revision: 3 }, [['ticketDelete', { project_id: PROJECT, number: 7, expected_rev: 3 }]]],
  ['team.ticket.restore', N, [['ticketRestore', { project_id: PROJECT, number: 7 }]]],
  ['team.ticket.decide', { ...P, suggestion_id: SUGGESTION, accept: false }, [['ticketSuggestion', { project_id: PROJECT, id: SUGGESTION, decision: 'dismiss' }]]],
  ['team.boards.list', P, []],
  ['team.board.get', B, []],
  ['team.board.create', { ...P, name: 'Plan' }, [['boardCreate', { project_id: PROJECT, name: 'Plan' }]]],
  ['team.board.rename', { ...B, name: 'Plan' }, [['boardRename', { project_id: PROJECT, board_id: BOARD, name: 'Plan' }]]],
  ['team.board.delete', B, [['boardDelete', { project_id: PROJECT, board_id: BOARD }]]],
  ['team.board.restore', B, [['boardRestore', { project_id: PROJECT, board_id: BOARD }]]],
  ['team.board.change', { ...B, action: 'remove', card_id: CARD, content_rev: 0 }, 'boardApply'],
  ['team.board.decide', { ...B, proposal_id: 'p1', accept: true }, [['boardProposalAccept', { project_id: PROJECT, board_id: BOARD, proposal_id: 'p1' }]]],
  ['team.board.decide', { ...B, proposal_id: 'p1', accept: false, n: 1 }, [['boardProposalReject', { project_id: PROJECT, board_id: BOARD, proposal_id: 'p1', n: 1 }]]],
  ['team.board.picture', { ...B, picture: PICTURE }, []],
  ['team.channel.file', { ...T, channel_id: CHAN.team, file_id: FILE, name: 'a.png' }, []],
];
const READS = new Set(['status', 'chatOverview', 'projectList', 'members', 'inviteList', 'projectMembers', 'projectRules', 'ticketsMine', 'ticketsList', 'ticketGet',
  'boardList', 'boardOpen', 'boardProposals', 'boardAssetRead', 'chatAttachmentImage', 'chatAttachmentText']);

test('each command makes exactly its changing calls, in payloads Desktop itself takes, and hands on nothing it was not asked for', async () => {
  const seen = new Set(['team.channel.send_files', 'team.project.member_set']); // their own tests below
  for (const [operation, params, expected] of CASES) {
    const t = setup();
    const answer = await t.run(operation, params);
    assert.equal(typeof answer, 'object', `${operation}: ${answer}`);
    seen.add(operation);
    // A proposal may name a file of the project; the fake puts its hostile `path` there too.
    if (operation.startsWith('team.board.')) for (const row of answer.proposals || []) for (const change of row.changes) delete change.summary.path;
    assertNoHostile(answer, assert, operation);
    for (const [method, payload] of t.raw) {
      assert.ok(ALLOWED_TEAM_METHODS.has(method) || FULL_TEAM_METHODS.has(method), method);
      const checked = validatePayload(method, payload);
      if (method !== 'boardApply') assert.equal(checked.ok, true, `${operation} -> ${method} ${JSON.stringify(payload)}`);
    }
    const changes = t.called().filter(([method]) => !READS.has(method));
    if (typeof expected === 'string') assert.deepEqual(changes.map(([method]) => method), [expected], operation);
    else assert.deepEqual(changes, expected.map(([method, payload]) => [method, { ...T, ...payload }]), operation);
  }
  assert.deepEqual([...seen].sort(), Object.keys(TEAM_FULL_OPERATION_SCHEMAS).sort(), 'every command of the wave is here');
});

test('a phone without Full control gets none of it, and who is in the team needs the check', async () => {
  const off = setup({}, { full: 'off' });
  for (const [operation, params] of CASES) assert.equal(await off.run(operation, params), 'desktop_only/full_off', operation);
  assert.deepEqual(off.called(), []);
  const unchecked = setup({}, { checked: false });
  const asked = [];
  for (const [operation, params] of CASES) if (await unchecked.run(operation, params) === 'check_needed/null') asked.push(operation);
  assert.deepEqual([...new Set(asked)].sort(), ['team.member.admit', 'team.member.remove', 'team.member.set_role', 'team.project.conversation.delete',
    'team.project.delete', 'team.project.rules.add', 'team.project.rules.answer']);
});

test('invites and keys: a phone can cancel an invite and has no word for making or reading one', async () => {
  for (const operation of ['team.invite.create', 'team.invite.reveal', 'team.reconnect.code', 'team.export', 'team.restore', 'team.delete', 'team.host.stop']) {
    assert.equal(Object.hasOwn(OPERATION_SCHEMAS, operation), false);
    assert.equal(await setup().run(operation, T), 'desktop_only/team_admin', operation);
  }
  for (const method of ['inviteCreate', 'inviteReveal', 'reconnectCode', 'teamReconnectCode', 'hostReconnectCode', 'hostStop', 'exportTeam', 'removeTeam', 'pairOpen']) {
    assert.equal(ALLOWED_TEAM_METHODS.has(method) || FULL_TEAM_METHODS.has(method), false, method);
  }
  const { members, invites, can_manage } = await setup().run('team.members.list', T);
  assert.deepEqual(members.map((row) => [row.name, row.state, row.me]), [['Me', 'active', true], ['Ana', 'active', false], ['New', 'pending', false]]);
  assert.deepEqual([can_manage, invites], [true, [{ invite_id: 'invite_1', role: 'member', created_at: 5, expires_at: 9 }]]);
  const member = setup({ status: () => ({ ok: true, teams: [statusRow()] }) });
  assert.deepEqual([(await member.run('team.members.list', T)).can_manage, member.called().some(([method]) => method === 'inviteList')], [false, false]);
});

test('a role in a project becomes the add, the change or the removal Desktop has for it', async () => {
  for (const [member_id, role, expected] of [
    [ANA, 'writer', ['projectSetMember', { project_id: PROJECT, member_id: ANA, role: 'writer' }]],
    [ANA, 'none', ['projectRemoveMember', { project_id: PROJECT, member_id: ANA }]],
    [ANA, 'reader', null],
  ]) {
    const t = setup();
    await t.run('team.project.member_set', { ...P, member_id, role });
    assert.deepEqual(t.called().filter(([method]) => !READS.has(method)), expected ? [[expected[0], { ...T, ...expected[1] }]] : [], role);
  }
  const added = setup({ projectMembers: () => ({ ok: true, members: [{ member_id: ME, role: 'admin' }] }) });
  await added.run('team.project.member_set', { ...P, member_id: ANA, role: 'reader' });
  assert.ok(added.called().some(([method]) => method === 'projectAddMember'));
  assert.equal(await setup().run('team.project.member_set', { ...P, member_id: 'member_gone', role: 'reader' }), 'not_found/null');
});

test('a reader of a project is refused before the host is asked', async () => {
  const t = setup();
  await t.run('team.projects.list', T);
  t.clear();
  const inReadOnly = { ...T, project_id: READ_PROJECT };
  assert.equal(await t.run('team.ticket.create', { ...inReadOnly, title: 'x', text: '' }), 'desktop_only/team_read_only');
  assert.equal(await t.run('team.board.create', { ...inReadOnly, name: 'x' }), 'desktop_only/team_read_only');
  assert.deepEqual(t.called(), []);
});

test('a ticket is rebuilt field by field, and a changed one is not written over', async () => {
  const t = setup();
  const handle = t.service.handle;
  // The fake adds a field named `path` to every row, so the files of a ticket are read without it.
  t.service.handle = async (method, ...rest) => {
    const answer = await handle(method, ...rest);
    return method === 'ticketGet' ? { ...answer, ticket: { ...answer.ticket, work: [{ path: 'src/a.js' }, { path: 'src/a.js' }] } } : answer;
  };
  const { ticket } = await t.run('team.ticket.get', N);
  assert.deepEqual([ticket.number, ticket.revision, ticket.assignee_name, ticket.text, ticket.files, ticket.chats, ticket.news],
    [7, 3, 'Ana', 'It\nfails', ['src/a.js'], [{ session_id: SESSION, title: 'Chat' }], true]);
  assert.deepEqual(ticket.activity.map((entry) => [entry.kind, entry.text || entry.to]), [['comment', 'On it'], ['state', 'doing']]);
  const stale = setup({ ticketUpdate: () => refusal('team_ticket_conflict') });
  assert.equal(await stale.run('team.ticket.update', { ...N, revision: 2, state: 'done' }), 'stale_approval/ticket_conflict');
  assert.equal(await stale.run('team.ticket.update', { ...N, revision: 2 }), 'invalid_request/bad_params');
  const listed = await setup().run('team.tickets.list', { ...P, group: 'open' });
  assert.deepEqual([listed.counts, listed.next, listed.labels], [{ open: 3, done: 4, wont: 0 }, 'cur_1', ['bug']]);
});

test('what the host refuses is said in one closed word', async () => {
  for (const [method, reason, operation, params, said] of [
    ['memberSetRole', 'team_last_owner', 'team.member.set_role', { ...T, member_id: ME, role: 'member' }, 'invalid_request/last_owner'],
    ['projectDelete', 'team_project_busy', 'team.project.delete', P, 'invalid_request/project_busy'],
    ['projectDelete', 'team_forbidden', 'team.project.delete', P, 'desktop_only/team_refused'],
    ['ticketsMine', 'team_tickets_off', 'team.tickets.mine', T, 'invalid_request/tickets_off'],
    ['ticketGet', 'team_ticket_not_found', 'team.ticket.get', N, 'not_found/null'],
    ['boardProposalAccept', 'team_board_proposal_closed', 'team.board.decide', { ...B, proposal_id: 'p1', accept: true }, 'stale_approval/board_proposal_closed'],
    ['members', 'team_not_connected', 'team.members.list', T, 'team_unavailable/null'],
  ]) assert.equal(await setup({ [method]: () => refusal(reason) }).run(operation, params), said, reason);
  const stale = setup({ boardApply: () => refusal('team_board_refused', { board: { reason: 'stale', detail: null, limit: null, index: 0 } }) });
  assert.equal(await stale.run('team.board.change', { ...B, action: 'move', card_id: CARD, geo_rev: 0, x: 1, y: 1 }), 'stale_approval/card_changed');
});

test('a board a phone changes: one operation on the revision it saw, a note only where it is one', async () => {
  const t = setup();
  const { board, proposals, can_undo } = await t.run('team.board.get', B);
  assert.deepEqual([board.cards[0].text, proposals[0].changes[0].adds, can_undo], ['Hello', true, false]);
  await t.run('team.board.change', { ...B, action: 'edit_note', card_id: CARD, content_rev: board.cards[0].content_rev, text: 'Bye' });
  const { batch } = t.raw.find(([method]) => method === 'boardApply')[1];
  assert.deepEqual(batch.ops, [{ op: 'card.edit', id: CARD, content_rev: board.cards[0].content_rev, data: { text: 'Bye' } }]);
  assert.equal(await t.run('team.board.change', { ...B, action: 'edit_note', card_id: crypto.randomUUID(), content_rev: 0, text: 'x' }), 'not_found/card');
  const unreadable = setup({ boardOpen: () => ({ ok: true, board: null, read_only: true }) });
  assert.deepEqual(await unreadable.run('team.board.get', B), { board: null, read_only: true, can_undo: false, proposals: [] });
  assert.equal(await unreadable.run('team.board.change', { ...B, action: 'edit_note', card_id: CARD, content_rev: 0, text: 'x' }), 'invalid_request/board_read_only');
});

test('files in a post: uploaded one by one, posted once, and let go even when refused; too large is never held', async () => {
  const t = setup();
  const upload = (bytes, name = 'a.bin') => t.assets.upload(PHONE, { kind: 'raw', name, scope: 'team_file', targetId: '' }, bytes).asset_id;
  const post = (asset_ids, more = {}) => t.run('team.channel.send_files', { ...T, channel_id: CHAN.team, text: 'See @Jenny', asset_ids, ...more });
  const both = [upload(Buffer.from([0, 1, 2])), upload(Buffer.from('two'), 'b.txt')];
  assert.deepEqual(await post(both), { message_id: MSG1 });
  const sent = t.raw.filter(([method]) => method === 'chatUpload').map(([, payload]) => payload);
  assert.deepEqual(sent.map((payload) => [payload.name, [...payload.bytes].length]), [['a.bin', 3], ['b.txt', 3]]);
  for (const payload of sent) assert.equal(validatePayload('chatUpload', payload).ok, true, 'Desktop takes the upload');
  const posted = t.raw.find(([method]) => method === 'chatPost')[1];
  assert.equal(posted.text, 'See <@jenny>');
  assert.equal(posted.attachment_ids.length, 2);
  assert.equal(await post(both), 'not_found/upload', 'an upload is used once');
  t.clear();
  assert.throws(() => upload(Buffer.alloc(4 * 1024 * 1024 + 1)), { reason: 'payload_too_large' });
  assert.equal(await t.run('team.channel.send_files', { ...T, channel_id: CHAN.dm, text: '<@jenny> hi', asset_ids: [upload(Buffer.from('x'))] }), 'invalid_request/jenny_not_in_dm');
  assert.deepEqual(t.called(), []);
  assert.equal(t.assets.size(), 0, 'a refused post leaves nothing on the PC');
  // A project file may be far larger than a post takes, so one never stands in for the other.
  const large = t.assets.upload(PHONE, { kind: 'raw', name: 'a.bin', scope: 'project_file', targetId: '' }, Buffer.alloc(4 * 1024 * 1024 + 1)).asset_id;
  assert.equal(await post([large]), 'not_found/upload');
  assert.deepEqual(t.called(), []);
});

test('a chat is renamed or deleted only in the project it is in', async () => {
  const t = setup();
  assert.equal(await t.run('team.project.conversation.delete', { ...P, project_id: 'project_other', session_id: SESSION }), 'not_found/chat');
  assert.equal(t.called().some(([method]) => method === 'conversationDelete'), false);
});

test('a post names its files, and one opens as a picture, as text, or on the PC', async () => {
  const withFile = message(MSG1, 1, 'Look', { attachments: [{ id: FILE, name: 'plan.png', mime: 'image/png', size_bytes: 12, kind: 'image' }, { id: 'bad', name: 'x' }] });
  const t = setup({ chatHistory: () => ({ ok: true, messages: [withFile], has_more: false }) });
  assert.deepEqual((await t.run('team.channel.messages', { ...T, channel_id: CHAN.team })).messages[0].files, [{ file_id: FILE, name: 'plan.png', size: 12, image: true }]);
  const open = (name) => t.run('team.channel.file', { ...T, channel_id: CHAN.team, file_id: FILE, name });
  const picture = await open('plan.png');
  assert.equal(picture.kind, 'image');
  assert.equal((await t.assets.read(PHONE, picture.asset_id)).bytes.toString(), 'png');
  assert.deepEqual(await open('notes.md'), { kind: 'text', text: 'line', truncated: false });
  t.service.set('chatAttachmentText', refusal('team_attachment_not_text'));
  assert.deepEqual(await open('setup.exe'), { kind: 'other' });
});

test('who may see what follows the shared facts: a new project is read again after it is made', async () => {
  const t = setup({ projectList: () => projectList(), chatOverview: () => overview() });
  await t.run('team.projects.list', T);
  await t.run('team.project.create', { ...T, name: 'x' });
  t.clear();
  await t.run('team.tickets.mine', T);
  assert.ok(t.called().some(([method]) => method === 'projectList'));
});
