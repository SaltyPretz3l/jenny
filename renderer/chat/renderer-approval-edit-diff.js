/* renderer/chat/renderer-approval-edit-diff.js -- the one box of a permission card (row 206 C13).
 * A card is approved against its exact fields (services/backend/chat-stream-exact-approval.js owns
 * the list). This module lays those fields out: a command in a code box, a file edit as a line by
 * line before and after, a new file as its content. The rule it never breaks: every exact field is
 * on the card whole. A field the layout places is drawn in its place; every other field is listed
 * under it with its name and full value; every element that shows a field carries
 * data-approval-exact-field. Every character passes through the hidden-character marker
 * (quotedArgumentMarkup). Unchanged lines are never folded. When an edit cannot be read as lines
 * (an `edits` value that is not a plain list of edits, a size past the guard), the fields are shown
 * whole, each under its name, as the card showed them before. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererApprovalEditDiff = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const textUtils = globalThis.rendererApprovalText
    || (typeof require === 'function' ? require('./renderer-approval-text') : null);
  if (!textUtils || typeof textUtils.quotedArgumentMarkup !== 'function') {
    throw new Error('renderer-approval-text must load before renderer/chat/renderer-approval-edit-diff.js');
  }
  const { boundedText, quotedArgumentMarkup, hiddenContents } = textUtils;

  // Old lines times new lines, counted on the part that differs. Past it the fields are shown whole.
  const DIFF_GUARD_CELLS = 250000;
  const FILE_NAME_MAX_CHARS = 80;
  // The field a command-like tool runs: it takes the code box.
  const PRIMARY_FIELDS = Object.freeze({
    run_command: 'command', monitor: 'command', terminal_run: 'command', run_temp_script: 'script', python_execute: 'code',
  });
  const COMMAND_TOOLS = new Set(['run_command', 'monitor', 'terminal_run']);
  const PATH_FIELDS = ['file_path', 'path'];
  const CONTENT_FIELDS = ['content', 'file_content'];
  const EDIT_ITEM_KEYS = new Set(['old_string', 'new_string', 'replace_all']);
  const SIGNS = Object.freeze({ add: '+', del: '−', ctx: '' });

  /**
   * Old and new text as lines: `ctx` on both sides, `del` only in the old text, `add` only in the
   * new. Every line of both texts is in the result, in order. Null past the size guard.
   */
  function diffLines(oldText, newText) {
    const a = String(oldText).split('\n');
    const b = String(newText).split('\n');
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
    const n = endA - start;
    const m = endB - start;
    if (n * m > DIFF_GUARD_CELLS) return null;
    // Longest common run of lines in the part that differs, filled from the end backwards.
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        lcs[i * width + j] = a[start + i] === b[start + j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
      }
    }
    // Lines are compared with their line ending. A CR before the LF is not marked on a line that
    // is the same on both sides, nor on a changed line while both texts end every line that way
    // (the whole-field display does not mark it either). Where the two texts end their lines
    // differently the changed lines keep the mark, so a change of line ending can be seen.
    const bare = (lines) => lines.map((line, index) => (index < lines.length - 1 && line.endsWith('\r') ? line.slice(0, -1) : line));
    const crlf = (lines) => lines.every((line, index) => index === lines.length - 1 || line.endsWith('\r'));
    const sameA = bare(a);
    const sameEndings = crlf(a) && crlf(b);
    const shownA = sameEndings ? sameA : a;
    const shownB = sameEndings ? bare(b) : b;
    const out = [];
    for (let index = 0; index < start; index += 1) out.push({ kind: 'ctx', text: sameA[index] });
    let dels = [];
    let adds = [];
    const flush = () => {
      for (const text of dels) out.push({ kind: 'del', text });
      for (const text of adds) out.push({ kind: 'add', text });
      dels = [];
      adds = [];
    };
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        flush();
        out.push({ kind: 'ctx', text: sameA[start + i] });
        i += 1;
        j += 1;
      } else if (j < m && (i >= n || lcs[i * width + j + 1] > lcs[(i + 1) * width + j])) {
        adds.push(shownB[start + j]);
        j += 1;
      } else {
        dels.push(shownA[start + i]);
        i += 1;
      }
    }
    flush();
    for (let index = endA; index < a.length; index += 1) out.push({ kind: 'ctx', text: sameA[index] });
    return out;
  }

  /**
   * The `edits` field as a list of edits, or null when it is anything else. The field's text must be
   * exactly the serialization of the list it parses to (so nothing in the text goes unshown: no
   * duplicate key, no second spelling), and each edit may hold only what the layout places.
   */
  function parseEditsField(text) {
    if (typeof text !== 'string' || !text.trim().startsWith('[')) return null;
    let parsed;
    try { parsed = JSON.parse(text); } catch (_error) { return null; }
    if (!Array.isArray(parsed) || !parsed.length) return null;
    let canonical;
    try { canonical = JSON.stringify(parsed, null, 2); } catch (_error) { return null; }
    if (canonical !== text) return null;
    const edits = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      if (typeof item.old_string !== 'string' || typeof item.new_string !== 'string') return null;
      const keys = Object.keys(item);
      if (keys.some((key) => !EDIT_ITEM_KEYS.has(key))) return null;
      const hasReplaceAll = Object.prototype.hasOwnProperty.call(item, 'replace_all');
      if (hasReplaceAll && typeof item.replace_all !== 'boolean') return null;
      edits.push({ oldText: item.old_string, newText: item.new_string, ...(hasReplaceAll ? { replaceAll: item.replace_all } : {}) });
    }
    return edits;
  }

  function fieldMap(exact) {
    const fields = exact && Array.isArray(exact.fields) ? exact.fields : [];
    const map = new Map();
    for (const field of fields) {
      if (!field || typeof field.name !== 'string' || typeof field.text !== 'string' || map.has(field.name)) return null;
      map.set(field.name, field.text);
    }
    return map;
  }

  function firstPresent(map, names) {
    return names.find((name) => map.has(name)) || '';
  }

  function baseName(pathText) {
    const parts = String(pathText || '').split(/[\\/]/).filter(Boolean);
    return boundedText(parts.length ? parts[parts.length - 1] : '', FILE_NAME_MAX_CHARS);
  }

  /** What the card asks, for its title: a command, an edit or a write of a named file, or a tool. */
  function describeExactApproval(exact, toolName) {
    const map = fieldMap(exact) || new Map();
    const pathField = firstPresent(map, PATH_FIELDS);
    const fileName = pathField ? baseName(map.get(pathField)) : '';
    if (toolName === 'edit_file') return { kind: 'edit', fileName };
    if (toolName === 'write_file') return { kind: 'write', fileName };
    if (COMMAND_TOOLS.has(toolName) && map.has('command')) return { kind: 'command', fileName: '' };
    return { kind: 'tool', fileName: '' };
  }

  // One exact field whole, under its name: the layout of a card that places nothing.
  function wholeFieldMarkup(name, text, escapeHtml, labelled) {
    return (labelled ? `<div class="tool-approval-exact-name">${escapeHtml(name)}</div>` : '')
      + `<pre class="tool-approval-command tool-approval-code" tabindex="0" data-approval-exact-field="${escapeHtml(name)}">`
      + `<code>${quotedArgumentMarkup(text, escapeHtml)}</code></pre>`;
  }

  function wholeFieldsMarkup(fields, escapeHtml) {
    const labelled = fields.length > 1;
    return fields.map((field) => wholeFieldMarkup(field.name, field.text, escapeHtml, labelled)).join('');
  }

  // A field the layout did not place: its name and its full value, under the box's main part.
  function extrasMarkup(map, placed, escapeHtml) {
    const names = [...map.keys()].filter((name) => !placed.has(name));
    if (!names.length) return '';
    return `<dl class="tool-approval-extras">` + names.map((name) => `<div class="tool-approval-extra">`
      + `<dt class="tool-approval-extra-name">${escapeHtml(name)}</dt>`
      + `<dd class="tool-approval-extra-value" data-approval-exact-field="${escapeHtml(name)}">${quotedArgumentMarkup(map.get(name), escapeHtml)}</dd>`
      + `</div>`).join('') + `</dl>`;
  }

  function fileMarkup(name, text, escapeHtml) {
    return `<div class="tool-approval-file" data-approval-exact-field="${escapeHtml(name)}">${quotedArgumentMarkup(text, escapeHtml)}</div>`;
  }

  function diffMarkup(lines, escapeHtml, exactFieldAttr) {
    return `<div class="tool-approval-diff" role="group" tabindex="0"`
      + ` aria-label="${escapeHtml(jt('approval.block.diffLabel', 'The exact change, line by line'))}"${exactFieldAttr}>`
      + lines.map((line) => `<div class="tool-approval-diff-line" data-diff-kind="${line.kind}">`
        + `<span class="tool-approval-diff-sign">${SIGNS[line.kind]}</span>`
        + `<span class="tool-approval-diff-text">${quotedArgumentMarkup(line.text, escapeHtml)}</span></div>`).join('')
      + `</div>`;
  }

  // The `edits` list: one before and after per edit, in order, each with its own replace_all when it has one.
  function editsMarkup(edits, escapeHtml) {
    const blocks = [];
    for (let index = 0; index < edits.length; index += 1) {
      const edit = edits[index];
      const lines = diffLines(edit.oldText, edit.newText);
      if (!lines) return '';
      const heading = edits.length > 1
        ? `<div class="tool-approval-edit-heading">${escapeHtml(jt('approval.block.editOf', 'Edit {index} of {count}', { index: index + 1, count: edits.length }))}</div>` : '';
      const replaceAll = Object.prototype.hasOwnProperty.call(edit, 'replaceAll')
        ? `<div class="tool-approval-extra"><span class="tool-approval-extra-name">replace_all</span>`
          + `<span class="tool-approval-extra-value">${escapeHtml(String(edit.replaceAll))}</span></div>` : '';
      blocks.push(`<div class="tool-approval-edit" data-approval-edit-index="${index + 1}">${heading}${diffMarkup(lines, escapeHtml, '')}${replaceAll}</div>`);
    }
    return `<div class="tool-approval-edits" data-approval-exact-field="edits">${blocks.join('')}</div>`;
  }

  function editPayload(map, escapeHtml) {
    const placed = new Set();
    let markup = '';
    const pathField = firstPresent(map, PATH_FIELDS);
    if (pathField) {
      markup += fileMarkup(pathField, map.get(pathField), escapeHtml);
      placed.add(pathField);
    }
    const hasOld = map.has('old_string');
    const hasNew = map.has('new_string');
    if (hasOld !== hasNew) return null;
    if (hasOld) {
      const lines = diffLines(map.get('old_string'), map.get('new_string'));
      if (!lines) return null;
      markup += diffMarkup(lines, escapeHtml, ' data-approval-exact-field="old_string new_string"');
      placed.add('old_string');
      placed.add('new_string');
    }
    if (map.has('edits')) {
      const edits = parseEditsField(map.get('edits'));
      const editsBlock = edits ? editsMarkup(edits, escapeHtml) : '';
      if (!editsBlock) return null;
      markup += editsBlock;
      placed.add('edits');
    }
    if (!hasOld && !map.has('edits')) return null;
    return { kind: 'edit', markup: markup + extrasMarkup(map, placed, escapeHtml) };
  }

  // A sensitive file: its path and small fields, and the one line that its contents are hidden, never a diff or a content block.
  function hiddenPayload(hidden, escapeHtml) {
    const map = fieldMap({ fields: hidden.fields });
    if (!map) return { kind: 'hidden', markup: hidden.noteMarkup + wholeFieldsMarkup(hidden.fields, escapeHtml) };
    const pathField = firstPresent(map, PATH_FIELDS);
    const markup = (pathField ? fileMarkup(pathField, map.get(pathField), escapeHtml) : '') + hidden.noteMarkup;
    return { kind: 'hidden', markup: markup + extrasMarkup(map, new Set(pathField ? [pathField] : []), escapeHtml) };
  }

  function writePayload(map, escapeHtml) {
    const contentField = firstPresent(map, CONTENT_FIELDS);
    if (!contentField) return null;
    const placed = new Set([contentField]);
    let markup = '';
    const pathField = firstPresent(map, PATH_FIELDS);
    if (pathField) {
      markup += fileMarkup(pathField, map.get(pathField), escapeHtml);
      placed.add(pathField);
    }
    markup += wholeFieldMarkup(contentField, map.get(contentField), escapeHtml, false);
    return { kind: 'write', markup: markup + extrasMarkup(map, placed, escapeHtml) };
  }

  function commandPayload(map, toolName, escapeHtml) {
    const primary = PRIMARY_FIELDS[toolName];
    if (!primary || !map.has(primary)) return null;
    return {
      kind: 'command',
      markup: wholeFieldMarkup(primary, map.get(primary), escapeHtml, false) + extrasMarkup(map, new Set([primary]), escapeHtml),
    };
  }

  /**
   * The box: every exact field of the approval, whole. `exact` is the card's normalized presentation
   * ({ fields: [{ name, text }] }); a presentation that is too large never reaches this function.
   */
  function renderExactPayload(exact, toolName, escapeHtml) {
    const fields = exact && Array.isArray(exact.fields) ? exact.fields : [];
    const map = fieldMap(exact);
    const hidden = toolName === 'edit_file' || toolName === 'write_file' ? hiddenContents(exact, escapeHtml) : null;
    let placed = null;
    if (hidden) placed = hiddenPayload(hidden, escapeHtml);
    else if (map) {
      if (toolName === 'edit_file') placed = editPayload(map, escapeHtml);
      else if (toolName === 'write_file') placed = writePayload(map, escapeHtml);
      else placed = commandPayload(map, toolName, escapeHtml);
    }
    const kind = placed ? placed.kind : 'fields';
    return `<div class="tool-approval-payload tool-approval-exact" data-approval-exact-input data-approval-payload-kind="${kind}">`
      + (placed ? placed.markup : wholeFieldsMarkup(fields, escapeHtml))
      + `</div>`;
  }

  return { DIFF_GUARD_CELLS, describeExactApproval, diffLines, parseEditsField, renderExactPayload };
});
