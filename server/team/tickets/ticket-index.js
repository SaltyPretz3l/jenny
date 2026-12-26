'use strict';

// Row 272: what a project's tickets answer without opening a ticket file: the order of a list, its filters, its pages, the counts and
// the labels in use, over the rows ticket-schema.js `rowOf` keeps in memory (ticket-store.js). Pure.
//
// Order: open tickets with a due date first, soonest first, then those without, newest number first; closed ones newest closed first.
// A cursor names the last row's place in that order (its due or closed date and its number), never an offset, so a ticket that is made
// or closed between two pages moves no other row into or out of the next one.

const { LIMITS } = require('../collab-contract');
const { isIso } = require('../../../services/host/team-chat-schema');
const { isClosedState, isDay, isNumber } = require('./ticket-schema');

const NO_DATE = '~'; // after every date

const inGroup = (row, group) => (group === 'open' ? !isClosedState(row.state) : row.state === group);
const placeOf = (row, group) => ({ d: group === 'open' ? row.due ?? NO_DATE : row.closed_at ?? '', n: row.number });

// Negative when `a` comes first.
function compare(a, b, group) {
  if (a.d !== b.d) return (a.d < b.d ? -1 : 1) * (group === 'open' ? 1 : -1);
  return b.n - a.n;
}

const encodeCursor = (place) => Buffer.from(JSON.stringify([place.d, place.n])).toString('base64url');

/** The place a cursor names in `group`, or null when it is not one this module writes. */
function decodeCursor(cursor, group) {
  let value;
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { return null; }
  if (!Array.isArray(value) || value.length !== 2 || !isNumber(value[1])) return null;
  const [d, n] = value;
  return (group === 'open' ? d === NO_DATE || isDay(d) : isIso(d)) ? { d, n } : null;
}

/** canHold(memberId): whether that member may have a ticket of this project now; asked once per member. */
function holders(canHold) {
  const known = new Map();
  return (memberId) => {
    if (memberId === null) return false;
    if (!known.has(memberId)) known.set(memberId, canHold(memberId) === true);
    return known.get(memberId);
  };
}

// The rows that pass a filter: `who` a member or 'none' (nobody, or someone who has left), `label`, `find` (a number or part of a title).
function matcher({ who, label, find }, holds) {
  const needle = typeof find === 'string' ? find.trim().toLowerCase() : '';
  const number = /^#?(\d{1,6})$/u.exec(needle)?.[1];
  return (row) => row.deleted_at === null
    && (who === undefined || (who === 'none' ? !holds(row.assignee) : row.assignee === who))
    && (label === undefined || row.label === label)
    && (needle === '' || (number !== undefined && String(row.number).startsWith(number)) || row.title.toLowerCase().includes(needle));
}

/**
 * One page of a group. rows: the project's rows. view(row): the row as the caller sees it (its bytes are what a page is measured in).
 * Answers { tickets, next, counts }, or null for a cursor that is not this list's.
 */
function listPage(rows, { group, cursor, ...filter }, { canHold, view }) {
  const after = cursor === undefined ? null : decodeCursor(cursor, group);
  if (cursor !== undefined && after === null) return null;
  const passes = matcher(filter, holders(canHold));
  const counts = { todo: 0, doing: 0, review: 0, done: 0, wont: 0 };
  const found = [];
  for (const row of rows) {
    if (!passes(row)) continue;
    counts[row.state] += 1;
    if (!inGroup(row, group)) continue;
    const place = placeOf(row, group);
    if (after === null || compare(after, place, group) < 0) found.push({ row, place });
  }
  found.sort((a, b) => compare(a.place, b.place, group));
  const tickets = [];
  let bytes = 0;
  let last = null;
  for (const { row, place } of found) {
    const shown = view(row);
    bytes += Buffer.byteLength(JSON.stringify(shown), 'utf8') + 1;
    if (tickets.length >= LIMITS.TICKET_PAGE_ROWS || (tickets.length > 0 && bytes > LIMITS.TICKET_PAGE_BYTES)) break;
    tickets.push(shown);
    last = place;
  }
  return { tickets, next: tickets.length < found.length ? encodeCursor(last) : null, counts };
}

/** The labels in use on standing tickets, by name. */
function labelsOf(rows) {
  const labels = new Set();
  for (const row of rows) if (row.label !== null && row.deleted_at === null) labels.add(row.label);
  return [...labels].sort((a, b) => a.localeCompare(b, 'en')).slice(0, LIMITS.TICKET_LABELS_MAX);
}

/** How many standing tickets are open and closed. */
function sizesOf(rows) {
  let open = 0;
  let shut = 0;
  for (const row of rows) if (row.deleted_at === null) { if (isClosedState(row.state)) shut += 1; else open += 1; }
  return { open, closed: shut };
}

/** The standing ticket a Project Chat was started from, or null. */
function linkedRow(rows, sessionId) {
  for (const row of rows) if (row.deleted_at === null && row.chats.includes(sessionId)) return row;
  return null;
}

module.exports = { holders, labelsOf, linkedRow, listPage, sizesOf };
