'use strict';

// new-test-file: tail-first cold reopen (row 236 W2.1) spans render-effects, the pipeline virtualizer and its entry store; no test file covers that seam.
//
// The real render-effects full render, the real pipeline virtualizer and entry store, in jsdom with a fake
// IntersectionObserver. Articles come from a small builder shaped like buildMessageShellArticle's markup
// (opening tag with the prediction's min-height, rows with row and tool-call ids), one per message.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createRenderEffectsPipeline } = require('../renderer/chat/renderer-render-pipeline-render-effects');
const { createPipelineVirtualizer } = require('../renderer/chat/renderer-render-pipeline-virtualizer');
const timelineVirtualizerUtils = require('../renderer/chat/renderer-chat-timeline-virtualizer');
const { TAIL_ARTICLE_COUNT } = require('../renderer/chat/renderer-render-pipeline-tail-first-reopen');
const searchHighlight = require('../renderer/chat/renderer-chat-search-highlight');
const { buildFeatureFlags, FEATURE_OVERRIDE_KEYS } = require('../services/feature-flags');
const { escapeHtml } = require('../shared/string-utils');
const { buildEnvironment } = require('./helpers/renderer-chat-timeline-virtualizer-helpers');

const SESSION_ID = 'session-long';

function buildConversation(turnCount, options = {}) {
  const messages = [];
  const turnIdByMessageId = new Map();
  const rowsByTurnId = new Map();
  const turnById = new Map();
  const messageById = new Map();
  for (let turn = 0; turn < turnCount; turn += 1) {
    const turnId = `turn-${turn}`;
    const user = { id: `user-${turn}`, role: 'user', content: `Question ${turn} about <b>module</b> ${turn}`, turn_id: turnId };
    const assistant = {
      id: `assistant-${turn}`, role: 'assistant', status: 'complete', turn_id: turnId,
      content: `Answer ${turn}: the needle-${turn} lives in module ${turn}.`,
    };
    for (const message of [user, assistant]) {
      messages.push(message);
      messageById.set(message.id, message);
      turnIdByMessageId.set(message.id, turnId);
    }
    const pinned = (options.pinnedTurns || []).includes(turn);
    rowsByTurnId.set(turnId, [
      { kind: 'assistant_text', primary_message_id: assistant.id, payload: { state: 'complete' } },
      ...(pinned ? [{ kind: 'approval_gap', primary_message_id: assistant.id, payload: { state: 'pending' } }] : []),
    ]);
    turnById.set(turnId, { turn_id: turnId, source_message_ids: [assistant.id] });
  }
  const projectionContext = {
    available: true, turnIdByMessageId, rowsByTurnId, turnById, messageById,
    activeTurnId: '', liveTurnId: '', activeTurnRootMessageId: '',
  };
  return { messages, projectionContext };
}

function buildArticleMarkup(message) {
  const role = message.role;
  const toolRow = role === 'assistant'
    ? `<div class="chat-row" data-row-id="turn:${message.turn_id}:row:tool" data-tool-call-id="call-${message.turn_id}">ran a probe</div>`
    : '';
  return `
        <article
          class="chat-entry message-shell ${role}"
          data-message-id="${escapeHtml(message.id)}"
          data-message-role="${role}"
          data-message-status="complete"
          data-finalized-at=""
          tabindex="-1"
          aria-label="${role === 'user' ? 'Your message' : 'Message from Jenny'}"
          data-turn-id="${escapeHtml(message.turn_id)}"
          data-predicted-height="120"
          style="min-height: 120px"
        >
          <div class="chat-message-content"><div class="chat-row" data-row-id="turn:${message.turn_id}:row:${role}"><p>${escapeHtml(message.content)}</p></div>${toolRow}</div>
        </article>
      `;
}

function mountChat(t, turnCount, options = {}) {
  const env = buildEnvironment();
  const dom = new JSDOM('<!doctype html><body><div id="chatThreadScroll"><div id="chatTimeline"></div></div></body>');
  const frames = [];
  const saved = {
    window: globalThis.window, document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame,
    queueView: globalThis.rendererRuntimeQueueView,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  globalThis.cancelAnimationFrame = () => {};
  const queueResyncs = [];
  globalThis.rendererRuntimeQueueView = { resyncQueuedBubbles: (timeline) => { queueResyncs.push(timeline); } };
  const doc = dom.window.document;
  const chatTimeline = doc.getElementById('chatTimeline');
  const { messages, projectionContext } = buildConversation(turnCount, options);
  const state = {
    currentSessionId: SESSION_ID,
    ui: {},
    features: { featureFlags: { chat_tail_first_reopen: options.flag !== false } },
  };
  let effects = null;
  const { virtualizer, virtualizerFacade } = createPipelineVirtualizer({
    state,
    timelineVirtualizerUtils,
    chatTimeline,
    chatThreadScroll: doc.getElementById('chatThreadScroll'),
    uiRuntime: {},
    scrollCoordinator: null,
    appendClientLog() {},
    renderMessages() {},
    getVisibleSessionMessages: () => messages,
    getPaneSessionId: () => SESSION_ID,
    getRenderEffectsPipeline: () => effects,
  });
  const built = [];
  effects = createRenderEffectsPipeline({
    state,
    dom: { chatTimeline },
    runtime: { uiRuntime: {} },
    callbacks: {
      buildMessageArticleMarkup: (message) => { built.push(message.id); return buildArticleMarkup(message); },
      renderThreadTree: (tree, sessionId, forcedOpenIds, buildArticle) => tree.roots.map((node) => buildArticle(node.message)).join(''),
      virtualizerFacade,
    },
  });
  t.after(() => {
    effects.dispose();
    virtualizer.dispose();
    env.restore();
    Object.assign(globalThis, {
      window: saved.window, document: saved.document,
      requestAnimationFrame: saved.requestAnimationFrame, cancelAnimationFrame: saved.cancelAnimationFrame,
      rendererRuntimeQueueView: saved.queueView,
    });
    dom.window.close();
  });
  const threadTree = { roots: messages.map((message) => ({ id: message.id, message })), nodeById: new Map() };
  function render() {
    effects.performFullMessageRender(messages, threadTree, messages[messages.length - 1].id, messages[messages.length - 1].id,
      '', null, 'signature', null, new Set(), projectionContext, new Map(), null);
    while (frames.length) frames.shift()();
  }
  render();
  const article = (id) => chatTimeline.querySelector(`.chat-entry[data-message-id="${id}"]`);
  const shells = () => Array.from(chatTimeline.querySelectorAll('.chat-entry[data-virtualized="true"]'));
  const mounted = () => Array.from(chatTimeline.querySelectorAll('.chat-entry:not([data-virtualized])'));
  return { env, doc, chatTimeline, messages, virtualizer, effects, built, queueResyncs, render, article, shells, mounted };
}

test('a 120-turn reopen mounts the newest articles and the older ones as indexed shells', (t) => {
  const chat = mountChat(t, 120);
  const total = 240;

  assert.equal(chat.mounted().length, TAIL_ARTICLE_COUNT, 'the tail window is mounted');
  assert.equal(chat.shells().length, total - TAIL_ARTICLE_COUNT, 'every older settled article is a shell');
  assert.equal(chat.mounted()[0].getAttribute('data-message-id'), chat.messages[total - TAIL_ARTICLE_COUNT].id);
  const shell = chat.article('assistant-3');
  assert.equal(chat.virtualizer._internals.isVirtualized(shell), true, 'the entry store adopted the shell');
  assert.equal(chat.virtualizer._internals.getRetentionMode(shell), 'rebuild');
  assert.equal(shell.style.minHeight, '120px', 'the shell holds the predicted height');
  assert.equal(shell.getAttribute('aria-label'), 'Message from Jenny');
  assert.equal(shell.children.length, 1);
  assert.match(shell.querySelector('[data-virtualized-summary]').textContent, /^Assistant message: Answer 3: the needle-3/);
  assert.match(chat.article('user-3').innerHTML, /Question 3 about &lt;b&gt;module&lt;\/b&gt; 3/, 'the summary is raw text, escaped');
  assert.equal(chat.article('user-3').querySelector('b'), null);
  assert.deepEqual(chat.virtualizer._internals.getVirtualIndexSizes(), { rows: 208 + 104, tools: 104 },
    'row and tool-call ids of every shell are indexed');
  assert.equal(chat.virtualizer._internals.getStrategy(), timelineVirtualizerUtils.STRATEGY_DOM_WINDOW);
});

test('a 1,000-turn reopen keeps the same tail window', (t) => {
  const chat = mountChat(t, 1000);

  assert.equal(chat.mounted().length, TAIL_ARTICLE_COUNT);
  assert.equal(chat.shells().length, 2000 - TAIL_ARTICLE_COUNT);
  assert.equal(chat.virtualizer._internals.getBudgetStats().articles, 2000);
});

test('a turn holding a pending approval far from the tail is mounted in full', (t) => {
  const chat = mountChat(t, 120, { pinnedTurns: [5] });

  for (const id of ['user-5', 'assistant-5']) {
    assert.equal(chat.article(id).hasAttribute('data-virtualized'), false, `${id} is never a shell`);
    assert.match(chat.article(id).textContent, /5/);
  }
  assert.equal(chat.shells().length, 240 - TAIL_ARTICLE_COUNT - 2);
});

test('find-in-chat matches text inside a shell and materializes it', (t) => {
  const chat = mountChat(t, 120);
  assert.equal(chat.article('assistant-7').hasAttribute('data-virtualized'), true);

  const documents = searchHighlight.buildCanonicalSearchDocuments(chat.messages, { turnEvents: [] });
  const [match] = searchHighlight.findDocumentMatches(documents, 'needle-7 ');
  assert.equal(match.messageId, 'assistant-7');
  // renderer-chat-search-overlay.js bindMountedCurrent: mount the match's article, then bind it.
  assert.equal(chat.virtualizer.ensureMountedForMessageId(match.messageId), true);
  const entry = chat.article('assistant-7');
  assert.equal(entry.hasAttribute('data-virtualized'), false);
  assert.match(entry.textContent, /the needle-7 lives in module 7/);
  assert.equal(chat.virtualizer.ensureMountedForToolCallId('call-turn-9'), true, 'a citation by tool call reaches a shell too');
  assert.equal(chat.article('assistant-9').hasAttribute('data-virtualized'), false);
});

test('scrolling to a shell rebuilds the markup the full mount writes', (t) => {
  const full = mountChat(t, 120, { flag: false });
  const chat = mountChat(t, 120);
  const sampled = ['user-0', 'assistant-40', 'assistant-90'];

  for (const id of sampled) {
    assert.equal(chat.article(id).getAttribute('data-virtualized'), 'true');
    chat.env.observers[0]._fire([{ target: chat.article(id), isIntersecting: true }]);
    assert.equal(chat.article(id).hasAttribute('data-virtualized'), false, `${id} materialized on scroll`);
    assert.equal(chat.article(id).innerHTML, full.article(id).innerHTML, `${id} matches the full mount`);
    assert.equal(chat.article(id).style.minHeight, '', 'the prediction gives way to the content');
    assert.equal(chat.article(id).getAttribute('tabindex'), '-1');
  }
});

test('a materialized shell re-applies queued sends like any remount', (t) => {
  const chat = mountChat(t, 120);
  chat.queueResyncs.length = 0;

  chat.virtualizer.ensureMountedForMessageId('assistant-12');

  assert.deepEqual(chat.queueResyncs, [chat.chatTimeline], 'resyncQueuedBubbles runs after the rebuild');
});

test('only a cold reopen mounts tail first; a later full render of the same chat mounts every article', (t) => {
  const chat = mountChat(t, 120);
  chat.render();

  assert.equal(chat.shells().length, 0);
  assert.equal(chat.mounted().length, 240);
});

test('JENNY_ENABLE_CHAT_TAIL_FIRST_REOPEN=0 restores the full mount', (t) => {
  const chat = mountChat(t, 120, { flag: false });

  assert.equal(chat.shells().length, 0);
  assert.equal(chat.mounted().length, 240);
  assert.equal(chat.virtualizer._internals.getBudgetStats().articles, 240);

  assert.equal(buildFeatureFlags({}).chat_tail_first_reopen, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_CHAT_TAIL_FIRST_REOPEN: '0' }).chat_tail_first_reopen, false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('chat_tail_first_reopen'), false);
});

test('a chat at the virtualizer threshold mounts in full', (t) => {
  const chat = mountChat(t, 40);

  assert.equal(chat.shells().length, 0);
  assert.equal(chat.mounted().length, 80);
});

test('reopening a chat whose timeline was emptied since its last full render mounts tail first', (t) => {
  const chat = mountChat(t, 120);
  assert.equal(chat.shells().length, 240 - TAIL_ARTICLE_COUNT);

  // The empty-transcript path (an empty chat opened in between) clears the timeline without a full render.
  chat.chatTimeline.innerHTML = '';
  chat.render();

  assert.equal(chat.mounted().length, TAIL_ARTICLE_COUNT, 'the tail window is mounted again');
  assert.equal(chat.shells().length, 240 - TAIL_ARTICLE_COUNT, 'the older articles are shells again');
});

test('direct deferred shell building skips full markup for older settled articles while keeping pinned turns and tail full', (t) => {
  const { createTailFirstPass } = require('../renderer/chat/renderer-render-pipeline-tail-first-reopen');
  const { messages, projectionContext } = buildConversation(60, { pinnedTurns: [5] });
  const threadTree = { roots: messages.map((message) => ({ id: message.id, message })), nodeById: new Map() };
  const pass = createTailFirstPass({ projectionContext, threadTree });
  const fullBuilt = [];
  const shellBuilt = [];
  const wrapped = pass.wrap((message, renderOptions) => {
    if (renderOptions?.tailFirstShell) {
      shellBuilt.push(message.id);
      const placeholder = renderOptions.tailFirstShell.buildPlaceholder(message.role, 'complete', message.content);
      renderOptions.tailFirstShell.shell = {
        rowIds: [`turn:${message.turn_id}:row:${message.role}`],
        toolCallIds: message.role === 'assistant' ? [`call-${message.turn_id}`] : [],
        semanticPreview: placeholder.semanticPreview,
      };
      return `<article class="chat-entry ${message.role}" data-message-id="${escapeHtml(message.id)}" data-predicted-height="120" style="min-height: 120px" data-virtualized="true">${placeholder.innerHtml}</article>`;
    }
    fullBuilt.push(message.id);
    return buildArticleMarkup(message);
  });
  const html = threadTree.roots.map((node) => wrapped(node.message)).join('');
  const result = pass.finish(html);

  // 120 articles total: 32 tail + 2 pinned (user-5, assistant-5) built in full; 86 built directly as shells.
  assert.equal(fullBuilt.length, TAIL_ARTICLE_COUNT + 2);
  assert.ok(fullBuilt.includes('user-5') && fullBuilt.includes('assistant-5'), 'pinned turn built in full');
  assert.equal(shellBuilt.length, 120 - TAIL_ARTICLE_COUNT - 2);
  assert.equal(result.shells.size, shellBuilt.length);
  assert.deepEqual(result.shells.get('assistant-3').toolCallIds, ['call-turn-3']);
});
