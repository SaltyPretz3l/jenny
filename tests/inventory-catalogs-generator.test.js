'use strict';

// new-test-file: new surface, the inventory catalog generator (scripts/docs/generate-inventory-catalogs.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gen = require('../scripts/docs/generate-inventory-catalogs');

const PROTOCOL_FIXTURE = [
  'API_VERSION = "2026-10-15"',
  'CHAT_SEND_METHOD = "chat.send"',
  '# a comment about chat.cancel',
  'CHAT_CANCEL_METHOD = "chat.cancel"',
  'CHAT_TOKEN_METHOD = "chat.token"',
  'LONELY_METHOD = "lonely.method"',
  '',
  'REQUESTS: frozenset[str] = frozenset(',
  '    {',
  '        CHAT_SEND_METHOD,',
  '        # CHAT_TOKEN_METHOD is mentioned here but commented out,',
  '        CHAT_CANCEL_METHOD,  # trailing comment',
  '        "literal.method",',
  '    }',
  ')',
  '',
  'NOTES: frozenset[str] = frozenset({CHAT_TOKEN_METHOD})',
  '',
].join('\n');

test('parseProtocolSets reads multi-line and one-line frozensets and skips comments', () => {
  const parsed = gen.parseProtocolSets(PROTOCOL_FIXTURE);
  assert.equal(parsed.constants.get('CHAT_SEND_METHOD'), 'chat.send');
  const names = parsed.sets.map((set) => set.name);
  assert.deepEqual(names, ['REQUESTS', 'NOTES']);
  const requests = parsed.sets[0].members.map((member) => member.method);
  assert.deepEqual(requests, ['chat.send', 'chat.cancel', 'literal.method']);
  assert.equal(parsed.sets[0].members[0].constant, 'CHAT_SEND_METHOD');
  assert.equal(parsed.sets[0].members[2].constant, null);
  assert.deepEqual(parsed.sets[1].members.map((member) => member.method), ['chat.token']);
  assert.deepEqual(parsed.unlisted, ['lonely.method']);
});

test('renderJsonRpcMethods groups by set with direction and counts', () => {
  const text = gen.renderJsonRpcMethods({
    protocolText: PROTOCOL_FIXTURE,
    hostPolicyText: 'HOST_ALLOWED_RPC_METHODS: frozenset[str] = frozenset({"initialize", "chat.send"})\n',
    setDirections: { REQUESTS: 'shell to sidecar', NOTES: 'sidecar to shell' },
  });
  assert.match(text, /^---\nkind: jenny-inventory-catalog\ncatalog: json-rpc-methods\n/);
  assert.match(text, /## REQUESTS/);
  assert.match(text, /\| `chat\.send` \| `CHAT_SEND_METHOD` \|/);
  assert.match(text, /## HOST_ALLOWED_RPC_METHODS/);
  assert.match(text, /lonely\.method/);
  assert.ok(text.endsWith('\n'));
});

test('escapeCell escapes pipes and flattens newlines', () => {
  assert.equal(gen.escapeCell('a|b'), 'a\\|b');
  assert.equal(gen.escapeCell('a\nb'), 'a b');
  assert.equal(gen.escapeCell(null), '');
});

test('renderToolIds renders one row per tool, sorted by name, with pipes escaped', () => {
  const manifest = {
    tools: [
      {
        name: 'zeta', category: 'builtin', owner: 'electron', tool_family: 'runtime',
        read_only: true, side_effecting: false, always_on: true, surfaces: ['managed_sidecar', 'mcp'],
      },
      {
        name: 'alpha|odd', category: 'workspace', owner: 'sidecar', tool_family: 'file',
        read_only: false, side_effecting: true, always_on: false, surfaces: [],
      },
    ],
  };
  const text = gen.renderToolIds(manifest);
  const rows = text.split('\n').filter((line) => line.startsWith('| `'));
  assert.equal(rows.length, 2);
  assert.ok(rows[0].startsWith('| `alpha\\|odd` |'));
  assert.match(rows[1], /managed_sidecar, mcp/);
  assert.match(text, /Tools: 2/);
});

test('flattenSettings flattens nested objects to dotted keys and keeps arrays as leaves', () => {
  const rows = gen.flattenSettings({
    version: 64,
    commandSandbox: { enabled: false, nested: { deep: 'x' } },
    list: [1, 2],
    empty: {},
    nothing: null,
  });
  assert.deepEqual(rows.map((row) => row.key), [
    'commandSandbox.enabled', 'commandSandbox.nested.deep', 'empty', 'list', 'nothing', 'version',
  ]);
  assert.equal(rows.find((row) => row.key === 'empty').value, '{}');
  assert.equal(rows.find((row) => row.key === 'list').value, '[1,2]');
  assert.equal(rows.find((row) => row.key === 'nothing').value, 'null');
});

test('formatDefault truncates long JSON deterministically', () => {
  const long = gen.formatDefault(Array.from({ length: 100 }, (_, i) => `item-${i}`));
  assert.ok(long.length <= 83);
  assert.ok(long.endsWith('...'));
  assert.equal(gen.formatDefault('short'), '"short"');
});

test('renderIpcBridge groups by descriptor file in file-name order', () => {
  const text = gen.renderIpcBridge([
    { file: 'descriptors-b.js', descriptors: { 'b.one': { kind: 'invoke', channel: 'b:one' } } },
    {
      file: 'descriptors-a.js',
      descriptors: {
        'a.two': { kind: 'subscribe', channel: 'a:two' },
        'a.local': { kind: 'local', impl: () => 1 },
      },
    },
  ]);
  assert.ok(text.indexOf('## descriptors-a.js') < text.indexOf('## descriptors-b.js'));
  assert.match(text, /\| `a\.local` \| local \| \(none\) \| descriptors-a\.js \|/);
  assert.match(text, /Bridge methods: 3/);
});

test('renderFeatureFlags and renderEnvVars list rows and sorted reader files', () => {
  const flags = gen.renderFeatureFlags(
    [{ key: 'a_flag', env: 'A_FLAG', default: false, override: true, forceDeny: true, dynamicDefault: 'resolver' }],
    [],
  );
  assert.match(flags, /\| `a_flag` \| `JENNY_ENABLE_A_FLAG` \| off \| yes \| yes \| `resolver` \|/);
  assert.match(flags, /Feature flags: 1/);
  const vars = gen.renderFeatureFlags([], [{ name: 'JENNY_X', files: ['b.js', 'a.js'] }]);
  assert.match(vars, /\| `JENNY_X` \| a\.js, b\.js \|/);
});

test('extractEnvVars finds env reads and quoted names but not bare identifiers or comments-only prose', () => {
  const found = gen.extractEnvVars([
    { file: 'a.js', text: "const x = process.env.JENNY_ONE; const y = env['JENNY_TWO']; const JENNY_CONST = 1;" },
    { file: 'b.py', text: 'os.environ.get("JENNY_THREE")\nos.getenv("JENNY_ONE")' },
    { file: 'c.js', text: '// see JENNY_PROSE_ONLY for details' },
  ]);
  assert.deepEqual(found, [
    { name: 'JENNY_ONE', files: ['a.js', 'b.py'] },
    { name: 'JENNY_THREE', files: ['b.py'] },
    { name: 'JENNY_TWO', files: ['a.js'] },
  ]);
});

test('extractErrorCodes separates registry files from other readers and ignores placeholders', () => {
  const codes = gen.extractErrorCodes([
    { file: 'services/backend/error-codes.js', text: "A: 'CMP-TOOL-0001', B: 'CMP-TOOL-NNNN'" },
    { file: 'renderer/x.js', text: 'return "CMP-TOOL-0001";' },
    { file: 'sidecar/ai/error_codes.py', text: 'X = "CMP-SIDECAR-0001"' },
  ]);
  assert.deepEqual(codes.map((row) => row.code), ['CMP-SIDECAR-0001', 'CMP-TOOL-0001']);
  const tool = codes.find((row) => row.code === 'CMP-TOOL-0001');
  assert.deepEqual(tool.registryFiles, ['services/backend/error-codes.js']);
  assert.deepEqual(tool.otherFiles, ['renderer/x.js']);
  const text = gen.renderErrorCodes(codes);
  assert.match(text, /\| `CMP-TOOL-0001` \| services\/backend\/error-codes\.js \| renderer\/x\.js \|/);
});

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-catalogs-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('main --check detects stale and missing files, and a plain run fixes them', () => {
  withTempDir((outDir) => {
    const catalogs = { 'one.md': 'alpha\n', 'two.md': 'beta\n' };
    const lines = [];
    const options = { outDir, buildCatalogs: () => catalogs, stdout: (l) => lines.push(l), stderr: (l) => lines.push(l) };
    assert.equal(gen.main(['--check'], options), 1);
    assert.ok(lines.some((l) => l.includes('one.md')) && lines.some((l) => l.includes('two.md')));
    assert.deepEqual(fs.readdirSync(outDir), [], '--check writes nothing');

    assert.equal(gen.main([], options), 0);
    assert.equal(fs.readFileSync(path.join(outDir, 'one.md'), 'utf8'), 'alpha\n');
    assert.equal(gen.main(['--check'], options), 0);

    fs.appendFileSync(path.join(outDir, 'two.md'), 'x');
    lines.length = 0;
    assert.equal(gen.main(['--check'], options), 1);
    assert.ok(lines.some((l) => l.includes('two.md')));
    assert.ok(!lines.some((l) => l.includes('one.md')));
    assert.equal(gen.main([], options), 0);
    assert.equal(gen.main(['--check'], options), 0);
  });
});

test('buildCatalogs on this repo is deterministic and counts match the registries', () => {
  const first = gen.buildCatalogs();
  const second = gen.buildCatalogs();
  assert.deepEqual(first, second);
  assert.deepEqual(Object.keys(first).sort(), [
    'README.md', 'error-codes.md', 'feature-flags-and-env.md', 'ipc-bridge.md',
    'json-rpc-methods.md', 'settings-keys.md', 'tool-ids.md',
  ]);
  const { FEATURE_FLAG_TABLE } = require('../services/feature-flag-table');
  assert.match(first['feature-flags-and-env.md'], new RegExp(`Feature flags: ${FEATURE_FLAG_TABLE.length}\\b`));
  const manifest = require('../services/tools/tool-manifest.json');
  assert.match(first['tool-ids.md'], new RegExp(`Tools: ${manifest.tools.length}\\b`));
  for (const text of Object.values(first)) {
    assert.ok(text.endsWith('\n') && !text.includes('\r'));
    assert.ok(!text.includes(process.cwd().replace(/\\/g, '/')));
  }
});
