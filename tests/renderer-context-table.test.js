// new-test-file: the Context table is a new surface
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const actionButton = require('../renderer/inventory/action-button.js');
const contextPreview = require('../renderer/chat/renderer-context-preview.js');
const table = require('../renderer/chat/renderer-context-table.js');

globalThis.inventoryActionButton = actionButton;

const DETAIL = {
  version: 1,
  categories: [
    { key: 'messages', tokens: 9000 },
    { key: 'system_tools', tokens: 4000, items: [{ id: 'read_file', name: 'read_file', tokens: 1500 }, { id: 'write', name: '<b>write</b>', tokens: 2500 }] },
    { key: 'mcp_tools', tokens: 0, items: [] },
    { key: 'system_prompt', tokens: 3000 },
    { key: 'instructions', tokens: 1500, items: [{ id: 'AGENTS.md', name: 'AGENTS.md', tokens: 1500 }] },
    { key: 'skills', tokens: 500, items: [{ id: 'pdf', name: 'pdf', tokens: 500 }] },
  ],
  not_loaded_tools: { tokens: 2200, items: [{ id: 'git', name: 'git_log', tokens: 1200 }, { id: 'web', name: 'web_fetch', tokens: 1000 }] },
};
const PREVIEW = {
  status: 'estimated', measurement: 'estimated', scope: 'next_send', used_tokens: 18000, capacity_tokens: 32000, compact_at_tokens: 27200,
  available_tokens: 14000, reserve_tokens: 4800, breakdown: { messages: 9000, system_prompt: 3000, tools: 4000, instructions: 1500, skills: 500, other: 0 },
  breakdown_detail: DETAIL, auto_compact_ratio: 0.85, sampled_at: new Date().toISOString(),
};
const UI = { idPrefix: 't', open: [], pending: false, picked: null, refusal: '', menuOpen: false, offReason: '', titles: {} };

function dom(html) {
  const window = new JSDOM(`<!doctype html><body><div id="host">${html}</div></body>`).window;
  return { window, host: window.document.getElementById('host') };
}

const sessionRow = (data, ui = UI, extra = {}) => ({
  kind: 'context', key: 'context', projection: contextPreview.project(data), usedText: '56% used', amountText: 'about 18k / 32k',
  summarize: { disabled: false, reason: '', label: 'Compact now' }, running: false, ui, ...extra,
});

test('the rows from Messages to Since last update add up to the used total; used, buffer and free add up to the window', () => {
  const data = contextPreview.withDraft(PREVIEW, 'x'.repeat(400), []);
  const model = table.tableModel(contextPreview.project(data), UI);
  assert.deepEqual(model.rows.map((row) => row.key), ['messages', 'system_tools', 'system_prompt', 'instructions', 'skills', 'draft', 'buffer', 'free'],
    'MCP tools with nothing in it is not drawn; no Memory row without a memory category');
  const tokens = Object.fromEntries(model.rows.map((row) => [row.key, row.tokens]));
  assert.equal(tokens.messages, 9000, 'the draft is not added into Messages');
  assert.equal(tokens.draft, 100, 'Since last update is what was typed since the last count');
  const used = ['messages', 'system_tools', 'system_prompt', 'instructions', 'skills', 'draft'].reduce((sum, key) => sum + tokens[key], 0);
  assert.equal(used, data.used_tokens);
  assert.equal(tokens.free, 27200 - 18100);
  assert.equal(used + tokens.buffer + tokens.free, 32000);
  assert.equal(model.rows[0].share, '28.1%');
  assert.deepEqual(model.rows.find((row) => row.key === 'system_tools').items.map((item) => item.tokens), [1500, 2500]);
  assert.deepEqual([model.notLoaded.count, model.notLoaded.tokens], [2, 2200]);
});

test('without a compaction point there is no buffer row and Free space is the rest of the window; a tiny share reads <0.1%', () => {
  const model = table.tableModel(contextPreview.project({ ...PREVIEW, compact_at_tokens: null }), UI);
  assert.equal(model.rows.some((row) => row.key === 'buffer'), false);
  assert.equal(model.rows.find((row) => row.key === 'free').tokens, 14000);
  const tiny = table.tableModel(contextPreview.project({ ...PREVIEW, capacity_tokens: 1000000, compact_at_tokens: null }), UI);
  assert.equal(tiny.rows.find((row) => row.key === 'skills').share, '<0.1%');
});

test('a preview without breakdown_detail still draws: the percent line, one fill and no category rows', () => {
  const { breakdown_detail: _detail, ...bare } = PREVIEW;
  const { host } = dom(table.sessionBodyHtml(sessionRow(bare)));
  assert.match(host.textContent, /56% used/);
  assert.deepEqual([...host.querySelectorAll('.session-context-bar > span')].map((node) => node.dataset.contextCategory), ['used']);
  assert.equal(host.querySelector('[data-row-key="context:row:messages"]'), null);
  assert.equal(host.querySelector('[data-context-fold]'), null);
  assert.ok(host.querySelector('[data-row-key="context:row:free"]'), 'Free space needs no detail');
  assert.equal(host.querySelectorAll('.session-context-marker').length, 1, 'the mark at the real auto-compact point');
});

test('the open section: segmented bar, auto-compact line, the table, the rule with tools not loaded yet, and the footer', () => {
  const { host } = dom(table.sessionBodyHtml(sessionRow(PREVIEW, UI, { running: true })));
  const text = host.textContent.replace(/\s+/g, ' ');
  for (const words of ['56% used', 'about 18k / 32k', 'Auto-compact at', '85%', 'Compact now', 'A new turn compacts when the window is this full. A turn already running gets about 10% more first.',
    'System tools', 'Auto-compact buffer', 'Free space', 'Tools not loaded yet', 'Loaded only when Jenny needs one. Not counted above.',
    'Last updated just now.', 'Refreshes when this turn ends.']) {
    assert.ok(text.includes(words), `shows "${words}"`);
  }
  assert.deepEqual([...host.querySelectorAll('.session-context-bar > span')].map((node) => node.dataset.contextCategory),
    ['messages', 'system_tools', 'system_prompt', 'instructions', 'skills']);
  assert.equal(host.querySelector('.session-context-meter').getAttribute('aria-hidden'), 'true');
  const fold = host.querySelector('[data-context-fold="system_tools"]');
  assert.equal(fold.tagName, 'BUTTON');
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  assert.equal(fold.querySelectorAll(':scope > .inv-disclosure-chevron').length, 1, 'one shared chevron, a direct child of the fold button');
  assert.equal(host.querySelector('svg'), null, 'no private SVG chevron or caret');
  assert.ok(host.querySelector(`#${fold.getAttribute('aria-controls')}`).hidden, 'a closed row lists nothing');
  assert.match(host.querySelector('[data-row-key="context:row:not_loaded"]').textContent, /—/);
  const idle = dom(table.sessionBodyHtml(sessionRow(PREVIEW))).host.textContent;
  assert.equal(idle.includes('Refreshes when this turn ends.'), false, 'the second sentence only while a turn runs');
  assert.ok(host.querySelector('[data-rail-summarize]'), 'the button keeps its port');
  assert.equal(host.querySelector('[data-rail-summarize]').textContent.trim(), 'Compact now');
});

test('a Memory row appears only with a memory category; its items show the renderer’s titles or Memory and a short id', () => {
  const withMemory = { ...PREVIEW, used_tokens: 18300, breakdown_detail: { ...DETAIL, categories: [...DETAIL.categories,
    { key: 'memory', tokens: 300, items: [{ id: '42', tokens: 200 }, { id: '9f8e7d6c5b4a', tokens: 100 }] }] } };
  const model = table.tableModel(contextPreview.project(withMemory), { ...UI, titles: { 42: 'Prefers <i>tabs</i>' } });
  const memory = model.rows.find((row) => row.key === 'memory');
  assert.equal(memory.items.length, 2);
  assert.deepEqual(model.rows.map((row) => row.key).slice(0, 6), ['messages', 'system_tools', 'system_prompt', 'instructions', 'memory', 'skills']);
  assert.deepEqual(memory.items.map((item) => item.label), ['Prefers <i>tabs</i>', 'Memory 9f8e7d6c']);
  const { host } = dom(table.sessionBodyHtml(sessionRow(withMemory, { ...UI, open: ['memory'], titles: { 42: 'Prefers <i>tabs</i>' } })));
  assert.equal(host.querySelector('i'), null, 'a memory title is text');
  assert.match(host.textContent, /Prefers <i>tabs<\/i>/);
  assert.equal(table.tableModel(contextPreview.project(PREVIEW), UI).rows.some((row) => row.key === 'memory'), false);
});

test('names with markup in them are escaped', () => {
  const { host } = dom(table.sessionBodyHtml(sessionRow(PREVIEW, { ...UI, open: ['system_tools', 'not_loaded'] })));
  assert.equal(host.querySelector('b'), null);
  assert.match(host.textContent, /<b>write<\/b>/);
  assert.match(host.textContent, /web_fetch/);
});

test('the control offers 70 to 90, shows an off-list saved value as it is, and shows the real point when a model summarizes earlier', () => {
  const plain = table.autoCompactModel(contextPreview.project(PREVIEW), UI);
  assert.deepEqual(plain.choices, [70, 75, 80, 85, 90]);
  assert.equal(plain.value, 85);
  assert.equal(plain.effective, null, 'the real point matches the setting');
  const odd = table.autoCompactModel(contextPreview.project({ ...PREVIEW, auto_compact_ratio: 0.87, compact_at_tokens: 26000 }), UI);
  assert.deepEqual(odd.choices, [70, 75, 80, 85, 87, 90]);
  assert.equal(odd.value, 87);
  assert.equal(odd.effective, 81);
  const { host } = dom(table.sessionBodyHtml(sessionRow({ ...PREVIEW, auto_compact_ratio: 0.87, compact_at_tokens: 26000 })));
  assert.equal(/summarizes at about|keeps room for its reply/.test(host.textContent), false, 'no reason from the engine: no cap caption (the old reply caption is gone)');
  const marker = host.querySelector('.session-context-marker');
  assert.equal(marker.style.insetInlineStart, '81.25%', 'the mark is always the real point');
  const control = host.querySelector('[data-context-auto]');
  assert.equal(control.getAttribute('aria-label'), 'Auto-compact at 87%');
  assert.equal(control.getAttribute('aria-haspopup'), 'menu');
});

test('with no bridge, no model or no saved ratio the control is disabled with its reason in the title', () => {
  const off = dom(table.sessionBodyHtml(sessionRow(PREVIEW, { ...UI, offReason: 'Changing this is not available here.' }))).host;
  assert.equal(off.querySelector('[data-context-auto]').disabled, true);
  assert.equal(off.querySelector('[data-context-auto]').closest('[title]').getAttribute('title'), 'Changing this is not available here.');
  const noRatio = table.autoCompactModel(contextPreview.project({ ...PREVIEW, auto_compact_ratio: null }), UI);
  assert.equal(noRatio.value, null);
  assert.equal(noRatio.disabled, true);
});

const SPEND = { estimatedUsd: 1.84, windowLimited: false };
const CREDIT = { label: 'OpenRouter', estimateUsd: 8.16, low: false };
const textOf = (host) => host.textContent.replace(/\s+/g, ' ');

test('a category with zero tokens draws no row; a non-zero one still does; buffer and free stay', () => {
  const detail = { ...DETAIL, categories: DETAIL.categories.map((entry) => (entry.key === 'system_prompt' ? { ...entry, tokens: 0 } : entry)) };
  const data = { ...PREVIEW, used_tokens: 15000, breakdown_detail: detail };
  assert.deepEqual(table.tableModel(contextPreview.project(data), UI).rows.map((row) => row.key), ['messages', 'system_tools', 'instructions', 'skills', 'buffer', 'free']);
  const { host } = dom(table.sessionBodyHtml(sessionRow(data)));
  assert.equal(host.querySelector('[data-row-key="context:row:system_prompt"]'), null, 'no empty row');
  assert.ok(host.querySelector('[data-row-key="context:row:messages"]'));
  assert.ok(host.querySelector('[data-row-key="context:row:buffer"]') && host.querySelector('[data-row-key="context:row:free"]'));
});

test('spend: "This chat so far: about $…" and the credit note under the table; low credit is amber; no spend, no block', () => {
  const { host } = dom(table.sessionBodyHtml(sessionRow(PREVIEW, { ...UI, spend: SPEND, credit: CREDIT })));
  const spend = host.querySelector('.session-context-spend');
  assert.ok(spend, 'the block');
  assert.equal(host.querySelector('.session-context-table').compareDocumentPosition(spend) & 4, 4, 'under the table');
  assert.match(textOf(spend), /This chat so far: about \$1\.84/);
  assert.match(textOf(spend), /(?<!about )\$8\.16 credit left on OpenRouter\. Estimates from list prices, not your invoice\./);
  assert.equal(spend.querySelector('.session-context-credit--low'), null);
  assert.equal(host.querySelector('.inv-context-details-spend'), null, 'the column has its own classes');
  const low = dom(table.sessionBodyHtml(sessionRow(PREVIEW, { ...UI, spend: SPEND, credit: { ...CREDIT, label: '<b>Anthropic</b>', estimateUsd: 1.1, low: true } }))).host;
  assert.ok(low.querySelector('.session-context-credit--low'), 'low credit uses the amber class');
  assert.equal(low.querySelector('b'), null, 'a provider label is text');
  const flat = dom(table.sessionBodyHtml(sessionRow(PREVIEW, { ...UI, spend: SPEND, credit: { ...CREDIT, estimateUsd: 0 } }))).host;
  assert.ok(flat.querySelector('.session-context-credit--low'), 'no credit left is amber too');
  assert.equal(dom(table.sessionBodyHtml(sessionRow(PREVIEW, { ...UI, spend: SPEND }))).host.querySelector('.session-context-credit'), null, 'no credit set, no credit line');
  for (const ui of [UI, { ...UI, spend: null, credit: CREDIT }, { ...UI, spend: { estimatedUsd: 0 } }]) {
    assert.equal(dom(table.sessionBodyHtml(sessionRow(PREVIEW, ui))).host.querySelector('.session-context-spend'), null, 'no spend data, no block');
  }
});

test('footer: during a reply with a live reading it says "This reply so far"; otherwise the "Last updated" line', () => {
  const live = textOf(dom(table.sessionBodyHtml(sessionRow(PREVIEW, { ...UI, liveTokens: 21500 }, { running: true }))).host);
  assert.match(live, /This reply so far: 21\.5k\. The breakdown updates when it ends\./);
  assert.equal(live.includes('Last updated'), false, 'one message per state');
  assert.equal(live.includes('Refreshes when this turn ends.'), false);
  const idle = textOf(dom(table.sessionBodyHtml(sessionRow(PREVIEW, { ...UI, liveTokens: 21500 }))).host);
  assert.ok(idle.includes('Last updated just now.') && !idle.includes('This reply so far'), 'a stale live figure is not shown once the reply ended');
  const early = textOf(dom(table.sessionBodyHtml(sessionRow(PREVIEW, UI, { running: true }))).host);
  assert.ok(early.includes('Last updated just now. Refreshes when this turn ends.'), 'before the first live reading: today’s line');
});

test('past the compact point: one warning-colour caption; under it, never', () => {
  const over = (used) => dom(table.sessionBodyHtml(sessionRow({ ...PREVIEW, used_tokens: used }))).host;
  const past = over(29000);
  assert.equal(past.querySelectorAll('.session-context-over').length, 1);
  assert.equal(textOf(past.querySelector('.session-context-over')), 'Past the compact point by 1.8k. This chat compacts when the next turn starts.');
  assert.equal(past.querySelector('.session-context-meter').nextElementSibling, past.querySelector('.session-context-over'), 'right under the bar');
  assert.equal(over(27200).querySelectorAll('.session-context-over').length, 1, 'at the point counts as past');
  // Row 230 audit L1: exactly at the point is not past it by 0.
  assert.equal(textOf(over(27200).querySelector('.session-context-over')), 'At the compact point. This chat compacts when the next turn starts.');
  assert.equal(over(27199).querySelector('.session-context-over'), null);
  assert.equal(over(18000).querySelector('.session-context-over'), null);
  assert.equal(dom(table.sessionBodyHtml(sessionRow({ ...PREVIEW, used_tokens: 31000, compact_at_tokens: null }))).host.querySelector('.session-context-over'), null, 'no point, no caption');
});

test('the note says when a new turn compacts; the cap caption follows the reason, never "keeps room" for a setting or a cost cap', () => {
  const html = (reason, extra = {}) => dom(table.sessionBodyHtml(sessionRow({ ...PREVIEW, compact_at_reason: reason, ...extra }))).host;
  const words = textOf(html('setting'));
  assert.ok(words.includes('A new turn compacts when the window is this full. A turn already running gets about 10% more first.'));
  assert.equal(words.includes('Jenny summarizes older turns'), false, 'the old note is gone');
  assert.equal(html('cost_cap').querySelector('.session-context-earlier') !== null, true);
  assert.match(textOf(html('cost_cap')), /Compacts at 27\.2k: the API cost limit for this model\. Change it in Settings › Models\./);
  assert.match(textOf(html('reply_reserve')), /Compacts at 27\.2k \(85%\): the rest of this model's window is kept for its reply\./);
  for (const quiet of [html('setting'), html(undefined), html('nonsense'), html('reply_reserve', { compact_at_tokens: null })]) {
    assert.equal(quiet.querySelector('.session-context-earlier'), null, 'the setting (or no reason) applies: nothing more to say');
  }
  assert.equal(/keeps room for its reply/.test(textOf(html('setting')) + textOf(html('cost_cap')) + textOf(html(undefined))), false);
  assert.equal(/Compacts at/.test(textOf(html('cost_cap'))) && /\(\d+%\)/.test(textOf(html('cost_cap'))), false, 'one cause at a time');
});

function uiFixture({ update, titles } = {}) {
  const { window, host } = dom('');
  const calls = { update: [], refresh: 0, paint: 0, menus: [], titles: [] };
  const tuning = { update: update || (async (patch) => { calls.update.push(patch); return { status: 'applied' }; }) };
  window.inventoryContextMenu = { show: (opts) => calls.menus.push(opts), hide: () => {} };
  let data = PREVIEW;
  const ports = {
    getModelTuning: () => tuning, getActiveModel: () => 'qwen3.8',
    readMemoryTitles: (ids) => { calls.titles.push(ids); return Promise.resolve(titles || {}); },
  };
  const ui = table.createTableUi({ win: window, root: host, getSessionId: () => 's1', port: (name) => ports[name] || null,
    paint: () => { calls.paint += 1; host.innerHTML = table.sessionBodyHtml(sessionRow(data, ui.snapshot(data))); }, refresh: () => { calls.refresh += 1; } });
  host.innerHTML = table.sessionBodyHtml(sessionRow(data, ui.snapshot(data)));
  const click = (selector) => {
    const target = host.querySelector(selector);
    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'target', { value: target });
    return ui.handleClick(event);
  };
  return { window, host, ui, calls, tuning, click, setData: (next) => { data = next; } };
}

test('a repaint keeps an open disclosure; its items carry their own tokens and percent', () => {
  const f = uiFixture();
  assert.equal(f.click('[data-context-fold="system_tools"]'), true);
  assert.equal(f.host.querySelector('[data-context-fold="system_tools"]').getAttribute('aria-expanded'), 'true');
  f.setData({ ...PREVIEW, sampled_at: new Date().toISOString() });
  f.host.innerHTML = table.sessionBodyHtml(sessionRow(PREVIEW, f.ui.snapshot(PREVIEW)));
  const fold = f.host.querySelector('[data-context-fold="system_tools"]');
  assert.equal(fold.getAttribute('aria-expanded'), 'true', 'still open after a repaint');
  const items = f.host.querySelector(`#${fold.getAttribute('aria-controls')}`);
  assert.equal(items.hidden, false);
  assert.match(items.textContent, /read_file1\.5k4\.7%/);
  f.click('[data-context-fold="system_tools"]');
  assert.equal(f.host.querySelector('[data-context-fold="system_tools"]').getAttribute('aria-expanded'), 'false');
});

test('opening Memory reads the titles of the memories in the preview only, once', async () => {
  const data = { ...PREVIEW, breakdown_detail: { ...DETAIL, categories: [...DETAIL.categories, { key: 'memory', tokens: 300, items: [{ id: '42', tokens: 300 }] }] } };
  const f = uiFixture({ titles: { 42: 'Uses tabs' } });
  f.setData(data);
  f.ui.snapshot(data);
  f.host.innerHTML = table.sessionBodyHtml(sessionRow(data, f.ui.snapshot(data)));
  f.click('[data-context-fold="memory"]');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.calls.titles, [['42']]);
  assert.match(f.host.textContent, /Uses tabs/);
  f.ui.snapshot(data);
  assert.equal(f.calls.titles.length, 1, 'cached for the open column');
  // A title that was not found is not cached as empty: closing and opening Memory asks again.
  const g = uiFixture({ titles: {} });
  g.setData(data);
  g.host.innerHTML = table.sessionBodyHtml(sessionRow(data, g.ui.snapshot(data)));
  for (let i = 0; i < 3; i += 1) { g.click('[data-context-fold="memory"]'); await new Promise((resolve) => setImmediate(resolve)); }
  assert.deepEqual(g.calls.titles, [['42'], ['42']], 'open, close, open: asked on each open');
});

test('picking a choice calls the bridge with only the ratio and the model, then asks for a fresh preview', async () => {
  const f = uiFixture();
  f.click('[data-context-auto]');
  assert.equal(f.calls.menus.length, 1);
  const menu = f.calls.menus[0];
  assert.deepEqual(menu.items.map((item) => [item.label, item.checked]), [['70%', false], ['75%', false], ['80%', false], ['85%', true], ['90%', false]]);
  await menu.items[2].action();
  assert.deepEqual(f.calls.update, [{ modelId: 'qwen3.8', ratio: 0.8 }]);
  assert.equal(f.calls.refresh, 1);
  assert.equal(f.ui.snapshot(PREVIEW).picked, 80, 'the saved choice shows until the fresh preview carries it');
  assert.equal(f.ui.snapshot({ ...PREVIEW, auto_compact_ratio: 0.8 }).picked, null);
  // The preview names the model its point belongs to (the sidecar's key): the save goes under that id.
  f.calls.menus[0].onHide();
  f.ui.snapshot({ ...PREVIEW, auto_compact_ratio: 0.8, auto_compact_model: 'loaded-model' });
  f.click('[data-context-auto]');
  await f.calls.menus[1].items[0].action();
  assert.deepEqual(f.calls.update[1], { modelId: 'loaded-model', ratio: 0.7 });
});

test('while the call runs the control is disabled; a refusal restores the saved value and shows the refusal’s reason', async () => {
  let answer;
  const f = uiFixture({ update: (patch) => new Promise((resolve) => { answer = resolve; f.calls.update.push(patch); }) });
  f.click('[data-context-auto]');
  const picking = f.calls.menus[0].items[4].action();
  assert.equal(f.host.querySelector('[data-context-auto]').disabled, true, 'disabled while the call runs');
  assert.match(f.host.querySelector('[data-context-auto]').textContent, /90%/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.calls.update, [{ modelId: 'qwen3.8', ratio: 0.9 }]);
  answer({ status: 'rejected', reason: 'config_write_failed' });
  await picking;
  assert.equal(f.calls.refresh, 0);
  const control = f.host.querySelector('[data-context-auto]');
  assert.equal(control.disabled, false);
  assert.match(control.textContent, /85%/, 'back to the saved value');
  assert.match(f.host.querySelector('.session-context-refusal').textContent, /config write failed/);
});

test('the snapshot feeds spend, credit and the live reading from its own reads: an API chat only, spend again only after a finished turn', async () => {
  const usage = require('../renderer/chat/renderer-context-usage-utils.js');
  const { window, host } = dom('');
  const calls = { spend: [], subscribed: 0, unsubscribed: 0, paint: 0 };
  let model = 'api-provider/or/some-model';
  let streaming = false;
  window.jennyShell = { usage: { getSnapshot: async (query) => { calls.spend.push(query); return { session: { estimated_cost_usd: 1.84, cost_coverage: { estimated_cost_turns: 3 } }, session_window_limited: false }; } } };
  window.rendererApiProviderNotice = { creditForModel: (id) => ({ label: 'OpenRouter', estimateUsd: 8.16, low: false, id }),
    subscribe: () => { calls.subscribed += 1; return () => { calls.unsubscribed += 1; }; } };
  const ports = { getActiveModel: () => model, getMessageCount: () => 4, isStreaming: () => streaming };
  const ui = table.createTableUi({ win: window, root: host, getSessionId: () => 'spend-s1', port: (name) => ports[name] || null, paint: () => { calls.paint += 1; }, refresh: () => {} });
  let turn = 0;
  const seed = (kind, tokens, same) => usage.updateUsage('spend-s1', { type: kind === 'mid' ? 'context_usage' : 'complete', phase: kind === 'mid' ? 'iteration' : undefined, streamId: `turn-${same ? turn : turn += 1}`,
    usage: { context_used_tokens: tokens, context_used_source: kind === 'mid' ? 'estimate' : 'provider', context_tokens_estimate: tokens, last_request_input_tokens: kind === 'mid' ? 0 : tokens,
      total_tokens: tokens, context_window: 32000, compact_threshold_tokens: 27200, model } });
  try {
    seed('end', 9000);
    const first = ui.snapshot(PREVIEW);
    assert.equal(first.spend, null, 'the first paint has no figure yet');
    assert.equal(first.credit.label, 'OpenRouter');
    assert.equal(first.liveTokens, null, 'no reply running');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.paint, 1, 'the figure arrives: one repaint');
    assert.deepEqual(calls.spend, [{ mode: 'interactive', sessionId: 'spend-s1', limit: 1 }]);
    assert.deepEqual(ui.snapshot(PREVIEW).spend, { estimatedUsd: 1.84, windowLimited: false });
    assert.equal(calls.spend.length, 1, 'a plain repaint does not ask again');
    streaming = true;
    seed('mid', 12400);
    assert.equal(ui.snapshot(PREVIEW).liveTokens, 12400, 'the live reading while a reply runs');
    assert.equal(calls.spend.length, 1, 'a mid-turn reading is not a new turn');
    streaming = false;
    assert.equal(ui.snapshot(PREVIEW).liveTokens, null);
    await new Promise((resolve) => setTimeout(resolve, 2));
    seed('end', 12400, true);
    ui.snapshot(PREVIEW);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.spend.length, 2, 'a finished turn asks again');
    assert.equal(calls.subscribed, 1, 'one subscription to the provider’s credit');
    model = 'qwen3.8';
    const local = ui.snapshot(PREVIEW);
    assert.equal(local.credit, null, 'a local chat has no credit');
    ui.dispose();
    assert.equal(calls.unsubscribed, 1);
  } finally { usage.clearAllUsage(); }
  // A local chat that never showed a figure makes no call at all.
  const quiet = dom('');
  let asked = 0;
  quiet.window.jennyShell = { usage: { getSnapshot: async () => { asked += 1; return null; } } };
  const local = table.createTableUi({ win: quiet.window, root: quiet.host, getSessionId: () => 'spend-s2', port: (name) => ({ getActiveModel: () => 'qwen3.8', getMessageCount: () => 4 })[name] || null, paint: () => {}, refresh: () => {} });
  assert.equal(local.snapshot(PREVIEW).spend, null);
  assert.equal(asked, 0);
});
