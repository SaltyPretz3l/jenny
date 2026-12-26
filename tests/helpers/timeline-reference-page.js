'use strict';

// The page of a timeline reference recording: the real renderer in jsdom, with its chat, session
// and tool bridge methods answered by the real IPC handlers of a real BackendService. Values cross
// by structured clone, as they do over Electron IPC.

const { loadRendererApp } = require('./renderer-shell-harness');
const { readTimeline } = require('./timeline-reference-rows');
const { waitForUiState } = require('./wait-for-ui-state');
const { flushFrames } = require('./replay-chat-stream');
const { buildFeatureFlagDefaults } = require('../../services/feature-flags');
const { getBridgeDescriptor } = require('../../services/ipc-contract');

const WAITING_STATES = new Set(['pending_approval', 'awaiting_approval', 'pending_user_input', 'interrupted']);
const WAIT_MS = 15_000;

const clone = (value) => (value === undefined ? undefined : structuredClone(value));

// The bridge methods that carry a chat: the page calls these, and the real handlers answer.
const BACKEND_METHODS = [
  'chat.startStream', 'chat.editAndRegenerate', 'chat.retryUnsavedReply', 'chat.discardUnsavedReply',
  'chat.getActiveTurnState', 'chat.cancelStream', 'chat.offerSteer', 'chat.withdrawSteer',
  'chat.hasPendingUserQuestions', 'chat.answerUserQuestions', 'chat.declineUserQuestions',
  'sessions.list', 'sessions.getMessages', 'sessions.setPreferences', 'sessions.setMeta',
  'sessionRuntime.start', 'sessionRuntime.submit', 'sessionRuntime.resume', 'sessionRuntime.pause',
  'sessionRuntime.cancel', 'sessionRuntime.updatePending', 'sessionRuntime.getResult', 'sessionRuntime.getSnapshot',
  'sessionRuntime.getWork', 'tools.approve', 'tools.deny', 'tools.buildAcceptedPlan', 'tools.listParked',
];

function bindShellToBackend(shell, ipcMain, traffic) {
  for (const methodPath of BACKEND_METHODS) {
    const [domain, method] = methodPath.split('.');
    const { channel } = getBridgeDescriptor(methodPath);
    shell[domain] ||= {};
    shell[domain][method] = async (...args) => {
      traffic.open += 1;
      traffic.calls.push(methodPath);
      try { return clone(await ipcMain.invoke(channel, {}, ...args.map(clone))); } finally { traffic.open -= 1; }
    };
  }
}

// A frame is the next turn of the event loop: the page's frame-scheduled work keeps its order
// without the 16 ms between frames.
function createFrames() {
  const handles = new Map();
  let next = 0;
  return {
    requestAnimationFrame(callback) {
      next += 1;
      const id = next;
      handles.set(id, setImmediate(() => { handles.delete(id); callback(Date.now()); }));
      return id;
    },
    cancelAnimationFrame(id) { clearImmediate(handles.get(id)); handles.delete(id); },
    clear() { for (const handle of handles.values()) clearImmediate(handle); handles.clear(); },
  };
}

async function openTimelinePage({ ipcMain, sessions, sessionId }, owner) {
  const projection = { context: null, messages: [], builds: 0 };
  const traffic = { open: 0, calls: [] };
  const frames = createFrames();
  const app = await loadRendererApp({
    persistedActiveView: 'chat',
    requestAnimationFrame: frames.requestAnimationFrame,
    cancelAnimationFrame: frames.cancelAnimationFrame,
    shell: {
      sessions, workspaceState: { activeSessionId: sessionId, openSessionIds: [sessionId] },
      features: { state: { featureFlags: buildFeatureFlagDefaults() } },
    },
    beforeRendererBoot(window) {
      bindShellToBackend(window.jennyShell, ipcMain, traffic);
      // Reads the merged projection each render uses, at the seam that hands it over.
      const utils = window.rendererRenderPipelineProjectionContextUtils;
      const createPipeline = utils.createProjectionContextPipeline;
      utils.createProjectionContextPipeline = (deps) => {
        const pipeline = createPipeline(deps);
        return {
          ...pipeline,
          buildProjectionContext(...args) {
            projection.context = pipeline.buildProjectionContext(...args);
            [projection.messages] = args;
            projection.builds += 1;
            return projection.context;
          },
        };
      };
    },
  });
  owner.after(async () => { await app.dispose(); frames.clear(); });
  const { window, shell } = app;
  const state = () => window.__rendererState;
  const waitFor = (predicate, label) => waitForUiState(window, predicate, {
    timeoutMs: WAIT_MS, stepMs: 5, message: `timed out waiting for ${label}`,
  });

  // The page is quiet when two frames pass without another projection or a call to main.
  async function quiet() {
    for (;;) {
      const before = `${projection.builds}/${traffic.calls.length}`;
      await flushFrames(window, 2);
      if (traffic.open === 0 && `${projection.builds}/${traffic.calls.length}` === before) return;
    }
  }

  // The card each unanswered call shows, from the resolver the approval card itself asks.
  function decisions(rows) {
    const receipts = window.rendererApprovalReceipts;
    return rows.filter((row) => row.kind === 'tool_call' && WAITING_STATES.has(row.status)).map((row) => {
      const card = receipts.resolveApprovalCardState(state(), {
        callId: row.tool_call_id, sessionId, turnId: row.turn_id, rowState: row.status,
      });
      return {
        kind: 'decision', tool_call_id: row.tool_call_id, tool_name: row.tool_name, status: row.status,
        card: row.status === 'pending_user_input' ? 'question' : card.state,
        ...(card.exactApproval ? { exact: JSON.stringify(card.exactApproval) } : {}),
      };
    });
  }

  function readPage() {
    const rows = projection.context ? readTimeline(projection.context, projection.messages,
      window.rendererTurnArticleCoalesceUtils.collectTurnRenderRows) : [];
    return { rows, decisions: decisions(rows) };
  }

  function click(selector, label) {
    const target = window.document.querySelector(selector);
    if (!target) throw new Error(`The page shows no ${label}.`);
    target.click();
  }

  return {
    readPage, click,
    window, waitFor, quiet,
    deliver: async (payload) => { await shell.__emitChat(clone(payload)); },
    async send(text) {
      const input = window.document.getElementById('chatInput');
      input.value = text;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      window.document.getElementById('sendButton').click();
    },
  };
}

module.exports = { openTimelinePage };
