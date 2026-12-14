'use strict';

// Knowledge folders Settings > Tools scope sync, disabled-not-hidden state, and
// composer tool-toggle refresh integration.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const {
  createKnowledgeFoldersController,
} = require('../renderer/shell/renderer-knowledge-folders');

function makeDom() {
  return new JSDOM(`
    <!doctype html>
    <html>
      <body>
        <section class="settings-card tools-card" data-settings-section="tools">
          <div class="settings-group" role="group" aria-labelledby="toolsFilesHeading">
            <h4 class="settings-group-heading" id="toolsFilesHeading">Files and documents</h4>
          </div>
        </section>
      </body>
    </html>
  `, { pretendToBeVisual: true, url: 'http://localhost/' });
}

function makeRoots() {
  return [
    { id: 'kbroot_1', path: 'C:\\Users\\me\\Documents\\Notes', label: 'Notes', addedAt: '2026-07-01T00:00:00.000Z' },
    { id: 'kbroot_2', path: 'D:\\Reference', label: '', addedAt: '2026-07-01T00:00:00.000Z' },
  ];
}

function makeKnowledgeBridgeStub(overrides) {
  return {
    getState: async (payload) => ({
      schemaVersion: 1,
      revision: 1,
      roots: makeRoots(),
      enabled: true,
      projectId: payload.project_id,
    }),
    addFolder: async () => ({ ok: false, reason: 'invalid_path' }),
    removeFolder: async () => ({ ok: true }),
    onChanged: () => () => {},
    ...overrides,
  };
}

function createHarness(t, { state, knowledge, refreshComposerToolToggles } = {}) {
  const dom = makeDom();
  const knowledgeBridge = knowledge || makeKnowledgeBridgeStub();
  const windowRef = Object.assign(dom.window, { jennyShell: { knowledge: knowledgeBridge } });
  const controller = createKnowledgeFoldersController({
    state: state || { currentSessionId: 'session_alpha', sessions: [{ id: 'session_alpha', project_id: 'project_alpha' }] },
    windowRef,
    documentRef: dom.window.document,
    appendClientLog: () => {},
    refreshComposerToolToggles,
  });
  t.after(() => controller.dispose());
  return { dom, controller, windowRef, knowledgeBridge };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('renders a disabled group with explanation when no project chat is active instead of hiding it', async (t) => {
  const state = { currentSessionId: '', sessions: [] };
  const getCalls = [];
  const knowledge = makeKnowledgeBridgeStub({
    getState: async (payload) => { getCalls.push(payload); return { schemaVersion: 1, revision: 0, roots: [], enabled: true, projectId: payload.project_id }; },
    chooseFolder: async () => ({ ok: false, reason: 'canceled' }),
  });
  const { dom, controller } = createHarness(t, { state, knowledge });
  controller.bind();
  await settle();
  const group = dom.window.document.getElementById('knowledgeFoldersGroup');
  assert.ok(group, 'group stays visible when no chat is open');
  assert.equal(group.dataset.scopeAvailable, 'false');
  assert.match(group.textContent, /Open a chat or project to manage its knowledge folders/);
  assert.equal(dom.window.document.getElementById('knowledgeFolderPathInput').disabled, true);
  assert.equal(dom.window.document.querySelector('[data-knowledge-folders-action="browse"]').disabled, true);
  assert.equal(dom.window.document.querySelector('[data-knowledge-folders-action="add"]').disabled, true);
  assert.equal(getCalls.length, 0, 'does not query knowledge.getState without an active project scope');
});

test('syncScope activates after sessions load post-boot, updates on project switch, and skips unchanged repaints', async (t) => {
  const state = {
    currentSessionId: '',
    sessions: [],
    projects: [
      { id: 'project_alpha', name: 'Alpha' },
      { id: 'project_beta', name: 'Beta' },
    ],
  };
  const getCalls = [];
  const knowledge = makeKnowledgeBridgeStub({
    getState: async (payload) => {
      getCalls.push(payload);
      return { schemaVersion: 1, revision: 2, roots: payload.project_id === 'project_alpha' ? makeRoots() : [], enabled: true, projectId: payload.project_id };
    },
  });
  const { dom, controller } = createHarness(t, { state, knowledge });
  controller.bind();
  await settle();
  assert.equal(dom.window.document.getElementById('knowledgeFoldersGroup').dataset.scopeAvailable, 'false');

  // Sessions finish loading after boot, then Settings > Tools triggers syncScope().
  state.currentSessionId = 'session_alpha';
  state.sessions = [{ id: 'session_alpha', project_id: 'project_alpha' }];
  controller.syncScope();
  await settle();
  const mountedGroup = dom.window.document.getElementById('knowledgeFoldersGroup');
  assert.equal(mountedGroup.dataset.scopeAvailable, 'true');
  assert.match(mountedGroup.textContent, /Alpha/);
  assert.equal(dom.window.document.querySelectorAll('.knowledge-folders-row').length, 2);

  // Calling syncScope() again without scope changes must leave the exact DOM node intact.
  controller.syncScope();
  assert.equal(dom.window.document.getElementById('knowledgeFoldersGroup'), mountedGroup);

  // Switching to another project refreshes and updates the label.
  state.currentSessionId = 'session_beta';
  state.sessions.push({ id: 'session_beta', project_id: 'project_beta' });
  controller.syncScope();
  await settle();
  assert.match(dom.window.document.getElementById('knowledgeFoldersGroup').textContent, /Beta/);
  assert.equal(dom.window.document.querySelectorAll('.knowledge-folders-row').length, 0);
  assert.deepEqual(getCalls.map((call) => call.project_id), ['project_alpha', 'project_beta']);
});

test('adding, removing, or receiving knowledge.onChanged refreshes composer tool toggles', async (t) => {
  let changeListener = null;
  let refreshCount = 0;
  const knowledge = makeKnowledgeBridgeStub({
    addFolder: async () => ({ ok: true, root: makeRoots()[0] }),
    removeFolder: async () => ({ ok: true }),
    onChanged: (cb) => { changeListener = cb; return () => { changeListener = null; }; },
  });
  const { dom, controller } = createHarness(t, {
    knowledge,
    refreshComposerToolToggles: () => { refreshCount += 1; },
  });
  controller.bind();
  await settle();

  const input = dom.window.document.getElementById('knowledgeFolderPathInput');
  input.value = 'C:\\Users\\me\\Documents\\Notes';
  dom.window.document.querySelector('[data-knowledge-folders-action="add"]')
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await settle();
  assert.equal(refreshCount, 1, 'addFolder success refreshes composer tools');

  dom.window.document.querySelector('[data-knowledge-folders-action="remove"]')
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  dom.window.document.querySelector('[data-step-modal-action="confirm"]')
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await settle();
  assert.equal(refreshCount, 2, 'removeFolder success refreshes composer tools');

  changeListener({ schemaVersion: 1, revision: 3, roots: [], enabled: true, projectId: 'project_alpha' });
  await settle();
  assert.equal(refreshCount, 3, 'knowledge.onChanged refreshes composer tools');
});
