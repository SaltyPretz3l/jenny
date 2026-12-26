/* renderer/shell/renderer-settings-specialist-editor.js - the editor and import preview of Settings > Extensions > Specialists (row 257 Wave 5)
 * Both take the page's host in place of the list: the page paints `markup()` when `signature()` changes and sends them
 * the events. Typing only updates the draft, so a re-render never loses it or the caret. Also holds the words both
 * files use. Everything a file or an import says is escaped; no selector or attribute name is built from it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); return; }
  root.rendererSettingsSpecialistEditor = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  let sessions = 0;

  function primitives() {
    const load = (name, path) => globalThis[name] || (typeof require === 'function' ? require(path) : null);
    return {
      actionButton: load('inventoryActionButton', '../inventory/action-button'),
      selectField: load('inventorySelectField', '../inventory/select-field'),
      textField: load('inventoryTextField', '../inventory/text-field'),
      segmented: load('inventorySegmentedControl', '../inventory/segmented-control'),
      checkbox: load('inventoryCheckbox', '../inventory/checkbox')?.checkbox,
      collapsible: load('inventoryCollapsible', '../inventory/collapsible'),
      projectHooks: load('rendererSettingsProjectHooks', './renderer-settings-project-hooks'),
    };
  }

  // ---- Words ----

  const FIELD_LABELS = {
    id: () => jt('settings.specialists.field.id', 'short name'), name: () => jt('settings.specialists.field.name', 'name'),
    description: () => jt('settings.specialists.field.description', 'description'), instructions: () => jt('settings.specialists.field.instructions', 'instructions'),
    tools: () => jt('settings.specialists.field.tools', 'tools'), disallowedTools: () => jt('settings.specialists.field.disallowedTools', 'blocked tools'),
    skills: () => jt('settings.specialists.field.skills', 'skills'), mcpServers: () => jt('settings.specialists.field.mcpServers', 'MCP servers'),
    model: () => jt('settings.specialists.field.model', 'model'), effort: () => jt('settings.specialists.field.effort', 'effort'),
    mode: () => jt('settings.specialists.field.mode', 'mode'), memoryScope: () => jt('settings.specialists.field.notes', 'notes'),
    memory: () => jt('settings.specialists.field.notes', 'notes'), maxTurns: () => jt('settings.specialists.field.maxTurns', 'step limit'),
    hooks: () => jt('settings.specialists.field.hooks', 'hooks'), context: () => jt('settings.specialists.field.context', 'copy of the chat'),
    permissionMode: () => jt('settings.specialists.field.permissionMode', 'permission mode'), color: () => jt('settings.specialists.field.color', 'color'),
  };
  const fieldLabel = (key) => (Object.hasOwn(FIELD_LABELS, key) ? FIELD_LABELS[key]() : String(key || ''));

  // Why a file cannot be used, to follow "Can't be read:".
  const FILE_REASONS = {
    no_frontmatter: () => jt('settings.specialists.file.noHeader', 'it has no header at the top'), bad_yaml: () => jt('settings.specialists.file.badHeader', 'its header has a mistake'),
    unknown_field: (field) => jt('settings.specialists.file.unknownSetting', 'it has a setting Jenny does not know: {field}', { field }), bad_field: (field) => jt('settings.specialists.file.badValue', 'its {field} is not valid', { field }),
    missing_field: (field) => jt('settings.specialists.file.missingValue', 'it has no {field}', { field }), too_large: () => jt('settings.specialists.file.tooLarge', 'the file is too large'),
    bad_encoding: () => jt('settings.specialists.file.notText', 'it is not plain text'), not_text: () => jt('settings.specialists.file.notText', 'it is not plain text'),
    unsafe_path: () => jt('settings.specialists.file.link', 'it is a link, not a plain file'), unreadable: () => jt('settings.specialists.file.unreadable', 'it can\'t be opened'),
    missing: () => jt('settings.specialists.file.gone', 'it is gone'), duplicate_id: () => jt('settings.specialists.file.sameName', 'another file has the same short name'),
    not_markdown: () => jt('settings.specialists.file.notMarkdown', 'it is not a Markdown file'),
  };
  function fileReason(code, field) {
    const name = field ? fieldLabel(field) : '';
    return Object.hasOwn(FILE_REASONS, code) ? FILE_REASONS[code](name) : jt('settings.specialists.file.other', 'the file has a mistake');
  }

  const FAILURES = {
    changed: () => jt('settings.specialists.fail.changed', 'It was changed somewhere else. Check it again.'), exists: () => jt('settings.specialists.fail.exists', 'A file with that name is already there.'),
    not_found: () => jt('settings.specialists.fail.notFound', 'That specialist is no longer there.'), missing: () => jt('settings.specialists.fail.notFound', 'That specialist is no longer there.'),
    unavailable: () => jt('settings.specialists.fail.unavailable', 'That isn\'t available right now.'),
    unsafe_path: () => jt('settings.specialists.fail.link', 'The folder or file is a link, so nothing was changed.'), disabled: () => jt('settings.specialists.off', 'Specialists are turned off.'),
    reserved: () => jt('settings.specialists.fail.reserved', 'A built-in specialist already uses this short name.'), duplicate_id: () => jt('settings.specialists.fail.duplicate', 'Another specialist here already uses this short name.'),
    no_files: () => jt('settings.specialists.fail.noFiles', 'There are no Markdown agent files there.'), too_many: () => jt('settings.specialists.fail.tooMany', 'There are more than 64 files, so none is read.'),
    unreadable: () => jt('settings.specialists.fail.unreadable', 'That folder can\'t be read.'), expired: () => jt('settings.specialists.fail.expired', 'That preview is out of date. Import again.'),
    write_failed: () => jt('settings.specialists.fail.write', 'The file could not be written.'), unusable: () => jt('settings.specialists.fail.unusable', 'The file has a mistake, so nothing was changed.'),
    hook_file: () => jt('settings.specialists.fail.hookFile', 'One of its hooks can\'t be used as written, so it wasn\'t approved.'),
  };
  const actionFailed = (code) => (Object.hasOwn(FAILURES, code) ? FAILURES[code]() : jt('settings.specialists.fail.other', 'That didn\'t work. Try again.'));

  const BAD_VALUES = {
    id: () => jt('settings.specialists.editor.badId', 'Use lower case letters, digits, - and _, starting with a letter or digit.'), name: () => jt('settings.specialists.editor.badName', 'Use one line of up to 80 characters.'),
    description: () => jt('settings.specialists.editor.badDescription', 'Use up to 1,024 characters.'), instructions: () => jt('settings.specialists.editor.badInstructions', 'Shorten the instructions to 24 KB or less.'),
    maxTurns: () => jt('settings.specialists.editor.badMaxTurns', 'Use a whole number from 1 to 200.'), model: () => jt('settings.specialists.editor.badModel', 'That isn\'t a model name.'),
  };
  function fieldError(code, field, value) {
    if (code === 'duplicate_id' || code === 'reserved') return actionFailed(code);
    if (code === 'missing_field' || !String(value ?? '').trim()) return jt('settings.specialists.editor.required', 'Fill this in.');
    return Object.hasOwn(BAD_VALUES, field) ? BAD_VALUES[field]() : jt('settings.specialists.editor.badValue', 'This value isn\'t accepted.');
  }

  const DROP_REASONS = {
    no_equal: () => jt('settings.specialists.drop.noEqual', 'Jenny has nothing like it'), never_given: () => jt('settings.specialists.drop.neverGiven', 'Jenny never gives this to a helper'),
    other_model: () => jt('settings.specialists.drop.otherModel', 'Jenny does not use another app\'s model names'), inline_server: () => jt('settings.specialists.drop.inlineServer', 'a server written inside the file is not added'),
    not_supported: () => jt('settings.specialists.drop.notSupported', 'Jenny does not support it'),
  };
  const dropReason = (reason) => (Object.hasOwn(DROP_REASONS, reason) ? DROP_REASONS[reason]() : DROP_REASONS.not_supported());

  function modeText(mode) {
    if (mode === 'read') return jt('settings.specialists.value.readOnly', 'Reads only');
    if (mode === 'write') return jt('settings.specialists.value.mayEdit', 'May edit files');
    return jt('settings.specialists.value.asChat', 'As the chat');
  }
  function notesText(scope) {
    if (scope === 'project') return jt('settings.specialists.value.notesProject', 'For this project');
    if (scope === 'local') return jt('settings.specialists.value.notesLocal', 'For this project, on this PC\'s models only');
    if (scope === 'user') return jt('settings.specialists.value.notesUser', 'Everywhere');
    return jt('settings.specialists.value.notesNone', 'Keeps no notes');
  }
  const none = () => jt('settings.specialists.value.none', 'None');
  const notSet = () => jt('settings.specialists.value.notSet', 'Not set');
  // One setting's value, for the list of what changed and what an import keeps.
  function settingText(key, value) {
    if (key === 'mode') return modeText(value);
    if (key === 'memoryScope') return notesText(value);
    if (key === 'hooks') return value?.length ? String(value.length) : none();
    if (key === 'context') return value ? jt('settings.specialists.value.fork', 'Asked for') : notSet();
    if (value === null && key === 'tools') return jt('settings.specialists.editor.toolsAll', 'Everything the chat has');
    if (value === null && key === 'skills') return jt('settings.specialists.editor.skillsAll', 'Every skill');
    if (key === 'effort' && !value) return jt('settings.specialists.value.defaultEffort', 'Default');
    if (key === 'model' && !value) return jt('settings.specialists.editor.sameAsChat', 'Same as the chat');
    if (Array.isArray(value)) return value.length ? value.join(', ') : none();
    if (value) return String(value);
    return key === 'mcpServers' ? none() : notSet();
  }

  // ---- Shared markup ----

  function backButton(ui) {
    return `<div class="sp-screen-head">${ui.actionButton({ id: 'sp-back', label: jt('settings.specialists.back', 'Back to specialists'), variant: 'ghost', size: 'sm' })}</div>`;
  }
  function whereControl(ui, escapeHtml, { id, origin, hasProject }) {
    const reasonId = `${id}-reason`;
    const label = jt('settings.specialists.where', 'Where');
    return `<div class="sp-field"><span class="sp-field-label">${escapeHtml(label)}</span>`
      + ui.segmented({
        id, ariaLabel: label, value: origin, describedBy: hasProject ? '' : reasonId,
        options: [
          { value: 'project', label: jt('settings.specialists.thisProject', 'This project'), disabled: !hasProject },
          { value: 'personal', label: jt('settings.specialists.personal', 'Personal') },
        ],
      })
      + (hasProject ? '' : `<p class="sp-note" id="${reasonId}">${escapeHtml(jt('settings.specialists.noProjectWhere', '“This project” needs a project with a folder.'))}</p>`)
      + '</div>';
  }

  // ---- Review ----

  const SETTINGS = ['name', 'description', 'tools', 'disallowedTools', 'skills', 'mcpServers', 'model', 'effort', 'mode', 'memoryScope', 'maxTurns', 'hooks', 'context'];
  const changedSettings = (before, now) => SETTINGS.filter((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(now[key] ?? null));

  // Row 257 Wave 6: the hooks of a specialist. A hook or a script with a `code` can't be approved.
  const hooksBlocked = (hooks) => (hooks || []).some((hook) => hook.code || hook.files.some((file) => file.code));
  const blockedText = () => jt('settings.specialists.review.hookBlocked', 'One of its hooks can\'t be used as written, so it can\'t be approved.');
  function hookCodeText(code) {
    if (code === 'unlisted_file') return jt('settings.specialists.review.hookUnlisted', 'It runs a file that isn\'t listed under files, so it can\'t be approved.');
    if (code === 'bad_program') return jt('settings.specialists.review.hookBadProgram', 'Its program can\'t be used, so it can\'t be approved.');
    return blockedText();
  }
  // When it runs: the two chat events are the helper's own here, the tool events read as on the project hooks page.
  function hookWhenText(hook) {
    if (hook.event === 'turn_end') return jt('settings.specialists.review.hookEnd', 'When the helper finishes');
    if (hook.event === 'session_start') return jt('settings.specialists.review.hookStart', 'When the helper starts');
    return primitives().projectHooks.whenText(hook);
  }
  const commandText = (command) => (command || []).map((argument) => (argument === '' || /\s/.test(argument) ? `"${argument}"` : argument)).join(' ');
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  const MISSING_REASONS = {
    not_for_helpers: () => jt('settings.specialists.missing.notForHelpers', 'helpers can\'t use it'), read_only: () => jt('settings.specialists.missing.readOnly', 'it changes things and this specialist only reads'),
    not_in_chat: () => jt('settings.specialists.missing.notInChat', 'turned off for chats'), off: () => jt('settings.specialists.missing.off', 'turned off'),
    unknown: () => jt('settings.specialists.missing.unknown', 'not found'), not_for_writers: () => jt('settings.specialists.missing.notForWriters', 'not given to a specialist that may edit files'),
    no_read_tools: () => jt('settings.specialists.missing.noReadTools', 'none of its tools only read'),
  };
  function missingText({ kind, name, reason }) {
    const why = Object.hasOwn(MISSING_REASONS, reason) ? MISSING_REASONS[reason]() : jt('settings.specialists.missing.unavailable', 'not available');
    if (kind === 'skill') return jt('settings.specialists.missing.skill', 'Skill {name}: {reason}', { name, reason: why });
    if (kind === 'server') return jt('settings.specialists.missing.server', 'Server {name}: {reason}', { name, reason: why });
    return jt('settings.specialists.missing.tool', 'Tool {name}: {reason}', { name, reason: why });
  }

  // The pieces of the page's review: the diff, the changed settings, what it can use and the plain facts.
  function reviewParts(escapeHtml) {
    const paragraph = (text, className = 'sp-note') => `<p class="${className}">${escapeHtml(text)}</p>`;
    const label = (text) => paragraph(text, 'sp-label');
    // The parser drops one newline after <pre>, so one is added to keep the text's own.
    const codeBlock = (text) => `<pre class="sp-code" tabindex="0">\n${escapeHtml(text)}</pre>`;

    function diffMarkup(before, after) {
      const approvalDiff = globalThis.rendererApprovalEditDiff || (typeof require === 'function' ? require('../chat/renderer-approval-edit-diff') : null);
      const lines = approvalDiff?.diffLines(before, after); // loaded at boot with the Chat workbench
      if (!lines) {
        return label(jt('settings.specialists.review.before', 'Before')) + codeBlock(before)
          + label(jt('settings.specialists.review.now', 'Now')) + codeBlock(after);
      }
      const signs = { ctx: '  ', del: '- ', add: '+ ' };
      const words = { del: jt('settings.specialists.review.removed', 'removed'), add: jt('settings.specialists.review.added', 'added') };
      return `<div class="sp-code sp-diff" tabindex="0">${lines.map(({ kind, text }) => `<div class="sp-line sp-line--${kind}">`
        + `<span aria-hidden="true">${signs[kind]}</span>${words[kind] ? `<span class="sr-only">${escapeHtml(words[kind])} </span>` : ''}`
        + `${escapeHtml(text)}</div>`).join('')}</div>`;
    }

    function settingChanges(before, now) {
      const items = changedSettings(before, now).map((key) => {
        const name = fieldLabel(key);
        const setting = name.charAt(0).toUpperCase() + name.slice(1);
        const old = settingText(key, before[key]);
        const next = settingText(key, now[key]);
        return old === next ? jt('settings.specialists.review.settingEdited', '{setting}: edited', { setting })
          : jt('settings.specialists.review.settingChange', '{setting}: {old} → {now}', { setting, old, now: next });
      });
      if (!items.length) return paragraph(jt('settings.specialists.review.noSettingChanges', 'No settings changed.'));
      return `<ul class="sp-list">${items.map((text) => `<li>${escapeHtml(text)}</li>`).join('')}</ul>`;
    }

    function accessMarkup(access) {
      const tools = access.tools?.length ? access.tools.join(', ') : jt('settings.specialists.review.noTools', 'Nothing in this chat');
      let skills = jt('settings.specialists.review.allSkills', 'Every skill of the chat');
      if (access.skills) skills = access.skills.length ? access.skills.join(', ') : jt('settings.specialists.value.none', 'None');
      const missing = access.missing || [];
      return label(jt('settings.specialists.review.canUse', 'What it can use'))
        + paragraph(jt('settings.specialists.review.tools', 'Tools: {list}', { list: tools }))
        + (access.writeTools?.length ? paragraph(jt('settings.specialists.review.writeTools', 'When it is started to edit files, also: {list}', { list: access.writeTools.join(', ') })) : '')
        + paragraph(jt('settings.specialists.review.skills', 'Skills: {list}', { list: skills }))
        + (missing.length ? `<ul class="sp-list">${missing.map((item) => `<li>${escapeHtml(missingText(item))}</li>`).join('')}</ul>` : '');
    }

    function factsMarkup(definition) {
      const facts = [];
      if (definition.mode) facts.push(modeText(definition.mode));
      if (definition.model) facts.push(jt('settings.specialists.review.model', 'Model: {model}', { model: definition.model }));
      if (definition.effort) facts.push(jt('settings.specialists.review.effort', 'Effort: {effort}', { effort: definition.effort }));
      if (definition.maxTurns) facts.push(jt('settings.specialists.review.stepLimit', 'Step limit: {n}', { n: definition.maxTurns }));
      if (definition.memoryScope) {
        const kept = definition.memoryScope === 'user'
          ? jt('settings.specialists.review.notesEverywhere', 'Keeps notes everywhere')
          : jt('settings.specialists.review.notesProject', 'Keeps notes for this project');
        facts.push(`${kept}. ${jt('settings.specialists.review.notesWhere', 'They are on the Memory page.')}`);
      }
      if (definition.context === 'fork') facts.push(jt('settings.specialists.review.copiesChat', 'It starts with a copy of the chat.'));
      return facts.map((fact) => paragraph(fact)).join('');
    }

    // Every hook with what it runs. Commands, paths, matchers and script texts are a file's: all of it is escaped. `open` shows
    // every script at once, for a changed file whose text may be the same while a script is not.
    function hooksMarkup(hooks, { on, open }) {
      if (!hooks?.length) return '';
      const { collapsible } = primitives();
      const fileMarkup = (file, id) => {
        if (file.code === 'not_text') return paragraph(jt('settings.specialists.review.hookNotText', '{path} isn\'t text, so it can\'t be shown or approved.', { path: file.path }));
        if (file.code || typeof file.text !== 'string') return paragraph(jt('settings.specialists.review.hookUnreadable', 'Can\'t read {path}', { path: file.path }));
        const lines = file.lines ?? file.text.split('\n').length;
        const title = jtn('settings.specialists.review.hookScript', lines, { path: file.path, count: lines }, 'Script {path}, {count} line', 'Script {path}, {count} lines');
        return collapsible.trigger({ id, open, className: 'sp-disclosure', children: escapeHtml(title) })
          + collapsible.content({ id, open, children: codeBlock(file.text) });
      };
      const intro = jt('settings.specialists.review.hooksIntro', 'These programs run on this PC with your rights while a helper works as this specialist. Approving covers these exact scripts.');
      const off = on === false ? ` ${jt('settings.specialists.review.hooksOff', 'Project hooks are turned off, so these don\'t run now.')}` : '';
      const reach = jt('settings.specialists.review.hooksReach', 'They run in the project folder and can change files there, even when the specialist only reads.');
      return label(jt('settings.specialists.review.hooksHeading', 'Hooks')) + paragraph(intro + off) + paragraph(reach)
        + hooks.map((hook, index) => `<div class="sp-hook">${paragraph(hookWhenText(hook))}`
          + `<pre class="sp-code" tabindex="0" data-hook-command>\n${escapeHtml(commandText(hook.command))}</pre>`
          + paragraph(jt('settings.projectHooks.timeout', 'Stops after {seconds} s', { seconds: hook.timeout_seconds }))
          + (hook.code ? paragraph(hookCodeText(hook.code)) : '')
          + hook.files.map((file, at) => fileMarkup(file, `sp-hook-script-${index}-${at}`)).join('')
          + '</div>').join('');
    }
    return { paragraph, label, codeBlock, diffMarkup, settingChanges, accessMarkup, factsMarkup, hooksMarkup };
  }

  // ---- Editor ----

  function slugFrom(name) {
    return String(name || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-').slice(0, 64).replace(/^-+|-+$/gu, '');
  }
  const skillMatches = (name, id) => id === name || id.slice(id.indexOf('/') + 1) === name;

  function draftOf(review, hasProject) {
    const fields = review?.source.fields || {};
    const list = (value) => (Array.isArray(value) ? [...value] : []);
    return {
      origin: review ? review.row.origin : (hasProject ? 'project' : 'personal'),
      name: fields.name || '', id: fields.id || '', description: fields.description || '',
      instructions: review?.source.instructions || '', mode: fields.mode || '',
      toolsOnly: Array.isArray(fields.tools), tools: list(fields.tools),
      skillsOnly: Array.isArray(fields.skills), skills: list(fields.skills),
      mcpServers: list(fields.mcpServers), effort: fields.effort || '', model: fields.model || '',
      maxTurns: fields.maxTurns ? String(fields.maxTurns) : '', memoryScope: fields.memoryScope || '',
    };
  }

  // The rows of one checkbox list: what can be picked, then the file's own names that are not among them.
  function choiceRows(offered, held, matches) {
    const extra = held.filter((name) => !offered.some((row) => matches(name, row.name)));
    return [...offered, ...extra.map((name) => ({ name, missing: true }))];
  }

  // Settings the editor has no control for go back to the file as they were.
  const keptOf = (fields) => Object.fromEntries(['disallowedTools', 'hooks', 'context']
    .filter((key) => fields[key]?.length).map((key) => [key, fields[key]]));

  // Only what is set, so the file says nothing it does not mean.
  function fieldsOf(draft, kept) {
    const out = { id: draft.id, name: draft.name, description: draft.description };
    if (draft.toolsOnly) out.tools = draft.tools;
    if (draft.skillsOnly) out.skills = draft.skills;
    if (draft.mcpServers.length) out.mcpServers = draft.mcpServers;
    for (const key of ['model', 'effort', 'mode', 'memoryScope']) if (draft[key].trim()) out[key] = draft[key].trim();
    if (draft.maxTurns !== '') out.maxTurns = Number(draft.maxTurns);
    return { ...out, ...kept };
  }

  /**
   * @param {object} env `{ escapeHtml, host(), run(method, args), confirm(spec), leave(outcome), current(screen), repaint(), note(text) }`
   * @param {object} options `review` is null for a new specialist; `choices` is null when they could not be read
   */
  function createEditor(env, { projectId, projectName, review, choices }) {
    const ui = primitives();
    const { escapeHtml } = env;
    const session = sessions += 1;
    const editing = Boolean(review);
    const draft = draftOf(review, Boolean(projectId));
    const kept = keptOf(review?.source.fields || {});
    const replaces = editing ? { file: review.row.file, sha256: review.sha256 } : null;
    const initial = JSON.stringify(draft);
    const openedMode = draft.mode;
    const rows = {
      tools: choiceRows((choices?.tools || []).map((tool) => ({ name: tool.name, writes: tool.writes === true })), draft.tools, (a, b) => a === b),
      skills: choiceRows((choices?.skills || []).map((name) => ({ name })), draft.skills, skillMatches),
      mcpServers: choiceRows((choices?.servers || []).map((server) => ({ name: server.name, off: server.on !== true })), draft.mcpServers, (a, b) => a === b),
    };
    let idTouched = editing;
    let error = null;
    let errors = 0;
    let saving = false;

    const note = (text, id = '') => `<p class="sp-note"${id ? ` id="${id}"` : ''}>${escapeHtml(text)}</p>`;
    const shownError = (field) => Boolean(error && !error.cleared && error.field === field);
    const errorLine = (field) => (shownError(field) ? `<p class="sp-error" id="sp-error-${field}">${escapeHtml(error.text)}</p>` : '');
    const typeNote = () => jt('settings.specialists.editor.typeToUse', 'Type /helper-{id} in a chat to use it.', { id: draft.id || '…' });

    function textRow(name, label, extra = {}, help = '') {
      const helpId = help ? `sp-help-${name}` : '';
      const describedBy = [helpId, shownError(name) ? `sp-error-${name}` : ''].filter(Boolean).join(' ');
      return '<div class="sp-field">'
        + ui.textField({ id: `sp-${name}`, label, value: draft[name], dataset: { field: name }, describedBy, ...extra })
        + (help ? note(help, helpId) : '') + errorLine(name) + '</div>';
    }

    const isOn = (kind, row) => (kind === 'skills' && !row.missing
      ? draft.skills.some((name) => skillMatches(name, row.name)) : draft[kind].includes(row.name));

    function checkList(kind, label) {
      const items = rows[kind].map((row, index) => {
        const readOnly = row.writes === true && draft.mode === 'read';
        let text = row.name;
        if (row.missing && choices) text = jt('settings.specialists.editor.notAvailable', '{name} (not available)', { name: row.name });
        else if (row.off) text = jt('settings.specialists.editor.turnedOff', '{name} (turned off)', { name: row.name });
        else if (readOnly) text = jt('settings.specialists.editor.leftOut', '{name} (changes things, so not while it reads only)', { name: row.name });
        return ui.checkbox({ id: `sp-${kind}-${index}`, label: text, checked: isOn(kind, row), disabled: readOnly || row.off === true,
          dataset: { kind, index: String(index) } });
      }).join('');
      return `<div class="sp-checks" role="group" aria-label="${escapeHtml(label)}">${items}</div>`;
    }

    function pickSection(field, label, allLabel) {
      const only = field === 'tools' ? draft.toolsOnly : draft.skillsOnly;
      return `<div class="sp-field" data-section="${field}"><span class="sp-field-label">${escapeHtml(label)}</span>`
        + ui.segmented({ id: `sp-${field}`, ariaLabel: label, value: only ? 'only' : 'all',
          options: [{ value: 'all', label: allLabel }, { value: 'only', label: jt('settings.specialists.editor.onlyThese', 'Only these') }] })
        + (only ? checkList(field, label) : '') + errorLine(field) + '</div>';
    }

    function selectRow(name, label, options, hint = '') {
      return '<div class="sp-field">'
        + ui.selectField({ id: `sp-${name}`, label, value: draft[name], options, hint, dataset: { field: name } })
        + errorLine(name) + '</div>';
    }

    function modeRow() {
      const label = jt('settings.specialists.editor.mode', 'Mode');
      return `<div class="sp-field" data-section="mode"><span class="sp-field-label">${escapeHtml(label)}</span>`
        + ui.segmented({ id: 'sp-mode', ariaLabel: label, value: draft.mode === 'read' ? 'read' : '',
          options: [{ value: '', label: modeText('') }, { value: 'read', label: jt('settings.specialists.editor.readOnly', 'Read only') }] })
        + (openedMode === 'write' && draft.mode === 'write' ? note(jt('settings.specialists.editor.writes', 'This file says it may edit files. That is kept.')) : '')
        + errorLine('mode') + '</div>';
    }

    function whereRow() {
      if (!editing) return whereControl(ui, escapeHtml, { id: 'sp-where', origin: draft.origin, hasProject: Boolean(projectId) });
      return `<div class="sp-field"><span class="sp-field-label">${escapeHtml(jt('settings.specialists.where', 'Where'))}</span>`
        + `<p class="sp-fixed">${escapeHtml(draft.origin === 'project' ? projectName : jt('settings.specialists.personal', 'Personal'))}</p></div>`;
    }

    function markup() {
      const heading = editing
        ? jt('settings.specialists.editor.editHeading', 'Edit {name}', { name: review.row.name || review.row.id })
        : jt('settings.specialists.new', 'New specialist');
      const efforts = [{ value: '', label: jt('settings.specialists.value.defaultEffort', 'Default') },
        ...(draft.effort && !EFFORTS.includes(draft.effort) ? [draft.effort] : []).concat(EFFORTS).map((value) => ({ value, label: value }))];
      const scopes = ['', 'project', 'local', 'user'].map((value) => ({ value, label: notesText(value), disabled: value === 'user' && draft.origin === 'project' }));
      const keptNames = Object.keys(kept).map(fieldLabel).join(', ');
      const serversLabel = jt('settings.specialists.editor.servers', 'MCP servers');
      return `<div class="sp-screen">${backButton(ui)}`
        + `<h5 class="sp-heading" tabindex="-1">${escapeHtml(heading)}</h5>${whereRow()}`
        + textRow('name', jt('settings.specialists.editor.name', 'Name'))
        + textRow('id', jt('settings.specialists.editor.shortName', 'Short name'), {}, typeNote())
        + textRow('description', jt('settings.specialists.editor.description', 'Description'), {},
          jt('settings.specialists.editor.descriptionHelp', 'Jenny reads this to decide when to use it.'))
        + textRow('instructions', jt('settings.specialists.instructions', 'Instructions'), { multiline: true, rows: 12 })
        + modeRow()
        + (choices ? '' : note(jt('settings.specialists.editor.noChoices', 'The lists of tools, skills and servers could not be loaded. The names in the file are kept.')))
        + pickSection('tools', jt('settings.specialists.editor.tools', 'Tools'), jt('settings.specialists.editor.everything', 'Everything'))
        + pickSection('skills', jt('settings.specialists.editor.skills', 'Skills'), jt('settings.specialists.editor.skillsAll', 'Every skill'))
        + `<div class="sp-field" data-section="mcpServers"><span class="sp-field-label">${escapeHtml(serversLabel)}</span>`
        + (rows.mcpServers.length ? checkList('mcpServers', serversLabel) : note(jt('settings.specialists.editor.noServers', 'No servers added.')))
        + errorLine('mcpServers') + '</div>'
        + selectRow('effort', jt('settings.specialists.editor.effort', 'Effort'), efforts)
        + textRow('model', jt('settings.specialists.editor.model', 'Model'), { placeholder: jt('settings.specialists.editor.sameAsChat', 'Same as the chat') })
        + textRow('maxTurns', jt('settings.specialists.editor.stepLimit', 'Step limit'), { type: 'number', min: 1, max: 200, step: 1 })
        + selectRow('memoryScope', jt('settings.specialists.editor.notes', 'Notes'), scopes, draft.origin === 'project'
          ? jt('settings.specialists.editor.everywherePersonal', '“Everywhere” is only for personal specialists.') : '')
        + (keptNames ? note(jt('settings.specialists.editor.kept', 'This file also sets: {names}. They are kept as they are.', { names: keptNames })) : '')
        + '<div class="settings-actions">'
        + ui.actionButton({ id: 'sp-save', label: jt('settings.specialists.editor.save', 'Save'), variant: 'primary', size: 'sm', ariaBusy: saving })
        + ui.actionButton({ id: 'sp-cancel', label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm' })
        + '</div></div>';
    }

    const signature = () => JSON.stringify(['editor', session, draft.origin, draft.mode, draft.toolsOnly, draft.skillsOnly, saving, errors]);

    const byData = (attribute, value) => [...env.host().querySelectorAll(`[data-${attribute}]`)].find((element) => element.dataset[attribute] === value);

    function showError() {
      const control = byData('field', error.field);
      const section = control ? null : byData('section', error.field);
      (control || section)?.setAttribute('aria-invalid', 'true');
      (control || section?.querySelector('input:not([disabled])') || section?.querySelector('[tabindex="0"]'))?.focus();
    }

    async function save() {
      if (saving) return;
      saving = true;
      error = null;
      env.note('');
      const result = await env.run('save', { projectId, origin: draft.origin, fields: fieldsOf(draft, kept), instructions: draft.instructions, replaces });
      saving = false;
      if (!env.current(screen)) return;
      if (result.ok === true) {
        env.leave({ list: result, ref: result.ref, note: result.needs_review === true ? jt('settings.specialists.editor.savedReview', 'Saved. Review it before it can be used.') : '' });
        return;
      }
      errors += 1;
      const field = Object.hasOwn(draft, result.field || '') ? result.field : '';
      if (field) {
        error = { field, text: fieldError(result.code, field, typeof draft[field] === 'string' ? draft[field] : 'set') };
        env.repaint();
        showError();
        return;
      }
      if (result.code === 'changed') env.note(jt('settings.specialists.editor.editedElsewhere', 'The file was edited elsewhere. Go back and open it again.'));
      else env.note(result.field ? `${fieldLabel(result.field)}: ${fieldError(result.code, result.field, 'set')}` : actionFailed(result.code));
    }

    async function close() {
      if (JSON.stringify(draft) !== initial) {
        const yes = await env.confirm({
          title: jt('settings.specialists.editor.discardTitle', 'Discard your changes?'),
          message: jt('settings.specialists.editor.discardMessage', 'What you typed will be lost.'),
          confirmLabel: jt('settings.specialists.editor.discard', 'Discard'), cancelLabel: jt('common.cancel', 'Cancel'), variant: 'danger',
        });
        if (yes !== true || !env.current(screen)) return;
      }
      env.leave({});
    }

    // The message stays until that field is edited; hiding it in place keeps the caret where it is.
    function clearError(element, name) {
      if (!shownError(name)) return;
      error.cleared = true;
      element.removeAttribute('aria-invalid');
      const line = env.host().querySelector('.sp-error');
      if (line) line.hidden = true;
    }

    function input(element) {
      const name = element.dataset.field;
      if (!name || typeof draft[name] !== 'string') return;
      // A number field reports letters as an empty value: keep them as a mistake, not as "no limit".
      draft[name] = element.value === '' && element.validity?.badInput ? 'invalid' : element.value;
      clearError(element, name);
      if (name === 'id') idTouched = true;
      if (name === 'name' && !idTouched) {
        draft.id = slugFrom(draft.name);
        const idInput = byData('field', 'id');
        if (idInput) idInput.value = draft.id;
      }
      if (name === 'id' || name === 'name') {
        const help = env.host().querySelector('#sp-help-id');
        if (help) help.textContent = typeNote();
      }
    }

    function change(element) {
      const { kind, index } = element.dataset;
      if (!kind) { input(element); return; }
      const row = rows[kind]?.[Number(index)];
      if (!row) return;
      const same = (name) => (kind === 'skills' && !row.missing ? skillMatches(name, row.name) : name === row.name);
      if (!element.checked) draft[kind] = draft[kind].filter((name) => !same(name));
      else if (!draft[kind].some(same)) draft[kind] = [...draft[kind], row.name];
      element.closest('.inv-checkbox')?.classList.toggle('inv-checkbox--on', element.checked);
    }

    function segment(id, value) {
      if (id === 'sp-where') draft.origin = value;
      else if (id === 'sp-mode') draft.mode = value === 'read' ? 'read' : (openedMode === 'write' ? 'write' : '');
      else if (id === 'sp-tools') draft.toolsOnly = value === 'only';
      else if (id === 'sp-skills') draft.skillsOnly = value === 'only';
      else return;
      env.repaint();
    }

    const screen = {
      signature, markup, input, change, segment,
      action(action) {
        if (action === 'sp-save') return save();
        return action === 'sp-back' || action === 'sp-cancel' ? close() : null;
      },
    };
    return screen;
  }

  // ---- Import preview ----

  const KEPT_KEYS = ['tools', 'disallowedTools', 'skills', 'mcpServers', 'mode', 'effort', 'maxTurns', 'memoryScope'];
  // An empty list of tools or skills means "none of them", which is something the import keeps.
  function keepsText(definition) {
    const set = KEPT_KEYS.filter((key) => (Array.isArray(definition[key])
      ? definition[key].length > 0 || key === 'tools' || key === 'skills' : Boolean(definition[key])));
    return [fieldLabel('instructions'), ...set.map((key) => `${fieldLabel(key)}: ${settingText(key, definition[key])}`)].join('; ');
  }
  const leavesText = (dropped) => dropped.map((entry) => {
    const names = entry.names?.length ? ` (${entry.names.join(', ')})` : '';
    return `${fieldLabel(entry.field)}${names}: ${dropReason(entry.reason)}`;
  }).join('; ');

  function createImport(env, { projectId, preview }) {
    const ui = primitives();
    const { escapeHtml } = env;
    const session = sessions += 1;
    const items = Array.isArray(preview.items) ? preview.items : [];
    const picked = new Set(items.flatMap((item, index) => (item.ok ? [index] : [])));
    let origin = projectId ? 'project' : 'personal';
    let saving = false;

    const importLabel = () => jt('settings.specialists.import.save', 'Import {n}', { n: picked.size });
    const note = (text) => `<p class="sp-note">${escapeHtml(text)}</p>`;

    function entry(item, index) {
      const definition = item.definition || null;
      const textId = `sp-entry-text-${index}`;
      const dropped = Array.isArray(item.dropped) ? item.dropped : [];
      return '<div class="sp-entry">'
        + ui.checkbox({ id: `sp-pick-${index}`, label: definition?.name || item.file, checked: picked.has(index), disabled: !item.ok,
          dataset: { kind: 'pick', index: String(index) } })
        + note(item.file)
        + (item.ok ? '' : note(jt('settings.specialists.import.cannot', 'Can\'t be imported: {reason}', { reason: fileReason(item.code, item.field) })))
        + (definition ? `<p class="sp-entry-description">${escapeHtml(definition.description)}</p>`
          + note(jt('settings.specialists.import.keeps', 'Keeps: {list}', { list: keepsText(definition) })) : '')
        + (dropped.length ? note(jt('settings.specialists.import.leavesOut', 'Leaves out: {list}', { list: leavesText(dropped) })) : '')
        + (item.instructions
          ? ui.collapsible.trigger({ id: textId, className: 'sp-disclosure', children: escapeHtml(jt('settings.specialists.instructions', 'Instructions')) })
            + ui.collapsible.content({ id: textId, children: `<pre class="sp-code" tabindex="0">\n${escapeHtml(item.instructions)}</pre>` })
          : '')
        + '</div>';
    }

    function markup() {
      return `<div class="sp-screen">${backButton(ui)}`
        + `<h5 class="sp-heading" tabindex="-1">${escapeHtml(jt('settings.specialists.importButton', 'Import from Claude Code'))}</h5>`
        + items.map(entry).join('')
        + whereControl(ui, escapeHtml, { id: 'sp-import-where', origin, hasProject: Boolean(projectId) })
        + '<div class="settings-actions">'
        + ui.actionButton({ id: 'sp-import-save', label: importLabel(), variant: 'primary', size: 'sm', ariaBusy: saving,
          attrs: picked.size ? {} : { 'aria-disabled': true } })
        + `</div>${note(jt('settings.specialists.import.offNote', 'Imported specialists are off until you review them.'))}</div>`;
    }

    async function save() {
      if (saving || !picked.size) return;
      saving = true;
      env.note('');
      const result = await env.run('importSave', { projectId, token: preview.token, picks: [...picked].sort((a, b) => a - b), origin });
      saving = false;
      if (!env.current(screen)) return;
      if (result.ok === true) env.leave({ list: result, results: result.results });
      else if (result.code === 'expired') env.leave({ note: actionFailed(result.code) });
      else env.note(actionFailed(result.code));
    }

    // Ticking and choosing where update in place, so an opened instructions block stays open.
    function change(element) {
      if (element.dataset.kind !== 'pick') return;
      const index = Number(element.dataset.index);
      if (element.checked && items[index]?.ok) picked.add(index); else picked.delete(index);
      element.closest('.inv-checkbox')?.classList.toggle('inv-checkbox--on', element.checked);
      const button = env.host().querySelector('[data-action="sp-import-save"]');
      if (!button) return;
      button.textContent = importLabel();
      if (picked.size) button.removeAttribute('aria-disabled'); else button.setAttribute('aria-disabled', 'true');
    }

    const screen = {
      signature: () => JSON.stringify(['import', session]), markup, change,
      input: () => {},
      segment: (id, value) => { if (id === 'sp-import-where') origin = value; },
      action(action) {
        if (action === 'sp-import-save') return save();
        return action === 'sp-back' ? env.leave({}) : null;
      },
    };
    return screen;
  }

  return { createEditor, createImport, primitives, reviewParts, changedSettings, hooksBlocked, blockedText, fieldLabel, fileReason, actionFailed, settingText, modeText, notesText };
});
