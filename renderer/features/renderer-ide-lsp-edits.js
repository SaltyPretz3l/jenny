/* renderer/features/renderer-ide-lsp-edits.js - row 224 C3/C11: applies a language server's
 * workspace edit (a rename across files, a multi-file quick fix, a server `workspace/applyEdit`).
 *
 * One open file applies at once as undoable model edits (Ctrl+Z). Anything else asks first in
 * the Workspace's confirm dialog (one point per file), then writes, and a notice offers Undo
 * for a while. Open files are edited through their models (they stay unsaved, like any edit);
 * files that are not open are read and written through the injected file wrappers.
 *
 * A change of project (resetForRoot) ends all of it: the same relative path names another file
 * there, so nothing that began in the old project may write again (JB-462).
 *
 * Edits arrive in LSP shape: 0-based line, 0-based UTF-16 character, which is also how a JS
 * string and a Monaco column (minus one) count. Everything here is dependency-injected so a
 * test can `require()` the file under Node with fakes. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeLspEdits = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const fallbackJt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const OVERLAP = 'overlap';

  // ---- pure text edits ----

  function lineStartsOf(text) {
    const starts = [0];
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    return starts;
  }

  /** LSP position -> string offset. A line past the end clamps to the end of the text; a
   *  character past the end of its line clamps to the line end, before a CRLF's `\r`. */
  function offsetOf(text, starts, position) {
    const line = Math.max(0, Number(position && position.line) || 0);
    const character = Math.max(0, Number(position && position.character) || 0);
    if (line >= starts.length) return text.length;
    const start = starts[line];
    let end = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
    if (line + 1 < starts.length && end > start && text.charCodeAt(end - 1) === 13) end -= 1;
    return Math.min(start + character, end);
  }

  /** The edits as sorted string-offset spans, or null when two of them overlap. Ties keep the
   *  server's order (two inserts at one point land in the order sent). */
  function resolveEdits(text, edits) {
    const starts = lineStartsOf(text);
    const spans = edits.map((edit, index) => ({
      index,
      start: offsetOf(text, starts, edit.range.start),
      end: offsetOf(text, starts, edit.range.end),
      newText: String(edit.newText),
    }));
    spans.sort((a, b) => (a.start - b.start) || (a.end - b.end) || (a.index - b.index));
    for (let i = 1; i < spans.length; i += 1) {
      if (spans[i].start < spans[i - 1].end) return null;
    }
    return spans;
  }

  /** The new text, or null when the edits overlap. Applied from the end of the file backwards. */
  function applyTextEdits(text, edits) {
    const source = String(text);
    const spans = resolveEdits(source, Array.isArray(edits) ? edits : []);
    if (!spans) return null;
    let out = source;
    for (let i = spans.length - 1; i >= 0; i -= 1) {
      out = out.slice(0, spans[i].start) + spans[i].newText + out.slice(spans[i].end);
    }
    return out;
  }

  // ---- edit validation ----

  const isIndex = (value) => Number.isInteger(value) && value >= 0;
  const isPosition = (p) => !!p && isIndex(p.line) && isIndex(p.character);
  const positionAfter = (a, b) => a.line > b.line || (a.line === b.line && a.character > b.character);

  function cleanPath(value) {
    const path = typeof value === 'string' ? value.replace(/\\/g, '/') : '';
    if (!path || path.indexOf('\0') !== -1 || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return '';
    return path.split('/').some((part) => part === '..' || part === '') ? '' : path;
  }

  /** `[{ path, edits }]` in path order (one entry per file), or null when the edit is empty or malformed. */
  function normalizeEdit(edit) {
    if (!edit || !Array.isArray(edit.changes)) return null;
    const byPath = new Map();
    for (const change of edit.changes) {
      const path = cleanPath(change && change.path);
      if (!path || !Array.isArray(change.edits)) return null;
      for (const item of change.edits) {
        const range = item && item.range;
        if (!range || !isPosition(range.start) || !isPosition(range.end) || positionAfter(range.start, range.end) || typeof item.newText !== 'string') return null;
        if (!byPath.has(path)) byPath.set(path, []);
        byPath.get(path).push({ range: { start: { ...range.start }, end: { ...range.end } }, newText: item.newText });
      }
    }
    const files = [...byPath].map(([path, edits]) => ({ path, edits }));
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return files.length > 0 ? files : null;
  }

  // ---- the applier ----

  function createIdeLspEdits(deps) {
    const options = deps || {};
    const jt = typeof options.jt === 'function' ? options.jt : fallbackJt;
    const getModel = typeof options.getModel === 'function' ? options.getModel : () => null;
    const getMonaco = typeof options.getMonaco === 'function' ? options.getMonaco : () => null;
    const readFile = typeof options.readFile === 'function' ? options.readFile : null;
    const writeFile = typeof options.writeFile === 'function' ? options.writeFile : null;
    const getConfirmDialog = typeof options.getConfirmDialog === 'function' ? options.getConfirmDialog : () => null;
    const showToast = typeof options.showToast === 'function' ? options.showToast : () => {};
    const dismissToast = typeof options.dismissToast === 'function' ? options.dismissToast : () => {};
    const setTimeoutFn = typeof options.setTimeoutFn === 'function' ? options.setTimeoutFn : (fn, ms) => setTimeout(fn, ms);
    const clearTimeoutFn = typeof options.clearTimeoutFn === 'function' ? options.clearTimeoutFn : (id) => clearTimeout(id);
    const undoMs = Number.isFinite(options.undoMs) && options.undoMs > 0 ? options.undoMs : 30000;

    let busy = false;
    let disposed = false;
    let rootEpoch = 0;
    let asking = null; // the confirm dialog this module has open
    const undoEntries = new Set();
    // Asked after every await: true once the project changed (or this went) since `epoch` was taken.
    const stale = (epoch) => disposed || epoch !== rootEpoch;

    // `code: 'cancelled'` lets a caller stay quiet when the owner said no (failureReason is shown text).
    const fail = (failureReason, code) => (code ? { applied: false, failureReason, code } : { applied: false, failureReason });
    const msg = {
      nothing: () => jt('ide.lsp.edit.nothing', 'Nothing to change.'),
      overlap: () => jt('ide.lsp.edit.overlap', 'The changes overlap.'),
      cancelled: () => jt('ide.lsp.edit.cancelled', 'Cancelled.'),
      waiting: () => jt('ide.lsp.edit.waiting', 'Another change is waiting.'),
      readFailed: () => jt('ide.lsp.edit.readFailed', 'A file could not be read.'),
      saveFailed: () => jt('ide.lsp.edit.saveFailed', 'A file could not be saved.'),
    };

    function modelFor(path) {
      let model;
      try { model = getModel(path); } catch (_) { return null; }
      if (!model || typeof model.getValue !== 'function' || typeof model.pushEditOperations !== 'function') return null;
      if (typeof model.isDisposed === 'function' && model.isDisposed()) return null;
      return model;
    }

    function rangeOf(startLine, startChar, endLine, endChar) {
      const monaco = getMonaco();
      return monaco && typeof monaco.Range === 'function'
        ? new monaco.Range(startLine, startChar, endLine, endChar)
        : { startLineNumber: startLine, startColumn: startChar, endLineNumber: endLine, endColumn: endChar };
    }

    function fullRange(model) {
      if (typeof model.getFullModelRange === 'function') return model.getFullModelRange();
      const last = model.getLineCount();
      return rangeOf(1, 1, last, model.getLineMaxColumn(last));
    }

    /** One undoable change: an undo stop before and after, so Ctrl+Z reverts exactly this. */
    function pushOperations(model, operations) {
      if (typeof model.pushStackElement === 'function') model.pushStackElement();
      model.pushEditOperations([], operations, () => null);
      if (typeof model.pushStackElement === 'function') model.pushStackElement();
    }

    const setModelText = (model, text) => pushOperations(model, [{ range: fullRange(model), text }]);

    function applyToModel(model, edits) {
      pushOperations(model, edits.map((edit) => ({
        range: rangeOf(edit.range.start.line + 1, edit.range.start.character + 1, edit.range.end.line + 1, edit.range.end.character + 1),
        text: edit.newText,
      })));
    }

    const writeOk = (result) => result !== false && !(result && result.ok === false);

    async function tryWrite(path, text) {
      try { return !!writeFile && writeOk(await writeFile(path, text)); } catch (_) { return false; }
    }

    /** Puts files back after a failed save: written files get their old text, edited models too. */
    async function rollback(written, edited, epoch) {
      for (const done of edited) {
        try { setModelText(done.model, done.before); } catch (_) { /* best effort */ }
      }
      for (const done of written) {
        if (stale(epoch)) return;
        await tryWrite(done.path, done.before);
      }
    }

    function confirmWords(files, settings) {
      const n = files.length;
      const rename = settings.kind === 'rename' && settings.oldName && settings.newName;
      const fixTitle = settings.title || jt('ide.lsp.fix.untitled', 'Quick fix');
      let title;
      if (rename) {
        title = n === 1
          ? jt('ide.lsp.rename.confirmTitleOne', 'Rename {old} to {new} in {path}?', { old: settings.oldName, new: settings.newName, path: files[0].path })
          : jt('ide.lsp.rename.confirmTitle', 'Rename {old} to {new} in {n} files?', { old: settings.oldName, new: settings.newName, n });
      } else {
        title = n === 1
          ? jt('ide.lsp.fix.confirmTitleOne', 'Apply "{title}" to {path}?', { title: fixTitle, path: files[0].path })
          : jt('ide.lsp.fix.confirmTitle', 'Apply "{title}" to {n} files?', { title: fixTitle, n });
      }
      const points = files.map((file) => {
        const k = file.edits.length;
        const params = { path: file.path, k };
        if (file.open) {
          return k === 1
            ? jt('ide.lsp.edit.pointOpenOne', '{path}: {k} change (open)', params)
            : jt('ide.lsp.edit.pointOpenMany', '{path}: {k} changes (open)', params);
        }
        return k === 1
          ? jt('ide.lsp.edit.pointOne', '{path}: {k} change', params)
          : jt('ide.lsp.edit.pointMany', '{path}: {k} changes', params);
      });
      return {
        title,
        message: '',
        points,
        footnote: jt('ide.lsp.edit.confirmFootnote', 'Files that are not open are saved straight away. Undo in the notice afterwards puts all {n} back.', { n }),
        noLabel: jt('ide.lsp.edit.cancel', 'Cancel'),
        noDetail: '',
        yesLabel: rename ? jt('ide.lsp.rename.confirmYes', 'Rename') : jt('ide.lsp.fix.confirmYes', 'Apply'),
        yesDetail: '',
      };
    }

    async function askToProceed(files, settings) {
      const dialog = getConfirmDialog();
      if (!dialog || typeof dialog.accept !== 'function') return false;
      asking = dialog;
      try { return await dialog.accept(confirmWords(files, settings)) === true; } catch (_) { return false; } finally { asking = null; }
    }

    async function run(edit, settings) {
      const epoch = settings.since ?? rootEpoch;
      const dropped = () => fail(msg.cancelled(), 'cancelled');
      if (stale(epoch)) return dropped();
      const normalized = normalizeEdit(edit);
      if (!normalized) return fail(msg.nothing());
      const files = normalized.map((file) => ({ ...file, open: !!modelFor(file.path) }));
      for (const file of files) {
        if (file.open && !resolveEdits(modelFor(file.path).getValue(), file.edits)) return fail(msg.overlap());
      }

      if (files.length === 1 && files[0].open) {
        applyToModel(modelFor(files[0].path), files[0].edits);
        return { applied: true };
      }

      if (!await askToProceed(files, settings) || stale(epoch)) return dropped();

      // The dialog was open for a while: look at what is open now, then read what is not.
      const plan = [];
      for (const file of files) {
        const model = modelFor(file.path);
        let before;
        if (model) {
          before = model.getValue();
        } else {
          try { before = readFile ? await readFile(file.path) : null; } catch (_) { before = null; }
          if (stale(epoch)) return dropped();
          if (typeof before !== 'string') return fail(msg.readFailed());
        }
        const after = applyTextEdits(before, file.edits);
        if (after === null) return fail(msg.overlap());
        plan.push({ path: file.path, edits: file.edits, model, before, after });
      }

      const written = [];
      for (const item of plan) {
        if (item.model) continue;
        const saved = await tryWrite(item.path, item.after);
        if (stale(epoch)) return dropped();
        if (!saved) {
          await rollback(written, [], epoch);
          return fail(msg.saveFailed());
        }
        written.push(item);
      }
      const edited = [];
      try {
        for (const item of plan) {
          if (!item.model) continue;
          applyToModel(item.model, item.edits);
          edited.push(item);
          item.after = item.model.getValue();
        }
      } catch (_) {
        await rollback(written, edited, epoch);
        return fail(msg.saveFailed());
      }

      offerUndo(plan, settings);
      return { applied: true };
    }

    // ---- undo ----

    function offerUndo(plan, settings) {
      const entry = { files: plan.map((item) => ({ path: item.path, before: item.before, after: item.after, wasOpen: !!item.model })), timer: null };
      const n = plan.length;
      const message = settings.kind === 'rename'
        ? jt('ide.lsp.rename.done', 'Renamed in {n} files', { n })
        : jt('ide.lsp.edit.done', 'Changed {n} files', { n });
      const forget = () => {
        if (entry.timer !== null) clearTimeoutFn(entry.timer);
        entry.timer = null;
        undoEntries.delete(entry);
      };
      undoEntries.add(entry);
      entry.timer = setTimeoutFn(forget, undoMs + 1000);
      try {
        entry.toastId = showToast(message, {
          actionLabel: jt('ide.lsp.edit.undo', 'Undo'),
          onAction: () => { runUndo(entry, forget); },
          durationMs: undoMs,
        });
      } catch (_) { /* the edit is applied; only the notice failed */ }
    }

    async function runUndo(entry, forget) {
      if (busy || disposed || !undoEntries.has(entry)) return;
      const epoch = rootEpoch;
      forget();
      busy = true;
      let skipped = 0;
      try {
        for (const file of entry.files) {
          if (stale(epoch)) break;
          const model = modelFor(file.path);
          try {
            if (model) {
              if (model.getValue() !== file.after) { skipped += 1; continue; }
              if (file.before !== file.after) setModelText(model, file.before);
              continue;
            }
            const current = readFile ? await readFile(file.path) : null;
            if (stale(epoch)) break;
            if (typeof current !== 'string') { skipped += 1; continue; }
            // An edited tab that was closed unsaved left the disk as it was: nothing to put back.
            if (file.wasOpen && current === file.before) continue;
            if (current !== file.after || !await tryWrite(file.path, file.before)) skipped += 1;
          } catch (_) {
            skipped += 1;
          }
        }
      } finally {
        busy = false;
      }
      if (stale(epoch)) return;
      try {
        showToast(skipped > 0
          ? jt('ide.lsp.edit.undoPartial', 'Undone, except {n} files changed since', { n: skipped })
          : jt('ide.lsp.edit.undone', 'Undone'), {});
      } catch (_) { /* nothing more to do */ }
    }

    // ---- public ----

    async function apply(edit, applyOptions) {
      if (disposed) return fail(msg.cancelled());
      if (busy) return fail(msg.waiting());
      busy = true;
      try {
        return await run(edit, applyOptions && typeof applyOptions === 'object' ? applyOptions : {});
      } catch (_) {
        return fail(msg.saveFailed());
      } finally {
        busy = false;
      }
    }

    async function answerServerEdit(event, bridge) {
      const source = event && typeof event === 'object' ? event : {};
      let result;
      try {
        result = await apply(source.edit, { kind: 'fix', title: source.label || jt('ide.lsp.fix.untitled', 'Quick fix') });
      } catch (_) {
        result = fail(msg.saveFailed());
      }
      try {
        if (bridge && typeof bridge.answerApplyEdit === 'function' && source.id !== undefined && source.id !== null) {
          const answer = { id: source.id, applied: result.applied === true };
          if (result.failureReason) answer.failureReason = result.failureReason;
          await bridge.answerApplyEdit(answer);
        }
      } catch (_) { /* the server times out on its own */ }
      return result;
    }

    function clearUndos() {
      for (const entry of undoEntries) {
        if (entry.timer !== null) clearTimeoutFn(entry.timer);
        entry.timer = null;
      }
      undoEntries.clear();
    }

    /** The project changed: what waits for an answer is cancelled and every Undo offer goes. */
    function resetForRoot() {
      rootEpoch += 1;
      for (const entry of undoEntries) {
        try { dismissToast(entry.toastId); } catch (_) { /* its Undo does nothing now */ }
      }
      clearUndos();
      // The dialog has no close of its own: disposing it answers Cancel, and it opens again when next asked.
      try { asking?.dispose?.(); } catch (_) { /* the epoch already stops the edit */ }
    }

    function dispose() {
      disposed = true;
      clearUndos();
    }

    // `mark()` before asking a server; its answer is for the project that was open then (`isStale`, apply's `since`).
    return { apply, answerServerEdit, mark: () => rootEpoch, isStale: stale, resetForRoot, dispose };
  }

  return { createIdeLspEdits, applyTextEdits };
});
