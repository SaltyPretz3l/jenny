/* The small helpers the Team tab's @Jenny, Catch me up, Save as decision and find modules each kept a copy of (row 223 L56): one
 * place for them. Pure, no DOM, no state.
 *
 * - `load(globalName, path)`: another renderer module, found at call time (the app's global, else the file under Node; in the app
 *   `require` is the loader and may throw), or null. `path` is relative to renderer/team/.
 * - `isolate(name)`: a name inside a sentence keeps its own direction (U+2068 ... U+2069), as the chat store does.
 * - `ordinal(n)`: 1st, 2nd, 3rd, 4th; 11th to 13th are "th".
 * - `liveLineHtml({ state, label, tail })`: the one steady line of Jenny's work (renderer-team-turn-steps.js), else the same markup
 *   so a line is never missing. `state` 'live' or 'failed'; `tail` is trusted markup after the label. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamCommon = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function load(globalName, path) {
    if (globalThis[globalName]) return globalThis[globalName];
    try { return typeof require === 'function' ? require(path) || null : null; } catch (_error) { return null; }
  }

  const isolate = (name) => '⁨' + String(name == null ? '' : name) + '⁩';

  function ordinal(n) {
    const tens = n % 100;
    const ones = n % 10;
    if (ones === 1 && tens !== 11) return jt('team.jenny.ordinalSt', '{n}st', { n });
    if (ones === 2 && tens !== 12) return jt('team.jenny.ordinalNd', '{n}nd', { n });
    if (ones === 3 && tens !== 13) return jt('team.jenny.ordinalRd', '{n}rd', { n });
    return jt('team.jenny.ordinalTh', '{n}th', { n });
  }

  function liveLineHtml({ state = 'live', label = '', tail = '' } = {}) {
    const steps = load('rendererTeamTurnSteps', './renderer-team-turn-steps');
    if (steps && typeof steps.liveLineHtml === 'function') return steps.liveLineHtml({ state, label, canStop: false, tail });
    return '<div class="team-live-line" data-state="' + escapeHtml(state) + '"><span class="status-dot status-dot--' + (state === 'failed' ? 'error' : 'active')
      + '" aria-hidden="true"></span><span class="team-live-line__label' + (state === 'live' ? ' shimmer-active' : '') + '" dir="auto">' + escapeHtml(label) + '</span>' + tail + '</div>';
  }

  // The first line of `text` that is not blank ('' when none), as written.
  const firstLine = (text) => String(text == null ? '' : text).split(/\r\n|\r|\n/u).find((line) => line.trim()) || '';

  // Why no shared GPU took a channel reply or a recap: the pool's own refusals, which the shared reason table leaves to each
  // surface. '' for any other reason (the surface then says its own sentence).
  const POOL_WHY = {
    team_model_not_offered: () => jt('team.pool.why.modelNotOffered', 'The team’s model isn’t loaded on any connected PC right now. Ask again when it is, or the host can pick another model or Automatic in Team settings.'),
    team_pool_unavailable: () => jt('team.pool.why.unavailable', 'No shared GPU is running on this team right now. Try again when a teammate’s PC is on.'),
    channel_model_offline: () => jt('team.pool.why.channelModelOffline', 'The model picked for this channel isn’t loaded on any connected PC right now. Pick another model, or ask again when it is.'),
    no_eligible_node: () => jt('team.pool.why.noNode', 'No connected PC can run the team’s model right now. Ask again when one is sharing it.'),
    busy: () => jt('team.pool.why.busy', 'Every shared GPU stayed busy. Ask again in a minute.'),
    lost: () => jt('team.pool.why.lost', 'The PC that was answering went offline. Ask again.'),
    slow: () => jt('team.pool.why.slow', 'The shared model took too long to answer. Ask again.'),
  };
  const POOL_GROUP = { pool_busy: 'busy', queue_timeout: 'busy', node_lost: 'lost', node_stopped: 'lost', job_timeout: 'slow', first_byte_timeout: 'slow', stall_timeout: 'slow' };
  function poolFailText(reason) {
    const key = Object.hasOwn(POOL_GROUP, reason) ? POOL_GROUP[reason] : reason;
    return typeof key === 'string' && Object.hasOwn(POOL_WHY, key) ? POOL_WHY[key]() : '';
  }

  return { load, isolate, ordinal, liveLineHtml, firstLine, poolFailText };
});
