'use strict';

// A board linked on a project-channel @Jenny ask (row 223 Phase 7 C5, spec TEAM_PROJECT_HUB section 3.6): Jenny reads that
// board and may propose changes to it. A model never changes a board: its `board` blocks are stored as proposals that a
// member with write access accepts or rejects (board-proposals-host.js), and nothing here applies one.
//
// - Which board: only in a project channel (the project's own or one of its sub-channels), and only the FIRST board ref
//   of the asking message that names that same project. Other board refs, and every board ref elsewhere, stay links.
// - Who: the one authorization function, `board.read` on the project, for the asking device, asked when the section is
//   built and again right before a proposal is recorded. A refusal, or a board that is not in the project, means the
//   turn goes on with no board and no error to the asker.
// - What goes to the model: the existing board section (services/boards/board-turn-context.js, with its own text budget
//   and "  | " escaping) over a board service restricted to that one (project, board). Board text is untrusted data.
// - What is recorded: the reply's `board` blocks, for the asker as prompter, naming the channel and the posted reply
//   (no conversation). A failure to record never fails the reply.
//
// Logs carry reason words only: never a board name, card text, a message, an id or a path.

const { buildBoardContextBlock } = require('../../services/boards/board-turn-context');
const { channelProject } = require('../../services/host/team-chat-schema');

const { reasonWord } = require('./reason-word');

const READ_ACTION = 'board.read';

/**
 * boards(): the channel board port (board-turn-ports.js `createChannelBoardPort`) or null while there is none.
 * authorize(actor, action, resource): the one authorization function. log(level, event, fields).
 * Answers { section, propose }.
 */
function createChannelBoard({ boards = () => null, authorize, log = () => {} } = {}) {
  const port = () => {
    try { const found = boards(); return found && typeof found.service === 'function' && typeof found.record === 'function' ? found : null; } catch { return null; }
  };
  const mayRead = (deviceId, projectId) => {
    try { return authorize({ device_id: deviceId }, READ_ACTION, { kind: 'project', id: projectId })?.ok === true; } catch { return false; }
  };

  /**
   * The board section for this ask, or null: { content, sentWhole, projectId, boardId }. `content` is the text for the
   * model; `sentWhole` is what the proposal reader needs to allow an edit.
   */
  async function section({ deviceId, channelId, ask }) {
    const projectId = channelProject(channelId);
    const ref = projectId && Array.isArray(ask?.refs) ? ask.refs.find((one) => one?.kind === 'board' && one.project_id === projectId) : null;
    const boardPort = ref ? port() : null;
    if (!boardPort) return null;
    const skipped = (reason) => { log('INFO', 'team_jenny.board_not_read', { reason }); return null; };
    if (!mayRead(deviceId, projectId)) return skipped('forbidden');
    const service = boardPort.service({ projectId, boardId: ref.board_id });
    if (!service) return skipped('invalid');
    let reason = 'unavailable';
    const block = await buildBoardContextBlock({ getBoardService: () => service,
      _emitServiceLog: (_level, event, fields) => { if (event === 'boards.turn_context_skipped') reason = reasonWord(fields?.reason, reason); } },
    { boardId: ref.board_id });
    return block ? { content: block.content, sentWhole: block.sentWhole, projectId, boardId: ref.board_id } : skipped(reason);
  }

  /** The posted reply's `board` blocks as a proposal for the asker. Never throws; a failure is one logged reason word. */
  async function propose({ board, deviceId, memberId, channelId, messageId, text }) {
    const notRecorded = (reason) => log('INFO', 'team_jenny.board_proposal_not_recorded', { reason });
    try {
      if (String(text).toLowerCase().indexOf('board') < 0) return;
      const boardPort = port();
      if (!boardPort) { notRecorded('unavailable'); return; }
      if (!mayRead(deviceId, board.projectId)) { notRecorded('forbidden'); return; }
      const recorded = await boardPort.record({ projectId: board.projectId, boardId: board.boardId, channelId, messageId, text,
        sentWhole: board.sentWhole, prompter: memberId });
      if (recorded?.ok !== true) notRecorded(reasonWord(recorded?.reason, 'failed'));
    } catch {
      notRecorded('failed');
    }
  }

  return Object.freeze({ section, propose });
}

module.exports = { createChannelBoard };
