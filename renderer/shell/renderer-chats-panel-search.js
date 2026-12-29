/* renderer/shell/renderer-chats-panel-search.js
 *
 * Asks for matches inside messages while the Chats search box holds a query (row 278): the wait
 * after the last key, dropping late answers, and the second request a project filter needs. Loaded on
 * the first search. It knows nothing of the list: which hits are in view is the view model's call.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatsPanelSearch = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var SEARCH_DELAY_MS = 300;

  function answerOf(result) {
    if (!result || (result.status !== 'ok' && result.status !== 'off')) return { status: 'not_ready', hits: [], capped: false };
    return { status: result.status, hits: Array.isArray(result.hits) ? result.hits : [], capped: result.capped === true };
  }

  /**
   * deps: { search({ query, projectId }) -> Promise<{ status, hits, capped }>, onAnswer(), setTimer, clearTimer }.
   * `ask(query, projectId)` returns { status: 'pending' } until the messages have answered, then
   * { status, here, all }: `here` is the project's own answer, so a busy project elsewhere cannot
   * crowd it out, and `all` spans every project (the same object when no project is chosen).
   */
  function createMessageSearch(deps) {
    var key = '';
    var timer = null;
    var state = null;

    function clear() {
      if (timer !== null) deps.clearTimer(timer);
      timer = null;
      key = '';
      state = null;
    }

    function request(query, projectId) {
      return Promise.resolve().then(function () { return deps.search({ query: query, projectId: projectId }); })
        .then(answerOf, function () { return answerOf(null); });
    }

    function send(sentKey, query, projectId) {
      timer = null;
      var all = request(query, '');
      Promise.all([projectId ? request(query, projectId) : all, all]).then(function (answers) {
        if (sentKey !== key) return; // the query or the project changed since
        var failed = answers.find(function (answer) { return answer.status !== 'ok'; });
        state = failed ? { status: failed.status } : { status: 'ok', here: answers[0], all: answers[1] };
        deps.onAnswer();
      });
    }

    function ask(query, projectId) {
      var next = JSON.stringify([query, projectId]);
      if (next === key) return state;
      clear();
      key = next;
      state = { status: 'pending' };
      timer = deps.setTimer(function () { send(next, query, projectId); }, SEARCH_DELAY_MS);
      return state;
    }

    return { ask: ask, clear: clear };
  }

  return { SEARCH_DELAY_MS: SEARCH_DELAY_MS, createMessageSearch: createMessageSearch };
});
