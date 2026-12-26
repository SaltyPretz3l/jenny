/* Team tab: what a member set for one team's list on this PC (row 221, the list spec's C7): the list's width, the
 * right-hand column's width, whether the list is hidden, which sections are folded, which projects are open and which show their Resolved chats.
 *
 * One bounded, versioned record per team in this window's localStorage (`jenny.teamList.v1`), beside the last shown
 * channel (`jenny.teamShown.v1`, renderer-team-channels.js), which holds one value per team and no more:
 *
 *   { v: 1, teams: { <team id>: { width, side, hidden, folds: { channels, directs, projects, people }, projects: { <member id>|<project id>: open }, resolved: { <member id>|<project id>: open } } } }
 *
 * At most 64 teams (the one written longest ago goes first) and 128 project folds (and 128 Resolved folds) per team. Every read and write is
 * best effort: storage can be absent, blocked or full, and then the values hold for this run of the app only. A stored
 * record is never trusted: another version, a wrong shape or a value out of range reads as the default for that value.
 * Nothing here is sent anywhere, and nothing here is team data: it is this member's own view on this PC. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamListPrefs = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const KEY = 'jenny.teamList.v1';
  const VERSION = 1;
  const TEAMS_MAX = 64;
  const PROJECTS_MAX = 128;
  const KEY_MAX = 300;
  const WIDTH = Object.freeze({ min: 220, max: 420, base: 288 });
  const SIDE = Object.freeze({ min: 320, max: 640 });
  const SECTIONS = Object.freeze(['channels', 'directs', 'projects', 'at_work', 'gpus', 'people']);

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const clamp = (value, { min, max }) => Math.min(max, Math.max(min, Math.round(value)));
  const clampWidth = (value) => (Number.isFinite(value) ? clamp(value, WIDTH) : WIDTH.base);
  // 0: the right-hand column keeps the width its own rule gives it.
  const clampSide = (value) => (Number.isFinite(value) && value > 0 ? clamp(value, SIDE) : 0);

  function normalize(raw) {
    const from = isObject(raw) ? raw : {};
    const folds = isObject(from.folds) ? from.folds : {};
    const keep = (map) => (isObject(map) ? Object.keys(map).filter((key) => key.length <= KEY_MAX && typeof map[key] === 'boolean').slice(-PROJECTS_MAX).map((key) => [key, map[key]]) : []);
    return Object.freeze({
      width: clampWidth(from.width), side: clampSide(from.side), hidden: from.hidden === true,
      folds: Object.freeze(Object.fromEntries(SECTIONS.map((name) => [name, folds[name] === true]))),
      projects: Object.freeze(Object.fromEntries(keep(from.projects))),
      resolved: Object.freeze(Object.fromEntries(keep(from.resolved))),
    });
  }

  const held = new Map(); // team id -> the record, for this run of the app

  function stored() {
    try {
      const store = globalThis.window && globalThis.window.localStorage;
      if (!store) return null;
      const data = JSON.parse(store.getItem(KEY) || 'null');
      return { store, teams: isObject(data) && data.v === VERSION && isObject(data.teams) ? data.teams : {} };
    } catch (_error) { return null; }
  }

  /** One team's record: { width, side, hidden, folds, projects, resolved }, frozen. Defaults for anything not kept. */
  function read(teamId) {
    const id = String(teamId || '');
    if (!held.has(id)) {
      const kept = stored();
      held.set(id, normalize(kept && Object.hasOwn(kept.teams, id) ? kept.teams[id] : null));
    }
    return held.get(id);
  }

  /** Changes one team's record (`patch`: any of width, side, hidden, folds (merged by section), projects and resolved (the whole map))
   * and keeps it. Answers the new record. */
  function write(teamId, patch) {
    const id = String(teamId || '');
    const now = read(id);
    const change = isObject(patch) ? patch : {};
    const next = normalize({ ...now, ...change, folds: { ...now.folds, ...(isObject(change.folds) ? change.folds : {}) } });
    held.set(id, next);
    const kept = id ? stored() : null;
    if (!kept) return next;
    const teams = Object.entries(kept.teams).filter(([key]) => key !== id).slice(-(TEAMS_MAX - 1));
    teams.push([id, next]);
    try { kept.store.setItem(KEY, JSON.stringify({ v: VERSION, teams: Object.fromEntries(teams) })); } catch (_error) { /* blocked or full: held for this run */ }
    return next;
  }

  /** Whether a project is open in the list: true, false, or undefined when the member never folded or opened it. */
  function projectOpen(teamId, key) {
    const projects = read(teamId).projects;
    return Object.hasOwn(projects, key) ? projects[key] : undefined;
  }
  function setProjectOpen(teamId, key, open) {
    const projects = Object.entries(read(teamId).projects).filter(([name]) => name !== key);
    projects.push([String(key), open === true]);
    write(teamId, { projects: Object.fromEntries(projects) });
  }
  /** Whether a project shows its Resolved chats (row 223 Phase 7): shut until the member opens it. */
  function resolvedOpen(teamId, key) {
    const resolved = read(teamId).resolved;
    return Object.hasOwn(resolved, key) && resolved[key] === true;
  }
  // Only an open fold is kept: shut is the default, so shutting it again frees its place.
  function setResolvedOpen(teamId, key, open) {
    const resolved = Object.entries(read(teamId).resolved).filter(([name]) => name !== key);
    if (open === true) resolved.push([String(key), true]);
    write(teamId, { resolved: Object.fromEntries(resolved) });
  }
  /** Drops the folds (project and Resolved) under `prefix` (a member's) whose rest is not in `keep`; writes only when one went. */
  function pruneProjects(teamId, prefix, keep) {
    const wanted = new Set(keep);
    const record = read(teamId);
    const patch = {};
    for (const name of ['projects', 'resolved']) {
      const now = Object.entries(record[name]);
      const next = now.filter(([key]) => !key.startsWith(prefix) || wanted.has(key.slice(prefix.length)));
      if (next.length !== now.length) patch[name] = Object.fromEntries(next);
    }
    if (Object.keys(patch).length) write(teamId, patch);
  }

  /** For tests: forgets what this run holds, so the next read is from storage. */
  function reset() { held.clear(); }

  return { KEY, WIDTH, SIDE, SECTIONS, clampWidth, clampSide, read, write, projectOpen, setProjectOpen, resolvedOpen, setResolvedOpen, pruneProjects, reset };
});
