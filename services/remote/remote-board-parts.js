'use strict';

// What a phone sees of a board and may change on it (row 277, Wave 5), the same for the owner's boards and a team's:
// a document rebuilt field by field, and one phone word turned into one operation of the board model. The model, its
// limits and its revisions decide; nothing here writes.
const crypto = require('node:crypto');
const { cleanText } = require('./remote-snapshot-projector');
const { remoteError } = require('./remote-errors');
const { cardLabel } = require('../boards/board-proposal-reader');

const REFUSALS = Object.freeze({
  disabled: ['invalid_request', 'boards_off'], not_found: ['not_found'], missing_target: ['not_found', 'card'], limit: ['invalid_request', 'board_limit'],
  stale: ['stale_approval', 'card_changed'], read_only: ['invalid_request', 'board_read_only'], io: ['not_reachable', 'boards'],
  nothing: ['invalid_request', 'nothing_to_undo'], nothing_to_undo: ['invalid_request', 'nothing_to_undo'], empty: ['invalid_request', 'nothing_to_undo'],
  nothing_pending: ['stale_approval', 'proposal_changed'],
});

// What a refusal of the board model or its service says to a phone.
const boardRefusal = (reason) => remoteError(...(Object.hasOwn(REFUSALS, String(reason)) ? REFUSALS[reason] : ['invalid_request', 'board_refused']));

const TEXT_BAD = /(?![\n\t])[\p{Cc}\p{Cs}\u2028\u2029]/gu;
const HEX = /^[0-9a-f]{64}$/;

// Text of more than one line: no control character but a line break and a tab, cut at `max`.
function multiline(value, max) {
  const clean = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').replace(TEXT_BAD, '') : '';
  return clean.length > max ? clean.slice(0, max).toWellFormed() : clean;
}

const whole = (value) => (Number.isFinite(value) ? Math.round(value) : 0);
const boxOf = (item) => ({ x: whole(item.x), y: whole(item.y), w: whole(item.w), h: whole(item.h) });

// `seesChat(id)`: a card of a chat this phone may not see says only that it is one.
function cardData(card, seesChat) {
  const data = card.data || {};
  switch (card.kind) {
    case 'note': return { text: multiline(data.text, 4000) };
    case 'file': return { title: cleanText(data.title, 200), path: cleanText(data.path, 1024) };
    case 'image': return { picture: HEX.test(data.asset) ? data.asset : '', alt: cleanText(data.alt, 1000) };
    case 'link': return { title: cleanText(data.title, 200), url: /^https?:\/\//i.test(data.url) ? cleanText(data.url, 2048) : '' };
    case 'chat': return seesChat(data.session_id)
      ? { session_id: data.session_id, title: cleanText(data.title, 200), excerpt: multiline(data.excerpt, 400) } : { hidden: true };
    default: return { title: cleanText(data.title, 200) };
  }
}

function projectBoard(board, { seesChat }) {
  return {
    board_id: board.id, name: cleanText(board.name, 200), rev: board.rev,
    cards: Object.values(board.cards).map((card) => ({
      card_id: card.id, kind: card.kind, ...boxOf(card), z: whole(card.z), group_id: card.group_id || '', tone: cleanText(card.data?.tone, 24),
      geo_rev: card.geo_rev, content_rev: card.content_rev, ...cardData(card, seesChat),
    })),
    connectors: Object.values(board.connectors).map((line) => ({
      from: line.from, to: line.to, label: cleanText(line.label, 200), dashed: line.style === 'dashed', ends: line.ends,
    })),
    groups: Object.values(board.groups).map((group) => ({ group_id: group.id, title: cleanText(group.title, 200), tone: cleanText(group.tone, 24), ...boxOf(group) })),
  };
}

// What a proposed change says (services/boards/board-proposal-reader.js), whole: it is what the person decides on.
const SUMMARY_FIELDS = Object.freeze(['title', 'text', 'label', 'url', 'path', 'from', 'to', 'before', 'after', 'group']);

// Where a summary names something by the words on it, by the change's type.
const NAMING = Object.freeze({ connect: ['from', 'to'], remove: ['label'], move: ['label'], append: ['label'] });

// The names a proposal may use for what is on the owner's board or in the proposal itself. The card of a chat phones may
// not see is not among them, and neither is a name the board no longer has: it may have been that chat's.
function knownNames(board, proposal, seesChat) {
  const cards = Object.values(board.cards).filter((card) => card.kind !== 'chat' || seesChat(card.data?.session_id));
  const added = proposal.changes.filter((change) => change.class === 'addition').map(({ summary = {} }) => cardLabel({ kind: 'note', data: { text: summary.title || summary.text || summary.url || summary.path } }));
  return new Set([...cards.map(cardLabel), ...Object.values(board.groups).map((group) => group.title), ...added]);
}

function summaryOf(change, names) {
  const summary = change.summary && typeof change.summary === 'object' ? change.summary : {};
  const unsaid = (key) => names !== null && (NAMING[change.type] || []).includes(key) && !names.has(summary[key]);
  return Object.fromEntries(SUMMARY_FIELDS.map((key) => [key, unsaid(key) ? '' : multiline(summary[key], 4000)]).filter(([, value]) => value !== ''));
}

// Only what still waits for an answer, and all of it: one tap may accept or decline the rest of a proposal. A closed one is
// history the PC keeps. `board` is given for the owner's own, whose cards may be of chats phones may not see.
function projectProposals(proposals, { board = null, seesChat = () => true } = {}) {
  return (Array.isArray(proposals) ? proposals : []).filter((proposal) => proposal?.open === true && seesChat(proposal.sessionId)).slice(0, 20).map((proposal) => {
    const names = board && knownNames(board, proposal, seesChat);
    return {
      proposal_id: String(proposal.id),
      changes: (proposal.changes || []).filter((change) => change.state === 'pending').map((change) => ({
        n: change.n, adds: change.class === 'addition', type: cleanText(change.type, 40), summary: summaryOf(change, names),
      })),
    };
  }).filter((proposal) => proposal.changes.length > 0);
}

// One batch of one operation; its id makes a repeat harmless.
function changeBatch(params) {
  const ops = {
    add_note: () => ({ op: 'card.add', card: { id: crypto.randomUUID(), kind: 'note', data: { text: multiline(params.text, 4000), tone: null } } }),
    edit_note: () => ({ op: 'card.edit', id: params.card_id, content_rev: params.content_rev, data: { text: multiline(params.text, 4000) } }),
    move: () => ({ op: 'card.place', id: params.card_id, geo_rev: params.geo_rev, x: params.x, y: params.y }),
    remove: () => ({ op: 'card.remove', id: params.card_id, content_rev: params.content_rev }),
  };
  return { batch_id: `phone-${crypto.randomUUID()}`, ops: [ops[params.action]()] };
}

// Only a note holds text of the phone's; every other card is edited where it can be drawn.
function assertEditable(board, params) {
  if (params.action !== 'edit_note') return;
  const card = Object.hasOwn(board.cards, params.card_id) ? board.cards[params.card_id] : null;
  if (!card) throw remoteError('not_found', 'card');
  if (card.kind !== 'note') throw remoteError('invalid_request', 'card_kind');
}

module.exports = { boardRefusal, multiline, projectBoard, projectProposals, changeBatch, assertEditable };
