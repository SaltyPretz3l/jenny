'use strict';

// Shared fixtures of the Team turn tests (renderer-team-turn-steps, tool-row-header-model): one host turn's tool messages,
// the jsdom page and the markup parser. A host message has no event_seq here; a test that needs one adds it.

const { JSDOM } = require('jsdom');

const TURN = 'turn_1';
const KEY = 'team-proj-1-conv-1';
const page = () => new JSDOM('<!doctype html><body><div id="host"></div></body>').window.document;
const parse = (doc, html) => { const el = doc.createElement('div'); el.innerHTML = html; return el; };
const use = (id, name, input, over = {}) => ({ id, role: 'assistant', kind: 'tool_use', content: name, status: 'complete', turn_id: TURN,
  tool_call: { call_id: 'call_' + id, tool_name: name, input_json: JSON.stringify(input), status: 'complete', ...over } });
const result = (id, name, over = {}) => ({ id: id + '_r', role: 'tool', kind: 'tool_result', content: '', status: 'complete', turn_id: TURN,
  tool_result: { call_id: 'call_' + id, tool_name: name, output_text: 'ok', is_error: false, duration_ms: 12, ...over } });

// The lazy-detail store of the local chat's tool rows (renderer-tool-row-expansion-state.js, a bounded FIFO) has no size
// accessor: this counts what `fn` puts in it (a context is the only Map value holding a `detailBodyBuilder`).
function countDetailRegistrations(fn) {
  const set = Map.prototype.set;
  let count = 0;
  Map.prototype.set = function (key, value) { if (value && value.detailBodyBuilder) count += 1; return set.call(this, key, value); };
  try { fn(); } finally { Map.prototype.set = set; }
  return count;
}

module.exports = { TURN, KEY, page, parse, use, result, countDetailRegistrations };
