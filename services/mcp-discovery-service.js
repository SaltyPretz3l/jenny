const {
  McpConfigStore,
  configurationDigest,
  mcpNameComponent,
  mcpToolPrefix,
  normalizedServerConfig,
  projectServerConfig,
  pendingTrust,
  normalizePrompts,
  approvedPrompts,
} = require('./mcp-config-store');
const { MCP_ERROR_CODES } = require('./backend/error-codes');
const { forceLocalRefusesMcpServer, mcpServerRunsHere } = require('./backend/session-lockdown-gate');
const { readinessProbeLaunch, probeMcpReadiness } = require('./mcp-readiness-probe');

const NAME_TAKEN = 'An MCP server with that name already exists. Names that differ only in capitals, spaces or hyphens count as the same.';
const BUILTIN_SERVER = Object.freeze({
  name: 'jenny_local_tools',
  transport: 'stdio',
});

const { isRecord: isPlainObject } = require('./value-utils');

function normalizeTransport(value) {
  const token = String(value || '').trim().toLowerCase();
  return token || 'stdio';
}

function runtimeServerIdentity(value) {
  if (!isPlainObject(value)) return null;
  const name = String(value.name || '').trim();
  return name ? { name, transport: normalizeTransport(value.transport) } : null;
}

function mcpAuthSecretRef(serverName) {
  return `mcp:${serverName}`;
}

const FORCE_LOCAL_REFUSAL = 'Force local inference is on, so Jenny does not contact this server. Turn it off under Local use.';

function structuredError(code, message, fields = {}) {
  return { ok: false, error: { code, message, ...fields } };
}

function normalizeFailureMap(value) {
  const map = new Map();
  for (const entry of Array.isArray(value) ? value : []) {
    const name = String(entry?.name || '').trim();
    if (name) {
      map.set(name, {
        code: String(entry.code || '').trim(),
        message: String(entry.message || '').trim(),
      });
    }
  }
  return map;
}

function normalizeCooldownMap(value) {
  const map = new Map();
  for (const entry of Array.isArray(value) ? value : []) {
    const name = String(entry?.name || '').trim();
    if (name) {
      const remainingSeconds = Number(entry.remaining_seconds ?? entry.remainingSeconds ?? 0);
      map.set(name, {
        remaining_seconds: Number.isFinite(remainingSeconds) ? Math.max(0, remainingSeconds) : 0,
        reason: String(entry.reason || '').trim(),
      });
    }
  }
  return map;
}

function isForwardableServer(server, config) {
  if (!server || typeof server !== 'object') {
    return false;
  }
  if (server.transport === 'stdio') {
    return Boolean(String(server.command || '').trim());
  }
  if (server.transport === 'sse') {
    return config.mcp_sse_enabled === true && Boolean(String(server.url || '').trim());
  }
  return false;
}

function deriveServerNameFromToolName(toolName) {
  const parts = String(toolName || '').split('__');
  return parts.length >= 3 && parts[0] === 'mcp' ? parts[1] : '';
}

function countToolsByServer(toolsStatus = {}) {
  const counts = new Map();
  const source = isPlainObject(toolsStatus) ? toolsStatus : {};
  for (const [toolName, status] of Object.entries(source)) {
    const statusObject = isPlainObject(status) ? status : {};
    const sourceKind = String(statusObject.source_kind || statusObject.sourceKind || '').trim();
    if (sourceKind && sourceKind !== 'mcp') {
      continue;
    }
    const serverName = String(statusObject.server_name || statusObject.serverName || '').trim()
      || deriveServerNameFromToolName(toolName);
    if (!serverName) {
      continue;
    }
    counts.set(serverName, (counts.get(serverName) || 0) + 1);
  }
  return counts;
}

// Non-secret auth summary for the renderer-facing discovery payload: never
// carries `token` / `client_secret` and never resolves the secret value from
// secureStore here. `secretRef` is an opaque pointer only.
function summarizeServerAuth(auth) {
  if (!isPlainObject(auth)) {
    return null;
  }
  const kind = String(auth.kind || '').trim().toLowerCase();
  const secretRef = String(auth.secret_ref || '').trim() || null;
  const tokenUrl = String(auth.token_url || '').trim();
  const clientId = String(auth.client_id || '').trim();
  const scope = String(auth.scope || '').trim();
  if (!kind && !secretRef && !tokenUrl && !clientId && !scope) return null;
  return { kind: kind || 'bearer', secretRef, token_url: tokenUrl, client_id: clientId, scope };
}

function normalizeRuntimeServers(status = {}, configuredServers = []) {
  const seen = new Set();
  const rows = [];
  const runtimeRows = Array.isArray(status.mcp_servers) ? status.mcp_servers : [];
  const candidates = [BUILTIN_SERVER, ...configuredServers, ...runtimeRows];
  for (const entry of candidates) {
    const normalized = runtimeServerIdentity(entry);
    if (!normalized || seen.has(normalized.name)) {
      continue;
    }
    seen.add(normalized.name);
    rows.push({
      name: normalized.name,
      transport: normalized.transport,
      url: ['sse', 'http'].includes(normalized.transport) ? String(entry.url || '').trim() : '',
      command: normalized.transport === 'stdio' ? String(entry.command || '').trim() : '',
      args: normalized.transport === 'stdio' && Array.isArray(entry.args) ? [...entry.args] : [],
      auth: ['sse', 'http'].includes(normalized.transport) ? summarizeServerAuth(entry.auth) : null,
    });
  }
  for (const name of Array.isArray(status.mcp_servers_connected) ? status.mcp_servers_connected : []) {
    const token = String(name || '').trim();
    if (token && !seen.has(token)) {
      seen.add(token);
      rows.push({ name: token, transport: 'stdio', url: '', command: '', args: [], auth: null });
    }
  }
  for (const failure of Array.isArray(status.mcp_servers_failed) ? status.mcp_servers_failed : []) {
    const token = String(failure?.name || '').trim();
    if (token && !seen.has(token)) {
      seen.add(token);
      rows.push({ name: token, transport: 'stdio', url: '', command: '', args: [], auth: null });
    }
  }
  return rows;
}

function buildDiscoveryState({ backendStatus = {}, configuredServers = [], sseEnabled = false,
  configStatus = {} }) {
  const connected = new Set(
    (Array.isArray(backendStatus.mcp_servers_connected) ? backendStatus.mcp_servers_connected : [])
      .map((name) => String(name || '').trim())
      .filter(Boolean)
  );
  const failures = normalizeFailureMap(backendStatus.mcp_servers_failed);
  const cooldowns = normalizeCooldownMap(backendStatus.mcp_server_cooldowns);
  const toolCounts = countToolsByServer(backendStatus.tools_status);
  const servers = normalizeRuntimeServers(backendStatus, configuredServers).map((server) => {
    const configured = configuredServers.find((row) => row.name === server.name) || null;
    let status = 'configured';
    if (failures.has(server.name)) {
      status = 'failed';
    } else if (cooldowns.has(server.name)) {
      status = 'cooldown';
    } else if (connected.has(server.name)) {
      status = 'running';
    }
    const failure = failures.get(server.name) || null;
    const cooldown = cooldowns.get(server.name) || null;
    const prompts = server.name === BUILTIN_SERVER.name ? [] : approvedPrompts(configured);
    return {
      name: server.name,
      transport: server.transport,
      status,
      toolsCount: toolCounts.get(server.name) || 0,
      prompts,
      promptsCount: prompts.length,
      failure,
      cooldown,
      url: server.url || '',
      command: server.command || '',
      args: server.args || [],
      auth: server.auth || null,
      builtin: server.name === BUILTIN_SERVER.name,
      enabled: server.name === BUILTIN_SERVER.name || configured?.enabled === true,
      trust: configured?.trust || null,
      readOnlyAutoAllow: server.name !== BUILTIN_SERVER.name && configured?.read_only_auto_allow === true,
      disabledTools: server.name !== BUILTIN_SERVER.name && Array.isArray(configured?.disabled_tools)
        ? [...configured.disabled_tools] : [],
    };
  });
  return {
    servers,
    sseEnabled: sseEnabled === true,
    schemaVersion: configStatus.schemaVersion || 1,
    readOnly: configStatus.readOnly === true,
    remediationReason: String(configStatus.reason || ''),
    migrated: configStatus.migrated === true,
  };
}

function stdioDeclined() {
  return { ...structuredError('stdio_not_confirmed', 'The MCP command was not confirmed, so it was not run.'),
    confirmation_declined: true };
}

class McpDiscoveryService {
  constructor({
    userDataPath,
    backendService = null,
    configStore = null,
    now = () => new Date().toISOString(),
    log = () => {},
    readinessProbe = probeMcpReadiness,
    // Asks the user, from the main process, whether to run one stdio command
    // ({ name, command, args } -> true/false). The page cannot answer it: a
    // page script that could would launch any command it names (JB-001).
    // Missing means no stdio server is ever inspected.
    confirmStdio = null,
  } = {}) {
    if (!userDataPath) {
      throw new Error('userDataPath is required for McpDiscoveryService.');
    }
    this.userDataPath = userDataPath;
    this.configStore = configStore || new McpConfigStore({ userDataPath, log });
    this.configPath = this.configStore.configPath;
    this.backendService = backendService || null;
    this.now = now;
    this.log = typeof log === 'function' ? log : () => {};
    this.lastInspections = new Map();
    this.readiness = new Map();
    this.readinessProbe = readinessProbe;
    this.inspectionControllers = new Map();
    this.confirmStdio = typeof confirmStdio === 'function' ? confirmStdio : async () => false;
    this.stdioConfirmations = new Map();
    // Called with a server's tool-name prefix before a changed server is approved again (row 252).
    this.onToolsReReviewed = null;
  }

  setBackendService(backendService) {
    this.backendService = backendService || null;
  }

  _loadConfig() {
    return this.configStore.getState().document;
  }

  // Every server that can own an `mcp__` tool: the saved ones and those the sidecar reports.
  toolServers() {
    return [...this._loadConfig().mcp_servers, ...(this.backendService?.currentStatus?.mcp_servers || [])].map(runtimeServerIdentity).filter(Boolean);
  }

  // Force local went on while a Test was still talking to a server elsewhere (JB-503).
  cancelRemoteInspections() {
    for (const server of this._loadConfig().mcp_servers) if (!mcpServerRunsHere(server)) this._cancelInspection(server.name);
  }

  // The Electron side forwards `mcp_sse_enabled: true` only when the user
  // config gate (mcp-servers.json `mcp_sse_enabled`) is on. The sidecar's
  // `_parse_mcp_servers` hard-raises (CMP-MCP-0002) if an sse/http server
  // arrives while that gate is false, so the forwarding filter and the
  // forwarded gate value both read the same `sseEnabled`.
  getSidecarConfig() {
    const config = this._loadConfig();
    // Force local keeps remote servers out of the running config; a call already queued for one is then refused too.
    const sseEnabled = config.mcp_sse_enabled === true && !forceLocalRefusesMcpServer(this.backendService, { transport: 'sse' });
    const supportedServers = config.mcp_servers.filter((server) =>
      server.enabled === true
      && server.trust?.status === 'approved'
      && server.trust.configuration_digest === configurationDigest(server)
      && isForwardableServer(server, { mcp_sse_enabled: sseEnabled })
    );
    if (!supportedServers.length && !sseEnabled) {
      return {};
    }
    return {
      mcp_servers: supportedServers.map((server) => ({
        ...projectServerConfig(server),
        approved_tools_digest: server.trust.advertised_tools_digest,
      })),
      mcp_sse_enabled: sseEnabled,
    };
  }

  getState() {
    this._invalidateToolSurfaceDrift();
    const storeState = this.configStore.getState();
    const config = storeState.document;
    const backendStatus = this.backendService?.currentStatus || {};
    const state = buildDiscoveryState({
      backendStatus,
      configuredServers: config.mcp_servers,
      sseEnabled: config.mcp_sse_enabled === true,
      configStatus: storeState,
    });
    for (const row of state.servers) {
      row.readiness = readinessProbeLaunch(row) ? this.readiness.get(row.name) || null : null;
    }
    return state;
  }

  async refresh() {
    if (this.backendService && typeof this.backendService.refreshManagedConfig === 'function') {
      await this.backendService.refreshManagedConfig('mcp_discovery_refresh');
    }
    return this.getState();
  }

  _invalidateToolSurfaceDrift() {
    const failures = Array.isArray(this.backendService?.currentStatus?.mcp_servers_failed)
      ? this.backendService.currentStatus.mcp_servers_failed : [];
    const drifted = new Set(failures
      .filter((failure) => failure?.code === MCP_ERROR_CODES.TOOL_SURFACE_CHANGED)
      .map((failure) => String(failure?.name || '').trim()).filter(Boolean));
    if (!drifted.size) return;
    const state = this.configStore.getState();
    if (state.readOnly || !state.document.mcp_servers.some((row) => (
      drifted.has(row.name) && (row.enabled || row.trust?.status === 'approved')
    ))) return;
    const result = this.configStore.update((document) => ({ ...document,
      mcp_servers: document.mcp_servers.map((row) => drifted.has(row.name) ? {
        ...projectServerConfig(row), enabled: false,
        trust: pendingTrust(row, row.trust?.advertised_tools_digest),
      } : row),
    }));
    if (result.ok) this.log('WARN', 'mcp.trust.tool_surface_changed', {
      server_count: drifted.size,
    });
  }

  async createServer(payload = {}) {
    const normalized = normalizedServerConfig(payload.server || payload);
    if (!normalized.ok) return structuredError(normalized.reason, 'The MCP server definition is invalid.');
    // `My-Server` and `my_server` name their tools alike, so one's rules and tool list would be the other's (JB-384).
    const existing = this._loadConfig().mcp_servers.some((row) => mcpToolPrefix(row.name) === mcpToolPrefix(normalized.value.name));
    if (existing) return structuredError('duplicate_server_identity', NAME_TAKEN);
    const result = this.configStore.update((document) => ({ ...document,
      mcp_servers: [...document.mcp_servers, {
        ...normalized.value, enabled: false, trust: pendingTrust(normalized.value),
      }],
    }));
    return this._afterMutation(result, 'mcp_server_created');
  }

  async updateServer(payload = {}) {
    const name = String(payload.name || '').trim();
    const rows = this._loadConfig().mcp_servers;
    const index = rows.findIndex((row) => row.name === name);
    if (index === -1) return structuredError('server_not_found', 'The MCP server was not found.');
    const update = payload.server || payload.value || {};
    const previous = rows[index];
    const merged = { ...update,
      init_timeout_seconds: update.init_timeout_seconds === undefined
        ? previous.init_timeout_seconds : update.init_timeout_seconds,
    };
    // The editor does not carry the hand-edited row extensions; an edit keeps
    // them unless it sets them or moves the row off stdio (stdio-only keys).
    const staysStdio = String(update.transport || 'stdio').trim().toLowerCase() === 'stdio';
    for (const key of ['inspect_timeout_seconds', 'read_only_auto_allow', 'disabled_tools', 'env',
      'memory_limit_mb', 'max_processes', 'request_timeout_seconds']) {
      if (update[key] === undefined && previous[key] !== undefined
        && (staysStdio || ['inspect_timeout_seconds', 'read_only_auto_allow', 'disabled_tools'].includes(key))) {
        merged[key] = previous[key];
      }
    }
    const auth = update.auth === undefined ? previous.auth : update.auth;
    if (isPlainObject(auth)) {
      // A stored credential only follows an edit to the same destination: a new
      // auth kind, URL origin or token URL must be re-entered, never re-sent.
      const origin = (value) => { try { return new URL(String(value || '')).origin; } catch (_error) { return ''; } };
      const sameDestination = auth.kind === previous.auth?.kind
        && origin(merged.url ?? previous.url) === origin(previous.url)
        && (auth.token_url ?? previous.auth?.token_url) === previous.auth?.token_url;
      merged.auth = sameDestination ? { ...previous.auth, ...auth } : { ...auth };
      if (!sameDestination) delete merged.auth.secret_ref;
    } else if (update.auth !== undefined) merged.auth = update.auth;
    const normalized = normalizedServerConfig(merged);
    if (!name || !normalized.ok) return structuredError(normalized.reason || 'invalid_server_name', 'The MCP server definition is invalid.');
    // Two alike from before this rule stay editable; only a new name is held to it.
    if (rows.some((row, rowIndex) => rowIndex !== index && (row.name === normalized.value.name
      || (normalized.value.name !== name && mcpToolPrefix(row.name) === mcpToolPrefix(normalized.value.name))))) {
      return structuredError('duplicate_server_identity', NAME_TAKEN);
    }
    // Only the disabled-tools list changed: it narrows what is offered and is not part of the
    // reviewed configuration, so the row keeps its enabled state, trust, prompts and inspection.
    if (update.disabled_tools !== undefined
      && configurationDigest(normalized.value) === configurationDigest(previous)) {
      const result = this.configStore.update((document) => ({ ...document,
        mcp_servers: document.mcp_servers.map((row) => row.name === name ? {
          ...normalized.value, enabled: previous.enabled, trust: previous.trust,
          ...(previous.prompts ? { prompts: previous.prompts } : {}),
        } : row),
      }));
      return this._afterMutation(result, 'mcp_server_updated');
    }
    this._cancelInspection(name);
    if (normalized.value.name !== name) this._cancelInspection(normalized.value.name);
    const result = this.configStore.update((document) => ({ ...document,
      mcp_servers: document.mcp_servers.map((row) => row.name === name ? {
        ...normalized.value, enabled: false, trust: pendingTrust(normalized.value),
      } : row),
    }));
    this.lastInspections.delete(name);
    this.readiness.delete(name);
    return this._afterMutation(result, 'mcp_server_updated');
  }

  async removeServer(payload = {}) {
    const name = String(payload.name || payload.serverName || '').trim();
    if (!name) return structuredError('invalid_server_name', 'A server name is required.');
    if (!this._loadConfig().mcp_servers.some((row) => row.name === name)) {
      return structuredError('server_not_found', 'The MCP server was not found.');
    }
    this._cancelInspection(name);
    const result = this.configStore.update((document) => ({ ...document,
      mcp_servers: document.mcp_servers.filter((row) => row.name !== name),
    }));
    this.lastInspections.delete(name);
    this.readiness.delete(name);
    return this._afterMutation(result, 'mcp_server_removed');
  }

  async _runReadiness(server, digest) {
    const readiness = await this.readinessProbe({ server: projectServerConfig(server) });
    // A row edited or re-created while the probe ran keeps no result from the old command.
    const current = this._loadConfig().mcp_servers.find((row) => row.name === server.name);
    if (current && configurationDigest(current) === digest) this.readiness.set(server.name, readiness);
    this.log('INFO', 'mcp.readiness.checked', { server_name: server.name,
      healthy: readiness.healthy, reason: readiness.reason });
    return { ok: true, readiness };
  }

  async checkReadiness({ name } = {}) {
    const server = this._loadConfig().mcp_servers.find((row) => row.name === name);
    const launch = readinessProbeLaunch(server);
    if (!launch) {
      return structuredError('readiness_unavailable', 'This connection has no readiness check.');
    }
    const digest = configurationDigest(server);
    const inspection = this.lastInspections.get(name);
    const approved = server.trust?.status === 'approved' && server.trust.configuration_digest === digest;
    if (!approved && inspection?.configurationDigest !== digest) {
      return structuredError('readiness_unconsented', 'Test the connection first.');
    }
    // JB-089: the readiness probe executes a different command line (appends `doctor --json`
    // and on Windows resolves `npx.cmd` to `node.exe` + `npx-cli.js`), so main confirms the
    // exact command, arguments and environment that will actually launch.
    const confirmed = await this._confirmStdio(server, {
      command: launch.file,
      args: launch.args,
      purpose: 'readiness',
    });
    if (!confirmed) return stdioDeclined();
    const afterConfirm = this._loadConfig().mcp_servers.find((row) => row.name === name);
    if (!afterConfirm || configurationDigest(afterConfirm) !== digest) return stdioDeclined();
    return this._runReadiness(afterConfirm, digest);
  }

  async getPrompt(payload = {}) {
    const client = this.backendService?.sidecarClient;
    if (!client?.connected || typeof client.request !== 'function') {
      return structuredError('sidecar_unavailable', 'The local runtime is unavailable.');
    }
    const { name, prompt, arguments: args } = payload || {};
    const server = this._loadConfig().mcp_servers.find((row) => row.name === name);
    if (name !== BUILTIN_SERVER.name && !server) {
      return structuredError('server_not_found', 'The MCP server was not found.');
    }
    if (name === BUILTIN_SERVER.name || server.enabled !== true) {
      return structuredError('server_disabled', 'The MCP server is disabled.');
    }
    if (server.trust?.status !== 'approved' || server.trust.configuration_digest !== configurationDigest(server)) {
      return structuredError('not_approved', 'Approve this MCP server configuration first.');
    }
    if (forceLocalRefusesMcpServer(this.backendService, server)) return structuredError('force_local', FORCE_LOCAL_REFUSAL);
    const definition = approvedPrompts(server).find((row) => row.name === prompt);
    if (!definition) return structuredError('prompt_unknown', 'The prompt is not approved.');
    if (!isPlainObject(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args))) {
      return structuredError('argument_invalid', 'Prompt arguments must be an object.');
    }
    for (const [argument, value] of Object.entries(args)) {
      if (!definition.arguments.some((row) => row.name === argument)
        || typeof value !== 'string' || value.length > 4096) {
        return structuredError('argument_invalid', 'A prompt argument is invalid.', { argument: argument.slice(0, 64) });
      }
    }
    for (const argument of definition.arguments) {
      if (argument.required && (!Object.hasOwn(args, argument.name) || !args[argument.name].trim())) {
        return structuredError('argument_missing', 'A required prompt argument is missing.', { argument: argument.name });
      }
    }
    let reason = 'request_failed';
    try {
      const result = await client.request('mcp.prompt_get', {
        accept_version: require('./backend/sidecar-client').API_VERSION,
        server: name, name: prompt, arguments: args,
      }, { timeoutMs: (server.request_timeout_seconds || 60) * 1000 + 5000 });
      if (result?.ok === true && typeof result.text === 'string') {
        const text = result.text.slice(0, 16000);
        const chars = Number.isInteger(result.chars) && result.chars >= 0 ? result.chars : text.length;
        return { ok: true, server: name, prompt, text, chars };
      }
      const allowed = ['params_invalid', 'mcp_unavailable', 'prompt_failed', 'prompt_cancelled',
        'prompt_content_unsupported', 'prompt_result_invalid', 'too_many_prompts'];
      if (result?.ok === true) reason = 'prompt_result_invalid';
      else reason = allowed.includes(result?.failure?.reason) ? result.failure.reason : 'failed';
    } catch (_error) { /* Request failures expose no transport diagnostics. */ }
    this.log('WARN', 'mcp.prompt.failed', { server_name: name, prompt, reason });
    return structuredError('prompt_unavailable', 'The prompt could not be fetched.', { reason });
  }

  // `confirm` is main-process code only (row 277: a phone that showed this exact command and passed its check); the
  // IPC handler passes the page's payload and nothing else.
  async testServer(payload = {}, { confirm = null } = {}) {
    const name = String(payload.name || payload.serverName || '').trim();
    this.lastInspections.delete(name);
    const config = this._loadConfig();
    const server = config.mcp_servers.find((row) => row.name === name);
    if (!server) return structuredError('server_not_found', 'The MCP server was not found.');
    if (forceLocalRefusesMcpServer(this.backendService, server)) return structuredError('force_local', FORCE_LOCAL_REFUSAL);
    // An explicit Test is the user's consent to one inspection connection, so
    // the document gate does not apply here. It is turned on when an approved
    // SSE server is enabled (D2) and governs live registration; requiring it
    // here would block the first approval.
    const client = this.backendService?.sidecarClient;
    if (!client?.connected || typeof client.request !== 'function') {
      return structuredError('sidecar_unavailable', 'MCP inspection is unavailable until the local runtime is ready.');
    }
    // A stdio Test starts the server's command, so main asks first, showing the
    // exact command and arguments (plus the follow-up readiness probe command when
    // present, so Test never raises two separate dialogs: JB-099). `payload.confirmed`
    // is not read: a yes from the page is not a yes from the user.
    const serverDigest = configurationDigest(server);
    const readinessLaunch = readinessProbeLaunch(server);
    if (server.transport === 'stdio') {
      const confirmed = confirm ? confirm(this.stdioQuestion(server)) === true : await this._confirmStdio(server, { readinessLaunch });
      if (!confirmed) return stdioDeclined();
      // The configuration may have been edited while the question was open:
      // only the command the user saw may run.
      const current = this._loadConfig().mcp_servers.find((row) => row.name === name);
      if (!current || configurationDigest(current) !== serverDigest) return stdioDeclined();
    }
    this._cancelInspection(name);
    const controller = new AbortController();
    this.inspectionControllers.set(name, controller);
    try {
      const inspectionServer = projectServerConfig(server);
      const secretRef = String(inspectionServer.auth?.secret_ref || '').trim();
      if (secretRef) {
        const secureStore = this._secureStore();
        try {
          const secret = secureStore?.getMcpAuthToken?.(secretRef) || '';
          if (secret) inspectionServer.auth = {
            ...inspectionServer.auth,
            ...(inspectionServer.auth.kind === 'oauth_client_credentials'
              ? { client_secret: secret } : { token: secret }),
          };
        } catch (_error) { /* probe will return a sanitized auth failure */ }
      }
      const result = await client.request('mcp.inspect', {
        accept_version: require('./backend/sidecar-client').API_VERSION,
        server: inspectionServer,
        mcp_sse_enabled: true,
        // Reached only after main's own confirmation of this exact command.
        confirmed_stdio: true,
      }, { timeoutMs: (server.inspect_timeout_seconds || 15) * 1000 + 5000, signal: controller.signal });
      if (!result?.ok || !/^[a-f0-9]{64}$/.test(String(result.tools_digest || ''))) return result;
      const promptsDigest = String(result.prompts_digest || '');
      const validPromptsDigest = promptsDigest === '' || /^[a-f0-9]{64}$/.test(promptsDigest);
      const prompts = normalizePrompts(result.prompts);
      this.lastInspections.set(name, {
        configurationDigest: configurationDigest(server),
        toolsDigest: result.tools_digest,
        tools: (Array.isArray(result.tools) ? result.tools : []).map((tool) => String(tool?.name || '')).filter(Boolean),
        promptsDigest: validPromptsDigest ? promptsDigest : '',
        prompts: validPromptsDigest && prompts.ok ? prompts.value : [],
      });
      if (readinessLaunch) {
        // The readiness result is advisory: a probe failure never undoes a successful Test.
        // Its exact launch command was already confirmed in the single Test dialog above (JB-099).
        try {
          const current = this._loadConfig().mcp_servers.find((row) => row.name === name);
          if (current && configurationDigest(current) === serverDigest) {
            await this._runReadiness(current, serverDigest);
          }
        } catch (error) {
          this.log('WARN', 'mcp.readiness.failed', { server_name: name, error_name: error?.name || 'Error' });
        }
      }
      return result;
    } catch (error) {
      this.log('WARN', 'mcp.inspect.failed', { server_name: name, error_name: error?.name || 'Error' });
      return structuredError('inspect_unavailable', 'MCP inspection did not complete.');
    } finally {
      if (this.inspectionControllers.get(name) === controller) {
        this.inspectionControllers.delete(name);
      }
    }
  }

  // What a Test of a saved server would start, for a caller that asks somewhere other than the PC's dialog; null for a
  // server that starts nothing here. `digest` stands for the whole configuration, the environment's values included.
  stdioQuestion(target) {
    const server = typeof target === 'string' ? this._loadConfig().mcp_servers.find((row) => row.name === target) : target;
    if (server?.transport !== 'stdio') return null;
    const readiness = readinessProbeLaunch(server);
    return {
      digest: configurationDigest(server), command: server.command, args: [...(server.args || [])], env_names: Object.keys(server.env || {}),
      ...(readiness ? { readiness: [readiness.file, ...readiness.args] } : {}),
    };
  }

  // One question per configuration at a time: a second Test of the same command
  // while it is open waits on the same answer instead of stacking dialogs. A Test
  // of an edited configuration asks its own question, so one answer never covers
  // a command its dialog did not show.
  _confirmStdio(server, { command = server.command, args = server.args, purpose = 'inspect', readinessLaunch = null } = {}) {
    const key = `${server.name}\u0000${configurationDigest(server)}\u0000${purpose}`;
    const pending = this.stdioConfirmations.get(key);
    if (pending) return pending;
    const question = {
      name: server.name,
      command,
      args: [...args],
      env: { ...(server.env || {}) },
      ...(readinessLaunch ? { readinessCommand: readinessLaunch.file, readinessArgs: [...readinessLaunch.args] } : {}),
    };
    const asked = Promise.resolve()
      .then(() => this.confirmStdio(question))
      .then((answer) => answer === true, () => false)
      .finally(() => { this.stdioConfirmations.delete(key); });
    this.stdioConfirmations.set(key, asked);
    return asked;
  }

  _cancelInspection(name) {
    const controller = this.inspectionControllers.get(name);
    if (!controller) return false;
    this.inspectionControllers.delete(name);
    controller.abort(new Error('MCP inspection cancelled.'));
    return true;
  }

  dispose() {
    for (const name of [...this.inspectionControllers.keys()]) this._cancelInspection(name);
    this.lastInspections.clear();
  }

  // `toolsDigest`: approve only that tool set, for a caller that showed one and cannot see a later Test (row 277).
  async approveServer(payload = {}, { toolsDigest = null } = {}) {
    const name = String(payload.name || payload.serverName || '').trim();
    const inspected = this.lastInspections.get(name);
    const server = this._loadConfig().mcp_servers.find((row) => row.name === name);
    if (!server || !inspected || inspected.configurationDigest !== configurationDigest(server)) {
      return structuredError('inspection_required', 'Test this exact server configuration before approving it.');
    }
    if (toolsDigest !== null && inspected.toolsDigest !== toolsDigest) {
      return structuredError('inspection_changed', 'A later Test found other tools.');
    }
    const unchanged = server.trust?.status === 'approved' && server.trust.configuration_digest === inspected.configurationDigest
      && server.trust.advertised_tools_digest === inspected.toolsDigest;
    if (!unchanged) {
      try { this.onToolsReReviewed?.(mcpToolPrefix(name)); } catch (_error) {
        return structuredError('grants_not_cleared', 'The tools always allowed on this server before could not be cleared, so it was not approved.');
      }
    }
    const result = this.configStore.update((document) => ({ ...document,
      mcp_servers: document.mcp_servers.map((row) => row.name === name ? { ...row,
        enabled: false,
        prompts: inspected.prompts?.length ? inspected.prompts : undefined,
        trust: { status: 'approved', configuration_digest: inspected.configurationDigest,
          advertised_tools_digest: inspected.toolsDigest, advertised_prompts_digest: inspected.promptsDigest,
          reviewed_at: this.now() },
      } : row),
    }));
    return this._afterMutation(result, 'mcp_server_approved');
  }

  // Row 252: what a tool rule is bound to. Reads the saved configuration only.
  policyServers() {
    return this._loadConfig().mcp_servers.map((server) => ({
      name: server.name, enabled: server.enabled === true,
      approved: server.trust?.status === 'approved' && server.trust.configuration_digest === configurationDigest(server),
      configuration_digest: server.trust?.configuration_digest || '', tools_digest: server.trust?.advertised_tools_digest || '',
    }));
  }

  // The servers and tools the Settings form offers: the tools the running server reported, else those of
  // its last Test. Never starts or contacts a server.
  settingsToolServers() {
    const status = Object.entries(this.backendService?.currentStatus?.tools_status || {});
    return this.policyServers().map(({ name, enabled, approved }) => {
      const prefix = mcpToolPrefix(name);
      const running = status.filter(([tool, entry]) => tool.startsWith(prefix) && entry?.source_kind === 'mcp').map(([tool]) => tool);
      const names = running.length ? running
        : (this.lastInspections.get(name)?.tools || []).map((tool) => `${prefix}${mcpNameComponent(tool, 'tool')}`);
      return { name, reviewed: approved, enabled,
        tools: [...new Set(names)].sort().map((tool) => ({ name: tool, label: tool.slice(prefix.length) })) };
    });
  }

  async setServerEnabled(payload = {}) {
    const name = String(payload.name || payload.serverName || '').trim();
    const enabled = payload.enabled === true;
    const server = this._loadConfig().mcp_servers.find((row) => row.name === name);
    if (!server) return structuredError('server_not_found', 'The MCP server was not found.');
    if (enabled && server.trust?.status !== 'approved') {
      return structuredError('trust_review_required', 'Approve the discovered MCP tool surface before enabling this server.');
    }
    const result = this.configStore.update((document) => ({ ...document,
      mcp_sse_enabled: document.mcp_sse_enabled || (enabled && server.transport === 'sse'),
      mcp_servers: document.mcp_servers.map((row) => row.name === name ? { ...row, enabled } : row),
    }));
    return this._afterMutation(result, enabled ? 'mcp_server_enabled' : 'mcp_server_disabled');
  }

  async _afterMutation(result, reason) {
    if (!result.ok) return structuredError(result.reason || 'write_failed', 'The MCP configuration was not changed.');
    if (this.backendService && typeof this.backendService.refreshManagedConfig === 'function') {
      try { await this.backendService.refreshManagedConfig(reason); } catch (error) {
        this.log('WARN', 'mcp.config.runtime_refresh_failed', { reason, error_name: error?.name || 'Error' });
        return { ...structuredError(MCP_ERROR_CODES.SERVER_FAILED,
          'The MCP configuration was saved, but application is pending. The previous runtime configuration may still be active.'),
          saved: true, runtimeApplied: false, state: this.getState() };
      }
    }
    return { ok: true, state: this.getState() };
  }

  // --- mcpAuth: SECURITY-load-bearing. Every method below must return only
  // presence booleans / non-secret refs to the renderer. Never call
  // `secureStore.getMcpAuthToken` from here (or anywhere on a renderer-facing
  // path) — only `hasMcpAuthToken` (presence-only) is used.

  _secureStore() {
    return this.backendService?.secureStore || null;
  }

  _mcpAuthServerRows() {
    const config = this._loadConfig();
    return config.mcp_servers.map((server) => ({
      name: server.name,
      hasAuthBlock: Boolean(isPlainObject(server.auth)),
      kind: isPlainObject(server.auth) ? (String(server.auth.kind || '').trim() || 'bearer') : '',
      secretRef: isPlainObject(server.auth) ? String(server.auth.secret_ref || '').trim() || null : null,
    }));
  }

  async getMcpAuthStatus() {
    const secureStore = this._secureStore();
    const store = secureStore && typeof secureStore.getStatus === 'function'
      ? secureStore.getStatus()
      : { status: 'unavailable', recoveryTitle: '', recoveryHint: '' };
    // Only probe presence when the store reports ready: hasMcpAuthToken
    // throws via _assertAppReady while safeStorage is not ready, whereas
    // this status payload must degrade to disabled-editor + recoveryHint.
    const storeReady = store && store.status === 'ready';
    const servers = this._mcpAuthServerRows().map((row) => {
      const configured = Boolean(
        storeReady
        && row.secretRef
        && secureStore
        && typeof secureStore.hasMcpAuthToken === 'function'
        && secureStore.hasMcpAuthToken(row.secretRef)
      );
      return {
        name: row.name,
        hasAuthBlock: row.hasAuthBlock,
        kind: row.kind,
        secretRef: row.secretRef,
        configured,
      };
    });
    return {
      loaded: true,
      store: {
        status: String(store.status || 'unavailable'),
        recoveryTitle: String(store.recoveryTitle || ''),
        recoveryHint: String(store.recoveryHint || ''),
      },
      servers,
    };
  }

  // Read-modify-write backfill of `secret_ref: "mcp:<serverName>"` into a
  // server's existing `auth` block ONLY — never writes `token` /
  // `client_secret`, never touches any other key in the file. Returns the
  // resolved secretRef, or throws if the server/auth block cannot be found
  // (caller has already validated presence before calling this).
  _backfillSecretRef(serverName) {
    const server = this._loadConfig().mcp_servers.find((entry) => entry.name === serverName);
    if (!server || !isPlainObject(server.auth)) {
      throw new Error('mcpAuth: server auth block not found for backfill.');
    }
    const secretRef = mcpAuthSecretRef(serverName);
    const result = this.configStore.update((document) => ({ ...document,
      mcp_servers: document.mcp_servers.map((entry) => entry.name === serverName ? {
        ...projectServerConfig(entry), enabled: false,
        auth: { ...entry.auth, secret_ref: secretRef },
        trust: pendingTrust({ ...entry, auth: { ...entry.auth, secret_ref: secretRef } }),
      } : entry),
    }));
    if (!result.ok) throw new Error('mcpAuth: secret reference backfill failed.');
    return secretRef;
  }

  async setMcpAuthToken({ serverName, value } = {}) {
    const name = String(serverName || '').trim();
    const textValue = String(value || '').trim();
    if (!name) {
      return structuredError('invalid_server_name', 'A server name is required.');
    }
    if (!textValue) {
      return structuredError('invalid_value', 'A non-empty secret value is required.');
    }
    const row = this._mcpAuthServerRows().find((entry) => entry.name === name);
    if (!row || !row.hasAuthBlock) {
      return structuredError('no_auth_block', `Server "${name}" has no auth block configured.`);
    }
    const secureStore = this._secureStore();
    if (!secureStore || typeof secureStore.setMcpAuthToken !== 'function') {
      return structuredError('unavailable', 'MCP auth is unavailable.');
    }
    let secretRef = row.secretRef;
    if (!secretRef) {
      secretRef = this._backfillSecretRef(name);
    }
    secureStore.setMcpAuthToken(secretRef, textValue);
    if (this.backendService && typeof this.backendService.refreshManagedConfig === 'function') {
      try {
        await this.backendService.refreshManagedConfig('mcp_auth_token_updated');
      } catch (error) {
        try {
          console.warn('mcpAuth.set: managed config refresh failed after token save.', {
            serverName: name,
            errorName: error?.name || 'Error',
          });
        } catch (_logError) {
          void _logError;
        }
      }
    }
    const status = await this.getMcpAuthStatus();
    return { ok: true, ...status };
  }

  async deleteMcpAuthToken({ serverName } = {}) {
    const name = String(serverName || '').trim();
    if (!name) {
      return structuredError('invalid_server_name', 'A server name is required.');
    }
    const row = this._mcpAuthServerRows().find((entry) => entry.name === name);
    if (!row || !row.secretRef) {
      const status = await this.getMcpAuthStatus();
      return { ok: true, ...status };
    }
    const secureStore = this._secureStore();
    if (!secureStore || typeof secureStore.deleteMcpAuthToken !== 'function') {
      return structuredError('unavailable', 'MCP auth is unavailable.');
    }
    secureStore.deleteMcpAuthToken(row.secretRef);
    if (this.backendService && typeof this.backendService.refreshManagedConfig === 'function') {
      try {
        await this.backendService.refreshManagedConfig('mcp_auth_token_updated');
      } catch (error) {
        try {
          console.warn('mcpAuth.delete: managed config refresh failed after token delete.', {
            serverName: name,
            errorName: error?.name || 'Error',
          });
        } catch (_logError) {
          void _logError;
        }
      }
    }
    const status = await this.getMcpAuthStatus();
    return { ok: true, ...status };
  }
}

module.exports = {
  McpDiscoveryService,
  buildDiscoveryState,
};
