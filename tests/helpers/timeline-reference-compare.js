'use strict';

// Compares the four references of one recording row by row and matches every difference against
// tests/fixtures/timeline-reference/differences.json.

const COUNTED_BY_ID = ['tool_call_id', 'plan_id'];

// A row is the same row in two references when it is the same thing in the same turn, whatever its
// row id says: the ids themselves are compared as a field.
function keyRows(rows) {
  const seen = new Map();
  return rows.map((row) => {
    const discarded = row.discard_anchor || row.discard_hidden ? 'discarded' : '';
    const id = COUNTED_BY_ID.map((field) => row[field]).find(Boolean) || '';
    const base = [row.turn_id, row.kind, id, discarded].filter(Boolean).join(' ');
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    return { key: `${base} #${count}`, row };
  });
}

// The first row whose neighbours changed, among the rows both sides have.
function firstMoved(before, after) {
  const afterKeys = new Set(after.map((entry) => entry.key));
  const beforeKeys = new Set(before.map((entry) => entry.key));
  const left = before.filter((entry) => afterKeys.has(entry.key));
  const right = after.filter((entry) => beforeKeys.has(entry.key));
  const index = left.findIndex((entry, position) => entry.key !== right[position].key);
  return index < 0 ? null : { entry: left[index], from: left.map((item) => item.key), to: right.map((item) => item.key) };
}

function compareRows(beforeRows, afterRows) {
  const before = keyRows(beforeRows);
  const after = keyRows(afterRows);
  const afterByKey = new Map(after.map((entry) => [entry.key, entry.row]));
  const beforeKeys = new Set(before.map((entry) => entry.key));
  const found = [];
  for (const { key, row } of before) {
    const next = afterByKey.get(key);
    if (!next) {
      found.push({ row: key, kind: row.kind, field: 'missing', from: row, to: null });
      continue;
    }
    for (const field of new Set([...Object.keys(row), ...Object.keys(next)])) {
      if (JSON.stringify(row[field]) !== JSON.stringify(next[field])) {
        found.push({ row: key, kind: row.kind, field, from: row[field] ?? null, to: next[field] ?? null });
      }
    }
  }
  for (const { key, row } of after) {
    if (!beforeKeys.has(key)) found.push({ row: key, kind: row.kind, field: 'added', from: null, to: row });
  }
  const moved = firstMoved(before, after);
  if (moved) found.push({ row: moved.entry.key, kind: moved.entry.row.kind, field: 'order', from: moved.from, to: moved.to });
  return found;
}

function comparePair(scenario, between, before, after) {
  return [...compareRows(before.rows, after.rows), ...compareRows(before.decisions || [], after.decisions || [])]
    .map((difference) => ({ scenario, between, ...difference }));
}

/* Each turn's last live rows against its settled rows, then settled against stored and stored against
 * reopened. A turn that still waits when the page reopens has no settled rows: its live rows are
 * compared with stored. Stored rows carry no decisions, so those are compared from the last page. */
function compareRecording(scenario, { checkpoints, stored, reopened }) {
  const found = [];
  let live = null;
  let shown = null;
  for (const checkpoint of checkpoints) {
    if (checkpoint.phase === 'live') live = checkpoint;
    if (checkpoint.phase === 'terminal') found.push(...comparePair(scenario, ['live', 'terminal'], live, checkpoint));
    if (checkpoint.phase !== 'ending') shown = checkpoint;
  }
  const last = shown.phase;
  found.push(...comparePair(scenario, [last, 'stored'], { rows: shown.rows }, stored));
  found.push(...comparePair(scenario, ['stored', 'reopened'], stored, { rows: reopened.rows }));
  found.push(...comparePair(scenario, [last, 'reopened'], { rows: [], decisions: shown.decisions },
    { rows: [], decisions: reopened.decisions }));
  return found;
}

function entryMatches(entry, difference) {
  return entry.between.join() === difference.between.join()
    && (entry.scenarios === '*' || entry.scenarios.includes(difference.scenario))
    && entry.match.kind === difference.kind && entry.match.field === difference.field;
}

function matchDifferences(entries, differences) {
  const used = new Set();
  const unlisted = [];
  const ambiguous = [];
  for (const difference of differences) {
    const matching = entries.filter((entry) => entryMatches(entry, difference));
    if (!matching.length) unlisted.push(difference);
    if (matching.length > 1) ambiguous.push({ difference, entries: matching.map((entry) => entry.id) });
    for (const entry of matching) used.add(entry.id);
  }
  return { unlisted, ambiguous, unused: entries.filter((entry) => !used.has(entry.id)).map((entry) => entry.id) };
}

function describeDifference({ scenario, between, row, field, from, to }) {
  const show = (value) => JSON.stringify(value)?.slice(0, 160);
  return `${scenario}: ${between.join(' -> ')}: ${row}: ${field}: ${show(from)} -> ${show(to)}`;
}

// The first place two recordings of one scenario differ, as part, row and field.
function firstTraceDifference(saved, recorded, trail = []) {
  if (JSON.stringify(saved) === JSON.stringify(recorded)) return '';
  const nested = saved && recorded && typeof saved === 'object' && typeof recorded === 'object';
  if (!nested) return `${trail.join('.') || 'recording'}: saved ${JSON.stringify(saved)?.slice(0, 160)}, recorded ${JSON.stringify(recorded)?.slice(0, 160)}`;
  for (const field of new Set([...Object.keys(saved), ...Object.keys(recorded)])) {
    const label = saved[field]?.kind ? `${field}(${saved[field].kind})` : field;
    const found = firstTraceDifference(saved[field], recorded[field], [...trail, label]);
    if (found) return found;
  }
  return `${trail.join('.')}: the fields are in another order`;
}

module.exports = { compareRecording, describeDifference, firstTraceDifference, matchDifferences };
