'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const { registerToolIpcHandlers } = require('../services/main/ipc-registration/tools-ipc');
const { KnowledgeService } = require('../services/knowledge-service');
const { GENERAL_PROJECT_ID } = require('../services/projects/project-schema');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function makeHarness({ staticKnowledgeAvailable = false, staticKnowledgeReason = 'config disabled', sessionProjects = {}, runtimeReady = true } = {}) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-ipc-knowledge-data-'));
  const rootsHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-ipc-knowledge-roots-'));
  trackDirectory(userDataPath);
  trackDirectory(rootsHome);

  const knowledgeService = new KnowledgeService({ userDataPath });
  const handlers = new Map();
  const ipcMainLike = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  const backendService = {
    knowledgeService,
    projectAuthority: {
      captureSession(sessionId) {
        if (!Object.hasOwn(sessionProjects, sessionId)) {
          throw new Error('unknown_session');
        }
        return { project_id: sessionProjects[sessionId] };
      },
    },
    getBackendStatus: () => ({ phase: runtimeReady ? 'ready' : 'starting' }),
    currentStatus: {
      tools_status: {
        read_file: { available: true, reason: '', tool_family: 'filesystem' },
        knowledge_search: { available: staticKnowledgeAvailable, reason: staticKnowledgeReason, tool_family: 'knowledge' },
        knowledge_view: { available: staticKnowledgeAvailable, reason: staticKnowledgeReason, tool_family: 'knowledge' },
        knowledge_exec: { available: staticKnowledgeAvailable, reason: staticKnowledgeReason, tool_family: 'knowledge' },
      },
    },
  };
  registerToolIpcHandlers(ipcMainLike, {
    ipcAuthorization: { authorize: () => true },
    backendService,
    toolExecutor: {
      registry: {
        getAllTools: () => [
          { name: 'read_file', readOnly: true },
          { name: 'knowledge_search', readOnly: true },
          { name: 'knowledge_view', readOnly: true },
          { name: 'knowledge_exec', readOnly: true },
        ],
      },
    },
    toolPermissionStore: {},
  });
  const listTools = (options) => handlers.get('tools:list')({}, options);
  const makeFolder = (name) => {
    const dir = path.join(rootsHome, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { knowledgeService, listTools, makeFolder };
}

test('tools.list enables knowledge tools for a non-General project with registered roots', () => {
  const { knowledgeService, listTools, makeFolder } = makeHarness({
    staticKnowledgeAvailable: false,
    staticKnowledgeReason: 'config disabled',
    sessionProjects: {
      s_general: GENERAL_PROJECT_ID,
      s_alpha: 'project_alpha',
    },
  });
  const alphaDir = makeFolder('alpha-docs');
  assert.equal(knowledgeService.addFolder({ path: alphaDir, projectId: 'project_alpha' }).ok, true);

  const generalEntries = listTools({ sessionId: 's_general' });
  const alphaEntries = listTools({ sessionId: 's_alpha' });

  for (const name of ['knowledge_search', 'knowledge_view', 'knowledge_exec']) {
    const g = generalEntries.find((entry) => entry.name === name);
    const a = alphaEntries.find((entry) => entry.name === name);
    assert.equal(g.available, false, `${name} stays disabled in general without roots`);
    assert.equal(g.reason, 'config disabled');
    assert.equal(a.available, true, `${name} is enabled in project_alpha with roots`);
    assert.equal(a.reason, '');
  }
});

test('tools.list disables knowledge tools for a project with no roots even when General has roots', () => {
  const { knowledgeService, listTools, makeFolder } = makeHarness({
    staticKnowledgeAvailable: true,
    staticKnowledgeReason: '',
    sessionProjects: {
      s_general: GENERAL_PROJECT_ID,
      s_empty: 'project_empty',
    },
  });
  const generalDir = makeFolder('general-docs');
  assert.equal(knowledgeService.addFolder({ path: generalDir, projectId: GENERAL_PROJECT_ID }).ok, true);

  const generalEntries = listTools({ sessionId: 's_general' });
  const emptyEntries = listTools({ sessionId: 's_empty' });

  for (const name of ['knowledge_search', 'knowledge_view', 'knowledge_exec']) {
    assert.equal(generalEntries.find((entry) => entry.name === name).available, true);
    const empty = emptyEntries.find((entry) => entry.name === name);
    assert.equal(empty.available, false, `${name} is disabled in project_empty`);
    assert.equal(empty.reason, 'config disabled');
  }
});

test('tools.list falls back to explicit projectId for unsaved draft sessions and never overrides non-config blocks', () => {
  const { knowledgeService, listTools, makeFolder } = makeHarness({
    staticKnowledgeAvailable: false,
    staticKnowledgeReason: 'config disabled',
    sessionProjects: {},
  });
  const alphaDir = makeFolder('draft-alpha');
  assert.equal(knowledgeService.addFolder({ path: alphaDir, projectId: 'project_alpha' }).ok, true);

  const draftAlpha = listTools({ sessionId: 'unsaved_draft', projectId: 'project_alpha' });
  assert.equal(draftAlpha.find((entry) => entry.name === 'knowledge_search').available, true);

  const blockedHarness = makeHarness({
    staticKnowledgeAvailable: false,
    staticKnowledgeReason: 'disabled by host policy',
    sessionProjects: { s_alpha: 'project_alpha' },
  });
  assert.equal(
    blockedHarness.knowledgeService.addFolder({ path: blockedHarness.makeFolder('blocked'), projectId: 'project_alpha' }).ok,
    true
  );
  const blocked = blockedHarness.listTools({ sessionId: 's_alpha' });
  assert.equal(blocked.find((entry) => entry.name === 'knowledge_search').available, false);
  assert.equal(blocked.find((entry) => entry.name === 'knowledge_search').reason, 'disabled by host policy');
});
