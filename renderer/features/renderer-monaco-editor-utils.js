/* global window */

/* monaco-editor VERSION PIN (WIDE-049, verified 2026-07-12): stays at exactly
 * 0.52.0 — the last release whose min/vs AMD build is compatible with this
 * bundler-less renderer. Do NOT bump to 0.53+ without a renderer bundler:
 *  - 0.53.0 officially deprecated AND de-supported the AMD build, and broke
 *    custom AMD workers "out of the box" (their changelog's words).
 *  - 0.55.1's min/vs was verified against the actual npm tarball to be a
 *    restructured hashed-chunk build: vs/base/worker/workerMain.js and the
 *    per-language worker bundles (vs/language/json/jsonWorker.js, cssWorker,
 *    htmlWorker, tsWorker) NO LONGER EXIST — the exact files
 *    renderer/frames/monaco-worker-bootstrap.js importScripts()es. Workers
 *    (and with them diagnostics/completions) would silently die.
 *  - 0.55.0 additionally moved languages.css/html/json/typescript to
 *    top-level namespaces (three call sites here use languages.typescript).
 * The supported upgrade path is Monaco's ESM build behind a real bundler
 * (vite/esbuild renderer bundle) — an architecture decision for the owner,
 * tracked in the WIDE-049 audit row. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../shared/async-fence'),
      require('./renderer-monaco-editor-utils-loader'),
      require('./renderer-monaco-editor-utils-fonts'),
      require('./renderer-monaco-editor-utils-large-file')
    );
    return;
  }
  root.rendererMonacoEditorUtils = factory(
    root.rendererAsyncFence,
    root.rendererMonacoEditorUtilsLoader,
    root.rendererMonacoEditorUtilsFonts,
    root.rendererMonacoEditorUtilsLargeFile
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (asyncFence, loader, fonts, largeFile) {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { ensureMonacoEditorApi } = loader;
  const {
    resolveMonacoFontFamily,
    resolveCodeFontPx,
    setCodeFontSizePreference,
    CODE_FONT_SIZE_EVENT,
    withMonacoFontFamily,
    registerMonacoFontConsumer,
    setIdeFontFamilyResolver,
    createIdeFontBinding,
  } = fonts;
  const {
    classifyLargeFile,
    fingerprintText,
    largeFileEditorOptions,
    applyLargeFileEditorMode,
  } = largeFile;

  const MONACO_DEFAULTS = {
    automaticLayout: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    wordWrap: 'on',
    fontSize: 13,
    lineNumbersMinChars: 3,
    tabSize: 2,
  };

  function normalizeEditorLanguage(value) {
    const token = String(value || '').trim().toLowerCase();
    if (!token) {
      return 'plaintext';
    }
    const aliases = {
      md: 'markdown',
      text: 'plaintext',
      txt: 'plaintext',
      js: 'javascript',
      cjs: 'javascript',
      mjs: 'javascript',
      ts: 'typescript',
      tsx: 'typescript',
      jsx: 'javascript',
      py: 'python',
      // Gates sweep 2026-12-08: the extensions the language servers serve (services/workspace-lsp-agent.js).
      rs: 'rust',
      h: 'cpp',
      hh: 'cpp',
      hpp: 'cpp',
      hxx: 'cpp',
      cc: 'cpp',
      cxx: 'cpp',
      ps1: 'powershell',
      sh: 'shell',
      yml: 'yaml',
      jsonc: 'json',
      mermaid: 'plaintext',
      mmd: 'plaintext',
    };
    return aliases[token] || token;
  }

  // Pure: the ONE workspace-path -> Monaco model URI encoding. encodeURI keeps
  // '/' as path structure (and escapes '%' as %25) but leaves '#' and '?' raw,
  // which Monaco's URI.parse splits into fragment/query — losing the suffix of
  // a legal filename like foo#bar.ts. Escaping those two delimiters makes the
  // round trip lossless: URI.parse(...).path decodes back to '/<path>'.
  // Row 137: an outside-file key (outside://<id>/<name>) maps to jenny-outside:/<id>/<name>.
  const OUTSIDE_KEY_URI_RE = /^outside:\/\/(o[0-9a-f]{24}\/[^/\\]+)$/;
  function workspacePathToMonacoUriString(path) {
    const text = String(path == null ? '' : path);
    const outside = OUTSIDE_KEY_URI_RE.exec(text);
    return (outside ? 'jenny-outside:/' : 'jenny-workspace:/') + encodeURI(outside ? outside[1] : text)
      .replace(/#/g, '%23')
      .replace(/\?/g, '%3F');
  }

  // Pure: the reverse for a model URI ({ scheme, path } with Monaco's decoded path) -> the
  // IDE key; '' for any other scheme.
  function monacoUriToWorkspacePath(uri) {
    const path = String(uri?.path || '').replace(/^\/+/, '');
    if (uri?.scheme === 'jenny-workspace') return path;
    return uri?.scheme === 'jenny-outside' ? `outside://${path}` : '';
  }

  // The fallback (jsdom / loader-failure) diff rendering: either the
  // placeholder summary or both versions stacked. Pure given the diff doc.
  function composeFallbackDiffText(doc) {
    if (doc && doc.placeholderText) {
      return doc.placeholderText;
    }
    return [
      jt('artifacts.editor.originalBeforeChange', '=== Original (before change) ==='),
      doc ? doc.original : '',
      '',
      '=== Current ===',
      doc ? doc.modified : '',
    ].join('\n');
  }

  // 1-based line numbers for a [start, end) offset pair in a textarea buffer;
  // mirrors what Monaco selections report natively (the editor-host fallback).
  function fallbackSelectionLines(buffer, start, end) {
    const text = String(buffer == null ? '' : buffer);
    const before = text.slice(0, Math.max(0, start));
    const startLine = before.split('\n').length;
    const inside = text.slice(Math.max(0, start), Math.max(0, end));
    const endLine = startLine + (inside ? inside.split('\n').length - 1 : 0);
    return { startLine, endLine };
  }

  // Read-only side-by-side options for the IDE diff editor. Lives beside the
  // other shared Monaco option sets so the diff chrome is tuned in one place.
  const IDE_DIFF_EDITOR_OPTIONS = {
    automaticLayout: true,
    readOnly: true,
    originalEditable: false,
    renderSideBySide: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    fontSize: 13,
    lineNumbers: 'on',
  };

  function createArtifactEditor(options = {}) {
    const host = options.host || null;
    const fallbackTextarea = options.fallbackTextarea || null;
    const log = typeof options.log === 'function' ? options.log : null;
    const changeListeners = new Set();
    const disposalFence = asyncFence.createDisposalFence();
    let monacoEditor = null;
    let monacoModel = null;
    let fallbackBound = false;
    let isApplyingValue = false;
    let currentValue = '';
    let currentLanguage = 'plaintext';
    let currentReadOnly = false;
    let unregisterFontConsumer = null;
    /* Wrap defaults ON (MONACO_DEFAULTS.wordWrap) — the panel's wrap toggle
     * flips it; tracked here so a late-created instance honors the choice. */
    let currentWordWrap = true;

    function notifyChange() {
      if (isApplyingValue) {
        return;
      }
      const nextValue = api.getValue();
      currentValue = nextValue;
      for (const listener of changeListeners) {
        try {
          listener(nextValue);
        } catch (_error) {
          /* Listener failures should not break editor input. */
        }
      }
    }

    function ensureFallbackBinding() {
      if (!fallbackTextarea || fallbackBound) {
        return;
      }
      fallbackBound = true;
      fallbackTextarea.addEventListener('input', notifyChange);
    }

    function setFallbackVisible(visible) {
      if (fallbackTextarea) {
        fallbackTextarea.classList.toggle('hidden', !visible);
        if (visible) {
          fallbackTextarea.readOnly = currentReadOnly;
        }
      }
      if (host) {
        host.classList.toggle('artifact-editor-host-fallback', visible);
      }
    }

    async function ensureMonacoReady() {
      if (disposalFence.isDisposed() || !host || typeof document === 'undefined') {
        return false;
      }
      const monacoApi = await ensureMonacoEditorApi(log);
      return !disposalFence.isDisposed() && Boolean(monacoApi);
    }

    function ensureMonacoInstance() {
      if (disposalFence.isDisposed() || !window?.monaco?.editor || !host) {
        return false;
      }
      if (!monacoModel) {
        monacoModel = window.monaco.editor.createModel(
          currentValue,
          normalizeEditorLanguage(currentLanguage)
        );
      }
      if (!monacoEditor) {
        // Resolved per-create, never baked into MONACO_DEFAULTS: that constant
        // is evaluated at module load, before the appearance preference has
        // been applied to the document.
        monacoEditor = window.monaco.editor.create(host, withMonacoFontFamily({
          ...MONACO_DEFAULTS,
          model: monacoModel,
          readOnly: currentReadOnly,
          wordWrap: currentWordWrap ? 'on' : 'off',
        }, host?.ownerDocument));
        monacoEditor.onDidChangeModelContent(notifyChange);
        unregisterFontConsumer = registerMonacoFontConsumer(monacoEditor, host?.ownerDocument);
      }
      return true;
    }

    async function applyDocument(value, { language = 'plaintext', readOnly = false } = {}) {
      if (disposalFence.isDisposed()) {
        return;
      }
      const nextValue = String(value || '');
      const nextLanguage = normalizeEditorLanguage(language);
      const nextReadOnly = readOnly === true;
      if (nextValue === currentValue && nextLanguage === currentLanguage && nextReadOnly === currentReadOnly) {
        return;
      }
      currentValue = nextValue;
      currentLanguage = nextLanguage;
      currentReadOnly = nextReadOnly;

      ensureFallbackBinding();
      const monacoReady = await ensureMonacoReady().catch(() => false);
      if (disposalFence.isDisposed()) {
        return;
      }
      isApplyingValue = true;
      try {
        if (monacoReady && ensureMonacoInstance() && monacoModel && monacoEditor && window.monaco?.editor) {
          if (monacoModel.getValue() !== currentValue) {
            monacoModel.setValue(currentValue);
          }
          window.monaco.editor.setModelLanguage(monacoModel, currentLanguage);
          monacoEditor.updateOptions({ readOnly: currentReadOnly });
          setFallbackVisible(false);
          return;
        }
        setFallbackVisible(true);
        if (fallbackTextarea) {
          fallbackTextarea.value = currentValue;
          fallbackTextarea.readOnly = currentReadOnly;
        }
      } finally {
        isApplyingValue = false;
      }
    }

    const api = {
      async setDocument(documentState) {
        const next = documentState && typeof documentState === 'object' ? documentState : {};
        await applyDocument(next.value, {
          language: next.language,
          readOnly: next.readOnly,
        });
      },
      getValue() {
        if (monacoEditor && monacoModel) {
          return monacoModel.getValue();
        }
        return fallbackTextarea ? String(fallbackTextarea.value || '') : '';
      },
      async setReadOnly(readOnly) {
        currentReadOnly = readOnly === true;
        if (monacoEditor) {
          monacoEditor.updateOptions({ readOnly: currentReadOnly });
        }
        if (fallbackTextarea) {
          fallbackTextarea.readOnly = currentReadOnly;
        }
      },
      setWordWrap(enabled) {
        currentWordWrap = enabled !== false;
        if (monacoEditor) {
          monacoEditor.updateOptions({ wordWrap: currentWordWrap ? 'on' : 'off' });
        }
        if (fallbackTextarea) {
          fallbackTextarea.setAttribute('wrap', currentWordWrap ? 'soft' : 'off');
        }
      },
      getWordWrap() {
        return currentWordWrap;
      },
      focus() {
        if (monacoEditor) {
          monacoEditor.focus();
          return;
        }
        fallbackTextarea?.focus();
      },
      onDidChange(listener) {
        if (typeof listener !== 'function') {
          return function noop() {};
        }
        changeListeners.add(listener);
        return () => {
          changeListeners.delete(listener);
        };
      },
      isUsingMonaco() {
        return Boolean(monacoEditor);
      },
      dispose() {
        if (!disposalFence.dispose()) {
          return;
        }
        changeListeners.clear();
        if (fallbackBound && fallbackTextarea) {
          fallbackTextarea.removeEventListener('input', notifyChange);
          fallbackBound = false;
        }
        if (unregisterFontConsumer) {
          unregisterFontConsumer();
          unregisterFontConsumer = null;
        }
        if (monacoEditor) {
          monacoEditor.dispose();
          monacoEditor = null;
        }
        if (monacoModel) {
          monacoModel.dispose();
          monacoModel = null;
        }
      },
    };

    return api;
  }

  return {
    createArtifactEditor,
    ensureMonacoEditorApi,
    resolveMonacoFontFamily,
    resolveCodeFontPx,
    setCodeFontSizePreference,
    CODE_FONT_SIZE_EVENT,
    withMonacoFontFamily,
    registerMonacoFontConsumer,
    setIdeFontFamilyResolver,
    createIdeFontBinding,
    IDE_DIFF_EDITOR_OPTIONS,
    normalizeEditorLanguage,
    workspacePathToMonacoUriString,
    monacoUriToWorkspacePath,
    classifyLargeFile,
    fingerprintText,
    largeFileEditorOptions,
    applyLargeFileEditorMode,
    composeFallbackDiffText,
    fallbackSelectionLines,
  };
});
