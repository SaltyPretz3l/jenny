'use strict';

// Bundled Engine Onboarding v1 slot B, Step 7 — pre-send "no workspace root"
// nudge. RED-FIRST: covers no-root
// render, root-set no-chip, session-scoped dismiss survives re-render, the
// action invokes the injected transactional root chooser,
// and root-becomes-set removing the chip live.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createWorkspaceRootNudgeController } = require('../renderer/features/renderer-workspace-root-nudge');
const { loadRendererApp, waitForUi } = require('./helpers/renderer-shell-harness');

function makeDom() {
  return new JSDOM(`
    <!doctype html>
    <html>
      <body>
        <div class="composer-wrap" id="composerWrap" data-dock-anchor="composer">
          <div class="composer" id="composerRoot"></div>
        </div>
      </body>
    </html>
  `, { pretendToBeVisual: true, url: 'http://localhost/' });
}

function makeState(overrides) {
  return {
    workspaceRoot: { path: '', status: { state: 'missing', message: 'No workspace root is configured yet.' } },
    ...overrides,
  };
}

function createHarness(t, { state, windowExtras, chooseWorkspaceRoot } = {}) {
  const dom = makeDom();
  const windowRef = Object.assign(dom.window, windowExtras || {});
  const controller = createWorkspaceRootNudgeController({
    state: state || makeState(),
    windowRef,
    documentRef: dom.window.document,
    appendClientLog: () => {},
    chooseWorkspaceRoot,
  });
  controller.bind();
  t.after(() => controller.dispose());
  return { dom, controller, windowRef };
}

test('no root renders the chip', (t) => {
  const { dom, controller } = createHarness(t);
  controller.render();
  const chip = dom.window.document.getElementById('workspaceRootNudge');
  assert.ok(chip, 'chip should render when no workspace root is set');
  assert.match(chip.textContent, /File tools are off until you choose a folder to work in\./, 'plain words, never "workspace root" (D20)');
  assert.equal(chip.querySelector('.workspace-root-nudge-icon'), null, 'one quiet line: no warning sign');
  assert.ok(chip.querySelector('[data-workspace-root-nudge-action="set-root"]'));
  const dismiss = chip.querySelector('[data-workspace-root-nudge-action="dismiss"]');
  assert.ok(dismiss);
  assert.equal(dismiss.textContent, 'Not now', 'the dismissal is a worded link, not a glyph');
});

test('the boot seed (feature state unresolved) mounts no chip until hydration lands', (t) => {
  const state = makeState({ features: { availabilityResolved: false } });
  const { dom, controller } = createHarness(t, { state });
  controller.render();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null, 'no chip on the seed');
  state.features.availabilityResolved = true;
  controller.render();
  assert.ok(dom.window.document.getElementById('workspaceRootNudge'), 'the chip mounts once hydrated');
});

test('persisted root hides the chip while its status probe is still checking', (t) => {
  const state = makeState({
    workspaceRoot: { path: 'C:\\dev\\jenny', status: { state: 'checking', message: 'Checking workspace root.' } },
  });
  const { dom, controller } = createHarness(t, { state });
  controller.render();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null);
});

test('configured but invalid root does not show a misleading no-root chip', (t) => {
  const state = makeState({
    workspaceRoot: { path: 'C:\\dev\\missing', status: { state: 'invalid', message: 'Root does not exist.' } },
  });
  const { dom, controller } = createHarness(t, { state });
  controller.render();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null);
});

// Promo capture s3-propose (2026-10-07): the first Send of a new chat shows an
// optimistic summary with no project_id until sessions.create resolves; the
// backend binds it to the Workspace folder's project, so "no folder" was false.
test('a new chat still materializing on its first Send (no project yet, preflight) shows no use-folder chip', (t) => {
  const state = makeState({
    workspaceRoot: { path: 'C:\\demo\\demo-workspace', status: { state: 'ready', message: 'Workspace root is configured.' } },
    currentSessionId: 'session_local_1',
    sessions: [{ id: 'session_local_1', title: 'Fix the chart', session_type: 'chat', message_count: 1,
      optimistic_local: true, local_draft: false }],
    sendPreflight: { sessionId: 'session_local_1' },
  });
  const { dom, controller } = createHarness(t, { state });
  controller.render();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null, 'no chip while the project is still unknown');

  // A canonical record that really is General still gets the hint.
  state.sendPreflight = null;
  state.sessions = [{ id: 'session_real_1', title: 'Fix the chart', session_type: 'chat', message_count: 0,
    project_id: 'project_general', optimistic_local: false, local_draft: false }];
  state.currentSessionId = 'session_real_1';
  controller.render();
  const chip = dom.window.document.getElementById('workspaceRootNudge');
  assert.ok(chip, 'a materialized General chat with no messages yet still offers the folder');
  assert.equal(chip.getAttribute('data-nudge-variant'), 'use-folder');

  // Once the chat is under way the line goes: the project pill is the standing answer.
  state.sessions[0].message_count = 1;
  controller.render();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null, 'no line on a chat that has messages');
  state.sessions[0].message_count = 0;
  state.messagesBySession = new Map([['session_real_1', [{ role: 'user', content: 'hi' }]]]);
  controller.render();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null, 'a first message still in flight counts');
  state.messagesBySession = new Map();
  controller.render();
  assert.ok(dom.window.document.getElementById('workspaceRootNudge'));
});

test('dismiss hides for the session (re-render does not resurrect)', (t) => {
  const { dom, controller } = createHarness(t);
  controller.render();
  assert.ok(dom.window.document.getElementById('workspaceRootNudge'));

  const dismissButton = dom.window.document.querySelector('[data-workspace-root-nudge-action="dismiss"]');
  dismissButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));

  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null);

  controller.render();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null, 're-render must not resurrect a dismissed chip');
});

test('a retired plugin session never renders the unbound-chat nudge', (t) => {
  const session = { id: 'chat_general', project_id: '' };
  const state = makeState({
    workspaceRoot: { path: 'C:\\dev\\jenny', status: { state: 'checking', message: 'Checking workspace root.' } },
    currentSessionId: session.id,
    sessions: [session],
  });
  const { dom, controller } = createHarness(t, { state });
  controller.render();
  assert.ok(dom.window.document.getElementById('workspaceRootNudge'), 'an ordinary unbound chat shows the nudge');

  session.session_type = 'plugin';
  controller.render();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null, 'a read-only plugin transcript has no nudge');

  delete session.session_type;
  controller.render();
  assert.ok(dom.window.document.getElementById('workspaceRootNudge'), 'the same session without session_type still shows the nudge');
});

test('row 69: the folderless primary Jenny chat never renders the unbound-chat nudge', (t) => {
  const session = { id: 'chat_jenny', project_id: 'project_general', session_role: 'primary' };
  const state = makeState({
    workspaceRoot: { path: 'C:\\dev\\jenny', status: { state: 'checking', message: 'Checking workspace root.' } },
    currentSessionId: session.id,
    sessions: [session],
  });
  const { dom, controller } = createHarness(t, { state });
  controller.render();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null, 'the primary chat is folderless by design');

  session.session_role = null;
  controller.render();
  assert.ok(dom.window.document.getElementById('workspaceRootNudge'), 'an ordinary General chat still shows the nudge');
});

test('the action invokes the injected transition chooser, never the legacy bridge mutator', async (t) => {
  let called = 0;
  let legacyCalls = 0;
  const chooseWorkspaceRoot = () => {
    called += 1;
    return Promise.resolve({ canceled: true });
  };
  const { dom, controller } = createHarness(t, {
    chooseWorkspaceRoot,
    windowExtras: { jennyShell: { workspaceRoot: { choose: () => { legacyCalls += 1; } } } },
  });
  controller.render();

  const setRootButton = dom.window.document.querySelector('[data-workspace-root-nudge-action="set-root"]');
  setRootButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(called, 1);
  assert.equal(legacyCalls, 0);
});

test('a workspace chooser completion cannot remount the nudge after disposal', async (t) => {
  let releaseChooser;
  const { dom, controller } = createHarness(t, {
    chooseWorkspaceRoot() {
      return new Promise((resolve) => { releaseChooser = resolve; });
    },
  });
  controller.render();
  const setRootButton = dom.window.document.querySelector('[data-workspace-root-nudge-action="set-root"]');
  setRootButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  assert.equal(typeof releaseChooser, 'function');

  controller.dispose();
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null);

  releaseChooser({ canceled: true });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null);
});

test('root becoming set removes the chip before its status probe settles', (t) => {
  const state = makeState();
  const { dom, controller } = createHarness(t, { state });
  controller.render();
  assert.ok(dom.window.document.getElementById('workspaceRootNudge'));

  state.workspaceRoot = { path: 'C:\\dev\\jenny', status: { state: 'checking', message: 'Checking workspace root.' } };
  controller.render();

  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null);
});

test('a fresh controller instance still shows the chip (dismiss is module-state, not persisted config)', (t) => {
  const { dom, controller } = createHarness(t);
  controller.render();
  const dismissButton = dom.window.document.querySelector('[data-workspace-root-nudge-action="dismiss"]');
  dismissButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null);

  // A second, independent controller instance (simulating a new session/window)
  // is not affected by the first instance's session-scoped dismiss.
  const { dom: dom2, controller: controller2 } = createHarness(t);
  controller2.render();
  assert.ok(dom2.window.document.getElementById('workspaceRootNudge'));
});

test('app binding routes the nudge action through the commit-capable workspace chooser', async () => {
  const app = await loadRendererApp({
    shell: {},
  });
  try {
    const button = app.window.document.querySelector('[data-workspace-root-nudge-action="set-root"]');
    assert.ok(button, 'the workspace-root nudge should mount');

    button.click();
    await waitForUi(app.window, 80);

    assert.equal(app.shell.__state.workspaceRootState.workspaceRoot, 'G:/workspace/selected');
    assert.equal(app.window.document.getElementById('workspaceRootNudge'), null);
  } finally {
    await app.dispose();
  }
});

test('F33: in the full renderer, a folder picked through the nudge provisions a project that the switcher lists and announces without a reload', async () => {
  // jsdom cannot inject the lazy project-switcher <script>s, so the two
  // modules are seeded as the window globals the loader would have created.
  const lists = [];
  const app = await loadRendererApp({
    windowGlobals: {
      rendererProjectMenu: require('../renderer/features/renderer-project-menu'),
      rendererProjectCreate: require('../renderer/features/renderer-project-create'),
      rendererProjectSwitcher: require('../renderer/features/renderer-project-switcher'),
    },
    shell: {
      projects: {
        // Main provisions the folder's project inside the root commit.
        list: ({ state }) => {
          const projects = [{ id: 'project_general', name: 'General', root_path: null, authority_key: 'g:0' }];
          if (state.workspaceRootState?.workspaceRoot === 'G:/workspace/selected') {
            projects.push({ id: 'project_selected', name: 'selected', root_path: 'G:/workspace/selected', authority_key: 's:1' });
          }
          lists.push(projects.length);
          return { ok: true, projects };
        },
      },
    },
  });
  try {
    const changes = [];
    app.window.addEventListener('jenny:projects-changed', (event) => changes.push(event.detail && event.detail.source));
    app.window.document.querySelector('[data-workspace-root-nudge-action="set-root"]').click();
    await waitForUi(app.window, 200);
    assert.equal(app.shell.__state.workspaceRootState.workspaceRoot, 'G:/workspace/selected');
    assert.ok(lists.at(-1) === 2, 'the last list read has the provisioned project');
    assert.ok(changes.includes('switcher'), 'the post-commit sync announces the change to every project surface');
    assert.match(app.window.document.body.textContent, /New project "selected" from G:\/workspace\/selected\. New chats start here\./);
  } finally {
    await app.dispose();
  }
});

test('choosing a folder from the line also puts that chat in it: one step, and a cancelled picker adopts nothing', async (t) => {
  const adopted = [];
  const state = makeState({
    currentSessionId: 's1',
    sessions: [{ id: 's1', title: 'New chat', project_id: 'project_general' }],
  });
  let pick = '';
  const { dom, controller } = createHarness(t, {
    state,
    windowExtras: { jennyShell: { projects: {
      async adoptWorkspace(payload) {
        adopted.push(payload);
        return { ok: true, session: { id: payload.session_id, project_id: 'project_ws' }, project: { id: 'project_ws', name: 'jenny', root_path: pick } };
      },
    } } },
    chooseWorkspaceRoot: async () => { if (pick) state.workspaceRoot = { path: pick }; },
  });
  controller.render();
  const settle = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };
  const clickSetRoot = () => dom.window.document.querySelector('[data-workspace-root-nudge-action="set-root"]')
    .dispatchEvent(new dom.window.Event('click', { bubbles: true }));

  clickSetRoot();
  await settle();
  assert.deepEqual(adopted, [], 'cancelled: no folder, nothing adopted');
  assert.ok(dom.window.document.querySelector('[data-workspace-root-nudge-action="set-root"]'), 'the line stays');

  pick = 'C:\\dev\\jenny';
  clickSetRoot();
  await settle();
  assert.deepEqual(adopted, [{ session_id: 's1' }], 'the chat the line was shown on goes in the new folder');
  assert.equal(state.sessions[0].project_id, 'project_ws');
  assert.equal(dom.window.document.getElementById('workspaceRootNudge'), null, 'no second "Use folder" step');
});
