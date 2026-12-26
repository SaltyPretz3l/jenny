/* A team project's files beside the conversation (row 175 round 2 D13; row 223 Phase 6; row 259 C11).
 * `createPane` draws a project's files in 'column' (Team preview column) or 'panel' (workspace drawer), with numbered
 * code preview, `rendererPanelCodeActions`/`rendererPanelCodeFind`, Rendered/Source Markdown, clickable image viewer
 * + image context menu, single-file Download, and optional inline editing (`renderer-team-project-file-edit.js`). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shell/renderer-settings-team-strings'), require('./renderer-team-files'), require('./renderer-team-project-files'),
      require('../features/renderer-artifact-file-preview-render'));
    return;
  }
  root.rendererTeamProjectFilePane = factory(root.rendererSettingsTeamStrings, root.rendererTeamFiles, root.rendererTeamProjectFiles, root.rendererArtifactFilePreviewRender);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, attachments, explorers, codeRender) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const MARKDOWN_OPTIONS = Object.freeze({ mermaid: 'plain', images: 'omit', inlinePaths: false }); // renderer-team-message-row.js
  const RENDER_MAX_CHARS = 153_600; // as renderer-team-preview.js: larger Markdown opens as source
  const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
  const PANEL_ID = 'teamFilesPanel';
  const KEPT_FILES = 8; // answers a pane keeps, so Back to files and a second look read nothing again
  const KEPT_MS = 30_000; // a kept answer is read again after this (Jenny may have changed the file)
  const KEPT_CHARS = 8 * 1024 * 1024; // text and base64 picture data kept together
  const GLYPH = {
    back: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg>',
    copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3 10.5V3.8C3 3.4 3.4 3 3.8 3h6.7"/></svg>',
    download: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v8M4.8 7.4 8 10.6l3.2-3.2M3 13.5h10"/></svg>',
    panel: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M6.5 3v10"/></svg>',
    close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>',
  };

  function inv() { return globalThis.inventory || {}; }
  function menuApi() { return (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null; }
  function viewerOf(win) { const v = (win && win.rendererImageViewerController) || globalThis.rendererImageViewerController; return v && typeof v.open === 'function' ? v : null; }
  function lazy(global, file) { if (globalThis[global]) return globalThis[global]; try { return require(file); } catch (_error) { return null; } }
  async function toPngBlob(blob, src, win) {
    if (blob.type === 'image/png') return blob;
    const doc = win?.document || globalThis.document;
    const Img = win?.Image || globalThis.Image;
    if (!doc || typeof doc.createElement !== 'function' || typeof Img !== 'function') return blob;
    try {
      const img = await new Promise((resolve, reject) => { const el = new Img(); el.onload = () => resolve(el); el.onerror = reject; el.src = src; });
      const canvas = doc.createElement('canvas');
      canvas.width = img.naturalWidth || img.width || 1;
      canvas.height = img.naturalHeight || img.height || 1;
      const ctx = canvas.getContext && canvas.getContext('2d');
      if (!ctx) return blob;
      ctx.drawImage(img, 0, 0);
      return await new Promise((resolve) => canvas.toBlob((out) => resolve(out || blob), 'image/png'));
    } catch (_error) { return blob; }
  }
  async function copyImageBlob(mime, b64, win) {
    const clip = (win?.navigator || globalThis.navigator)?.clipboard;
    const ItemCtor = win?.ClipboardItem || globalThis.ClipboardItem;
    const BlobCtor = win?.Blob || globalThis.Blob;
    if (!clip || typeof clip.write !== 'function' || typeof ItemCtor !== 'function' || !BlobCtor) return { ok: false };
    try {
      const bytes = typeof Buffer === 'function' ? Uint8Array.from(Buffer.from(b64, 'base64')) : Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      const raw = new BlobCtor([bytes], { type: mime });
      const blob = await toPngBlob(raw, 'data:' + mime + ';base64,' + b64, win);
      await clip.write([new ItemCtor({ [blob.type || 'image/png']: blob })]);
      return { ok: true };
    } catch (_error) { return { ok: false }; }
  }
  function markdown() { return (globalThis.window && globalThis.window.markdownUtils) || globalThis.markdownUtils || null; }
  function highlighter() { return (globalThis.window && globalThis.window.rendererCodeHighlight) || globalThis.rendererCodeHighlight || null; }
  function drawers() { return globalThis.inventoryDrawer || (typeof require === 'function' ? require('../inventory/drawer') : null); }
  const isMarkdown = (path) => /\.(?:md|markdown)$/iu.test(path);
  const nameOf = explorers.nameOf;

  function stateHtml(heading, copy, extra = '', status = false) {
    return '<div class="team-preview__state"' + (status ? ' role="status"' : '') + '><b>' + escapeHtml(heading) + '</b>' + escapeHtml(copy) + extra + '</div>';
  }
  function iconBtn(action, label, glyph) {
    return inv().actionButton({ variant: 'ghost', size: 'sm', className: 'btn--icon', ariaLabel: label, title: label, dataset: { 'team-files-action': action }, trustedHtml: glyph });
  }
  function textBtn(action, label, { glyph = '', className = '', variant = 'ghost' } = {}) {
    return inv().actionButton({ variant, size: 'sm', className, title: label, label, dataset: { 'team-files-action': action }, trustedHtml: glyph + escapeHtml(label) });
  }

  function codeHtml(text, name, citedLine = null) {
    const all = text.split(/\r\n|\r|\n/u);
    if (all.length > 1 && all[all.length - 1] === '') all.pop();
    const cut = codeRender.sliceCodeWindow(all, null, codeRender.MAX_FILE_PREVIEW_LINES);
    const code = highlighter();
    const languageId = code && typeof code.getLanguageId === 'function' ? String(code.getLanguageId(name) || '') : '';
    return { html: codeRender.buildCodeListHtml({ lines: cut.lines, startLine: 1, languageId, citedLine }, { escapeHtml }), linesCut: cut.truncated };
  }

  function refusalOf(answer) {
    const error = (answer && answer.error) || { reason: '' };
    return error.reason === 'team_not_found' || error.reason === 'team_project_path_invalid' ? { state: 'gone' } : { state: 'failed', error };
  }
  const sizeOf = (answer) => (typeof answer.text === 'string' ? answer.text.length : 0)
    + (answer.image && typeof answer.image.data_base64 === 'string' ? answer.image.data_base64.length : 0);
  function stateOf(answer) {
    if (!answer || answer.ok !== true) return refusalOf(answer);
    if (answer.image && PICTURE_TYPES.has(answer.image.mime)) return { state: 'image', answer };
    if (answer.too_large) return { state: 'tooLarge', answer };
    return answer.binary || typeof answer.text !== 'string' ? { state: 'notText', answer } : { state: 'text', answer };
  }

  // `el`: the element the pane owns. `call(method, payload)`: the team store's call. `onClose()`: the column or panel asked
  // to close. `mode`: 'column' or 'panel'. `seed`: { explorer: snapshot, kept: [[path, answer]] } from another pane.
  // `line` (row 223 Phase 7): the file at `path` opens as source with that line marked (`is-cited`) and scrolled to.
  function createPane({ el, teamId, projectId, projectName = '', call, mode = 'column', path = '', line = null, seed = null, writes = null, onClose = () => {}, onAskJenny = null, onViewChanges = null }) {
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const segmentId = 'team-files-view-' + mode;
    // path -> { answer, at, size }; a seed from the other pane carries the same entries.
    const kept = new Map(seed && Array.isArray(seed.kept) ? seed.kept.filter((pair) => Array.isArray(pair) && pair[1] && pair[1].answer) : []);
    const live = { view: 'tree', file: null, token: 0, disposed: false };
    let panelOpen = false;
    let saving = false;
    let codeDetach = [];
    let findHandle = null;
    const explorer = explorers.createExplorer({ teamId, projectId, projectName, call, seed: seed && seed.explorer, onOpen: (p) => { showFile(p); },
      onChange: () => { if (live.view === 'tree' || mode === 'panel') drawTreeHead(); }, toastHost: () => el, writer: () => Boolean(writes && writes.mayWrite()),
      onEdit: writes ? (p) => { showFile(p, null, { edit: true }); } : null, canDownload: () => Boolean(explorers.saveDialogOf(el)), onDownload: (p) => { void downloadPath(p); }, onRefresh: () => { refresh(); },
      onNewFile: writes ? (dir) => { if (edit) edit.openNewTray(dir); } : null, onUpload: writes ? (dir) => { if (edit) void edit.choose(dir); } : null,
      writeReason: writes ? () => (edit ? edit.writeReason() : '') : null, uploading: writes ? () => Boolean(edit && edit.uploading()) : null, onViewChanges });

    const copyRaw = (text) => {
      const cb = win?.jennyShell?.clipboard;
      if (!cb || typeof cb.writeText !== 'function') return Promise.reject(new Error('no clipboard'));
      return Promise.resolve(cb.writeText(String(text))).then(() => { if (!live.disposed) explorers.say(el, jt('team.preview.copied', 'Copied')); });
    };
    const codeActions = lazy('rendererPanelCodeActions', '../features/renderer-panel-code-actions')?.createPanelCodeActions?.({
      documentRef: doc, jt, contextMenu: menuApi() || undefined, actionButton: inv().actionButton || globalThis.inventoryActionButton || undefined,
      writeClipboard: copyRaw, showToast: (text) => { if (!live.disposed) explorers.say(el, text); }, allowPersonalBoardPin: false,
      insertIntoComposer: ({ text }) => explorers.insertIntoComposer(doc, el, { text, path: live.file ? live.file.path : '', teamId, projectId, onAskJenny }),
    }) || null;
    const codeFind = lazy('rendererPanelCodeFind', '../features/renderer-panel-code-find')?.createPanelCodeFind?.({
      documentRef: doc, windowRef: win || globalThis, jt,
      textField: globalThis.inventoryTextField || inv().textField, actionButton: inv().actionButton || globalThis.inventoryActionButton,
    }) || null;
    function detachCode() { for (const fn of codeDetach) fn(); codeDetach = []; findHandle = null; }
    function attachCode(body) {
      detachCode();
      const f = live.file;
      if (!f || editing() || f.state !== 'text' || !body || !body.parentElement) return;
      if (codeActions) codeDetach.push(codeActions.attach(body, { kind: 'file', getPath: () => f.path, getLanguageId: (r) => (r || body).querySelector('[data-language-id]')?.getAttribute('data-language-id') || '' }));
      if (codeFind && body.querySelector('[data-preview-line]')) { findHandle = codeFind.attach(body, { rowSelector: '[data-preview-line]', textSelector: 'code' }); codeDetach.push(findHandle.detach); }
    }

    const project = () => projectName || jt('team.projects.unnamed', 'A project');
    const editKit = writes ? lazy('rendererTeamProjectFileEdit', './renderer-team-project-file-edit') : null;
    const edit = editKit ? editKit.createFileEdit({ doc, el, teamId, projectId, projectName: project, call, writes, errorText: words.errorText,
      has: (p) => explorer.has(p), getFile: () => live.file, onChange: () => { if (live.file) drawFile(); }, onSaved: afterSaved, onExit: leaveEdit,
      openNew: showNewFile, say: (text) => explorers.say(el, text) }) : null;
    const editing = () => Boolean(edit && edit.active());
    // Runs `then` once the edit (if any) is let go: at once, or after the member answers Discard. True when it ran at once.
    const leaveThen = (then) => (edit ? edit.leave({ then }) : (then(), true));

    // ------------------------------------------------------------ heads

    function treeHeadHtml() {
      const c = explorer.counts();
      const meta = c.status !== 'ready' ? project() : Number(c.total) === 1 ? jt('team.projectFiles.headMetaOne', '{project} · 1 entry', { project: project() })
        : jt('team.projectFiles.headMeta', '{project} · {count} entries', { project: project(), count: Number(c.total).toLocaleString() });
      const reload = jt('team.projectFiles.refresh', 'Refresh');
      const glyph = inv().stateIcon ? inv().stateIcon('refresh') : '';
      const acts = mode === 'column' ? (edit ? edit.treeActsHtml() : '') + (glyph ? iconBtn('refresh', reload, glyph) : textBtn('refresh', reload)) + iconBtn('workspace', jt('team.projectFiles.workspace', 'Open in workspace panel'), GLYPH.panel)
        + iconBtn('close', jt('team.projectFiles.closeFiles', 'Close files'), GLYPH.close) : '';
      return '<div class="team-preview__title"><span class="team-preview__name">' + escapeHtml(jt('team.projectFiles.title', 'Files')) + '</span>'
        + '<span class="team-preview__meta" dir="auto">' + escapeHtml(meta) + '</span></div><div class="team-preview__acts">' + acts + '</div>';
    }

    function fileMeta(f) {
      const folder = explorers.parentOf(f.path) || project();
      if (f.state === 'gone' || !f.answer || f.isNew) return folder;
      const mime = f.answer.image ? f.answer.image.mime : '';
      return [folder, attachments.typeWord(mime, nameOf(f.path)), attachments.sizeText(f.answer.size)].join(' · ');
    }

    function fileHeadHtml() {
      const f = live.file;
      const tools = mode === 'panel' && edit ? edit.treeActsHtml() : ''; // the panel's list has no head of its own
      if (!f) return '<div class="team-preview__title"><span class="team-preview__name">' + escapeHtml(jt('team.projectFiles.preview', 'Preview')) + '</span></div>'
        + '<div class="team-preview__acts">' + tools + (mode === 'panel' ? iconBtn('close', jt('team.projectFiles.closePanel', 'Close (Esc)'), GLYPH.close) : '') + '</div>';
      const back = mode === 'column' && !editing() ? textBtn('back', jt('team.projectFiles.back', 'Back to files'), { glyph: GLYPH.back, className: 'team-preview__back' }) : '';
      const view = f.state === 'text' && isMarkdown(f.path) && inv().segmentedControl ? inv().segmentedControl({ id: segmentId, className: 'inv-segmented--compact', value: f.view,
        ariaLabel: jt('team.preview.viewLabel', 'View'),
        options: [{ value: 'rendered', label: jt('team.preview.rendered', 'Rendered') }, { value: 'source', label: jt('team.preview.source', 'Source') }] }) : '';
      const copy = f.state === 'text' ? iconBtn('copy', jt('team.preview.copy', 'Copy text'), GLYPH.copy) : '';
      const dl = f.state === 'text' || f.state === 'image' ? iconBtn('download', jt('team.preview.download', 'Download'), GLYPH.download) : '';
      const change = edit && f.answer ? edit.editButtonHtml(f.answer) : '';
      const workspace = mode === 'column' ? iconBtn('workspace', jt('team.projectFiles.workspace', 'Open in workspace panel'), GLYPH.panel) : '';
      const close = iconBtn('close', mode === 'column' ? jt('team.preview.closeLabel', 'Close preview') : jt('team.projectFiles.closePanel', 'Close (Esc)'), GLYPH.close);
      return '<div class="team-preview__title">' + back + '<span class="team-preview__name" dir="auto">' + escapeHtml(nameOf(f.path)) + '</span>'
        + '<span class="team-preview__meta" dir="auto">' + escapeHtml(fileMeta(f)) + '</span></div><div class="team-preview__acts">'
        + (editing() ? edit.headActsHtml() : tools + view + change + copy + dl + workspace + close) + '</div>';
    }

    // ------------------------------------------------------------ bodies

    function cutNote(f, linesCut) {
      const size = attachments.sizeText(f.answer.size);
      if (f.answer.truncated) return jt('team.projectFiles.truncated', 'Showing the first 256 KB of {size}. Download a copy of the project for the whole file.', { size });
      return linesCut ? jt('team.projectFiles.truncatedLines', 'Showing the first 2,000 lines of {size}. Download a copy of the project for the whole file.', { size }) : '';
    }
    const rendered = (f) => isMarkdown(f.path) && f.view === 'rendered' && f.answer.text.length <= RENDER_MAX_CHARS && Boolean(markdown()) && typeof markdown().renderMarkdown === 'function';

    function textHtml(f) {
      const note = (text) => (text ? '<p class="team-preview__note">' + escapeHtml(text) + '</p>' : '');
      if (rendered(f)) return note(cutNote(f, false)) + '<div class="team-preview__md chat-bubble-markdown" dir="auto">' + String(markdown().renderMarkdown(f.answer.text, MARKDOWN_OPTIONS) || '') + '</div>';
      const code = codeHtml(f.answer.text, nameOf(f.path), f.line || null);
      const big = isMarkdown(f.path) && f.view === 'rendered' && f.answer.text.length > RENDER_MAX_CHARS
        ? jt('team.preview.tooBigToRender', 'This file is too long to show rendered, so it shows as source.') : '';
      return note([big, cutNote(f, code.linesCut)].filter(Boolean).join(' ')) + code.html;
    }

    function fileBodyHtml() {
      const f = live.file;
      if (!f) return stateHtml(jt('team.projectFiles.pick', 'Pick a file to preview it.'), '');
      if (editing()) return edit.bodyHtml();
      switch (f.state) {
        case 'loading': return stateHtml(jt('team.preview.loading', 'Loading {name}…', { name: nameOf(f.path) }), '', '', true);
        case 'gone': return stateHtml(jt('team.projectFiles.gone', 'This file is not in the project.'), jt('team.projectFiles.goneMore', 'Jenny may have moved or deleted it since.'));
        case 'notText': return stateHtml(jt('team.projectFiles.notText', 'Jenny shows text, code and pictures here.'),
          jt('team.projectFiles.notTextMore', 'This one is not text, so it is not shown. Download a copy of the project from its page to open it in another app.'));
        case 'tooLarge': return stateHtml(jt('team.projectFiles.tooLarge', 'This picture is too large to show here.'),
          jt('team.projectFiles.tooLargeMore', 'Pictures up to 4 MB and 8,192 pixels a side show here. Download a copy of the project from its page to open it in another app.'));
        case 'failed': return stateHtml(words.errorText(f.error), '', '<br>' + textBtn('retry', jt('team.chat.tryAgain', 'Try again'), { variant: 'secondary' }));
        case 'image': {
          const name = nameOf(f.path);
          const label = jt('team.files.pictureLabel', '{name}, picture, {size}. Open larger', { name, size: attachments.sizeText(f.answer.size) });
          return '<figure class="team-fimg">' + inv().actionButton({ plain: true, className: 'team-fimg__btn', ariaLabel: label, title: label,
            style: 'display:block;padding:0;border:0;background:none;inline-size:100%;cursor:zoom-in',
            dataset: { 'team-files-action': 'view-image' }, trustedHtml: '<img class="team-fimg__img" alt="' + escapeHtml(name) + '">' }) + '</figure>';
        }
        default: return textHtml(f);
      }
    }

    // ------------------------------------------------------------ drawing

    const part = (name) => el.querySelector('[data-team-files-part="' + name + '"]');

    // Column: the tree or the file. Panel: both, side by side.
    function build() {
      detachCode();
      const HEAD = '<div class="team-preview__head" data-team-files-part="head"></div><div data-team-files-part="tray"></div>';
      const mountTree = () => { explorer.mount(part('tree')); if (edit) edit.bindTree(part('tree')); };
      if (mode === 'panel') {
        el.innerHTML = '<div class="team-fpanel__tree" data-team-files-part="tree"></div><section class="team-fpanel__view" aria-label="'
          + escapeHtml(jt('team.projectFiles.preview', 'Preview')) + '">' + HEAD
          + '<div class="team-preview__body" tabindex="0" data-team-files-part="body"></div></section>';
        mountTree();
        drawFile();
      } else {
        const tree = live.view === 'tree';
        el.innerHTML = HEAD + (tree ? '<div class="team-preview__body team-preview__body--tree" tabindex="-1" data-team-files-part="tree"></div>'
          : '<div class="team-preview__body" tabindex="0" data-team-files-part="body"></div>');
        explorer.unmount();
        if (edit) edit.unbindTree();
        if (tree) { drawTreeHead(); mountTree(); } else drawFile();
      }
      if (edit) edit.paintTray();
    }

    function drawTreeHead() {
      if (mode !== 'column' || live.view !== 'tree' || !part('head')) return;
      const head = part('head');
      const key = focusKey(head);
      head.innerHTML = treeHeadHtml();
      refocus(head, key);
    }

    const focusKey = (scope) => { const a = doc.activeElement; return a && scope.contains(a) && a.dataset ? a.dataset.teamFilesAction || 'segment' : ''; };
    function refocus(scope, key) {
      if (!key) return;
      // The Rendered / Source control is redrawn with the head: its chosen option takes the focus (not Close).
      const segment = key === 'segment' ? scope.querySelector('[data-inv-segmented="' + segmentId + '"] [role="radio"][aria-checked="true"]') : null;
      const after = key === 'edit-cancel' || key === 'edit-save' ? 'edit' : 'close'; // leaving the editor: back to Edit
      const next = segment || scope.querySelector('[data-team-files-action="' + key + '"]') || scope.querySelector('[data-team-files-action="' + after + '"]')
        || scope.querySelector('[data-team-files-action="close"]');
      if (next) next.focus({ preventScroll: true });
    }

    function drawFile(bodyOnly = false) {
      const head = part('head');
      const body = part('body');
      if (!head || !body) return;
      detachCode();
      const key = focusKey(head);
      const hadBody = body.contains(doc.activeElement);
      if (!bodyOnly) head.innerHTML = fileHeadHtml();
      body.innerHTML = fileBodyHtml();
      body.scrollTop = 0;
      const cited = live.file && live.file.line ? body.querySelector('[data-preview-line="' + live.file.line + '"]') : null;
      // The pane scrolls, nothing above it: scrollIntoView also moved the whole Team view (gate 2026-12-23).
      if (cited) body.scrollTop = cited.getBoundingClientRect().top - body.getBoundingClientRect().top - (body.clientHeight - cited.offsetHeight) / 2;
      refocus(head, key);
      if (hadBody && !body.contains(doc.activeElement)) body.focus({ preventScroll: true });
      if (edit) edit.afterDraw(body, hadBody);
      paintExtras(body);
      attachCode(body);
    }

    // A picture's bytes go in by property after the markup (never through innerHTML); code is coloured a frame later.
    function paintExtras(body) {
      const f = live.file;
      if (!f || editing()) return;
      if (f.state === 'image') {
        const img = body.querySelector('.team-fimg__img');
        if (img) img.src = 'data:' + f.answer.image.mime + ';base64,' + f.answer.image.data_base64;
        return;
      }
      if (f.state !== 'text' || rendered(f)) return;
      const mine = live.token;
      const later = win && win.requestAnimationFrame ? win.requestAnimationFrame.bind(win) : (fn) => setTimeout(fn, 16);
      later(() => {
        if (live.disposed || mine !== live.token || live.file !== f || !el.contains(body)) return;
        const code = highlighter();
        if (code && typeof code.decorateCodeBlocks === 'function') code.decorateCodeBlocks(body);
      });
    }

    // ------------------------------------------------------------ the file

    // Row 175 review: only an answer that shows the file is kept (never gone or failed), for KEPT_MS, and the kept
    // answers stay within KEPT_CHARS of text and picture data together (a picture alone can be about 5.6 M).
    function keep(p, answer) {
      kept.delete(p);
      if (!answer || answer.ok !== true) return;
      kept.set(p, { answer, at: Date.now(), size: sizeOf(answer) });
      let total = 0;
      for (const entry of kept.values()) total += entry.size;
      while (kept.size > KEPT_FILES || (kept.size > 1 && total > KEPT_CHARS)) {
        const [oldest, entry] = kept.entries().next().value;
        total -= entry.size;
        kept.delete(oldest);
      }
    }

    function keptAnswer(p) {
      const entry = kept.get(p);
      if (!entry) return null;
      if (Date.now() - entry.at > KEPT_MS) { kept.delete(p); return null; }
      return entry.answer;
    }

    function startPendingEdit(f) {
      if (!f || !f.wantEdit) return;
      f.wantEdit = false;
      const btn = part('head') && part('head').querySelector('[data-team-files-action="edit"]');
      if (btn && !btn.disabled) btn.click();
    }

    async function load(f) {
      const mine = ++live.token;
      const held = keptAnswer(f.path);
      if (held) { Object.assign(f, stateOf(held)); drawFile(); startPendingEdit(f); return; }
      f.state = 'loading';
      drawFile();
      let answer;
      try { answer = await call('projectFileRead', { team_id: teamId, project_id: projectId, path: f.path }); } catch (_error) { answer = null; }
      if (live.disposed || mine !== live.token || live.file !== f) return;
      Object.assign(f, stateOf(answer));
      if (f.state !== 'failed') keep(f.path, answer);
      drawFile();
      startPendingEdit(f);
    }

    function showFile(p, at = null, { edit: wantEdit = false } = {}) {
      if (live.disposed || !explorers.isPath(p)) return;
      if (editing() && live.file && live.file.path === p) return; // the file already being edited
      leaveThen(() => openFile(p, at, wantEdit));
    }

    function openFile(p, at = null, wantEdit = false) {
      if (live.disposed) return;
      const cited = Number.isSafeInteger(at) && at >= 1 ? at : null; // a line to show: as source, where line rows exist
      live.file = { path: p, state: 'loading', view: cited ? 'source' : 'rendered', answer: null, error: null, line: cited, wantEdit };
      explorer.select(p);
      if (mode === 'column' && live.view !== 'file') { live.view = 'file'; build(); }
      void load(live.file);
      const back = part('head') && part('head').querySelector(mode === 'column' ? '[data-team-files-action="back"]' : '[data-team-files-action="close"]');
      if (mode === 'column' && back) back.focus({ preventScroll: true });
    }

    function backToFiles() {
      leaveThen(() => {
        if (live.disposed) return;
        live.view = 'tree';
        live.token += 1;
        build();
        explorer.focusSelected();
      });
    }

    // ------------------------------------------------------------ writing (the edit module's hooks)

    // New text file: an empty file the editor opens on; nothing is read, and Save must find no file there.
    function showNewFile(p) {
      if (live.disposed || !edit) return;
      leaveThen(() => {
        if (live.disposed) return;
        live.token += 1;
        live.file = { path: p, state: 'text', view: 'source', answer: { ok: true, path: p, size: 0, text: '', truncated: false, binary: false }, error: null, isNew: true };
        if (mode === 'column' && live.view !== 'file') { live.view = 'file'; build(); }
        edit.beginNew(p);
        drawFile();
      });
    }
    // A write landed, or Reload after a conflict: the kept answer goes, the file and the list are read again.
    function afterSaved(p) {
      if (live.disposed) return;
      kept.delete(p);
      if (live.file && live.file.path === p) { if (live.file.isNew) explorer.select(p); live.file.isNew = false; void load(live.file); }
      void explorer.refresh();
    }
    // Cancel: the file again, or (for a file that was never saved) the list.
    function leaveEdit({ isNew }) {
      if (!isNew) { drawFile(); return; }
      if (mode === 'column') { backToFiles(); return; }
      live.file = null;
      live.token += 1;
      drawFile();
    }

    // ------------------------------------------------------------ actions

    function openPanel(opener) {
      panelOpen = openWorkspace({ doc, teamId, projectId, projectName, call, opener, owner: api, writes,
        seed: { explorer: explorer.snapshot(), kept: [...kept] }, path: live.file ? live.file.path : '' });
    }

    function copyFile() {
      if (live.file && live.file.state === 'text') void explorers.copyText(el, live.file.answer.text, jt('team.preview.copied', 'Copied'));
    }

    async function downloadFile(f = live.file) {
      if (saving || !f || (f.state !== 'text' && f.state !== 'image') || !f.answer) return { ok: false };
      saving = true;
      try { return await explorers.saveFileAnswer(el, f.path, f.answer); } finally { saving = false; }
    }

    async function downloadPath(p) {
      if (saving || live.disposed || !explorers.isPath(p)) return { ok: false };
      saving = true;
      try {
        const answer = keptAnswer(p) || await call('projectFileRead', { team_id: teamId, project_id: projectId, path: p }).catch(() => null);
        return live.disposed ? { ok: false } : await explorers.saveFileAnswer(el, p, answer);
      } finally { saving = false; }
    }

    function openImageViewer(opener) {
      const f = live.file;
      const viewer = viewerOf(win);
      if (!f || f.state !== 'image' || !f.answer || !viewer) return false;
      const { mime, data_base64: b64 } = f.answer.image;
      const isGif = String(mime || '').toLowerCase() === 'image/gif';
      const actions = { 'save-as': () => downloadFile(f), ...(isGif ? {} : { copy: () => copyImageBlob(mime, b64, win) }) };
      Promise.resolve(viewer.open({ items: [{ kind: 'source', src: 'data:' + mime + ';base64,' + b64, title: nameOf(f.path), caption: attachments.sizeText(f.answer.size), actions }], index: 0, contextNode: opener })).catch(() => false);
      return true;
    }

    function onContextMenu(event) {
      const f = live.file;
      const fig = !live.disposed && !editing() && f && f.state === 'image' && f.answer ? event.target?.closest?.('.team-fimg') : null;
      const menu = fig && el.contains(fig) ? menuApi() : null;
      if (!menu || typeof menu.show !== 'function') return;
      event.preventDefault();
      event.stopPropagation();
      const { mime, data_base64: b64 } = f.answer.image;
      const target = fig.querySelector('button') || fig;
      const copyItem = String(mime || '').toLowerCase() === 'image/gif' ? [] : [{ label: jt('team.files.copyImage', 'Copy'),
        action: () => { void copyImageBlob(mime, b64, win).then((r) => explorers.say(el, r.ok ? jt('imageViewer.copied', 'Image copied') : jt('shell.runtime.artifactCopyFailed', 'Could not copy the image.'))); } }];
      menu.show({ anchorX: event.clientX, anchorY: event.clientY, rootEl: el, restoreFocusTo: target, ariaLabel: nameOf(f.path), items: [
        { label: jt('team.files.viewImage', 'View image'), disabled: !viewerOf(win), action: () => { openImageViewer(target); } },
        ...copyItem,
        { label: jt('team.preview.download', 'Download'), action: () => { void downloadFile(f); } },
      ] });
    }

    function onKeydown(event) {
      if (!findHandle || editing() || event.target?.closest?.('.panel-code-find, input, textarea')) return;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && String(event.key || '').toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        findHandle.open();
      }
    }

    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-team-files-action]') : null;
      if (!target || target.disabled || !el.contains(target)) return;
      switch (target.dataset.teamFilesAction) {
        case 'close': leaveThen(onClose); return;
        case 'back': backToFiles(); return;
        case 'workspace': openPanel(target); return;
        case 'refresh': refresh(); return;
        case 'copy': copyFile(); return;
        case 'download': void downloadFile(); return;
        case 'view-image': openImageViewer(target); return;
        case 'retry': if (live.file) void load(live.file); return;
        default:
      }
    }
    // A turn ended or a file tool wrote: the kept answers go and the tree is read again (the Refresh button does the same).
    function refresh() {
      if (live.disposed) return;
      kept.clear();
      void explorer.refresh();
      if (live.file && live.file.state !== 'loading' && !editing()) void load(live.file);
    }
    function onFiles(event) {
      const d = event.detail;
      if (d && d.teamId === teamId && d.projectId === projectId && !el.closest('[hidden]')) refresh(); // hidden: its column reads again when it shows it
    }
    function onView(event) {
      if (!live.file || !event.detail || event.detail.id !== segmentId) return;
      live.file.view = event.detail.value === 'source' ? 'source' : 'rendered';
      drawFile(true);
    }
    el.addEventListener('click', onClick);
    el.addEventListener('contextmenu', onContextMenu);
    el.addEventListener('keydown', onKeydown);
    el.addEventListener('inv-segmented-change', onView);
    doc.addEventListener('team:files-changed', onFiles);

    const api = {
      refresh,
      /** Shows `p` (a relative path), or the tree when `p` is empty. */
      show(p, at = null) { if (p) showFile(p, at); else if (mode === 'column' && live.view !== 'tree' && !(edit && edit.dirty())) backToFiles(); }, // a tab pick never drops an edit
      /** `leave({ then })`: lets go of an edit in progress. True when it did at once (`then` ran); false when it asked "Discard your changes to {file}?"
       *  (`then` runs only on Discard) or a save is running. The conversation calls it before it changes tab away from Files. */
      leave({ then = () => {} } = {}) {
        const was = editing() ? live.file : null;
        return leaveThen(() => { if (was) leaveEdit({ isNew: Boolean(was.isNew) }); then(); }); // the file (or the list) is shown again, not a stale editor
      },
      /** The team's online state or the member's role may have changed: the open editor redraws its offline line and Save in place. */
      update() { if (edit && !live.disposed) edit.update(); },
      isPanelOpen: () => panelOpen && current !== null && current.owner === api,
      dispose() {
        if (live.disposed) return;
        live.disposed = true;
        live.token += 1;
        detachCode();
        if (codeActions) codeActions.dispose();
        if (codeFind) codeFind.dispose();
        explorer.dispose();
        if (edit) edit.dispose();
        el.removeEventListener('click', onClick);
        el.removeEventListener('contextmenu', onContextMenu);
        el.removeEventListener('keydown', onKeydown);
        el.removeEventListener('inv-segmented-change', onView);
        doc.removeEventListener('team:files-changed', onFiles);
        if (current && current.owner === api) closeWorkspace();
        el.replaceChildren();
      },
    };
    build();
    if (path) showFile(path, line);
    return api;
  }

  // ------------------------------------------------------------ the workspace panel

  const drawerOf = new WeakMap(); // document -> the inventory drawer the panel opens in (one per document)
  let current = null; // { owner, pane, drawer }

  function closeWorkspace() { if (current) current.drawer.close(); }
  function drawerFor(doc) {
    const module = drawers();
    if (!doc || !module || typeof module.createDrawer !== 'function') return null;
    if (!drawerOf.has(doc)) {
      drawerOf.set(doc, module.createDrawer({ documentRef: doc, id: PANEL_ID, onClose: () => { const was = current; current = null; if (was && was.pane) was.pane.dispose(); } }));
    }
    return drawerOf.get(doc);
  }

  // The drawer opened on the panel's frame: its `.team-fpanel` element, or null (the drawer closed again).
  function openedPanel(drawer, doc, projectName, opener) {
    const title = jt('team.projectFiles.panelTitle', 'Files in {project}', { project: projectName || jt('team.projects.unnamed', 'A project') });
    if (!drawer.open({ title, bodyHtml: '<div class="team-fpanel" data-team-files-panel="true"></div>', restoreFocusTo: opener || doc.activeElement })) return null;
    const host = doc.getElementById(PANEL_ID);
    const el = host ? host.querySelector('.team-fpanel') : null;
    if (!el) drawer.close();
    return el;
  }

  function openWorkspace(options) {
    const { doc, path, owner } = options;
    const drawer = drawerFor(doc);
    const el = drawer ? openedPanel(drawer, doc, options.projectName, options.opener) : null;
    if (!el) return false;
    const mine = { owner: owner || null, drawer, pane: null };
    current = mine;
    mine.pane = createPane({ el, teamId: options.teamId, projectId: options.projectId, projectName: options.projectName || '', call: options.call, mode: 'panel',
      path: path || '', seed: options.seed || null, writes: options.writes || null, onClose: () => { if (current === mine) drawer.close(); } });
    const start = path ? el.querySelector('[data-team-files-part="body"]') : el.querySelector('.team-ftree__row[tabindex="0"]');
    if (start) start.focus({ preventScroll: true });
    return true;
  }

  return { createPane, openWorkspace, closeWorkspace, stateOf, PANEL_ID };
});
