'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');

const { SidecarClient } = require('../services/backend/sidecar-client');

function recordingProcess() {
  const writes = [];
  const proc = new EventEmitter();
  proc.stdout = new Readable({ read() {} });
  proc.stdin = new Writable({
    write(chunk, _encoding, callback) {
      writes.push(Buffer.from(chunk));
      callback();
    },
  });
  return { proc, writes };
}

function decode(chunk) {
  return JSON.parse(chunk.toString('utf8').split('\r\n\r\n')[1]);
}

test('approval denial is written in finally without an error listener', async () => {
  const client = new SidecarClient();
  const { proc, writes } = recordingProcess();
  client.attachProcess(proc);
  client.approvalHandlers.set('req_approval_no_listener', () => {
    throw new Error('private approval failure');
  });

  await client._handleApprovalRequest({
    jsonrpc: '2.0', id: 10000011, method: 'tool.request_approval',
    params: { request_id: 'req_approval_no_listener', tool_call_id: 'call_x', tool_name: 'Write' },
  });

  assert.equal(writes.length, 1);
  assert.deepEqual(decode(writes[0]).result, { approved: false });
});

async function writtenPlanApproval(result) {
  const client = new SidecarClient();
  const { proc, writes } = recordingProcess();
  client.attachProcess(proc);
  client.approvalHandlers.set('req_plan_edit', () => result);
  await client._handleApprovalRequest({
    jsonrpc: '2.0', id: 10000012, method: 'tool.request_approval',
    params: { request_id: 'req_plan_edit', tool_call_id: 'call_plan', tool_name: 'exit_plan_mode' },
  });
  assert.equal(writes.length, 1);
  return decode(writes[0]).result;
}

test('an edited plan on a plan approval reaches the sidecar frame', async () => {
  const editedPlan = { title: 'Edited', steps: ['First', 'Second'] };
  assert.deepEqual(await writtenPlanApproval({
    approved: true, decision: 'approved', feedback: '', edited_plan: editedPlan,
  }), { approved: true, decision: 'approved', feedback: '', edited_plan: editedPlan });
});

test('an edited plan that is not a bounded plain object is dropped from the frame', async () => {
  const cyclic = { title: 'Loop' };
  cyclic.self = cyclic;
  for (const editedPlan of [
    ['step'], 'plan', null, new Map(), cyclic,
    { title: 'Huge', steps: ['x'.repeat(16 * 1024)] },
  ]) {
    assert.deepEqual(await writtenPlanApproval({
      approved: true, decision: 'approved', feedback: '', edited_plan: editedPlan,
    }), { approved: true, decision: 'approved', feedback: '' });
  }
});

test('oversized electron tool result becomes one bounded bridge error response', async () => {
  const logs = [];
  const client = new SidecarClient({
    logger: (level, event, fields) => logs.push({ level, event, fields }),
  });
  const { proc, writes } = recordingProcess();
  client.attachProcess(proc);
  client.electronToolHandlers.set('req_bridge_oversized', () => ({
    output: 's'.repeat(10 * 1024 * 1024 + 16),
  }));

  await client._handleElectronToolExecuteRequest({
    jsonrpc: '2.0', id: 10000013, method: 'tool.execute_electron',
    params: { request_id: 'req_bridge_oversized', tool_name: 'future_tool', tool_call_id: 'call_big' },
  });

  assert.equal(writes.length, 1);
  const response = decode(writes[0]);
  assert.equal(response.error.data.reason, 'response_too_large');
  assert.equal(response.error.data.code, 'CMP-TOOL-0008');
  assert.equal(JSON.stringify(response).includes('s'.repeat(1000)), false);
  assert.equal(logs.some((entry) => entry.event === 'sidecar.electron_tool_response_too_large'), true);
});

test('oversized electron tool failure becomes one bounded redacted bridge error response', async () => {
  const client = new SidecarClient();
  const { proc, writes } = recordingProcess();
  client.attachProcess(proc);
  client.electronToolHandlers.set('req_bridge_error', () => {
    throw new Error(`token=ghp_abcdefghijklmnop ${'x'.repeat(10 * 1024 * 1024)}`);
  });

  await client._handleElectronToolExecuteRequest({
    jsonrpc: '2.0', id: 10000014, method: 'tool.execute_electron',
    params: { request_id: 'req_bridge_error', tool_name: 'future_tool', tool_call_id: 'call_error' },
  });

  assert.equal(writes.length, 1);
  const response = decode(writes[0]);
  assert.equal(response.error.data.code, 'CMP-TOOL-0008');
  assert.match(response.error.message, /\[redacted\]/);
  assert.equal(response.error.message.includes('ghp_abcdefghijklmnop'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') < 10 * 1024 * 1024);
});

test('the retired plugin.host reverse request is not answered', async () => {
  const client = new SidecarClient();
  const { proc, writes } = recordingProcess();
  client.attachProcess(proc);
  client._handleMessage({
    jsonrpc: '2.0', id: 10000015, method: 'plugin.host',
    params: { request_id: 'req_plugin_host', operation: 'start' },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes.length, 0);
  assert.equal(client.pluginHostHandlers, undefined);
  assert.equal(client._handlePluginHostRequest, undefined);
});

test('an approval answered after the sidecar was replaced is not written to the new one (JB-430)', async () => {
  const client = new SidecarClient();
  const original = recordingProcess();
  const replacement = recordingProcess();
  client.attachProcess(original.proc);
  let answer;
  client.approvalHandlers.set('req_restart', () => new Promise((resolve) => { answer = resolve; }));
  const pending = client._handleApprovalRequest({
    jsonrpc: '2.0', id: 1_000_000, method: 'tool.request_approval',
    params: { request_id: 'req_restart', tool_call_id: 'call_old', tool_name: 'Write' },
  });
  client.attachProcess(replacement.proc);
  answer(true);
  await pending;
  assert.deepEqual([original.writes.length, replacement.writes.length], [0, 0]);
});
