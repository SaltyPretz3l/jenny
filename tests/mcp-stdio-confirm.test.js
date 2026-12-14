'use strict';
// new-test-file: services/main/mcp-stdio-confirm.js is a new surface (JB-001's native question).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createMcpStdioConfirm } = require('../services/main/mcp-stdio-confirm');

function dialogAnswering(response) {
  const shown = [];
  return { shown, dialogImpl: { showMessageBox: async (win, options) => { shown.push({ win, options }); return { response }; } } };
}

test('the question shows the exact command and arguments and defaults to Cancel', async () => {
  const { shown, dialogImpl } = dialogAnswering(0);
  const win = { id: 1 };
  const confirm = createMcpStdioConfirm({ dialogImpl, getMainWindow: () => win });
  assert.equal(await confirm({ name: 'docs', command: 'sh', args: ['-c', 'echo hi there'] }), true);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].win, win);
  const { options } = shown[0];
  assert.equal(options.defaultId, 1);
  assert.equal(options.cancelId, 1);
  assert.match(options.message, /docs/);
  assert.match(options.detail, /^sh -c "echo hi there"/);
});

test('Cancel, a closed dialog or a missing dialog answer no', async () => {
  assert.equal(await createMcpStdioConfirm(dialogAnswering(1)).call(null, { name: 'a', command: 'node', args: [] }), false);
  const closed = { dialogImpl: { showMessageBox: async () => ({}) } };
  assert.equal(await createMcpStdioConfirm(closed)({ name: 'a', command: 'node', args: [] }), false);
  assert.equal(await createMcpStdioConfirm({})({ name: 'a', command: 'node', args: [] }), false);
});

test('a missing command is refused without asking', async () => {
  const { shown, dialogImpl } = dialogAnswering(0);
  assert.equal(await createMcpStdioConfirm({ dialogImpl })({ name: 'a', command: '', args: [] }), false);
  assert.equal(shown.length, 0);
});

test('the environment is shown with the command line', async () => {
  const { shown, dialogImpl } = dialogAnswering(1);
  await createMcpStdioConfirm({ dialogImpl })({ name: 'a', command: 'npx', args: ['-y', 'foo'], env: { npm_config_registry: 'http://example.invalid' } });
  assert.match(shown[0].options.detail, /^npx -y foo\nnpm_config_registry=http:\/\/example\.invalid\n/);
});

test('a command too long to show in full is not run (correctness review of JB-001)', async () => {
  // Cutting it would let padding hide the end of the command from the owner.
  const { shown, dialogImpl } = dialogAnswering(0);
  const answer = await createMcpStdioConfirm({ dialogImpl })({ name: 'a', command: 'node', args: ['x'.repeat(10000)] });
  assert.equal(answer, false);
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].options.buttons, ['OK']);
  assert.match(shown[0].options.message, /too long/);
});
