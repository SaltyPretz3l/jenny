/* renderer/features/renderer-ide-lsp-convert.js - row 224 C8: the pure conversions between the
 * Language Server Protocol's shapes and Monaco's. No DOM, no Monaco calls: the Monaco enums
 * (CompletionItemKind, SymbolKind, MarkerSeverity, MarkerTag, CompletionItemInsertTextRule) arrive as
 * an argument object, so tests drive these with hand-written LSP 3.17 answers and plain objects.
 *
 * LSP positions are 0-based lines and 0-based UTF-16 columns; Monaco's are 1-based lines and
 * columns counted in the same UTF-16 units, so every position maps by adding or removing one.
 * Everything a server sends is untrusted text: hover and documentation markdown leave here as
 * { value, isTrusted: false, supportHtml: false } and plain text is escaped into markdown. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeLspConvert = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Monaco language id -> the server language that reads it (mirrors services/workspace-lsp-servers.js).
  const LANGUAGE_OF_ID = Object.freeze({
    c: 'cpp',
    cpp: 'cpp',
    'objective-c': 'cpp',
    'objective-cpp': 'cpp',
    cuda: 'cpp',
    python: 'python',
    typescript: 'typescript',
    typescriptreact: 'typescript',
    javascript: 'typescript',
    javascriptreact: 'typescript',
    rust: 'rust',
  });
  const LANGUAGE_IDS = Object.freeze(Object.keys(LANGUAGE_OF_ID));
  const LANGUAGES = Object.freeze(['cpp', 'python', 'typescript', 'rust']);

  function languageOfId(languageId) {
    const key = String(languageId || '');
    return Object.prototype.hasOwnProperty.call(LANGUAGE_OF_ID, key) ? LANGUAGE_OF_ID[key] : null;
  }

  // LSP kind number -> the enum member name Monaco uses (index = LSP number).
  const COMPLETION_KIND_NAMES = [null, 'Text', 'Method', 'Function', 'Constructor', 'Field', 'Variable', 'Class',
    'Interface', 'Module', 'Property', 'Unit', 'Value', 'Enum', 'Keyword', 'Snippet', 'Color', 'File', 'Reference',
    'Folder', 'EnumMember', 'Constant', 'Struct', 'Event', 'Operator', 'TypeParameter'];
  const SYMBOL_KIND_NAMES = [null, 'File', 'Module', 'Namespace', 'Package', 'Class', 'Method', 'Property', 'Field',
    'Constructor', 'Enum', 'Interface', 'Function', 'Variable', 'Constant', 'String', 'Number', 'Boolean', 'Array',
    'Object', 'Key', 'Null', 'EnumMember', 'Struct', 'Event', 'Operator', 'TypeParameter'];
  const SEVERITY_NAMES = { 1: 'Error', 2: 'Warning', 3: 'Info', 4: 'Hint' };
  const SEVERITY_FALLBACK = { Error: 8, Warning: 4, Info: 2, Hint: 1 };
  // LSP and Monaco number these the same way (1 Unnecessary, 2 Deprecated).
  const TAG_NAMES = { 1: 'Unnecessary', 2: 'Deprecated' };
  const SNIPPET_FALLBACK = 4;
  const COMPLETION_TAG_DEPRECATED = 1;
  const MARKDOWN_SYNTAX = /[\\`*_{}[\]()#+\-!~]/g;

  function isObject(value) {
    return value !== null && typeof value === 'object';
  }

  function isRange(range) {
    return isObject(range) && isObject(range.start) && isObject(range.end);
  }

  function toMonacoRange(range) {
    if (!isRange(range)) return null;
    return {
      startLineNumber: (Number(range.start.line) || 0) + 1,
      startColumn: (Number(range.start.character) || 0) + 1,
      endLineNumber: (Number(range.end.line) || 0) + 1,
      endColumn: (Number(range.end.character) || 0) + 1,
    };
  }

  function toLspPosition(position) {
    return { line: (Number(position?.lineNumber) || 1) - 1, character: (Number(position?.column) || 1) - 1 };
  }

  function toLspRange(range) {
    return {
      start: toLspPosition({ lineNumber: range?.startLineNumber, column: range?.startColumn }),
      end: toLspPosition({ lineNumber: range?.endLineNumber, column: range?.endColumn }),
    };
  }

  function enumValue(table, name, fallback) {
    const value = table && name != null ? table[name] : undefined;
    return typeof value === 'number' ? value : fallback;
  }

  // ---- diagnostics ------------------------------------------------------------------

  /**
   * One LSP diagnostic as Monaco marker data. `uriOfPath` (a function, or `enums.uriOfPath`) builds the
   * `resource` of each related-information entry from its project-relative path.
   */
  function diagnosticToMarker(diagnostic, enums, uriOfPath) {
    const d = diagnostic || {};
    const range = toMonacoRange(d.range) || { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 };
    const severityName = SEVERITY_NAMES[d.severity] || 'Error';
    const tags = (Array.isArray(d.tags) ? d.tags : [])
      .filter((tag) => TAG_NAMES[tag])
      .map((tag) => enumValue(enums?.MarkerTag, TAG_NAMES[tag], tag));
    const marker = Object.assign({
      severity: enumValue(enums?.MarkerSeverity, severityName, SEVERITY_FALLBACK[severityName]),
      message: String(d.message == null ? '' : d.message),
      source: d.source,
      code: d.code,
    }, range, { tags });
    const makeUri = typeof uriOfPath === 'function' ? uriOfPath : enums?.uriOfPath;
    const related = [];
    for (const info of Array.isArray(d.relatedInformation) ? d.relatedInformation : []) {
      const relatedRange = toMonacoRange(info?.range);
      if (!relatedRange || !info.path || typeof makeUri !== 'function') continue;
      related.push(Object.assign({ resource: makeUri(info.path), message: String(info.message || '') }, relatedRange));
    }
    if (related.length) marker.relatedInformation = related;
    return marker;
  }

  // ---- markdown and documentation ---------------------------------------------------

  function untrustedMarkdown(value) {
    return { value: String(value), isTrusted: false, supportHtml: false };
  }

  // A fence longer than any backtick run inside the code, so the code cannot close it.
  function fencedBlock(language, code) {
    const runs = String(code).match(/`+/g) || [];
    const fence = '`'.repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
    const lang = /^[\w+#.-]{0,40}$/.test(String(language || '')) ? String(language || '') : '';
    return `${fence}${lang}\n${code}\n${fence}`;
  }

  // One MarkupContent / MarkedString as markdown text ('' when empty).
  function markdownOf(part) {
    if (typeof part === 'string') return part;
    if (!isObject(part)) return '';
    if (typeof part.language === 'string' && part.kind === undefined) return fencedBlock(part.language, String(part.value ?? ''));
    const value = String(part.value ?? '');
    return part.kind === 'plaintext' ? value.replace(MARKDOWN_SYNTAX, '\\$&') : value;
  }

  function hoverToMonaco(result) {
    if (!isObject(result)) return null;
    const parts = Array.isArray(result.contents) ? result.contents : [result.contents];
    const contents = parts.map(markdownOf).filter((text) => text.trim()).map(untrustedMarkdown);
    if (!contents.length) return null;
    const hover = { contents };
    const range = toMonacoRange(result.range);
    if (range) hover.range = range;
    return hover;
  }

  // LSP `documentation`: a string is plain text, MarkupContent is markdown or plain text.
  function documentationOf(documentation) {
    if (typeof documentation === 'string') return documentation || undefined;
    if (!isObject(documentation)) return undefined;
    const value = String(documentation.value ?? '');
    if (!value.trim()) return undefined;
    return documentation.kind === 'markdown' ? untrustedMarkdown(value) : value;
  }

  // ---- text edits and completion ----------------------------------------------------

  function textEditsToMonaco(edits) {
    const out = [];
    for (const edit of Array.isArray(edits) ? edits : []) {
      const range = toMonacoRange(edit?.range);
      if (range) out.push({ range, text: String(edit.newText ?? '') });
    }
    return out;
  }

  // The insert range of a list's editRange (a Range or an { insert, replace } pair).
  function insertRangeOf(editRange) {
    if (!isObject(editRange)) return null;
    return toMonacoRange(editRange.insert || editRange);
  }

  // The insert range of an item's textEdit (a TextEdit or an InsertReplaceEdit).
  function textEditInsertRange(edit) {
    return toMonacoRange(edit.insert || edit.range);
  }

  function completionKind(kind, enums) {
    return enumValue(enums?.CompletionItemKind, COMPLETION_KIND_NAMES[kind] || 'Text', 18);
  }

  function completionItemToMonaco(item, defaults, fallbackRange, enums) {
    const edit = isObject(item.textEdit) ? item.textEdit : null;
    const range = (edit && textEditInsertRange(edit)) || insertRangeOf(defaults.editRange) || fallbackRange;
    const text = edit?.newText ?? item.textEditText ?? item.insertText ?? item.label;
    const format = item.insertTextFormat ?? defaults.insertTextFormat;
    const details = isObject(item.labelDetails) ? item.labelDetails : null;
    const commitCharacters = item.commitCharacters || defaults.commitCharacters;
    const suggestion = {
      label: details ? { label: item.label, detail: details.detail, description: details.description } : item.label,
      kind: completionKind(item.kind, enums),
      insertText: String(text ?? ''),
      range,
      // The item as the server gave it (list defaults filled in for `data`), for completionItem/resolve.
      _lsp: item.data === undefined && defaults.data !== undefined ? Object.assign({}, item, { data: defaults.data }) : item,
    };
    if (format === 2) suggestion.insertTextRules = enumValue(enums?.CompletionItemInsertTextRule, 'InsertAsSnippet', SNIPPET_FALLBACK);
    if (typeof item.detail === 'string') suggestion.detail = item.detail;
    const documentation = documentationOf(item.documentation);
    if (documentation !== undefined) suggestion.documentation = documentation;
    if (typeof item.sortText === 'string') suggestion.sortText = item.sortText;
    if (typeof item.filterText === 'string') suggestion.filterText = item.filterText;
    if (item.preselect === true) suggestion.preselect = true;
    if (Array.isArray(commitCharacters)) suggestion.commitCharacters = commitCharacters;
    if (item.deprecated === true || (Array.isArray(item.tags) && item.tags.includes(COMPLETION_TAG_DEPRECATED))) {
      suggestion.tags = [COMPLETION_TAG_DEPRECATED];
    }
    if (Array.isArray(item.additionalTextEdits) && item.additionalTextEdits.length) {
      suggestion.additionalTextEdits = textEditsToMonaco(item.additionalTextEdits);
    }
    return suggestion;
  }

  /**
   * A CompletionItem[] or CompletionList as { suggestions, incomplete }. `range` is Monaco's
   * word range at the cursor, used when neither the item nor the list says where to insert.
   */
  function completionToMonaco(result, options) {
    const opts = options || {};
    const isList = isObject(result) && !Array.isArray(result);
    const items = Array.isArray(result) ? result : (isList && Array.isArray(result.items) ? result.items : []);
    const defaults = isList && isObject(result.itemDefaults) ? result.itemDefaults : {};
    const suggestions = items
      .filter((item) => isObject(item) && item.label !== undefined)
      .map((item) => completionItemToMonaco(item, defaults, opts.range, opts.enums));
    return { suggestions, incomplete: Boolean(isList && result.isIncomplete) };
  }

  // What completionItem/resolve may fill in on a suggestion already shown.
  function completionResolveToMonaco(item) {
    const out = {};
    if (!isObject(item)) return out;
    if (typeof item.detail === 'string') out.detail = item.detail;
    const documentation = documentationOf(item.documentation);
    if (documentation !== undefined) out.documentation = documentation;
    if (Array.isArray(item.additionalTextEdits) && item.additionalTextEdits.length) {
      out.additionalTextEdits = textEditsToMonaco(item.additionalTextEdits);
    }
    return out;
  }

  // ---- signature help, locations, symbols, code actions -----------------------------

  function signatureHelpToMonaco(result) {
    if (!isObject(result) || !Array.isArray(result.signatures) || !result.signatures.length) return null;
    const signatures = result.signatures.map((signature) => {
      const out = {
        label: String(signature?.label ?? ''),
        parameters: (Array.isArray(signature?.parameters) ? signature.parameters : []).map((parameter) => {
          const param = { label: Array.isArray(parameter?.label) ? [Number(parameter.label[0]) || 0, Number(parameter.label[1]) || 0] : String(parameter?.label ?? '') };
          const documentation = documentationOf(parameter?.documentation);
          if (documentation !== undefined) param.documentation = documentation;
          return param;
        }),
      };
      const documentation = documentationOf(signature?.documentation);
      if (documentation !== undefined) out.documentation = documentation;
      if (typeof signature?.activeParameter === 'number') out.activeParameter = signature.activeParameter;
      return out;
    });
    return {
      signatures,
      activeSignature: Number(result.activeSignature) || 0,
      activeParameter: Number(result.activeParameter) || 0,
    };
  }

  // The reshaped [{ path, range, originSelectionRange? }] as Monaco Locations (LocationLinks when the
  // server named the origin).
  function locationsToMonaco(list, uriOfPath) {
    const out = [];
    for (const entry of Array.isArray(list) ? list : []) {
      const range = toMonacoRange(entry?.range);
      if (!range || !entry.path || typeof uriOfPath !== 'function') continue;
      const location = { uri: uriOfPath(entry.path), range };
      const origin = toMonacoRange(entry.originSelectionRange);
      if (origin) location.originSelectionRange = origin;
      out.push(location);
    }
    return out;
  }

  function symbolToMonaco(symbol, enums) {
    const tree = isRange(symbol.selectionRange);
    const range = toMonacoRange(symbol.range);
    if (!range) return null;
    const out = {
      name: String(symbol.name ?? ''),
      detail: String(tree ? (symbol.detail ?? '') : (symbol.containerName ?? '')),
      kind: enumValue(enums?.SymbolKind, SYMBOL_KIND_NAMES[symbol.kind] || 'Variable', 12),
      tags: [],
      range,
      selectionRange: tree ? toMonacoRange(symbol.selectionRange) : range,
    };
    if (!tree && symbol.containerName) out.containerName = String(symbol.containerName);
    if (tree && Array.isArray(symbol.children) && symbol.children.length) {
      out.children = symbol.children.map((child) => symbolToMonaco(child, enums)).filter(Boolean);
    }
    return out;
  }

  // A DocumentSymbol tree stays a tree; a flat SymbolInformation-style list stays flat.
  function documentSymbolsToMonaco(result, enums) {
    return (Array.isArray(result) ? result : []).filter(isObject).map((symbol) => symbolToMonaco(symbol, enums)).filter(Boolean);
  }

  function workspaceEditToMonaco(edit, uriOfPath) {
    const edits = [];
    for (const change of Array.isArray(edit?.changes) ? edit.changes : []) {
      if (!change?.path || typeof uriOfPath !== 'function') continue;
      for (const textEdit of textEditsToMonaco(change.edits)) edits.push({ resource: uriOfPath(change.path), textEdit });
    }
    return { edits };
  }

  /**
   * Quick fixes as neutral entries. `edit` is the Monaco-shaped workspace edit; the providers do not hand
   * it to Monaco (the edits module applies `lspEdit` itself, with its confirm and undo) and run
   * `lspCommand` through the bridge. `lsp` is the action as the server gave it, for codeAction/resolve.
   */
  function codeActionsToMonaco(actions, options) {
    const uriOfPath = options?.uriOfPath;
    const out = [];
    for (const action of Array.isArray(actions) ? actions : []) {
      if (!isObject(action) || typeof action.title !== 'string' || !action.title) continue;
      const entry = {
        title: action.title,
        kind: typeof action.kind === 'string' && action.kind ? action.kind : 'quickfix',
        isPreferred: action.isPreferred === true,
        lsp: action,
      };
      if (isObject(action.edit)) {
        entry.lspEdit = action.edit;
        entry.edit = workspaceEditToMonaco(action.edit, uriOfPath);
      }
      if (isObject(action.command)) entry.lspCommand = action.command;
      out.push(entry);
    }
    return out;
  }

  return {
    LANGUAGE_IDS,
    LANGUAGES,
    languageOfId,
    toMonacoRange,
    toLspPosition,
    toLspRange,
    diagnosticToMarker,
    hoverToMonaco,
    completionToMonaco,
    completionResolveToMonaco,
    signatureHelpToMonaco,
    locationsToMonaco,
    documentSymbolsToMonaco,
    textEditsToMonaco,
    codeActionsToMonaco,
  };
});
