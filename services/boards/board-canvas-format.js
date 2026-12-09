'use strict';

// Reading a JSON Canvas file (jsoncanvas.org, version 1.0) as a project board (row 189, plan 5 of
// EXTERNAL_IDEAS_PROGRAM_2026-11-22). Pure: no fs, no Electron, no clock, no randomness (time, new ids and the file
// check come in as arguments). board-transfer.js does the dialog and the file IO; the export half is
// boardToCanvas in renderer/features/board/board-export.js.
//
//   { "nodes": [ { id, type: text|file|link|group, x, y, width, height, color?, ... } ],
//     "edges": [ { id, fromNode, toNode, fromEnd?: none|arrow, toEnd?: none|arrow, color?, label? } ] }
//
// A .canvas file comes from another tool, so unlike a .jennyboard file it is repaired, not refused: only the fields
// below are read (anything else in the file is ignored), every text is cleaned to what the board model takes, and what
// does not fit is turned into a note, cut or left out and counted in `changes`. normalizeBoard still decides at the end.
//
//   text node            a note; past 4,000 characters it is cut and ends with the cut mark
//   link node            a link card when the address is a web address the model takes, else a note holding it
//   file node            a file card when checkFile(path) finds a real file inside the project, else a note holding the path
//   group node           a group; a card that lies wholly inside one joins the smallest such group
//   any other node type  a note holding its text, or its type name
//   edge                 a connector between two cards; an edge to a group, to a missing node or to itself is left out
//   color "1".."6"       a tone by the table below (the export's table read backwards); a hex colour or "6" is left out
//
// Nodes come in the file's order, lowest first, which is the spec's stacking order. Past 500 cards, 50 groups or 1,000
// connectors the rest is left out, and so is an item that would take the board past the model's 2 MiB document cap.
// Every item gets a new id and a short name; the owner wrote every card now.

const model = require('./board-model');

const { LIMITS } = model;
const CANVAS_MAX_BYTES = 8 * 1024 * 1024; // a canvas is a few kilobytes; the whole file is parsed in the main process
const CLEAN_WINDOW = 64 * 1024; // only this much of one text is ever cleaned, so a huge string costs nothing
const COORD_MAX = 1e6; // the model's COORD_MAX and SIZE_MAX
const SIZE_MIN = 8;
const LINE_MAX = 200; // the model's FIELD_MAX.title, .label and .name
const URL_MAX = 2048;
const PATH_MAX = 1024;
const CUT_MARK = ' … [cut]';
const DEFAULT_NAME = 'Canvas';
const DEFAULT_GROUP = 'Group';
const TONE_BY_COLOR = Object.freeze({ 1: 'red', 2: 'amber', 3: 'amber', 4: 'green', 5: 'blue' });
const URL_RE = /^https?:\/\/[^\s/?#]+\S*$/i;
// eslint-disable-next-line no-control-regex -- the characters the model refuses in note text (it keeps \n and \t).
const TEXT_BAD_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;
// eslint-disable-next-line no-control-regex -- the characters the model refuses in a single-line field.
const LINE_BAD_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

const fail = (reason, extra) => (extra ? { ok: false, reason, ...extra } : { ok: false, reason });
const isPlainObject = (v) => v !== null && typeof v === 'object' && Object.prototype.toString.call(v) === '[object Object]';
const own = (obj, key) => (Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined);
const str = (v) => (typeof v === 'string' ? v : '');

// Cuts to `max` UTF-16 units without splitting a surrogate pair.
function cutTo(text, max) {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** A single-line field: control characters and line breaks become one space, then the cap. */
function cleanLine(value, max) {
  return cutTo(str(value).slice(0, CLEAN_WINDOW).replace(LINE_BAD_RE, ' ').trim(), max).trim();
}

function toneOf(color) {
  return typeof color === 'string' ? own(TONE_BY_COLOR, color) || null : null;
}

// { x, y, w, h } inside the model's ranges, or null when a number is missing.
function boxOf(node) {
  const { x, y, width, height } = node;
  if (![x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Math.round(n)));
  return { x: clamp(x, -COORD_MAX, COORD_MAX), y: clamp(y, -COORD_MAX, COORD_MAX), w: clamp(width, SIZE_MIN, COORD_MAX), h: clamp(height, SIZE_MIN, COORD_MAX) };
}

// The room left under the model's document cap: take(item) is false for an item that no longer fits. The cost is the
// item's own JSON plus its key, and for a card the group id it may be given afterwards.
function documentBudget() {
  let left = LIMITS.document_bytes - 4096; // the board's own frame
  return (item) => {
    const cost = Buffer.byteLength(JSON.stringify(item), 'utf8') + 96;
    if (cost > left) return false;
    left -= cost;
    return true;
  };
}

const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;

function readNodes(nodes, { makeId, now, checkFile, take }, changes) {
  const cards = {};
  const groups = {};
  const cardIds = new Map(); // the file's node id -> the new card id
  const seen = new Set();
  let alias = 0;
  let z = 0;
  let groupCount = 0;
  let tried = 0; // nodes read as a card, kept or not: the bound on file checks when the size cap refuses cards
  const leaveOut = () => { changes.dropped += 1; };
  const note = (raw) => {
    const whole = str(raw);
    let text = whole.slice(0, CLEAN_WINDOW).replace(/\r\n?/g, '\n').replace(TEXT_BAD_RE, '');
    if (text.length > LIMITS.note_chars || whole.length > CLEAN_WINDOW) {
      text = cutTo(text, LIMITS.note_chars - CUT_MARK.length) + CUT_MARK;
      changes.cut += 1;
    }
    return text;
  };
  const asNote = (raw, color) => { changes.converted += 1; return { kind: 'note', data: { text: note(raw), tone: toneOf(color) } }; };
  const cardOf = (node) => {
    if (node.type === 'text') return { kind: 'note', data: { text: note(node.text), tone: toneOf(node.color) } };
    if (node.type === 'link') {
      const url = str(node.url);
      return model.isLine(url, URL_MAX, false) && URL_RE.test(url) ? { kind: 'link', data: { url, title: '' } } : asNote(url, node.color);
    }
    if (node.type === 'file') {
      const filePath = str(node.file);
      let checked = null;
      if (filePath && filePath.length <= PATH_MAX && typeof checkFile === 'function') {
        try { checked = checkFile(filePath); } catch (_error) { checked = null; }
      }
      if (!checked || checked.ok !== true || typeof checked.relativePath !== 'string') return asNote(filePath, node.color);
      return { kind: 'file', data: { path: checked.relativePath, title: cleanLine(checked.relativePath.split('/').pop(), LINE_MAX) } };
    }
    return asNote(typeof node.text === 'string' ? node.text : cleanLine(node.type, 40), node.color);
  };
  for (const node of nodes) {
    const box = isPlainObject(node) && typeof node.id === 'string' && !seen.has(node.id) ? boxOf(node) : null;
    if (!box) { leaveOut(); continue; }
    seen.add(node.id);
    if (node.type === 'group') {
      if (groupCount >= LIMITS.groups) { leaveOut(); continue; }
      const group = { id: makeId(), alias: `${model.ALIAS_LETTER.group}${alias + 1}`, title: cleanLine(node.label, LINE_MAX) || DEFAULT_GROUP, ...box, tone: toneOf(node.color), geo_rev: 0, content_rev: 0 };
      if (!take(group)) { leaveOut(); continue; }
      alias += 1;
      groupCount += 1;
      groups[group.id] = group;
      continue;
    }
    if (tried >= LIMITS.cards) { leaveOut(); continue; }
    tried += 1;
    const before = { cut: changes.cut, converted: changes.converted };
    const { kind, data } = cardOf(node);
    const card = { id: makeId(), alias: `${model.ALIAS_LETTER[kind]}${alias + 1}`, kind, ...box, z, group_id: null, geo_rev: 0, content_rev: 0,
      created_by: 'owner', updated_by: 'owner', created_at: now, updated_at: now, data };
    if (!take(card)) { Object.assign(changes, before); leaveOut(); continue; } // a card left out was neither cut nor turned into a note
    alias += 1;
    z += 1;
    cardIds.set(node.id, card.id);
    cards[card.id] = card;
  }
  const byArea = Object.values(groups).sort((a, b) => a.w * a.h - b.w * b.h);
  for (const card of Object.values(cards)) {
    const home = byArea.find((group) => inside(card, group));
    if (home) card.group_id = home.id;
  }
  return { cards, groups, cardIds, nextAlias: alias + 1 };
}

function readEdges(edges, cardIds, { makeId, take }, changes) {
  const connectors = {};
  let count = 0;
  for (const edge of edges) {
    let from = count < LIMITS.connectors && isPlainObject(edge) && typeof edge.fromNode === 'string' ? cardIds.get(edge.fromNode) : undefined;
    let to = from && typeof edge.toNode === 'string' ? cardIds.get(edge.toNode) : undefined;
    if (!from || !to || from === to) { changes.dropped += 1; continue; }
    // The spec's defaults: no arrow at the start, an arrow at the end.
    const atStart = edge.fromEnd === 'arrow';
    const atEnd = edge.toEnd !== 'none';
    if (atStart && !atEnd) [from, to] = [to, from]; // a connector's one arrow is at its `to` end
    const connector = { id: makeId(), from, to, label: cleanLine(edge.label, LINE_MAX), style: 'solid', tone: toneOf(edge.color),
      ends: atStart && atEnd ? 'both' : atStart || atEnd ? 'end' : 'none', content_rev: 0 };
    if (!take(connector)) { changes.dropped += 1; continue; }
    connectors[connector.id] = connector;
    count += 1;
  }
  return connectors;
}

/**
 * fromCanvas(text, { makeId, now, projectId, newBoardId, name, checkFile }) ->
 *   { ok: true, board, pictures: [], changes: { cut, converted, dropped } } | { ok: false, reason }.
 * Reasons: too_large (past 8 MiB, with limit: 'canvas_bytes'), canvas_format (not JSON, not an object, `nodes` / `edges`
 * not a list, or an object holding neither but other keys; `{}` is an empty canvas), limit, invalid.
 * `name` is the board's name (the caller takes it from the file's name and makes it unique). `checkFile(path)` answers
 * { ok: true, relativePath } for a real file inside the project; without it every file node becomes a note.
 */
function fromCanvas(text, { makeId, now, projectId, newBoardId, name, checkFile } = {}) {
  try {
    if (typeof text !== 'string') return fail('canvas_format');
    if (text.length > CANVAS_MAX_BYTES || Buffer.byteLength(text, 'utf8') > CANVAS_MAX_BYTES) return fail('too_large', { limit: 'canvas_bytes' });
    let value;
    try { value = JSON.parse(text); } catch (_error) { return fail('canvas_format'); }
    if (!isPlainObject(value)) return fail('canvas_format');
    if (!('nodes' in value) && !('edges' in value) && Object.keys(value).length) return fail('canvas_format');
    const { nodes = [], edges = [] } = value;
    if (!Array.isArray(nodes) || !Array.isArray(edges)) return fail('canvas_format');
    if (typeof makeId !== 'function') return fail('invalid');
    const changes = { cut: 0, converted: 0, dropped: 0 };
    const take = documentBudget();
    const read = readNodes(nodes, { makeId, now, checkFile, take }, changes);
    const connectors = readEdges(edges, read.cardIds, { makeId, take }, changes);
    const made = model.normalizeBoard({ schema_version: model.SCHEMA_VERSION, id: newBoardId, project_id: projectId,
      name: cleanLine(name, LINE_MAX) || DEFAULT_NAME, rev: 0, next_alias: read.nextAlias, created_at: now, updated_at: now,
      recent_batches: [], cards: read.cards, connectors, groups: read.groups });
    if (!made.ok) return made.reason === 'limit' ? fail('limit', made.limit ? { limit: made.limit } : undefined) : fail('invalid');
    return { ok: true, board: made.board, pictures: [], changes };
  } catch (_error) {
    return fail('invalid');
  }
}

module.exports = { CANVAS_MAX_BYTES, CUT_MARK, fromCanvas };
