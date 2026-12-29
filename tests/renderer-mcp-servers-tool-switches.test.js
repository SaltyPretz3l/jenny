'use strict';
// new-test-file: tests/renderer-mcp-servers.test.js is at 598 of the 600-line cap, so the per-tool switch cases cannot join it.

const assert = require('node:assert/strict');
const test = require('node:test');
require('../renderer/shell/renderer-mcp-servers');
const { flush, discovery, pendingServer, harness, openDrawer } = require('./helpers/renderer-mcp-servers-harness');

const TOOLS = [
  { name: 'forecast', description: 'Get a forecast', schema_digest: 'c'.repeat(64), read_only_claim: true },
  { name: '<alert>', description: 'Send an alert', schema_digest: 'd'.repeat(64) },
];
const testBridge = { testServer: async () => ({ ok: true, tool_count: 2, tools_digest: 'b'.repeat(64), tools: TOOLS }) };
const toolSwitches = (drawer) => [...drawer.querySelectorAll('.mcp-tool-row [data-inv-toggle]')];
const accessibleName = (drawer, toggle) => drawer.querySelector(`#${toggle.getAttribute('aria-labelledby')}`).textContent;

async function inspect(h) {
  h.controller.bind(); await flush();
  openDrawer(h, 'details').querySelector('[data-mcp-servers-action="test"]').click(); await flush();
  return h.dom.window.document.getElementById('mcpServerDetailsDrawer');
}

test('the tool list renders one named switch per tool, on unless the stored list disables it', async (t) => {
  const h = harness(t, { initialState: discovery({ servers: [pendingServer({ disabledTools: ['<alert>'] })] }), bridge: testBridge });
  const drawer = await inspect(h);
  const switches = toolSwitches(drawer);
  assert.equal(switches.length, 2);
  assert.deepEqual(switches.map((toggle) => accessibleName(drawer, toggle)), ['Allow <alert>', 'Allow forecast']);
  assert.deepEqual(switches.map((toggle) => toggle.getAttribute('aria-checked')), ['false', 'true']);
  assert.equal(drawer.querySelector('alert'), null, 'a tool name is escaped, never markup');
});

test('switching a tool off saves the narrowed list, keeps the tool list and reflects the stored state', async (t) => {
  const h = harness(t, { initialState: discovery({ servers: [pendingServer()] }), bridge: {
    ...testBridge,
    updateServer: async (payload) => { h.calls.push(['update', payload]);
      h.setState(discovery({ servers: [pendingServer({ disabledTools: payload.server.disabled_tools })] }));
      return { ok: true }; } } });
  const drawer = await inspect(h);
  toolSwitches(drawer)[0].click(); await flush();
  assert.deepEqual(h.calls.find((call) => call[0] === 'update'), ['update', { name: 'weather', server: {
    name: 'weather', transport: 'stdio', command: 'weather-mcp', args: ['--stdio'], disabled_tools: ['<alert>'] } }]);
  const after = toolSwitches(h.dom.window.document.getElementById('mcpServerDetailsDrawer'));
  assert.equal(after.length, 2, 'the tool list stays on screen: the digest does not cover the list');
  assert.deepEqual(after.map((toggle) => toggle.getAttribute('aria-checked')), ['false', 'true']);
  after[0].click(); await flush();
  assert.deepEqual(h.calls.filter((call) => call[0] === 'update').at(-1)[1].server.disabled_tools, []);
  assert.deepEqual(toolSwitches(h.dom.window.document.getElementById('mcpServerDetailsDrawer'))
    .map((toggle) => toggle.getAttribute('aria-checked')), ['true', 'true']);
});

test('a failed save redraws the stored switch position', async (t) => {
  const h = harness(t, { initialState: discovery({ servers: [pendingServer()] }), bridge: {
    ...testBridge, updateServer: async () => ({ ok: false, reason: 'x' }) } });
  const drawer = await inspect(h);
  toolSwitches(drawer)[1].click(); await flush();
  assert.deepEqual(toolSwitches(h.dom.window.document.getElementById('mcpServerDetailsDrawer'))
    .map((toggle) => toggle.getAttribute('aria-checked')), ['true', 'true']);
});

test('without an inspection no tool switch is shown', async (t) => {
  const h = harness(t, { initialState: discovery({ servers: [pendingServer({ enabled: true,
    trust: { status: 'approved', configuration_digest: 'a'.repeat(64), advertised_tools_digest: 'b'.repeat(64), reviewed_at: '' } })] }) });
  h.controller.bind(); await flush();
  assert.equal(toolSwitches(openDrawer(h, 'details')).length, 0);
});

test('an argument with a trailing space is named in Details and in the editor, and Remove fixes the saved value', async (t) => {
  const h = harness(t, { initialState: discovery({ servers: [pendingServer({ args: ['-u ', 'server.py'] })] }) });
  h.controller.bind(); await flush();
  const doc = h.dom.window.document;
  assert.match(openDrawer(h, 'details').querySelector('[data-mcp-space-note]').textContent, /argument 1 \(“-u ”\)/);
  doc.querySelector('#mcpServerDetailsDrawer [data-mcp-servers-action="edit"]').click();
  doc.querySelector('#mcpServerDetailsDrawer [data-inv-edge-fix]').click();
  doc.querySelector('#mcpServerDetailsDrawer [data-mcp-servers-action="save-editor"]').click(); await flush();
  assert.deepEqual(h.calls.find((call) => call[0] === 'update')[1].server.args, ['-u', 'server.py']);
});

test('clean arguments and remote connections carry no space note', async (t) => {
  const h = harness(t, { initialState: discovery({ servers: [pendingServer()] }) });
  h.controller.bind(); await flush();
  assert.equal(openDrawer(h, 'details').querySelector('[data-mcp-space-note]'), null);
});

test('the action row leads with Test, then with Approve, and a redraw keeps the reading position and the open fold', async (t) => {
  const h = harness(t, { initialState: discovery({ servers: [pendingServer()] }), bridge: testBridge });
  h.controller.bind(); await flush();
  const doc = h.dom.window.document;
  const footer = () => [...doc.querySelectorAll('#mcpServerDetailsDrawer .inv-drawer-footer .btn')];
  const lead = () => footer().filter((node) => node.classList.contains('btn--primary')).map((node) => node.dataset.mcpServersAction);
  openDrawer(h, 'details');
  assert.deepEqual(lead(), ['test']);
  assert.equal(footer().at(-1).dataset.mcpServersAction, 'remove');
  footer().find((node) => node.dataset.mcpServersAction === 'test').click(); await flush();
  assert.deepEqual(lead(), ['approve']);
  doc.querySelector('[data-mcp-technical]').open = true;
  doc.querySelector('.inv-drawer-body').scrollTop = 240;
  toolSwitches(doc.getElementById('mcpServerDetailsDrawer'))[0].click(); await flush();
  assert.equal(doc.querySelector('.inv-drawer-body').scrollTop, 240);
  assert.equal(doc.querySelector('[data-mcp-technical]').open, true);
  doc.querySelector('#mcpServerDetailsDrawer [data-mcp-servers-action="edit"]').click();
  assert.equal(doc.querySelector('.inv-drawer-footer'), null, 'the editor keeps its own buttons');
});
