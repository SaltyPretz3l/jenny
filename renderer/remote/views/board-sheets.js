'use strict';

// What opens over a board (row 277, Wave 5): one card, a new note, and what Jenny proposes. `blocked` is why nothing
// may be changed here, or ''; a control it stops is greyed, never hidden.
const { el, button, field, setText } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { statusLine, pad, roundButton } = require('../remote-places');
const { reconcileList } = require('../remote-list');
const { runProblem, confirmSheet } = require('./run-parts');
const { cardName, kindText, hiddenChatText } = require('./board-canvas');
const { boardCommand } = require('./boards-view');

const NOTE_MAX = 4000;
const MOVE_STEP = 40;
const MOVE_REST_MS = 600;
const WAYS = Object.freeze([
  ['up', 0, -1, (jt) => jt('remote.pwa.board.moveUp', 'Move up')],
  ['left', -1, 0, (jt) => jt('remote.pwa.board.moveLeft', 'Move left')],
  ['right', 1, 0, (jt) => jt('remote.pwa.board.moveRight', 'Move right')],
  ['down', 0, 1, (jt) => jt('remote.pwa.board.moveDown', 'Move down')],
]);

const addNoteText = (jt) => jt('remote.pwa.board.addNote', 'Add a note');
const removeText = (jt) => jt('remote.pwa.connections.remove', 'Remove');

// Every change answers with the whole board, so it is not read a second time.
const applyBoard = (screen, verb, more, line) => screen.send(...boardCommand(screen.params(), verb, more), { line, whole: true });

const words = (doc, text, className = 'rp-bsheet__text') => (text ? el(doc, 'p', { className, text }) : null);

function sheetButton(doc, {
  key, label, variant = 'secondary', off = false, onTap,
}) {
  const node = button(doc, {
    variant, label, disabled: Boolean(off), dataset: { key },
  });
  node.addEventListener('click', () => onTap(node));
  return node;
}

// A note's field and its button, which waits until there is something new to send.
function noteForm(doc, {
  jt, value = '', yes, blocked = '', send,
}) {
  const input = field(doc, {
    id: 'board-note', ariaLabel: addNoteText(jt), value, multiline: true, rows: 6, maxLength: NOTE_MAX, readonly: Boolean(blocked), dataset: { key: 'note' },
  });
  const save = sheetButton(doc, {
    key: 'save', label: yes, variant: 'primary', off: true, onTap: (node) => send(input.control.value, node),
  });
  input.control.addEventListener('input', () => {
    save.disabled = Boolean(blocked) || !input.control.value.trim() || input.control.value === value;
  });
  return { root: input.root, control: input.control, save };
}

function openAddNote(screen) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const line = statusLine(doc);
  let sheet = null;
  const form = noteForm(doc, {
    jt,
    yes: jt('remote.pwa.board.add', 'Add'),
    send: (text, node) => screen.once('note', async () => {
      if (await applyBoard(screen, 'change', { action: 'add_note', text }, line)) sheet.close();
    }, node),
  });
  sheet = openSheet(doc, screen.host(), { title: addNoteText(jt), children: [pad(doc, [form.root, line, form.save])] });
  form.control.focus();
}

// The card as the newest read has it: a change is checked against that, not against the sheet's first look.
function withCard(ctx, line, run) {
  const data = ctx.find();
  if (data) return run(data);
  setText(line, runProblem({ reason: 'not_found' }, ctx.jt));
  return null;
}

function noteBody(ctx) {
  const {
    screen, doc, jt, data, line, blocked,
  } = ctx;
  // What stands on the PC now, once it is not what this sheet opened with: the next Save would replace it.
  const now = pad(doc, []);
  // The text this sheet has shown, by its revision: only that one may be replaced.
  let shownRev = data.content_rev;
  const form = noteForm(doc, {
    jt,
    value: data.text,
    yes: jt('remote.pwa.manage.save', 'Save'),
    blocked,
    send: (text, node) => screen.once('note', async () => {
      const done = await withCard(ctx, line, (card) => applyBoard(screen, 'change', {
        action: 'edit_note', card_id: card.card_id, content_rev: shownRev, text,
      }, line));
      if (done) { ctx.close(); return; }
      const newest = ctx.find();
      if (!newest) return;
      shownRev = newest.content_rev;
      const newer = newest.text;
      if (newer !== data.text) {
        now.replaceChildren(words(doc, jt('remote.pwa.board.nowOnPc', 'On your PC it now says'), 'rp-note'), el(doc, 'p', { className: 'rp-bsheet__text', text: newer }));
      }
    }, node),
  });
  return [pad(doc, [form.root, form.save]), now];
}

function fileBody(ctx) {
  const {
    screen, doc, jt, data,
  } = ctx;
  const params = screen.params();
  // A team's files are not opened from the phone's file screens, so its card only names them.
  const open = params.team_id ? null : sheetButton(doc, {
    key: 'open-card',
    label: jt('remote.pwa.board.openFile', 'Open'),
    variant: 'primary',
    onTap: () => screen.nav.go('file', {
      project_id: params.project_id, path: data.path, name: params.project_name, backTo: { route: 'board', params },
    }),
  });
  return [pad(doc, [words(doc, cardName(data, jt), 'rp-what'), words(doc, data.path, 'rp-path'), open])];
}

// Read only when its sheet opens, and freed when it closes.
function pictureBody(ctx) {
  const {
    screen, doc, jt, data, line,
  } = ctx;
  const win = doc.defaultView;
  const holder = pad(doc, [words(doc, data.alt)]);
  let url = '';
  let closed = false;
  ctx.onClose.push(() => {
    closed = true;
    if (url) win.URL.revokeObjectURL(url);
  });
  async function load() {
    try {
      const { asset_id: id } = await screen.transport.command(...boardCommand(screen.params(), 'picture', { picture: data.picture }));
      const blob = await screen.transport.asset(id);
      if (closed) return;
      url = win.URL.createObjectURL(blob);
      // Only ever an img: as markup a picture could run script.
      const picture = doc.createElement('img');
      picture.className = 'rp-bsheet__picture';
      picture.alt = cardName(data, jt);
      picture.src = url;
      holder.prepend(picture);
    } catch (error) {
      if (!closed) setText(line, runProblem(error, jt, screen.words));
    }
  }
  if (data.picture) void load();
  return [holder];
}

function linkBody(ctx) {
  const { doc, jt, data } = ctx;
  const web = /^https?:\/\//i.test(data.url);
  const open = sheetButton(doc, {
    key: 'open-card',
    label: jt('remote.pwa.board.openLink', 'Open the link'),
    variant: 'primary',
    off: !web,
    onTap: () => doc.defaultView.open(data.url, '_blank', 'noopener,noreferrer'),
  });
  return [pad(doc, [
    words(doc, data.title, 'rp-what'),
    words(doc, data.url, 'rp-path'),
    open,
    web ? null : words(doc, jt('remote.pwa.board.webOnly', 'Only web links open from here.'), 'rp-note'),
  ])];
}

function chatRoute(params, data) {
  const backTo = { route: 'board', params };
  if (!params.team_id) return ['chat', { session_id: data.session_id, backTo }];
  return ['team-room', {
    team_id: params.team_id,
    can_write: params.can_write !== false,
    kind: 'project',
    project_id: params.project_id,
    session_id: data.session_id,
    name: data.title,
    backTo,
  }];
}

function chatBody(ctx) {
  const {
    screen, doc, jt, data,
  } = ctx;
  if (data.hidden) return [pad(doc, [words(doc, hiddenChatText(jt))])];
  const open = sheetButton(doc, {
    key: 'open-card',
    label: jt('remote.pwa.board.openChat', 'Open the chat'),
    variant: 'primary',
    onTap: () => screen.nav.go(...chatRoute(screen.params(), data)),
  });
  return [pad(doc, [words(doc, data.title, 'rp-what'), words(doc, data.excerpt), open])];
}

function diagramBody(ctx) {
  const { doc, jt, data } = ctx;
  return [pad(doc, [
    words(doc, data.title, 'rp-what'),
    words(doc, jt('remote.pwa.board.seeDiagram', 'Open it on your PC to see the drawing.')),
  ])];
}

const BODIES = Object.freeze({
  note: noteBody, file: fileBody, image: pictureBody, link: linkBody, chat: chatBody, diagram: diagramBody,
});

// A connection in words, from this card's side.
function linkWords(link, out, name, jt) {
  if (link.ends === 'both') return jt('remote.pwa.board.bothWays', 'Linked both ways with {name}', { name });
  if (link.ends !== 'end') return jt('remote.pwa.board.linkedWith', 'Linked with {name}', { name });
  return out ? jt('remote.pwa.board.leadsTo', 'Leads to {name}', { name }) : jt('remote.pwa.board.comesFrom', 'Comes from {name}', { name });
}

function connections(ctx) {
  const { doc, jt, data } = ctx;
  const { board } = ctx.screen.data();
  const cards = new Map(board.cards.map((card) => [card.card_id, card]));
  const lines = board.connectors.filter((link) => link.from === data.card_id || link.to === data.card_id).map((link) => {
    const out = link.from === data.card_id;
    const other = cards.get(out ? link.to : link.from);
    if (!other) return null;
    const said = linkWords(link, out, cardName(other, jt), jt);
    return words(doc, link.label ? `${said}: ${link.label}` : said, 'rp-note');
  });
  return lines.length ? pad(doc, lines) : null;
}

// Four arrows. The taps add up and are sent once, when the last has rested.
function movePad(ctx) {
  const {
    screen, doc, jt, line, blocked, timers,
  } = ctx;
  let dx = 0;
  let dy = 0;
  let timer = null;
  let sending = false;
  let closed = false;
  // Nothing is sent for a card whose sheet is gone (JB-524).
  ctx.onClose.push(() => { closed = true; timers.clearTimer(timer); });
  async function send() {
    if (closed) return;
    // The one before has not been answered, so the card's place is not known yet.
    if (sending) { timer = timers.setTimer(send, MOVE_REST_MS); return; }
    const [byX, byY] = [dx, dy];
    dx = 0;
    dy = 0;
    if (!byX && !byY) return;
    sending = true;
    await withCard(ctx, line, (card) => applyBoard(screen, 'change', {
      action: 'move', card_id: card.card_id, geo_rev: card.geo_rev, x: card.x + byX, y: card.y + byY,
    }, line));
    sending = false;
  }
  const arrows = WAYS.map(([way, x, y, label]) => {
    const node = roundButton(doc, 'arrowDown', label(jt), { disabled: Boolean(blocked), dataset: { key: `move-${way}`, way } });
    node.addEventListener('click', () => {
      dx += x * MOVE_STEP;
      dy += y * MOVE_STEP;
      timers.clearTimer(timer);
      timer = timers.setTimer(send, MOVE_REST_MS);
    });
    return node;
  });
  return [
    el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.board.move', 'Move') }),
    el(doc, 'div', { className: 'rp-bpad', attrs: { dir: 'ltr' } }, arrows),
  ];
}

function removeButton(ctx) {
  const {
    screen, doc, jt, blocked,
  } = ctx;
  return sheetButton(doc, {
    key: 'remove',
    label: removeText(jt),
    variant: 'danger',
    off: blocked,
    onTap: () => confirmSheet(screen, {
      title: jt('remote.pwa.board.removeAsk', 'Remove this card?'),
      yes: removeText(jt),
      no: jt('remote.pwa.manage.keep', 'Keep it'),
      keys: ['confirm-remove', 'keep-card'],
      run: (line) => withCard(ctx, line, (card) => applyBoard(screen, 'change', {
        action: 'remove', card_id: card.card_id, content_rev: card.content_rev,
      }, line)),
      done: ctx.close,
    }),
  });
}

// `timers` are the page's own `setTimer` and `clearTimer`.
function openCardSheet(screen, { cardId, blocked, timers }) {
  const find = () => screen.data()?.board?.cards.find((card) => card.card_id === cardId);
  const data = find();
  if (!data) return;
  const doc = screen.host().ownerDocument;
  const line = statusLine(doc);
  let sheet = null;
  const ctx = {
    screen, doc, jt: screen.jt, data, find, line, blocked, timers, onClose: [], close: () => sheet.close(),
  };
  const children = [
    ...(BODIES[data.kind] || diagramBody)(ctx),
    connections(ctx),
    line,
    ...movePad(ctx),
    pad(doc, [removeButton(ctx), words(doc, blocked, 'rp-note')]),
  ];
  sheet = openSheet(doc, screen.host(), { title: kindText(data.kind, screen.jt), children, onClose: () => { for (const free of ctx.onClose) free(); } });
}

// What a proposed change does, in one line (services/boards/board-proposal-reader.js says what each type carries).
const HEADINGS = Object.freeze({
  note: (_summary, jt) => addNoteText(jt),
  link: (_summary, jt) => jt('remote.pwa.board.addLink', 'Add a link'),
  file: (_summary, jt) => jt('remote.pwa.board.addFile', 'Add a file'),
  group: (_summary, jt) => jt('remote.pwa.board.addGroup', 'Add a group'),
  diagram: (_summary, jt) => jt('remote.pwa.board.addDiagram', 'Add a diagram'),
  connect: ({ from, to }, jt) => jt('remote.pwa.board.connect', 'Connect {from} to {to}', { from, to }),
  append: ({ label }, jt) => jt('remote.pwa.board.append', 'Add to the note {label}', { label }),
  move: ({ label, group }, jt) => jt('remote.pwa.board.moveInto', 'Move {label} into {group}', { label, group }),
  tidy: ({ group }, jt) => (group ? jt('remote.pwa.board.tidyGroup', 'Tidy the group {group}', { group }) : jt('remote.pwa.board.tidy', 'Tidy the board')),
  edit: (_summary, jt) => jt('remote.pwa.board.changeText', 'Change a text'),
  redraw: (_summary, jt) => jt('remote.pwa.board.redraw', 'Redraw a diagram'),
  remove: ({ label }, jt) => jt('remote.pwa.board.removeLabel', 'Remove {label}', { label }),
});

function changeWords(doc, change, jt) {
  const { type } = change;
  const unnamed = jt('remote.pwa.board.aCard', 'a card');
  // A card without a name here is one of a chat this phone may not see, or is gone.
  const summary = { ...change.summary };
  for (const key of type === 'connect' ? ['from', 'to'] : ['label']) summary[key] ||= unnamed;
  const heading = HEADINGS[type] ? HEADINGS[type](summary, jt) : jt('remote.pwa.board.otherChange', 'Another change');
  const edit = summary.before !== undefined || summary.after !== undefined;
  return [
    words(doc, heading, 'rp-what'),
    words(doc, summary.title),
    words(doc, summary.text),
    words(doc, summary.url, 'rp-path'),
    words(doc, summary.path, 'rp-path'),
    type === 'connect' ? words(doc, summary.label) : null,
    change.adds && summary.group ? words(doc, jt('remote.pwa.board.inGroup', 'In the group {group}', { group: summary.group }), 'rp-note') : null,
    ...(edit ? [
      words(doc, jt('remote.pwa.board.before', 'Before'), 'rp-note'),
      words(doc, summary.before),
      words(doc, jt('remote.pwa.board.after', 'After'), 'rp-note'),
      words(doc, summary.after),
    ] : []),
  ];
}

// One row for each change still waiting, and one for what can be said to a whole proposal.
const proposalRows = (proposals) => proposals.flatMap((proposal) => [
  ...proposal.changes.map((change) => ({ key: `${proposal.proposal_id}:${change.n}`, id: proposal.proposal_id, change })),
  { key: `${proposal.proposal_id}:all`, id: proposal.proposal_id, adds: proposal.changes.some((change) => change.adds) },
]);

function proposalRow(doc, row, { jt, blocked, decide }) {
  const { id, change } = row;
  const choice = (key, label, accept, variant) => sheetButton(doc, {
    key, label, variant, off: blocked, onTap: (node) => decide(node, { proposal_id: id, accept, ...(change ? { n: change.n } : {}) }),
  });
  if (!change) {
    return pad(doc, [
      row.adds ? choice(`accept-all:${id}`, jt('remote.pwa.board.acceptAdds', 'Accept everything it adds'), true, 'primary') : null,
      choice(`decline-all:${id}`, jt('remote.pwa.board.declineAll', 'Decline all'), false, 'ghost'),
    ]);
  }
  const node = pad(doc, [
    ...changeWords(doc, change, jt),
    el(doc, 'div', { className: 'rp-foot rp-foot--sheet' }, [
      choice(`decline:${id}:${change.n}`, jt('remote.pwa.board.decline', 'Decline'), false, 'ghost'),
      // What it adds may lean on another addition, so the PC takes those together only.
      change.adds ? null : choice(`accept:${id}:${change.n}`, jt('remote.pwa.board.accept', 'Accept'), true, 'secondary'),
    ]),
  ]);
  node.classList.add('rp-bchange');
  return node;
}

// Nothing proposed is put on the board without a tap here.
function openProposalSheet(screen, blocked) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const line = statusLine(doc);
  const list = el(doc, 'div');
  let sheet = null;
  const decide = (node, more) => {
    void screen.once('decide', async () => {
      await applyBoard(screen, 'decide', more, line);
      paint();
    }, node);
  };
  function paint() {
    const rows = proposalRows(screen.data()?.proposals || []);
    if (!rows.length) { sheet.close(); return; }
    reconcileList(list, rows, {
      key: (row) => row.key, signature: (row) => JSON.stringify(row), build: (row) => proposalRow(doc, row, { jt, blocked, decide }),
    });
    // The button that was tapped may be gone; the focus stays in the sheet.
    if (!sheet.node.hasAttribute('data-leaving') && !sheet.panel.contains(doc.activeElement)) sheet.panel.focus({ preventScroll: true });
  }
  sheet = openSheet(doc, screen.host(), {
    title: jt('remote.pwa.board.proposes', 'Jenny proposes changes'),
    children: [blocked ? pad(doc, [words(doc, blocked, 'rp-note')]) : null, line, list],
  });
  paint();
}

module.exports = {
  openCardSheet, openAddNote, openProposalSheet, applyBoard, addNoteText,
};
