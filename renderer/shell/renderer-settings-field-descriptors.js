/**
 * renderer/shell/renderer-settings-field-descriptors.js
 *
 * One frozen descriptor per Settings preference (docs/plans/settings-cohesion/
 * SETTINGS_CONTROL_CONTRACT.md §2). A descriptor is presentation plus a
 * reference to its persistence owner: kind, control, default, validation,
 * copy, and the adapter/key it writes through. Operational choices (write,
 * acknowledgement, rollback) live in renderer-settings-field-binding.js.
 *
 * Rules: hydration normalizes (normalizeSettingValue never clamps; an
 * out-of-range stored value falls back to the default), edits validate
 * (validateSettingValue rejects, never coerces). `searchOnly` descriptors
 * mirror controls a schema still generates (Advanced engine tuning, Runtime
 * limits) so search reaches them; the schema keeps the bounds authority.
 *
 * Pure data: no DOM, no bridge, no requires of shell modules.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsFieldDescriptors = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const KINDS = Object.freeze(['boolean', 'enum', 'integer', 'decimal', 'optionalInteger', 'text']);
  const CONTROLS = Object.freeze(['toggle', 'segmented', 'select', 'number', 'optionalNumber', 'choice', 'text']);
  const SEGMENTED_MAX_OPTIONS = 4;

  function isRecord(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
  function isFiniteNumber(value) { return typeof value === 'number' && Number.isFinite(value); }
  /* Option lists that only exist at runtime ('source:<name>': palettes, installed
   * models, languages) are registered by the section that owns the list, so
   * validation, coercion and the "Default:" label read the same list the
   * control renders. Static option arrays win; an unregistered source is null. */
  const OPTION_SOURCES = new Map();
  function registerOptionSource(name, provider) {
    if (typeof name !== 'string' || !name) throw new TypeError('registerOptionSource(name, provider): name is required');
    if (typeof provider !== 'function' && !Array.isArray(provider)) throw new TypeError(`registerOptionSource("${name}"): provider must be a function or an array`);
    OPTION_SOURCES.set(name, provider);
  }
  function resolveSettingOptions(descriptor) {
    if (Array.isArray(descriptor.options)) return descriptor.options;
    const source = typeof descriptor.options === 'string' && descriptor.options.startsWith('source:') ? OPTION_SOURCES.get(descriptor.options.slice('source:'.length)) : null;
    const list = typeof source === 'function' ? source() : source;
    return Array.isArray(list) ? list : null;
  }
  function flattenSettingOptions(options) {
    if (!Array.isArray(options)) return null;
    return options.flatMap((item) => (item && Array.isArray(item.options)
      ? item.options.filter(Boolean).map((child) => ({ group: String(item.label || ''), value: child.value, label: child.label }))
      : (item ? [{ group: '', value: item.value, label: item.label }] : [])));
  }
  function optionValues(descriptor) {
    const options = flattenSettingOptions(resolveSettingOptions(descriptor));
    return options ? options.map((option) => String(option.value)) : null;
  }

  /* Control by value type (contract §3): boolean -> toggle; enum with 2-4
   * static options -> segmented, otherwise select; numbers -> number input;
   * optionalInteger -> empty-means-off number; text -> text field. */
  function resolveControlKind(descriptor) {
    switch (descriptor.kind) {
      case 'boolean': return 'toggle';
      case 'enum': {
        const values = optionValues(descriptor);
        return values && values.length <= SEGMENTED_MAX_OPTIONS ? 'segmented' : 'select';
      }
      case 'integer':
      case 'decimal': return 'number';
      case 'optionalInteger': return 'optionalNumber';
      default: return 'text';
    }
  }

  function inRange(descriptor, value) {
    const v = descriptor.validation;
    if (isFiniteNumber(v.min) && value < v.min) return false;
    if (isFiniteNumber(v.max) && value > v.max) return false;
    return true;
  }

  /* Hydration: total, never clamps. A value the schema would not produce
   * resolves to the default (engine tuning drops out-of-range overrides the
   * same way), so a stale record can never render as an invalid edit. */
  function normalizeSettingValue(descriptor, raw) {
    const d = descriptor;
    switch (d.kind) {
      case 'boolean': return typeof raw === 'boolean' ? raw : d.default;
      case 'enum': {
        const values = optionValues(d);
        if (raw == null) return d.default;
        if (values) return values.includes(String(raw)) ? raw : d.default;
        return typeof raw === 'string' || typeof raw === 'number' ? raw : d.default;
      }
      case 'integer': return Number.isInteger(raw) && inRange(d, raw) ? raw : d.default;
      case 'decimal': return isFiniteNumber(raw) && inRange(d, raw) ? raw : d.default;
      case 'optionalInteger':
        if (raw === d.offValue) return d.offValue;
        return Number.isInteger(raw) && inRange(d, raw) ? raw : d.default;
      default: return typeof raw === 'string' ? raw : d.default;
    }
  }

  function invalidNumberMessage(descriptor, integer) {
    const v = descriptor.validation;
    const shown = (bound) => (isFiniteNumber(bound) ? Number((bound / descriptor.presentation.scale).toFixed(6)) : '');
    const params = { min: shown(v.min), max: shown(v.max) };
    return integer
      ? jt('runtime.limits.fieldError', 'Enter a whole number from {min} to {max}.', params)
      : jt('settings.field.invalidNumber', 'Enter a number from {min} to {max}.', params);
  }

  /* Edit validation: rejects, never coerces. Returns { ok, value } or { ok:false, error }. */
  function validateSettingValue(descriptor, value) {
    const d = descriptor;
    const reject = (error) => ({ ok: false, error });
    switch (d.kind) {
      case 'boolean':
        return typeof value === 'boolean' ? { ok: true, value } : reject(jt('settings.field.invalidOption', 'Choose one of the listed options.'));
      case 'enum': {
        const values = optionValues(d);
        if (values ? values.includes(String(value)) : (typeof value === 'string' && value !== '')) return { ok: true, value };
        return reject(jt('settings.field.invalidOption', 'Choose one of the listed options.'));
      }
      case 'integer':
        return Number.isInteger(value) && inRange(d, value) ? { ok: true, value } : reject(invalidNumberMessage(d, true));
      case 'decimal':
        return isFiniteNumber(value) && inRange(d, value) ? { ok: true, value } : reject(invalidNumberMessage(d, false));
      case 'optionalInteger':
        if (value === d.offValue) return { ok: true, value };
        return Number.isInteger(value) && inRange(d, value) ? { ok: true, value } : reject(invalidNumberMessage(d, true));
      default:
        if (typeof value !== 'string') return reject(jt('settings.field.invalidOption', 'Choose one of the listed options.'));
        if (isFiniteNumber(d.validation.maxLength) && value.length > d.validation.maxLength) {
          return reject(jt('settings.field.tooLong', 'Keep it under {max} characters.', { max: d.validation.maxLength }));
        }
        return { ok: true, value };
    }
  }

  /* "Modified" follows the owner's storage semantics (contract §2): a null
   * default means "override present"; otherwise the normalized value differs
   * from the default. Booleans carry no meta but still answer truthfully. */
  function isSettingModified(descriptor, value, liveDefault) {
    if (descriptor.defaultSource === 'adapter') {
      return liveDefault != null && normalizeSettingValue(descriptor, value) !== liveDefault;
    }
    if (descriptor.default === null) return value != null && value !== '';
    return normalizeSettingValue(descriptor, value) !== descriptor.default;
  }

  /* Meta text for the title line. `liveDefault` lets an adapter-sourced
   * default (Runtime limits) be described once the adapter has hydrated it. */
  function describeSettingDefaultValue(descriptor, liveDefault) {
    const d = descriptor;
    if (d.kind === 'boolean' || d.noMeta) return '';
    const value = d.defaultSource === 'adapter' ? liveDefault : d.default;
    if (value == null || (d.kind === 'text' && value === '')) return d.defaultLabel || '';
    const options = flattenSettingOptions(resolveSettingOptions(d));
    const option = options ? options.find((entry) => String(entry.value) === String(value)) : null;
    if (option) return option.label;
    const choice = d.presentation.choices.find((entry) => entry.value === value);
    if (choice) return choice.label;
    if (value === d.offValue && d.presentation.offLabel) return d.presentation.offLabel;
    const shown = typeof value === 'number' ? Number((value / d.presentation.scale).toFixed(6)) : value;
    return String(shown) + (d.presentation.unit ? ' ' + d.presentation.unit : '');
  }

  const REGISTRY = new Map();

  function defineSettingDescriptor(spec) {
    if (!isRecord(spec)) throw new TypeError('defineSettingDescriptor(spec): spec must be an object');
    const id = String(spec.id || '').trim();
    if (!id) throw new TypeError('defineSettingDescriptor: id is required');
    if (REGISTRY.has(id)) throw new TypeError(`defineSettingDescriptor("${id}"): duplicate id`);
    if (!KINDS.includes(spec.kind)) throw new TypeError(`defineSettingDescriptor("${id}"): unknown kind "${spec.kind}"`);
    if (!spec.sectionId) throw new TypeError(`defineSettingDescriptor("${id}"): sectionId is required`);
    if (spec.kind === 'enum' && !(Array.isArray(spec.options) || /^source:[a-zA-Z]+$/.test(String(spec.options)))) {
      throw new TypeError(`defineSettingDescriptor("${id}"): enum needs options or 'source:<name>'`);
    }
    if (spec.kind === 'optionalInteger' && spec.offValue === undefined) throw new TypeError(`defineSettingDescriptor("${id}"): optionalInteger needs offValue`);
    if (spec.control && !CONTROLS.includes(spec.control)) throw new TypeError(`defineSettingDescriptor("${id}"): unknown control "${spec.control}"`);
    if (spec.control && !spec.controlReason) throw new TypeError(`defineSettingDescriptor("${id}"): a control override needs controlReason`);
    if (!spec.adapterId || !spec.key) throw new TypeError(`defineSettingDescriptor("${id}"): adapterId and key are required`);
    const defaultSource = spec.defaultSource === 'adapter' ? 'adapter' : 'static';
    if (defaultSource === 'static' && spec.default === undefined) throw new TypeError(`defineSettingDescriptor("${id}"): default is required`);
    if (defaultSource === 'static' && spec.default === null && !spec.defaultLabel && !spec.noMeta) {
      throw new TypeError(`defineSettingDescriptor("${id}"): a null default needs defaultLabel`);
    }
    const copy = spec.copy === undefined ? 'field-copy:' + id : spec.copy;
    if (!(typeof copy === 'string' && copy.startsWith('field-copy:')) && !(isRecord(copy) && copy.label)) {
      throw new TypeError(`defineSettingDescriptor("${id}"): copy must be 'field-copy:<id>' or { label, description }`);
    }
    const presentation = Object.assign({ unit: '', presets: [], offLabel: '', choices: [], scale: 1 }, isRecord(spec.presentation) ? spec.presentation : {});
    if (!isFiniteNumber(presentation.scale) || presentation.scale <= 0) throw new TypeError(`defineSettingDescriptor("${id}"): scale must be a finite number greater than zero`);
    const descriptor = Object.freeze({
      id,
      sectionId: String(spec.sectionId),
      kind: spec.kind,
      controlId: String(spec.controlId || id),
      control: spec.control || resolveControlKind(spec),
      controlReason: spec.controlReason ? String(spec.controlReason) : '',
      default: spec.default === undefined ? null : spec.default,
      defaultLabel: spec.defaultLabel ? String(spec.defaultLabel) : '',
      defaultSource,
      noMeta: spec.noMeta === true,
      lockWhileSaving: spec.lockWhileSaving !== false, // false: the control stays usable while its save is in flight (the next write queues)
      options: Array.isArray(spec.options) ? Object.freeze(spec.options.map((option) => Object.freeze({ value: option.value, label: String(option.label == null ? option.value : option.label) }))) : (spec.options || null),
      validation: Object.freeze(Object.assign({}, isRecord(spec.validation) ? spec.validation : {})),
      presentation: Object.freeze(presentation),
      offValue: spec.offValue,
      copy: typeof copy === 'string' ? copy : Object.freeze({ label: String(copy.label), description: String(copy.description || ''), detail: String(copy.detail || ''), keywords: Object.freeze(Array.isArray(copy.keywords) ? copy.keywords.slice() : []) }),
      adapterId: String(spec.adapterId), key: String(spec.key),
      disabledReason: spec.disabledReason || '', restartRequired: spec.restartRequired === true, managedBy: spec.managedBy ? String(spec.managedBy) : '', // row 193: a string or function (empty = usable); a change waits for a restart; the reason a setting is read-only
      searchOnly: spec.searchOnly === true,
      enabledWhen: spec.enabledWhen ? String(spec.enabledWhen) : '', // a condition the row's page tests: greyed out, never hidden
    });
    REGISTRY.set(id, descriptor);
    return descriptor;
  }

  function getSettingDescriptor(id) {
    return REGISTRY.get(String(id == null ? '' : id)) || null;
  }

  function getSettingDescriptorByControlId(controlId) {
    const wanted = String(controlId == null ? '' : controlId);
    if (!wanted) return null;
    for (const descriptor of REGISTRY.values()) {
      if (descriptor.controlId === wanted) return descriptor;
    }
    return null;
  }

  function listSettingDescriptors(filter) {
    const f = isRecord(filter) ? filter : {};
    const out = [];
    for (const descriptor of REGISTRY.values()) {
      if (f.sectionId && descriptor.sectionId !== f.sectionId) continue;
      if (f.adapterId && descriptor.adapterId !== f.adapterId) continue;
      if (f.searchOnly !== undefined && descriptor.searchOnly !== f.searchOnly) continue;
      out.push(descriptor);
    }
    return out;
  }

  /* Search projection for descriptors that carry their own copy. Descriptors
   * that reference a field-copy entry are already in the legacy copy map;
   * renderer-settings-field-copy.js unions the two and dedupes by id. */
  function listDescriptorCopyEntries() {
    const out = [];
    for (const descriptor of REGISTRY.values()) {
      if (typeof descriptor.copy === 'string') continue;
      out.push({
        id: descriptor.controlId,
        label: descriptor.copy.label,
        description: descriptor.copy.description,
        sectionId: descriptor.sectionId,
        keywords: descriptor.copy.keywords.slice(),
      });
    }
    return out;
  }

  // ── Descriptor table ─────────────────────────────────────────────────────
  // Slice ownership: the settings-cohesion descriptor assignments plan.
  const def = defineSettingDescriptor;
  // A source-backed list resolves after this table is built, so its 2-4 presets name the control here.
  const SOURCE_SEGMENTED = 'source-backed:2-4-presets';
  const bool = (id, sectionId, adapterId, key, dflt, extra) => def(Object.assign({ id, sectionId, kind: 'boolean', adapterId, key, default: dflt }, extra || {}));
  // Units show in number boxes, Revert buttons and quick picks, so translators see them too.
  const UNIT = Object.freeze({ sec: jt('settings.unit.sec', 'sec'), min: jt('settings.unit.min', 'min'), kb: jt('settings.unit.kb', 'KB'), mb: jt('settings.unit.mb', 'MB'), gb: jt('settings.unit.gb', 'GB') });
  // A saved pause length that is not on the list is worded like the listed ones.
  const guardMinutesLabel = (n) => jt('settings.unattendedGuard.choice.minutes', '{n} min', { n });

  // Permissions (chatUi scalars); then Tools (tool config, web search, command sandbox)
  def({ id: 'safetyModeSelect', sectionId: 'permissions', kind: 'enum', default: 'normal', adapterId: 'chatUi', key: 'safetyMode',
    options: [{ value: 'normal', label: jt('settings.safetyMode.option.normal', 'Normal') }, { value: 'strict', label: jt('settings.safetyMode.option.strict', 'Strict') }, { value: 'paranoid', label: jt('settings.safetyMode.option.paranoid', 'Paranoid') }] });
  def({ id: 'defaultRunModeSelect', sectionId: 'permissions', kind: 'enum', default: 'ask', adapterId: 'chatUi', key: 'defaultRunMode',
    options: [{ value: 'ask', label: jt('composer.runMode.ask', 'Ask') }, { value: 'auto', label: jt('composer.runMode.auto', 'Auto') }, { value: 'plan', label: jt('composer.runMode.plan', 'Plan') }] });
  def({ id: 'unattendedGuardMinutesInput', sectionId: 'permissions', kind: 'optionalInteger', default: 0, offValue: 0, control: 'choice', controlReason: 'row-standard:off-capable-dropdown', adapterId: 'chatUi', key: 'unattendedGuardMinutes',
    validation: { min: 1, max: 120, step: 1 }, presentation: { unit: UNIT.min, offLabel: jt('settings.unattendedGuard.choice.never', 'Never'), choiceLabel: guardMinutesLabel,
      choices: [5, 10, 15, 30].map((n) => ({ value: n, label: guardMinutesLabel(n) })).concat([
        { value: 60, label: jt('settings.unattendedGuard.choice.oneHour', '1 hour') }, { value: 120, label: jt('settings.unattendedGuard.choice.twoHours', '2 hours') },
      ]) } });
  def({ id: 'autoApproveStreakCapInput', sectionId: 'permissions', kind: 'optionalInteger', offValue: 0, default: 1000, adapterId: 'chatUi', key: 'autoApproveStreakCap', validation: { min: 1, max: 10000, step: 1 }, presentation: { offLabel: jt('settings.field.noLimit', 'No limit') } });
  // Tool toggles: the only place their copy is written (renderer-settings-support.js reads label, help and detail here).
  const TOOL_COPY = {
    imageRead: [jt('settings.tools.imageRead.label', 'Image and PDF page reads'), jt('settings.tools.imageRead.description', 'Let the model look at images and PDF pages.')],
    fileTools: [jt('settings.tools.fileTools.label', 'File tools'), jt('settings.tools.fileTools.description', 'Read, write, edit and search files in the workspace.')],
    richFiles: [jt('settings.tools.richFiles.label', 'Rich file reading'), jt('settings.tools.richFiles.description', 'Open PDFs, spreadsheets, documents, slides and notebooks as structured content.')],
    dataset: [jt('settings.tools.dataset.label', 'Data file queries'), jt('settings.tools.dataset.description', 'Let the model inspect and query large CSV, Parquet, JSON, Excel and SQLite files in the project with read-only SQL.'), jt('settings.tools.dataset.detail', 'Windows only. The first query sets up Jenny\'s Python runtime: about 94 MB, up to ten minutes. Python execution does not need to be on.')],
    web: [jt('settings.tools.web.label', 'Web tools'), jt('settings.tools.web.description', 'Search the web and fetch pages.')],
    pythonRuntime: [jt('settings.tools.pythonRuntime.label', 'Python execution'), jt('settings.tools.pythonRuntime.description', 'Run Python with Jenny\'s file access. Asks first, except in Auto in a project.'), jt('settings.tools.pythonRuntime.detail', 'Resource-bounded, but not a filesystem or network sandbox.')],
    worktree: [jt('settings.tools.worktree.label', 'Worktree tools'), jt('settings.tools.worktree.description', 'Create and switch isolated Git worktrees.')],
    subagents: [jt('settings.tools.subagents.label', 'Delegated research'), jt('settings.tools.subagents.description', 'Hand repository research to helper tasks; on Auto with a cloud model, a helper can also make a change in its own worktree. Adds model cost and time.')],
    bash: [jt('settings.tools.bash.label', 'Terminal commands'), jt('settings.tools.bash.description', 'Run shell commands in the workspace.')],
    computer: [jt('settings.tools.computer.label', 'Let chats use the computer'), jt('settings.tools.computer.description', 'Each chat still turns Computer on itself, and you answer every program it asks for.')],
    lsp: [jt('settings.tools.lsp.label', 'Code intelligence'), jt('settings.tools.lsp.description', 'Read-only diagnostics, symbols and definitions from language servers.')],
  };
  [['imageRead', true], ['fileTools', true], ['richFiles', true], ['dataset', true], ['web', false], ['pythonRuntime', false], ['worktree', false], ['subagents', true], ['bash', true], ['computer', true], ['lsp', true]].forEach(([key, dflt]) => {
    bool('settings-tool-config-' + key, 'tools', 'features', 'toolConfig.' + key, dflt, { lockWhileSaving: false, copy: { label: TOOL_COPY[key][0], description: TOOL_COPY[key][1], detail: TOOL_COPY[key][2] } });
  });
  def({ id: 'computerUseMaxStepsPerTurnInput', sectionId: 'tools', kind: 'optionalInteger', offValue: null, default: null, control: 'number', controlReason: 'row-258:explicit-toggle-owns-off', adapterId: 'features', key: 'computerUseMaxStepsPerTurn',
    defaultLabel: jt('settings.tools.computer.stepLimit.offSummary', 'No computer step limit'), validation: { min: 1, max: 1000, step: 1 }, presentation: { offLabel: jt('settings.tools.computer.stepLimit.offSummary', 'No computer step limit') },
    copy: { label: jt('settings.tools.computer.stepLimit.label', 'Limit computer steps per turn'), description: jt('settings.tools.computer.stepLimit.help', 'Each computer action, including looking at a window or waiting, counts as one step. Other chat limits still apply. You can pause or stop at any time.'), keywords: ['computer', 'step', 'steps', 'limit', 'turn', 'maximum'] } });
  def({ id: 'webSearchProviderSelect', sectionId: 'tools', kind: 'enum', default: 'duckduckgo', adapterId: 'features', key: 'webSearch.provider', options: 'source:webSearchProviders',
    copy: { label: jt('settings.tools.webSearch.providerLabel', 'Search provider'), description: jt('settings.tools.webSearch.providerHelp', 'DuckDuckGo needs no setup.') } });
  def({ id: 'webSearchSearxngUrlField', sectionId: 'tools', kind: 'text', default: '', adapterId: 'features', key: 'webSearch.searxngUrl',
    copy: { label: jt('settings.tools.webSearch.searxngUrlLabel', 'SearXNG instance URL'), description: jt('settings.tools.webSearch.providerHelp', 'DuckDuckGo needs no setup.') } });
  bool('commandSandboxEnabled', 'tools', 'commandSandbox', 'enabled', false, { copy: { label: jt('settings.commandSandbox.rowLabel', 'Run commands in a sandbox'), description: jt('settings.commandSandbox.rowHelp', 'A disposable copy with no network. Needs Docker.') } });
  // Row 106: the main process owns the default (fresh profiles synced, older enabled ones copy), so no Modified/Revert.
  def({ id: 'commandSandboxMode', sectionId: 'tools', kind: 'enum', default: 'synced', noMeta: true, adapterId: 'commandSandboxMode', key: 'mode',
    options: [{ value: 'copy', label: jt('settings.commandSandbox.modeCopy', 'Isolated copy') }, { value: 'synced', label: jt('settings.commandSandbox.modeSynced', 'Synced workspace') }],
    copy: { label: jt('settings.commandSandbox.modeLabel', 'Where commands run'), description: jt('settings.commandSandbox.modeHelp', 'Run commands on a throwaway copy, or let them change your files after a restore point.') } });

  // Models
  bool('modelStartupLoadToggle', 'models', 'engines', 'startupModelLoad', true);
  bool('chatgptModelsEnabledToggle', 'models', 'cloudModels', 'chatgptEnabled', true, { copy: { label: jt('settings.cloudModels.chatgptShowLabel', 'Show ChatGPT models in Composer'), description: jt('settings.cloudModels.chatgptShowHelp', 'Turning it off keeps you signed in.') } });

  // Context (session runtime preferences and managed feature flags)
  bool('contextIncludePersonalityToggle', 'context', 'runtimePreferences', 'contextPreferences.includePersonality', true);
  bool('contextIncludeMemoryToggle', 'context', 'runtimePreferences', 'contextPreferences.includeMemory', true);
  bool('contextMemoryOptOutToggle', 'context', 'runtimePreferences', 'contextPreferences.memoryOptOut', false);
  bool('contextCompactionToggle', 'context', 'features', 'featureFlags.context_compaction', true);
  // Summary guidance saves through the compaction tuning transaction (services/model-tuning-service.js), not the feature settings.
  def({ id: 'compactionPromptField', sectionId: 'context', kind: 'text', default: '', adapterId: 'compactionTuning', key: 'customPrompt', validation: { maxLength: 20000 }, defaultLabel: jt('settings.field.defaultNone', 'None') });

  // Skills (hosted by Extensions)
  // Off by default: services/shell-config-normalizers.js seeds userEnabled/projectEnabled false.
  bool('skillsUserToggle', 'skills', 'skills', 'userEnabled', false);
  bool('skillsProjectToggle', 'skills', 'skills', 'projectEnabled', false);
  def({ id: 'skillsAutoIndexToggle', sectionId: 'skills', kind: 'enum', default: 'auto', adapterId: 'skills', key: 'autoIndex',
    options: [{ value: 'auto', label: jt('settings.advanced.auto', 'Auto') }, { value: 'on', label: jt('common.on', 'On') }, { value: 'off', label: jt('common.off', 'Off') }],
    copy: { label: jt('skills.settings.autoChoose', 'Let Jenny choose skills automatically'), description: jt('skills.autoIndex.description', 'Adds a short skill index to every turn (~900 tokens). Auto: on for cloud models, off for local models.') } });

  // Appearance (renderer-local appearance store, chatUi scalars, windowUi zoom, managed spellcheck flag)
  def({ id: 'appearanceThemeBundleSelect', sectionId: 'appearance', kind: 'enum', default: 'jenny-default', noMeta: true, adapterId: 'appearance', key: 'themeBundleId', options: 'source:themeBundles' });
  def({ id: 'appearancePaletteSelect', sectionId: 'appearance', kind: 'enum', default: 'slate', adapterId: 'appearance', key: 'paletteId', options: 'source:palettes' });
  bool('appearanceFollowSystemThemeToggle', 'appearance', 'appearance', 'followSystemTheme', true, { copy: { label: jt('settings.appearance.followSystemTheme.label', 'Follow system light/dark theme'), description: jt('settings.appearance.followSystemTheme.description', 'Automatically switch between Slate (dark) and Chalk (light) to match your OS theme. Picking a palette turns this off.'), keywords: ['system', 'theme', jt('settings.fieldCopy.appearancePaletteSelect.keywords.darkMode', 'dark mode'), jt('settings.fieldCopy.appearancePaletteSelect.keywords.lightMode', 'light mode'), 'slate', 'chalk'] } });
  def({ id: 'appearanceTypographySelect', sectionId: 'appearance', kind: 'enum', default: 'technical', adapterId: 'appearance', key: 'typographyId', options: 'source:typography' });
  def({ id: 'appearanceFontScaleSelect', sectionId: 'appearance', kind: 'enum', default: 'default', adapterId: 'appearance', key: 'fontScaleId', options: 'source:fontScales', control: 'segmented', controlReason: SOURCE_SEGMENTED });
  def({ id: 'appearanceChatWidthSelect', sectionId: 'chat', kind: 'enum', default: 'standard', adapterId: 'appearance', key: 'chatWidthId', options: 'source:chatWidths', control: 'segmented', controlReason: SOURCE_SEGMENTED });
  def({ id: 'appearanceSurfaceEffectSelect', sectionId: 'appearance', kind: 'enum', default: 'none', adapterId: 'appearance', key: 'surfaceEffectId', options: 'source:surfaceEffects' });
  bool('appearanceComposerHoloToggle', 'appearance', 'appearance', 'composerHoloId', true);
  bool('appearanceStartupAnimationToggle', 'appearance', 'appearance', 'startupAnimation', true);
  bool('appearanceTitlebarLoadToggle', 'general', 'appearance', 'titlebarLoad', true);
  bool('appearanceArtifactAutoOpenToggle', 'chat', 'appearance', 'artifactAutoOpen', true);
  // Row 59 checkpoint 6: shell-config performanceTelemetry through window.jennyShell.performance (wire names).
  bool('performanceShowCounterToggle', 'general', 'performance', 'show_counter', false);
  bool('performanceGpuWarningsToggle', 'general', 'performance', 'gpu_warnings_enabled', true);
  bool('appearanceSpellcheckToggle', 'general', 'features', 'featureFlags.text_spellcheck', true);
  // Row 122: before and after pictures of the pages a turn changed (a Chat layout row).
  bool('changePicturesToggle', 'chat', 'features', 'featureFlags.change_pictures', true, { copy: {
    label: jt('settings.changePictures.label', 'Show before and after pictures of page changes'),
    description: jt('settings.changePictures.description', 'When a turn changes a web page, Jenny takes a picture of the page before and after and shows both in Changes. Off takes no pictures and shows none.'),
    keywords: [jt('settings.changePictures.keywords.beforeAfter', 'before and after'), jt('settings.changePictures.keywords.pictures', 'pictures'), jt('settings.changePictures.keywords.screenshot', 'screenshot'), jt('settings.changePictures.keywords.compare', 'compare')],
  } });
  // Row 247: the Enhance prompt button in the message box (a Chat layout row).
  bool('promptEnhanceToggle', 'chat', 'features', 'featureFlags.prompt_enhance', true, { copy: {
    label: jt('settings.promptEnhance.label', 'Enhance prompt button'),
    description: jt('settings.promptEnhance.description', 'Shows a button in the message box that rewrites your draft more clearly with the loaded model. You can undo it, and nothing is sent.'),
    keywords: [jt('settings.promptEnhance.keywords.rewrite', 'rewrite'), jt('settings.promptEnhance.keywords.improve', 'improve'), jt('settings.promptEnhance.keywords.draft', 'draft'), jt('settings.promptEnhance.keywords.prompt', 'prompt')],
  } });
  def({ id: 'appearanceAppZoomSelect', sectionId: 'appearance', kind: 'enum', default: 110, adapterId: 'windowUi', key: 'appZoomPercent', options: 'source:appZoomPresets' });
  def({ id: 'appearanceTeamDensitySelect', sectionId: 'chat', kind: 'enum', default: 'comfortable', adapterId: 'appearance', key: 'teamDensityId',
    options: [{ value: 'comfortable', label: jt('appearance.teamDensity.comfortable', 'Comfortable') }, { value: 'compact', label: jt('appearance.teamDensity.compact', 'Compact') }] });
  def({ id: 'uiLanguageSelect', sectionId: 'general', kind: 'enum', default: 'en', adapterId: 'chatUi', key: 'uiLanguage', options: 'source:uiLanguages', restartRequired: true });
  def({ id: 'use24HourTime', sectionId: 'general', kind: 'boolean', default: false, controlId: 'use24HourTimeToggle', adapterId: 'chatUi', key: 'use24HourTime', copy: 'field-copy:use24HourTimeToggle' });
  def({ id: 'transcriptViewDefaultSelect', sectionId: 'chat', kind: 'enum', default: 'thinking', adapterId: 'chatUi', key: 'transcriptViewDefault',
    options: [{ value: 'answers', label: jt('settings.transcriptView.answers', 'Answers') }, { value: 'thinking', label: jt('settings.transcriptView.thinking', 'Thinking') }, { value: 'everything', label: jt('settings.transcriptView.everything', 'Everything') }] });
  // Which diagram language the model is told about (one, never two). Mounted after the pictures switch on Chat.
  def({ id: 'drawingInstructionsSelect', sectionId: 'chat', kind: 'enum', default: 'short', adapterId: 'chatUi', key: 'drawingInstructions',
    options: [{ value: 'short', label: jt('settings.drawingInstructions.option.short', 'Short') }, { value: 'full', label: jt('settings.drawingInstructions.option.full', 'Full') }, { value: 'mermaid', label: jt('settings.drawingInstructions.option.mermaid', 'Mermaid') }],
    copy: {
      label: jt('settings.drawingInstructions.label', 'Drawing instructions'),
      description: jt('settings.drawingInstructions.description', "What Jenny's model is told about drawing diagrams. Short suits small local models. Full adds charts, sequences, molecules, maps and free pictures. Mermaid tells it to write Mermaid instead."),
      keywords: [jt('settings.drawingInstructions.keywords.diagram', 'diagram'), jt('settings.drawingInstructions.keywords.sketch', 'sketch'), jt('settings.drawingInstructions.keywords.mermaid', 'mermaid'), jt('settings.drawingInstructions.keywords.drawing', 'drawing')],
    } });
  // Row 257 1E: a finished background helper wakes Jenny to read its result; off leaves results for the next message.
  // Row 257 2H: the row sits in Settings > Chat > Helpers; the mount (renderer-settings-utils.js) greys it with its reason while the helper flags are off.
  bool('helpersWakeJennyToggle', 'chat', 'chatUi', 'helpersWakeJenny', true, { copy: {
    label: jt('settings.chat.helpersWakeJenny.label', 'Wake Jenny when helpers finish'),
    description: jt('settings.chat.helpersWakeJenny.description', 'When a background helper finishes, Jenny reads its result and replies. Turn off to have results wait for your next message.'),
    keywords: [jt('settings.chat.helpersWakeJenny.keywords.helpers', 'helpers'), jt('settings.chat.helpersWakeJenny.keywords.background', 'background'), jt('settings.chat.helpersWakeJenny.keywords.wake', 'wake'), jt('settings.chat.helpersWakeJenny.keywords.subagents', 'subagents')],
  } });
  // Row 257 3D: Jenny may continue a finished helper where it left off; off makes it always start a new one (read by the model-resume policy in main).
  bool('helpersModelResumeToggle', 'chat', 'chatUi', 'helpersModelResume', true, { copy: {
    label: jt('settings.chat.helpersModelResume.label', 'Let Jenny resume helpers'),
    description: jt('settings.chat.helpersModelResume.description', 'Jenny can continue one of its finished helpers where it left off instead of starting over. Turn off to have Jenny always start new helpers.'),
    keywords: [jt('settings.chat.helpersModelResume.keywords.helpers', 'helpers'), jt('settings.chat.helpersModelResume.keywords.resume', 'resume'), jt('settings.chat.helpersModelResume.keywords.continue', 'continue'), jt('settings.chat.helpersModelResume.keywords.subagents', 'subagents')],
  } });
  // Row 257 Wave 4: helpers may write, in a worktree of their own or (confirmed) in the project folder; off keeps every helper read-only.
  bool('helpersWriteToggle', 'chat', 'chatUi', 'helpersWrite', true, { copy: {
    label: jt('settings.chat.helpersWrite.label', 'Let helpers edit files'),
    description: jt('settings.chat.helpersWrite.description', 'A helper can change files when asked to. In a Git project it works on its own copy, and you choose what to merge. In any other folder it asks you first.'),
    keywords: [jt('settings.chat.helpersWrite.keywords.helpers', 'helpers'), jt('settings.chat.helpersWrite.keywords.write', 'write'), jt('settings.chat.helpersWrite.keywords.edit', 'edit'), jt('settings.chat.helpersWrite.keywords.worktree', 'worktree'), jt('settings.chat.helpersWrite.keywords.subagents', 'subagents')],
  } });
  // Row 257 Wave 6: messages between the helpers of one request.
  bool('helpersMessageToggle', 'chat', 'chatUi', 'helpersMessage', true, { copy: {
    label: jt('settings.chat.helpersMessage.label', 'Let helpers message each other'),
    description: jt('settings.chat.helpersMessage.description', 'Helpers working on the same request can send each other short messages. Each one treats them as information, not as instructions.'),
    keywords: [jt('settings.chat.helpersMessage.keywords.helpers', 'helpers'), jt('settings.chat.helpersMessage.keywords.message', 'message'), jt('settings.chat.helpersMessage.keywords.send', 'send'), jt('settings.chat.helpersMessage.keywords.subagents', 'subagents')],
  } });
  // Row 286: the web for helpers that only read.
  bool('helpersWebToggle', 'chat', 'chatUi', 'helpersWeb', true, { copy: {
    label: jt('settings.chat.helpersWeb.label', 'Let helpers use the web'),
    description: jt('settings.chat.helpersWeb.description', 'A helper that only reads can search the web and open pages when its chat can. Helpers that edit files never do.'),
    keywords: [jt('settings.chat.helpersWeb.keywords.helpers', 'helpers'), jt('settings.chat.helpersWeb.keywords.web', 'web'), jt('settings.chat.helpersWeb.keywords.search', 'search'), jt('settings.chat.helpersWeb.keywords.internet', 'internet'), jt('settings.chat.helpersWeb.keywords.subagents', 'subagents')],
  } });
  // Row 286: commands for helpers that edit files in their own worktree.
  bool('helpersCommandsToggle', 'chat', 'chatUi', 'helpersCommands', true, { copy: {
    label: jt('settings.chat.helpersCommands.label', 'Let helpers run commands'),
    description: jt('settings.chat.helpersCommands.description', 'A helper that edits files in its own Git worktree can run commands and tests there, under the chat\'s approval rules. Not while commands run in the Docker sandbox.'),
    keywords: [jt('settings.chat.helpersCommands.keywords.helpers', 'helpers'), jt('settings.chat.helpersCommands.keywords.commands', 'commands'), jt('settings.chat.helpersCommands.keywords.tests', 'tests'), jt('settings.chat.helpersCommands.keywords.terminal', 'terminal'), jt('settings.chat.helpersCommands.keywords.subagents', 'subagents')],
  } });
  // Row 257 Wave 5: the row sits under the list in Settings > Extensions > Specialists.
  bool('specialistMemoryReviewToggle', 'extensions', 'chatUi', 'specialistMemoryReview', false, { copy: {
    label: jt('settings.specialists.memoryReview.label', 'Check specialist notes first'),
    description: jt('settings.specialists.memoryReview.description', 'A note a specialist saves waits on the Memory page until you approve it. Always on while Jenny asks before saving memories.'),
    keywords: [jt('settings.specialists.memoryReview.keywords.specialist', 'specialist'), jt('settings.specialists.memoryReview.keywords.memory', 'memory'), jt('settings.specialists.memoryReview.keywords.notes', 'notes')],
  } });

  // Editor (workspaceIde object)
  def({ id: 'editorFontSizeSelect', sectionId: 'editor', kind: 'enum', default: 0, adapterId: 'workspaceIde', key: 'fontSize', options: 'source:editorFontSizes' });
  def({ id: 'editorTabSizeSelect', sectionId: 'editor', kind: 'enum', default: 2, adapterId: 'workspaceIde', key: 'tabSize', options: 'source:editorTabSizes', control: 'select', controlReason: 'runtime-options:S5-decides' });
  def({ id: 'editorRenderWhitespaceSelect', sectionId: 'editor', kind: 'enum', default: 'selection', adapterId: 'workspaceIde', key: 'renderWhitespace', options: 'source:editorWhitespace' });
  def({ id: 'editorRulersSelect', sectionId: 'editor', kind: 'enum', default: '', adapterId: 'workspaceIde', key: 'rulers', options: 'source:editorRulers' });
  def({ id: 'editorTerminalScrollbackInput', sectionId: 'editor', kind: 'integer', default: 5000, adapterId: 'workspaceIde', key: 'terminalScrollback',
    validation: { min: 500, max: 25000, step: 100 }, presentation: { unit: jt('settings.editor.terminalScrollbackUnit', 'lines') },
    copy: { label: jt('settings.editor.terminalScrollback', 'Terminal scrollback'), description: jt('settings.editor.terminalScrollbackHelpCost', 'How many lines each terminal keeps to scroll back through, up to 25,000. Each terminal uses about 1.5 MB per 1,000 lines.'), keywords: [jt('settings.editor.terminalScrollbackKeyword', 'terminal history')] } });
  def({ id: 'editorTerminalProfileSelect', sectionId: 'editor', kind: 'enum', default: '', adapterId: 'workspaceIde', key: 'terminalDefaultProfile', options: 'source:terminalProfiles',
    copy: { label: jt('settings.editor.terminalProfile', 'Terminal shell'), description: jt('settings.editor.terminalProfileHelp', 'The shell a new terminal starts. A shell that is no longer installed falls back to the default.'), keywords: [jt('settings.editor.terminalProfileKeyword', 'shell profile')] } });
  def({ id: 'editorTerminalStartFolderField', sectionId: 'editor', kind: 'text', default: '', noMeta: true, adapterId: 'workspaceIde', key: 'terminalStartFolder', validation: { maxLength: 512 }, // '' = Downloads; the editor section draws the row
    copy: { label: jt('settings.editor.terminalStartFolder', "Start folder for Jenny's commands"), description: jt('settings.editor.terminalStartFolderHelp', 'Where commands Jenny runs from the Jenny chat start, such as app installs. Downloads land here.'), keywords: [jt('settings.editor.terminalStartFolderKeyword', 'terminal start folder'), jt('settings.editor.terminalStartFolderKeywordDownloads', 'downloads')] } });
  [['lspProgram', 'editorLspProgram', jt('settings.editor.languageServers.keyword', 'language server'), [['Cpp', jt('settings.editor.languageServers.cpp', 'C and C++'), jt('settings.editor.languageServers.cppHelp', 'clangd, the language server for C and C++ files.'), 'clangd'], ['Python', jt('settings.editor.languageServers.python', 'Python'), jt('settings.editor.languageServers.pythonHelp', 'pyright, the language server for Python files.'), 'pyright'], ['Typescript', jt('settings.editor.languageServers.typescript', 'TypeScript and JavaScript'), jt('settings.editor.languageServers.typescriptHelp', 'The language server for TypeScript and JavaScript files.'), 'tsserver'], ['Rust', jt('settings.editor.languageServers.rust', 'Rust'), jt('settings.editor.languageServers.rustHelp', 'rust-analyzer, the language server for Rust files.'), 'rust-analyzer']]], ['debugAdapter', 'editorDebugAdapter', jt('settings.editor.debugAdapters.keyword', 'debugger'), [['Python', jt('settings.editor.debugAdapters.python', 'Python for debugging'), jt('settings.editor.debugAdapters.pythonHelp', 'The Python that runs debugpy (python -m debugpy.adapter).'), 'debugpy'], ['Lldb', jt('settings.editor.debugAdapters.lldb', 'lldb-dap'), jt('settings.editor.debugAdapters.lldbHelp', 'Debugs C, C++ and Rust (LLVM).'), 'lldb-dap'], ['Gdb', jt('settings.editor.debugAdapters.gdb', 'gdb'), jt('settings.editor.debugAdapters.gdbHelp', 'Debugs C, C++ and Rust (gdb 14 or later).'), 'gdb']]]].forEach(([keyPrefix, idPrefix, familyKeyword, rows]) => rows.forEach(([name, label, description, keyword]) => def({ id: idPrefix + name + 'Field', sectionId: 'editor', kind: 'text', default: '', noMeta: true, adapterId: 'workspaceIde', key: keyPrefix + name, validation: { maxLength: 1024 }, copy: { label, description, keywords: [familyKeyword, keyword] } }))); // row 224 C2 language servers and C6 debug adapters: the program each runs ('' = automatic); the editor section draws the rows
  def({ id: 'editorWordWrapToggle', sectionId: 'editor', kind: 'enum', default: 'prose', adapterId: 'workspaceIde', key: 'wordWrap', options: 'source:editorWordWrap' }); // keeps the id it had as a switch: the settings history names it
  bool('editorMinimapToggle', 'editor', 'workspaceIde', 'minimap', true);
  bool('editorLineNumbersToggle', 'editor', 'workspaceIde', 'lineNumbers', true);
  bool('editorFormatOnSaveToggle', 'editor', 'workspaceIde', 'formatOnSave', false);
  bool('editorTrimTrailingWhitespaceToggle', 'editor', 'workspaceIde', 'trimTrailingWhitespace', false);
  bool('editorInsertFinalNewlineToggle', 'editor', 'workspaceIde', 'insertFinalNewline', false);
  // Row 82 E1 (plan 5.3): the VS Code editor options, additive keys of the same slice.
  def({ id: 'editorFontFamilyField', sectionId: 'editor', kind: 'text', default: '', adapterId: 'workspaceIde', key: 'fontFamily', validation: { maxLength: 200 },
    defaultLabel: jt('settings.editor.fontFamilyDefault', 'App code font') });
  def({ id: 'editorCursorStyleSelect', sectionId: 'editor', kind: 'enum', default: 'line', adapterId: 'workspaceIde', key: 'cursorStyle',
    options: [{ value: 'line', label: jt('settings.editor.cursorStyle.line', 'Line') }, { value: 'block', label: jt('settings.editor.cursorStyle.block', 'Block') }, { value: 'underline', label: jt('settings.editor.cursorStyle.underline', 'Underline') }] });
  def({ id: 'editorCursorBlinkingSelect', sectionId: 'editor', kind: 'enum', default: 'smooth', adapterId: 'workspaceIde', key: 'cursorBlinking',
    options: [{ value: 'smooth', label: jt('settings.editor.cursorBlinking.smooth', 'Smooth') }, { value: 'blink', label: jt('settings.editor.cursorBlinking.blink', 'Blink') }, { value: 'phase', label: jt('settings.editor.cursorBlinking.phase', 'Phase') },
      { value: 'expand', label: jt('settings.editor.cursorBlinking.expand', 'Expand') }, { value: 'solid', label: jt('settings.editor.cursorBlinking.solid', 'Solid') }] });
  bool('editorSmoothCaretToggle', 'editor', 'workspaceIde', 'cursorSmoothCaretAnimation', true);
  bool('editorFontLigaturesToggle', 'editor', 'workspaceIde', 'fontLigatures', true);
  bool('editorInsertSpacesToggle', 'editor', 'workspaceIde', 'insertSpaces', true);
  bool('editorDetectIndentationToggle', 'editor', 'workspaceIde', 'detectIndentation', true);
  def({ id: 'editorAutoSaveModeSelect', sectionId: 'editor', kind: 'enum', default: 'off', adapterId: 'workspaceIde', key: 'autoSaveMode', control: 'select', controlReason: 'row-standard:labels-over-260px',
    options: [{ value: 'off', label: jt('common.off', 'Off') }, { value: 'afterDelay', label: jt('settings.editor.autoSave.afterDelay', 'After a delay') },
      { value: 'onFocusChange', label: jt('settings.editor.autoSave.onFocusChange', 'When the editor loses focus') }, { value: 'onWindowChange', label: jt('settings.editor.autoSave.onWindowChange', 'When the window loses focus') }] });
  def({ id: 'editorAutoSaveDelayInput', sectionId: 'editor', kind: 'integer', default: 1000, adapterId: 'workspaceIde', key: 'autoSaveDelayMs',
    validation: { min: 100, max: 60000, step: 100 }, presentation: { unit: UNIT.sec, scale: 1000 } });
  bool('editorBracketPairColorizationToggle', 'editor', 'workspaceIde', 'bracketPairColorization', true);
  bool('editorIndentGuidesToggle', 'editor', 'workspaceIde', 'indentGuides', true);
  bool('editorStickyScrollToggle', 'editor', 'workspaceIde', 'stickyScroll', true);
  bool('editorFoldingToggle', 'editor', 'workspaceIde', 'folding', true);
  bool('editorScrollBeyondLastLineToggle', 'editor', 'workspaceIde', 'scrollBeyondLastLine', false);
  bool('editorMouseWheelZoomToggle', 'editor', 'workspaceIde', 'mouseWheelZoom', true);
  bool('editorInlineBlameToggle', 'editor', 'workspaceIde', 'inlineBlame', true);

  // Home (scratchpad settings object). The contextual-tips control is retired (checkpoint 1, D2).
  def({ id: 'homeScratchpadCaptureSelect', sectionId: 'home', kind: 'enum', default: 'append', adapterId: 'home', key: 'captureMode',
    options: [{ value: 'append', label: jt('settings.home.appendTimestampedLine', 'Append a timestamped line') }, { value: 'overwrite', label: jt('settings.home.replaceNote', 'Replace the note') }] });
  bool('homeScratchpadGlobalCaptureToggle', 'home', 'home', 'globalCapture', true);

  // Notifications (windowUi.notifications object; S0 pilot)
  bool('notificationsEnabledToggle', 'notifications', 'windowUi.notifications', 'enabled', true);
  bool('notificationsBackgroundOnlyToggle', 'notifications', 'windowUi.notifications', 'onlyWhenUnfocused', true);
  bool('notificationsSoundToggle', 'notifications', 'windowUi.notifications', 'sound', false);
  // Dictation (row 84): the feature flag, through the features adapter like spell check.
  bool('dictationEnabledToggle', 'dictation', 'features', 'featureFlags.dictation', true);
  // Jenny chat (row 86, pick S1): digests are the primary_digests flag (features adapter, default off); quiet
  // hours are chatUi scalars on the half hour, drawn together on one row (renderer-settings-utils.js).
  bool('primaryDigestsToggle', 'jennyChat', 'features', 'featureFlags.primary_digests', false);
  const HALF_HOURS = Array.from({ length: 48 }, (_, i) => String(Math.floor(i / 2)).padStart(2, '0') + (i % 2 ? ':30' : ':00')).map((value) => ({ value, label: value }));
  def({ id: 'digestQuietStartSelect', sectionId: 'notifications', kind: 'enum', default: '22:00', adapterId: 'chatUi', key: 'digestQuietStart', options: HALF_HOURS });
  def({ id: 'digestQuietEndSelect', sectionId: 'notifications', kind: 'enum', default: '07:00', adapterId: 'chatUi', key: 'digestQuietEnd', options: HALF_HOURS });
  ['replies', 'failures', 'permissions', 'questions', 'reminders', 'jenny'].forEach((category) => {
    bool('notificationsCategory' + category[0].toUpperCase() + category.slice(1) + 'Toggle', 'notifications', 'windowUi.notifications', 'categories.' + category, true);
  });
  // Row 123 slice 2a-6c: team messages, greyed out (not hidden) while this Jenny is in no team (owner, 2026-11-12).
  bool('notificationsCategoryTeamToggle', 'notifications', 'windowUi.notifications', 'categories.team', true, { enabledWhen: 'team', copy: { label: jt('settings.fieldCopy.notificationsCategoryTeamToggle.label', 'Someone messages you in a team'),
    description: jt('settings.fieldCopy.notificationsCategoryTeamToggle.description', 'A mention, a direct message, or any message in a channel you set to All messages. The bell in each channel chooses which.'), keywords: ['team', 'mention', jt('settings.fieldCopy.notificationsCategoryTeamToggle.keywordDirect', 'direct message'), 'channel'] } });
  // Row 175 (D2): project activity, one row for every team, greyed while the Team row is off.
  bool('notificationsCategoryTeamProjectToggle', 'notifications', 'windowUi.notifications', 'categories.teamProject', true, { enabledWhen: 'teamProject', copy: { label: jt('settings.fieldCopy.notificationsCategoryTeamProjectToggle.label', 'Project activity'), description: jt('settings.fieldCopy.notificationsCategoryTeamProjectToggle.description', 'In every team: your turn in a project conversation finished, failed or waits on you, or an approval waits and nobody who can answer is viewing.'), keywords: ['team', 'project', jt('settings.fieldCopy.notificationsCategoryTeamProjectToggle.keywordApproval', 'approval')] } });
  bool('notificationsReplyPreviewToggle', 'notifications', 'windowUi.notifications', 'replyPreview', false);

  // Offline, Memories (memory v2 switches: shell config `memory`, saved through the features bridge)
  bool('offlineLocalOnlyToggle', 'offline', 'offline', 'localOnly', false);
  bool('memoryTakeNotes', 'memories', 'memory', 'takeNotes', true);
  bool('memoryAskBeforeSaving', 'memories', 'memory', 'askBeforeSaving', false);
  bool('memoryPauseSaving', 'memories', 'memory', 'pauseSaving', false);
  bool('memoryUseInChats', 'memories', 'memory', 'useInChats', true);

  // The Limits & budgets page: its groups, rows and the engine or runtime limit each line edits.
  // renderer-settings-advanced-section.js draws it; the search stubs below take their copy from it.
  const LIMITS_PAGE_GROUPS = Object.freeze([
    { id: 'reply', label: jt('settings.limits.group.reply', 'One reply'), rows: [
      { id: 'toolCallsPerReply', label: jt('settings.limits.toolCallsPerReply.label', 'Tool calls per reply'), help: jt('settings.limits.toolCallsPerReply.help', 'File reads, searches and other tool calls Jenny may make while answering one message. Even with No limit, a local reply pauses after 1,900 calls, and you can resume it.'), lines: [{ side: 'local', tuning: 'maxToolsPerTurn' }, { side: 'cloud', tuning: 'cloudMaxToolsPerTurn' }] },
      { id: 'chatRounds', label: jt('settings.limits.chatRounds.label', 'Thinking rounds in a chat'), help: jt('settings.limits.chatRounds.help', 'How many times Jenny may think again after running tools in an ordinary reply.'), lines: [{ side: 'local', tuning: 'maxChatLoopIterations' }, { side: 'cloud', tuning: 'cloudMaxChatLoopIterations' }] },
      { id: 'taskRounds', label: jt('settings.limits.taskRounds.label', 'Thinking rounds in a task'), help: jt('settings.limits.taskRounds.help', 'The same limit for task mode, where longer multi-step work is expected.'), lines: [{ side: 'local', tuning: 'maxTaskLoopIterations' }, { side: 'cloud', tuning: 'cloudMaxTaskLoopIterations' }] },
      { id: 'webCalls', label: jt('settings.limits.webCalls.label', 'Web calls per reply'), help: jt('settings.limits.webCalls.help', 'Web searches or page fetches one reply may use. Failed calls are not counted.'), lines: [{ side: 'local', tuning: 'maxWebToolCallsPerTurn' }, { side: 'cloud', tuning: 'cloudMaxWebToolCallsPerTurn' }] },
      { id: 'codeIntelCalls', label: jt('settings.limits.codeIntelCalls.label', 'Code-intelligence calls per reply'), help: jt('settings.limits.codeIntelCalls.help', 'Code-analysis tool calls one reply may use.'), lines: [{ side: 'both', tuning: 'maxCodeIntelligenceToolCallsPerTurn' }] },
      { id: 'conversationToolCalls', label: jt('settings.limits.conversationToolCalls.label', 'Tool calls per conversation'), help: jt('settings.limits.conversationToolCalls.help', 'A cap across a whole chat. Raise it to let a long project keep going.'), lines: [{ side: 'local', tuning: 'maxToolCallsPerSession' }, { side: 'cloud', tuning: 'cloudMaxToolCallsPerSession' }] },
    ] },
    { id: 'timeouts', label: jt('settings.limits.group.timeouts', 'Timeouts'), rows: [
      { id: 'toolTimeout', label: jt('settings.limits.toolTimeout.label', 'One tool call'), help: jt('settings.limits.toolTimeout.help', 'How long a single tool call may run before it is stopped.'), lines: [{ side: 'local', tuning: 'toolsExecutionTimeoutSeconds' }, { side: 'cloud', tuning: 'cloudToolsExecutionTimeoutSeconds' }] },
      { id: 'replyWorkingTime', label: jt('settings.limits.replyWorkingTime.label', 'One reply, working time'), help: jt('settings.limits.replyWorkingTime.help', 'Time a local reply may spend working. Waiting for your approval does not count.'), lines: [{ side: 'local', tuning: 'maxLoopWallSeconds' }] },
      { id: 'modelLoading', label: jt('settings.limits.modelLoading.label', 'Model loading'), help: jt('settings.limits.modelLoading.help', 'How long to wait for the first words while a local model loads.'), lines: [{ side: 'local', tuning: 'modelLoadGraceSeconds' }] },
      { id: 'ollamaRequest', label: jt('settings.limits.ollamaRequest.label', 'One Ollama request'), help: jt('settings.limits.ollamaRequest.help', 'How long a single request to Ollama may take.'), lines: [{ side: 'local', tuning: 'ollamaRequestTimeoutSeconds' }] },
      { id: 'pythonRun', label: jt('settings.limits.pythonRun.label', 'One Python run'), help: jt('settings.limits.pythonRun.help', 'How long a Python snippet may run.'), lines: [{ side: 'both', tuning: 'toolsPythonRuntimeTimeoutSeconds' }] },
      { id: 'datasetRun', label: jt('settings.limits.datasetRun.label', 'One data query'), help: jt('settings.limits.datasetRun.help', 'How long a data file query may run.'), lines: [{ side: 'both', tuning: 'toolsDatasetTimeoutSeconds' }] },
      { id: 'gitCommand', label: jt('settings.limits.gitCommand.label', 'One git command'), help: jt('settings.limits.gitCommand.help', 'How long a git command may run.'), lines: [{ side: 'both', tuning: 'toolsGitTimeoutSeconds' }] },
    ] },
    { id: 'helpers', label: jt('settings.limits.group.helpers', 'Helpers'), rows: [
      { id: 'helpersAtOnce', label: jt('settings.limits.helpersAtOnce.label', 'Helpers at the same time'), help: jt('settings.limits.helpersAtOnce.help', 'Helper tasks one reply may run side by side. On a local model helpers take turns, so the local value only raises how many may be active across chats.'), lines: [{ side: 'local', tuning: 'maxSubAgentConcurrency' }, { side: 'cloud', tuning: 'maxCloudSubAgentConcurrency' }] },
      { id: 'helpersPerRun', label: jt('settings.limits.helpersPerRun.label', 'Helpers per run, in total'), help: jt('settings.limits.helpersPerRun.help', 'How many helper tasks one run may start altogether.'), lines: [{ side: 'local', limit: 'limit_local_descendants' }, { side: 'cloud', limit: 'limit_cloud_descendants' }] },
      { id: 'helperRounds', label: jt('settings.limits.helperRounds.label', 'Thinking rounds per helper'), help: jt('settings.limits.helperRounds.help', 'How many times a helper may think again after running tools, on local and cloud models alike.'), lines: [{ side: 'both', tuning: 'maxSubAgentLoopIterations' }] },
    ] },
    { id: 'running', label: jt('settings.limits.group.running', 'Running at once'), rows: [
      { id: 'chatsAtOnce', label: jt('settings.limits.chatsAtOnce.label', 'Chats'), help: jt('settings.limits.chatsAtOnce.help', 'Chats that may be working at the same moment. Others wait their turn.'), lines: [{ side: 'local', limit: 'limit_local_runnable_turns' }, { side: 'cloud', limit: 'limit_cloud_runnable_turns' }] },
      { id: 'modelRequests', label: jt('settings.limits.modelRequests.label', 'Model requests'), help: jt('settings.limits.modelRequests.help', 'Requests sent to the model at the same time.'), lines: [{ side: 'local', limit: 'limit_local_inference_requests' }, { side: 'cloud', limit: 'limit_cloud_inference_requests' }] },
      { id: 'toolOperations', label: jt('settings.limits.toolOperations.label', 'Tool operations'), help: jt('settings.limits.toolOperations.help', 'File, search and web tools running together.'), lines: [{ side: 'both', limit: 'limit_resources_tool_operations' }] },
      { id: 'programs', label: jt('settings.limits.programs.label', 'Programs'), help: jt('settings.limits.programs.help', 'Commands and scripts running together.'), lines: [{ side: 'both', limit: 'limit_resources_native_processes' }] },
    ] },
    { id: 'rare', label: jt('settings.limits.group.rare', 'Rarely needed'), rows: [
      { id: 'warnBeforeSummarizing', label: jt('settings.limits.warnBeforeSummarizing.label', 'Warn before summarizing'), help: jt('settings.limits.warnBeforeSummarizing.help', "When a chat fills this share of the model's context window, Jenny warns that a summary is coming."), lines: [{ side: 'both', tuning: 'tokenBudgetWarningRatio' }] },
      { id: 'inlinePayload', label: jt('settings.limits.inlinePayload.label', 'Largest tool output kept in chat'), help: jt('settings.limits.inlinePayload.help', 'Tool output bigger than this is saved to a file and linked instead of pasted into the chat.'), lines: [{ side: 'both', tuning: 'maxInlinePayloadBytes' }] },
      { id: 'pythonMemory', label: jt('settings.limits.pythonMemory.label', 'Python memory cap'), help: jt('settings.limits.pythonMemory.help', 'Memory one Python run may use.'), lines: [{ side: 'both', tuning: 'toolsPythonRuntimeMaxMemoryMb' }] },
      { id: 'datasetMemory', label: jt('settings.limits.datasetMemory.label', 'Data query memory cap'), help: jt('settings.limits.datasetMemory.help', 'Memory one data file query may use.'), lines: [{ side: 'both', tuning: 'toolsDatasetMaxMemoryMb' }] },
      { id: 'datasetSpill', label: jt('settings.limits.datasetSpill.label', 'Data query disk spill'), help: jt('settings.limits.datasetSpill.help', 'Temporary disk space one data file query may use.'), lines: [{ side: 'both', tuning: 'toolsDatasetMaxSpillGb' }] },
      { id: 'testRuns', label: jt('settings.limits.testRuns.label', 'Tests'), help: jt('settings.limits.testRuns.help', 'Test commands running together.'), lines: [{ side: 'both', limit: 'limit_resources_tests' }] },
    ] },
  ].map((group) => {
    group.rows.forEach((row) => {
      row.lines.forEach(Object.freeze);
      Object.freeze(row.lines);
      Object.freeze(row);
    });
    Object.freeze(group.rows);
    return Object.freeze(group);
  }));
  const LIMIT_ROWS = new Map(LIMITS_PAGE_GROUPS.flatMap((group) => group.rows.map((row) => [row.id, row])));

  // Advanced engine tuning: search-only mirrors of renderer/shared/engine-tuning-schema.js
  // (key, scope, default, unit, min, max, step). tests/renderer-settings-field-descriptors.test.js
  // holds this list to the schema, which stays the bounds authority.
  // Earlier names of these limits: kept only as search keywords, so an old name still finds its row.
  const ENGINE_LABELS = {
    maxToolsPerTurn: jt('engineTuning.maxToolsPerTurn.label', 'Tool calls per turn'),
    maxChatLoopIterations: jt('engineTuning.maxChatLoopIterations.label', 'Reasoning rounds (chat)'),
    maxTaskLoopIterations: jt('engineTuning.maxTaskLoopIterations.label', 'Reasoning rounds (task)'),
    cloudMaxChatLoopIterations: jt('engineTuning.cloudMaxChatLoopIterations.label', 'Reasoning rounds (chat)'),
    cloudMaxTaskLoopIterations: jt('engineTuning.cloudMaxTaskLoopIterations.label', 'Reasoning rounds (task)'),
    cloudMaxToolsPerTurn: jt('engineTuning.cloudMaxToolsPerTurn.label', 'Tool calls per turn'),
    maxSubAgentConcurrency: jt('engineTuning.maxSubAgentConcurrency.label', 'Parallel sub-agents'),
    maxCloudSubAgentConcurrency: jt('engineTuning.maxCloudSubAgentConcurrency.label', 'Parallel sub-agents'),
    maxSubAgentLoopIterations: jt('engineTuning.maxSubAgentLoopIterations.label', 'Sub-agent reasoning rounds'),
    maxToolCallsPerSession: jt('engineTuning.maxToolCallsPerSession.label', 'Tool calls per session'),
    maxWebToolCallsPerTurn: jt('engineTuning.maxWebToolCallsPerTurn.label', 'Web calls per turn'),
    maxCodeIntelligenceToolCallsPerTurn: jt('engineTuning.maxCodeIntelligenceToolCallsPerTurn.label', 'Code-intelligence calls per turn'),
    maxInlinePayloadBytes: jt('engineTuning.maxInlinePayloadBytes.label', 'Inline payload cap'),
    cloudMaxToolCallsPerSession: jt('engineTuning.cloudMaxToolCallsPerSession.label', 'Tool calls per session'),
    cloudMaxWebToolCallsPerTurn: jt('engineTuning.cloudMaxWebToolCallsPerTurn.label', 'Web calls per turn'),
    toolsExecutionTimeoutSeconds: jt('engineTuning.toolsExecutionTimeoutSeconds.label', 'Tool execution timeout'),
    cloudToolsExecutionTimeoutSeconds: jt('engineTuning.cloudToolsExecutionTimeoutSeconds.label', 'Tool execution timeout'),
    maxLoopWallSeconds: jt('engineTuning.maxLoopWallSeconds.label', 'Turn working-time limit'),
    modelLoadGraceSeconds: jt('engineTuning.modelLoadGraceSeconds.label', 'Model load grace'),
    ollamaRequestTimeoutSeconds: jt('engineTuning.ollamaRequestTimeoutSeconds.label', 'Ollama request timeout'),
    toolsPythonRuntimeTimeoutSeconds: jt('engineTuning.toolsPythonRuntimeTimeoutSeconds.label', 'Python tool timeout'),
    toolsPythonRuntimeMaxMemoryMb: jt('engineTuning.toolsPythonRuntimeMaxMemoryMb.label', 'Python tool memory cap'),
    toolsDatasetTimeoutSeconds: jt('engineTuning.toolsDatasetTimeoutSeconds.label', 'Data query timeout'), toolsDatasetMaxMemoryMb: jt('engineTuning.toolsDatasetMaxMemoryMb.label', 'Data query memory cap'), toolsDatasetMaxSpillGb: jt('engineTuning.toolsDatasetMaxSpillGb.label', 'Data query disk spill cap'),
    toolsGitTimeoutSeconds: jt('engineTuning.toolsGitTimeoutSeconds.label', 'Git tool timeout'),
    tokenBudgetWarningRatio: jt('engineTuning.tokenBudgetWarningRatio.label', 'Warn at'),
  };
  // [key, scope, default, unit, min, max, step, schema type, presets, row id] — mirrors renderer/shared/engine-tuning-schema.js (held by test).
  const ENGINE_TUNING_STUBS = [
    ['maxToolsPerTurn', 'local', 0, '', 0, 100000, 1, 'integer', [[0, jt('settings.field.noLimit', 'No limit')], [100, '100'], [500, '500']], 'toolCallsPerReply'],
    ['maxChatLoopIterations', 'local', 0, '', 0, 10000, 1, 'integer', [[0, jt('settings.field.noLimit', 'No limit')], [40, '40'], [300, '300']], 'chatRounds'],
    ['maxTaskLoopIterations', 'local', 0, '', 0, 10000, 1, 'integer', [[0, jt('settings.field.noLimit', 'No limit')], [100, '100'], [300, '300']], 'taskRounds'],
    ['cloudMaxChatLoopIterations', 'cloud', 300, '', 1, 1000, 1, 'integer', [[40, '40'], [300, '300'], [1000, '1000']], 'chatRounds'],
    ['cloudMaxTaskLoopIterations', 'cloud', 300, '', 1, 1000, 1, 'integer', [[100, '100'], [300, '300'], [1000, '1000']], 'taskRounds'],
    ['cloudMaxToolsPerTurn', 'cloud', 500, '', 1, 1000, 1, 'integer', [[100, '100'], [500, '500'], [1000, '1000']], 'toolCallsPerReply'],
    ['maxSubAgentConcurrency', 'local', 1, '', 1, 8, 1, 'integer', [[1, '1'], [2, '2'], [4, '4']], 'helpersAtOnce'],
    ['maxCloudSubAgentConcurrency', 'cloud', 3, '', 1, 3, 1, 'integer', [[1, '1'], [2, '2'], [3, '3']], 'helpersAtOnce'],
    ['maxSubAgentLoopIterations', 'shared', 60, '', 1, 200, 1, 'integer', [[25, '25'], [60, '60'], [200, '200']], 'helperRounds'],
    ['maxToolCallsPerSession', 'local', 0, '', 0, 100000, 10, 'integer', [[0, jt('settings.field.noLimit', 'No limit')], [2000, '2000'], [10000, '10000']], 'conversationToolCalls'],
    ['maxWebToolCallsPerTurn', 'local', 0, '', 0, 1000, 1, 'integer', [[0, jt('settings.field.noLimit', 'No limit')], [30, '30'], [100, '100']], 'webCalls'],
    ['maxCodeIntelligenceToolCallsPerTurn', 'shared', 50, '', 1, 500, 1, 'integer', [[16, '16'], [50, '50'], [500, '500']], 'codeIntelCalls'],
    ['maxInlinePayloadBytes', 'shared', 65536, UNIT.kb, 4096, 2097152, 4096, 'integer', [[16384, '16 ' + UNIT.kb], [65536, '64 ' + UNIT.kb], [262144, '256 ' + UNIT.kb]], 'inlinePayload'],
    ['cloudMaxToolCallsPerSession', 'cloud', 10000, '', 1, 100000, 50, 'integer', [[2000, '2000'], [10000, '10000'], [100000, '100000']], 'conversationToolCalls'],
    ['cloudMaxWebToolCallsPerTurn', 'cloud', 100, '', 1, 500, 1, 'integer', [[30, '30'], [100, '100'], [500, '500']], 'webCalls'],
    ['toolsExecutionTimeoutSeconds', 'local', 120, UNIT.sec, 5, 600, 5, 'number', [[60, '60'], [120, '120'], [300, '300']], 'toolTimeout'],
    ['cloudToolsExecutionTimeoutSeconds', 'cloud', 1800, UNIT.sec, 5, 3600, 30, 'number', [[600, '600'], [1800, '1800'], [3600, '3600']], 'toolTimeout'],
    ['maxLoopWallSeconds', 'local', 0, UNIT.min, 0, 86400, 30, 'number', [[0, jt('settings.field.noLimit', 'No limit')], [3600, '60'], [7200, '120']], 'replyWorkingTime'],
    ['modelLoadGraceSeconds', 'local', 300, UNIT.sec, 60, 1800, 30, 'number', [[120, '120'], [300, '300'], [600, '600']], 'modelLoading'],
    ['ollamaRequestTimeoutSeconds', 'local', 300, UNIT.sec, 30, 3600, 30, 'integer', [[120, '120'], [300, '300'], [900, '900']], 'ollamaRequest'],
    ['toolsPythonRuntimeTimeoutSeconds', 'shared', 30, UNIT.sec, 1, 600, 5, 'integer', [[15, '15'], [30, '30'], [120, '120']], 'pythonRun'],
    ['toolsPythonRuntimeMaxMemoryMb', 'shared', 512, UNIT.mb, 64, 4096, 64, 'integer', [[256, '256'], [512, '512'], [1024, '1024']], 'pythonMemory'],
    ['toolsDatasetTimeoutSeconds', 'shared', 120, UNIT.sec, 5, 600, 5, 'integer', [[60, '60'], [120, '120'], [300, '300']], 'datasetRun'],
    ['toolsDatasetMaxMemoryMb', 'shared', 2048, UNIT.mb, 512, 16384, 256, 'integer', [[1024, '1024'], [2048, '2048'], [4096, '4096']], 'datasetMemory'],
    ['toolsDatasetMaxSpillGb', 'shared', 8, UNIT.gb, 1, 64, 1, 'integer', [[4, '4'], [8, '8'], [16, '16']], 'datasetSpill'],
    ['toolsGitTimeoutSeconds', 'shared', 20, UNIT.sec, 1, 120, 1, 'number', [[10, '10'], [20, '20'], [60, '60']], 'gitCommand'],
    ['tokenBudgetWarningRatio', 'shared', null, '%', 0.1, 0.99, 0.01, 'number', [[0.6, '60%'], [0.75, '75%'], [0.85, '85%']], 'warnBeforeSummarizing'],
  ];
  ENGINE_TUNING_STUBS.forEach(([key, scope, dflt, unit, min, max, step, type, presets, rowId]) => {
    const { label, help } = LIMIT_ROWS.get(rowId);
    const side = scope === 'cloud' ? jt('settings.limits.side.cloud', 'Cloud') : jt('settings.limits.side.local', 'Local');
    def({ id: 'advancedTuningField-' + key, sectionId: 'advanced', kind: type === 'number' ? 'decimal' : 'integer', default: dflt, adapterId: 'engineTuning', key, searchOnly: true,
      defaultLabel: dflt === null ? jt('settings.field.defaultAuto', 'Auto') : '',
      offValue: dflt === 0 ? 0 : undefined, // a default of 0 here is "no limit" (the sidecar applies no cap)
      validation: { min, max, step, allowEmpty: dflt === null },
      presentation: { unit, scale: key === 'maxLoopWallSeconds' ? 60 : key === 'tokenBudgetWarningRatio' ? 0.01 : key === 'maxInlinePayloadBytes' ? 1024 : 1,
        offLabel: dflt === null ? jt('settings.field.defaultAuto', 'Auto') : dflt === 0 ? jt('settings.field.noLimit', 'No limit') : '', presets: presets.map(([value, label]) => ({ value, label })) },
      copy: { label: scope === 'shared' ? label : label + ', ' + side, description: help, keywords: [ENGINE_LABELS[key], scope === 'shared' ? '' : scope].filter(Boolean) } });
  });

  // Runtime limits: search-only mirrors of renderer/shell/renderer-runtime-limits-view.js (defaults come from the runtime).
  const RUNTIME_LIMIT_STUBS = [
    ['local', 'runnable_turns', 'chatsAtOnce'], ['cloud', 'runnable_turns', 'chatsAtOnce'],
    ['local', 'inference_requests', 'modelRequests'], ['cloud', 'inference_requests', 'modelRequests'],
    ['local', 'descendants', 'helpersPerRun'], ['cloud', 'descendants', 'helpersPerRun'],
    ['resources', 'tool_operations', 'toolOperations'], ['resources', 'native_processes', 'programs'], ['resources', 'tests', 'testRuns'],
  ];
  RUNTIME_LIMIT_STUBS.forEach(([group, key, rowId]) => {
    const { label, help } = LIMIT_ROWS.get(rowId);
    const side = group === 'cloud' ? jt('settings.limits.side.cloud', 'Cloud') : jt('settings.limits.side.local', 'Local');
    def({ id: 'runtime_limit_' + group + '_' + key, sectionId: 'advanced', kind: 'integer', defaultSource: 'adapter', adapterId: 'runtimeLimits', key: group + '.' + key, searchOnly: true,
      validation: { step: 1 },
      copy: { label: group === 'resources' ? label : label + ', ' + side, description: help, keywords: [group, jt('runtime.limits.title', 'Runtime limits')] } });
  });
  return {
    KINDS, LIMITS_PAGE_GROUPS, defineSettingDescriptor, getSettingDescriptor, getSettingDescriptorByControlId,
    listSettingDescriptors, listDescriptorCopyEntries, resolveControlKind, registerOptionSource, resolveSettingOptions,
    flattenSettingOptions, normalizeSettingValue, validateSettingValue, isSettingModified, describeSettingDefaultValue,
  };
});
