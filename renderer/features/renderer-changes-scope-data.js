/* renderer/features/renderer-changes-scope-data.js
 * Data helpers of the Changes side panel's git pages (Working tree and Whole
 * branch). Both pages read the same listing shape, so each keeps one "slice"
 * (listing, expanded files, loaded diffs) and a switch between them repaints from
 * what is already loaded, never mixing one scope's diff into another's file.
 *
 * Pure of DOM and timers. renderer-changes-working-tree.js owns rendering and events.
 * Read-only: only listChanges, getChangeDiff and getFileRange are ever called, with `scope: 'branch'`
 * on the Whole branch reads and no `scope` on the Working tree reads (getFileRange always names it).
 *
 * Row 206 (C29): unmodified lines a person opened are kept per file on the slice, apart from
 * the hunks, so Copy diff and getFileHunks never see them and a redraw puts them back.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChangesScopeData = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_FILES = 500;
  const MAX_PATH_LENGTH = 1024;
  const CHANGE_KINDS = new Set(['modified', 'added', 'deleted', 'renamed', 'copied', 'untracked', 'conflicted', 'type_changed']);
  // The scopes that read git (the third, "this_chat", is the host's ledger view).
  const LISTED_SCOPES = Object.freeze(['working_tree', 'branch']);
  // One getFileRange call reads at most this many lines (the service holds the same cap).
  const MAX_RANGE_LINES = 400;
  const FINGERPRINT = /^[0-9a-f]{64}$/i;

  function toCount(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  function sanitizeFiles(rawFiles) {
    const files = [];
    const seen = new Set();
    for (const raw of Array.isArray(rawFiles) ? rawFiles : []) {
      const path = raw && typeof raw.path === 'string' ? raw.path : '';
      if (!path || path.length > MAX_PATH_LENGTH || seen.has(path)) continue;
      seen.add(path);
      files.push({
        path,
        change: CHANGE_KINDS.has(raw.change) ? raw.change : 'modified',
        binary: raw.binary === true,
        additions: toCount(raw.additions),
        deletions: toCount(raw.deletions),
      });
      if (files.length >= MAX_FILES) break;
    }
    return files;
  }

  function normalizeScope(value) {
    return value === 'this_chat' || value === 'branch' ? value : 'working_tree';
  }

  // Working tree reads omit `scope`; Whole branch reads name it.
  function listRequest(sessionId, scope) {
    const request = { schema_version: 1, session_id: sessionId };
    if (scope === 'branch') request.scope = 'branch';
    return request;
  }

  function diffRequest(sessionId, path, scope) {
    return { ...listRequest(sessionId, scope), path };
  }

  function createSlice(scope) {
    return {
      scope,
      status: 'checking',
      data: null,
      files: [],
      expanded: new Set(),
      diffs: new Map(), // path -> { state, sig, hunks, truncated, pending }
      loading: false,
      loadAgain: false,
      loadedOnce: false,
      token: 0,
      chatPaths: null, // Working tree only: Set of the paths this chat changed, or null when unknown
      chatAsked: false, // the helpers were asked for this listing: a redraw does not ask again, whatever they said
      opened: new Map(), // path -> { fingerprint, ranges: [{ start, lines }], states: Map(key -> 'busy' | 'file_changed' | 'failed') }
    };
  }

  function setUnavailable(slice, status) {
    slice.status = status;
    slice.data = null;
    slice.files = [];
  }

  // Folds one listChanges response into a slice. Returns the status.
  function applyListing(slice, response) {
    if (!response || response.ok !== true) { setUnavailable(slice, 'unavailable'); return slice.status; }
    if (response.state === 'not_applicable') { setUnavailable(slice, 'not_applicable'); return slice.status; }
    if (response.state !== 'available' || !response.data || typeof response.data !== 'object') {
      setUnavailable(slice, 'unavailable');
      return slice.status;
    }
    const nextData = response.data;
    const firstLoad = slice.status === 'checking' || !slice.data;
    const workspaceChanged = slice.data && nextData.workspace_id !== slice.data.workspace_id;
    slice.data = nextData;
    slice.files = sanitizeFiles(nextData.files);
    slice.status = slice.files.length ? 'ready' : 'empty';
    const present = new Set(slice.files.map((file) => file.path));
    if (firstLoad || workspaceChanged) {
      slice.expanded = new Set(slice.files.length ? [slice.files[0].path] : []);
      slice.diffs = new Map();
      slice.opened = new Map();
    } else {
      slice.expanded = new Set(Array.from(slice.expanded).filter((path) => present.has(path)));
      for (const path of Array.from(slice.diffs.keys())) if (!present.has(path)) slice.diffs.delete(path);
      for (const path of Array.from(slice.opened.keys())) if (!present.has(path)) slice.opened.delete(path);
    }
    return slice.status;
  }

  // How many listed files the chat did not change; null when the chat's own list is unknown (never a guess).
  function countNotFromChat(files, chatPaths) {
    if (!(chatPaths instanceof Set) || !Array.isArray(files)) return null;
    return files.filter((file) => !chatPaths.has(file.path)).length;
  }

  const MAX_HELPER_ROWS = 64; // listHelpers' own limit: a full list may have left a merged helper out

  // The chat's own paths plus what its helpers wrote in the project (merges, the folder itself, helpers deleted since); null when any part of that is not known.
  function withMergedPaths(own, answer) {
    // 'disabled' is a host without helpers, so no merge happened there.
    if (answer?.ok !== true) return answer?.reason === 'disabled' ? own : null;
    const rows = Array.isArray(answer.helpers) ? answer.helpers : [];
    if (rows.length >= MAX_HELPER_ROWS || answer.deletedPathsCut) return null;
    const all = new Set([...own, ...(Array.isArray(answer.deletedPaths) ? answer.deletedPaths : [])]);
    for (const row of rows) {
      if (row.editsUnknown) return null;
      if (row.write?.outcome !== 'merged' && !(row.write?.kind === 'shared' && row.write.confirmed)) continue;
      if (!Array.isArray(row.write.paths) || row.write.pathsCut) return null;
      for (const path of row.write.paths) all.add(path);
    }
    return all;
  }

  // Sets slice.chatPaths from the chat's own list (`own`, not a Set while unknown). The helpers are asked once per
  // listing or chat change, so a merge made since is never missed; only the newest ask lands.
  function takeChatPaths(slice, own, sessionId, api, redraw) {
    const run = slice.chatRun = (slice.chatRun || 0) + 1;
    slice.chatAsked = own instanceof Set;
    if (!slice.chatAsked) return;
    if (typeof api?.listHelpers !== 'function') { slice.chatPaths = own; return; }
    Promise.resolve().then(() => api.listHelpers({ sessionId })).catch(() => null).then((answer) => {
      if (run !== slice.chatRun) return;
      slice.chatPaths = withMergedPaths(own, answer);
      redraw();
    });
  }

  function visibleFiles(slice, filter) {
    const needle = String(filter || '').trim().toLowerCase();
    return needle ? slice.files.filter((file) => file.path.toLowerCase().includes(needle)) : slice.files;
  }

  /**
   * The render model of the page (renderer-changes-working-tree-render.js reads it) from the slice it shows.
   * `page` = { scope, filter, filterOpen, openMenu, branchAvailable, review (Working tree only, else null) }.
   */
  function pageModel(slice, page) {
    const { scope, review, thisChat } = page;
    const data = slice.data;
    const visible = visibleFiles(slice, page.filter);
    const tc = scope === 'this_chat' && thisChat && typeof thisChat === 'object' ? thisChat : null;
    return {
      scope,
      status: tc ? (tc.fileCount > 0 ? 'ready' : 'empty') : slice.status,
      branch: data && typeof data.branch === 'string' ? data.branch : '',
      branchAvailable: page.branchAvailable,
      baseRef: scope === 'branch' && data && typeof data.base_ref === 'string' ? data.base_ref : '',
      commitCount: scope === 'branch' && data ? toCount(data.commit_count) : null,
      notFromChat: scope === 'working_tree' ? countNotFromChat(slice.files, slice.chatPaths) : null,
      fileCount: tc ? toCount(tc.fileCount) || 0 : (data && Number.isSafeInteger(data.file_count) ? data.file_count : slice.files.length),
      additions: tc ? (tc.additions > 0 || tc.deletions > 0 ? tc.additions : null) : (data ? toCount(data.additions) : null),
      deletions: tc ? (tc.additions > 0 || tc.deletions > 0 ? tc.deletions : null) : (data ? toCount(data.deletions) : null),
      truncated: data ? data.truncated === true : false,
      filterOpen: tc ? tc.filterOpen === true : page.filterOpen,
      filter: page.filter,
      openMenu: page.openMenu,
      allExpanded: tc ? tc.allExpanded === true : (visible.length > 0 && visible.every((file) => slice.expanded.has(file.path))),
      files: visible.map((file) => ({
        ...file, expanded: slice.expanded.has(file.path), diff: slice.diffs.get(file.path) || null, gaps: gapsFor(slice, file.path),
        reviewFindings: review ? review.byPath.get(file.path) || null : null,
      })),
      review: review ? { sessionId: review.sessionId, toolCallId: review.toolCallId, focusIndex: review.focusIndex } : null,
    };
  }

  const fileSig = (file) => `${file.change}:${file.additions}:${file.deletions}:${file.binary ? 1 : 0}`;

  // The old and new line counts and the new file's fingerprint of a getChangeDiff answer: all three, or all null.
  function diffFacts(response) {
    const oldLineCount = toCount(response && response.old_line_count);
    const newLineCount = toCount(response && response.new_line_count);
    const fingerprint = response && typeof response.fingerprint === 'string' && FINGERPRINT.test(response.fingerprint) ? response.fingerprint : null;
    return oldLineCount !== null && newLineCount !== null && fingerprint
      ? { oldLineCount, newLineCount, fingerprint }
      : { oldLineCount: null, newLineCount: null, fingerprint: null };
  }

  // What the diff body needs to draw a file's unmodified lines (its `gaps` option), or null without a loaded diff.
  function gapsFor(slice, path) {
    const diff = slice.diffs.get(path);
    if (!diff || diff.state !== 'ready') return null;
    const open = diff.fingerprint ? slice.opened.get(path) : null;
    return {
      oldLineCount: diff.fingerprint ? diff.oldLineCount : null,
      newLineCount: diff.fingerprint ? diff.newLineCount : null,
      opened: open ? open.ranges : [],
      states: open ? Object.fromEntries(open.states) : {},
    };
  }

  // A gap button's run of closed lines ("from-to", new side) and whether it sits below the last change.
  function parseGap(key, tail) {
    const match = /^(\d{1,9})-(\d{1,9})$/.exec(String(key || ''));
    const from = match ? Number(match[1]) : 0;
    const to = match ? Number(match[2]) : 0;
    return from >= 1 && to >= from ? { from, to, tail: tail === true } : null;
  }

  // The lines one click asks for: the whole run up to 400; past that the 400 nearest the change below it,
  // or the first 400 of the run below the last change.
  function rangeFor(gap) {
    const count = Math.min(MAX_RANGE_LINES, gap.to - gap.from + 1);
    return { start: gap.tail ? gap.from : gap.to - count + 1, count };
  }

  // Opened ranges stay sorted and merged, so a line is held once however it was opened.
  function addRange(ranges, start, lines) {
    const out = [];
    for (const range of [...ranges, { start, lines }].sort((a, b) => a.start - b.start)) {
      const last = out[out.length - 1];
      const end = last ? last.start + last.lines.length : 0;
      if (last && range.start <= end) {
        if (range.start + range.lines.length > end) last.lines = last.lines.concat(range.lines.slice(end - range.start));
      } else {
        out.push({ start: range.start, lines: range.lines.slice() });
      }
    }
    return out;
  }

  /**
   * Opens a gap's lines with getFileRange: one request per click, none while that gap is in flight. A short answer
   * shows what came back and leaves the rest a button; `file_changed` and any other refusal mark the gap instead.
   */
  function createRangeLoader({ getBridge, log, isLive, onSettled }) {
    async function open(slice, sessionId, path, gap) {
      const diff = slice.diffs.get(path);
      if (!gap || !diff || diff.state !== 'ready' || !diff.fingerprint) return false;
      const key = `${gap.from}-${gap.to}`;
      let entry = slice.opened.get(path);
      if (!entry || entry.fingerprint !== diff.fingerprint) {
        entry = { fingerprint: diff.fingerprint, ranges: [], states: new Map() };
        slice.opened.set(path, entry);
      }
      if (entry.states.get(key) === 'busy') return false;
      const { start, count } = rangeFor(gap);
      entry.states.set(key, 'busy');
      onSettled(slice);
      let response = null;
      try {
        const bridge = getBridge();
        response = bridge && typeof bridge.getFileRange === 'function'
          ? await bridge.getFileRange({ schema_version: 1, session_id: sessionId, path, scope: slice.scope, start_line: start, line_count: count, fingerprint: diff.fingerprint })
          : null;
      } catch (error) {
        log('WARN', 'changes_working_tree.range_failed', { message: String(error && error.message || error).slice(0, 200) });
      }
      // A new owner, a reloaded diff or a dropped file: the answer belongs to a page that is gone.
      if (!isLive(slice) || slice.opened.get(path) !== entry) return false;
      entry.states.delete(key);
      const lines = response && response.ok === true && response.start_line === start && Array.isArray(response.lines)
        && response.lines.every((line) => typeof line === 'string') ? response.lines.slice(0, count) : [];
      if (lines.length) entry.ranges = addRange(entry.ranges, start, lines);
      else entry.states.set(key, response && response.ok === false && response.reason === 'file_changed' ? 'file_changed' : 'failed');
      onSettled(slice);
      return lines.length > 0;
    }

    return { open };
  }

  /**
   * Lazy per-file diffs: one in flight per file, at most `maxParallel` at once across both scopes.
   * `isLive(slice)` says whether a slice is still the page's current one for its scope.
   */
  function createDiffLoader({ getBridge, parse, maxParallel, log, isLive, onSettled }) {
    let queue = [];
    let inFlight = 0;
    let stopped = false;

    function pump() {
      while (inFlight < maxParallel && queue.length && !stopped) {
        const job = queue.shift();
        inFlight += 1;
        fetchDiff(job).finally(() => { inFlight -= 1; pump(); });
      }
    }

    async function fetchDiff(job) {
      const bridge = getBridge();
      let entry;
      try {
        const response = bridge && typeof bridge.getChangeDiff === 'function'
          ? await bridge.getChangeDiff(diffRequest(job.sessionId, job.path, job.slice.scope))
          : null;
        if (!response || response.ok !== true) entry = { state: 'error', sig: job.sig };
        else if (response.binary === true) entry = { state: 'binary', sig: job.sig };
        else {
          const parsed = parse(typeof response.diff === 'string' ? response.diff : '');
          entry = { state: 'ready', sig: job.sig, hunks: parsed.hunks, truncated: parsed.truncated === true || response.truncated === true, ...diffFacts(response) };
          if (parsed.binary) entry = { state: 'binary', sig: job.sig };
        }
      } catch (error) {
        log('WARN', 'changes_working_tree.diff_failed', { message: String(error && error.message || error).slice(0, 200) });
        entry = { state: 'error', sig: job.sig };
      }
      // A reload for the same owner keeps the diff: only a new owner (a replaced slice), a newer request for
      // this file, or a listing that dropped it discards the result, else the row would stay on "Loading".
      if (stopped || !isLive(job.slice)) return;
      const current = job.slice.diffs.get(job.path);
      if (!current || current.pending !== job) return;
      job.slice.diffs.set(job.path, entry);
      // Lines opened against another version of the file are dropped with it.
      if (job.slice.opened.get(job.path)?.fingerprint !== entry.fingerprint) job.slice.opened.delete(job.path);
      onSettled(job.slice);
    }

    function ensure(slice, sessionId, path) {
      const file = slice.files.find((item) => item.path === path);
      if (!file) return;
      const signature = fileSig(file);
      const current = slice.diffs.get(path);
      if (current && current.sig === signature && (current.state === 'loading' || current.state === 'ready' || current.state === 'binary')) return;
      if (file.binary) { slice.diffs.set(path, { state: 'binary', sig: signature }); return; }
      const job = { path, sig: signature, sessionId, slice };
      slice.diffs.set(path, { state: 'loading', sig: signature, pending: job, hunks: current && current.hunks, truncated: false });
      queue.push(job);
      pump();
    }

    // Queued diffs never start: forget their loading entries so a return to the page requests them again.
    function dropQueued() {
      for (const job of queue) if (job.slice.diffs.get(job.path) && job.slice.diffs.get(job.path).pending === job) job.slice.diffs.delete(job.path);
      queue = [];
    }

    function stop() {
      stopped = true;
      dropQueued();
    }

    return { ensure, dropQueued, stop };
  }

  return {
    LISTED_SCOPES, MAX_FILES, MAX_RANGE_LINES, addRange, applyListing, countNotFromChat, createDiffLoader, createRangeLoader, createSlice,
    diffRequest, gapsFor, listRequest, normalizeScope, pageModel, parseGap, rangeFor, sanitizeFiles, takeChatPaths, toCount, visibleFiles,
  };
});
