'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { withDraft, bindRefresh, markStale } = require('../renderer/chat/renderer-context-preview');

test('draft text and attachments share the existing local estimate without changing recorded usage', () => {
  const preview = { used_tokens: 100, capacity_tokens: 1000, breakdown: { messages: 0, system_prompt: 100 } };
  const next = withDraft(preview, '12345678', [{ kind: 'image' }]);
  assert.equal(next.used_tokens, 870);
  assert.equal(next.breakdown.messages, 0, 'row 206: the draft is carried apart from Messages');
  assert.equal(next.draft_tokens, 770);
  assert.equal(next.available_tokens, 130);
  assert.equal(preview.used_tokens, 100);
  assert.equal(withDraft({ ...preview, capacity_tokens: null }, '', []).available_tokens, null);
  assert.equal(withDraft(null, 'draft', []), null);
});

test('preview refresh polls only visible surfaces and tears down its timer', () => {
  let tick; let calls = 0; let cleared = false; let visible = true;
  const doc = { visibilityState: 'visible' };
  const handlers = {};
  const dispose = bindRefresh({ pane: { ownerDocument: doc }, win: {
    setInterval: (callback) => { tick = callback; return 1; }, clearInterval: () => { cleared = true; },
  }, listen: (_target, type, callback) => { handlers[type] = callback; },
  syncSession: () => false, scheduleFetch: () => { calls += 1; }, paint() {}, visible: () => visible,
  options: { refreshIntervalMs: 5000, getSummaryKey: () => 'same' } });
  tick(); visible = false; tick(); visible = true; doc.visibilityState = 'hidden'; tick();
  assert.equal(calls, 1);
  handlers['composer-state-rendered'](); handlers['composer-state-rendered']();
  assert.equal(calls, 1, 'inputs unchanged since mount and since the last event fetch nothing');
  dispose(); assert.equal(cleared, true);
  const current = { context: { state: 'available', data: { used_tokens: 10 } } };
  assert.equal(markStale(current, ['context']).context.state, 'stale');
  assert.equal(current.context.state, 'available');
});

test('a poll tick re-reads the pane session and lets syncSession fetch when it changed', () => {
  let tick; let fetches = 0; let changed = false; let syncs = 0;
  bindRefresh({ pane: { ownerDocument: { visibilityState: 'visible' } }, win: {
    setInterval: (callback) => { tick = callback; return 1; }, clearInterval() {},
  }, listen() {}, syncSession: () => { syncs += 1; return changed; }, scheduleFetch: () => { fetches += 1; },
  paint() {}, visible: () => true, options: { refreshIntervalMs: 5000 } });
  tick();
  assert.deepEqual([syncs, fetches], [1, 1], 'same session: the tick polls it');
  changed = true; tick();
  assert.deepEqual([syncs, fetches], [2, 1], 'a switched session is fetched by syncSession, not polled twice');
});

test('one keystroke paints once: the bubbling input after composer-state-rendered is skipped', () => {
  const input = { value: '', matches: () => true };
  const handlers = {};
  let paints = 0;
  bindRefresh({ pane: { ownerDocument: { visibilityState: 'visible' }, querySelector: () => input }, win: {},
    listen: (_target, type, callback) => { handlers[type] = callback; },
    syncSession: () => false, scheduleFetch() {}, paint: () => { paints += 1; }, visible: () => true,
    options: { refreshIntervalMs: 0 } });
  input.value = 'a';
  handlers['composer-state-rendered']();
  handlers.input({ target: input });
  assert.equal(paints, 1);
  input.value = 'ab';
  handlers.input({ target: input });
  assert.equal(paints, 2, 'a pane without composer-state-rendered still paints its own keystrokes');
});

test('row 206 C24: the projection measures against the whole window and carries the nested breakdown, the ratio and the draft', () => {
  const { project, describeLine, remember, latest, subscribe, resetForTests } = require('../renderer/chat/renderer-context-preview');
  const detail = { version: 1, categories: [{ key: 'messages', tokens: 90 }, { key: 'skills', tokens: 10, items: [{ id: 'pdf', name: 'pdf', tokens: 10 }] }, { key: 'nope', tokens: 5 }],
    not_loaded_tools: { tokens: 0, items: [] } };
  const data = withDraft({ status: 'estimated', measurement: 'estimated', used_tokens: 100, capacity_tokens: 1000, compact_at_tokens: 800,
    breakdown: { messages: 90 }, breakdown_detail: detail, auto_compact_ratio: 0.85, auto_compact_model: ' qwen3.8 ' }, '1234', []);
  const p = project(data);
  assert.equal(p.model, 'qwen3.8', 'the model the ratio belongs to');
  assert.deepEqual([p.used, p.capacity, p.compactAt, p.ratio, p.draft], [101, 1000, 800, 0.85, 1]);
  assert.equal(project(data).detail, p.detail, 'the detail is checked once per answer, not once per paint');
  assert.deepEqual(p.detail.categories.map((entry) => entry.key), ['messages', 'skills'], 'unknown categories are not drawn');
  assert.equal(describeLine(p), 'about 101 / 1k');
  assert.equal(describeLine({ ...p, estimated: false }), '101 / 1k');
  const bare = project({ used_tokens: 5, capacity_tokens: 10, breakdown_detail: { version: 2, categories: [] }, auto_compact_ratio: 'x' });
  assert.deepEqual([bare.detail, bare.ratio, bare.draft, bare.model], [null, null, 0, ''], 'everything tolerates an older or odd preview');
  resetForTests();
  let heard = 0;
  subscribe(() => { heard += 1; });
  const base = { status: 'estimated', used_tokens: 100, capacity_tokens: 1000, breakdown: { messages: 100 }, sampled_at: '2026-12-04T10:00:00.000Z' };
  remember('s1', base);
  remember('s1', { ...base, sampled_at: '2026-12-04T10:00:01.000Z', breakdown_detail: detail });
  remember('s1', { ...base, sampled_at: '2026-12-04T10:00:02.000Z', breakdown_detail: detail, auto_compact_ratio: 0.8 });
  assert.equal(heard, 3, 'a changed nested breakdown or ratio is a real change');
  assert.equal(latest('s1').data.auto_compact_ratio, 0.8);
  resetForTests();
});

test('row 230 C9: the projection names what set the compaction point, and only when there is one', () => {
  const { project, remember, subscribe, resetForTests } = require('../renderer/chat/renderer-context-preview');
  const base = { used_tokens: 100, capacity_tokens: 1000, compact_at_tokens: 800 };
  for (const reason of ['setting', 'cost_cap', 'reply_reserve']) {
    const p = project({ ...base, compact_at_reason: reason });
    assert.deepEqual([p.compactAt, p.compactReason], [800, reason]);
  }
  assert.equal(project({ ...base, compact_at_reason: 'something_new' }).compactReason, '', 'an unknown reason is not drawn');
  assert.equal(project({ ...base, compact_at_reason: 7 }).compactReason, '', 'a non-string reason is not drawn');
  assert.equal(project({ ...base }).compactReason, '', 'an older sidecar sends none');
  const none = project({ used_tokens: 100, capacity_tokens: 1000, compact_at_reason: 'setting' });
  assert.deepEqual([none.compactAt, none.compactReason], [null, ''], 'no compact_at_tokens: no reason');
  const past = project({ ...base, compact_at_tokens: 1000, compact_at_reason: 'reply_reserve' });
  assert.deepEqual([past.compactAt, past.compactReason], [null, ''], 'a point at or past the window means none applies');

  resetForTests();
  let heard = 0;
  subscribe(() => { heard += 1; });
  const sample = { status: 'estimated', used_tokens: 100, capacity_tokens: 1000, compact_at_tokens: 800, compact_at_reason: 'setting',
    breakdown: { messages: 100 }, sampled_at: '2026-12-09T10:00:00.000Z' };
  remember('s1', sample);
  remember('s1', { ...sample, sampled_at: '2026-12-09T10:00:01.000Z' });
  assert.equal(heard, 1, 'the same point and reason is not a change');
  remember('s1', { ...sample, sampled_at: '2026-12-09T10:00:02.000Z', compact_at_reason: 'cost_cap' });
  assert.equal(heard, 2, 'a changed reason is a real change');
  resetForTests();
});

test('a live count just under the estimate is what the panel shows too, as the ring does', () => {
  const { withLive } = require('../renderer/chat/renderer-context-preview');
  const next = withLive({ used: 150, draft: 0, detail: {} }, 140);
  assert.equal(next.used, 140);
  assert.equal(next.draft, 0);
});
