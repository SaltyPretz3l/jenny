const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererApp, waitForUi } = require('./helpers/renderer-shell-harness');
async function loadRendererTestApp(t, options) { const app = await loadRendererApp(options); t.after(async () => { await app.dispose(); }); return app; }
function buildSidebarSession(id, title, updatedAt) {
  return {
    id,
    title,
    conversation_mode: 'chat',
    preferred_model: 'gpt-test',
    reasoning_effort: 'default',
    context_preferences: {
      history_scope: 'session',
      include_personality: true,
      include_memory: true,
    },
    interactive_round_count: 0,
    interactive_sequence_state: 'idle',
    pending_question_batch: null,
    linked_session_ids: [],
    message_count: 1,
    last_message_preview: `${title} preview`,
    updated_at: updatedAt,
    created_at: updatedAt,
  };
}
function dispatchPastedImage(window, input, name = 'clipboard.png') {
  const pastedBlob = new window.Blob([Uint8Array.from([137, 80, 78, 71])], { type: 'image/png' });
  pastedBlob.name = name;
  const pasteEvent = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(pasteEvent, 'clipboardData', {
    value: {
      items: [{
        type: 'image/png',
        getAsFile() {
          return pastedBlob;
        },
      }],
    },
  });
  input.dispatchEvent(pasteEvent);
}
test('renderer shell boots and submits a basic send flow', async (t) => {
  const { window, shell } = await loadRendererTestApp(t);
  const input = window.document.getElementById('chatInput');
  const sendButton = window.document.getElementById('sendButton');
  const chatSurface = window.document.getElementById('chatSurface');
  const chatTimeline = window.document.getElementById('chatTimeline');
  const attachmentTray = window.document.getElementById('attachmentTray');
  const composerStatusNotice = window.document.getElementById('composerStatusNotice');
  assert.ok(input);
  assert.ok(sendButton);
  assert.equal(chatSurface.getAttribute('aria-live'), null);
  [
    [chatTimeline, 'role', 'log'],
    [chatTimeline, 'aria-live', 'off'],
    [attachmentTray, 'aria-live', 'polite'],
    [composerStatusNotice, 'role', 'status'],
    [composerStatusNotice, 'aria-live', 'polite'],
  ].forEach(([node, name, value]) => assert.equal(node.getAttribute(name), value));
  input.value = 'Hello from smoke test';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  sendButton.click();
  await waitForUi(window);
  assert.equal(shell.__state.chatCalls.length, 1);
  assert.equal(shell.__state.chatCalls[0].prompt, 'Hello from smoke test');
});
test('renderer queues pasted image attachments and renders them in the transcript', async (t) => {
  const { window, shell } = await loadRendererTestApp(t);
  const input = window.document.getElementById('chatInput');
  const sendButton = window.document.getElementById('sendButton');
  dispatchPastedImage(window, input);
  await waitForUi(window);

  assert.equal(shell.__state.attachmentSaveCalls.length, 1);
  assert.equal(window.document.querySelectorAll('.composer-attachment--image').length, 1);

  input.value = 'Describe this screenshot';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  sendButton.click();
  await waitForUi(window, 30);

  assert.equal(shell.__state.chatCalls.length, 1);
  assert.equal(shell.__state.chatCalls[0].attachments[0].kind, 'image');
  assert.equal(Object.prototype.hasOwnProperty.call(shell.__state.chatCalls[0].attachments[0], 'bytes'), false);
  assert.equal(window.document.querySelectorAll('.inv-artifact-figure--attachment img').length, 1);
});

test('renderer surfaces composer context menu paste failures', async (t) => {
  const { window } = await loadRendererTestApp(t);
  const input = window.document.getElementById('chatInput');
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      async readText() {
        throw new Error('Clipboard denied');
      },
    },
  });

  input.dispatchEvent(new window.MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: 12,
    clientY: 16,
  }));
  await waitForUi(window, 20);

  const pasteButton = Array.from(window.document.querySelectorAll('.inv-context-menu-item'))
    .find((button) => /Paste/.test(button.textContent));
  assert.ok(pasteButton);
  pasteButton.click();
  await waitForUi(window, 40);

  const toastText = window.document.getElementById('toastViewport').textContent;
  assert.match(toastText, /Clipboard Paste Failed/);
  assert.match(toastText, /Clipboard denied/);
});

test('renderer keeps attachment notice inert and omits obsolete workbench header chrome', async (t) => {
  const { window } = await loadRendererTestApp(t);
  const doc = window.document;
  const input = doc.getElementById('chatInput');
  const sendButton = doc.getElementById('sendButton');
  const attachmentTray = doc.getElementById('attachmentTray');
  const attachmentNotice = doc.getElementById('attachmentNotice');

  dispatchPastedImage(window, input, 'header-check.png');
  await waitForUi(window, 20);

  assert.equal(attachmentTray.classList.contains('hidden'), false);
  assert.equal(attachmentNotice.classList.contains('hidden'), true);
  assert.equal(attachmentNotice.textContent, '');

  input.value = 'Quiet the chat header';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  sendButton.click();
  await waitForUi(window, 40);

  for (const obsoleteId of ['workbenchHeader', 'workbenchSessionTitle', 'workbenchModeLabel', 'workbenchModelLabel']) {
    assert.equal(doc.getElementById(obsoleteId), null, `${obsoleteId} should not render`);
  }
});

test('renderer sidebar uses recent-chat copy for empty and filtered history states', async (t) => {
  const { window, shell } = await loadRendererTestApp(t);
  const doc = window.document;
  const searchInput = doc.getElementById('conversationSearch');
  const conversationGroups = doc.getElementById('conversationGroups');
  const conversationCount = doc.getElementById('conversationCount');

  await waitForUi(window, 30);
  assert.equal(conversationCount.textContent.trim(), '0');
  assert.equal(conversationCount.getAttribute('aria-label'), '0 total chats');
  assert.match(conversationGroups.textContent, /No chats yet\./i);

  await shell.sessions.create({ title: 'Planning Thread', preferences: {} });
  await waitForUi(window, 40);

  searchInput.value = 'missing term';
  searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitForUi(window, 20);

  assert.match(conversationGroups.textContent, /No chat name matches “missing term”/);
  assert.match(conversationGroups.textContent, /Only chat names were searched\./);
});

test('renderer chat buttons support roving focus, native activation, and search escape', async (t) => {
  const { window, shell } = await loadRendererTestApp(t);
  const doc = window.document;
  const searchInput = doc.getElementById('conversationSearch');

  shell.__state.sessions = [
    buildSidebarSession('session-alpha', 'Alpha Plan', '2026-05-08T14:00:00.000Z'),
    buildSidebarSession('session-beta', 'Beta Notes', '2026-05-08T13:00:00.000Z'),
  ];
  await shell.__emitAuthState({ authenticated: true, user: { email: 'dev@example.com' } });
  await waitForUi(window, 40);

  let cards = [...doc.querySelectorAll('.conversation-item')];
  let openButtons = [...doc.querySelectorAll('[data-session-open]')];
  assert.equal(cards.length, 2);
  assert.equal(cards[0].tagName, 'LI');
  assert.equal(cards[0].parentElement.tagName, 'UL');
  assert.equal(openButtons[0].tagName, 'BUTTON', 'Enter and Space use native button activation');
  openButtons[0].focus();
  openButtons[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(doc.activeElement, openButtons[1]);
  openButtons[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  assert.equal(doc.activeElement, openButtons[0]);
  openButtons[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  assert.equal(doc.activeElement, openButtons[1]);

  openButtons[1].click();
  await waitForUi(window, 40);
  assert.equal(window.__rendererState.currentSessionId, 'session-beta');

  searchInput.value = 'Alpha';
  searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitForUi(window, 20);
  assert.equal(doc.querySelectorAll('.conversation-item').length, 1);

  searchInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await waitForUi(window, 20);
  assert.equal(searchInput.value, '');
  cards = [...doc.querySelectorAll('.conversation-item')];
  assert.equal(cards.length, 2);
});

test('renderer regenerate action resends the source prompt and replayable image attachments', async (t) => {
  const { window, shell } = await loadRendererTestApp(t, {
    shell: {
      chat: {
        async startStream(payload, { state }) {
          const sessionId = payload.sessionId || 'session-1';
          if (!state.sessions.find((session) => session.id === sessionId)) {
            state.sessions = [{
              id: sessionId,
              title: 'New Chat',
              conversation_mode: payload.conversationMode || 'chat',
              preferred_model: payload.preferredModel || 'gpt-test',
              reasoning_effort: payload.reasoningEffort || 'default',
              context_preferences: {
                history_scope: payload?.contextPreferences?.historyScope || 'session',
                include_personality: payload?.contextPreferences?.includePersonality !== false,
                include_memory: payload?.contextPreferences?.includeMemory !== false,
              },
              interactive_round_count: 0,
              interactive_sequence_state: 'idle',
              pending_question_batch: null,
              updated_at: new Date().toISOString(),
            }];
          }
          state.messagesBySession.set(sessionId, [
            {
              id: `user_stream-test-${state.chatCalls.length}`,
              role: 'user',
              content: payload.visiblePrompt || payload.prompt,
              attachments: payload.attachments || [],
              status: 'complete',
            },
            {
              id: `assistant_stream-test-${state.chatCalls.length}`,
              role: 'assistant',
              content: '',
              status: 'streaming',
              streamId: `stream-test-${state.chatCalls.length}`,
              finalizedAt: null,
            },
          ]);
          return {
            sessionId,
            streamId: `stream-test-${state.chatCalls.length}`,
          };
        },
      },
    },
  });
  const input = window.document.getElementById('chatInput');
  const sendButton = window.document.getElementById('sendButton');

  const pastedBlob = new window.Blob([Uint8Array.from([137, 80, 78, 71])], { type: 'image/png' });
  pastedBlob.name = 'clipboard.png';
  const pasteEvent = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(pasteEvent, 'clipboardData', {
    value: {
      items: [{
        type: 'image/png',
        getAsFile() {
          return pastedBlob;
        },
      }],
    },
  });

  input.dispatchEvent(pasteEvent);
  await waitForUi(window, 20);

  input.value = 'Describe this screenshot';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  sendButton.click();
  await waitForUi(window, 20);

  shell.__state.messagesBySession.set('session-1', [
    {
      id: 'user_stream-test-1',
      role: 'user',
      content: 'Describe this screenshot',
      attachments: [shell.__state.chatCalls[0].attachments[0]],
      status: 'complete',
    },
    {
      id: 'assistant_stream-test-1',
      role: 'assistant',
      content: 'It looks like a terminal window.',
      status: 'complete',
      streamId: 'stream-test-1',
      finalizedAt: new Date().toISOString(),
    },
  ]);
  await shell.__emitChat({
    type: 'complete',
    sessionId: 'session-1',
    streamId: 'stream-test-1',
    content: 'It looks like a terminal window.',
    interactiveProtocolDrift: false,
    interactiveProtocolDriftPreview: '',
  });
  await waitForUi(window, 20);

  input.value = 'keep my draft';
  const regenerateButton = window.document.querySelector(
    '[data-message-action="regenerate"][data-message-id="assistant_stream-test-1"]'
  );

  assert.ok(regenerateButton);
  regenerateButton.click();
  await waitForUi(window, 20);

  assert.equal(shell.__state.chatCalls.length, 2);
  assert.equal(shell.__state.chatCalls[1].prompt, 'Describe this screenshot');
  assert.equal(shell.__state.chatCalls[1].visiblePrompt, 'Describe this screenshot');
  assert.equal(shell.__state.chatCalls[1].attachments.length, 1);
  assert.equal(shell.__state.chatCalls[1].attachments[0].kind, 'image');
  assert.equal(shell.__state.chatCalls[1].attachments[0].assetPath, 'C:/attachments/image-1.png');
  assert.equal(Object.prototype.hasOwnProperty.call(shell.__state.chatCalls[1].attachments[0], 'bytes'), false);
  assert.equal(input.value, 'keep my draft');
});

test('renderer capture action saves a staged screen attachment and releases it when removed', async (t) => {
  const { window, shell } = await loadRendererTestApp(t);
  const composerAttachShortcut = window.document.getElementById('composerAttachShortcut');
  const captureScreenButton = window.document.getElementById('captureScreenButton');

  composerAttachShortcut.click();
  captureScreenButton.click();
  await waitForUi(window, 30);

  assert.equal(shell.__state.attachmentSaveCalls.length, 1);
  assert.equal(shell.__state.attachmentSaveCalls[0].sourceKind, 'capture');

  const removeButton = window.document.querySelector('[data-attachment-remove]');
  assert.ok(removeButton);
  removeButton.click();
  await waitForUi(window, 20);

  assert.equal(shell.__state.attachmentReleaseCalls.length, 1);
  assert.equal(shell.__state.attachmentReleaseCalls[0][0], 'C:/attachments/image-1.png');
});

test('renderer boot wires the split-view pane layout live and starts at exactly one pane', async (t) => {
  const { window } = await loadRendererTestApp(t);
  ['rendererPaneSessionContext', 'rendererPaneLayoutController', 'rendererChatPaneResizer', 'rendererAppPaneComposition']
    .forEach((name) => assert.equal(typeof window[name], 'object', `${name} global is loaded`));
  const composition = window.rendererAppPaneComposition.getPaneComposition();
  assert.ok(composition, 'app.js publishes the live pane composition');
  assert.equal(composition.getPaneCount(), 1);
  const chatView = window.document.getElementById('chatView');
  assert.equal(chatView.getAttribute('data-pane-count'), '1');
  assert.equal(chatView.querySelectorAll(':scope > .chat-pane').length, 1);
  const divider = window.document.getElementById('chatPaneResizer');
  assert.equal(divider.classList.contains('hidden'), true);
  assert.equal(divider.getAttribute('tabindex'), '-1');
});

test('active-file action renders as a menu item, arms the file and dismisses the attach menu', async (t) => {
  const { window } = await loadRendererTestApp(t, { shell: { features: { state: { featureFlags: { workspace_active_file_context: true } } } } });
  const doc = window.document;
  window.rendererIdeActiveEditorReader = {
    getActivePath: () => 'src/example.js',
    getCursorInfo: () => ({ lineNumber: 1, column: 1 }),
    getValue: () => 'const answer = 42;',
  };
  window.dispatchEvent(new window.CustomEvent('ide:active-file-changed', { detail: { path: 'src/example.js' } }));
  const host = doc.getElementById('composerActiveFileActionHost');
  assert.equal(host.classList.contains('hidden'), false);
  const action = host.querySelector('[data-active-file-arm]');
  assert.equal(action.getAttribute('role'), 'menuitem');
  doc.getElementById('composerAttachShortcut').click();
  // Row 63: the file rows come first (files, screen, active file), then Commands and Skills.
  for (let step = 0; step < 2; step += 1) {
    doc.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  }
  assert.equal(doc.activeElement, action);
  action.click();
  assert.equal(host.querySelector('[data-active-file-arm]').getAttribute('aria-pressed'), 'true');
  assert.equal(doc.getElementById('composerAttachMenu').classList.contains('hidden'), true);
});

// Merged from tests/renderer-shell-modules-resolve.test.js (row 235 W4.6)
(() => {
  // renderer/app.js resolves its dependencies through
  // rendererBootstrapUtils.resolveShellModules(window). It replaced the two
  // silent fallback registries (renderer-fallback-registry.js and
  // renderer-fallback-workspace-registry.js, deleted 2026-09-25): a module that
  // fails to load must now stop the boot with its name, never run on stand-ins.

  const test = require('node:test');
  const assert = require('node:assert/strict');

  const { resolveShellModules } = require('../renderer/shell/renderer-bootstrap-utils');
  const { SCRIPT_ORDER } = require('./helpers/renderer-shell-harness-support');
  const { loadRendererApp } = require('./helpers/renderer-shell-harness');

  test('every shell dependency resolves from a real module that index.html loads', async (t) => {
    assert.equal(SCRIPT_ORDER.some((src) => src.includes('renderer-fallback')), false, 'fallback registries stay deleted');
    const app = await loadRendererApp();
    t.after(() => app.dispose());
    const { window } = app;
    const resolved = resolveShellModules(window);
    const undefinedKeys = Object.keys(resolved).filter((key) => resolved[key] === undefined);
    assert.deepEqual(undefinedKeys, []);
    // Spot-check identity: the shell gets the module's own functions, not copies.
    assert.equal(resolved.normalizeChatMessage, window.chatMessageUtils.normalizeChatMessage);
    assert.equal(resolved.isChatNearBottom, window.chatScrollUtils.isNearBottom);
    assert.equal(resolved.workspaceStateUtils, window.rendererWorkspaceStateUtils);
    assert.equal(resolved.createSlashCommandRegistry, window.rendererSlashCommandRegistryUtils.createSlashCommandRegistry);
    assert.deepEqual({ ...resolved.MESSAGE_STATUS }, { STREAMING: 'streaming', COMPLETE: 'complete', ERROR: 'error' });
    // The interactive constants the fallback registry alone used to supply.
    assert.equal(resolved.MAX_INTERACTIVE_QUESTIONS, 5);
    assert.equal(resolved.MAX_INTERACTIVE_ROUNDS, 3);
    assert.equal(resolved.INTERACTIVE_SEQUENCE_IDLE, 'idle');
    assert.equal(resolved.INTERACTIVE_SEQUENCE_STRUCTURED_ACTIVE, 'structured_active');
    assert.equal(resolved.INTERACTIVE_SEQUENCE_FALLBACK_REQUESTED, 'fallback_requested');
    assert.match(resolved.INTERACTIVE_GUARDRAIL_PROMPT, /^Using the information already collected/);
  });

  test('a missing module fails loudly with the window global it expected', async (t) => {
    const app = await loadRendererApp();
    t.after(() => app.dispose());
    const { window } = app;
    const partial = Object.create(window);
    Object.defineProperty(partial, 'chatbarUtils', { value: undefined });
    assert.throws(() => resolveShellModules(partial), /required module window\.chatbarUtils is not loaded/);
    const noMember = Object.create(window);
    Object.defineProperty(noMember, 'activityDomUtils', { value: { applyActivityAttributes() {} } });
    assert.throws(() => resolveShellModules(noMember), /required member window\.activityDomUtils\.isBusy is missing/);
  });
})();
