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

test('JB-023: line breaks, bidi controls and invisible characters are shown escaped', async () => {
  const { shown, dialogImpl } = dialogAnswering(1);
  const confirm = createMcpStdioConfirm({ dialogImpl });
  await confirm({
    name: 'do\u202Ecs',
    command: 'node\u200B',
    args: ['a\nSAFE=1', 'b\u2066c\u2028'],
    env: { TOKEN_DIR: 'x\u202Ey\r' },
  });
  const { message, detail } = shown[0].options;
  assert.equal(detail.split('\n\n')[0].split('\n').length, 2, 'one command line and one ENV line');
  assert.doesNotMatch(`${message}${detail}`, /[\u200B\u202E\u2066\u2028\r]/u);
  assert.match(detail, /^node\\u\{200B\} a\\u\{A\}SAFE=1 b\\u\{2066\}c\\u\{2028\}\nTOKEN_DIR=x\\u\{202E\}y\\u\{D\}/);
  assert.match(message, /do\\u\{202E\}cs/);
});

test('JB-023 review: blank letters, combining marks and a literal backslash-u are shown escaped too', async () => {
  const { shown, dialogImpl } = dialogAnswering(1);
  await createMcpStdioConfirm({ dialogImpl })({
    name: 'x', command: 'node', args: ['server\u3164.js', 'x\u2800y', 'a\u034Fb', 'p\uFE0Fq', 'C:\\tools', 'lit\\u{A}'],
  });
  const line = shown[0].options.detail.split('\n')[0];
  assert.equal(line, 'node server\\u{3164}.js x\\u{2800}y a\\u{34F}b p\\u{FE0F}q C:\\tools lit\\\\u{A}');
});

test('JB-099: combined inspect + readiness confirmation shows both exact commands in one dialog', async () => {
  const { shown, dialogImpl } = dialogAnswering(0);
  const ok = await createMcpStdioConfirm({ dialogImpl })({
    name: 'rea',
    command: 'npx',
    args: ['-y', 'rea-agents', 'mcp'],
    readinessCommand: 'node',
    readinessArgs: ['npx-cli.js', '-y', 'rea-agents', 'mcp', 'doctor', '--json'],
    env: { FOO: 'bar' },
  });
  assert.equal(ok, true);
  assert.equal(shown.length, 1);
  assert.match(shown[0].options.detail, /^npx -y rea-agents mcp\nnode npx-cli\.js -y rea-agents mcp doctor --json\nFOO=bar\n/);
});
