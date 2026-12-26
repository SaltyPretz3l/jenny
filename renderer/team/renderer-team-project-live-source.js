/* Team tab: the Live tab, what it shows and its bytes (row 271).
 * No DOM. Owns which file is followed (the newest change, a push, the fallback when there is none), the version an approval
 * would write, the raw reads of one read cycle, and the content each kind of file is drawn from. Paths and bytes come from
 * other people: a path that leaves the project is never requested. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../features/renderer-ide-preview-assets'));
    return;
  }
  root.rendererTeamProjectLiveSource = factory(root.rendererIdePreviewAssets);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (assets) {
  'use strict';

  const KINDS = Object.freeze({ html: 'page', htm: 'page', png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', avif: 'image', bmp: 'image', ico: 'image',
    glb: 'model', gltf: 'model', obj: 'model', stl: 'model' });
  const UNSUPPORTED = Object.freeze(['blend', 'fbx', 'usdz', '3mf']);
  const TEXT_DRAWABLE = Object.freeze(['html', 'htm', 'svg', 'gltf', 'obj']);
  const MIME = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp',
    ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject' });
  // What a `.gltf` may name beside it.
  const BESIDE_EXT = Object.freeze(['bin', 'glbin', 'glbuf', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ktx2']);
  const WRITERS = new Set(['write_file', 'edit_file']);
  const PERSON = new Set(['revert', 'inline_edit', 'upload']); // a member's own change; any other is Jenny's
  const MENU_MAX = 60;
  const MODEL_FILES_MAX = 60; // the files one model may use, as a page's
  const str = (v) => (typeof v === 'string' ? v : '');

  // ------------------------------------------------------------ paths and kinds

  const normalizePath = (path) => str(path).replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  const samePath = (a, b) => normalizePath(a).toLowerCase() === normalizePath(b).toLowerCase();
  const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
  const folderOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
  function extOf(path) {
    const name = baseName(str(path));
    const dot = name.lastIndexOf('.');
    return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
  }
  const kindOf = (path) => (Object.hasOwn(KINDS, extOf(path)) ? KINDS[extOf(path)] : '');
  const unsupportedExt = (path) => (UNSUPPORTED.includes(extOf(path)) ? extOf(path) : '');
  const inside = (path) => Boolean(path) && !path.startsWith('/') && !path.includes(':') && !path.split('/').includes('..');
  const has = (list, path) => list.some((other) => samePath(other, path));

  // ------------------------------------------------------------ what is followed

  const liveRow = (row) => Boolean(row) && typeof row.path === 'string' && !row.reverted;

  /** The newest (the list is newest first) drawable change that was not reverted. */
  function pickNewest(changes, exclude = []) {
    return (changes || []).find((row) => liveRow(row) && kindOf(row.path) && !has(exclude, row.path)) || null;
  }

  /** With no change to follow: the top folder's index.html, else its first page, model or picture. */
  function pickFallback(entries, exclude = []) {
    const paths = (entries || []).filter((e) => e && e.kind === 'file' && kindOf(e.path) && !has(exclude, e.path)).map((e) => e.path);
    const of = (kind) => paths.find((path) => kindOf(path) === kind);
    return paths.find((path) => path.toLowerCase() === 'index.html') || of('page') || of('model') || of('image') || '';
  }

  /** The file menu's paths: newest changed first, then the rest of the top folder, at most 60. */
  function menuPaths(changes, entries) {
    const out = [];
    const add = (path) => { if (out.length < MENU_MAX && kindOf(path) && !has(out, path)) out.push(path); };
    for (const row of changes || []) if (liveRow(row)) add(row.path);
    for (const entry of entries || []) if (entry && entry.kind === 'file') add(entry.path);
    return out;
  }

  /** What a push's `paths` (newest last) does to the view: 'switch' to a newer drawable file, 'reread' the one shown, or 'none'. */
  function pushAction(paths, { shown, deps, pinned }) {
    const list = (paths || []).map(normalizePath).filter(Boolean);
    const used = (path) => Boolean(shown) && (samePath(path, shown) || has(deps || [], path));
    if (pinned) return list.some(used) ? { action: 'reread', path: shown } : { action: 'none' };
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (used(list[i])) return { action: 'reread', path: shown };
      if (kindOf(list[i])) return { action: 'switch', path: list[i] };
    }
    return { action: 'none' };
  }

  /** The member or "Jenny" a changes row names, or ''. */
  function authorOf(row, nameOf, jenny) {
    if (!row || !row.source) return '';
    return PERSON.has(row.source) ? str(nameOf ? nameOf(row.prompter_member_id) : '') : jenny;
  }

  // ------------------------------------------------------------ the version an approval would write

  function fieldsOf(approval) {
    const exact = approval && approval.exact_approval;
    if (!exact || !Array.isArray(exact.fields)) return null;
    return Object.fromEntries(exact.fields.filter((f) => f && typeof f.text === 'string').map((f) => [f.name, f.text]));
  }

  function targetOf(approval) {
    const fields = WRITERS.has(approval && approval.tool_name) ? fieldsOf(approval) : null;
    return fields ? normalizePath(fields.file_path || fields.path) : '';
  }

  /** The pending write or edit the view can offer: of the shown file, else of a file it uses, else (following) of a drawable text file. */
  function pickApproval(approvals, { shown, deps, following }) {
    const rows = (approvals || []).map((approval) => ({ approval, path: targetOf(approval) })).filter((row) => inside(row.path));
    const found = rows.find((row) => shown && samePath(row.path, shown)) || rows.find((row) => has(deps || [], row.path))
      || (following ? rows.find((row) => TEXT_DRAWABLE.includes(extOf(row.path))) : null);
    return found ? found.approval : null;
  }

  function editsOf(fields) {
    if (fields.edits === undefined) return [{ old_string: fields.old_string, new_string: fields.new_string, replace_all: fields.replace_all }];
    try { const list = JSON.parse(fields.edits); return Array.isArray(list) && list.length ? list : null; } catch (_error) { return null; }
  }

  // Null unless the old text is found exactly once, or anywhere with `replace_all`. Split and join: `$` in the new text is text.
  function applyEdit(text, edit) {
    if (!edit || typeof edit.old_string !== 'string' || !edit.old_string || typeof edit.new_string !== 'string') return null;
    const parts = text.split(edit.old_string);
    const all = edit.replace_all === true || edit.replace_all === 'true';
    return parts.length === 2 || (all && parts.length > 2) ? parts.join(edit.new_string) : null;
  }

  /** The text the file would hold if the approval were allowed, or null when it cannot be known. `current`: its text now, null for none. */
  function proposedText(approval, current) {
    const exact = approval && approval.exact_approval;
    const fields = fieldsOf(approval);
    if (!fields || exact.too_large || exact.sensitive) return null;
    if (approval.tool_name === 'write_file') return fields.content ?? fields.file_content ?? null;
    const edits = approval.tool_name === 'edit_file' && typeof current === 'string' ? editsOf(fields) : null;
    return edits ? edits.reduce((text, edit) => (text === null ? null : applyEdit(text, edit)), current) : null;
  }

  /** Changes when the pending writes do. */
  const approvalsKey = (approvals) => (approvals || []).filter((a) => a && WRITERS.has(a.tool_name))
    .map((a) => a.approval_id + ':' + ((a.exact_approval && a.exact_approval.sha256) || '')).join('|');

  // ------------------------------------------------------------ bytes

  function fromBase64(data) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  function toBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }
  const textOf = (bytes) => new TextDecoder('utf-8').decode(bytes);
  const dataUrlOf = (path, got) => 'data:' + (MIME[extOf(path)] || 'application/octet-stream') + ';base64,' + (got.base64 || toBase64(got.bytes));

  const CACHE_MS = 60_000;
  const CACHE_MAX = 80; // past the 60 files a page may use
  const CACHE_CHARS = 64 * 1024 * 1024; // of base64, over every file held
  const READS_AT_ONCE = 4;
  const pathKey = (path) => normalizePath(path).toLowerCase();

  /** The files read lately, so a page with many linked files does not ask for them all at each change. A push drops what it
   * names; the age bound covers a change nobody announced (a linked folder edited outside Jenny). Failures are not kept. */
  function createCache(now = () => Date.now()) {
    const held = new Map(); // key -> { at, read (a promise), size }
    const queue = [];
    let running = 0;
    // A page may name hundreds of files: they are asked for a few at a time.
    const limited = (fetch) => new Promise((resolve, reject) => {
      queue.push(() => fetch().then(resolve, reject).finally(() => { running -= 1; next(); }));
      next();
    });
    function next() {
      while (running < READS_AT_ONCE && queue.length) { running += 1; void queue.shift()(); }
    }
    // The oldest go first; the one just read stays.
    function trim(newest) {
      let size = 0;
      for (const entry of held.values()) size += entry.size;
      for (const [key, entry] of held) {
        if (size <= CACHE_CHARS && held.size <= CACHE_MAX) return;
        if (entry === newest) continue;
        held.delete(key);
        size -= entry.size;
      }
    }
    return {
      take(path, fetch) {
        const at = pathKey(path);
        const kept = held.get(at);
        if (kept && now() - kept.at < CACHE_MS) return kept.read;
        const entry = { at: now(), read: limited(fetch), size: 0 };
        held.delete(at);
        held.set(at, entry);
        void entry.read.then((got) => {
          if (held.get(at) !== entry) return;
          if (got.ok) { entry.size = got.base64.length; trim(entry); } else held.delete(at);
        });
        return entry.read;
      },
      drop(paths) { for (const path of paths) held.delete(pathKey(path)); },
      clear() { held.clear(); },
    };
  }

  /** One cycle's raw reads: each path is asked for once. `replace` puts an approval's version in a file's place. */
  function createReader({ call, teamId, projectId, cache = createCache() }) {
    const reads = new Map();
    const key = pathKey;
    async function fetch(path) {
      if (!inside(path)) return { ok: false, reason: 'unavailable' };
      let answer;
      try { answer = await call('projectFileRead', { team_id: teamId, project_id: projectId, path, raw: true }); } catch (_error) { answer = null; }
      if (answer && answer.ok === true && answer.too_large === true) return { ok: false, reason: 'too_large' };
      if (answer && answer.ok === true && answer.raw) return { ok: true, sha: answer.raw.sha256, base64: answer.raw.data_base64, bytes: fromBase64(answer.raw.data_base64) };
      const error = (answer && answer.error) || { reason: '' };
      return { ok: false, reason: error.reason === 'team_not_found' ? 'not_found' : 'error', error };
    }
    return {
      read(path) {
        const at = key(path);
        if (!reads.has(at)) reads.set(at, cache.take(path, () => fetch(normalizePath(path))));
        return reads.get(at);
      },
      asked: (path) => reads.has(key(path)),
      replace(path, text, sha) { reads.set(key(path), Promise.resolve({ ok: true, sha, bytes: new TextEncoder().encode(text) })); },
    };
  }

  /** The version an approval offers: { id, path, text (null when it cannot be shown), sha }. Null with no approval. */
  async function proposalFor(approval, reader) {
    if (!approval) return null;
    const path = targetOf(approval);
    const now = await reader.read(path);
    const known = now.ok || now.reason === 'not_found'; // a file that cannot be read has no version to offer
    const text = known ? proposedText(approval, now.ok ? textOf(now.bytes) : null) : null;
    return { id: approval.approval_id, path, text, sha: 'allowed:' + approval.approval_id + ':' + ((approval.exact_approval && approval.exact_approval.sha256) || '') };
  }

  // ------------------------------------------------------------ the file to follow

  async function ask(call, method, payload) {
    try { return (await call(method, payload)) || { ok: false }; } catch (_error) { return { ok: false }; }
  }

  /** The project's changes, newest first, or null when they could not be read. */
  async function readChanges({ call, teamId, projectId }) {
    const answer = await ask(call, 'projectChangesList', { team_id: teamId, project_id: projectId, scope: 'project' });
    return answer.ok === true && Array.isArray(answer.changes) ? answer.changes : null;
  }

  /** The top folder's first page: { entries } or { entries: null, error }. */
  async function readEntries({ call, teamId, projectId }) {
    const answer = await ask(call, 'projectFiles', { team_id: teamId, project_id: projectId });
    return answer.ok === true && Array.isArray(answer.entries) ? { entries: answer.entries } : { entries: null, error: answer.error || { reason: '' } };
  }

  /** -> { path ('' for nothing to show), changes, error? } */
  async function choose(host, exclude) {
    const changes = await readChanges(host);
    const row = pickNewest(changes, exclude);
    if (row) return { path: normalizePath(row.path), changes };
    const files = await readEntries(host);
    return files.entries ? { path: pickFallback(files.entries, exclude), changes } : { path: '', changes, error: files.error };
  }

  // ------------------------------------------------------------ what is drawn

  // The signature of one version: the file's hash and each used file's ('x' for one that could not be read). A file the
  // page names but was never asked for (past the most a page may use) is not drawn, so it does not count.
  async function signature(reader, path, sha, deps) {
    const used = await Promise.all([...deps].filter(reader.asked).sort().map(async (dep) => { const got = await reader.read(dep); return dep + '=' + (got.ok ? got.sha : 'x'); }));
    return [path, sha, ...used].join('|');
  }

  async function preparePage({ reader, path, main, DOMParser }) {
    const read = async (dep, make) => {
      const got = await reader.read(dep);
      if (got.ok) return make(got);
      return { ok: false, reason: got.reason === 'error' ? 'unavailable' : got.reason };
    };
    const result = await assets.inlineLinkedAssets({
      html: textOf(main.bytes), path, DOMParser,
      readText: (dep, maxBytes) => read(dep, (got) => {
        if (got.bytes.length > maxBytes) return { ok: false, reason: 'too_large' };
        const text = textOf(got.bytes);
        return text.includes('\0') ? { ok: false, reason: 'binary' } : { ok: true, text };
      }),
      readDataUrl: (dep) => read(dep, (got) => ({ ok: true, dataUrl: dataUrlOf(dep, got), bytes: got.bytes.length })),
    });
    const deps = result.dependencies;
    return { html: result.html, deps, notLoaded: result.notLoaded.map((item) => item.ref), sig: await signature(reader, path, main.sha, deps) };
  }

  // A model's used files are only known once the viewer has asked for them: the signature takes the ones it asked for
  // last time (`known`), and `drawn()` takes what it asked for now.
  async function prepareModel({ reader, path, main, known }) {
    const deps = new Set(known);
    for (const dep of deps) void reader.read(dep);
    const missing = new Set();
    // `ref` is decoded already; the resolver decodes what it is given.
    const resolve = async (ref) => {
      const target = assets.resolveReference(String(ref).split('/').map(encodeURIComponent).join('/'), path, BESIDE_EXT);
      const used = target.type === 'path' && (deps.has(target.path) || deps.size < MODEL_FILES_MAX);
      if (used) deps.add(target.path);
      const got = used ? await reader.read(target.path) : { ok: false };
      if (!got.ok) missing.add(ref);
      return got.ok ? got.bytes : null;
    };
    const content = { format: extOf(path), bytes: main.bytes, resolve, deps: [...deps], notLoaded: [], sig: await signature(reader, path, main.sha, deps) };
    content.drawn = async () => { content.deps = [...deps]; content.notLoaded = [...missing]; content.sig = await signature(reader, path, main.sha, deps); };
    return content;
  }

  async function prepareImage({ path, main }) {
    return { dataUrl: dataUrlOf(path, main), deps: [], notLoaded: [], sig: path + '|' + main.sha };
  }

  const PREPARE = { page: preparePage, image: prepareImage, model: prepareModel };

  /** -> { ok: true, kind, path, name, sig, deps, notLoaded, html | dataUrl | format + bytes + resolve } or { ok: false, reason, error? } */
  async function prepare({ reader, path, known = [], DOMParser }) {
    const kind = kindOf(path);
    if (!kind) return { ok: false, reason: 'unsupported' };
    const main = await reader.read(path);
    if (!main.ok) return main;
    const content = await PREPARE[kind]({ reader, path, main, known, DOMParser });
    return Object.assign(content, { ok: true, kind, path, name: baseName(path) });
  }

  return { kindOf, unsupportedExt, extOf, normalizePath, samePath, baseName, folderOf, pickNewest, pickFallback, menuPaths, pushAction, authorOf,
    targetOf, pickApproval, proposedText, proposalFor, approvalsKey, createCache, createReader, readChanges, readEntries, choose, prepare };
});
