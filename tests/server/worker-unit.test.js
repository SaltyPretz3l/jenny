'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fileSymlinkSkip } = require('../helpers/platform-skips');

// JB-302: a skipped case is named here for each host, so one that stops running is a failure, not a quiet pass.
// ci-public.yml runs this file on Linux, and tests/worker/test_job.py once more as root for the first case.
function allowedSkips() {
  const rootOnly = 'test_foreground_command_and_output_bound';
  const posix = ['test_a_link_left_by_an_earlier_command_is_replaced_never_written_through',
    'test_an_unreadable_file_is_refused_without_losing_the_other_changes', 'test_collect_refuses_links_and_hardlinks',
    'test_run_command_reports_exactly_the_bytes_it_kept'];
  if (process.platform === 'win32') {
    const links = fileSymlinkSkip() ? ['test_rejects_symlink_and_budget', 'test_symlinked_subpath_component_fails'] : [];
    return [rootOnly, ...posix, ...links];
  }
  if (process.getuid() !== 0) return [rootOnly];
  return [...(process.platform === 'linux' ? [] : [rootOnly]), 'test_an_unreadable_file_is_refused_without_losing_the_other_changes'];
}

test('offline worker protocol and metadata unit contracts', { timeout: 30000 }, () => {
  const root = path.resolve(__dirname, '../..');
  const python = process.env.JENNY_TEST_PYTHON || path.join(root, '.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const result = spawnSync(python, ['-m', 'unittest', 'discover', '-v', '-s', 'tests/worker'],
    { cwd: root, encoding: 'utf8', timeout: 25000, windowsHide: true });
  assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr);
  const skipped = [...result.stderr.matchAll(/^(test_\w+) .*\.\.\. skipped /gm)].map((match) => match[1]);
  assert.deepEqual(skipped.sort(), allowedSkips().sort());
  assert.equal(skipped.length, Number(/skipped=(\d+)/.exec(result.stderr)?.[1] || 0), 'every skip was read');
});

test('submit wire requires a valid project input root', () => {
  const { validateRequest, validateCommand } = require('../../services/execution/worker-protocol');
  const id = '11111111-1111-4111-8111-111111111111';
  const request = { schema_version: 1, request_id: id, operation: 'submit', incarnation: id,
    job_id: id, command: 'true', cwd: '.', timeout_seconds: 1 };
  assert.throws(() => validateRequest(request), /worker_request_keys_invalid/);
  assert.equal(validateCommand({ command: 'true' }).inputRoot, '.');
  assert.equal(validateRequest({ ...request, input_root: 'projects/a' }).input_root, 'projects/a');
  for (const inputRoot of ['..', 'a/../b', '/abs', 'a\\b', '', 'c:x']) {
    assert.throws(() => validateRequest({ ...request, input_root: inputRoot }));
    assert.throws(() => validateCommand({ command: 'true', inputRoot }), /sandbox_input_root_invalid/);
  }
});
