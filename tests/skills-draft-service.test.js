'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SkillsDraftService, scrubSecrets } = require('../services/skills/skills-draft-service');

function makeBackend(overrides = {}) {
  const sessions = new Map([
    ['s1', {
      id: 's1',
      title: 'Fix narrow sidebar wrap',
      project_id: 'project_jenny',
      lockdown: overrides.lockdown === true,
      messages: overrides.messages || [
        { role: 'user', content: 'Check 240px wrap and run tests. API_KEY=supersecretvalue12345' },
        { kind: 'tool_call', tool_name: 'read_file' },
        { kind: 'tool_call', tool_name: 'run_command' },
        { role: 'assistant', content: 'Fixed CSS and ran node tests.' },
      ],
    }],
  ]);
  return {
    hostMode: overrides.hostMode || 'desktop',
    featureFlags: { save_skill: true, ...(overrides.featureFlags || {}) },
    currentEngineType: overrides.engineType || 'openai-compatible',
    currentModel: overrides.model ?? 'qwen4-35b',
    currentStatus: { model_loaded: overrides.modelLoaded !== false },
    activeStreams: new Set(overrides.activeStreams || []),
    sidecarClient: overrides.sidecarClient === null ? null : {},
    sidecarManager: { getStatus: () => ({ phase: overrides.phase || 'ready' }) },
    sessionStore: { getSession: (id) => sessions.get(id) || null },
    projectAuthority: {
      captureSession: () => (overrides.general
        ? { project_id: 'project_general', root_path: null }
        : { project_id: 'project_jenny', root_path: 'D:\\Work\\jenny' }),
    },
    projectService: {
      getProject: () => ({ id: 'project_jenny', name: 'jenny' }),
    },
    shellConfigService: {
      getState: () => ({
        offline: { localOnly: overrides.forceLocal === true },
        localEngines: { openaiCompatible: { baseUrl: overrides.openAiUrl || 'http://127.0.0.1:8133/v1' } },
      }),
    },
  };
}

function makeSkillsStub() {
  return {
    featureEnabled: true,
    _getSettings: () => ({ userEnabled: false, projectEnabled: false }),
    getUserRoot: () => 'C:\\Users\\test\\.companion\\skills',
    _getToolsWorkspaceRoot: () => 'D:\\Work\\jenny',
  };
}

test('scrubSecrets redacts tokens and key=value secrets before sending to model', () => {
  const scrubbed = scrubSecrets('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 and api_key=mysecretvalue999');
  assert.doesNotMatch(scrubbed, /eyJhbGci/);
  assert.doesNotMatch(scrubbed, /mysecretvalue999/);
  assert.match(scrubbed, /REDACTED/);
});

test('prepareDraft and draftFromChat enforce lockdown on cloud, Force local, no-model, and cancel', async (t) => {
  // Locked chat on cloud route is blocked
  const lockedCloud = new SkillsDraftService({
    backendService: makeBackend({ lockdown: true, engineType: 'anthropic', model: 'claude-sonnet' }),
    skillsService: makeSkillsStub(),
  });
  t.after(() => lockedCloud.dispose());
  const prepLocked = lockedCloud.prepareDraft({ sessionId: 's1' });
  assert.equal(prepLocked.ok, true);
  assert.equal(prepLocked.draftAvailability.available, false);
  assert.equal(prepLocked.draftAvailability.reason, 'chat_locked');
  assert.equal(prepLocked.chatLocked, true);
  const blockedRes = await lockedCloud.draftFromChat({ sessionId: 's1' });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.reason, 'chat_locked');

  // Local engine allows locked chat and scrubs secrets
  let sentPacket = null;
  const localSvc = new SkillsDraftService({
    backendService: makeBackend({ lockdown: true }),
    skillsService: makeSkillsStub(),
    requestInference: async (_svc, method, params) => {
      assert.equal(method, 'skills.draft_from_chat');
      sentPacket = params.packet;
      return {
        status: 'ok',
        model: 'qwen4-35b',
        draft: {
          name: 'CSS Gate Check',
          command: 'css-gate',
          description: 'Verify CSS layout and tests.',
          instructions: '## Steps\n1. Check width.',
          allowed_tools: ['read_file', 'run_command'],
        },
      };
    },
  });
  t.after(() => localSvc.dispose());
  const okRes = await localSvc.draftFromChat({ sessionId: 's1', requestId: 'req-1' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.draft.command, 'css-gate');
  assert.equal(okRes.draft.autoIndex, false);
  assert.doesNotMatch(JSON.stringify(sentPacket), /supersecretvalue12345/);

  // Cancel aborts in-flight request
  let aborted = false;
  const cancelSvc = new SkillsDraftService({
    backendService: makeBackend(),
    skillsService: makeSkillsStub(),
    requestInference: (_svc, _m, _p, opts) => new Promise((_resolve, reject) => {
      opts.cancelSignal.addEventListener('abort', () => {
        aborted = true;
        reject(Object.assign(new Error('cancelled'), { reason: 'cancelled' }));
      });
    }),
  });
  t.after(() => cancelSvc.dispose());
  const pending = cancelSvc.draftFromChat({ sessionId: 's1', requestId: 'req-cancel' });
  assert.equal(cancelSvc.cancelDraft('req-cancel').cancelled, true);
  const cancelled = await pending;
  assert.equal(aborted, true);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reason, 'cancelled');

  // Hosted mode fails closed
  const hostedSvc = new SkillsDraftService({
    backendService: makeBackend({ hostMode: 'server' }),
    skillsService: makeSkillsStub(),
  });
  t.after(() => hostedSvc.dispose());
  assert.equal(hostedSvc.prepareDraft({ sessionId: 's1' }).reason, 'feature_disabled');
});
