'use strict';

// Team boards for Remote Control (row 277): the same `team.board…` methods with nothing held open. A phone reads the
// host's document, sends one batch and goes, so the board client the Board page has open, its queue and its pointers
// are not touched. The host lets only a device that is looking at a board decide a proposal, so the look is said first
// and taken back after, unless the page on this PC has the board open.

const model = require('../boards/board-model');
const { invalidRequest, teamFailure } = require('./team-errors');

// What needs a board held open on this PC, or a look at it. Anything else is one plain command.
const HELD_BOARD_METHODS = new Set(['boardOpen', 'boardClose', 'boardApply', 'boardCursor', 'boardLock', 'boardUnlock',
  'boardProposalAccept', 'boardProposalReject']);

const isRev = (value) => Number.isSafeInteger(value) && value >= 0;
const failed = () => teamFailure('CONNECTION_FAILED', 'team_unavailable');

/**
 * read(): the host's snapshot answer. send(operation, params): one host command. plain(method, value): a listed host
 * command with its answer rebuilt. isOpenHere(): whether the page on this PC has the board open.
 */
async function remoteBoardCall(method, value, { read, send, plain, isOpenHere }) {
  const where = { project_id: value.project_id, board_id: value.board_id };
  const ask = async (work) => { try { return (await work()) || failed(); } catch { return failed(); } };

  if (method === 'boardOpen') {
    const answer = await ask(read);
    if (answer.ok !== true) return answer;
    if (answer.read_only === true) return { ok: true, board: null, read_only: true };
    const checked = model.normalizeBoard(answer.board);
    if (checked.ok !== true || checked.board.id !== value.board_id || checked.board.project_id !== value.project_id) {
      return teamFailure('CONNECTION_FAILED', 'team_response_invalid');
    }
    return { ok: true, board: checked.board, read_only: false };
  }
  if (method === 'boardApply') {
    const answer = await ask(() => send('team.board.apply', { ...where, batch: value.batch }));
    if (answer.ok !== true) return answer;
    return isRev(answer.rev) ? { ok: true, rev: answer.rev } : teamFailure('CONNECTION_FAILED', 'team_response_invalid');
  }
  if (method === 'boardProposalAccept' || method === 'boardProposalReject') {
    const seen = await ask(() => send('team.board.view', where));
    if (seen.ok !== true) return seen;
    try { return await plain(method, value); } finally {
      if (!isOpenHere()) void send('team.board.leave', where).catch(() => {});
    }
  }
  return invalidRequest('team_board_not_open');
}

module.exports = { HELD_BOARD_METHODS, remoteBoardCall };
