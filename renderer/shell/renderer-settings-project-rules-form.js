/* renderer/shell/renderer-settings-project-rules-form.js - the add/edit form of Terminal commands and MCP tools
 * (row 252): its markup, the line that says what the rule will match, and whether Save may be pressed.
 * Pure: it reads the form and the listed data it is given and touches no DOM. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsProjectRulesForm = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const DECISION_ID = 'permission-rule-decision';
  const COMMAND_ID = 'permission-rule-command';
  const SERVER_ID = 'permission-rule-server';
  const TOOL_ID = 'permission-rule-tool';

  const decisionWords = () => ({
    auto: jt('settings.projectRules.decisionAllow', 'Always allow'),
    ask: jt('settings.projectRules.decisionAsk', 'Ask before'),
    deny: jt('settings.projectRules.decisionNever', 'Never allow'),
  });

  // The translated sentence, escaped, with each user value put where the sentence names it: `code` values set as
  // code, `plain` ones as text. One pass, so a value that looks like a placeholder stays as typed.
  function withCode(escapeHtml, template, code, plain = {}) {
    return escapeHtml(template).replace(/\{(\w+)\}/g, (match, name) => {
      if (Object.hasOwn(code, name)) return `<code>${escapeHtml(code[name])}</code>`;
      return Object.hasOwn(plain, name) ? escapeHtml(plain[name]) : match;
    });
  }

  // --- commands ---------------------------------------------------------------

  // The preview that answers the text now in the field, or null while it is being asked for.
  const currentPreview = (form) => (form.preview && form.preview.for === form.command ? form.preview : null);
  const allowBlocked = (preview) => Boolean(preview) && preview.state !== 'empty' && (preview.state !== 'ok' || !preview.can_allow);

  function allowText(escapeHtml, preview) {
    const command = preview.command;
    const where = {
      host: () => jt('settings.projectRules.previewWhereHost', 'Runs in the project folder, directly on this PC. If you change where commands run, Jenny asks again.'),
      copy: () => jt('settings.projectRules.previewWhereCopy', 'Runs in the project folder, in an isolated copy. If you change where commands run, Jenny asks again.'),
      synced: () => jt('settings.projectRules.previewWhereSynced', 'Runs in the project folder, in a synced copy. If you change where commands run, Jenny asks again.'),
    }[preview.protection];
    return [
      withCode(escapeHtml, jt('settings.projectRules.previewExact', 'Matches {command} exactly. {example} still asks.'), { command, example: `${command} --fix` }),
      where ? escapeHtml(where()) : '',
      escapeHtml(jt('settings.projectRules.previewDeletes', 'Commands that can delete files still ask.')),
    ].filter(Boolean).join(' ');
  }

  function previewHtml(escapeHtml, form) {
    const preview = form.preview;
    if (!preview && form.command.trim()) return ''; // the first answer is on its way
    const state = preview ? preview.state : 'empty';
    if (preview?.failed) return escapeHtml(jt('settings.projectRules.previewFailed', 'Jenny could not check this command. Try again.'));
    if (state === 'joined') return escapeHtml(jt('settings.projectRules.previewJoined', 'This joins more than one command. Add a rule for each command instead. Ask before and Never allow are checked for every part of a joined command. Always allow never covers one.'));
    if (state === 'unreadable') return escapeHtml(jt('settings.projectRules.previewUnreadable', 'Jenny cannot tell which command this is. Type the command itself, without variables, redirects or a shell in front of it.'));
    if (state === 'too_long') return escapeHtml(jt('settings.projectRules.previewTooLong', 'This command is too long for a rule.'));
    if (state !== 'ok') return escapeHtml(jt('settings.projectRules.previewEmpty', 'Type a command to see what the rule will match.'));
    const command = preview.command;
    if (form.decision === 'deny') {
      return withCode(escapeHtml, jt('settings.projectRules.previewNever', 'Jenny never runs {command}, with or without anything after it. A script that runs it on its own is not covered.'), { command });
    }
    if (form.decision === 'ask') {
      return withCode(escapeHtml, jt('settings.projectRules.previewAsk', 'Jenny stops and asks before {command}, with or without anything after it. This also holds in Auto. A script that runs it on its own is not covered.'), { command });
    }
    if (!preview.can_allow) return escapeHtml(jt('settings.projectRules.previewOnceOnly', 'This command can only be allowed once. Choose Ask before or Never allow.'));
    return allowText(escapeHtml, preview);
  }

  // --- MCP ----------------------------------------------------------------

  const serverOf = (data, name) => (data?.mcp_servers || []).find((server) => server.name === name) || null;
  const toolsOf = (data, name) => serverOf(data, name)?.tools || [];

  function mcpPreviewHtml(escapeHtml, form) {
    if (!form.tool) return '';
    const template = {
      auto: () => jt('settings.projectRules.mcpPreviewAllow', 'Jenny uses {tool} on {server} without asking, with any input. If the server or its tools change, she asks again.'),
      ask: () => jt('settings.projectRules.mcpPreviewAsk', 'Jenny stops and asks before {tool} on {server}. This also holds in Auto.'),
      deny: () => jt('settings.projectRules.mcpPreviewNever', 'Jenny never uses {tool} on {server}. Its other tools are not affected.'),
    }[form.decision]();
    // Only the tool is set as code; the server is a name in the sentence.
    return withCode(escapeHtml, template, { tool: form.tool }, { server: form.server });
  }

  function serverOptions(data, form) {
    const servers = data?.mcp_servers || [];
    const options = servers.map((server) => ({
      value: server.name,
      label: server.reviewed
        ? jt('settings.projectRules.serverApproved', '{name} · approved', { name: server.name })
        : jt('settings.projectRules.serverUnreviewed', '{name} · not reviewed yet', { name: server.name }),
      disabled: !server.reviewed && server.name !== form.server,
    }));
    if (form.server && !servers.some((server) => server.name === form.server)) options.push({ value: form.server, label: form.server });
    return options;
  }

  function toolOptions(data, form) {
    const options = toolsOf(data, form.server).map((tool) => ({ value: tool.name, label: tool.label || tool.name }));
    if (form.tool && !options.some((option) => option.value === form.tool)) options.push({ value: form.tool, label: form.tool });
    return options;
  }

  // --- shared -------------------------------------------------------------

  function canSave(form) {
    if (form.kind === 'mcp') return Boolean(form.server && form.tool);
    const preview = currentPreview(form);
    return Boolean(preview) && preview.state === 'ok' && (preview.can_allow || form.decision !== 'auto');
  }

  const previewFor = (escapeHtml, form) => (form.kind === 'mcp' ? mcpPreviewHtml(escapeHtml, form) : previewHtml(escapeHtml, form));

  // ctx: { escapeHtml, actionButton, selectField, textField, segmentedControl }
  function markup(ctx, form, data, saveDisabled) {
    const { escapeHtml, actionButton, selectField, textField, segmentedControl } = ctx;
    const words = decisionWords();
    let fields;
    if (form.kind === 'command') {
      fields = textField({ id: COMMAND_ID, label: jt('settings.projectRules.command', 'Command'), value: form.command, spellcheck: false });
    } else {
      const tools = toolOptions(data, form);
      const serverLabel = jt('settings.projectRules.server', 'Server');
      const toolLabel = jt('settings.projectRules.tool', 'Tool');
      fields = '<div class="permission-rule-pair">'
        + selectField({ id: SERVER_ID, label: serverLabel, ariaLabel: serverLabel, value: form.server, options: serverOptions(data, form) })
        + selectField({
          id: TOOL_ID, label: toolLabel, ariaLabel: toolLabel, value: form.tool, options: tools, disabled: !tools.length,
          hint: tools.length ? '' : jt('settings.projectRules.noTools', 'Turn this server on or test it in Settings › Extensions to see its tools.'),
        })
        + '</div>';
    }
    const blocked = form.kind === 'command' && allowBlocked(currentPreview(form));
    return '<div class="permission-rule-form">' + fields
      + segmentedControl({
        id: DECISION_ID, ariaLabel: jt('settings.projectRules.decision', 'Decision'), value: form.decision,
        options: ['auto', 'ask', 'deny'].map((value) => ({ value, label: words[value], disabled: blocked && value === 'auto' })),
      })
      + `<p class="permission-rule-preview" aria-live="polite">${previewFor(escapeHtml, form)}</p>`
      + '<div class="settings-actions">'
      + actionButton({ id: 'project-rules-save', label: jt('settings.projectRules.save', 'Save rule'), variant: 'primary', size: 'sm', disabled: saveDisabled })
      + actionButton({ id: 'project-rules-cancel', label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm' })
      + '</div></div>';
  }

  return {
    markup, previewFor, canSave, currentPreview, allowBlocked, decisionWords, toolsOf,
    COMMAND_ID, SERVER_ID, TOOL_ID,
  };
});
