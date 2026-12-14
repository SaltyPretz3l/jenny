'use strict';

// new-test-file: renderer-render-pipeline-streaming-article.js had no test file of its own.
// The whole-article rewrite of the live turn (a structural change mid-stream):
// a predicted min-height it leaves must have a cleanup that runs, and the
// rewrite builds the turn's row list once.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createStreamingArticlePatcher } = require('../renderer/chat/renderer-render-pipeline-streaming-article');

function createPatcher({ articleOptions = [], effects = [], finds = { count: 0 }, morphs = [] } = {}) {
  const dom = new JSDOM('<!doctype html><div id="timeline"><article class="chat-entry" data-message-id="m1" data-predicted-height="900" style="min-height: 900px">old</article></div>');
  const document = dom.window.document;
  const chatTimeline = document.getElementById('timeline');
  const patcher = createStreamingArticlePatcher({
    chatTimeline,
    uiRuntime: {},
    streamClientMetrics: { noteRowListMorph(_sessionId, morph) { morphs.push(morph.reason); } },
    getPaneSessionId: () => 's1',
    noteStreamRender() {},
    resolveVisibleTurnArticleTarget: () => chatTimeline.querySelector('[data-message-id="m1"]'),
    resolveTurnArticleMessageId: (id) => id,
    buildMessageArticleMarkup(message, _messages, _latest, _reply, _reason, _regen, _context, options) {
      articleOptions.push(options || {});
      const reserve = options?.skipHeightPrediction === true ? '' : ' data-predicted-height="900" style="min-height: 900px"';
      return `<article class="chat-entry" data-message-id="${message.id}"${reserve}>new</article>`;
    },
    buildMessageInnerMarkup: () => ({ innerHtml: '', pending: false, status: 'streaming', finalizedAt: '' }),
    buildMessageArticleInnerHtml: (_message, innerHtml) => innerHtml,
    replayStreamRevealHandoff() {},
    stampStreamingArticleMarkerNode() {},
    runPostTimelineRenderEffects(_messages, options) { effects.push(options); },
  });
  const messages = [{ id: 'm0', role: 'user' }, { id: 'm1', role: 'assistant', status: 'streaming' }];
  messages.find = function countedFind(...args) { finds.count += 1; return Array.prototype.find.apply(this, args); };
  const ctx = {
    messages,
    latestAssistantMessageId: 'm1',
    latestReplyAssistantMessageId: 'm1',
    followUpDisabledReason: '',
    latestRegenerateRequest: null,
    projectionContext: { messageById: new Map(messages.map((message) => [message.id, message])) },
    noteStructuralRewrite() {},
    recordStreamingArticleRebuild() {},
  };
  return { patcher, ctx, chatTimeline, streaming: messages[1] };
}

test('a scrolled-away reader’s live-article rewrite leaves no min-height without a cleanup', () => {
  const articleOptions = [];
  const effects = [];
  const { patcher, ctx, chatTimeline, streaming } = createPatcher({ articleOptions, effects });

  assert.equal(patcher.patchStreamingArticle(ctx, streaming), true);
  const article = chatTimeline.querySelector('[data-message-id="m1"]');
  assert.equal(article.textContent, 'new');
  assert.equal(articleOptions.length, 1);
  assert.equal(articleOptions[0].skipHeightPrediction, true, 'the rewrite does not build a second row list for a prediction');
  assert.equal(article.style.minHeight, '', 'the rewritten live article carries no reservation');
  assert.equal(effects.length, 1);
  assert.equal(effects[0].cleanupPredictedHeights, true, 'the post-render effects clean up predicted heights');
});

test('the live-article rewrite looks its article message up by id, not by a list scan', () => {
  const finds = { count: 0 };
  const { patcher, ctx, streaming } = createPatcher({ finds });
  assert.equal(patcher.patchStreamingArticle(ctx, streaming), true);
  assert.equal(finds.count, 0);
});

// The stream-reveal row-list fallback (renderer-render-pipeline-stream-reveal-callbacks.js,
// no test file of its own) resolves its article message the same way.
test('the row-list fallback looks its article message up by id, not by a list scan', () => {
  const { createStreamRevealPatchCallbacks } = require('../renderer/chat/renderer-render-pipeline-stream-reveal-callbacks');
  const dom = new JSDOM('<!doctype html><div id="timeline"></div>');
  const messages = [{ id: 'm0', role: 'user' }, { id: 'm1', role: 'assistant', status: 'streaming' }];
  let finds = 0;
  messages.find = function countedFind(...args) { finds += 1; return Array.prototype.find.apply(this, args); };
  const built = [];
  const callbacks = createStreamRevealPatchCallbacks({
    chatTimeline: dom.window.document.getElementById('timeline'),
    messages,
    derived: { streamingMessage: messages[1] },
    projectionContext: { messageById: new Map(messages.map((message) => [message.id, message])) },
    latestReplyAssistantMessageId: 'm1',
    resolveVisibleTurnArticleTarget: () => null,
    resolveTurnArticleMessageId: (id) => id,
    buildMessageArticleMarkup(message) {
      built.push(message.id);
      return '<article><div data-turn-row-list="true"><div class="chat-row">row</div></div></article>';
    },
  });
  assert.equal(callbacks.buildTurnRowListMarkup(), '<div class="chat-row">row</div>');
  assert.deepEqual(built, ['m1']);
  assert.equal(finds, 0);
});

// cost-growth 4: the whole-article rewrite taken when the surgical patch is
// blocked names the block (describePatchBlock) instead of an anonymous patch.
test('the live-article rewrite charges the patch block that sent it there', () => {
  const morphs = [];
  const { patcher, ctx, streaming } = createPatcher({ morphs });
  assert.equal(patcher.patchStreamingArticle({ ...ctx, rewriteReason: 'signature_mismatch' }, streaming), true);
  assert.deepEqual(morphs, ['article_rewrite:signature_mismatch']);
});

// Row 239 F1: a live article that hosts the turn's row list. The build fills the
// row segments (as buildTurnRowListMarkup does), so the rewrite can leave the
// rows unparsed: only the shell around the list is parsed, by the morph.
function createRowListPatcher({ rows = ['r1', 'r2', 'r3'], stub = false, outcomes = [] } = {}) {
  const rowMarkup = (id) => `<div class="chat-row" data-row-id="${id}">${id}</div>`;
  const dom = new JSDOM(`<!doctype html><div id="timeline"><article class="chat-entry" data-message-id="m1"><div data-turn-row-list="true">${rowMarkup('r1')}</div></article></div>`);
  const document = dom.window.document;
  const chatTimeline = document.getElementById('timeline');
  const parses = [];
  const innerHtml = Object.getOwnPropertyDescriptor(dom.window.Element.prototype, 'innerHTML');
  Object.defineProperty(dom.window.Element.prototype, 'innerHTML', {
    configurable: true,
    get() { return innerHtml.get.call(this); },
    set(value) {
      if (this.localName === 'template') parses.push(String(value));
      innerHtml.set.call(this, value);
    },
  });
  const patcher = createStreamingArticlePatcher({
    chatTimeline,
    uiRuntime: {},
    streamClientMetrics: { noteRowListMorph() {} },
    getPaneSessionId: () => 's1',
    noteStreamRender() {},
    resolveVisibleTurnArticleTarget: () => chatTimeline.querySelector('[data-message-id="m1"]'),
    resolveTurnArticleMessageId: (id) => id,
    buildMessageArticleMarkup(message, _messages, _latest, _reply, _reason, _regen, _context, options) {
      if (stub) {
        return `<article class="chat-entry" data-message-id="${message.id}"><div class="chat-body">stub</div></article>`;
      }
      rows.forEach((id) => options.rowListSegmentSink.push({ kind: 'row', id, markup: rowMarkup(id) }));
      return `<article class="chat-entry" data-message-id="${message.id}"><div data-turn-row-list="true">${rows.map(rowMarkup).join('')}</div></article>`;
    },
    buildMessageInnerMarkup: () => ({ innerHtml: '', pending: false, status: 'streaming', finalizedAt: '' }),
    buildMessageArticleInnerHtml: (_message, html) => html,
    replayStreamRevealHandoff() {},
    stampStreamingArticleMarkerNode() {},
    runPostTimelineRenderEffects() {},
  });
  const messages = [{ id: 'm0', role: 'user' }, { id: 'm1', role: 'assistant', status: 'streaming' }];
  const ctx = {
    messages,
    latestAssistantMessageId: 'm1',
    latestReplyAssistantMessageId: 'm1',
    followUpDisabledReason: '',
    latestRegenerateRequest: null,
    projectionContext: { messageById: new Map(messages.map((message) => [message.id, message])) },
    noteStructuralRewrite() {},
    recordStreamingArticleRebuild(record) { outcomes.push(record.outcome); },
  };
  return { patcher, ctx, chatTimeline, streaming: messages[1], parses };
}

test('a row-list rewrite never parses the rows: only the shell around the list', () => {
  const outcomes = [];
  const { patcher, ctx, chatTimeline, streaming, parses } = createRowListPatcher({ outcomes });
  assert.equal(patcher.patchStreamingArticle(ctx, streaming), true);
  const ids = [...chatTimeline.querySelectorAll('[data-turn-row-list] > [data-row-id]')].map((row) => row.getAttribute('data-row-id'));
  assert.deepEqual(ids, ['r1', 'r2', 'r3'], 'the new rows are in the live article');
  assert.deepEqual(outcomes, ['morph_applied']);
  assert.ok(parses.length > 0, 'the shell is still parsed');
  assert.equal(parses.some((markup) => markup.includes('data-row-id="r1"') && markup.includes('data-row-id="r3"')), false,
    'no parse carries the whole row list');
});

test('a rewrite that would collapse the hosted row list is still refused (HB-006)', () => {
  const outcomes = [];
  const { patcher, ctx, chatTimeline, streaming } = createRowListPatcher({ stub: true, outcomes });
  assert.equal(patcher.patchStreamingArticle(ctx, streaming), false);
  assert.deepEqual(outcomes, ['refused_row_list_collapse']);
  assert.equal(chatTimeline.querySelectorAll('[data-row-id]').length, 1, 'the hosted rows are untouched');
});
