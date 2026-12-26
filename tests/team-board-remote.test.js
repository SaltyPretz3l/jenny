'use strict';

// new-test-file: team boards for Remote Control (row 277, services/team/board-remote.js); tests/team-board-ipc.test.js is
// at the line cap. A phone reads and changes a board with nothing held open here.

const assert = require('node:assert/strict');
const test = require('node:test');

const model = require('../services/boards/board-model');
const { hostFailure } = require('../server/api-contract');
const { createTeamBoardClients } = require('../services/team/team-board-clients');

const TEAM = `team_${'a'.repeat(32)}`;
const PROJECT = `project_${'b'.repeat(32)}`;
const BOARD = 'board_00000000-0000-4000-8000-000000000001';
const AT = { team_id: TEAM, project_id: PROJECT, board_id: BOARD };
const BATCH = { batch_id: 'b-1', ops: [] };
const NOW = '2026-12-24T09:00:00.000Z';

function setup({ snapshot } = {}) {
  const calls = [];
  const answers = { 'team.board.view': { ok: true }, 'team.board.leave': { ok: true }, 'team.board.apply': { ok: true, rev: 4, extra: 1 } };
  const board = model.createBoard({ id: BOARD, project_id: PROJECT, name: 'Plan', now: NOW }).board;
  const manager = {
    snapshot: () => ({ state: 'online', member_state: 'active', member_id: 'member_me', role: 'member' }),
    onEvent: () => () => {},
    async command(operation, params) { calls.push([operation, params]); const answer = answers[operation]; if (answer instanceof Error) throw answer; return answer; },
    borrow: () => ({ online: true, ensureClient: async () => null,
      link: { client: {}, session: { boardSnapshot: async () => snapshot ?? { ok: true, board } } } }),
  };
  const boards = createTeamBoardClients({ managerOf: () => manager, timers: { setTimeout: (body, ms) => setTimeout(body, ms).unref(), clearTimeout } });
  const remote = (method, more = {}) => boards.call(method, { ...AT, ...more }, { holder: 'remote' });
  return { answers, boards, calls, remote };
}

test('a phone reads the host\'s board and holds nothing open; a board that is not the one asked for is refused', async () => {
  const s = setup();
  const opened = await s.remote('boardOpen');
  assert.deepEqual([opened.ok, opened.board.id, opened.read_only], [true, BOARD, false]);
  assert.deepEqual([s.calls, s.boards.resources().boards], [[], 0]);
  assert.deepEqual(await setup({ snapshot: { ok: true, read_only: true, rev: 1 } }).remote('boardOpen'), { ok: true, board: null, read_only: true });
  const other = model.createBoard({ id: 'board_00000000-0000-4000-8000-000000000009', project_id: PROJECT, name: 'x', now: NOW }).board;
  assert.equal((await setup({ snapshot: { ok: true, board: other } }).remote('boardOpen')).error.reason, 'team_response_invalid');
  assert.equal((await setup({ snapshot: hostFailure('forbidden', 'team_board_not_found', 'r') }).remote('boardOpen')).error.reason, 'team_board_not_found');
  for (const method of ['boardCursor', 'boardLock', 'boardUnlock', 'boardClose']) assert.equal((await s.remote(method)).error.reason, 'team_board_not_open', method);
});

test('a change is one batch, waited for, and its refusal keeps the board\'s own words', async () => {
  const s = setup();
  assert.deepEqual(await s.remote('boardApply', { batch: BATCH }), { ok: true, rev: 4 });
  assert.deepEqual(s.calls, [['team.board.apply', { project_id: PROJECT, board_id: BOARD, batch: BATCH }]]);
  s.answers['team.board.apply'] = { ...hostFailure('conflict', 'team_board_refused', 'r'), board: { reason: 'stale', index: 0 } };
  assert.equal((await s.remote('boardApply', { batch: BATCH })).board.reason, 'stale');
  s.answers['team.board.apply'] = new Error('reset');
  assert.equal((await s.remote('boardApply', { batch: BATCH })).error.reason, 'team_unavailable');
});

test('a proposal is decided while the host sees this PC look at the board, and the look ends unless the page has it open', async () => {
  const s = setup();
  s.answers['team.board.proposal.reject'] = hostFailure('forbidden', 'team_board_proposal_closed', 'r');
  assert.equal((await s.remote('boardProposalReject', { proposal_id: 'p1', n: 2 })).error.reason, 'team_board_proposal_closed');
  assert.deepEqual(s.calls.map(([operation]) => operation), ['team.board.view', 'team.board.proposal.reject', 'team.board.leave']);
  assert.deepEqual(s.calls[1][1], { project_id: PROJECT, board_id: BOARD, proposal_id: 'p1', n: 2 });
  await s.boards.call('boardOpen', AT);
  s.calls.length = 0;
  await s.remote('boardProposalReject', { proposal_id: 'p1' });
  assert.equal(s.calls.some(([operation]) => operation === 'team.board.leave'), false, 'the page on the PC is still looking');
  s.answers['team.board.view'] = hostFailure('forbidden', 'team_board_not_found', 'r');
  s.calls.length = 0;
  assert.equal((await s.remote('boardProposalAccept', { proposal_id: 'p1' })).error.reason, 'team_board_not_found');
  assert.deepEqual(s.calls.map(([operation]) => operation), ['team.board.view'], 'nothing is decided unseen');
  s.boards.stopAll();
});
