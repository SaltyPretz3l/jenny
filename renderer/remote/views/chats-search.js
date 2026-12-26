'use strict';

// Search over the chat list (row 229): chat names and words in messages, asked of the PC as the person types. Its field
// is shown by the list's search button, and the results lie over the list, which keeps its place underneath. What was
// typed and found stays in memory, so Back from a result returns to it, and goes with Cancel or a sign-out. Nothing is
// stored and no history is kept.
const {
  el, clear, button, field,
} = require('../remote-dom');
const { icon } = require('../remote-icons');
const { enter } = require('../remote-motion');
const { skeleton } = require('../remote-skeleton');
const { escapeRegExp } = require('../../../shared/string-utils');
const { refusalText } = require('./inbox-view');
const { retryButton } = require('./files-parts');
const { keptWhileSignedIn } = require('./chat-find-message');

const WAIT_MS = 300;
const MIN_CHARS = 2;
const MAX_CHARS = 200;
// A match further into the message than this is brought to the front, so it shows within the two lines.
const LEAD_CHARS = 40;
const GENERAL_PROJECT_ID = 'project_general';


function rangesOf(text, pattern) {
  return [...text.matchAll(pattern)].map((match) => [match.index, match.index + match[0].length]);
}

// Where to mark: every match of the whole query; failing that each typed word, the last one as a word's beginning.
function markRanges(text, query) {
  const whole = rangesOf(text, new RegExp(escapeRegExp(query), 'giu'));
  if (whole.length) return whole;
  const words = query.split(/\s+/).filter(Boolean);
  const found = words.flatMap((word, index) => {
    const end = index === words.length - 1 ? '' : '(?![\\p{L}\\p{N}])';
    return rangesOf(text, new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(word)}${end}`, 'giu'));
  }).sort((left, right) => left[0] - right[0]);
  return found.reduce((merged, range) => {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
    return merged;
  }, []);
}

// The text as nodes with the matches in <mark>: the PC's words only ever reach the page as text.
function marked(doc, raw, query, { lead = false } = {}) {
  let text = String(raw || '').replace(/\s+/g, ' ').trim();
  const first = lead ? markRanges(text, query)[0] : null;
  if (first && first[0] > LEAD_CHARS) {
    const from = text.lastIndexOf(' ', first[0] - LEAD_CHARS / 2) + 1;
    text = `… ${text.slice(from)}`;
  }
  const out = [];
  let at = 0;
  for (const [start, end] of markRanges(text, query)) {
    if (start > at) out.push(text.slice(at, start));
    out.push(el(doc, 'mark', { text: text.slice(start, end) }));
    at = end;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

function createChatsSearch({
  state, transport, nav, jt, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id),
}) {
  let doc = null;
  let control = null;
  let clearButton = null;
  let bar = null;
  let opener = null;
  let box = null;
  let covered = null;
  let results = null;
  let count = null;
  let timer = null;
  // The newest request: an answer to an older one is dropped.
  let asked = 0;

  const memory = () => keptWhileSignedIn(state, 'chat-search', () => ({
    text: '', data: null, failed: '',
  }));
  const queryOf = (text) => text.trim().slice(0, MAX_CHARS);

  function stopWaiting() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    asked += 1;
  }

  function projectName(row) {
    const id = row.project_id && row.project_id !== GENERAL_PROJECT_ID ? row.project_id : '';
    const project = id ? ((state.get().bootstrap && state.get().bootstrap.projects) || []).find((item) => item.project_id === id) : null;
    return project && project.name ? String(project.name) : '';
  }

  function resultRow(title, fact, sessionId, messageId) {
    const node = button(doc, {
      plain: true,
      className: 'rp-row',
      dataset: { 'result-id': sessionId },
      children: [el(doc, 'span', { className: 'rp-row__text' }, [
        el(doc, 'span', { className: 'rp-row__title' }, title),
        fact.length ? el(doc, 'span', { className: 'rp-row__fact' }, fact) : null,
      ])],
    });
    node.addEventListener('click', () => {
      control.blur();
      nav.go('chat', { session_id: sessionId, ...(messageId ? { at: messageId } : {}) });
    });
    return el(doc, 'li', {}, [node]);
  }

  function group(role, heading, rows) {
    if (!rows.length) return [];
    return [el(doc, 'h2', { className: 'rp-heading', text: heading }), el(doc, 'ul', { className: 'rp-list', data: { role } }, rows)];
  }

  function note(text, role, notice = false) {
    return el(doc, 'p', { className: notice ? 'rp-note rp-notice' : 'rp-note rp-empty', text, data: { role } });
  }

  function foundParts({ query, names, hits, searched }) {
    const untitled = () => jt('remote.pwa.chats.untitled', 'Untitled chat');
    const named = new Set(names.map((row) => row.session_id));
    const inMessages = hits.filter((hit) => !named.has(hit.session_id));
    const parts = searched ? [] : [note(jt('remote.pwa.search.namesOnly', 'Only chat names could be searched. Your PC is not ready to search messages yet.'), 'names-only', true)];
    parts.push(...group('hits-names', jt('remote.pwa.search.names', 'Chat names'), names.map((row) => {
      const title = row.is_primary_jenny ? jt('remote.pwa.chats.jenny', 'Jenny') : (row.title || untitled());
      const project = projectName(row);
      return resultRow(marked(doc, title, query), project ? [project] : [], row.session_id);
    })));
    parts.push(...group('hits-messages', jt('remote.pwa.search.messages', 'In messages'), inMessages.map((hit) => resultRow(
      [hit.title || untitled()], marked(doc, hit.snippet, query, { lead: true }), hit.session_id, hit.message_id,
    ))));
    if (!searched && !names.length) parts.push(note(jt('remote.pwa.search.noName', 'No chat name matches “{query}”.', { query }), 'nothing'));
    if (searched && !names.length && !inMessages.length) {
      parts.push(note(jt('remote.pwa.search.nothing', 'Nothing found for “{query}”.', { query }), 'nothing'));
      parts.push(note(jt('remote.pwa.search.newMessages', 'New messages can take a few minutes to show up here.'), 'nothing-why'));
    }
    return { parts, total: names.length + inMessages.length };
  }

  function failedParts(problem) {
    const retry = retryButton(doc, 'retry-search', jt, () => {
      memory().failed = '';
      draw();
      void run(queryOf(memory().text));
    });
    const line = note(problem, 'search-problem', true);
    line.setAttribute('role', 'status');
    return [line, retry];
  }

  function draw() {
    if (!results) return;
    const { text, data, failed } = memory();
    clear(results);
    let total = null;
    if (queryOf(text).length < MIN_CHARS) {
      results.appendChild(note(jt('remote.pwa.search.hint', 'Finds chat names and words in messages, in every project.'), 'search-hint'));
    } else if (failed) {
      results.append(...failedParts(failed));
    } else if (data) {
      const found = foundParts(data);
      results.append(...found.parts);
      total = found.total;
    } else {
      results.appendChild(skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')));
    }
    count.textContent = total === null ? '' : jt('remote.pwa.search.count', '{count} found', { count: total });
  }

  async function run(query) {
    asked += 1;
    const mine = asked;
    let answer = null;
    let problem = '';
    try {
      answer = await transport.command('chats.search', { query });
    } catch (error) {
      problem = refusalText(error && error.reason, jt);
    }
    if (mine !== asked || !box) return;
    const kept = memory();
    kept.failed = problem;
    kept.data = problem ? null : {
      query,
      names: Array.isArray(answer && answer.names) ? answer.names : [],
      hits: Array.isArray(answer && answer.hits) ? answer.hits : [],
      searched: Boolean(answer) && answer.messages_searched !== false,
    };
    draw();
  }

  function open() {
    if (results) return;
    results = el(doc, 'div', { className: 'rp-results', data: { role: 'search-results' } });
    covered.setAttribute('inert', '');
    box.appendChild(results);
    draw();
    enter(results, 'fade', { duration: 'fast', ease: 'standard' });
  }

  function typed() {
    const kept = memory();
    kept.text = control.value;
    kept.failed = '';
    clearButton.hidden = !control.value;
    stopWaiting();
    const query = queryOf(control.value);
    if (query.length < MIN_CHARS) kept.data = null;
    else timer = setTimer(() => { timer = null; void run(query); }, WAIT_MS);
    open();
    // Results already there stay until the new answer replaces them.
    if (!kept.data) draw();
  }

  function cancel() {
    stopWaiting();
    Object.assign(memory(), { text: '', data: null, failed: '' });
    control.value = '';
    control.blur();
    clearButton.hidden = true;
    bar.hidden = true;
    covered.removeAttribute('inert');
    if (results) results.remove();
    results = null;
    count.textContent = '';
    opener.focus({ preventScroll: true });
  }

  // Shows the field and puts the cursor in it, which opens the results.
  function show() {
    bar.hidden = false;
    control.focus();
  }

  function build() {
    const placeholder = jt('remote.pwa.search.placeholder', 'Search chats');
    const input = field(doc, { placeholder, ariaLabel: placeholder, maxLength: MAX_CHARS });
    control = input.control;
    control.setAttribute('enterkeyhint', 'search');
    control.setAttribute('inputmode', 'search');
    control.setAttribute('autocomplete', 'off');
    control.addEventListener('input', typed);
    control.addEventListener('focus', open);
    control.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); control.blur(); }
      if (event.key === 'Escape') { event.preventDefault(); cancel(); }
    });
    clearButton = button(doc, {
      id: 'search-clear', plain: true, className: 'rp-search__clear', ariaLabel: jt('remote.pwa.search.clear', 'Clear'), children: [icon(doc, 'x', 'rp-ico--sm')],
    });
    clearButton.hidden = true;
    clearButton.addEventListener('click', () => { control.value = ''; typed(); control.focus(); });
    const cancelButton = button(doc, { id: 'search-cancel', variant: 'ghost', size: 'sm', className: 'rp-search__cancel', label: jt('remote.pwa.search.cancel', 'Cancel') });
    cancelButton.addEventListener('click', cancel);
    count = el(doc, 'p', { className: 'rp-sr', data: { role: 'search-count' }, attrs: { role: 'status' } });
    return el(doc, 'div', { className: 'rp-search' }, [
      el(doc, 'div', { className: 'rp-search__field' }, [icon(doc, 'search', 'rp-ico--sm'), input.root, clearButton]),
      cancelButton,
      count,
    ]);
  }

  // The field goes on top of `host`, hidden until it is asked for; `list` is what the results cover, and `from` the
  // button that shows the field and gets the focus back.
  function mount(host, list, from) {
    doc = host.ownerDocument;
    covered = list;
    opener = from;
    box = el(doc, 'div', { className: 'rp-hits' }, [list]);
    bar = build();
    bar.hidden = true;
    host.append(bar, box);
    const kept = memory();
    if (!kept.text) return;
    // Back from a result: the field and what it found are there again.
    bar.hidden = false;
    control.value = kept.text;
    clearButton.hidden = false;
    open();
    const query = queryOf(kept.text);
    // What was found stays on screen while it is asked again: a chat may have been locked or deleted since.
    if (query.length >= MIN_CHARS && !kept.failed) void run(query);
  }

  function unmount() {
    stopWaiting();
    box = null;
    results = null;
    covered = null;
    opener = null;
  }

  return Object.freeze({ mount, show, unmount });
}

module.exports = { createChatsSearch };
