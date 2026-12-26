'use strict';

// Row 257: an idle chat in a project of its own with approved specialists, and a helper's tool call as the sidecar
// asks for it. Shared by the specialist, message and hook tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { idleChat } = require('./subagent-idle-chat');
const { getTrustedExecutionBinding } = require('../../services/backend/session-execution-authority');
const { createProjectTrustStore } = require('../../services/workspace-project-trust');

const specialistText = (head, body = 'Review with care.') => `---\ndescription: Reviews.\n${head}\n---\n\n${body}\n`;

function projectRoot(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-specialist-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
// Switches specialists on over a started fixture and approves `files` of its project.
function specialists(h, root, files) {
  h.service.featureFlags.subagent_specialists = true;
  Object.assign(h.service.featureFlags, { subagent_resume: true, subagent_model_resume: true });
  const trust = createProjectTrustStore({ filePath: path.join(h.service.options.userDataPath, 'trust.json') });
  h.service.workspaceToolchain = { projectTrust: () => trust };
  const { registry } = h.service.specialists;
  h.write = (id, body) => {
    fs.mkdirSync(path.join(root, '.jenny', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.jenny', 'agents', `${id}.md`), body);
  };
  h.approve = (id) => {
    const answer = registry.approve(`project.${id}`, h.project.id, registry.find(`project.${id}`, h.project.id).version);
    assert.equal(answer.ok, true, JSON.stringify(answer));
  };
  for (const [id, body] of Object.entries(files)) { h.write(id, body); h.approve(id); }
  h.registry = registry;
  h.root = root;
  return h;
}
async function specialistChat(t, files, options = {}) {
  const root = projectRoot(t);
  return specialists(await idleChat(t, { project: { root, runMode: 'ask', worktrees: false }, ...options }), root, files);
}
let calls = 0;
function toolCall(entry, toolName, args = {}) {
  const { runtimeOperationGateway: gateway, runtimeExecutionAuthority: binding, sessionId } = entry.request;
  const base = { api_version: '2026-10-15', schema_version: 1, kind: 'tool', operation_id: `tool-${calls += 1}`,
    request_id: gateway.inference.requestId, session_id: sessionId, authority_revision: getTrustedExecutionBinding(binding).authorityRevision };
  const answer = gateway.handle({ ...base, phase: 'admit', tool_name: toolName, arguments: args });
  if (answer.status === 'granted') gateway.handle({ ...base, phase: 'settle', status: 'succeeded', cleanup: 'confirmed' });
  return answer;
}
const reasonOf = (answer) => (answer.status === 'granted' ? 'granted' : answer.error?.reason || answer.reason);

module.exports = { projectRoot, reasonOf, specialistChat, specialistText, specialists, toolCall };
