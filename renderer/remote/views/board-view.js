'use strict';

// One board on the phone (row 277, Wave 5), drawn or as a list of the same cards. Route `board { board_id, project_id,
// project_name, name, backTo }`, or `board { team_id, project_id, board_id, can_write, name, backTo }` for a team's.
const { el, button, fromHtml, setText } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { card, cardRow, statusLine, roundButton, subhead } = require('../remote-places');
const { showToast } = require('../remote-toast');
const segmentedControl = require('../../inventory/segmented-control');
const {
  createRunScreen, runProblem, confirmSheet, actionRow, addNote, grey,
} = require('./run-parts');
const { boardCommand, BOARD_NAME_MAX } = require('./boards-view');
const { openNameSheet } = require('./name-sheet');
const { createBoardCanvas, cardName } = require('./board-canvas');
const { openCardSheet, openAddNote, openProposalSheet, applyBoard, addNoteText } = require('./board-sheets');
const { teamWords, readOnlyText } = require('./team-words');

const KIND_ICONS = Object.freeze({
  note: 'text', file: 'file', image: 'image', link: 'link', chat: 'chat', diagram: 'chart',
});

const pcOnlyText = (jt) => jt('remote.pwa.board.pcOnly', 'This board can only be read on your PC.');
const renameText = (jt) => jt('remote.pwa.manage.rename', 'Rename');
const deleteText = (jt) => jt('remote.pwa.manage.delete', 'Delete');

// Why nothing on this board may be changed from here, or ''.
function blockedText(params, data, jt) {
  if (params.can_write === false) return readOnlyText(jt);
  return data.read_only || !data.board ? pcOnlyText(jt) : '';
}

// Off to the list, with the way to put the board back for a moment.
function leaveDeleted(screen) {
  const {
    jt, nav, transport, words,
  } = screen;
  const params = screen.params();
  const doc = screen.host().ownerDocument;
  // A board is only opened from its list.
  const list = params.backTo.params;
  nav.go('boards', list);
  const there = nav.place?.();
  async function restore() {
    try {
      await transport.command(...boardCommand(params, 'restore'));
      // Read again only where the person still is on the list.
      if (nav.place?.() === there) nav.go('boards', list);
    } catch (error) {
      showToast(doc, runProblem(error, jt, words));
    }
  }
  showToast(doc, jt('remote.pwa.board.deleted', 'Board deleted.'), {
    action: { label: jt('remote.pwa.manage.undo', 'Undo'), onPick: () => { void restore(); } },
  });
}

function deleteBoard(screen, name) {
  const { jt, transport, words } = screen;
  confirmSheet(screen, {
    title: jt('remote.pwa.manage.deleteTitle', 'Delete {title}?', { title: name }),
    yes: deleteText(jt),
    no: jt('remote.pwa.manage.keep', 'Keep it'),
    keys: ['confirm-delete', 'keep-board'],
    // Not `screen.send`: a deleted board cannot be read again.
    run: (line) => transport.command(...boardCommand(screen.params(), 'delete')).catch((error) => {
      setText(line, runProblem(error, jt, words));
      return null;
    }),
    done: () => leaveDeleted(screen),
  });
}

function openMore(screen) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const data = screen.data();
  const name = data.board?.name || screen.params().name || '';
  const blocked = blockedText(screen.params(), data, jt);
  const line = statusLine(doc);
  let sheet = null;
  const row = (key, iconName, label, off, onTap) => {
    const node = actionRow(doc, {
      iconName, label, key, onTap,
    });
    grey(node, Boolean(off));
    return node;
  };
  // The owner's own boards only: a team's host keeps no undo.
  const undo = screen.params().team_id ? null : row('undo', 'undo', jt('remote.pwa.board.undo', 'Undo the last change'), blocked || !data.can_undo, () => {
    void screen.once('undo', async () => { if (await applyBoard(screen, 'undo', {}, line)) sheet.close(); });
  });
  if (undo && !blocked && !data.can_undo) addNote(doc, undo, jt('remote.pwa.board.nothingToUndo', 'There is nothing to undo.'));
  const rename = row('rename', 'pen', renameText(jt), blocked, () => {
    sheet.close();
    openNameSheet(screen, {
      title: renameText(jt),
      value: name,
      maxLength: BOARD_NAME_MAX,
      send: (next, said) => screen.send(...boardCommand(screen.params(), 'rename', { name: next }), { line: said }),
    });
  });
  const remove = row('delete', 'trash', deleteText(jt), blocked, () => { sheet.close(); deleteBoard(screen, name); });
  sheet = openSheet(doc, screen.host(), {
    title: name,
    children: [card(doc, [undo, rename, remove]), line, blocked ? el(doc, 'p', { className: 'rp-hint', text: blocked }) : null],
  });
}

const inReadingOrder = (items) => [...items].sort((left, right) => left.y - right.y || left.x - right.x);

// The same content without the plane, for a small screen and for a screen reader.
function listNodes(doc, board, jt, onCard) {
  const rows = (cards) => (cards.length ? card(doc, inReadingOrder(cards).map((data) => {
    const row = cardRow(doc, { iconName: KIND_ICONS[data.kind], label: cardName(data, jt), data: { key: `card:${data.card_id}` } });
    row.addEventListener('click', () => onCard(data.card_id));
    return row;
  })) : null);
  const groups = inReadingOrder(board.groups);
  const grouped = new Set(groups.map((group) => group.group_id));
  return [
    rows(board.cards.filter((data) => !grouped.has(data.group_id))),
    ...groups.flatMap((group) => [
      subhead(doc, group.title || jt('remote.pwa.board.group', 'Group')),
      rows(board.cards.filter((data) => data.group_id === group.group_id)),
    ]),
  ];
}

function boardNodes(doc, board, screen, ui) {
  const { jt } = screen;
  if (!board.cards.length && !board.groups.length) {
    return [el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.board.empty', 'Nothing on this board yet.') })];
  }
  const onCard = (cardId) => openCardSheet(screen, {
    cardId, blocked: blockedText(screen.params(), screen.data(), jt), timers: ui.timers,
  });
  if (ui.mode === 'list') return [ui.tabs, ...listNodes(doc, board, jt, onCard)];
  // Built again only for a new revision, so a finger never loses what is under it.
  if (ui.rev !== board.rev) {
    ui.canvas = createBoardCanvas(doc, board, { jt, place: ui.place, onCard });
    ui.rev = board.rev;
  }
  return [ui.tabs, ui.canvas];
}

function proposalLine(doc, proposals, screen, blocked) {
  const { jt } = screen;
  const count = proposals.reduce((sum, proposal) => sum + proposal.changes.length, 0);
  if (!count) return null;
  const row = cardRow(doc, {
    iconName: 'smile', label: jt('remote.pwa.board.proposes', 'Jenny proposes changes'), value: String(count), data: { key: 'proposals' },
  });
  row.addEventListener('click', () => openProposalSheet(screen, blocked));
  return card(doc, [row]);
}

// The foot stays outside the scrolling page, and only its state changes.
function drawFoot(doc, board, screen, ui, blocked) {
  if (!board) {
    ui.foot?.node.remove();
    ui.foot = null;
    return;
  }
  if (!ui.foot) {
    const why = el(doc, 'p', { className: 'rp-note' });
    const add = button(doc, { variant: 'primary', label: addNoteText(screen.jt), dataset: { key: 'add-note' } });
    add.addEventListener('click', () => openAddNote(screen));
    ui.foot = { node: el(doc, 'div', { className: 'rp-foot rp-foot--stack' }, [why, add]), why, add };
    screen.host().append(ui.foot.node);
  }
  ui.foot.add.disabled = Boolean(blocked);
  setText(ui.foot.why, blocked);
}

function draw(doc, data, screen, ui) {
  const { jt, nav } = screen;
  ui.screen = screen;
  ui.more.disabled = false;
  nav.setHeader({ title: data.board?.name || ui.title, trailing: ui.more });
  const blocked = blockedText(screen.params(), data, jt);
  drawFoot(doc, data.board, screen, ui, blocked);
  if (!data.board) return [el(doc, 'p', { className: 'rp-note rp-empty', text: pcOnlyText(jt) })];
  return [proposalLine(doc, data.proposals, screen, blocked), ...boardNodes(doc, data.board, screen, ui)];
}

function tabBar(doc, jt) {
  return el(doc, 'div', { className: 'rp-board__tabs' }, [fromHtml(doc, segmentedControl({
    id: 'rp-board',
    ariaLabel: jt('remote.pwa.board.shownAs', 'How the board is shown'),
    value: 'board',
    options: [{ value: 'board', label: jt('remote.pwa.board.asBoard', 'Board') }, { value: 'list', label: jt('remote.pwa.board.asList', 'List') }],
  }))]);
}

function createBoardView(context) {
  const { nav, jt, env = {} } = context;
  const timers = {
    setTimer: env.setTimer || ((fn, ms) => setTimeout(fn, ms)),
    clearTimer: env.clearTimer || ((id) => clearTimeout(id)),
  };
  let page = null;
  let uninstall = null;

  return Object.freeze({
    mount(host, params = {}) {
      const doc = host.ownerDocument;
      const ui = {
        mode: 'board', place: { x: 0, y: 0, scale: 1, fitted: false }, canvas: null, rev: null, foot: null, screen: null, timers,
        tabs: tabBar(doc, jt),
        title: params.name || jt('remote.pwa.board.title', 'Board'),
        more: roundButton(doc, 'more', jt('remote.pwa.files.more', 'More'), { key: 'board-more', ariaHaspopup: 'dialog', disabled: true }),
      };
      ui.more.addEventListener('click', () => openMore(ui.screen));
      nav.setHeader({ title: ui.title, trailing: ui.more });
      page = createRunScreen({
        command: (given) => boardCommand(given, 'get'),
        wordsOf: teamWords,
        draw: (at, data, screen) => draw(at, data, screen, ui),
      })(context);
      page.mount(host, params);
      uninstall = segmentedControl.initSegmentedHandlers(host);
      host.addEventListener('inv-segmented-change', (event) => {
        const held = ui.tabs.contains(doc.activeElement);
        ui.mode = event.detail.value;
        ui.screen.redraw();
        if (held) ui.tabs.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
      });
    },
    unmount() {
      uninstall?.();
      page?.unmount();
    },
  });
}

module.exports = { createBoardView };
