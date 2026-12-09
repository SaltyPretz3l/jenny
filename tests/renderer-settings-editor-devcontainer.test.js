// new-test-file: the Settings > Editor "Dev containers" switch (row 224 slice D4), a new settings module with its own descriptor.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const editorSection = require('../renderer/shell/renderer-settings-editor-section');
const devcontainer = require('../renderer/shell/renderer-settings-editor-devcontainer');
const descriptors = require('../renderer/shell/renderer-settings-field-descriptors');
const ideState = require('../renderer/features/renderer-ide-state');
const { withGlobals, withGlobalsAsync, makeContainer, flush, listen } = require('./helpers/settings-editor-section-harness');

const TOGGLE = 'editorDevcontainerAgentCommandsToggle';

test('the switch is a workspaceIde preference, off by default, with its words', () => {
  const descriptor = descriptors.getSettingDescriptor(TOGGLE);
  assert.deepEqual([descriptor.sectionId, descriptor.adapterId, descriptor.key, descriptor.kind, descriptor.default],
    ['editor', 'workspaceIde', 'devcontainerAgentCommands', 'boolean', false]);
  assert.equal(descriptor.copy.label, 'Run agent commands in the dev container');
  assert.equal(descriptor.copy.description,
    'When a project’s dev container is open, commands Jenny runs for the model start inside it. Each command still asks for approval. Off: they run on this PC.');
  // A second registration leaves the table as it is.
  devcontainer.ensureDescriptor(descriptors);
  assert.equal(descriptors.listSettingDescriptors({ adapterId: 'workspaceIde' }).filter((d) => d.id === TOGGLE).length, 1);
});

test('the Dev containers group follows the language server and debugger groups and holds the switch', () => {
  withGlobals(() => {
    const { container } = makeContainer();
    editorSection.renderEditorSection({ container, ide: {} });
    const groups = [...container.querySelectorAll('.settings-group')].map((g) => g.getAttribute('data-editor-group'));
    assert.deepEqual(groups.slice(-3), ['language-servers', 'debug-adapters', 'dev-containers']);
    const group = container.querySelector('[data-editor-group="dev-containers"]');
    assert.equal(group.firstElementChild.textContent, 'Dev containers');
    const toggle = group.querySelector(`[data-inv-toggle="${TOGGLE}"]`);
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    assert.match(group.textContent, /Run agent commands in the dev container/);
    assert.match(group.textContent, /Off: they run on this PC\./);
  });
});

test('a stored true shows the switch on', () => {
  withGlobals(() => {
    const { container } = makeContainer();
    editorSection.renderEditorSection({ container, ide: { devcontainerAgentCommands: true } });
    assert.equal(container.querySelector(`[data-inv-toggle="${TOGGLE}"]`).getAttribute('aria-checked'), 'true');
  });
});

test('turning the switch on is written as one narrow patch and projected after the acknowledgement', async () => {
  await withGlobalsAsync(async () => {
    const { dom, container } = makeContainer();
    globalThis.window = dom.window;
    const patches = [];
    dom.window.jennyShell = {
      workspaceIde: {
        async getState() { return {}; },
        async updateSettings(patch) { patches.push(patch); return { updated: true, ...patch }; },
      },
    };
    const state = { ui: { ide: ideState.createIdeUiState() } };
    editorSection.renderEditorSection({ container, ide: state.ui.ide });
    editorSection.bindEditorSection({ container, state, renderSettings: () => {}, registerListener: listen });
    container.dispatchEvent(new dom.window.CustomEvent('inv-toggle-change', { bubbles: true, detail: { id: TOGGLE, checked: true } }));
    await flush();
    assert.deepEqual(patches, [{ devcontainerAgentCommands: true }]);
    assert.equal(state.ui.ide.devcontainerAgentCommands, true);
  });
});

test('a refused write keeps the switch off', async () => {
  await withGlobalsAsync(async () => {
    const { dom, container } = makeContainer();
    globalThis.window = dom.window;
    dom.window.jennyShell = {
      workspaceIde: { async getState() { return {}; }, async updateSettings() { return { updated: false, code: 'config_write_blocked' }; } },
    };
    const state = { ui: { ide: ideState.createIdeUiState() } };
    editorSection.renderEditorSection({ container, ide: state.ui.ide });
    editorSection.bindEditorSection({ container, state, renderSettings: () => {}, registerListener: listen });
    container.dispatchEvent(new dom.window.CustomEvent('inv-toggle-change', { bubbles: true, detail: { id: TOGGLE, checked: true } }));
    await flush();
    assert.equal(state.ui.ide.devcontainerAgentCommands, false);
  });
});
