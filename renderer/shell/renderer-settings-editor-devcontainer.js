/* renderer/shell/renderer-settings-editor-devcontainer.js
 *
 * The "Dev containers" group of the Settings Editor section (row 224 D4): one switch, whether the
 * commands Jenny runs for the model start inside the project's open dev container. The switch is
 * the workspaceIde preference `devcontainerAgentCommands` (default off), declared with its words
 * here so the section draws it like every other row and saves it through the same coordinator.
 * ensureDescriptor() registers it once; the section calls it before it lists the editor rows. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsEditorDevcontainer = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const KEY = 'devcontainerAgentCommands';
  const ID = 'editorDevcontainerAgentCommandsToggle';

  // Registers the switch's descriptor on the descriptor table (a table that already has it is left alone).
  function ensureDescriptor(descriptors) {
    if (!descriptors || typeof descriptors.defineSettingDescriptor !== 'function' || descriptors.getSettingDescriptor(ID)) return;
    descriptors.defineSettingDescriptor({
      id: ID, sectionId: 'editor', kind: 'boolean', adapterId: 'workspaceIde', key: KEY, default: false,
      copy: {
        label: jt('settings.editor.devcontainer.agentCommands.label', 'Run agent commands in the dev container'),
        description: jt('settings.editor.devcontainer.agentCommands.help', 'When a project’s dev container is open, commands Jenny runs for the model start inside it. Each command still asks for approval. Off: they run on this PC.'),
        keywords: [jt('settings.editor.devcontainer.keyword', 'dev container'), 'docker', 'devcontainer'],
      },
    });
  }

  function loadDescriptors() {
    return globalThis.rendererSettingsFieldDescriptors || (typeof require === 'function' ? require('./renderer-settings-field-descriptors') : null);
  }

  // The group's rows: the one switch, drawn from its descriptor (`byKey`) and the section's form.
  function rows({ binding, descriptors, byKey, form }) {
    return byKey[KEY] ? [binding.renderSettingRow(byKey[KEY], descriptors.normalizeSettingValue(byKey[KEY], form[KEY]))] : [];
  }

  // Registered at load (the descriptor table loads first) so search and the preference sync know the key
  // before the Editor section is ever drawn.
  ensureDescriptor(loadDescriptors());

  return { KEY, ID, ensureDescriptor, rows, heading: () => jt('settings.editor.devcontainer.heading', 'Dev containers') };
});
