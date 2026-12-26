'use strict';

const { FATAL_OLLAMA_STDERR_PATTERNS } = require('./ollama-crash-diagnostics');
const { collapseRedactedPathTails, redactLogValue } = require('../log-entry-normalizer');

const GPU_FAILURE_PATTERN = FATAL_OLLAMA_STDERR_PATTERNS.find((entry) => entry.likelyCause === 'gpu').pattern;
const CAUSES = new Set(['out_of_memory', 'engine_unreachable', 'timeout', 'other']);

function classifyLoadFailure(message, { timedOut = false, unreachable = false } = {}) {
  const text = String(message || '');
  if (timedOut || /timed out/i.test(text)) return 'timeout';
  if (unreachable || /connection refused|could not connect|unreachable/i.test(text)) return 'engine_unreachable';
  if (/memory|VRAM/i.test(text) || GPU_FAILURE_PATTERN.test(text)) return 'out_of_memory';
  return 'other';
}

const MANAGED_KINDS = new Set(['ninfer', 'llama-server']);
const LIVE_RUN_MAX = 200;

// The Live-tab program that holds the GPU (row 197): both fields or nothing, so older records keep their shape.
function validLiveRun(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const projectId = typeof value.project_id === 'string' ? value.project_id.trim() : '';
  const program = typeof value.program === 'string' ? value.program.trim() : '';
  if (!projectId || !program || projectId.length > LIVE_RUN_MAX || program.length > LIVE_RUN_MAX) return null;
  return { project_id: projectId, program };
}

// The programs a free-memory refusal names, biggest first: at most three whole names with their size, or nothing.
function validHolders(value) {
  if (!Array.isArray(value)) return null;
  const holders = value.slice(0, 3).map((entry) => ({ program: typeof entry?.program === 'string' ? entry.program.trim() : '', mb: entry?.mb }))
    .filter(({ program, mb }) => program && program.length <= LIVE_RUN_MAX && Number.isSafeInteger(mb) && mb > 0);
  return holders.length ? holders : null;
}

// Row 262 D: what the managed llama-server knew about a launch its build could not read, bounded
// and path-free (Copy details). Each field stands alone; an object with none of them is dropped.
// Reads the manager's camelCase status shape and its own snake_case output, so a built failure
// passed through the lifecycle again keeps its detail.
const RUNTIME_SOURCES = new Set(['bundled', 'saved', 'auto', 'env']);
const PROJECTOR_TYPE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
function validDetail(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value.runtime_source ?? value.runtimeSource;
  const build = value.runtime_build ?? value.runtimeBuild;
  const projector = value.projector_type ?? value.projectorType;
  const exit = value.exit_code ?? value.exitCode;
  const template = value.chat_template ?? value.chatTemplate;
  const detail = {
    ...(RUNTIME_SOURCES.has(source) ? { runtime_source: source } : {}),
    ...(Number.isSafeInteger(build) && build > 0 && build < 1e9 ? { runtime_build: build } : {}),
    ...(typeof projector === 'string' && PROJECTOR_TYPE.test(projector) ? { projector_type: projector } : {}),
    ...(Number.isSafeInteger(exit) && Math.abs(exit) < 2 ** 32 ? { exit_code: exit } : {}),
    ...(template === 'rejects' ? { chat_template: 'rejects' } : {}),
  };
  return Object.keys(detail).length ? detail : null;
}

function buildLoadFailure(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
  const { cause, message, context, engine, model, at, managed } = value;
  const liveRun = validLiveRun(value.live_run);
  const holders = validHolders(value.gpu_holders);
  const detail = validDetail(value.detail);
  if (!CAUSES.has(cause) || typeof message !== 'string'
    || typeof engine !== 'string' || typeof model !== 'string') return null;
  return {
    cause,
    message: collapseRedactedPathTails(String(redactLogValue(message)), '[redacted]').trim().slice(0, 240),
    context: Number.isSafeInteger(context) && context > 0 ? context : null,
    at: typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : new Date().toISOString(),
    engine: engine.trim(),
    model: model.trim(),
    // The managed server an openai-compatible failure belonged to (row 54):
    // present only when one was involved, so older records keep their shape.
    ...(MANAGED_KINDS.has(managed) ? { managed } : {}),
    ...(liveRun ? { live_run: liveRun } : {}),
    ...(holders ? { gpu_holders: holders } : {}),
    ...(detail ? { detail } : {}),
  };
}

module.exports = { classifyLoadFailure, buildLoadFailure };
