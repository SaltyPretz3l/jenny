'use strict';

// Row 252 checkpoints 3 and 4: command and MCP tool rules made in desktop Settings for one project.
// Only Settings creates one (project-tool-rules-ipc.js); a model, an import, Remote Control and hosted
// or Team hosts never do. They live in their own file, so an older Jenny keeps reading its permission
// document, and join the policy snapshot in ToolPermissionStore.getSnapshot.
//
// "Never allow" and "Ask before" are bound to the project, so nothing that changes about its folder or
// a server lifts them. "Always allow" is bound to everything it was given for: the project's folder,
// and for a command the exact text and where commands ran, for an MCP tool the server's reviewed
// configuration and tools. When one of those changes it stops applying and Settings says so.

const { randomUUID } = require('node:crypto');
const { FileJsonStore } = require('../backend/file-json-store');
const { isPlainObject } = require('../value-utils');
const { normalizeProjectId } = require('../projects/project-schema');
const { commandMatchesExact } = require('./command-prefix');
const { A_BUILD_THAT_PUBLISHES, COMMAND_TOOLS, TO_A_SHARE, isCanonicalCommandStart, normalizeCommandStart } = require('./command-start');
const { GRANT_PROTECTIONS } = require('./tool-permission-protection');

const PROJECT_TOOL_RULES_SCHEMA_VERSION = 1;
const MAX_PROJECT_TOOL_RULES = 200;
const MAX_TEXT_CHARS = 1024;
const RULE_ID_RE = /^ptr_[0-9a-f]{32}$/u;
const MCP_TOOL_RE = /^mcp__[a-z0-9_]+__[a-z0-9_]+$/u;
const DIGEST_RE = /^[0-9a-f]{64}$/u;
const DECISIONS = Object.freeze(['auto', 'ask', 'deny']);
const COMMON_KEYS = ['created_at', 'decision', 'id', 'kind', 'project_id'];
const ALLOW_KEYS = ['root_id', 'root_path'];
const KEYS = Object.freeze({
  command: [...COMMON_KEYS, 'command'],
  mcp: [...COMMON_KEYS, 'server', 'tool'],
});
const ALLOW_BINDING_KEYS = Object.freeze({ command: ['protection'], mcp: ['configuration_digest', 'tools_digest'] });
const UNAVAILABLE_REASON = 'the rules of this project could not be read';

class ProjectToolRuleError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProjectToolRuleError';
    this.code = code;
  }
}

function text(value, limit = MAX_TEXT_CHARS) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !value.includes('\0');
}

// An exact command an "Always allow" can cover: it must match itself, so a joined or redirected one cannot.
function isAllowableCommand(command) {
  return text(command) && commandMatchesExact(command, command);
}

function validRule(value) {
  if (!isPlainObject(value) || !Object.hasOwn(KEYS, value.kind) || !DECISIONS.includes(value.decision)) return false;
  const allow = value.decision === 'auto';
  const keys = [...KEYS[value.kind], ...(allow ? [...ALLOW_KEYS, ...ALLOW_BINDING_KEYS[value.kind]] : [])].sort();
  if (Object.keys(value).sort().join() !== keys.join()) return false;
  if (!RULE_ID_RE.test(value.id) || normalizeProjectId(value.project_id) !== value.project_id
    || typeof value.created_at !== 'string' || Number.isNaN(Date.parse(value.created_at))
    || (allow && (!text(value.root_id, 256) || !text(value.root_path, 4096)))) return false;
  if (value.kind === 'command') {
    return allow ? isAllowableCommand(value.command) && GRANT_PROTECTIONS.includes(value.protection)
      : isCanonicalCommandStart(value.command);
  }
  return text(value.server, 160) && text(value.tool, 160) && MCP_TOOL_RE.test(value.tool)
    && (!allow || (DIGEST_RE.test(value.configuration_digest) && DIGEST_RE.test(value.tools_digest)));
}

function validateDocument(value) {
  if (!isPlainObject(value)) return 'invalid_schema';
  if (Number.isSafeInteger(value.schema_version) && value.schema_version > PROJECT_TOOL_RULES_SCHEMA_VERSION) return 'future_schema';
  if (value.schema_version !== PROJECT_TOOL_RULES_SCHEMA_VERSION
    || Object.keys(value).sort().join() !== 'revision,rules,schema_version'
    || !Number.isSafeInteger(value.revision) || value.revision < 0) return 'invalid_schema';
  if (!Array.isArray(value.rules) || value.rules.length > MAX_PROJECT_TOOL_RULES || !value.rules.every(validRule)
    || new Set(value.rules.map((rule) => rule.id)).size !== value.rules.length) return 'invalid_rules';
  return null;
}

// What a rule is about, so a second rule for it replaces the first.
function subjectOf(rule) {
  if (rule.kind === 'mcp') return `mcp:${rule.tool}`;
  const normalized = normalizeCommandStart(rule.command);
  return `command:${normalized.start ?? rule.command}`;
}

// While the file cannot be read, a "Never" in it is unknown: every command and MCP tool asks.
const UNAVAILABLE_RULES = Object.freeze([...[...COMMAND_TOOLS].map((tool) => ({ tool_id: tool })), { source_kind: 'mcp' }]
  .map((match, index) => Object.freeze({ id: `project-rules-unavailable:${index}`, decision: 'ask', fresh_approval: true,
    reason: UNAVAILABLE_REASON, match: Object.freeze(match) })));

// What the prompt of a pressed Commit card forbids (services/chat-proposal-continuation.js). The user agreed to a commit
// and to nothing else, so these ask in every run mode, whatever is allowed.
// `git subtree`, `git send-pack`, the bridges to other systems and the hosts' own tools send work away too (JB-565, JB-587, JB-591).
const COMMIT_ONLY_RULES = Object.freeze(['git push', 'git pull', 'git merge', 'git rebase', 'git reset', 'git commit --amend', 'git --force',
  'git subtree', 'git send-pack', 'git http-push', 'git svn', 'git p4', 'git cvsexportcommit', 'git send-email', 'git imap-send', 'git lfs push',
  'git review', 'git daemon', 'git instaweb', 'gh', 'glab', 'hub', 'tea', 'az repos', 'jj git push',
  // Other version control and review tools that publish, and the plain ways to send a file away (JB-610).
  'hg push', 'hg email', 'sl push', 'sl pr', 'sl land', 'svn commit', 'svn ci', 'svn import', 'p4 submit', 'repo upload', 'gt submit', 'gt ss', 'ghstack',
  'git town', 'git-town', 'arc diff', 'arc land', 'bzr push', 'brz push', 'fossil push', 'fossil sync', 'scp', 'sftp', 'ftp', 'rsync', 'curl',
  // A commit that goes straight to a server, shelves there, or leaves by mail (JB-629).
  'bzr commit', 'bzr ci', 'bzr send', 'brz commit', 'brz ci', 'brz send', 'fossil commit', 'fossil ci', 'cvs commit', 'cvs ci', 'cvs import',
  'darcs push', 'darcs send', 'pijul push', 'tf checkin', 'tf shelve', 'tf vc checkin', 'tf vc shelve', 'p4 shelve', 'hg phabsend', 'sl submit', 'sl phabsend',
  // More ways to send a file: Windows' own, the clouds' tools, plain sockets, and a copy to a share.
  'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'start-bitstransfer', 'bitsadmin', 'certutil', 'ssh', 'pscp', 'psftp', 'plink', 'lftp',
  'tftp', 'smbclient', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'rclone', 'aws', 'gsutil', 'gcloud storage', 'az storage', 'azcopy',
  'copy', 'xcopy', 'robocopy', 'copy-item', 'cpi', 'net use', 'new-psdrive', 'cp', 'mv', 'move', 'move-item', 'mi',
  'http', 'https', 'xh', 'aria2c',
  // A package put in a registry, a mail, and a command on another PC (JB-653).
  'npm publish', 'pnpm publish', 'yarn publish', 'yarn npm publish', 'bun publish', 'cargo publish', 'poetry publish', 'uv publish', 'flit publish',
  'hatch publish', 'twine upload', 'gem push', 'dotnet nuget push', 'nuget push', 'docker push', 'docker image push', 'podman push', 'helm push', 'vsce publish',
  'send-mailmessage', 'sendmail', 'mail', 'mailx', 'mutt', 'invoke-command', 'icm', 'enter-pssession', 'etsn', 'new-pssession', 'nsn', 'winrs', 'psexec', 'psexec64',
  // More registries and image stores, and anything else written to a share (JB-666).
  'docker build --push', 'docker buildx build --push', 'docker buildx bake --push', 'docker compose push', 'docker compose build --push',
  'docker manifest push', 'podman manifest push', 'buildah push', 'skopeo copy', 'skopeo sync', 'crane push', 'crane copy', 'oras push', 'oras copy',
  'python -m twine', 'python3 -m twine', 'py -m twine', 'deno publish', 'jsr publish',
  'publish-module', 'publish-psresource', 'publish-script',
  // The rest of the registries; an image build with an output of its own may send it to one (JB-694).
  'podman build --push', 'docker build --output', 'docker build -o', 'docker buildx build --output', 'docker buildx build -o', 'nerdctl push',
  'nerdctl image push', 'pdm publish', 'rye publish', 'maturin publish', 'maturin upload', 'ovsx publish', 'dart pub publish', 'flutter pub publish',
  'hf upload', 'hf upload-large-folder', 'huggingface-cli upload', 'conda upload', 'anaconda upload', 'goreleaser', 'ko build', 'ko publish', 'ko apply',
  'ko create', 'ko resolve', 'jib', A_BUILD_THAT_PUBLISHES, TO_A_SHARE]
  .map((command, index) => Object.freeze({ id: `commit-only:${index}`, decision: 'ask', fresh_approval: true,
    reason: 'the user pressed Commit, which covers a commit and nothing else', match: Object.freeze({ command_start: command }) })));

class ProjectToolRuleStore {
  // `protection()`: where commands run now, or null. `mcpServers()`: the reviewed servers
  // [{ name, approved, configuration_digest, tools_digest }].
  constructor(filePath, { logger = null, protection = () => 'host', mcpServers = () => [], onChange = () => {} } = {}) {
    this._store = new FileJsonStore(filePath, { logger });
    this._currentProtection = protection;
    this._mcpServers = mcpServers;
    this._onChange = onChange;
    this._document = { schema_version: PROJECT_TOOL_RULES_SCHEMA_VERSION, revision: 0, rules: [] };
    this._readOnlyReason = null;
    this._removed = new Map(); // id -> record, for Undo
    const read = this._store.readWithStatus(null);
    if (read.missing) return;
    const problem = read.corrupted || read.unreadable ? 'unreadable_or_corrupt' : validateDocument(read.value);
    if (problem) {
      this._readOnlyReason = problem;
      try { logger?.('WARN', 'project_tool_rules.read_only', { reason: problem }); } catch (_error) { /* stays closed */ }
      return;
    }
    this._document = JSON.parse(JSON.stringify(read.value));
  }

  get revision() { return this._document.revision; }

  get readOnlyReason() { return this._readOnlyReason; }

  _commit(rules, expectedRevision) {
    if (this._readOnlyReason) throw new ProjectToolRuleError('read_only', 'These rules are read-only.');
    if (expectedRevision !== this.revision) throw new ProjectToolRuleError('stale_revision', 'The rules changed since they were read.');
    if (rules.length > MAX_PROJECT_TOOL_RULES) throw new ProjectToolRuleError('capacity', `At most ${MAX_PROJECT_TOOL_RULES} rules can be saved.`);
    const next = { schema_version: PROJECT_TOOL_RULES_SCHEMA_VERSION, revision: this.revision + 1, rules };
    if (validateDocument(next)) throw new ProjectToolRuleError('invalid', 'The rule is not valid.');
    if (this._store.write(next)?.durable !== true) throw new ProjectToolRuleError('not_durable', 'The rule did not reach durable storage.');
    this._document = JSON.parse(JSON.stringify(next));
    try { this._onChange(); } catch (_error) { /* a listener never undoes a stored rule */ }
  }

  // Where commands run now: 'host', 'copy' or 'synced'; null when it cannot be read.
  protection() {
    let current = null;
    try { current = this._currentProtection(); } catch (_error) { /* unknown: no Allow applies */ }
    return GRANT_PROTECTIONS.includes(current) ? current : null;
  }

  _find(projectId, id) {
    const rule = this._document.rules.find((entry) => entry.id === id && entry.project_id === projectId);
    if (!rule) throw new ProjectToolRuleError('not_found', 'The rule was not found.');
    return rule;
  }

  // What an "Always allow" given now would be bound to.
  _allowBinding(authority, target) {
    const place = { root_id: authority.root_id, root_path: authority.root_path };
    if (target.kind === 'command') {
      if (!isAllowableCommand(target.command)) throw new ProjectToolRuleError('cannot_allow', 'This command can only be allowed once.');
      const protection = this.protection();
      if (!protection) throw new ProjectToolRuleError('protection_unknown', 'Where commands run could not be read.');
      return { ...place, protection };
    }
    const server = this._currentServers().get(target.server);
    if (!server) throw new ProjectToolRuleError('server_unavailable', 'Review this server in Settings > Extensions first.');
    return { ...place, configuration_digest: server.configuration_digest, tools_digest: server.tools_digest };
  }

  _currentServers() {
    return new Map(this._mcpServers()
      .filter((server) => server.approved && DIGEST_RE.test(server.configuration_digest) && DIGEST_RE.test(server.tools_digest))
      .map((server) => [server.name, server]));
  }

  // `target`: { kind: 'command', command } as typed, or { kind: 'mcp', server, tool }.
  save({ authority, id = '', target, decision, expectedRevision }) {
    if (!authority?.project_id || !authority.root_path || !authority.root_id) {
      throw new ProjectToolRuleError('project_unavailable', 'The project has no folder.');
    }
    if (!DECISIONS.includes(decision)) throw new ProjectToolRuleError('invalid', 'Choose what Jenny does.');
    if (id) this._find(authority.project_id, id);
    const subject = target.kind === 'mcp' ? { server: target.server, tool: target.tool }
      : { command: this._commandText(target.command, decision) };
    const rule = {
      id: id || `ptr_${randomUUID().replace(/-/gu, '')}`, kind: target.kind, project_id: authority.project_id, decision,
      ...subject, ...(decision === 'auto' ? this._allowBinding(authority, { kind: target.kind, ...subject }) : {}),
      created_at: new Date().toISOString(),
    };
    const about = subjectOf(rule);
    // One rule for each command or tool of a project: the new one is the user's later word.
    const rules = this._document.rules.filter((entry) => entry.id !== rule.id
      && !(entry.project_id === rule.project_id && subjectOf(entry) === about));
    this._commit([...rules, rule], expectedRevision);
    return { ...rule };
  }

  _commandText(typed, decision) {
    const normalized = normalizeCommandStart(typed);
    if (normalized.state !== 'ok') throw new ProjectToolRuleError(`command_${normalized.state}`, 'This command cannot be saved as a rule.');
    return decision === 'auto' ? typed.trim() : normalized.start;
  }

  remove({ projectId, id, expectedRevision }) {
    const rule = this._find(projectId, id);
    this._commit(this._document.rules.filter((entry) => entry !== rule), expectedRevision);
    this._removed.set(rule.id, rule);
    if (this._removed.size > 16) this._removed.delete(this._removed.keys().next().value);
    return { ...rule };
  }

  // Undo: exactly the removed record, so an "Always allow" that had stopped applying stays stopped.
  restore({ projectId, id, expectedRevision }) {
    const rule = this._removed.get(id);
    if (!rule || rule.project_id !== projectId) throw new ProjectToolRuleError('not_found', 'The rule was not found.');
    const about = subjectOf(rule);
    if (this._document.rules.some((entry) => entry.project_id === projectId && subjectOf(entry) === about)) {
      throw new ProjectToolRuleError('already_exists', 'Another rule for this was saved since.');
    }
    this._commit([...this._document.rules, rule], expectedRevision);
    this._removed.delete(id);
    return { ...rule };
  }

  // Why an "Always allow" does not apply under `authority` now, or 'ok'.
  _status(rule, authority, { protection, servers }) {
    if (rule.decision !== 'auto') return 'ok';
    if (rule.root_id !== authority.root_id || rule.root_path !== authority.root_path) return 'folder_changed';
    if (rule.kind === 'command') return rule.protection === protection ? 'ok' : 'protection_changed';
    const server = servers().get(rule.server);
    return server?.configuration_digest === rule.configuration_digest && server?.tools_digest === rule.tools_digest
      ? 'ok' : 'server_changed';
  }

  _context() {
    let servers = null;
    return { protection: this.protection(), servers: () => (servers ||= this._currentServers()) };
  }

  list(authority) {
    const context = this._context();
    return this._document.rules.filter((rule) => rule.project_id === authority.project_id)
      .map((rule) => ({ ...rule, status: this._status(rule, authority, context) }));
  }

  // The policy rules for a request running under `authority`.
  policyRules(authority) {
    if (this._readOnlyReason) return UNAVAILABLE_RULES;
    const own = this._document.rules.filter((rule) => rule.project_id === authority.project_id);
    if (!own.length) return [];
    const context = this._context();
    return own.filter((rule) => this._status(rule, authority, context) === 'ok').map((rule) => ({
      id: rule.id, decision: rule.decision, ...(rule.decision === 'ask' ? { fresh_approval: true } : {}),
      reason: { auto: 'the user always allows this in this project', ask: 'the user wants to be asked before this in this project',
        deny: 'the user never allows this in this project' }[rule.decision],
      match: rule.kind === 'command'
        ? (rule.decision === 'auto' ? { tool_id: 'run_command', command_exact: rule.command, command_cwd: rule.root_path } : { command_start: rule.command })
        // A restriction goes by the tool's name alone; an allow also needs the server to be the one reviewed.
        : { tool_id: rule.tool, ...(rule.decision === 'auto' ? { mcp_server: rule.server } : {}) },
    }));
  }
}

module.exports = { COMMIT_ONLY_RULES, ProjectToolRuleError, ProjectToolRuleStore, isAllowableCommand };
