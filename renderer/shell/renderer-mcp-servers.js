(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root, require('../inventory/drawer'));
    return;
  }
  root.rendererMcpServers = factory(root, root.inventoryDrawer);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, drawerModule) {
  'use strict';
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var GROUP_ID = 'mcpServersGroup';
  var HOST_ID = 'mcpServersHost';
  // Connection presets (row 53 S4). Code-owned: the limits a preset sets travel on
  // the created row as hidden values; the editor has no fields for them.
  var PRESETS = {
    rea: {
      windowsOnly: true,
      label: function () { return jt('mcp.servers.presetRea', 'Reverse engineering (rea)'); },
      note: function () { return jt('mcp.servers.presetReaNote', 'Filled from the rea preset. Needs Node.js 22.19, 24.11 or newer at C:\\Program Files\\nodejs. The first Test downloads rea-agents and can take about 30 seconds. The preset also sets limits the form does not show: 2,048 MB of memory, 16 processes, Test waits up to 120 seconds and a tool call may run for 300 seconds.'); },
      row: { name: 'rea', transport: 'stdio', command: 'C:\\Program Files\\nodejs\\npx.cmd',
        args: ['-y', 'rea-agents@6.4.0', 'mcp'] },
      extensions: { memory_limit_mb: 2048, max_processes: 16, inspect_timeout_seconds: 120,
        request_timeout_seconds: 300 },
    },
  };

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  // Row 53: the rea row's readiness copy (S9) and Installation section (S8b) live beside this file.
  var reaModule = root.rendererMcpServersRea || (typeof require === 'function' ? require('./renderer-mcp-servers-rea') : null);
  var readinessCopy = reaModule.readinessCopy;
  var SERVICES_READY_EVENT = 'model-library-services-ready', DOT_TONES = { ok: 'ready', error: 'failed', warn: 'warn', muted: 'off' };
  // The record row is built by the Models services module, which loads with the Settings scripts.
  function recordRowBuilder() { var services = root.modelLibraryServices || (typeof module === 'object' && module.exports && typeof require === 'function' ? require('./model-library/model-library-services') : null); return services && services.recordRowHtml; } // the app's `require` is Monaco's AMD loader
  // Row 53 S9: the readiness probe is preset-owned (services/mcp-readiness-probe.js keys it by the
  // same exact names as PRESETS); only those rows render the Check action or a readiness line.
  function hasReadinessProbe(name) { return Object.prototype.hasOwnProperty.call(PRESETS, name); }
  function resolveMcpServerBadge(signals) {
    var source = signals || {};
    if (source.builtin) return { state: 'info', text: 'Built-in' };
    if (source.enabled === false) return { state: 'muted', text: 'Off' };
    if (source.trustStatus !== 'approved') return { state: 'warn', text: jt('mcp.servers.reviewRequired', 'Review required') };
    var status = String(source.status || 'configured').toLowerCase();
    if (status === 'running') return { state: 'success', text: 'Running' };
    if (status === 'failed') return { state: 'error', text: 'Failed' };
    if (status === 'cooldown') return { state: 'warn', text: jt('mcp.servers.coolingDown', 'Cooling down') };
    return { state: 'info', text: 'Approved' };
  }
  function resolveMcpServerStatusDot(signals) {
    var badge = resolveMcpServerBadge(signals);
    return badge.state === 'success' ? 'ok' : badge.state === 'error' ? 'error'
      : badge.state === 'warn' ? 'warn' : 'muted';
  }
  function mapMcpFailureMessage(message) {
    var text = String(message || '').trim();
    if (/:\s*PermissionError\s*$/.test(text)) return jt('mcp.servers.privateAddressBlocked', 'URL points to a private or local address, which is blocked.');
    if (/:\s*ValueError\s*$/.test(text)) return jt('mcp.servers.invalidUrl', 'URL is invalid. Use http or https without embedded credentials.');
    return text;
  }
  function normalizeDiscoveryServer(value) {
    var row = value && typeof value === 'object' ? value : {};
    var trust = row.trust && typeof row.trust === 'object' ? row.trust : {};
    return { name: String(row.name || ''), builtin: row.builtin === true, transport: String(row.transport || 'stdio'),
      status: String(row.status || 'configured'), toolsCount: Number(row.toolsCount) || 0, promptsCount: Number(row.promptsCount) || 0,
      command: String(row.command || ''), url: String(row.url || ''), enabled: row.enabled === true,
      args: Array.isArray(row.args) ? row.args.map(function (item) { return String(item); }) : [],
      trustStatus: String(trust.status || 'pending'), reviewedAt: String(trust.reviewed_at || ''),
      configurationDigest: String(trust.configuration_digest || ''),
      toolsDigest: String(trust.advertised_tools_digest || ''), failure: row.failure || null,
      auth: row.auth || null, readOnlyAutoAllow: row.readOnlyAutoAllow === true,
      disabledTools: Array.isArray(row.disabledTools) ? row.disabledTools.filter(function (item) { return typeof item === 'string'; }) : [],
      readiness: hasReadinessProbe(row.name) && row.readiness && typeof row.readiness === 'object' ? row.readiness : null };
  }
  function normalizeDiscoveryState(payload) {
    var source = payload && typeof payload === 'object' ? payload : {};
    return { loaded: true, schemaVersion: Number(source.schemaVersion) || 1,
      readOnly: source.readOnly === true, remediationReason: String(source.remediationReason || ''),
      migrated: source.migrated === true, sseEnabled: source.sseEnabled === true,
      servers: Array.isArray(source.servers) ? source.servers.map(normalizeDiscoveryServer) : [] };
  }
  function normalizeAuthState(payload) {
    var source = payload && typeof payload === 'object' ? payload : {};
    return { loaded: source.loaded !== false, store: source.store || { status: 'unavailable' },
      servers: Array.isArray(source.servers) ? source.servers : [] };
  }
  function buildServerViewModel(server) {
    return { server: server, badge: resolveMcpServerBadge(server), dot: resolveMcpServerStatusDot(server),
      muted: server.enabled === false, authHint: server.auth ? jt('mcp.servers.authenticationConfigured', 'authentication configured') : '' };
  }
  function encodeName(name) {
    var encoded = '';
    for (var index = 0; index < name.length; index += 1) encoded += name.charCodeAt(index).toString(16) + '_';
    return encoded;
  }
  function toggleId(name) { return 'mcpServerToggle_' + encodeName(name); }
  function readOnlyToggleId(name) { return 'mcpServerReadOnly_' + encodeName(name); }
  // '__' cannot occur inside one encoded name (every character ends in a single '_').
  function toolToggleId(serverName, toolName) { return 'mcpServerTool_' + encodeName(serverName) + '__' + encodeName(toolName); }
  // The store keeps a disabled name only when it is 1-128 characters without control characters.
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point.
  function toolNameStorable(name) { return name.length > 0 && name.length <= 128 && !/[\u0000-\u001f\u007f-\u009f]/.test(name); }

  function createMcpServersController(deps) {
    var options = deps || {};
    var windowRef = options.windowRef || root;
    var documentRef = options.documentRef || windowRef.document;
    var platform = String(options.platform || windowRef.navigator?.platform || '');
    var isWindows = /^win/i.test(platform);
    var actionButton = root.inventoryActionButton;
    var textField = root.inventoryTextField;
    var selectField = root.inventorySelectField;
    var discovery = normalizeDiscoveryState({});
    var auth = normalizeAuthState({});
    var busy = '';
    var inspections = new Map();
    var drawerState = null;
    var drawnKey = '';
    var disposed = false;
    var loadPromise = null;
    var pendingFocusIdentity = null;
    var confirmDialog = null;
    var installSection = reaModule.createInstallSection({ hasReadinessProbe: hasReadinessProbe, bridge: bridge,
      servers: function () { return discovery.servers; }, run: run, confirmDanger: confirmDanger,
      drawerActiveFor: drawerActiveFor, drawDrawer: drawDrawer,
      drawerPanel: function () { return documentRef?.querySelector('#mcpServerDetailsDrawer .inv-drawer-panel'); },
      isBusy: function () { return Boolean(busy); }, isDisposed: function () { return disposed; },
      showToast: function (message, toastOptions) { options.showToastMessage?.(message, toastOptions); } });
    var drawer = drawerModule.createDrawer({ documentRef: documentRef,
      overlayManager: options.overlayManager, id: 'mcpServerDetailsDrawer' });
    function availablePresets() {
      return Object.keys(PRESETS).filter(function (id) { return !PRESETS[id].windowsOnly || isWindows; });
    }
    function bridge() { return windowRef.jennyShell?.mcpDiscovery || null; }
    function authBridge() { return windowRef.jennyShell?.mcpAuth || null; }
    function host() { return documentRef?.getElementById(HOST_ID) || null; }
    function serverByName(name) { return discovery.servers.find(function (row) { return row.name === name; }) || null; }
    function reportBridgeFailure(event, name, message) {
      options.showToastMessage?.(message, { tone: 'warning' });
      options.appendClientLog?.('WARN', event, { name: name });
    }

    function ensureConfirmDialog() {
      if (confirmDialog) return confirmDialog;
      var factory = root.rendererIdeConfirmDialog?.createIdeConfirmDialog;
      var overlay = root.inventoryHelpOverlay?.createHelpOverlay;
      if (!factory || !overlay) return null;
      confirmDialog = factory({ document: documentRef, actionButton: actionButton,
        helpOverlayFactory: overlay, hostId: 'mcpServersConfirmOverlay' });
      return confirmDialog;
    }
    async function confirmDanger(config) {
      if (typeof options.confirmDanger === 'function') return options.confirmDanger(config);
      try { return await ensureConfirmDialog()?.confirm?.({ ...config, variant: 'danger' }) === true; }
      catch (_error) { return false; }
    }
    function focusIdentityFor(target) {
      if (target?.dataset?.invToggle) return { kind: 'toggle', id: target.dataset.invToggle };
      if (target?.dataset?.mcpServersAction) return { kind: 'action', action: target.dataset.mcpServersAction,
        name: target.dataset.mcpServerName || '' };
      return null;
    }
    function captureFocus() {
      var active = documentRef?.activeElement;
      return host()?.contains(active) ? focusIdentityFor(active) : null;
    }
    function resolveFocusTarget(identity) {
      if (!identity) return null;
      return identity.kind === 'toggle'
        ? Array.from(documentRef.querySelectorAll('[data-inv-toggle]')).find(function (node) {
          return node.dataset.invToggle === identity.id;
        })
        : Array.from(documentRef.querySelectorAll('[data-mcp-servers-action]')).find(function (node) {
          return node.dataset.mcpServersAction === identity.action
            && (node.dataset.mcpServerName || '') === identity.name;
        });
    }
    function restoreFocus(identity) {
      resolveFocusTarget(identity)?.focus?.();
    }
    function focusRestoreHandle(identity) {
      if (!identity) return null;
      return { get isConnected() { return Boolean(resolveFocusTarget(identity)); },
        focus: function () { resolveFocusTarget(identity)?.focus?.(); } };
    }
    function drawerActiveFor(name, kind) {
      return !disposed && drawer.isOpen() && drawerState
        && (name === undefined || drawerState.name === name)
        && (kind === undefined || drawerState.kind === kind);
    }
    function setDrawerBusy(active) {
      var panel = documentRef?.querySelector('#mcpServerDetailsDrawer .inv-drawer-panel');
      if (!panel) return;
      panel.setAttribute('aria-busy', String(Boolean(active)));
      panel.querySelectorAll('button:not([data-drawer-close]),input,select,textarea').forEach(function (control) {
        if (active) {
          control.dataset.mcpBusyWasDisabled = String(Boolean(control.disabled));
          control.disabled = true;
        } else if (control.dataset.mcpBusyWasDisabled !== undefined) {
          control.disabled = control.dataset.mcpBusyWasDisabled === 'true';
          delete control.dataset.mcpBusyWasDisabled;
        }
      });
      var status = panel.querySelector('[data-mcp-drawer-operation-status]');
      if (active && !status) panel.querySelector('.inv-drawer-body')?.insertAdjacentHTML('afterbegin',
        '<p class="settings-note" role="status" data-mcp-drawer-operation-status>' + escapeHtml(jt('mcp.servers.working', 'Working…')) + '</p>');
      else if (!active) status?.remove();
    }
    function editorMarkup(name, server) {
      if (!textField || !selectField) return '<div class="settings-note">' + escapeHtml(jt('mcp.servers.editorUnavailable', 'Connection editor is unavailable.')) + '</div>';
      var row = server || {};
      var authKind = String(row.auth?.kind || 'none');
      var remote = row.transport === 'sse';
      var presets = !name && availablePresets().length ? '<div class="mcp-presets"><span>' + escapeHtml(jt('mcp.servers.startFromPreset', 'Start from a preset')) + '</span>'
        + availablePresets().map(function (id) { return actionButton({ label: PRESETS[id].label(), variant: 'ghost', size: 'sm',
          disabled: Boolean(busy), dataset: { 'mcp-servers-action': 'preset', 'mcp-server-name': '', 'mcp-preset': id } }); }).join('')
        + '</div>' : '';
      var presetNote = !name && PRESETS[drawerState?.preset] ? '<p class="settings-note" data-mcp-preset-note>'
        + escapeHtml(PRESETS[drawerState.preset].note()) + '</p>' : '';
      return '<div class="mcp-server-editor" data-mcp-editor data-mcp-original-name="' + escapeHtml(name) + '">' + presets
        + textField({ id: 'mcpServerName', label: jt('mcp.servers.connectionName', 'Connection name'), value: row.name || '', maxLength: 64 })
        + selectField({ id: 'mcpServerTransport', label: jt('mcp.servers.transport', 'Transport'), value: row.transport || 'stdio',
          options: [{ value: 'stdio', label: jt('mcp.servers.localStdio', 'Local stdio') }, { value: 'sse', label: jt('mcp.servers.remoteSse', 'Remote SSE') }] })
        + textField({ id: 'mcpServerTarget', label: row.transport === 'sse' ? jt('mcp.servers.httpsUrl', 'HTTPS URL') : jt('mcp.servers.command', 'Command'),
          value: row.transport === 'sse' ? row.url || '' : row.command || '', maxLength: 2048 })
        + '<div class="mcp-editor-group" data-mcp-field-group="stdio"' + (remote ? ' hidden' : '') + '>'
        + textField({ id: 'mcpServerArgs', label: jt('mcp.servers.arguments', 'Arguments (one per line)'),
          value: Array.isArray(row.args) ? row.args.join('\n') : '', maxLength: 4096, multiline: true, edgeSpaces: 'lines' })
        + '</div><div class="mcp-editor-group" data-mcp-field-group="remote"' + (remote ? '' : ' hidden') + '>'
        + selectField({ id: 'mcpServerAuthKind', label: jt('mcp.servers.authentication', 'Authentication'), value: authKind,
          options: [{ value: 'none', label: jt('common.none', 'None') }, { value: 'bearer', label: jt('mcp.servers.bearerToken', 'Bearer token') },
            { value: 'oauth_client_credentials', label: jt('mcp.servers.oauthClientCredentials', 'OAuth client credentials') }] })
        + '<div class="mcp-editor-group" data-mcp-field-group="oauth"' + (authKind === 'oauth_client_credentials' ? '' : ' hidden') + '>'
        + textField({ id: 'mcpServerTokenUrl', label: jt('mcp.servers.oauthTokenUrl', 'OAuth token URL'), value: row.auth?.token_url || '', maxLength: 2048 })
        + textField({ id: 'mcpServerClientId', label: jt('mcp.servers.oauthClientId', 'OAuth client ID'), value: row.auth?.client_id || '', maxLength: 512 })
        + textField({ id: 'mcpServerScope', label: jt('mcp.servers.oauthScope', 'OAuth scope'), value: row.auth?.scope || '', maxLength: 1024 })
        + '</div></div>' + presetNote
        + '<div class="settings-actions">' + actionButton({ label: name ? jt('mcp.servers.saveChanges', 'Save changes') : jt('mcp.servers.createConnection', 'Create connection'), size: 'sm',
          dataset: { 'mcp-servers-action': 'save-editor', 'mcp-server-name': name } })
        + actionButton({ label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm', dataset: {
          'mcp-servers-action': 'cancel-drawer', 'mcp-server-name': name } }) + '</div></div>';
    }
    function credentialMarkup(name) {
      return '<div class="mcp-server-editor" data-mcp-credential-editor>'
        + textField({ id: 'mcpServerCredential', label: jt('mcp.servers.secret', 'Secret'), value: '', type: 'password', maxLength: 8192 })
        + '<div class="settings-actions">' + actionButton({ label: jt('mcp.servers.saveCredential', 'Save credential'), size: 'sm',
          dataset: { 'mcp-servers-action': 'save-credential', 'mcp-server-name': name } })
        + actionButton({ label: jt('mcp.servers.clearCredential', 'Clear credential'), variant: 'danger', size: 'sm',
          dataset: { 'mcp-servers-action': 'clear-credential', 'mcp-server-name': name } })
        + actionButton({ label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm', dataset: {
          'mcp-servers-action': 'details', 'mcp-server-name': name } }) + '</div></div>';
    }
    // One switch per discovered tool, on unless the owner switched it off; it narrows what a model is offered.
    function toolRowMarkup(server, tool) {
      var id = toolToggleId(server.name, tool.name);
      var label = jt('mcp.servers.toolAllowLabel', 'Allow {tool}', { tool: tool.name });
      return '<div class="settings-field-row mcp-tool-row"><span class="settings-field-row-text"><strong>' + escapeHtml(tool.name) + '</strong>'
        + (tool.description ? '<small>' + escapeHtml(tool.description) + '</small>' : '') + '</span>'
        + '<span hidden id="' + escapeHtml(id + '_label') + '">' + escapeHtml(label) + '</span>'
        + (root.inventoryToggleSwitch?.toggleSwitch?.({ id: id, bare: true, labelledBy: id + '_label',
          checked: server.disabledTools.indexOf(tool.name) < 0,
          disabled: discovery.readOnly || Boolean(busy) || !toolNameStorable(tool.name) }) || '') + '</div>';
    }
    function groupHeading(text, count) {
      return '<h3>' + escapeHtml(text) + (count === null ? '' : ' <span class="mcp-group-count">' + count + '</span>') + '</h3>';
    }
    function detailRow(label, valueHtml) { return '<div><dt>' + escapeHtml(label) + '</dt><dd>' + valueHtml + '</dd></div>'; }
    // What this connection is waiting for, in one line; nothing once it is on and its tools are listed.
    function nextStepCopy(server, inspection) {
      if (server.trustStatus !== 'approved') {
        return !inspection ? jt('mcp.servers.nextTest', 'Test the connection to see its tools, then approve them.')
          : jt('mcp.servers.nextApprove', 'Look through the tools, switch off any you do not want, then approve. You can turn the connection on after that.');
      }
      if (!server.enabled) return jt('mcp.servers.nextTurnOn', 'Its tools are approved. Turn the connection on in the list to use it.');
      return inspection ? '' : jt('mcp.servers.nextListTools', 'Test the connection to list its tools and switch any off.');
    }
    function overviewMarkup(server, inspection) {
      var pending = server.trustStatus !== 'approved';
      var remote = server.transport === 'sse';
      var target = remote ? server.url : [server.command].concat(server.args || []).filter(Boolean).join(' ');
      var count = inspection ? inspection.toolCount : server.toolsCount;
      var facts = [remote ? jt('mcp.servers.runsRemotely', 'remote server') : jt('mcp.servers.runsLocally', 'runs on this PC')];
      if (count || inspection) facts.unshift(count === 1 ? jt('mcp.servers.oneTool', '1 tool') : jt('mcp.servers.toolCount', '{count} tools', { count: count }));
      // A saved argument with a stray space fails like a broken server, so the page that shows the failure says it.
      var spaced = remote ? [] : textField?.edgeSpaces?.(server.args) || [];
      var next = nextStepCopy(server, inspection);
      return '<div class="mcp-overview"><p class="mcp-overview-status"><span class="mp-dot" data-tone="' + (pending ? 'warn' : DOT_TONES[resolveMcpServerStatusDot(server)]) + '" aria-hidden="true"></span><strong>'
        + escapeHtml(pending ? jt('mcp.servers.reviewRequired', 'Review required') : resolveMcpServerBadge(server).text) + '</strong><span>' + escapeHtml(facts.join(' · ')) + '</span></p>'
        + '<code>' + escapeHtml(target || jt('mcp.servers.notConfigured', 'Not configured')) + '</code>'
        + (spaced.length ? '<p data-mcp-space-note>' + escapeHtml(jt('mcp.servers.argumentSpaces', 'Extra space in argument {list}. The server receives it as typed; choose Edit to remove it.',
          { list: spaced.map(function (item) { return item.line + ' (“' + server.args[item.line - 1] + '”)'; }).join(', ') })) + '</p>' : '')
        + (server.failure ? '<p class="mcp-servers-note mcp-servers-note--danger">' + escapeHtml(mapMcpFailureMessage(server.failure.message)) + '</p>' : '')
        + (server.readiness ? '<p data-mcp-readiness>' + escapeHtml(readinessCopy(server.readiness).details) + '</p>' : '')
        + (next ? '<p data-mcp-next-step>' + escapeHtml(next) + '</p>' : '') + '</div>';
    }
    // Tools by what the server says of them. The read-only switch sits with the tools it affects, and stays
    // reachable without an inspection because it can be on already.
    function toolGroupsMarkup(server, inspection) {
      var tools = inspection ? inspection.tools : [];
      var claimed = tools.filter(function (tool) { return tool.readOnlyClaim; });
      var others = tools.filter(function (tool) { return !tool.readOnlyClaim; });
      var rows = function (list) { return list.map(function (tool) { return toolRowMarkup(server, tool); }).join(''); };
      return (others.length ? '<section data-mcp-tool-group="other">' + groupHeading(jt('mcp.servers.groupOther', 'May make changes'), others.length) + rows(others) + '</section>' : '')
        + '<section data-mcp-tool-group="read-only">' + (inspection ? groupHeading(jt('mcp.servers.groupReadOnly', 'Read-only, says the server'), claimed.length)
          : groupHeading(jt('mcp.servers.approval', 'Approval'), null))
        + '<div class="settings-field-row mcp-approval-row"><span class="settings-field-row-text"><strong>'
        + escapeHtml(jt('mcp.servers.readOnlyAutoAllowLabel', 'Read-only tools run without asking')) + '</strong><small>'
        + escapeHtml(jt('mcp.servers.readOnlyAutoAllowNote', 'They also retry automatically and run in Plan mode. A tool the server marks open-world or destructive still asks. Turn this on only for a server you trust to label its tools honestly. Changing it, or a label the server changes while it is on, means testing and approving again.'))
        + '</small></span>'
        + (root.inventoryToggleSwitch?.toggleSwitch?.({ id: readOnlyToggleId(server.name),
          label: jt('mcp.servers.readOnlyAutoAllowLabel', 'Read-only tools run without asking'),
          checked: server.readOnlyAutoAllow === true, disabled: discovery.readOnly || Boolean(busy),
          className: 'mcp-servers-row-toggle' }) || '')
        + '</div>' + rows(claimed) + '</section>'
        + (inspection?.prompts.length ? '<section>' + groupHeading(jt('mcp.servers.detailsPrompts', 'Prompts'), inspection.prompts.length) + '<div class="mcp-prompt-list">'
          + inspection.prompts.map(function (prompt) { return '<code>' + escapeHtml(prompt.name + '(' + (prompt.arguments || []).map(function (arg) { return arg.name + (arg.required ? '*' : ''); }).join(', ') + ')') + '</code>'; }).join('')
          + '</div></section>' : '');
    }
    function technicalMarkup(server, inspection) {
      var digest = function (value) { return '<code>' + escapeHtml(value || jt('mcp.servers.evidenceUnavailable', 'Evidence unavailable')) + '</code>'; };
      var prompts = inspection ? inspection.prompts.length : server.promptsCount || Number(server.readiness?.prompts) || 0;
      return '<details class="settings-fold" data-mcp-technical><summary>' + escapeHtml(jt('mcp.servers.technicalDetails', 'Technical details')) + '</summary><dl>'
        + detailRow(jt('mcp.servers.transport', 'Transport'), escapeHtml(server.transport === 'sse' ? jt('mcp.servers.remoteSse', 'Remote SSE') : jt('mcp.servers.localStdio', 'Local stdio')))
        + detailRow(jt('mcp.servers.detailsPrompts', 'Prompts'), String(prompts))
        + (server.trustStatus === 'approved' && server.reviewedAt ? detailRow(jt('mcp.servers.reviewed', 'Reviewed'), escapeHtml(server.reviewedAt)) : '')
        + (inspection || server.trustStatus === 'approved' ? detailRow(jt('mcp.servers.advertisedToolsDigest', 'Advertised tools digest'), digest(inspection ? inspection.toolsDigest : server.toolsDigest)) : '')
        + detailRow(jt('mcp.servers.configurationDigest', 'Configuration digest'), digest(server.configurationDigest)) + '</dl></details>';
    }
    function detailsMarkup(server) {
      var inspection = inspections.get(server.name);
      return '<div class="mcp-server-details">' + overviewMarkup(server, inspection) + toolGroupsMarkup(server, inspection)
        + installSection.markup(server) + technicalMarkup(server, inspection) + '</div>';
    }
    // The next step is the one filled button: Test until the tools are known, then Approve.
    function detailsActions(server) {
      var pending = server.trustStatus !== 'approved';
      var inspected = inspections.has(server.name);
      var authRow = auth.servers.find(function (row) { return row.name === server.name; });
      var button = function (action, label, variant, disabled) {
        return actionButton({ label: label, variant: variant, size: 'sm', disabled: Boolean(busy) || disabled === true,
          dataset: { 'mcp-servers-action': action, 'mcp-server-name': server.name } });
      };
      var approve = pending ? button('approve', jt('mcp.servers.approveTools', 'Approve tools'), inspected ? 'primary' : 'secondary', !inspected) : '';
      var test = button('test', inspected ? jt('mcp.servers.testAgain', 'Test again') : jt('mcp.servers.testConnection', 'Test connection'), pending && !inspected ? 'primary' : 'secondary');
      return (inspected ? approve + test : test + approve)
        + (hasReadinessProbe(server.name) ? button('check-readiness', jt('mcp.servers.checkReadiness', 'Check readiness'), 'ghost') : '')
        + button('edit', jt('common.edit', 'Edit'), 'ghost')
        + (server.auth ? button('configure-credential', authRow?.configured ? jt('mcp.servers.updateCredential', 'Update credential') : jt('mcp.servers.setCredential', 'Set credential'), 'ghost') : '')
        + '<span class="mcp-actions-end">' + button('remove', jt('common.remove', 'Remove'), 'danger') + '</span>';
    }
    function drawDrawer() {
      if (!drawerState || disposed) return;
      var server = drawerState.kind === 'editor' ? drawerState.server : serverByName(drawerState.name);
      if (drawerState.kind !== 'editor' && !server) { drawer.close(); drawerState = null; return; }
      var title = drawerState.kind === 'editor' ? (drawerState.name ? jt('mcp.servers.editConnection', 'Edit MCP connection') : jt('mcp.servers.addConnection', 'Add MCP connection'))
        : drawerState.kind === 'credential' ? jt('mcp.servers.credentialFor', 'Credential for {name}', { name: drawerState.name }) : drawerState.name;
      var body = drawerState.kind === 'editor' ? editorMarkup(drawerState.name, server)
        : drawerState.kind === 'credential' ? credentialMarkup(drawerState.name) : detailsMarkup(server);
      // A redraw of the same page (a switch, a Test) keeps the reading position and the open fold.
      var key = drawerState.kind + ':' + drawerState.name;
      var query = function (selector) { return documentRef.querySelector('#mcpServerDetailsDrawer ' + selector); };
      var kept = drawer.isOpen() && key === drawnKey ? { top: query('.inv-drawer-body')?.scrollTop || 0, open: query('[data-mcp-technical]')?.open === true } : null;
      drawnKey = key;
      drawer.open({ title: title, bodyHtml: body, footerHtml: drawerState.kind === 'details' ? detailsActions(server) : '',
        restoreFocusTo: focusRestoreHandle(drawerState.restoreFocusIdentity) });
      if (!kept) return;
      if (kept.open) query('[data-mcp-technical]')?.setAttribute('open', '');
      if (query('.inv-drawer-body')) query('.inv-drawer-body').scrollTop = kept.top;
    }
    // The editor shows only the fields its choices use: arguments for a local
    // command, authentication for a remote URL, the OAuth fields for OAuth.
    function syncEditorFields() {
      var editor = documentRef.querySelector('[data-mcp-editor]');
      if (!editor) return;
      var remote = documentRef.getElementById('mcpServerTransport')?.value === 'sse';
      var oauth = documentRef.getElementById('mcpServerAuthKind')?.value === 'oauth_client_credentials';
      var shown = { stdio: !remote, remote: remote, oauth: oauth };
      editor.querySelectorAll('[data-mcp-field-group]').forEach(function (group) {
        group.hidden = !shown[group.getAttribute('data-mcp-field-group')];
      });
      // A preset describes a local command and its limits; moving the row to SSE leaves it.
      var presetNote = editor.querySelector('[data-mcp-preset-note]');
      if (presetNote) presetNote.hidden = remote;
      var targetLabel = remote ? jt('mcp.servers.httpsUrl', 'HTTPS URL') : jt('mcp.servers.command', 'Command');
      var target = documentRef.getElementById('mcpServerTarget');
      var labelText = target?.closest('label')?.querySelector('.inv-text-field-label');
      if (labelText) labelText.textContent = targetLabel;
      target?.setAttribute('aria-label', targetLabel);
    }
    function handleChange(event) {
      var id = event.target && event.target.id;
      if (id === 'mcpServerTransport' || id === 'mcpServerAuthKind') syncEditorFields();
    }
    function rowMarkup(server, recordRow) {
      var base = { attr: 'data-mcp-server-row', id: server.name, name: server.name, className: 'record-row' };
      if (server.builtin) return recordRow(Object.assign(base, { what: 'Built-in' }));
      var pending = server.trustStatus !== 'approved';
      var secondary = [server.transport === 'sse' ? 'remote' : 'local', server.toolsCount + ' tools'];
      if (server.readiness) secondary = [secondary[0], server.readiness.tools + ' tools', readinessCopy(server.readiness).summary];
      var promptsCount = server.promptsCount || Number(server.readiness?.prompts) || 0; if (promptsCount > 0) secondary.splice(2, 0, jt('mcp.servers.promptsCount', '{count} prompts', { count: promptsCount }));
      if (!server.enabled && pending) secondary.push(jt('mcp.servers.turnOnUnavailablePendingReview', 'turn on unavailable until its tools are reviewed'));
      if (busy) secondary.push(jt('mcp.servers.operationInProgress', 'operation in progress'));
      if (server.failure) secondary.push(mapMcpFailureMessage(server.failure.message));
      var label = pending ? jt('mcp.servers.review', 'Review') : jt('mcp.servers.manage', 'Manage');
      var full = jt('mcp.servers.actionFor', '{action}: {name}', { action: label, name: server.name });
      return recordRow(Object.assign(base, { what: secondary.join(' · '), tone: DOT_TONES[resolveMcpServerStatusDot(server)],
        statusText: resolveMcpServerBadge(server).text,
        actionsHtml: (root.inventoryToggleSwitch?.toggleSwitch?.({ id: toggleId(server.name), label: jt('mcp.servers.enabledLabel', '{name} enabled', { name: server.name }),
          checked: server.enabled, disabled: discovery.readOnly || Boolean(busy) || (!server.enabled && pending), className: 'mcp-servers-row-toggle' }) || '')
          + actionButton({ label: label, variant: pending ? 'secondary' : 'ghost', size: 'sm', ariaHaspopup: 'dialog', ariaLabel: full, title: full,
            dataset: { 'mcp-servers-action': 'details', 'mcp-server-name': server.name } }) }));
    }
    function groupMarkup(recordRow) {
      var readonly = discovery.readOnly ? '<div class="settings-note extensions-settings-error" data-mcp-read-only>'
        + escapeHtml(jt('mcp.servers.configurationPreserved', 'This MCP configuration was preserved unchanged.')) + ' ' + escapeHtml(discovery.remediationReason) + '.</div>' : '';
      var operation = busy ? '<p class="settings-note" role="status">Working…</p>' : '';
      return '<div class="settings-group settings-group--wide mcp-servers-group" role="group" '
        + 'aria-labelledby="mcpServersHeading" id="' + GROUP_ID + '"><div class="mcp-servers-header"><div>'
        + '<h4 class="settings-group-heading" id="mcpServersHeading">' + escapeHtml(jt('mcp.servers.heading', 'MCP connections')) + '</h4>'
        + '<p class="settings-group-copy">' + escapeHtml(jt('mcp.servers.trustReviewRequirement', 'Standalone connections require an explicit tool-surface trust review before they can be enabled.')) + '</p></div>'
        + actionButton({ label: jt('mcp.servers.addConnectionShort', 'Add connection'), size: 'sm', disabled: discovery.readOnly || Boolean(busy),
          ariaHaspopup: 'dialog', dataset: { 'mcp-servers-action': 'add' } }) + '</div>' + readonly + operation
        + '<div class="mrow-list srow-list mcp-servers-list">' + (!recordRow ? '' : discovery.servers.map(function (server) { return rowMarkup(server, recordRow); }).join('') + (discovery.servers.some(function (server) { return !server.builtin; }) ? ''
          : '<div class="settings-note">' + escapeHtml(jt('mcp.servers.noneConfigured', 'No standalone MCP connections.')) + '</div>')) + '</div></div>';
    }
    function render() {
      var target = host(); if (!target || disposed) return;
      var focus = captureFocus() || pendingFocusIdentity;
      if (focus) pendingFocusIdentity = focus;
      var build = recordRowBuilder(); // until the Settings scripts load, the group shows without rows
      target.innerHTML = actionButton ? groupMarkup(build && function (spec) { return build(escapeHtml, spec); }) : '';
      restoreFocus(focus);
      if (!busy) pendingFocusIdentity = null;
    }
    async function load() {
      if (disposed) return null;
      if (loadPromise) return loadPromise;
      loadPromise = Promise.allSettled([bridge()?.getState?.(), authBridge()?.getStatus?.()]).then(async function (results) {
        if (disposed) return null;
        if (results[0].status === 'fulfilled' && results[0].value) discovery = normalizeDiscoveryState(results[0].value);
        if (results[1].status === 'fulfilled' && results[1].value) auth = normalizeAuthState(results[1].value);
        render(); // the rows never wait on the install plan's Node probe
        await installSection.load();
        if (disposed) return null;
        return discovery;
      }).finally(function () { loadPromise = null; });
      return loadPromise;
    }
    // The sse auth block the store expects, rebuilt from a row's non-secret summary.
    function authPayload(summary) {
      if (!summary?.kind) return null;
      var block = { kind: summary.kind };
      if (summary.secretRef) block.secret_ref = summary.secretRef;
      if (summary.kind === 'oauth_client_credentials') {
        block.token_url = summary.token_url || ''; block.client_id = summary.client_id || ''; block.scope = summary.scope || '';
      }
      return block;
    }
    function rowPayload(server, overrides) {
      var row = server.transport === 'sse' ? { name: server.name, transport: 'sse', url: server.url, auth: authPayload(server.auth) }
        : { name: server.name, transport: 'stdio', command: server.command, args: server.args.slice() };
      return Object.assign(row, overrides);
    }
    function editorPayload() {
      var name = documentRef.getElementById('mcpServerName')?.value?.trim() || '';
      var transport = documentRef.getElementById('mcpServerTransport')?.value || 'stdio';
      var target = documentRef.getElementById('mcpServerTarget')?.value?.trim() || '';
      var args = String(documentRef.getElementById('mcpServerArgs')?.value || '').split(/\r?\n/).filter(function (arg) { return arg.trim() !== ''; });
      var authKind = documentRef.getElementById('mcpServerAuthKind')?.value || 'none';
      var field = function (id) { return documentRef.getElementById(id)?.value?.trim() || ''; };
      var authBlock = authKind === 'none' ? null : authPayload({ kind: authKind,
        secretRef: drawerState?.server?.auth?.secretRef, token_url: field('mcpServerTokenUrl'),
        client_id: field('mcpServerClientId'), scope: field('mcpServerScope') });
      var payload = transport === 'sse' ? { name: name, transport: transport, url: target,
        auth: authBlock } : { name: name, transport: transport, command: target, args: args };
      var preset = drawerState?.kind === 'editor' && !drawerState.name ? PRESETS[drawerState.preset] : null;
      if (preset && transport === 'stdio') Object.assign(payload, preset.extensions);
      return payload;
    }
    async function runOperation(name, payload, api, messages) {
      if (busy) return null;
      if (typeof api?.[name] !== 'function') {
        reportBridgeFailure(messages.family + 'bridge_method_missing', name, messages.unavailable);
        return { ok: false, reason: 'bridge_method_missing' };
      }
      busy = name; render(); setDrawerBusy(true);
      var result;
      try {
        result = await api[name](payload);
        // A stdio Test the user cancelled in main's own dialog is not a failure to report.
        if (result?.ok === false && result?.confirmation_declined !== true) {
          reportBridgeFailure(messages.family + 'operation_failed', name, messages.incomplete(result));
        }
      }
      catch (_error) {
        reportBridgeFailure(messages.family + 'bridge_call_failed', name, messages.failed);
        result = { ok: false, reason: 'bridge_call_failed' };
      }
      finally {
        busy = '';
        if (!disposed) await load();
        if (!disposed) setDrawerBusy(false);
      }
      return result;
    }
    function run(name, payload) {
      return runOperation(name, payload, bridge(), {
        family: 'mcp_settings.',
        unavailable: jt('mcp.servers.actionUnavailable', 'This MCP action is unavailable in this build.'),
        incomplete: function (result) { return name === 'installRea' || name === 'uninstallRea' ? installSection.failureCopy(result, name === 'uninstallRea')
          : result.saved && result.runtimeApplied === false
          ? jt('mcp.servers.runtimeApplyPending', 'Saved, but not applied yet. The previous setup may still be running.')
          : jt('mcp.servers.operationIncomplete', 'The MCP operation could not be completed.'); },
        failed: jt('mcp.servers.operationFailed', 'The MCP operation failed.'),
      });
    }
    // A saved change whose runtime refresh failed still moved the config:
    // navigate as on success; run() already showed the pending warning.
    function wasSaved(result) { return result?.ok === true || result?.saved === true; }
    function runAuth(name, payload) {
      return runOperation(name, payload, authBridge(), {
        family: 'mcp_settings.auth_',
        unavailable: jt('mcp.servers.credentialManagementUnavailable', 'Credential management is unavailable in this build.'),
        incomplete: function () { return jt('mcp.servers.credentialOperationIncomplete', 'The credential operation could not be completed.'); },
        failed: jt('mcp.servers.credentialOperationFailed', 'The credential operation failed.'),
      }, false);
    }
    async function testServer(name) {
      // A stdio server's command is confirmed by main in a native dialog (JB-001).
      var result = await run('testServer', { name: name });
      if (!drawerActiveFor(name)) return;
      if (result?.ok && !disposed) {
        inspections.set(name, { toolCount: Number(result.tool_count) || 0, prompts: Array.isArray(result.prompts) ? result.prompts : [],
          toolsDigest: String(result.tools_digest || ''), tools: Array.isArray(result.tools)
            ? result.tools.map(function (tool) { return { name: String(tool.name || ''),
              description: String(tool.description || ''), readOnlyClaim: tool.read_only_claim === true }; }) : [] });
        render();
        if (drawerActiveFor(name)) { drawerState.kind = 'details'; drawDrawer(); }
        options.showToastMessage?.(jt('mcp.servers.inspectionFound', 'Inspection found {count} tool(s).', { count: result.tool_count }));
      }
    }
    async function setReadOnlyAutoAllow(server, enabled) {
      // The redraw below would hand focus to Close; keep the user on the switch they used.
      var focus = { kind: 'toggle', id: readOnlyToggleId(server.name) };
      var hadFocus = documentRef.activeElement?.dataset?.invToggle === focus.id;
      var result = await run('updateServer', { name: server.name,
        server: rowPayload(server, { read_only_auto_allow: enabled }) });
      if (wasSaved(result)) inspections.delete(server.name);
      if (!drawerActiveFor(server.name, 'details')) return;
      drawDrawer();
      if (hadFocus) resolveFocusTarget(focus)?.focus?.();
    }
    // Saves the narrowed list through the same update the switch above uses; the digest does not
    // cover it, so the row keeps its trust and the inspection stays on screen.
    async function setToolAllowed(server, toolName, allowed) {
      var focus = { kind: 'toggle', id: toolToggleId(server.name, toolName) };
      var hadFocus = documentRef.activeElement?.dataset?.invToggle === focus.id;
      var disabled = server.disabledTools.filter(function (item) { return item !== toolName; });
      if (!allowed) disabled.push(toolName);
      await run('updateServer', { name: server.name, server: rowPayload(server, { disabled_tools: disabled }) });
      if (!drawerActiveFor(server.name, 'details')) return;
      drawDrawer();
      if (hadFocus) resolveFocusTarget(focus)?.focus?.();
    }
    function findToolSwitch(id) {
      for (var index = 0; index < discovery.servers.length; index += 1) {
        var server = discovery.servers[index];
        var tools = inspections.get(server.name)?.tools || [];
        for (var toolIndex = 0; toolIndex < tools.length; toolIndex += 1) {
          if (toolToggleId(server.name, tools[toolIndex].name) === id) return { server: server, tool: tools[toolIndex] };
        }
      }
      return null;
    }
    async function removeServer(name) {
      if (!await confirmDanger({ title: jt('mcp.servers.removeConfirmTitle', 'Remove MCP connection?'), message: jt('mcp.servers.removeConfirmMessage', 'Remove MCP connection “{name}”?', { name: name }),
        confirmLabel: jt('common.remove', 'Remove'), cancelLabel: jt('mcp.servers.keep', 'Keep') }) || !drawerActiveFor(name)) return;
      var result = await run('removeServer', { name: name });
      if (wasSaved(result) && drawerActiveFor(name)) { inspections.delete(name); drawerState = null; drawer.close(); }
    }
    function showDetails(name, target) {
      if (disposed) return;
      drawerState = { kind: 'details', name: name,
        restoreFocusIdentity: drawerState?.restoreFocusIdentity || focusIdentityFor(target) };
      drawDrawer();
    }
    function handleClick(event) {
      var target = event.target?.closest?.('[data-mcp-servers-action]'); if (!target) return;
      var action = target.dataset.mcpServersAction; var name = target.dataset.mcpServerName || '';
      if (action === 'add') { drawerState = { kind: 'editor', name: '', server: {},
        restoreFocusIdentity: focusIdentityFor(target) }; drawDrawer(); }
      else if (action === 'preset') {
        var presetId = target.dataset.mcpPreset || '';
        if (drawerState?.kind !== 'editor' || drawerState.name || !PRESETS[presetId]
          || availablePresets().indexOf(presetId) < 0) return;
        drawerState.server = Object.assign({}, PRESETS[presetId].row); drawerState.preset = presetId;
        drawDrawer(); documentRef.getElementById('mcpServerName')?.focus?.();
      } else if (action === 'details') showDetails(name, target);
      else if (action === 'edit') { var server = serverByName(name); if (server) {
        drawerState = { kind: 'editor', name: name, server: server,
          restoreFocusIdentity: drawerState?.restoreFocusIdentity || focusIdentityFor(target) }; drawDrawer(); } }
      else if (action === 'cancel-drawer') { drawerState = null; drawer.close(); }
      else if (action === 'configure-credential') { drawerState = { kind: 'credential', name: name,
        restoreFocusIdentity: drawerState?.restoreFocusIdentity || focusIdentityFor(target) }; drawDrawer(); }
      else if (action === 'save-credential') {
        var value = documentRef.getElementById('mcpServerCredential')?.value || '';
        runAuth('set', { serverName: name, value: value }).then(function (result) {
          if (result?.ok && drawerActiveFor(name, 'credential')) { auth = normalizeAuthState(result); showDetails(name); }
        });
      } else if (action === 'clear-credential') runAuth('delete', { serverName: name }).then(function (result) {
        if (result?.ok && drawerActiveFor(name, 'credential')) { auth = normalizeAuthState(result); showDetails(name); }
      });
      else if (action === 'save-editor') {
        var payload = editorPayload(); var method = name ? 'updateServer' : 'createServer';
        run(method, name ? { name: name, server: payload } : { server: payload }).then(function (result) {
          if (!wasSaved(result) || !drawerActiveFor(name, 'editor')) return;
          if (name) inspections.delete(name);
          var nextName = payload.name;
          drawerState = serverByName(nextName) ? { kind: 'details', name: nextName,
            restoreFocusIdentity: drawerState?.restoreFocusIdentity || focusIdentityFor(target) } : null;
          if (drawerState) drawDrawer(); else drawer.close();
        });
      } else if (action === 'test') testServer(name);
      else if (action === 'install-rea' || action === 'uninstall-rea') installSection.manage(name, action === 'uninstall-rea');
      else if (action === 'check-readiness') run('checkReadiness', { name: name }).then(function (result) {
        if (result?.ok && drawerActiveFor(name, 'details')) showDetails(name);
      });
      else if (action === 'approve') run('approveServer', { name: name }).then(function (result) {
        if (wasSaved(result) && drawerActiveFor(name, 'details')) showDetails(name);
      });
      else if (action === 'remove') removeServer(name);
    }
    function handleToggle(event) {
      var id = String(event.detail?.id || '');
      var server = discovery.servers.find(function (row) { return toggleId(row.name) === id; });
      if (server) { void run('setServerEnabled', { name: server.name, enabled: event.detail?.checked === true }); return; }
      server = discovery.servers.find(function (row) { return readOnlyToggleId(row.name) === id; });
      if (server) { void setReadOnlyAutoAllow(server, event.detail?.checked === true); return; }
      var toolSwitch = findToolSwitch(id);
      if (toolSwitch) void setToolAllowed(toolSwitch.server, toolSwitch.tool.name, event.detail?.checked === true);
    }
    function syncFeatureState() {
      load();
    }
    function bind() {
      if (disposed) return;
      root.inventoryToggleSwitch?.initToggleHandlers?.(documentRef);
      textField?.initEdgeSpaceHandlers?.(documentRef);
      documentRef.addEventListener('click', handleClick);
      documentRef.addEventListener('inv-toggle-change', handleToggle);
      documentRef.addEventListener('change', handleChange);
      documentRef.addEventListener(SERVICES_READY_EVENT, render);
      installSection.subscribe();
      syncFeatureState();
    }
    function dispose() {
      disposed = true;
      installSection.release();
      documentRef.removeEventListener('click', handleClick);
      documentRef.removeEventListener('inv-toggle-change', handleToggle);
      documentRef.removeEventListener('change', handleChange);
      documentRef.removeEventListener(SERVICES_READY_EVENT, render);
      drawer.dispose(); confirmDialog?.dispose?.();
    }
    return { bind: bind, dispose: dispose, render: render, refresh: load, syncFeatureState: syncFeatureState,
      _test: { getView: function () { return { discoveryState: discovery, authState: auth, drawerState: drawerState }; } } };
  }
  return { createMcpServersController: createMcpServersController,
    resolveMcpServerBadge: resolveMcpServerBadge, resolveMcpServerStatusDot: resolveMcpServerStatusDot,
    mapMcpFailureMessage: mapMcpFailureMessage, normalizeDiscoveryState: normalizeDiscoveryState,
    normalizeAuthState: normalizeAuthState, buildServerViewModel: buildServerViewModel };
});
