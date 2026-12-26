'use strict';

// Row 257, helper panel: a helper's own saved rows as the panel reads them. `summarizeTurn` is the cheap pass every
// detail read makes (tool counts, last note); `buildTranscript` makes the entries, only when the Transcript tab asks.
// Every field goes through the saved report's cleaners (secrets redacted; a refused or failed call also loses its
// paths). Everything here is another session's model or tool text: it leaves bounded and none of it is logged.

const { normalizeTranscriptEntry, transcriptField } = require('./subagent-report-metadata');
const { labelOrNull } = require('../chat-workspace-linked-detail');

const CAPS = Object.freeze({ note: 4000, input: 1000, output: 2000 });
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_NOTE_CHARS = 4000;
const MAX_TOOL_NAMES = 40;
const RAW_SLACK = 4; // a huge field is cut to this multiple of its cap before it is cleaned
const nonBlank = (value) => typeof value === 'string' && /\S/u.test(value);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const millis = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : null);

// Cut before cleaning. The last word goes (half a secret is one the redactor cannot know), and so does a PEM block
// whose end the cut removed.
function precut(value, cap) {
  if (typeof value !== 'string' || value.length <= cap * RAW_SLACK) return { value, cut: false };
  let text = value.slice(0, cap * RAW_SLACK).replace(/[\uD800-\uDBFF]$/u, '');
  const word = text.search(/\s\S*$/u);
  if (word > cap) text = text.slice(0, word);
  const begin = text.lastIndexOf('-----BEGIN');
  if (begin !== -1 && !text.includes('-----END', begin)) text = text.slice(0, begin);
  return { value: text, cut: true };
}

// -> { text, cut } through the existing field cleaner, or null for no text.
function cleanText(value, cap) {
  const raw = precut(value, cap);
  const field = transcriptField(raw.value, cap, false, { left: Infinity });
  return field.text ? { text: field.text, cut: field.cut || raw.cut } : null;
}

// An approved call is saved twice under one call id: waiting, then as it ran after the answer. The last row speaks; an
// earlier one keeps only its thoughts, so a call is listed and counted once.
function oncePerCall(rows) {
  const last = new Map();
  rows.forEach((row, index) => { if (row?.tool_call?.call_id) last.set(row.tool_call.call_id, index); });
  return rows.map((row, index) => (row?.tool_call?.call_id && last.get(row.tool_call.call_id) !== index
    ? { ...row, kind: undefined, tool_call: undefined, content: '' } : row));
}

const isNote = (row) => row?.role === 'assistant' && !row.tool_call && nonBlank(row.content);

// One pass over a turn's rows: how often each tool was called, the last thing the helper wrote and, while it runs, its
// newest call in full (what the Overview shows it doing now).
function summarizeTurn(rows, { live = false } = {}) {
  const counts = new Map();
  let note = '';
  let call = null;
  for (const row of rows) {
    if (isNote(row)) note = row.content;
    const name = row?.tool_call ? labelOrNull(row.tool_call.tool_name) : null;
    if (name) call = row.tool_call;
    if (name && (counts.has(name) || counts.size < MAX_TOOL_NAMES)) counts.set(name, (counts.get(name) || 0) + 1);
  }
  const result = live && call ? rows.findLast((row) => row?.tool_result?.call_id === call.call_id)?.tool_result : null;
  return { toolCounts: Object.fromEntries(counts), lastNote: cleanText(note, MAX_NOTE_CHARS)?.text || '',
    lastCall: live && call ? toolEntry(call, result, live) : null };
}

// The display name the saved report gives comes from the sidecar's catalog, which Electron does not hold.
const displayOf = (tool) => String(tool).split(/[_\-\s]+/u).filter(Boolean)
  .map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');

// What a finished call found or changed, from the result's own metadata.
function hintOf(tool, metadata) {
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  const diffs = (Array.isArray(meta.diffs) && meta.diffs.length ? meta.diffs : [meta.diff])
    .filter((diff) => diff && count(diff.additions) !== null && count(diff.deletions) !== null);
  if (diffs.length) {
    return { kind: 'changes', added: diffs.reduce((sum, d) => sum + d.additions, 0), removed: diffs.reduce((sum, d) => sum + d.deletions, 0) };
  }
  const start = count(meta.returned_line_start);
  const end = count(meta.returned_line_end);
  if (start && end !== null && end >= start) return { kind: 'lines', start, end };
  const matches = count(meta.total_match_count) ?? count(meta.match_count);
  if (matches !== null) return { kind: tool === 'glob_files' ? 'files' : 'matches', count: matches };
  const files = count(meta.total_entries) ?? count(meta.returned_count) ?? count(meta.file_count);
  return files === null ? null : { kind: 'files', count: files };
}

// The call's input as text: the saved JSON when the row has it, so a whole input is never stringified twice.
function inputOf(call) {
  if (nonBlank(call.input_json)) return call.input_json === '{}' ? '' : call.input_json;
  if (!call.input || typeof call.input !== 'object' || !Object.keys(call.input).length) return '';
  try { return JSON.stringify(call.input); } catch { return ''; }
}

function toolEntry(call, result, live) {
  const status = result ? (result.is_error === true ? 'failed' : 'completed') : (live ? 'running' : 'interrupted');
  const input = precut(inputOf(call), CAPS.input);
  const rawOutput = typeof result?.output_text === 'string' ? result.output_text : '';
  const output = precut(rawOutput, CAPS.output);
  const entry = normalizeTranscriptEntry({
    kind: 'tool', call_id: call.call_id, tool: call.tool_name, display: displayOf(call.tool_name), status,
    input: input.value, input_truncated: input.cut, output: output.value,
    ...(output.cut ? { output_chars: rawOutput.length } : {}),
    error_code: result?.error_code, ms: millis(result?.duration_ms ?? call.duration_ms),
  }, { left: Infinity }, CAPS);
  const hint = entry && status === 'completed' ? hintOf(entry.tool, result.metadata) : null;
  return hint ? { ...entry, hint } : entry;
}

function noteEntry(kind, value, ms = null) {
  const raw = precut(value, CAPS.note);
  const entry = normalizeTranscriptEntry({ kind, text: raw.value, truncated: raw.cut, ms }, { left: Infinity }, CAPS);
  return entry && entry.text ? entry : null;
}

// The turn's entries as unbuilt thunks, newest first: a row's own note or call, then its thoughts.
function* newestFirst(rows, results, live) {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row?.role !== 'assistant') continue;
    const call = row.tool_call;
    if (call) {
      if (nonBlank(call.tool_name)) yield () => toolEntry(call, results.get(call.call_id), live);
    } else if (nonBlank(row.content)) yield () => noteEntry('text', row.content);
    const thoughts = Array.isArray(row.reasoning?.entries) ? row.reasoning.entries : [];
    for (let j = thoughts.length - 1; j >= 0; j -= 1) {
      const thought = thoughts[j];
      if (nonBlank(thought?.text)) yield () => noteEntry('thought', thought.text, millis(thought.ms ?? thought.duration_ms));
    }
  }
}

const bytesOf = (entry) => ['text', 'input', 'output']
  .reduce((sum, key) => sum + (entry[key] ? Buffer.byteLength(entry[key], 'utf8') : 0), 0);

// -> { entries (oldest first), dropped }. The text total is spent from the newest entry back: once an entry does not
// fit, it and everything older is left out whole and only counted. The newest entry is always kept.
function buildTranscript(rows, { live = false } = {}) {
  const results = new Map();
  for (const row of rows) if (row?.tool_result?.call_id) results.set(row.tool_result.call_id, row.tool_result);
  const entries = [];
  let spent = 0;
  let dropped = 0;
  for (const build of newestFirst(rows, results, live)) {
    if (dropped) { dropped += 1; continue; }
    const entry = build();
    if (!entry) continue;
    const size = bytesOf(entry);
    if (entries.length && spent + size > MAX_TEXT_BYTES) { dropped = 1; continue; }
    spent += size;
    entries.push(entry);
  }
  return { entries: entries.reverse(), dropped };
}

module.exports = { buildTranscript, cleanText, oncePerCall, summarizeTurn };
