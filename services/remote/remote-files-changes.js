'use strict';

// What the read-only files commands (row 229) know about a change: the edits a chat's own tool calls stored, and one
// file's Git diff made small enough for a phone. Pure: nothing here reads a file or runs Git.
const nodePath = require('node:path');
const { projectToolDiff, pathLabel, renderUnified } = require('./remote-diff-projector');

const EDIT_TOOLS = new Set(['write_file', 'edit_file']);
const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

// Two spellings of one file must meet in one row: Windows does not tell cases apart.
function pathKey(relPath, platform = process.platform) {
  return platform === 'win32' ? relPath.toLowerCase() : relPath;
}

// The path a tool was given, inside the folder it ran in; '' when it names a place elsewhere, which a phone never reads (JB-392).
function placeOf(given, root, path = nodePath) {
  const relative = path.relative(root, path.resolve(root, given));
  const outside = !relative || path.isAbsolute(relative) || relative.split(/[\\/]/)[0] === '..';
  return outside ? '' : relative.replace(/\\/g, '/');
}

// The finished write and edit calls of a chat, one entry a file, newest file first and each file's calls oldest first.
function collectEdits(rawRows, root, { path = nodePath, platform = process.platform } = {}) {
  const byFile = new Map();
  const rows = Array.isArray(rawRows) ? rawRows : [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const call = rows[index] && rows[index].kind === 'tool_use' ? rows[index].tool_call : null;
    if (!call || typeof call !== 'object' || !EDIT_TOOLS.has(call.tool_name)) continue;
    if ((typeof call.status === 'string' && call.status ? call.status : 'completed') !== 'completed') continue;
    const input = call.input && typeof call.input === 'object' && !Array.isArray(call.input) ? call.input : null;
    const given = input && [input.file_path, input.path].find((value) => typeof value === 'string' && value.trim());
    if (!given) continue;
    const place = placeOf(given, root, path);
    if (!place) continue;
    const key = pathKey(place, platform);
    if (!byFile.has(key)) byFile.set(key, { path: place, calls: [] });
    byFile.get(key).calls.unshift({ toolName: call.tool_name, input });
  }
  return byFile;
}

// A stored call as the phone's diff. `sensitive` hides the lines of a file whose name or real place is private.
function editDiff(call, { rootPath, sensitiveMemo, sensitive }) {
  const diff = projectToolDiff(call.toolName, call.input, { rootPath, sensitiveMemo, sensitive });
  if (!diff) return null;
  return {
    path_label: diff.path_label,
    unified: diff.unified,
    added: diff.added,
    removed: diff.removed,
    truncated: diff.truncated === true,
    ...(diff.sensitive === true ? { sensitive: true } : {}),
  };
}

function hiddenDiff(relPath, added, removed) {
  return {
    path_label: pathLabel(relPath), unified: '', added: added || 0, removed: removed || 0, truncated: true, sensitive: true,
  };
}

// The hunks of `git diff` output. Every line between them is Git's own header. A hunk says how many lines it has, so a
// removed line that reads "-- x" is never taken for a header.
function hunkLines(text) {
  const out = [];
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of String(text || '').split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line.charAt(0);
      if (mark !== '\\') {
        if (mark !== '+') oldLeft -= 1;
        if (mark !== '-') newLeft -= 1;
      }
      out.push(line);
      continue;
    }
    const head = HUNK_RE.exec(line);
    if (head) {
      oldLeft = head[1] === undefined ? 1 : Number(head[1]);
      newLeft = head[2] === undefined ? 1 : Number(head[2]);
      out.push(head[0]);
    } else if (line.startsWith('\\') && out.length) {
      out.push(line);
    }
  }
  return out;
}

function count(lines, mark) {
  let total = 0;
  for (const line of lines) if (line.startsWith(mark)) total += 1;
  return total;
}

// A file's diff since the last commit in the shape every other diff has. The counts are Git's when it gave them.
function commitDiff(relPath, { diff, truncated }, { added = null, removed = null } = {}) {
  const label = pathLabel(relPath);
  const lines = hunkLines(diff);
  const rendered = renderUnified([`--- ${label}`, `+++ ${label}`, ...lines]);
  return {
    path_label: label,
    unified: lines.length ? rendered.unified : '',
    added: added ?? count(lines, '+'),
    removed: removed ?? count(lines, '-'),
    truncated: truncated === true || rendered.truncated,
  };
}

module.exports = {
  collectEdits, commitDiff, editDiff, hiddenDiff, pathKey, placeOf,
};
