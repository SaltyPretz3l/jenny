/* renderer/features/renderer-ide-preview-html-surface.js — the IDE Preview's HTML
 * surface. build() inlines linked workspace files into the page (assets module)
 * and words the note; mount() stages the new frame beside the old one and swaps
 * only when it is ready, so a rebuild never blanks the page. It also owns the
 * stage's read lanes (readSource for text, readDataUrl for images) and mountImage. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/html-artifact-csp'));
    return;
  }
  root.rendererIdePreviewHtmlSurface = factory(root.jennyHtmlArtifactCsp);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (artifactCsp) {
  'use strict';

  const { capStyleNesting } = artifactCsp;
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  // WORKSPACE_FS_ERROR_CODES.NOT_FOUND (services/backend/error-codes.js).
  const NOT_FOUND_CODE = 'CMP-WORKSPACEFS-0004';
  const TOO_LARGE_CODES = ['CMP-WORKSPACEFS-0011', 'CMP-WORKSPACEFS-0012'];
  const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'ico', 'bmp']);
  const MAX_LISTED = 20;
  const HOST_CLASS = 'ide-preview-frame-host';
  const MAX_OUTSIDE_IMAGES = 32;
  // Outside-Workspace documents (row 137): their images load through the registry, keyed by grant id.
  const outsideDocs = () => globalThis.rendererIdeOutsideFiles || (typeof require === 'function' ? require('./renderer-ide-outside-files') : null);

  function failReason(code) {
    if (TOO_LARGE_CODES.includes(code)) return 'too_large';
    return code === NOT_FOUND_CODE ? 'not_found' : 'unavailable';
  }

  function listNames(names) {
    const shown = names.slice(0, MAX_LISTED).join(', ');
    return names.length > MAX_LISTED
      ? shown + jt('ide.previewStage.listMore', ', +{count} more', { count: names.length - MAX_LISTED })
      : shown;
  }

  function reasonLabel(reason) {
    if (reason === 'not_found') return jt('ide.previewStage.reasonNotFound', 'file not found');
    if (reason === 'too_large' || reason === 'limit') return jt('ide.previewStage.reasonTooLarge', 'too large');
    return jt('ide.previewStage.reasonUnsupported', 'not supported in the preview');
  }

  // -> { note, noteTitle } from an inlineLinkedAssets result.
  function describeLinks(result) {
    const loaded = result.loaded.length;
    const off = result.notLoaded.length + result.webLinks;
    if (!loaded && !off) {
      return { note: '', noteTitle: '' };
    }
    let note;
    if (!off) {
      note = jtn('ide.previewStage.linkedLoaded', loaded, { count: loaded }, '1 linked file loaded', '{count} linked files loaded');
    } else if (!loaded) {
      note = jtn('ide.previewStage.linkedNotLoaded', off, { count: off }, '1 linked file not loaded', '{count} linked files not loaded');
    } else {
      note = jt('ide.previewStage.linkedSplit', '{loaded} loaded, {off} not loaded', { loaded, off });
    }
    const lines = [];
    if (loaded) {
      lines.push(jt('ide.previewStage.linkedLoadedList', 'Loaded: {files}', { files: listNames(result.loaded) }));
    }
    const groups = new Map();
    for (const item of result.notLoaded) {
      const label = reasonLabel(item.reason);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(item.ref);
    }
    for (const [reason, names] of groups) {
      lines.push(jt('ide.previewStage.linkedFailedList', 'Not loaded: {files} ({reason})', { files: listNames(names), reason }));
    }
    if (result.webLinks > 0) {
      lines.push(jtn('ide.previewStage.linkedWebList', result.webLinks, { count: result.webLinks }, '1 web address not loaded', '{count} web addresses not loaded'));
    }
    return { note, noteTitle: lines.join('\n') };
  }

  function createPreviewHtmlSurface(deps) {
    const d = deps || {};
    const getBodyEl = typeof d.getBodyEl === 'function' ? d.getBodyEl : () => null;
    const windowRef = d.windowRef || globalRef.window || globalRef;
    const frameUtils = d.frameUtils;
    const assetsUtils = d.assetsUtils;
    const sourceMapUtils = d.sourceMapUtils || globalRef.rendererIdePreviewSourceMap || (typeof require === 'function' ? (() => { try { return require('./renderer-ide-preview-source-map'); } catch (_e) { return null; } })() : null);
    const editorHost = d.editorHost || null;
    const getWorkspaceFsApi = typeof d.getWorkspaceFsApi === 'function' ? d.getWorkspaceFsApi : () => null;
    const getFileOperations = typeof d.getFileOperations === 'function' ? d.getFileOperations : () => null;
    const appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : () => {};
    const maxPreviewBytes = d.maxPreviewBytes;

    // Entries are { host, path, handle, dead }; a dead entry is never current or pending.
    let current = null;
    let pending = null;
    let scroll = { path: '', y: 0 };
    let dependencies = new Set();
    let buildSeq = 0;

    async function readText(assetPath, maxBytes) {
      if (editorHost?.hasDocument?.(assetPath)) {
        return { ok: true, text: String(editorHost.getValue(assetPath) || '') };
      }
      try {
        const api = getWorkspaceFsApi();
        if (typeof api?.readText !== 'function') return { ok: false, reason: 'unavailable' };
        const r = await api.readText({ path: assetPath, intent: 'preview', maxBytes });
        if (!r || r.ok !== true || typeof r.content !== 'string') return { ok: false, reason: failReason(r?.code) };
        if (r.truncated === true) return { ok: false, reason: 'too_large' };
        if (r.editable === false || r.content.includes('\0')) return { ok: false, reason: 'binary' };
        return { ok: true, text: r.content };
      } catch (error) {
        return { ok: false, reason: failReason(error?.code) };
      }
    }

    async function readDataUrl(assetPath) {
      const dot = assetPath.lastIndexOf('.');
      if (dot < 0 || !IMAGE_EXTENSIONS.has(assetPath.slice(dot + 1).toLowerCase())) {
        return { ok: false, reason: 'binary' };
      }
      try {
        const api = getWorkspaceFsApi();
        if (typeof api?.readImage !== 'function') return { ok: false, reason: 'unavailable' };
        const r = await api.readImage({ path: assetPath });
        if (!r || r.ok !== true) return { ok: false, reason: failReason(r?.code), code: r?.code };
        if (typeof r.base64 !== 'string' || typeof r.mime !== 'string' || !r.mime.startsWith('image/')) {
          return { ok: false, reason: 'unavailable' };
        }
        // version: the file's identity, so an unchanged image is skipped without comparing ~13 MB strings.
        return { ok: true, dataUrl: `data:${r.mime};base64,${r.base64}`, bytes: r.size, version: r.fileVersion ? `${r.rootId}:${r.generation}:${r.fileVersion}` : '' };
      } catch (error) {
        return { ok: false, reason: failReason(error?.code), code: error?.code };
      }
    }

    // An image preview (row 199): one picture fitted to the body.
    function mountImage(dataUrl, alt, { onLoad, onError }) {
      const bodyEl = getBodyEl();
      if (!bodyEl) return;
      const doc = bodyEl.ownerDocument;
      const wrap = doc.createElement('div');
      wrap.className = 'ide-preview-image';
      const img = doc.createElement('img');
      img.alt = alt;
      img.decoding = 'async';
      img.onload = onLoad;
      img.onerror = onError;
      img.src = dataUrl;
      wrap.appendChild(img);
      bodyEl.replaceChildren(wrap);
    }

    // The text lane: a live editor buffer first, else the bounded versioned read.
    async function readSource(path) {
      if (editorHost?.hasDocument?.(path)) {
        return { ok: true, text: String(editorHost.getValue(path) || ''), editable: true };
      }
      try {
        const operations = getFileOperations();
        let payload = null;
        if (operations?.beginPreview && operations?.readForPreview) {
          const intent = operations.beginPreview(path);
          const read = await operations.readForPreview(intent, { maxBytes: maxPreviewBytes });
          if (read.stale || !read.payload) return { ok: false, reason: 'stale' };
          payload = read.payload;
        } else {
          // Compatibility until composition supplies the shared owner. This
          // remains versioned/bounded and never falls back to raw readFile.
          const api = getWorkspaceFsApi();
          if (typeof api?.readText !== 'function') return { ok: false, reason: 'unavailable' };
          payload = await api.readText({ path, intent: 'preview', maxBytes: maxPreviewBytes });
          if (!payload
            || payload.ok !== true
            || typeof payload.content !== 'string'
            || typeof payload.rootId !== 'string'
            || !payload.rootId
            || !Number.isSafeInteger(payload.generation)
            || typeof payload.fileVersion !== 'string'
            || !payload.fileVersion) return { ok: false, reason: 'invalid' };
        }
        return {
          ok: true,
          text: payload.content,
          // Uncoerced: only an explicit `false` (the compat branch may omit it) routes to the binary state.
          editable: payload.editable,
          signature: `${payload.rootId}:${payload.generation}:${payload.pathKey}:${payload.fileVersion}`,
        };
      } catch (error) {
        appendClientLog('WARN', 'ide_preview_stage.read_failed', {
          message: String(error?.message || error || ''),
        });
        return { ok: false, reason: 'missing' };
      }
    }

    // One image beside or below an outside document (relPath is relative to its folder).
    async function outsideImage(key, relPath) {
      try {
        const r = await outsideDocs().readImage(key, relPath);
        if (!r || r.ok !== true) return { ok: false, reason: failReason(r?.code) };
        const dataUrl = typeof r.base64 === 'string' && String(r.mime || '').startsWith('image/') ? `data:${r.mime};base64,${r.base64}` : '';
        return dataUrl ? { ok: true, dataUrl, bytes: r.size } : { ok: false, reason: 'unavailable' };
      } catch (error) {
        return { ok: false, reason: failReason(error?.code) };
      }
    }

    // Markdown preview of an outside document: relative <img> sources load through the registry;
    // anything unresolvable (absolute, '..' above the folder, refused by main) keeps the existing missing-image look.
    async function loadOutsideImages(rootEl, key) {
      const name = outsideDocs()?.describe(key)?.name;
      if (!rootEl || !name) return;
      for (const img of Array.from(rootEl.querySelectorAll('img[src]')).slice(0, MAX_OUTSIDE_IMAGES)) {
        if (!rootEl.isConnected) return; // superseded by a newer render: stop reading
        const ref = assetsUtils.resolveReference(img.getAttribute('src'), name, [...IMAGE_EXTENSIONS]);
        if (ref.type !== 'path') continue;
        const r = await outsideImage(key, ref.path);
        if (r.ok && rootEl.isConnected) img.setAttribute('src', r.dataUrl);
      }
    }

    async function build(path, text, options = {}) {
      const seq = ++buildSeq;
      const outsideKey = outsideDocs()?.isOutsideKey(path) ? path : '';
      const pick = options?.pick === true && !outsideKey && typeof sourceMapUtils?.annotateHtmlSource === 'function';
      const annotated = pick ? sourceMapUtils.annotateHtmlSource(text, path) : null;
      const inputHtml = annotated ? annotated.html : text;
      try {
        // An outside document resolves links against its own folder (linked CSS/JS are not loaded: known limit).
        const result = await assetsUtils.inlineLinkedAssets({
          html: inputHtml,
          path: outsideKey ? outsideDocs().describe(outsideKey)?.name || 'index.html' : path,
          readText: outsideKey ? async () => ({ ok: false, reason: 'unavailable' }) : readText,
          readDataUrl: outsideKey ? (assetPath) => outsideImage(outsideKey, assetPath) : readDataUrl,
          DOMParser: windowRef.DOMParser || globalRef.DOMParser,
        });
        // A slower, superseded build must not replace the current page's list.
        if (seq === buildSeq) dependencies = new Set(outsideKey ? [] : result.dependencies);
        const sourceMap = annotated && typeof sourceMapUtils?.createSourceMap === 'function'
          ? sourceMapUtils.createSourceMap({
            htmlMap: annotated.htmlMap,
            inlineStyles: annotated.inlineStyles,
            cssSources: result.cssSources,
          })
          : null;
        return { html: result.html, ...describeLinks(result), ...(sourceMap ? { sourceMap } : {}) };
      } catch (_error) {
        if (seq === buildSeq) dependencies = new Set();
        return { html: text, note: '', noteTitle: '' };
      }
    }

    function drop(entry) {
      if (!entry) return;
      entry.dead = true;
      entry.handle?.dispose?.();
      entry.host.remove();
    }

    function mount(path, html, callbacks) {
      const body = getBodyEl();
      if (!body) return;
      drop(pending);
      pending = null;
      const swap = !!current && current.path === path && body.contains(current.host);
      if (!swap) {
        drop(current);
        current = null;
        body.replaceChildren();
      }
      const host = body.ownerDocument.createElement('div');
      host.className = swap ? `${HOST_CLASS} ${HOST_CLASS}--pending` : HOST_CLASS;
      host.setAttribute('data-preview-frame-host', '');
      body.appendChild(host);
      const entry = { host, path, handle: null, dead: false };
      pending = entry;
      const pickCb = typeof callbacks.onPick === 'function' ? callbacks.onPick : null;
      const sourceMap = callbacks.sourceMap || null;
      const handle = frameUtils.createHtmlArtifactFrame(host, html, {
        requestKey: path,
        sizing: 'fill',
        restoreScrollY: scroll.path === path ? scroll.y : undefined,
        ...(pickCb ? {
          pickCssRules: sourceMap?.iframeCssRules,
          onPick: (rawPick) => {
            if (entry !== current) return;
            if (rawPick === null) { pickCb(null); return; }
            pickCb(sourceMap?.resolvePick(rawPick) || { linked: false, element: rawPick.element || '', text: rawPick.text || '', container: null });
          },
        } : {}),
        onScroll: (y) => {
          if (entry === current) scroll = { path, y };
        },
        onLinkBlocked: () => {
          if (entry === current) callbacks.onLinkBlocked();
        },
        onNavigatedAway: () => {
          if (!entry.dead) callbacks.onNavigatedAway();
        },
        onSuccess: () => {
          if (entry !== pending) return;
          const old = current;
          pending = null;
          current = entry;
          host.classList.remove(`${HOST_CLASS}--pending`);
          drop(old);
          callbacks.onSuccess();
        },
        onFailure: (payload) => {
          if (entry !== pending) return;
          disposeFrames();
          callbacks.onFailure(payload);
        },
      });
      if (entry.dead) handle?.dispose?.();
      else entry.handle = handle;
    }

    function disposeFrames() {
      drop(pending);
      drop(current);
      pending = null;
      current = null;
    }

    // External references the sandboxed frame never loads. DOMParser builds an
    // inert document (no script runs, nothing fetches), so counting is safe.
    function countExternalResources(text) {
      const Parser = windowRef.DOMParser || globalRef.DOMParser;
      if (typeof Parser !== 'function') {
        return {};
      }
      try {
        const doc = new Parser().parseFromString(capStyleNesting(text), 'text/html');
        return {
          external_scripts: doc.querySelectorAll('script[src]').length,
          external_stylesheets: doc.querySelectorAll('link[rel~="stylesheet" i][href]').length,
        };
      } catch (_error) {
        return {};
      }
    }

    return {
      build,
      countExternalResources,
      disposeFrames,
      isDependency: (path) => dependencies.has(path),
      loadOutsideImages,
      mount,
      mountImage,
      readDataUrl,
      readSource,
      resetScroll: () => { scroll = { path: '', y: 0 }; },
    };
  }

  return { createPreviewHtmlSurface };
});
