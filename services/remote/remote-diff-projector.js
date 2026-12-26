'use strict';

// Turns a completed edit_file or write_file call into a bounded unified diff
// a phone can show as plain text (row 229). Pure: it never reads a file, so a
// write_file diff is "everything added" and says it is new content.
const { REMOTE_LIMITS } = require('./remote-limits');
const { hiddenSummary, isSensitiveWriteInput } = require('../tools/sensitive-write-input');

const PATH_LABEL_MAX = 200;
// Above this many lines per side the LCS table would grow too large; the
// block is shown as wholly removed and wholly added instead.
const LCS_LINE_CAP = 2000;
const MAX_EDITS = 20;

// Control characters (C0, DEL, C1) are dropped from labels shown on a phone.
function isControl(code) {
  return code < 32 || (code >= 127 && code <= 159);
}

function pathLabel(value) {
  let out = '';
  for (const ch of String(value)) {
    if (!isControl(ch.codePointAt(0))) out += ch;
  }
  return out.slice(0, PATH_LABEL_MAX);
}

function splitLines(text) {
  if (text === '') return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// A line diff as [op, line] pairs: ' ' kept, '-' removed, '+' added.
function diffLines(oldLines, newLines) {
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start += 1;
  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld -= 1;
    endNew -= 1;
  }
  const ops = [];
  for (let i = 0; i < start; i += 1) ops.push([' ', oldLines[i]]);
  const a = oldLines.slice(start, endOld);
  const b = newLines.slice(start, endNew);
  if (a.length > LCS_LINE_CAP || b.length > LCS_LINE_CAP) {
    for (const line of a) ops.push(['-', line]);
    for (const line of b) ops.push(['+', line]);
  } else {
    pushLcsOps(ops, a, b);
  }
  for (let i = endOld; i < oldLines.length; i += 1) ops.push([' ', oldLines[i]]);
  return ops;
}

function pushLcsOps(ops, a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  // Suffix LCS lengths; lines are capped so a 16-bit cell cannot overflow.
  const table = new Uint16Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * cols + j] = a[i] === b[j]
        ? table[(i + 1) * cols + j + 1] + 1
        : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push([' ', a[i]]);
      i += 1;
      j += 1;
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      ops.push(['-', a[i]]);
      i += 1;
    } else {
      ops.push(['+', b[j]]);
      j += 1;
    }
  }
  for (; i < a.length; i += 1) ops.push(['-', a[i]]);
  for (; j < b.length; j += 1) ops.push(['+', b[j]]);
}

function cutToBytes(line, maxBytes) {
  const cut = Buffer.from(line, 'utf8').subarray(0, Math.max(0, maxBytes)).toString('utf8');
  return cut.replace(/\ufffd+$/, '');
}

// Joins header and body lines under the line and byte caps.
function renderUnified(lines) {
  const out = [];
  let bytes = 0;
  let truncated = false;
  for (const line of lines) {
    const size = Buffer.byteLength(line, 'utf8') + (out.length ? 1 : 0);
    if (out.length >= REMOTE_LIMITS.DIFF_MAX_LINES) {
      truncated = true;
      break;
    }
    if (bytes + size > REMOTE_LIMITS.DIFF_MAX_BYTES) {
      const room = REMOTE_LIMITS.DIFF_MAX_BYTES - bytes - (out.length ? 1 : 0);
      const part = cutToBytes(line, room);
      if (part) out.push(part);
      truncated = true;
      break;
    }
    out.push(line);
    bytes += size;
  }
  return { unified: out.join('\n'), truncated };
}

function emptyTruncated(label) {
  return { path_label: label, unified: '', added: 0, removed: 0, truncated: true };
}

function isString(value) {
  return typeof value === 'string';
}

function projectEdit(input, label) {
  let pairs;
  // R5.2 (security review): a hunk cannot show "every match" or edits past the cap, so either marks
  // the diff as not whole, and a phone then cannot allow it.
  let partial;
  if (isString(input.old_string) && isString(input.new_string)) {
    pairs = [[input.old_string, input.new_string]];
    partial = input.replace_all === true;
  } else if (Array.isArray(input.edits) && input.edits.length > 0) {
    pairs = [];
    partial = input.replace_all === true || input.edits.length > MAX_EDITS;
    for (const edit of input.edits.slice(0, MAX_EDITS)) {
      if (!edit || !isString(edit.old_string) || !isString(edit.new_string)) return null;
      if (edit.replace_all === true) partial = true;
      pairs.push([edit.old_string, edit.new_string]);
    }
  } else {
    return null;
  }
  let inputBytes = 0;
  for (const [oldText, newText] of pairs) inputBytes += Buffer.byteLength(oldText, 'utf8') + Buffer.byteLength(newText, 'utf8');
  if (inputBytes > REMOTE_LIMITS.DIFF_INPUT_MAX_BYTES) return emptyTruncated(label);
  const lines = [`--- ${label}`, `+++ ${label}`];
  let added = 0;
  let removed = 0;
  for (const [oldText, newText] of pairs) {
    const oldLines = splitLines(oldText);
    const newLines = splitLines(newText);
    lines.push(`@@ -1,${oldLines.length} +1,${newLines.length} @@`);
    for (const [op, line] of diffLines(oldLines, newLines)) {
      lines.push(op + line);
      if (op === '+') added += 1;
      else if (op === '-') removed += 1;
    }
  }
  const rendered = renderUnified(lines);
  return { path_label: label, unified: rendered.unified, added, removed, truncated: rendered.truncated || partial };
}

function projectWrite(input, label) {
  const content = isString(input.content) ? input.content : input.file_content;
  if (!isString(content)) return null;
  if (Buffer.byteLength(content, 'utf8') > REMOTE_LIMITS.DIFF_INPUT_MAX_BYTES) return emptyTruncated(label);
  const body = splitLines(content);
  const rendered = renderUnified(['--- /dev/null', '+++ new content', `@@ -0,0 +1,${body.length} @@`, ...body.map((line) => `+${line}`)]);
  return { path_label: label, unified: rendered.unified, added: body.length, removed: 0, truncated: rendered.truncated };
}

function firstString(...values) {
  return values.find(isString);
}

// Row 214 Q7: a credential file's change is only counted, never shown. `truncated` keeps the diff from
// being a whole one, and `hidden` carries the counts (absent when the input was already hidden).
function projectHidden(toolName, input, label) {
  const hidden = hiddenSummary(toolName, input);
  return {
    path_label: label, unified: '', added: hidden?.lines ?? hidden?.added_lines ?? 0, removed: hidden?.removed_lines ?? 0,
    truncated: true, sensitive: true, ...(hidden ? { hidden } : {}),
  };
}

// `options.sensitive`: the approval card already hid this change (a link to a credential file the path alone does not show).
// `options.rootPath`: project root used to follow links in past tool rows (row 214 S7).
function projectToolDiff(toolName, toolInput, options = {}) {
  if (toolName !== 'edit_file' && toolName !== 'write_file') return null;
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return null;
  const path = firstString(toolInput.file_path, toolInput.path);
  if (path === undefined) return null;
  const label = pathLabel(path);
  const diff = options.sensitive === true
    || isSensitiveWriteInput(toolInput, { rootPath: options.rootPath || null, sensitiveMemo: options.sensitiveMemo || null })
    ? projectHidden(toolName, toolInput, label)
    : (toolName === 'edit_file' ? projectEdit(toolInput, label) : projectWrite(toolInput, label));
  // A label that was cut or had characters removed is not the real destination: the diff is not whole.
  if (diff && label !== path) diff.truncated = true;
  return diff;
}

module.exports = { projectToolDiff, pathLabel, renderUnified, LCS_LINE_CAP };
