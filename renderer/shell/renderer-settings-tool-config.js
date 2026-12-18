/* renderer/shell/renderer-settings-tool-config.js - the Tools page switch-field model.
 *
 * Split out of renderer-settings-support.js (which keeps re-exporting the surface): the built-in
 * switch fields, the normalizers for the backend's toolConfig payload and the render-time field list.
 * Loads after renderer-settings-field-descriptors.js, whose copy the built-in fields read.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsToolConfig = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  }

  function normalizeString(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  // The switch copy (label, help, detail) is written once, on the descriptors
  // (settings-tool-config-<key>); every reader of these fields still finds it here.
  const toolDescriptors = globalThis.rendererSettingsFieldDescriptors || (typeof require === 'function' ? require('./renderer-settings-field-descriptors.js') : null);
  const DEFAULT_TOOL_CONFIG_FIELDS = Object.freeze([
    {
      key: 'fileTools',
      fieldType: 'toggle',
      storage: 'config',
      default: true,
      configFlag: '',
      toolIds: Object.freeze(['read_file', 'write_file', 'edit_file', 'delete_file', 'glob_files', 'grep_search', 'list_dir', 'create_artifact']),
    },
    {
      key: 'richFiles',
      fieldType: 'toggle',
      storage: 'config',
      default: true,
      configFlag: 'tools_rich_files_enabled',
      toolIds: Object.freeze(['read_file']),
    },
    {
      key: 'dataset',
      fieldType: 'toggle',
      storage: 'config',
      default: true,
      configFlag: 'tools_dataset_enabled',
      toolIds: Object.freeze(['dataset_inspect', 'dataset_query']),
    },
    {
      key: 'imageRead',
      fieldType: 'toggle',
      storage: 'config',
      default: true,
      configFlag: 'tools_image_read_enabled',
      toolIds: Object.freeze(['read_file']),
    },
    {
      key: 'web',
      fieldType: 'toggle',
      storage: 'config',
      default: false,
      configFlag: 'tools_web_enabled',
      toolIds: Object.freeze(['web_search', 'fetch_url']),
    },
    {
      key: 'bash',
      fieldType: 'toggle',
      storage: 'config',
      default: true,
      configFlag: '',
      toolIds: Object.freeze(['run_command', 'run_temp_script', 'check_background_job', 'stop_background_job']),
    },
    {
      key: 'pythonRuntime',
      fieldType: 'toggle',
      storage: 'config',
      default: false,
      configFlag: 'tools_python_runtime_enabled',
      toolIds: Object.freeze(['python_execute']),
    },
    {
      key: 'computer',
      fieldType: 'toggle',
      storage: 'config',
      default: true,
      configFlag: 'tools_computer_use_enabled',
      toolIds: Object.freeze(['computer']),
    },
    {
      key: 'lsp',
      fieldType: 'toggle',
      storage: 'config',
      default: true,
      configFlag: 'tools_lsp_enabled',
      toolIds: Object.freeze(['lsp']),
    },
    {
      key: 'worktree',
      fieldType: 'toggle',
      storage: 'config',
      default: false,
      configFlag: 'tools_worktree_enabled',
      toolIds: Object.freeze(['worktree_list', 'worktree_create', 'worktree_select', 'worktree_delete']),
    },
    {
      key: 'subagents',
      fieldType: 'toggle',
      storage: 'config',
      default: true,
      configFlag: 'tools_subagents_enabled',
      toolIds: Object.freeze(['delegate']),
    },
  ].map((field) => {
    const copy = toolDescriptors.getSettingDescriptor('settings-tool-config-' + field.key).copy;
    return Object.freeze(Object.assign(field, { label: copy.label, helpText: copy.description, detail: copy.detail }));
  }));

  function readMetadataField(source, keys) {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(source, key)) {
        return source[key];
      }
    }
    return undefined;
  }

  function normalizeToolIds(value) {
    if (!Array.isArray(value)) {
      return [];
    }
    const ids = [];
    for (const entry of value) {
      const id = normalizeString(entry);
      if (id && !ids.includes(id)) {
        ids.push(id);
      }
    }
    return ids;
  }

  function cloneToolConfigField(field) {
    return {
      key: field.key,
      label: field.label,
      fieldType: field.fieldType,
      storage: field.storage,
      default: field.default === true,
      helpText: field.helpText,
      configFlag: field.configFlag,
      toolIds: [...(field.toolIds || [])],
    };
  }

  function hasControlCharacter(value) {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code < 32 || code === 127) {
        return true;
      }
    }
    return false;
  }

  function normalizeToolConfigField(rawField) {
    if (!isPlainObject(rawField)) {
      return null;
    }
    const key = normalizeString(rawField.key);
    if (!key || hasControlCharacter(key)) {
      return null;
    }
    const label = normalizeString(rawField.label);
    if (!label) return null;
    const fieldType = normalizeString(readMetadataField(rawField, ['fieldType', 'field_type'])) || 'toggle';
    const storage = normalizeString(rawField.storage) || 'config';
    if (fieldType !== 'toggle' || storage !== 'config') {
      return null;
    }
    if (
      Object.prototype.hasOwnProperty.call(rawField, 'default')
      && typeof rawField.default !== 'boolean'
    ) {
      return null;
    }
    return {
      key,
      label,
      fieldType,
      storage,
      default: rawField.default === true,
      helpText: normalizeString(readMetadataField(rawField, ['helpText', 'help_text'])),
      configFlag: normalizeString(readMetadataField(rawField, ['configFlag', 'config_flag'])),
      toolIds: normalizeToolIds(readMetadataField(rawField, ['toolIds', 'tool_ids'])),
    };
  }

  function normalizeToolConfigFields(fields) {
    return (Array.isArray(fields) ? fields : [])
      .map(normalizeToolConfigField)
      .filter(Boolean);
  }

  function normalizeToolConfig(toolConfig) {
    if (!isPlainObject(toolConfig)) {
      return { schemaVersion: 0, fields: [] };
    }
    const schemaVersion = Number(toolConfig.schemaVersion);
    return {
      schemaVersion: Number.isSafeInteger(schemaVersion) && schemaVersion >= 0 ? schemaVersion : 0,
      fields: normalizeToolConfigFields(toolConfig.fields),
    };
  }

  function getToolConfigFieldsForRender(featureState) {
    const normalizedConfig = normalizeToolConfig(featureState?.toolConfig);
    const fields = normalizedConfig.fields.length
      ? normalizedConfig.fields
      : DEFAULT_TOOL_CONFIG_FIELDS;
    return fields.map(cloneToolConfigField);
  }

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const COMPUTER_STEP_LIMIT_TOGGLE_ID = 'computerUseStepLimitToggle';
  const COMPUTER_STEP_LIMIT_DESCRIPTOR_ID = 'computerUseMaxStepsPerTurnInput';
  const COMPUTER_STEP_LIMIT_INITIAL = 60;

  function buildComputerStepLimitMarkup(options) {
    const opts = isPlainObject(options) ? options : {};
    const maxSteps = Number.isInteger(opts.maxSteps) && opts.maxSteps >= 1 && opts.maxSteps <= 1000 ? opts.maxSteps : null;
    const enabled = maxSteps !== null;
    const disabled = opts.disabled === true;
    const repaired = opts.repaired === true;
    const fieldBinding = opts.fieldBinding || globalThis.rendererSettingsFieldBinding
      || (typeof require === 'function' ? require('./renderer-settings-field-binding.js') : null);
    const descriptors = opts.fieldDescriptors || toolDescriptors;
    const descriptor = descriptors && typeof descriptors.getSettingDescriptor === 'function'
      ? descriptors.getSettingDescriptor(COMPUTER_STEP_LIMIT_DESCRIPTOR_ID)
      : null;
    if (!fieldBinding || typeof fieldBinding.renderToggleRow !== 'function' || !descriptor) return '';
    const escapeHtml = typeof opts.escapeHtml === 'function'
      ? opts.escapeHtml
      : ((globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : {})).escapeHtml || ((s) => String(s ?? '')));
    const offSummary = jt('settings.tools.computer.stepLimit.offSummary', 'No computer step limit');
    const summaryPrefix = !enabled
      ? '<span class="settings-field-meta" data-cu-step-limit-summary>' + escapeHtml(offSummary) + '</span>'
      : '';
    const repairReason = repaired
      ? jt('settings.tools.computer.stepLimit.repaired', 'The saved computer step limit was invalid and was reset to 60.')
      : '';
    const toggleRow = fieldBinding.renderToggleRow({
      id: COMPUTER_STEP_LIMIT_TOGGLE_ID,
      controlId: COMPUTER_STEP_LIMIT_TOGGLE_ID,
      label: jt('settings.tools.computer.stepLimit.label', 'Limit computer steps per turn'),
      help: jt('settings.tools.computer.stepLimit.help', 'Each computer action, including looking at a window or waiting, counts as one step. Other chat limits still apply. You can pause or stop at any time.'),
      checked: enabled,
      disabled,
      reason: repairReason,
      controlPrefixHtml: summaryPrefix,
      inventory: opts.inventory,
    });
    const maxRow = enabled && typeof fieldBinding.renderSettingRow === 'function'
      ? fieldBinding.renderSettingRow(descriptor, maxSteps, {
          sub: true,
          disabled,
          label: jt('settings.tools.computer.stepLimit.maxLabel', 'Maximum steps per turn'),
          help: '',
          inventory: opts.inventory,
        })
      : '';
    return '<div class="cu-step-limit-block" data-cu-step-limit-block'
      + ' data-cu-max-steps="' + (enabled ? String(maxSteps) : '') + '"'
      + ' data-cu-repaired="' + (repaired ? 'true' : 'false') + '"'
      + ' data-cu-disabled="' + (disabled ? 'true' : 'false') + '">'
      + toggleRow + maxRow + '</div>';
  }

  function syncComputerStepLimitBlock(host, options) {
    if (!host || typeof host.querySelector !== 'function') return false;
    const block = host.querySelector('[data-cu-step-limit-block]');
    if (!block) return false;
    const opts = isPlainObject(options) ? options : {};
    const maxSteps = Number.isInteger(opts.maxSteps) && opts.maxSteps >= 1 && opts.maxSteps <= 1000 ? opts.maxSteps : null;
    const enabled = maxSteps !== null;
    const disabled = opts.disabled === true;
    const repaired = opts.repaired === true;
    const doc = host.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const active = doc && doc.activeElement;
    const activeId = active && active.id ? String(active.id) : '';
    // Keep live numeric draft intact while the owner is actively typing in the max-steps input.
    if (activeId === COMPUTER_STEP_LIMIT_DESCRIPTOR_ID && enabled) return false;
    const nextMax = enabled ? String(maxSteps) : '';
    const nextRepaired = repaired ? 'true' : 'false';
    const nextDisabled = disabled ? 'true' : 'false';
    const toggleSwitch = block.querySelector('#' + COMPUTER_STEP_LIMIT_TOGGLE_ID + 'Switch');
    const toggleMatches = !toggleSwitch || (toggleSwitch.getAttribute('aria-checked') === (enabled ? 'true' : 'false'));
    if (block.getAttribute('data-cu-max-steps') === nextMax
      && block.getAttribute('data-cu-repaired') === nextRepaired
      && block.getAttribute('data-cu-disabled') === nextDisabled
      && toggleMatches) {
      return false;
    }
    const markup = buildComputerStepLimitMarkup(opts);
    if (!markup) return false;
    const wrapper = doc && typeof doc.createElement === 'function' ? doc.createElement('div') : null;
    if (!wrapper) return false;
    wrapper.innerHTML = markup;
    const nextBlock = wrapper.firstElementChild;
    if (!nextBlock || !block.parentNode) return false;
    block.parentNode.replaceChild(nextBlock, block);
    if (activeId === COMPUTER_STEP_LIMIT_TOGGLE_ID + 'Switch') {
      const nextSwitch = nextBlock.querySelector('#' + COMPUTER_STEP_LIMIT_TOGGLE_ID + 'Switch');
      if (nextSwitch && typeof nextSwitch.focus === 'function') nextSwitch.focus();
    }
    return true;
  }

  return {
    COMPUTER_STEP_LIMIT_DESCRIPTOR_ID,
    COMPUTER_STEP_LIMIT_INITIAL,
    COMPUTER_STEP_LIMIT_TOGGLE_ID,
    DEFAULT_TOOL_CONFIG_FIELDS,
    buildComputerStepLimitMarkup,
    syncComputerStepLimitBlock,
    normalizeToolConfig,
    normalizeToolConfigFields,
    getToolConfigFieldsForRender,
  };
});
