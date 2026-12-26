'use strict';

// The owner's own boards from a phone with Full control (row 277, G24): the lists, one board with its pictures, simple
// changes, and Jenny's proposals. Every change goes through the board service the Board page uses, so its history,
// limits and Undo are the PC's. Exporting and importing a board stay on the PC.
const { remoteError } = require('./remote-errors');
const { cleanText } = require('./remote-snapshot-projector');
const {
  boardRefusal, projectBoard, projectProposals, changeBatch, assertEditable,
} = require('./remote-board-parts');

function createRemoteBoardsAdapter({ backendService, sessionAccess, assets } = {}) {
  if (!backendService || !sessionAccess || !assets) throw new TypeError('the boards adapter needs the backend, session access and the assets');
  const seesChat = (id) => sessionAccess.isVisible(id);

  // Made by the main process after Remote Control, so read on each call; null while boards are off.
  function boards() {
    const service = backendService.getBoardService?.() || null;
    if (!service) throw boardRefusal('disabled');
    return service;
  }

  async function ok(pending) {
    const answer = await pending;
    if (answer?.ok !== true) throw boardRefusal(answer?.reason);
    return answer;
  }

  const row = (board) => ({ board_id: board.id, name: cleanText(board.name, 200), updated_at: cleanText(board.updated_at, 40) });

  async function requireProject(projectId) {
    if (projectId !== 'project_general' && !backendService.projectService?.get?.(projectId)) throw remoteError('not_found');
  }

  async function list(_actor, params) {
    await requireProject(params.project_id);
    return { boards: (await ok(boards().list({ projectId: params.project_id }))).boards.map(row) };
  }

  async function get(_actor, params) {
    const answer = await ok(boards().get({ boardId: params.board_id }));
    if (!answer.board) return { board: null, read_only: true, can_undo: false, proposals: [] };
    let proposals = [];
    try { proposals = (await backendService.boardProposals?.list?.({ boardId: params.board_id }))?.proposals; } catch { /* the board without them */ }
    return {
      board: projectBoard(answer.board, { seesChat }), read_only: false, can_undo: answer.canUndo === true,
      proposals: projectProposals(proposals, { board: answer.board, seesChat }),
    };
  }

  async function create(_actor, params) {
    await requireProject(params.project_id);
    return { board: row((await ok(boards().create({ projectId: params.project_id, name: params.name }))).board) };
  }

  const rename = async (_actor, params) => ({ board: row((await ok(boards().rename({ boardId: params.board_id, name: params.name }))).board) });
  const remove = async (_actor, params) => ({ restorable_until: (await ok(boards().delete({ boardId: params.board_id }))).restorableUntil });
  const restore = async (_actor, params) => { await ok(boards().restore({ boardId: params.board_id })); return { restored: true }; };

  async function change(actor, params) {
    const { board } = await ok(boards().get({ boardId: params.board_id }));
    if (!board) throw boardRefusal('read_only');
    assertEditable(board, params);
    await ok(boards().apply({ boardId: params.board_id, batch: { ...changeBatch(params), board_id: params.board_id } }));
    return get(actor, params);
  }

  const undo = async (actor, params) => { await ok(boards().undo({ boardId: params.board_id })); return get(actor, params); };

  async function decide(actor, params) {
    // Its chat must be one this phone sees, as in the list it was shown.
    const shown = await get(actor, params);
    if (!shown.proposals.some((proposal) => proposal.proposal_id === params.proposal_id)) throw remoteError('stale_approval', 'proposal_changed');
    const all = params.n === undefined;
    const action = params.accept ? (all ? 'accept_additions' : 'accept') : 'reject';
    await ok(backendService.boardProposals.decide({ boardId: params.board_id, proposalId: params.proposal_id, action, ...(all ? {} : { n: params.n }) }));
    return get(actor, params);
  }

  // Named by its content, so only one that is on this board is handed out.
  async function picture(actor, params) {
    const { board } = await ok(boards().get({ boardId: params.board_id }));
    if (!board || !Object.values(board.cards).some((card) => card.kind === 'image' && card.data?.asset === params.picture)) throw remoteError('not_found', 'picture');
    const read = await backendService.boardPictures?.read?.(params.picture);
    if (read?.ok !== true) throw remoteError('not_found', 'picture');
    return assets.stage(actor, { bytes: Buffer.from(read.bytes), name: 'picture', mime: read.mime });
  }

  return Object.freeze({
    handlers: Object.freeze({
      'boards.list': list, 'boards.get': get, 'boards.create': create, 'boards.rename': rename, 'boards.delete': remove,
      'boards.restore': restore, 'boards.change': change, 'boards.undo': undo, 'boards.decide': decide, 'boards.picture': picture,
    }),
  });
}

module.exports = { createRemoteBoardsAdapter };
