'use strict';

// A team project's boards from a phone with Full control (row 277, G22), in the same words as the owner's own boards
// (remote-boards-adapter.js). A phone reads the board as the host has it and never holds it open, so the page on the PC
// is not touched (services/team/board-remote.js). Jenny's proposals are only ever decided by a person here.
const { remoteError } = require('./remote-errors');
const { ids, isRecord, list, line, stamp } = require('./remote-team-projection');
const { boardRefusal, projectBoard, projectProposals, changeBatch, assertEditable } = require('./remote-board-parts');

function createRemoteTeamBoards({ door, assets }) {
  const { callFull, op, assertMayWrite } = door;
  const inProject = (params, more = {}) => ({ team_id: params.team_id, project_id: params.project_id, ...more });
  const onBoard = (params, more = {}) => inProject(params, { board_id: params.board_id, ...more });
  // The host shows a member only the chats of projects they are in, and a board holds only chats of its own project.
  const shows = { seesChat: (id) => ids.session(id) !== '' };
  const row = (board) => (isRecord(board) ? { board_id: line(board.id, 80), name: line(board.name, 200), updated_at: stamp(board.updated_at) } : null);

  const listOf = async (_actor, params) => ({ boards: list((await callFull('boardList', inProject(params))).boards, 500).map(row).filter(Boolean) });

  async function read(params) {
    const answer = await callFull('boardOpen', onBoard(params));
    return isRecord(answer.board) ? answer.board : null;
  }

  async function get(_actor, params) {
    const [board, waiting] = await Promise.all([read(params), callFull('boardProposals', onBoard(params)).catch(() => null)]);
    if (!board) return { board: null, read_only: true, can_undo: false, proposals: [] };
    return {
      board: projectBoard(board, shows), read_only: false, can_undo: false,
      proposals: projectProposals(waiting?.proposals),
    };
  }

  async function create(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    return { board: row((await callFull('boardCreate', inProject(params, { name: params.name }))).board) };
  }

  const simple = (method, valueOf = () => ({})) => async (_actor, params) => {
    assertMayWrite(params.team_id, params.project_id);
    await callFull(method, onBoard(params, valueOf(params)));
    return { done: true };
  };

  async function change(actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    // Only an edit has to know what the card is; the host reads the board for every change itself.
    if (params.action === 'edit_note') {
      const board = await read(params);
      if (!board) throw boardRefusal('read_only');
      assertEditable(board, params);
    }
    await callFull('boardApply', onBoard(params, { batch: changeBatch(params) }));
    return get(actor, params);
  }

  async function decide(actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    await callFull(params.accept ? 'boardProposalAccept' : 'boardProposalReject', onBoard(params, {
      proposal_id: params.proposal_id, ...(params.n === undefined ? {} : { n: params.n }),
    }));
    return get(actor, params);
  }

  async function picture(actor, params) {
    const read = await callFull('boardAssetRead', onBoard(params, { asset: params.picture }));
    if (!read.bytes || typeof read.mime !== 'string') throw remoteError('not_found', 'picture');
    return assets.stage(actor, { bytes: Buffer.from(read.bytes), name: 'picture', mime: read.mime });
  }

  return Object.freeze({
    'team.boards.list': op(listOf), 'team.board.get': op(get), 'team.board.create': op(create),
    'team.board.rename': op(simple('boardRename', (params) => ({ name: params.name }))),
    'team.board.delete': op(simple('boardDelete')), 'team.board.restore': op(simple('boardRestore')),
    'team.board.change': op(change), 'team.board.decide': op(decide), 'team.board.picture': op(picture),
  });
}

module.exports = { createRemoteTeamBoards };
