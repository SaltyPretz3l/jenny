/* renderer/features/renderer-ide-lsp-providers.js - row 224 C9/C10: the Monaco providers that answer
 * from the language servers (through the bridge, renderer-ide-lsp-bridge.js): hover, completion,
 * signature help, definition, references, formatting, range formatting, quick fixes and rename, plus
 * the server's diagnostics as Monaco markers with owner `lsp` and the TypeScript takeover (while the
 * project's TypeScript server is ready, Monaco's own TypeScript/JavaScript diagnostics, completion,
 * hover, signature help, definition and references are switched off; they come back when it is not).
 *
 * A provider asks the bridge only while its language's server is ready and answers null otherwise, so
 * Monaco's own providers answer as before. A multi-file edit (rename, a quick fix) is never applied
 * here: it goes to the injected edits module, which owns the confirm, the write and the undo. Text
 * from a server is untrusted: markdown stays untrusted and markers carry plain text only. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeLspProviders = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const defaultJt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

  const MARKER_OWNER = 'lsp';
  const COMMAND_ID = 'jenny.lsp.runCodeAction';
  const COMPLETION_TRIGGERS = ['.', ':', '>', '"', "'", '/', '@', '<'];
  const SIGNATURE_TRIGGERS = ['(', ','];
  const SIGNATURE_RETRIGGERS = [')'];
  // The built-in features the server replaces while it is ready (the spec's list; unnamed features stay as they were).
  const TAKEOVER_MODES = Object.freeze({
    completionItems: false, hovers: false, signatureHelp: false, definitions: false, references: false, documentSymbols: true, diagnostics: false,
    // Gates sweep 2026-12-08: the server's own rename, code actions and range formatting, not Monaco's beside them.
    rename: false, codeActions: false, documentRangeFormattingEdits: false,
  });
  const TAKEOVER_DIAGNOSTICS = Object.freeze({ noSemanticValidation: true, noSyntaxValidation: true, noSuggestionDiagnostics: true });

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
    try {
      return typeof require === 'function' ? require(requirePath) : null;
    } catch (_error) {
      return null;
    }
  }

  function noop() {}

  function rangesTouch(a, b) {
    const before = (x, y) => x.line < y.line || (x.line === y.line && x.character < y.character);
    return !before(a.end, b.start) && !before(b.end, a.start);
  }

  function createIdeLspProviders(deps) {
    const options = deps || {};
    const getMonaco = typeof options.getMonaco === 'function' ? options.getMonaco : () => null;
    const bridge = options.bridge;
    const edits = options.edits || null;
    const jt = typeof options.jt === 'function' ? options.jt : defaultJt;
    const convert = resolveModule('rendererIdeLspConvert', './renderer-ide-lsp-convert');
    const editorUtils = () => resolveModule('rendererMonacoEditorUtils', './renderer-monaco-editor-utils');
    const openAt = typeof options.openAt === 'function' ? options.openAt : null;
    const readText = typeof options.readText === 'function' ? options.readText : null;
    const getOpenModel = typeof options.getOpenModel === 'function' ? options.getOpenModel : () => null;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const pathOfModel = typeof options.pathOfModel === 'function'
      ? options.pathOfModel
      : (model) => editorUtils()?.monacoUriToWorkspacePath?.(model?.uri) || '';

    const registrations = [];
    // project path -> { model, readAt }: the read-only preview made for a definition into a closed file.
    const previews = new Map();
    // path -> { language, diagnostics } as the server last sent them (quick fixes send them back).
    const diagnosticsByPath = new Map();
    const takeover = { active: false, saved: [], formatters: [] };
    // Monaco's built-in TypeScript worker formats TS/JS; Monaco asks only the top-ranked formatter, so the
    // server's formatters for these ids exist only while the takeover is on (else Format would do nothing).
    const TS_IDS = new Set(['typescript', 'typescriptreact', 'javascript', 'javascriptreact']);
    let monaco = null;
    let started = false;
    let nextRequestId = 0;

    const uriOfPath = typeof options.uriOfPath === 'function'
      ? options.uriOfPath
      : (path) => monaco.Uri.parse(editorUtils().workspacePathToMonacoUriString(path));
    const enums = () => ({
      CompletionItemKind: monaco.languages?.CompletionItemKind,
      CompletionItemInsertTextRule: monaco.languages?.CompletionItemInsertTextRule,
      SymbolKind: monaco.languages?.SymbolKind,
      MarkerSeverity: monaco.MarkerSeverity,
      MarkerTag: monaco.MarkerTag,
    });

    // ---- asking the bridge ---------------------------------------------------------

    // The path and Monaco language id of a model whose server is ready; null otherwise.
    function targetOf(model) {
      const path = pathOfModel(model);
      const languageId = String(model?.getLanguageId?.() || '');
      const language = convert.languageOfId(languageId);
      if (!path || !language || !bridge || !bridge.isReady(language)) return null;
      return { path, languageId, language };
    }

    // One cancellable request. Null when Monaco gave up on it meanwhile.
    async function send(target, method, params, token) {
      if (token?.isCancellationRequested) return null;
      nextRequestId += 1;
      const requestId = `ide-lsp-${nextRequestId}`;
      const subscription = token?.onCancellationRequested?.(() => bridge.cancel(requestId));
      try {
        const answer = await bridge.request(method, { path: target.path, languageId: target.languageId, params, requestId });
        return token?.isCancellationRequested ? null : answer;
      } finally {
        subscription?.dispose?.();
      }
    }

    // The answer's result, or null on any failure.
    async function resultOf(model, method, params, token) {
      const target = targetOf(model);
      if (!target) return null;
      const answer = await send(target, method, params, token);
      return answer?.ok ? answer.result ?? null : null;
    }

    // ---- the providers -------------------------------------------------------------

    function hoverProvider() {
      return {
        async provideHover(model, position, token) {
          const result = await resultOf(model, 'textDocument/hover', { position: convert.toLspPosition(position) }, token);
          return convert.hoverToMonaco(result);
        },
      };
    }

    function emptyRangeAt(position) {
      return { startLineNumber: position.lineNumber, startColumn: position.column, endLineNumber: position.lineNumber, endColumn: position.column };
    }

    function tooManySuggestions(position) {
      return {
        suggestions: [{
          label: jt('ide.lsp.completion.tooMany', 'Too many suggestions: type more'),
          kind: monaco.languages?.CompletionItemKind?.Text ?? 18,
          insertText: '',
          range: emptyRangeAt(position),
        }],
        incomplete: true,
      };
    }

    function completionProvider() {
      return {
        triggerCharacters: COMPLETION_TRIGGERS,
        async provideCompletionItems(model, position, context, token) {
          const target = targetOf(model);
          if (!target) return null;
          const lspContext = { triggerKind: (Number(context?.triggerKind) || 0) + 1 };
          if (context?.triggerCharacter) lspContext.triggerCharacter = context.triggerCharacter;
          const answer = await send(target, 'textDocument/completion', { position: convert.toLspPosition(position), context: lspContext }, token);
          if (answer && answer.ok === false && answer.code === 'too_large') return tooManySuggestions(position);
          if (!answer?.ok || !answer.result) return null;
          const word = model.getWordUntilPosition?.(position);
          const range = {
            startLineNumber: position.lineNumber,
            startColumn: word?.startColumn ?? position.column,
            endLineNumber: position.lineNumber,
            endColumn: word?.endColumn ?? position.column,
          };
          const list = convert.completionToMonaco(answer.result, { range, enums: enums() });
          for (const suggestion of list.suggestions) suggestion._lspTarget = target;
          return list;
        },
        async resolveCompletionItem(item, token) {
          const target = item?._lspTarget;
          if (!item?._lsp || item._lsp.data === undefined || !target || !bridge.isReady(target.language)) return item;
          const answer = await send(target, 'completionItem/resolve', item._lsp, token);
          return answer?.ok && answer.result ? convert.completionResolveToMonaco(answer.result) : item;
        },
      };
    }

    function signatureHelpProvider() {
      return {
        signatureHelpTriggerCharacters: SIGNATURE_TRIGGERS,
        signatureHelpRetriggerCharacters: SIGNATURE_RETRIGGERS,
        async provideSignatureHelp(model, position, token, context) {
          const lspContext = { triggerKind: Number(context?.triggerKind) || 1, isRetrigger: Boolean(context?.isRetrigger) };
          if (context?.triggerCharacter) lspContext.triggerCharacter = context.triggerCharacter;
          const result = await resultOf(model, 'textDocument/signatureHelp', { position: convert.toLspPosition(position), context: lspContext }, token);
          const value = convert.signatureHelpToMonaco(result);
          return value ? { value, dispose: noop } : null;
        },
      };
    }

    function definitionProvider() {
      return {
        async provideDefinition(model, position, token) {
          const result = await resultOf(model, 'textDocument/definition', { position: convert.toLspPosition(position) }, token);
          const locations = convert.locationsToMonaco(result, uriOfPath);
          if (locations.length) await ensurePreviewModels(locations, token);
          return locations.length ? locations : null;
        },
      };
    }

    function referenceProvider() {
      return {
        async provideReferences(model, position, context, token) {
          const params = { position: convert.toLspPosition(position), context: { includeDeclaration: Boolean(context?.includeDeclaration) } };
          const locations = convert.locationsToMonaco(await resultOf(model, 'textDocument/references', params, token), uriOfPath);
          return locations.length ? locations : null;
        },
      };
    }

    function formattingOptions(formatOptions) {
      return { tabSize: Number(formatOptions?.tabSize) || 4, insertSpaces: formatOptions?.insertSpaces !== false };
    }

    function formatProviders() {
      const displayName = jt('ide.lsp.formatter', 'Language server');
      return {
        whole: {
          displayName,
          async provideDocumentFormattingEdits(model, formatOptions, token) {
            const result = await resultOf(model, 'textDocument/formatting', { options: formattingOptions(formatOptions) }, token);
            return Array.isArray(result) ? convert.textEditsToMonaco(result) : null;
          },
        },
        range: {
          displayName,
          async provideDocumentRangeFormattingEdits(model, range, formatOptions, token) {
            const params = { range: convert.toLspRange(range), options: formattingOptions(formatOptions) };
            const result = await resultOf(model, 'textDocument/rangeFormatting', params, token);
            return Array.isArray(result) ? convert.textEditsToMonaco(result) : null;
          },
        },
      };
    }

    // ---- quick fixes ---------------------------------------------------------------

    function wantsQuickFixes(only) {
      return !only || 'quickfix'.startsWith(String(only)) || String(only).startsWith('quickfix');
    }

    function codeActionProvider() {
      return {
        async provideCodeActions(model, range, context, token) {
          const target = targetOf(model);
          if (!target || !wantsQuickFixes(context?.only)) return null;
          const lspRange = convert.toLspRange(range);
          const diagnostics = (diagnosticsByPath.get(target.path)?.diagnostics || []).filter((d) => d.range && rangesTouch(d.range, lspRange));
          if (!diagnostics.length) return null;
          const answer = await send(target, 'textDocument/codeAction', { range: lspRange, context: { diagnostics } }, token);
          if (!answer?.ok) return null;
          const actions = convert.codeActionsToMonaco(answer.result, { uriOfPath }).map((entry) => ({
            title: entry.title,
            kind: entry.kind,
            isPreferred: entry.isPreferred,
            command: { id: COMMAND_ID, title: entry.title, arguments: [{ path: target.path, languageId: target.languageId, action: entry.lsp }] },
          }));
          return { actions, dispose: noop };
        },
      };
    }

    // Runs one chosen quick fix: resolve it if the server left it for later, apply its edit through the
    // edits module (never here), then run its command through the server.
    async function runCodeAction(_accessor, payload) {
      let action = payload?.action;
      if (!action || !bridge) return;
      const target = { path: payload.path, languageId: payload.languageId };
      const since = edits?.mark?.();
      if (!action.edit && !action.command && action.data !== undefined) {
        const resolved = await bridge.request('codeAction/resolve', { path: target.path, languageId: target.languageId, params: action });
        if (resolved?.ok && resolved.result) action = resolved.result;
      }
      if (action.edit && edits) {
        const applied = await edits.apply(action.edit, { kind: 'fix', title: action.title, since });
        if (applied && applied.applied === false) return;
      }
      if (edits?.isStale?.(since)) return; // the project changed: this command was for the old one
      if (action.command?.command) {
        await bridge.request('workspace/executeCommand', {
          path: target.path,
          languageId: target.languageId,
          params: { command: action.command.command, arguments: action.command.arguments || [] },
        });
      }
    }

    // ---- rename --------------------------------------------------------------------

    function renameProvider() {
      return {
        async resolveRenameLocation(model, position, token) {
          const target = targetOf(model);
          if (!target) return null;
          const answer = await send(target, 'textDocument/prepareRename', { position: convert.toLspPosition(position) }, token);
          if (!answer?.ok) return null;
          const refused = { range: emptyRangeAt(position), text: '', rejectReason: jt('ide.lsp.rename.refused', 'This cannot be renamed.') };
          const result = answer.result;
          if (!result) return refused;
          const word = model.getWordAtPosition?.(position);
          if (result.defaultBehavior === true) {
            if (!word) return refused;
            return { range: { startLineNumber: position.lineNumber, startColumn: word.startColumn, endLineNumber: position.lineNumber, endColumn: word.endColumn }, text: word.word };
          }
          const range = convert.toMonacoRange(result.range || result);
          if (!range) return refused;
          return { range, text: typeof result.placeholder === 'string' ? result.placeholder : model.getValueInRange?.(range) || '' };
        },
        async provideRenameEdits(model, position, newName, token) {
          const target = targetOf(model);
          if (!target || !edits) return null;
          const since = edits.mark?.();
          const answer = await send(target, 'textDocument/rename', { position: convert.toLspPosition(position), newName }, token);
          if (!answer?.ok) return null;
          if (!answer.result) return { edits: [], rejectReason: jt('ide.lsp.rename.nothing', 'The server found nothing to rename.') };
          const oldName = model.getWordAtPosition?.(position)?.word || '';
          const title = jt('ide.lsp.rename.title', 'Rename {oldName} to {newName}', { oldName, newName });
          const outcome = await edits.apply(answer.result, { kind: 'rename', title, oldName, newName, since });
          // Monaco applies nothing itself: the edits module did (or refused) the whole rename.
          if (outcome && outcome.applied === false && outcome.code !== 'cancelled') {
            return { edits: [], rejectReason: jt('ide.lsp.rename.notApplied', 'The rename was not applied.') };
          }
          return { edits: [] };
        },
      };
    }

    // ---- diagnostics ---------------------------------------------------------------

    function handleDiagnostics(event) {
      if (!started || !event?.path || !Array.isArray(event.diagnostics)) return;
      const model = monaco.editor.getModel?.(uriOfPath(event.path));
      if (!model) {
        diagnosticsByPath.delete(event.path);
        return;
      }
      if (Number.isFinite(event.version) && event.version < (bridge.versionOf?.(event.path) || 0)) return;
      diagnosticsByPath.set(event.path, { language: event.language, diagnostics: event.diagnostics });
      const markers = event.diagnostics.map((d) => convert.diagnosticToMarker(d, enums(), uriOfPath));
      monaco.editor.setModelMarkers(model, MARKER_OWNER, markers);
    }

    function clearMarkers(language) {
      for (const [path, entry] of [...diagnosticsByPath]) {
        if (entry.language !== language) continue;
        diagnosticsByPath.delete(path);
        const model = monaco.editor.getModel?.(uriOfPath(path));
        if (model) monaco.editor.setModelMarkers(model, MARKER_OWNER, []);
      }
    }

    // ---- TypeScript takeover -------------------------------------------------------

    function typescriptDefaults() {
      const namespace = monaco.languages?.typescript;
      return [namespace?.typescriptDefaults, namespace?.javascriptDefaults].filter(Boolean);
    }

    function takeOverTypescript() {
      if (takeover.active) return;
      takeover.active = true;
      takeover.saved = typescriptDefaults().map((defaults) => {
        const diagnostics = defaults.getDiagnosticsOptions?.();
        const modes = defaults.modeConfiguration;
        defaults.setDiagnosticsOptions?.(Object.assign({}, diagnostics, TAKEOVER_DIAGNOSTICS));
        defaults.setModeConfiguration?.(Object.assign({}, modes, TAKEOVER_MODES));
        return { defaults, diagnostics, modes };
      });
      const formatters = formatProviders();
      for (const languageId of TS_IDS) {
        for (const registration of [
          monaco.languages.registerDocumentFormattingEditProvider?.(languageId, formatters.whole),
          monaco.languages.registerDocumentRangeFormattingEditProvider?.(languageId, formatters.range),
        ]) {
          if (registration) takeover.formatters.push(registration);
        }
      }
    }

    function restoreTypescript() {
      if (!takeover.active) return;
      takeover.active = false;
      for (const registration of takeover.formatters.splice(0)) registration.dispose?.();
      for (const { defaults, diagnostics, modes } of takeover.saved.splice(0)) {
        if (diagnostics) defaults.setDiagnosticsOptions?.(diagnostics);
        if (modes) defaults.setModeConfiguration?.(modes);
      }
    }

    function handleStatus(status) {
      if (!started) return;
      if (status.language === 'typescript') {
        if (status.state === 'ready') takeOverTypescript();
        else restoreTypescript();
      }
      if (status.state !== 'ready') clearMarkers(status.language);
    }

    // ---- the editor opener ---------------------------------------------------------

    // The project-relative path a Monaco resource names, or '' for anything else (another scheme, a file
    // outside the project, a path that climbs out of it).
    function projectPathOfResource(resource) {
      if (!resource || resource.scheme !== 'jenny-workspace') return '';
      const path = editorUtils()?.monacoUriToWorkspacePath?.(resource) || '';
      return path && !path.split('/').includes('..') ? path : '';
    }

    // Monaco's standalone editor cannot jump into a file it has no model for: this opens it through the
    // Workspace's own open-then-reveal path. The source editor's own file stays Monaco's.
    function editorOpener() {
      return {
        openCodeEditor(source, resource, selectionOrPosition) {
          const path = projectPathOfResource(resource);
          if (!path) return false;
          const own = source?.getModel?.()?.uri;
          if (own && String(own) === String(resource)) return false;
          const line = Number(selectionOrPosition?.startLineNumber ?? selectionOrPosition?.lineNumber) || 1;
          const column = Number(selectionOrPosition?.startColumn ?? selectionOrPosition?.column) || 1;
          try {
            Promise.resolve(openAt(path, line, column)).catch(noop);
          } catch (_error) {
            // a failed open never throws into Monaco
          }
          return true;
        },
      };
    }

    // ---- preview models ------------------------------------------------------------

    // Monaco's Ctrl+hover link preview and its peek read a definition's target through a model, and
    // standalone Monaco rejects ("Model not found") for a file no editor holds. A closed project file
    // named by a definition gets a preview model with its text: at most PREVIEW_PER_ANSWER files per
    // answer, read together, PREVIEW_MAX_CHARS each, the last PREVIEW_KEEP kept. The hover asks on every
    // word the mouse crosses, so a kept preview is re-read, and a file that gave none is asked again,
    // only after PREVIEW_FRESH_MS; hovers meanwhile share one read. A preview is no open document: the
    // language servers never hear of it (isPreview) and read the file from disk as before. One the
    // Workspace opens becomes that document's model, is announced to them then, and is never disposed here.
    const PREVIEW_PER_ANSWER = 4;
    const PREVIEW_KEEP = 8;
    const PREVIEW_MAX_CHARS = 1_000_000;
    const PREVIEW_FRESH_MS = 5000;
    const PREVIEW_MISSES_KEPT = 64;
    const previewMisses = new Map(); // path -> when its read gave no preview
    const previewReads = new Map(); // path -> the read in flight
    let creatingPreview = '';

    /** True for a model made here that no Workspace document holds (the bridge leaves it alone). */
    function isPreview(model) {
      const path = projectPathOfResource(model?.uri);
      if (!path) return false;
      return path === creatingPreview || (previews.get(path)?.model === model && getOpenModel(path) !== model);
    }

    function releasePreview(path, entry) {
      previews.delete(path);
      if (entry.model.isDisposed?.() || getOpenModel(path) === entry.model) return;
      entry.model.dispose?.();
    }

    function clearPreviews() {
      for (const [path, entry] of [...previews]) releasePreview(path, entry);
      previewMisses.clear();
      previewReads.clear();
    }

    function keepPreview(path, model) {
      previews.delete(path);
      previews.set(path, { model, readAt: now() });
      while (previews.size > PREVIEW_KEEP) {
        const [oldest, entry] = previews.entries().next().value;
        releasePreview(oldest, entry);
      }
    }

    function noteMiss(path) {
      previewMisses.delete(path);
      previewMisses.set(path, now());
      while (previewMisses.size > PREVIEW_MISSES_KEPT) previewMisses.delete(previewMisses.keys().next().value);
    }

    function readPreview(path) {
      let pending = previewReads.get(path);
      if (pending) return pending;
      pending = Promise.resolve()
        .then(() => readText(path))
        .then((text) => (typeof text === 'string' && text.length <= PREVIEW_MAX_CHARS ? text : null), () => null);
      previewReads.set(path, pending);
      void pending.then(() => {
        if (previewReads.get(path) === pending) previewReads.delete(path);
      });
      return pending;
    }

    async function ensurePreview(path, token) {
      const uri = uriOfPath(path);
      const before = monaco.editor.getModel?.(uri) || null;
      const kept = previews.get(path);
      if (before && (before !== kept?.model || getOpenModel(path) === before)) return; // an editor's model
      const lastRead = before ? kept.readAt : previewMisses.get(path);
      if (lastRead !== undefined && now() - lastRead < PREVIEW_FRESH_MS) return;
      if (token?.isCancellationRequested) return;
      const text = await readPreview(path);
      if (!started) return;
      if (text === null) {
        noteMiss(path);
        return;
      }
      previewMisses.delete(path);
      const model = monaco.editor.getModel?.(uri) || null;
      if (model) {
        if (model !== previews.get(path)?.model || getOpenModel(path) === model) return; // an editor's model now
        if (model.getValue?.() !== text) model.setValue?.(text);
        keepPreview(path, model);
        return;
      }
      creatingPreview = path;
      try {
        keepPreview(path, monaco.editor.createModel(text, undefined, uri));
      } catch (_error) {
        // no preview: Monaco shows the link without one
      } finally {
        creatingPreview = '';
      }
    }

    async function ensurePreviewModels(locations, token) {
      if (!readText || typeof monaco?.editor?.createModel !== 'function') return;
      const paths = [...new Set(locations.map((location) => projectPathOfResource(location.uri)).filter(Boolean))];
      await Promise.all(paths.slice(0, PREVIEW_PER_ANSWER).map((path) => ensurePreview(path, token)));
    }

    // ---- lifecycle -----------------------------------------------------------------

    function add(disposable) {
      if (disposable) registrations.push(disposable);
    }

    function registerFor(languageId) {
      const languages = monaco.languages;
      const formatters = formatProviders();
      add(languages.registerHoverProvider?.(languageId, hoverProvider()));
      add(languages.registerCompletionItemProvider?.(languageId, completionProvider()));
      add(languages.registerSignatureHelpProvider?.(languageId, signatureHelpProvider()));
      add(languages.registerDefinitionProvider?.(languageId, definitionProvider()));
      add(languages.registerReferenceProvider?.(languageId, referenceProvider()));
      if (!TS_IDS.has(languageId)) {
        add(languages.registerDocumentFormattingEditProvider?.(languageId, formatters.whole));
        add(languages.registerDocumentRangeFormattingEditProvider?.(languageId, formatters.range));
      }
      add(languages.registerCodeActionProvider?.(languageId, codeActionProvider(), { providedCodeActionKinds: ['quickfix'] }));
      if (edits) add(languages.registerRenameProvider?.(languageId, renameProvider()));
    }

    /** Registers every provider and the diagnostics and status listeners. Returns false while Monaco is not there. */
    function start() {
      if (started) return true;
      monaco = getMonaco();
      if (!monaco?.languages || !bridge) return false;
      started = true;
      add(monaco.editor?.registerCommand?.(COMMAND_ID, runCodeAction));
      if (openAt) add(monaco.editor?.registerEditorOpener?.(editorOpener()));
      for (const languageId of convert.LANGUAGE_IDS) registerFor(languageId);
      for (const off of [bridge.onDiagnostics?.(handleDiagnostics), bridge.onStatus?.(handleStatus)]) {
        if (typeof off === 'function') add({ dispose: off });
      }
      if (bridge.isReady('typescript')) takeOverTypescript();
      return true;
    }

    function dispose() {
      if (!started) return;
      started = false;
      for (const registration of registrations.splice(0)) registration.dispose?.();
      clearPreviews();
      restoreTypescript();
      for (const language of convert.LANGUAGES) clearMarkers(language);
      diagnosticsByPath.clear();
    }

    return { start, dispose, clearPreviews, isPreview };
  }

  return { createIdeLspProviders, MARKER_OWNER, COMMAND_ID };
});
