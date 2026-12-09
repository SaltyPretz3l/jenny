'use strict';

// new-test-file: the `list_build_targets` agent tool (row 224 slice B6) is a new tool surface.
// It checks the tool's filters, limit, size bound, command quoting, secret handling, its
// failures, and how the bridge treats it on a hosted host and in Docker sandbox mode.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tool = require('../services/tools/builtin/list-build-targets-tool');
const manifest = require('../services/tools/tool-manifest.json');
const { createDefaultRegistry } = require('../services/tools');
const { TOOL_ERROR_CODES } = require('../services/backend/error-codes');
const { ALLOWED: SANDBOX_TOOLS } = require('../services/execution/command-bridge');
const { ToolExecutor } = require('../services/tools/tool-executor');
const { initializeApplicationProjects } = require('../services/projects/application-project-scope');
const { createProjectWorkspaceServiceResolver } = require('../services/projects/project-workspace-services');
const { executeElectronToolRequest } = require('../services/backend/electron-tool-bridge');

const SENTINEL = 'sentinel-secret-value-9f3a';

function target(overrides = {}) {
  return {
    id: 'npm:build', label: 'build', kind: 'build', cwd: '.', source: 'npm', file: 'package.json',
    command: 'npm run build', ...overrides,
  };
}

function contextFor(reply) {
  const calls = [];
  return {
    calls,
    context: {
      workspaceTargetsService: {
        async discover(...args) {
          calls.push(args);
          return typeof reply === 'function' ? reply() : reply;
        },
      },
    },
  };
}

async function run(input, reply) {
  const { context, calls } = contextFor(reply);
  const result = await tool.execute(input, context);
  return { result, calls, body: result.isError ? null : JSON.parse(result.content) };
}

const ok = (targets, extra = {}) => ({ ok: true, targets, sources: [], truncated: false, ...extra });

describe('list_build_targets: manifest entry', () => {
  const entry = manifest.tools.find((item) => item.name === 'list_build_targets');

  test('is an Electron-owned, read-only, deferrable tool with no config flag', () => {
    assert.ok(entry);
    assert.equal(entry.owner, 'electron');
    assert.equal(entry.read_only, true);
    assert.equal(entry.side_effecting, false);
    assert.equal(entry.category, 'builtin');
    assert.equal(entry.source_kind, 'builtin');
    assert.equal(entry.availability.workspace_required, true);
    assert.equal(entry.availability.defer_eligible, true);
    assert.equal(entry.availability.always_available, false);
    assert.equal(entry.availability.config_flag, undefined);
    assert.equal(entry.parameters.additionalProperties, false);
    assert.deepEqual(Object.keys(entry.parameters.properties).sort(), ['kind', 'limit', 'query']);
    assert.deepEqual(entry.parameters.required, []);
    assert.match(entry.description, /run_command/);
  });

  test('is registered without any feature flag, and refuses a call with no project root', () => {
    const registered = createDefaultRegistry({}).getTool('list_build_targets');
    assert.ok(registered);
    assert.equal(registered.readOnly, true);
    assert.equal(registered.workspaceRequired, true);
  });
});

describe('list_build_targets: filters and limit', () => {
  const targets = [
    target({ id: 'npm:build', label: 'build', kind: 'build' }),
    target({ id: 'npm:test', label: 'Unit Tests', kind: 'test', command: 'npm test' }),
    target({ id: 'cargo:run', label: 'run app', kind: 'run', source: 'cargo', file: 'Cargo.toml', argv: ['cargo', 'run'], command: undefined }),
    target({ id: 'just:lint', label: 'lint', kind: 'build', source: 'just', file: 'justfile', command: 'just lint' }),
  ];

  test('lists everything when no argument is given and asks the discovery for the bound root only', async () => {
    const { body, calls, result } = await run({}, ok(targets));
    assert.equal(result.isError, false);
    assert.equal(body.total, 4);
    assert.equal(body.targets.length, 4);
    assert.equal(body.omitted_count, 0);
    assert.deepEqual(calls, [[]], 'the service is bound to the project; no root argument is passed');
    assert.equal(result.metadata.result_kind, 'list_build_targets');
    assert.equal(result.summary, '4 targets: 2 build, 1 run, 1 test');
  });

  test('filters by kind', async () => {
    const { body } = await run({ kind: 'build' }, ok(targets));
    assert.deepEqual(body.targets.map((item) => item.id), ['npm:build', 'just:lint']);
    assert.equal(body.total, 2);
  });

  test('filters by a case-insensitive substring of the id or the label', async () => {
    assert.deepEqual((await run({ query: 'UNIT' }, ok(targets))).body.targets.map((item) => item.id), ['npm:test']);
    assert.deepEqual((await run({ query: 'cargo:' }, ok(targets))).body.targets.map((item) => item.id), ['cargo:run']);
    assert.equal((await run({ query: 'nothing-matches' }, ok(targets))).body.targets.length, 0);
  });

  test('limit cuts the list from the end and counts what it left out', async () => {
    const { body, result } = await run({ limit: 3 }, ok(targets));
    assert.equal(body.targets.length, 3);
    assert.equal(body.total, 4);
    assert.equal(body.omitted_count, 1);
    assert.equal(body.truncated, true);
    assert.match(result.summary, /1 more omitted/);
  });

  test('the default limit is 50 and the largest accepted limit is 100', async () => {
    const many = Array.from({ length: 120 }, (_, index) => target({ id: `npm:t${index}`, label: `t${index}` }));
    assert.equal((await run({}, ok(many))).body.targets.length, 50);
    assert.equal((await run({ limit: 100 }, ok(many))).body.targets.length, 100);
  });

  test('refuses a bad kind, query or limit without asking discovery', async () => {
    for (const input of [{ kind: 'deploy' }, { query: 'x'.repeat(101) }, { query: 5 }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '3' }]) {
      const { result, calls } = await run(input, ok(targets));
      assert.equal(result.isError, true, JSON.stringify(input));
      assert.equal(result.metadata.reason, 'invalid_arguments');
      assert.equal(calls.length, 0);
    }
  });

  test('an empty or null optional argument is the same as leaving it out', async () => {
    const { body } = await run({ kind: null, query: '', limit: null }, ok(targets));
    assert.equal(body.targets.length, 4);
  });
});

describe('list_build_targets: the command line', () => {
  const lineOf = async (overrides) => (await run({}, ok([target(overrides)]))).body.targets[0];

  test('a shell-line target gives its command as written', async () => {
    const item = await lineOf({ command: 'npm run build -- --watch' });
    assert.equal(item.command_line, 'npm run build -- --watch');
    assert.equal(item.argv, undefined);
    assert.equal(item.needs_file, false);
  });

  test('an argv target joins its arguments and quotes the ones that are not plain', async () => {
    const item = await lineOf({ command: undefined, argv: ['cargo', 'test', '--', 'my test', 'a&b', '', 'k=v', 'src/x.rs'] });
    assert.equal(item.command_line, 'cargo test -- "my test" "a&b" "" k=v src/x.rs');
  });

  test('an argv target with a double quote, backtick, stray dollar or control character has no command line', async () => {
    for (const bad of ['say "hi"', 'a`b', 'cost $5', '$HOME', 'line\nbreak', 'tab\there', 'nul\u0000x',
      // A backslash and a percent sign are read differently by bash, cmd and PowerShell.
      'C:\\My Tools\\', '%PATH%', '100%']) {
      const item = await lineOf({ command: undefined, argv: ['prog', bad] });
      assert.equal(item.command_line, null, JSON.stringify(bad));
      assert.deepEqual(item.argv, ['prog', bad]);
    }
  });

  test('a variable Jenny knows is not a stray dollar', async () => {
    const item = await lineOf({ command: undefined, argv: ['tool', '--out', '${env:OUT_DIR}', '${file}'] });
    assert.equal(item.command_line, 'tool --out "${env:OUT_DIR}" "${file}"');
    assert.equal(item.needs_file, true);
  });

  test('${workspaceFolder} becomes . only when the target runs in the project root', async () => {
    const atRoot = await lineOf({ cwd: '.', command: undefined, argv: ['tool', '${workspaceFolder}/out', '${workspaceFolder}'] });
    assert.equal(atRoot.command_line, 'tool ./out .');
    const inRootShell = await lineOf({ cwd: '.', command: 'tool ${workspaceFolder}/out' });
    assert.equal(inRootShell.command_line, 'tool ./out');

    const { body } = await run({}, ok([target({ cwd: 'web', command: 'tool ${workspaceFolder}/out' })]));
    assert.equal(body.targets[0].command_line, 'tool ${workspaceFolder}/out');
    assert.equal(body.targets[0].cwd, 'web');
    assert.match(body.note, /workspaceFolder/);
  });

  test('${file} and ${fileBasenameNoExtension} are never filled and mark the target needs_file', async () => {
    const withFile = await lineOf({ command: 'cc ${file} -o ${fileBasenameNoExtension}' });
    assert.equal(withFile.command_line, 'cc ${file} -o ${fileBasenameNoExtension}');
    assert.equal(withFile.needs_file, true);
    assert.equal((await lineOf({ command: 'cc main.c' })).needs_file, false);
  });

  test('${env:NAME} stays as written in a shell line', async () => {
    const item = await lineOf({ command: 'deploy --token ${env:API_TOKEN}' });
    assert.equal(item.command_line, 'deploy --token ${env:API_TOKEN}');
  });
});

describe('list_build_targets: what a target carries', () => {
  test('a target env table is reduced to its names; no value reaches the result', async () => {
    const { result, body } = await run({}, ok([target({
      env: { API_TOKEN: SENTINEL, MODE: 'release' }, dependsOn: ['npm:lint'], group: 'build',
      problemMatcher: 'tsc',
    })], { sources: [{ source: 'npm', file: 'package.json', status: 'ok' }] }));
    assert.deepEqual(body.targets[0].env_names, ['API_TOKEN', 'MODE']);
    assert.deepEqual(body.targets[0].depends_on, ['npm:lint']);
    assert.ok(!result.content.includes(SENTINEL));
    assert.ok(!JSON.stringify(result.metadata).includes(SENTINEL));
    assert.ok(!result.content.includes('release'));
    assert.equal(body.targets[0].env, undefined);
  });

  test('the fields are exactly the contract fields, with a root-relative cwd', async () => {
    const { body } = await run({}, ok([target({ cwd: 'packages/app' })]));
    assert.deepEqual(Object.keys(body.targets[0]).sort(),
      ['command_line', 'cwd', 'file', 'id', 'kind', 'label', 'needs_file', 'source']);
    assert.equal(body.targets[0].cwd, 'packages/app');
    assert.deepEqual(Object.keys(body).sort(), ['note', 'omitted_count', 'skipped', 'targets', 'total', 'truncated']);
  });

  test('skipped sources are listed, at most twenty, with their reason', async () => {
    const sources = Array.from({ length: 30 }, (_, index) => ({
      source: 'npm', file: `p${index}/package.json`, status: 'skipped', reason: 'too_large',
    }));
    sources.push({ source: 'just', file: 'justfile', status: 'ok' });
    sources.push({ source: 'cargo', file: 'Cargo.toml', status: 'error', reason: 'bad_toml', name: 'core' });
    const { body } = await run({}, ok([target()], { sources }));
    assert.equal(body.skipped.length, 20);
    assert.deepEqual(body.skipped[0], { source: 'npm', file: 'p0/package.json', reason: 'too_large' });
    const { body: few } = await run({}, ok([target()], { sources: sources.slice(30) }));
    assert.deepEqual(few.skipped, [{ source: 'cargo', file: 'Cargo.toml', reason: 'bad_toml', name: 'core' }]);
  });

  test('a discovery that was cut short is reported as truncated', async () => {
    const { body } = await run({}, ok([target()], { truncated: true }));
    assert.equal(body.truncated, true);
    assert.equal(body.omitted_count, 0);
  });
});

describe('list_build_targets: the size bound', () => {
  test('the whole result stays under 48 KiB; dropped targets are counted', async () => {
    const big = 'x'.repeat(4000);
    const many = Array.from({ length: 100 }, (_, index) => target({ id: `npm:t${index}`, label: `t${index}`, command: `run ${index} ${big}` }));
    const { result, body } = await run({ limit: 100 }, ok(many));
    assert.ok(Buffer.byteLength(result.content, 'utf8') <= 48 * 1024);
    assert.ok(body.targets.length > 0 && body.targets.length < 100);
    assert.equal(body.total, 100);
    assert.equal(body.omitted_count, 100 - body.targets.length);
    assert.equal(body.truncated, true);
    assert.deepEqual(body.targets.map((item) => item.id), many.slice(0, body.targets.length).map((item) => item.id));
  });
});

describe('list_build_targets: failures', () => {
  test('no scoped service at all is a disabled-class failure with a plain message', async () => {
    const result = await tool.execute({}, {});
    assert.equal(result.isError, true);
    assert.equal(result.errorCode, TOOL_ERROR_CODES.DISABLED);
    assert.equal(result.metadata.result_kind, 'list_build_targets');
    assert.match(result.content, /not available/i);
  });

  test('the flag being off is a disabled-class failure', async () => {
    const { result } = await run({}, { ok: false, code: 'disabled' });
    assert.equal(result.isError, true);
    assert.equal(result.errorCode, TOOL_ERROR_CODES.DISABLED);
    assert.match(result.content, /turned off/i);
  });

  test('a missing helper is a disabled-class failure that names the code', async () => {
    const { result } = await run({}, { ok: false, code: 'helper_unavailable' });
    assert.equal(result.errorCode, TOOL_ERROR_CODES.DISABLED);
    assert.match(result.content, /helper_unavailable/);
  });

  test('a discovery failure names its code', async () => {
    for (const code of ['bad_root', 'timeout', 'result_too_large']) {
      const { result } = await run({}, { ok: false, code });
      assert.equal(result.isError, true);
      assert.equal(result.errorCode, TOOL_ERROR_CODES.EXECUTION_FAILED);
      assert.match(result.content, new RegExp(code));
    }
  });

  test('a service that throws becomes a failure, not an exception', async () => {
    const result = await tool.execute({}, { workspaceTargetsService: { async discover() { throw new Error('boom'); } } });
    assert.equal(result.isError, true);
    assert.equal(result.errorCode, TOOL_ERROR_CODES.EXECUTION_FAILED);
  });

  test('a call with no project root is refused by the executor before the handler runs', async () => {
    let asked = 0;
    const executor = new ToolExecutor({
      registry: createDefaultRegistry({}),
      permissionStore: {
        getAllPolicies: () => ({}),
        getSnapshot: () => ({ version: 1, legacy_policies: {}, rules: [] }),
      },
      pathPolicy: {},
      shellRunner: { killProcess: async () => {} },
      logger: () => {},
    });
    const result = await executor.executePreApproved(
      { callId: 'call_root', toolName: 'list_build_targets', input: {} },
      { sessionId: 's1', streamId: 'st1', workingDirectory: '', workspaceTargetsService: { discover: async () => { asked += 1; return ok([]); } } },
    );
    assert.equal(result.isError, true);
    assert.equal(result.errorCode, TOOL_ERROR_CODES.DISABLED);
    assert.match(result.content, /workspace root is not configured/);
    assert.equal(asked, 0);
  });
});

describe('list_build_targets: bridge policy', () => {
  test('a hosted (server) host refuses it by the existing default', async () => {
    const result = await executeElectronToolRequest({ hostMode: 'server' }, {
      params: { tool_name: 'list_build_targets', tool_call_id: 'call_1', arguments: {} },
    });
    assert.equal(result.success, false);
    assert.equal(result.error_code, TOOL_ERROR_CODES.DISABLED);
    assert.match(result.output, /unavailable in the hosted execution policy/);
  });

  test('it is not on the Docker sandbox bridge list', () => {
    assert.equal(SANDBOX_TOOLS.has('list_build_targets'), false);
  });

  test('it is read-only in the manifest, so Plan mode keeps it', () => {
    const entry = manifest.tools.find((item) => item.name === 'list_build_targets');
    assert.equal(entry.read_only, true);
  });
});

describe('list_build_targets: the project-bound discovery service', () => {
  function bound(t, hostMode = 'desktop') {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-targets-scope-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'alpha');
    fs.mkdirSync(root);
    const asked = [];
    const service = {
      _emitServiceLog() {}, sessionStore: {}, hostMode, featureFlags: {},
      configService: { getState: () => ({ toolsWorkspaceRoot: path.join(directory, 'elsewhere') }) },
      workspaceToolchain: { discoverTargets: async (value) => { asked.push(value); return ok([]); } },
    };
    initializeApplicationProjects(service, { userDataPath: directory });
    const project = service.projectService.create({ name: 'Alpha' }).project;
    assert.equal(service.projectService.bindRoot(project.id, root).ok, true);
    const authority = service.projectAuthority.captureProject(project.id);
    const resolve = createProjectWorkspaceServiceResolver(service, { gitFactory: (options) => options });
    return { service, authority, resolve, root, asked };
  }

  test('discovers the captured project root, not the shell selection, and goes stale on rebind', async (t) => {
    const { service, authority, resolve, root, asked } = bound(t);
    const targets = resolve(authority).workspaceTargetsService;
    assert.deepEqual(await targets.discover(), ok([]));
    assert.deepEqual(asked, [root]);
    const other = path.join(path.dirname(root), 'beta');
    fs.mkdirSync(other);
    assert.equal(service.projectService.bindRoot(authority.project_id, other).ok, true);
    await assert.rejects(() => targets.discover(), /stale/i);
    assert.equal(asked.length, 1);
  });

  test('a missing toolchain holder reads as a missing helper, and a hosted host gets no service', async (t) => {
    const local = bound(t);
    local.service.workspaceToolchain = null;
    assert.deepEqual(await local.resolve(local.authority).workspaceTargetsService.discover(), { ok: false, code: 'helper_unavailable' });
    const hosted = bound(t, 'server');
    assert.equal(hosted.resolve(hosted.authority).workspaceTargetsService, null);
  });
});
