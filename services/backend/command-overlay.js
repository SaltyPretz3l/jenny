'use strict';
// Row 224 slice 0.2 (the workspace IDE toolchains plan, section 4):
// the project environment an agent command receives, carried on the per-call
// `runtime.operation` grant.
//
// The grant is the one answer Electron gives for exactly one tool call, and the sidecar
// keeps it only for that call. The chat request's execution context is the wrong
// carrier: the sidecar fingerprints it and stores it with approvals and continuations,
// which would write environment values to disk.
//
// The variables come from the execution-context resolver with purpose `agent-command`,
// so credential-shaped and code-steering names (PATH included) and `JENNY_*` are already
// gone. The caps here bound what one grant can carry; a variable that does not fit is
// left out, never truncated. `unset` names what a setup script removed (slice 0.2b): the
// sidecar drops those from the command's base environment.
//
// Row 224 Track D: `container` is present when the owner's setting sends agent commands into
// the project's open dev container: the start of the `devcontainer exec` command, the project
// folder on this PC and the same folder inside. Only `run_command` takes it (a temp script is
// a file on this PC). With it nothing of this PC's environment is carried: the project's
// `.env` variables are already arguments of that command.

const COMMAND_OVERLAY_VERSION = 1;
// The tools that start a command the model wrote.
const COMMAND_TOOLS = new Set(['run_command', 'run_temp_script']);
const MAX_OVERLAY_VARS = 256;
const MAX_VALUE_BYTES = 8 * 1024;
const MAX_OVERLAY_BYTES = 64 * 1024;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_CONTAINER_ARGS = 600;
const MAX_CONTAINER_ARG_CHARS = 16 * 1024;
// eslint-disable-next-line no-control-regex
const plain = (value, max) => typeof value === 'string' && value !== '' && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

// The container carrier, rebuilt field by field, or null for any other shape.
function containerCarrier(toolName, value) {
  if (toolName !== 'run_command' || !value || typeof value !== 'object') return null;
  const { program, args, root, folder } = value;
  if (!plain(program, MAX_CONTAINER_ARG_CHARS) || !plain(root, 4096) || !plain(folder, 1024) || !folder.startsWith('/')) return null;
  if (!Array.isArray(args) || args.length < 1 || args.length > MAX_CONTAINER_ARGS) return null;
  if (args.some((arg) => typeof arg !== 'string' || arg.length > MAX_CONTAINER_ARG_CHARS || arg.includes('\0'))) return null;
  return { program, args: [...args], root, folder };
}

// The overlay for one command, or null when there is nothing to carry.
function buildCommandOverlay(toolName, rootPath, resolveOverlay) {
  if (!COMMAND_TOOLS.has(toolName) || typeof resolveOverlay !== 'function') return null;
  if (typeof rootPath !== 'string' || rootPath === '') return null;
  let resolved;
  try {
    resolved = resolveOverlay(rootPath);
  } catch (_error) {
    return null;
  }
  if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) return null;
  const container = containerCarrier(toolName, resolved.container);
  if (container) return { version: COMMAND_OVERLAY_VERSION, env: {}, container };
  // The owner sent commands into the container: a carrier that does not fit (too many variables) must
  // not become a run on this PC. An empty one is refused by the sidecar, which starts nothing.
  if (resolved.container && toolName === 'run_command') return { version: COMMAND_OVERLAY_VERSION, env: {}, container: {} };
  // A container answer for another tool carries nothing: it runs on this PC with no part of an
  // environment that was meant for the container.
  if (resolved.container) return null;
  const vars = resolved.env && typeof resolved.env === 'object' && !Array.isArray(resolved.env) ? resolved.env : {};
  const env = {};
  let count = 0;
  let bytes = 0;
  for (const [name, value] of Object.entries(vars)) {
    if (count >= MAX_OVERLAY_VARS) break;
    if (!NAME_RE.test(name) || typeof value !== 'string' || value.includes('\0')) continue;
    const size = Buffer.byteLength(name) + Buffer.byteLength(value);
    if (Buffer.byteLength(value) > MAX_VALUE_BYTES || bytes + size > MAX_OVERLAY_BYTES) continue;
    env[name] = value;
    count += 1;
    bytes += size;
  }
  const unset = [];
  for (const name of Array.isArray(resolved.unset) ? resolved.unset : []) {
    if (unset.length >= MAX_OVERLAY_VARS) break;
    if (typeof name === 'string' && NAME_RE.test(name) && !(name in env) && !unset.includes(name)) unset.push(name);
  }
  if (!count && unset.length === 0) return null;
  return unset.length ? { version: COMMAND_OVERLAY_VERSION, env, unset } : { version: COMMAND_OVERLAY_VERSION, env };
}

// The `granted` answer for a runtime operation, with the overlay when one applies.
function grantedOperation({ schemaVersion, operationId, toolName, rootPath, resolveOverlay }) {
  const result = { schema_version: schemaVersion, status: 'granted', operation_id: operationId };
  const overlay = buildCommandOverlay(toolName, rootPath, resolveOverlay);
  if (overlay) result.command_overlay = overlay;
  return result;
}

module.exports = {
  MAX_OVERLAY_BYTES,
  MAX_OVERLAY_VARS,
  MAX_VALUE_BYTES,
  buildCommandOverlay,
  grantedOperation,
};
