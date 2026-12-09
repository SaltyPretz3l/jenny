/* renderer/features/renderer-ide-editor-documents.js - the document side of the
 * IDE editor host: the per-open-file `docs` Map (Monaco models, fallback
 * buffers, dirty/saved versions, mtime, eol, large-file classification, diff
 * models) and the operations on it. It never touches an editor instance or the
 * DOM, so several editor views can share one document set. View state (the
 * Monaco editor, the diff editor, activePath, decorations, layout, focus) stays
 * in renderer-ide-editor-host.js. Per doc, Monaco mode holds models; fallback
 * mode holds plain string buffers; diff docs (kind 'diff') hold original and
 * modified fallback text until their Monaco models own it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeEditorDocuments = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function createEditorDocuments(deps) {
    const monacoUtils = deps?.monacoUtils || {};
    const onDirtyChange = typeof deps?.onDirtyChange === 'function' ? deps.onDirtyChange : () => {};
    const onModelChange = typeof deps?.onModelChange === 'function' ? deps.onModelChange : () => {};
    const onAdoptModel = typeof deps?.onAdoptModel === 'function' ? deps.onAdoptModel : () => {};
    // Set while a programmatic setValue runs so the host's own model-change
    // listener ignores it (see isApplyingValue).
    let applyingValue = false;
    const docs = new Map(); // path -> { kind, model, viewState, savedAltVersionId, buffer, savedBuffer, mtimeMs, eol, dirty, ... }

    function getDoc(path) {
      return docs.get(String(path || '')) || null;
    }

    function languageForPath(path) {
      const name = String(path || '').split('/').pop() || '';
      const dotIndex = name.lastIndexOf('.');
      const extension = dotIndex > 0 ? name.slice(dotIndex + 1) : '';
      return typeof monacoUtils.normalizeEditorLanguage === 'function'
        ? monacoUtils.normalizeEditorLanguage(extension)
        : 'plaintext';
    }

    // The textarea reports LF breaks; the fallback buffer must carry the
    // document's own line endings (normalizes CRLF / lone CR / LF).
    function withEol(text, eol) {
      const lf = String(text || '').replace(/\r\n?/g, '\n');
      return eol === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf;
    }

    function syncDirty(path) {
      const doc = getDoc(path);
      if (!doc || doc.kind === 'document') {
        return; // document panes report dirty through the panes module
      }
      const dirty = doc.model
        ? doc.model.getAlternativeVersionId() !== doc.savedAltVersionId
        : doc.buffer !== doc.savedBuffer;
      if (dirty !== doc.dirty) {
        doc.dirty = dirty;
        onDirtyChange(path, dirty);
      }
    }

    function docText(doc) {
      if (!doc) return '';
      return doc.model ? doc.model.getValue() : (doc.buffer ?? '');
    }

    // True while a programmatic setValue is running.
    function isApplyingValue() {
      return applyingValue;
    }

    // Runs `fn` with the applying flag raised (a programmatic setModel/setValue
    // the content listeners must ignore) and restores the previous value, so a
    // nested call never lowers an outer caller's flag.
    function runApplying(fn) {
      const previous = applyingValue;
      applyingValue = true;
      try {
        return fn();
      } finally {
        applyingValue = previous;
      }
    }

    // Creates (or refreshes) a file document. `monacoApi` is the live Monaco
    // API when the host runs Monaco (null on the textarea fallback path).
    // Content comes from workspaceFs.readFile; the store owns the buffer from
    // here until the document is deleted.
    function openFile({ path, content, mtimeMs, eol, encoding, readOnly = false, monacoApi = null }) {
      const normalizedPath = String(path || '');
      const text = String(content ?? '');
      let doc = getDoc(normalizedPath); const wasDirty = doc?.dirty === true;
      if (!doc) {
        doc = {
          kind: 'file',
          model: null,
          viewState: null,
          savedAltVersionId: 0,
          buffer: text,
          savedBuffer: text,
          mtimeMs: Number(mtimeMs) || 0,
          eol: eol === 'crlf' ? 'crlf' : 'lf',
          dirty: false,
          // Session-only per-model overrides (status-bar pickers); never persisted.
          languageOverride: null,
          indent: null,
        };
        docs.set(normalizedPath, doc);
      } else {
        doc.buffer = text;
        doc.savedBuffer = text;
        doc.mtimeMs = Number(mtimeMs) || doc.mtimeMs;
        doc.eol = eol === 'crlf' ? 'crlf' : 'lf';
      }
      // The desktop read keeps a UTF-8 BOM as a leading U+FEFF; the versioned read reports it.
      doc.bom = encoding === 'utf-8-bom' || text.charCodeAt(0) === 0xfeff;
      doc.readOnly = readOnly === true; // an outside file in a legacy encoding (row 137); the host locks the editor
      // Large/minified files: degrade Monaco chrome + exclude from auto-context.
      // Cache the O(n) classification per-doc keyed by a content fingerprint (not
      // just length, so a same-length rewrite recomputes); re-scan only on change.
      const scanKey = monacoUtils.fingerprintText ? monacoUtils.fingerprintText(text) : text.length;
      if (doc.largeFileScanKey !== scanKey || typeof doc.largeFile !== 'boolean') {
        doc.largeFile = monacoUtils.classifyLargeFile
          ? monacoUtils.classifyLargeFile(text) === true : false;
        doc.largeFileScanKey = scanKey;
      }
      if (monacoApi) {
        if (!doc.model) {
          const uri = monacoApi.Uri.parse(monacoUtils.workspacePathToMonacoUriString(normalizedPath));
          const language = doc.languageOverride || languageForPath(normalizedPath);
          // A model already there is a definition preview (renderer-ide-lsp-providers.js): it takes
          // this read's text and the file's language before the document owns it.
          const adopted = monacoApi.editor.getModel?.(uri) || null;
          doc.model = adopted || monacoApi.editor.createModel(text, language, uri);
          if (adopted) {
            if (adopted.getLanguageId?.() !== language) monacoApi.editor.setModelLanguage?.(adopted, language);
            if (adopted.getValue() !== text) runApplying(() => adopted.setValue(text));
            onAdoptModel(adopted);
          }
          if (doc.indent) doc.model.updateOptions?.({ insertSpaces: doc.indent.insertSpaces, tabSize: doc.indent.tabSize });
        } else if (doc.model.getValue() !== text) {
          runApplying(() => doc.model.setValue(text));
        }
        // Monaco owns the text now; every remaining doc.buffer reader is fallback-only.
        doc.buffer = null;
        doc.savedBuffer = null;
        doc.savedAltVersionId = doc.model.getAlternativeVersionId();
      }
      doc.dirty = false; if (wasDirty) onDirtyChange(normalizedPath, false);
      return doc;
    }

    // Creates (or refreshes) a read-only diff review document; `languagePath`
    // only steers syntax highlighting, while the doc is keyed by `id` (a diff://
    // tab id). `placeholderText` switches the doc into its hunks-summary
    // fallback rendering (no side-by-side comparison).
    function openDiff({
      id,
      label = '',
      languagePath = '',
      original = '',
      modified = '',
      placeholderText = '',
    } = {}) {
      const normalizedId = String(id || '');
      let doc = getDoc(normalizedId);
      if (!doc) {
        doc = {
          kind: 'diff',
          model: null,
          originalModel: null,
          modifiedModel: null,
          viewState: null,
          savedAltVersionId: 0,
          buffer: '',
          savedBuffer: '',
          mtimeMs: 0,
          eol: 'lf',
          dirty: false,
        };
        docs.set(normalizedId, doc);
      }
      doc.label = String(label || doc.label || 'Diff');
      doc.language = languageForPath(languagePath);
      doc.placeholderText = String(placeholderText || '');
      doc.original = String(original ?? '');
      doc.modified = String(modified ?? '');
      doc.inlineDiff = typeof monacoUtils.classifyLargeFile === 'function'
        && (monacoUtils.classifyLargeFile(doc.original) === true || monacoUtils.classifyLargeFile(doc.modified) === true);
      if (doc.originalModel) {
        doc.originalModel.setValue(doc.original);
        doc.original = null;
      }
      if (doc.modifiedModel) {
        doc.modifiedModel.setValue(doc.modified);
        doc.modified = null;
      }
      return doc;
    }

    // Follow Jenny (row 121): a read-only text document that is never a file. It is keyed by a
    // diff:// tab id, has no model URI (so Problems and the watcher never see it) and is never
    // dirty. Its text is "\n"-only so a character offset means the same here and in the caller.
    function openDraft({ id, languagePath = '', text = '', lineNumbers = null, monacoApi = null } = {}) {
      const normalizedId = String(id || '');
      const value = String(text ?? '');
      let doc = getDoc(normalizedId);
      if (!doc) {
        doc = {
          kind: 'file', draft: true, model: null, viewState: null, savedAltVersionId: 0, buffer: value, savedBuffer: value,
          mtimeMs: 0, eol: 'lf', dirty: false, largeFile: false, languageOverride: null, indent: null,
        };
        docs.set(normalizedId, doc);
      }
      if (doc.draft !== true) return null;
      doc.lineNumbers = typeof lineNumbers === 'function' ? lineNumbers : null;
      if (monacoApi && !doc.model) {
        doc.model = monacoApi.editor.createModel(value, languageForPath(languagePath));
        const lf = monacoApi.editor.EndOfLineSequence?.LF;
        if (lf != null) doc.model.setEOL?.(lf);
        doc.buffer = null;
        doc.savedBuffer = null;
        doc.savedAltVersionId = doc.model.getAlternativeVersionId();
      } else if (monacoApi && languagePath) { // a draft named after its text began
        monacoApi.editor.setModelLanguage?.(doc.model, languageForPath(languagePath));
      }
      return doc;
    }

    // Replaces a draft's text. `splice` ({ start, end, text } against the current text) keeps
    // the write to the changed characters, so an arriving file grows without a re-tokenize.
    function writeDraft(id, text, splice = null) {
      const doc = getDoc(id);
      if (!doc || doc.draft !== true) return false;
      const value = String(text ?? '');
      if (!doc.model) {
        doc.buffer = value;
        doc.savedBuffer = value;
        return true;
      }
      runApplying(() => {
        const model = doc.model;
        const fits = splice && typeof model.applyEdits === 'function' && typeof model.getPositionAt === 'function'
          && model.getValueLength() - (splice.end - splice.start) + splice.text.length === value.length;
        if (fits) {
          const from = model.getPositionAt(splice.start);
          const to = model.getPositionAt(splice.end);
          model.applyEdits([{
            range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column },
            text: splice.text,
            forceMoveMarkers: true,
          }]);
        } else if (model.getValue() !== value) {
          model.setValue(value);
        }
        doc.savedAltVersionId = model.getAlternativeVersionId();
      });
      return true;
    }

    function getEol(path) {
      return getDoc(path)?.eol || 'lf';
    }

    function isDirty(path) {
      return getDoc(path)?.dirty === true;
    }

    function getMtime(path) {
      return getDoc(path)?.mtimeMs || 0;
    }

    // The active doc's dirty-tracking token (Monaco's alternative-version-id),
    // captured by the save caller BEFORE its async write so markSaved can record
    // the version that was actually written rather than re-reading a newer one
    // post-write. Returns null on the textarea fallback path (no model).
    function getAltVersionId(path) {
      const doc = getDoc(path);
      return doc?.model ? doc.model.getAlternativeVersionId() : null;
    }

    // Called after a successful workspaceFs.writeFile round-trip. `savedVersionId`
    // / `savedContent` are the version + buffer snapshot taken just before the
    // write began: using them (instead of re-reading the model/buffer now) keeps
    // an edit that landed DURING the async write dirty, so it is never silently
    // marked saved and lost — load-bearing for auto-save, which writes unattended.
    // Document-pane docs (kind 'document') report saves through the panes module.
    function markSaved(path, { mtimeMs, savedVersionId, savedContent } = {}) {
      const doc = getDoc(path);
      if (!doc) {
        return;
      }
      if (doc.model) {
        doc.savedAltVersionId = savedVersionId != null
          ? savedVersionId
          : doc.model.getAlternativeVersionId();
      } else {
        doc.savedBuffer = savedContent != null ? String(savedContent) : docText(doc);
      }
      doc.mtimeMs = Number(mtimeMs) || doc.mtimeMs;
      syncDirty(path);
    }

    function hasDocument(path) {
      return docs.has(String(path || ''));
    }

    function getDocumentKind(path) {
      const doc = getDoc(path);
      if (!doc) {
        return '';
      }
      if (doc.draft === true) return 'draft'; // never a file to save, search, blame or restore
      return doc.kind === 'diff' || doc.kind === 'image' || doc.kind === 'document'
        ? doc.kind
        : 'file';
    }

    // Sets a document's end-of-line. doc.eol always tracks the choice so
    // getEol() stays truthful; under Monaco the model EOL changes, in the textarea
    // fallback the buffer is converted (either way a real change marks it dirty).
    // `monacoApi` is the live Monaco API (null on the fallback path).
    function setEol(path, eol, monacoApi = null) {
      const doc = getDoc(path);
      if (!doc) {
        return false;
      }
      const next = eol === 'crlf' ? 'crlf' : 'lf';
      doc.eol = next;
      const sequence = monacoApi?.editor?.EndOfLineSequence;
      if (doc.model && typeof doc.model.setEOL === 'function' && sequence) {
        doc.model.setEOL(next === 'crlf' ? sequence.CRLF : sequence.LF);
      } else if (doc.kind === 'file' && !doc.model && typeof doc.buffer === 'string') {
        doc.buffer = withEol(doc.buffer, next);
        syncDirty(String(path || ''));
        onModelChange(String(path || ''));
      }
      return true;
    }

    // Per-tab language mode. null = Auto Detect (back to the extension's language).
    // Session-only: a re-opened document starts clean.
    function setLanguage(path, languageId, monacoApi = null) {
      const doc = getDoc(path);
      if (!doc || doc.kind !== 'file') {
        return false;
      }
      doc.languageOverride = languageId ? String(languageId) : null;
      const target = doc.languageOverride || languageForPath(path);
      if (doc.model && typeof monacoApi?.editor?.setModelLanguage === 'function') {
        monacoApi.editor.setModelLanguage(doc.model, target);
      }
      return true;
    }

    // Records the model's live indentation as the doc override (source 'file').
    function syncIndent(path, source = 'file') {
      const doc = getDoc(path);
      const options = doc?.model?.getOptions?.();
      if (!options) {
        return false;
      }
      doc.indent = { insertSpaces: options.insertSpaces !== false, tabSize: Number(options.tabSize) || 2, source };
      return true;
    }

    // Per-tab indentation (spaces/tabs + display width); applies to the model now.
    function setIndent(path, { insertSpaces, tabSize, source = 'file' } = {}) {
      const doc = getDoc(path);
      if (!doc || doc.kind !== 'file') {
        return false;
      }
      const size = Number(tabSize) > 0 ? Number(tabSize) : (doc.indent?.tabSize || Number(doc.model?.getOptions?.()?.tabSize) || 2);
      doc.indent = { insertSpaces: insertSpaces !== false, tabSize: size, source };
      doc.model?.updateOptions?.({ insertSpaces: doc.indent.insertSpaces, tabSize: size });
      return true;
    }

    // Monaco's own detector over the document text; falls back to the given defaults.
    function detectIndentation(path, insertSpaces = true, tabSize = 2) {
      const doc = getDoc(path);
      if (!doc?.model || typeof doc.model.detectIndentation !== 'function') {
        return false;
      }
      doc.model.detectIndentation(insertSpaces, tabSize);
      return syncIndent(path);
    }

    function getIndentInfo(path, defaultTabSize = 2) {
      const doc = getDoc(path);
      const options = doc?.model?.getOptions?.() || {};
      return {
        insertSpaces: doc?.indent ? doc.indent.insertSpaces : options.insertSpaces !== false,
        tabSize: Number(options.tabSize) > 0 ? Number(options.tabSize) : (doc?.indent?.tabSize || defaultTabSize),
        source: doc?.indent?.source || 'default',
      };
    }

    // Monaco 0.52 asserts when a TextModel still attached to a diff editor is
    // disposed, so the host detaches views first and then calls this.
    function disposeModels(doc) {
      doc?.model?.dispose?.();
      doc?.originalModel?.dispose?.();
      doc?.modifiedModel?.dispose?.();
    }

    function deleteDocument(path) {
      docs.delete(String(path || ''));
    }

    // Disposes every document's models (the host's dispose sweep).
    function disposeAllModels() {
      for (const doc of docs.values()) {
        disposeModels(doc);
      }
    }

    function clear() {
      docs.clear();
    }

    return {
      // The shared Map: the panes module and every editor view read the same one.
      docs,
      clear,
      deleteDocument,
      detectIndentation,
      disposeAllModels,
      disposeModels,
      docText,
      getAltVersionId,
      getDoc,
      getDocumentKind,
      getEol,
      getIndentInfo,
      getMtime,
      hasDocument,
      isApplyingValue,
      isDirty,
      runApplying,
      languageForPath,
      markSaved,
      openDiff,
      openDraft,
      openFile,
      setEol,
      setIndent,
      setLanguage,
      syncDirty,
      syncIndent,
      withEol,
      writeDraft,
    };
  }

  return {
    createEditorDocuments,
  };
});
