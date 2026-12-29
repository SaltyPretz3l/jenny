'use strict';

// Row 282: the agent's `debug_read` tool: where the Workspace debugger stopped, its call stack and its
// variables. Read-only in the strict sense: it asks the project-bound `workspaceDebugService`, which
// answers from what the Debug tab already loaded and sends the debugger nothing
// (services/workspace-debug-reader.js). The project root comes from the session's binding, never from an
// argument. Values may be secret, so they go only to a model on this PC: the turn gate
// (services/backend/debug-read-tool-gate.js) decides that, and it is checked again here.

const { engineIsLocal } = require('../../backend/run-view-tool-gate');
const { turnView } = require('../../backend/turn-stack-slot');
const { TOOL_ERROR_CODES } = require('../../backend/error-codes');
const { invalidArguments, manifestSchema, plural, serviceUnavailable, summaryArgument, toolFailure } = require('./tool-result');

const NAME = 'debug_read';
const LABEL = 'Debugger';
const ACTIONS = ['status', 'stack', 'variables'];
const ID = /^\d{1,9}\.\d{1,15}$/u;
const MAX_LIMIT = 100;
const FACTS = new Set(['paused', 'running', 'starting', 'stopping', 'no_session']);

const present = (value) => value !== undefined && value !== null;

// `{ action, frameId, id, limit }`, or `{ error }`.
function readArguments(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (!ACTIONS.includes(raw.action)) return { error: `action must be one of ${ACTIONS.join(', ')}.` };
  const args = { action: raw.action, frameId: undefined, id: undefined, limit: undefined };
  if (present(raw.limit)) {
    if (!Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > MAX_LIMIT) return { error: `limit must be a whole number from 1 to ${MAX_LIMIT}.` };
    args.limit = raw.limit;
  }
  if (raw.action !== 'variables') return args;
  for (const [key, field] of [['frame_id', 'frameId'], ['id', 'id']]) {
    if (!present(raw[key])) continue;
    if (typeof raw[key] !== 'string' || !ID.test(raw[key])) return { error: `${key} must be an id this tool returned.` };
    args[field] = raw[key];
  }
  return args.frameId && args.id ? { error: 'Give frame_id or id, not both.' } : args;
}

function summaryOf(action, answer) {
  if (action === 'stack') return plural(answer.total, 'stack frame');
  if (action === 'status') return `Debugger: ${answer.status.replace('_', ' ')}`;
  const lists = answer.scopes ? answer.scopes.filter((scope) => scope.variables) : [answer];
  return plural(lists.reduce((sum, list) => sum + list.variables.length, 0), 'variable');
}

module.exports = {
  name: NAME,
  ...manifestSchema(NAME),
  category: 'builtin',
  readOnly: true,
  workspaceRequired: true,

  summarize: (input) => `Debugger ${summaryArgument(input, 'action', 20)}`.trimEnd(),

  async execute(input, context) {
    const args = readArguments(input);
    if (args.error) return invalidArguments(NAME, { label: LABEL, content: args.error });
    if (!engineIsLocal(turnView(context?.backendService, context?.streamId))) {
      return serviceUnavailable(NAME, { label: LABEL, content: 'Debugger values go only to a model on this PC.' });
    }
    const service = context.workspaceDebugService;
    let answer = null;
    try {
      if (context.workingDirectory && typeof service?.read === 'function') answer = await service.read(args);
    } catch (_error) { /* a stale project binding: answered below */ }
    if (!answer) return serviceUnavailable(NAME, { label: LABEL, content: 'The debugger cannot be read here.' });
    const metadata = { result_kind: NAME, action: args.action, status: answer.status, effects: 'none' };
    if (answer.message || !FACTS.has(answer.status)) {
      return toolFailure(NAME, {
        content: answer.message, summary: `Debugger: ${answer.status.replaceAll('_', ' ')}`, reason: answer.status,
        errorCode: answer.status === 'unavailable' ? TOOL_ERROR_CODES.DISABLED : TOOL_ERROR_CODES.EXECUTION_FAILED, metadata,
      });
    }
    return { content: JSON.stringify(answer), summary: summaryOf(args.action, answer), isError: false, metadata };
  },
};
