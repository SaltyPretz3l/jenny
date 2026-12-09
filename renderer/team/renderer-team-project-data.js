/* Team tab: the one read of a project's settings, brief and decisions (row 223 Phase 7, C8; TEAM_PROJECT_HUB_SPEC 4).
 *
 * The project page's sections (the milestone pulse, Review, Jenny's model, the brief and the decisions, Home's brief and
 * decisions) and "Save as decision"'s count all need the same three documents. A reader holds one cached answer per kind and
 * (team, project): `settings` (`projectSettingsGet`), `brief` (`projectBriefGet`) and `decisions` (`projectDecisionsList`).
 * Callers that ask while a read is out share that one read; later callers get the cached answer. A refused or failed read is
 * never cached, so the next caller asks again. The store's own pushes announce a change: `hear(change)` drops what it
 * outdates (`settings` with its rev: the settings; `brain` with its rev: the brief and the decisions), and a read that was out
 * when the cache was dropped is not kept and not joined, so the next reader asks the host afresh. A section that writes
 * drops its kind itself (`invalidate`) the moment the host has answered.
 *
 * The answers are shared objects: a reader copies what it keeps and never changes one.
 *
 * `BOUNDS` is the one table of the host's text bounds (server/team/collab-contract.js LIMITS) the forms count against.
 * They count code points, as the host does, never UTF-16 units: `points(text)`.
 *
 * `createReader({ call(method, payload), listen(fn) -> unsubscribe })` -> { read(kind, ids), invalidate(ids, kinds), hear(change),
 * dispose() }. `ids`: the payload sent ({ team_id, project_id }; "Save as decision" has no team id and sends { project_id }).
 * `listen` is the store's `subscribe`; the page passes none and calls `hear` from its own `update`. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamProjectData = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const METHODS = Object.freeze({ settings: 'projectSettingsGet', brief: 'projectBriefGet', decisions: 'projectDecisionsList' });
  const KINDS = Object.freeze(Object.keys(METHODS));
  const BOUNDS = Object.freeze({ BRIEF_MAX: 12000, TITLE_MAX: 120, BODY_MAX: 1000, DECISIONS_MAX: 30 });
  const NOT_READ = Object.freeze({ ok: false, error: Object.freeze({ code: '', reason: 'team_unavailable' }) });

  const points = (text) => Array.from(String(text == null ? '' : text)).length;

  function createReader({ call, listen } = {}) {
    const entries = new Map(); // `${kind}|${team}|${project}` -> { kind, team, project, answer, flight, epoch }
    let off = null;

    function entryOf(kind, ids) {
      const team = typeof ids.team_id === 'string' ? ids.team_id : '';
      const project = typeof ids.project_id === 'string' ? ids.project_id : '';
      const key = kind + '|' + team + '|' + project;
      if (!entries.has(key)) entries.set(key, { kind, team, project, answer: null, flight: null, epoch: 0 });
      return entries.get(key);
    }

    // The answer for `kind` (one of KINDS): cached, joined to the read that is out, or read now.
    function read(kind, ids) {
      if (!METHODS[kind]) return Promise.resolve(NOT_READ);
      const entry = entryOf(kind, ids);
      if (entry.answer) return Promise.resolve(entry.answer);
      if (entry.flight) return entry.flight;
      const epoch = entry.epoch;
      let asked;
      try { asked = Promise.resolve(call(METHODS[kind], ids)); } catch (_error) { asked = Promise.resolve(NOT_READ); }
      const flight = asked.catch(() => NOT_READ).then((answer) => {
        if (entry.flight === flight) entry.flight = null;
        if (answer && answer.ok === true && entry.epoch === epoch) entry.answer = answer;
        return answer;
      });
      entry.flight = flight;
      return flight;
    }

    // Drops the cached answer and the read that is out for the project, of `kinds` (all three by default). A project's entries of
    // any team match when `ids` names no team or the entry has none ("Save as decision" reads without one).
    function invalidate(ids, kinds = KINDS) {
      const project = ids && typeof ids.project_id === 'string' ? ids.project_id : '';
      const team = ids && typeof ids.team_id === 'string' ? ids.team_id : '';
      for (const entry of entries.values()) {
        if (entry.project !== project || !kinds.includes(entry.kind)) continue;
        if (team && entry.team && entry.team !== team) continue;
        entry.answer = null;
        entry.flight = null;
        entry.epoch += 1;
      }
    }

    // A change from the project store; true when it outdated something this reader may hold.
    function hear(change) {
      if (!change || typeof change.project_id !== 'string') return false;
      const ids = { team_id: change.team_id, project_id: change.project_id };
      if (change.type === 'settings') invalidate(ids, ['settings']);
      else if (change.type === 'brain') invalidate(ids, ['brief', 'decisions']);
      else return false;
      return true;
    }

    if (typeof listen === 'function') off = listen(hear);

    return { read, invalidate, hear, dispose() { if (typeof off === 'function') off(); off = null; entries.clear(); } };
  }

  return { createReader, BOUNDS, KINDS, points };
});
