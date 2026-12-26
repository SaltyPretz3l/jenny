'use strict';

// Boards on the phone (row 277, Wave 5): the owner's own by project, or one team project's. One pair of screens serves
// both, so the route's params alone say which commands are sent (`team_id` marks a team's).
const { el, setText } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, statusLine,
} = require('../remote-places');
const {
  createRunScreen, runProblem, addNote, grey,
} = require('./run-parts');
const { openNameSheet } = require('./name-sheet');
const { teamWords, readOnlyText } = require('./team-words');

const BOARD_NAME_MAX = 120;
const GENERAL = 'project_general';

const boardsText = (jt) => jt('remote.pwa.places.boards', 'Boards');
const noProjectText = (jt) => jt('remote.pwa.projects.none', 'No project');

// `[operation, params]` of one thing done to the boards the route's params name.
function boardCommand(params, verb, more = {}) {
  const inProject = verb === 'list' || verb === 'create';
  const which = inProject ? {} : { board_id: params.board_id };
  if (params.team_id) {
    const operation = verb === 'list' ? 'team.boards.list' : `team.board.${verb}`;
    return [operation, {
      team_id: params.team_id, project_id: params.project_id, ...which, ...more,
    }];
  }
  return [`boards.${verb}`, { ...(inProject ? { project_id: params.project_id || GENERAL } : which), ...more }];
}

// The route of one board from the list it is in. The list's own params travel with it, for the way back.
function openParams(params, board) {
  const where = params.team_id
    ? { team_id: params.team_id, project_id: params.project_id, can_write: params.can_write !== false }
    : { project_id: params.project_id || GENERAL, project_name: params.project_name || '' };
  return {
    ...where, board_id: board.board_id, name: board.name, backTo: { route: 'boards', params },
  };
}

// The projects are read only when the row is tapped. The choice lives in the route's params, for this visit.
async function openProjectSheet(screen) {
  const { jt, nav, transport } = screen;
  const doc = screen.host().ownerDocument;
  const line = statusLine(doc);
  const list = el(doc, 'div');
  const sheet = openSheet(doc, screen.host(), { title: jt('remote.pwa.approval.project', 'Project'), children: [list, line] });
  try {
    const { projects } = await transport.command('projects.list', {});
    const current = screen.params().project_id || GENERAL;
    const rows = [...projects].sort((left, right) => Number(right.general === true) - Number(left.general === true)).map((project) => optionRow(doc, {
      label: project.general ? noProjectText(jt) : project.name,
      pressed: project.project_id === current,
      data: { key: `project:${project.project_id}` },
      onPick: () => {
        sheet.close();
        nav.go('boards', { ...screen.params(), project_id: project.project_id, project_name: project.general ? '' : project.name });
      },
    }));
    list.append(card(doc, rows));
  } catch (error) {
    setText(line, runProblem(error, jt));
  }
}

function newBoard(screen) {
  const { jt, nav } = screen;
  openNameSheet(screen, {
    title: jt('remote.pwa.board.new', 'New board'),
    yes: jt('remote.pwa.files.create', 'Create'),
    maxLength: BOARD_NAME_MAX,
    send: (name, line) => screen.send(...boardCommand(screen.params(), 'create', { name }), { line }),
    // A team's host may answer without the row; the list, read again, has it then.
    done: ({ board }) => { if (board) nav.go('board', openParams(screen.params(), board)); },
  });
}

function changedWords(stamp) {
  const date = new Date(stamp);
  if (!stamp || Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(globalThis.jennyI18n?.tag?.(), { day: 'numeric', month: 'short' });
}

function projectCard(doc, screen) {
  const { jt } = screen;
  const { project_id: id, project_name: name } = screen.params();
  const own = !id || id === GENERAL;
  const row = cardRow(doc, {
    iconName: 'folder', label: jt('remote.pwa.approval.project', 'Project'), value: own ? noProjectText(jt) : (name || ''), data: { key: 'project' },
  });
  row.addEventListener('click', () => { void openProjectSheet(screen); });
  return card(doc, [row]);
}

function draw(doc, data, screen) {
  const { jt, nav } = screen;
  const params = screen.params();
  const rows = data.boards.map((board) => {
    const row = cardRow(doc, {
      iconName: 'board', label: board.name, value: changedWords(board.updated_at), data: { key: `board:${board.board_id}` },
    });
    row.addEventListener('click', () => nav.go('board', openParams(screen.params(), board)));
    return row;
  });
  const add = cardRow(doc, { iconName: 'plus', label: jt('remote.pwa.board.new', 'New board'), data: { key: 'new-board' } });
  add.addEventListener('click', () => newBoard(screen));
  if (params.can_write === false) {
    grey(add, true);
    addNote(doc, add, readOnlyText(jt));
  }
  return [
    params.team_id ? null : projectCard(doc, screen),
    rows.length ? card(doc, rows) : el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.board.none', 'No boards yet.') }),
    card(doc, [add]),
  ];
}

const headerOf = (params, jt) => (params.team_id ? { title: params.name || boardsText(jt), sub: boardsText(jt) } : { title: boardsText(jt) });

// Route `boards { project_id?, project_name? }`, or `boards { team_id, project_id, name, can_write }` for a team's.
const createBoardsView = createRunScreen({
  command: (params) => boardCommand(params, 'list'), wordsOf: teamWords, headerOf, draw,
});

module.exports = {
  createBoardsView, boardCommand, BOARD_NAME_MAX,
};
