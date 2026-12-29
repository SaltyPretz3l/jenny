'use strict';

// Chat tool rows, folded step headings, shell routing, and approval facts
// for Offline Wikipedia (row 288, D3 A).

const test = require('node:test');
const assert = require('node:assert/strict');

const toolCallUtils = require('../renderer/chat/tool-call-utils');
const toolShellUtils = require('../renderer/chat/renderer-tool-shell-utils');
const { createStreamToolHandlers } = require('../renderer/chat/renderer-stream-handler-tools');

test('wiki_search and wiki_read display name, book icon, and single-row summaries (D3 A)', () => {
  assert.equal(toolCallUtils.getToolDisplayName('wiki_search'), 'Wikipedia');
  assert.equal(toolCallUtils.getToolDisplayName('wiki_read'), 'Wikipedia');

  const searchIcon = toolCallUtils.getToolIcon('wiki_search');
  const readIcon = toolCallUtils.getToolIcon('wiki_read');
  const fallbackIcon = toolCallUtils.getToolIcon('unknown_tool_xyz');
  assert.equal(searchIcon, readIcon);
  assert.notEqual(searchIcon, fallbackIcon);

  assert.equal(
    toolCallUtils.formatToolCallSummary('wiki_search', { query: 'South Georgia capital' }),
    'Search Wikipedia for South Georgia capital',
  );
  assert.equal(toolCallUtils.formatToolCallSummary('wiki_search', {}), 'Search Wikipedia');

  assert.equal(
    toolCallUtils.formatToolCallSummary('wiki_read', { article: 'South Georgia', section: 'History' }),
    'Read South Georgia · History',
  );
  assert.equal(
    toolCallUtils.formatToolCallSummary('wiki_read', { article: 'South Georgia' }),
    'Read South Georgia',
  );
  assert.equal(toolCallUtils.formatToolCallSummary('wiki_read', {}), 'Read Wikipedia article');
});

test('multi-step Wikipedia turns fold into plain Web-parallel steps heading (D3 A)', () => {
  assert.equal(toolCallUtils.toolRunVerb('wiki_search'), 'wiki_search');
  assert.equal(toolCallUtils.toolRunVerb('wiki_read'), 'wiki_read');

  const summary = toolCallUtils.summarizeToolRun([
    { tool: 'wiki_search', status: 'completed', durationMs: 60 },
    { tool: 'wiki_search', status: 'completed', durationMs: 55 },
    { tool: 'wiki_read', status: 'completed', durationMs: 40 },
  ]);
  assert.equal(summary.sentence, 'Searched Wikipedia 2 times, read a Wikipedia article');

  const pluralReads = toolCallUtils.summarizeToolRun([
    { tool: 'wiki_search', status: 'completed', durationMs: 30 },
    { tool: 'wiki_read', status: 'completed', durationMs: 25 },
    { tool: 'wiki_read', status: 'completed', durationMs: 25 },
  ]);
  assert.equal(pluralReads.sentence, 'Searched Wikipedia, read 2 Wikipedia articles');
});

test('wiki_search and wiki_read have specialized tool shell routing, approval facts, and structural results', async () => {
  assert.equal(toolShellUtils.hasSpecializedToolShell('wiki_search'), true);
  assert.equal(toolShellUtils.hasSpecializedToolShell('wiki_read'), true);

  const searchFacts = toolCallUtils.getApprovalFacts('wiki_search', { query: 'Tungsten' });
  assert.deepEqual(searchFacts, [{ kind: 'read', label: 'Searches offline Wikipedia' }]);
  assert.equal(toolCallUtils.getApprovalCommandPreview('wiki_search', { query: 'Tungsten' }), 'Tungsten');

  const readFacts = toolCallUtils.getApprovalFacts('wiki_read', { article: 'Tungsten', section: 'History' });
  assert.deepEqual(readFacts, [{ kind: 'read', label: 'Reads offline Wikipedia article Tungsten' }]);
  assert.equal(toolCallUtils.getApprovalCommandPreview('wiki_read', { article: 'Tungsten', section: 'History' }), 'Tungsten · History');

  // Verify wiki_search and wiki_read trigger structural render (allowLivePatch: false) on tool_result
  const queued = [];
  const handlers = createStreamToolHandlers({
    state: {
      pendingStreams: new Map(),
      toolCallsByStream: new Map(),
      pendingToolApprovals: new Map(),
    },
    streamSegmentState: new Map(),
    getSessionMessages: () => [],
    setSessionMessages: () => {},
    scheduleLiveToolPatch: () => {
      queued.push('livePatch');
      return true;
    },
    queueSessionRender: (_sid, flags) => queued.push(flags),
  });
  await handlers.handleToolResult({
    sessionId: 's1',
    streamId: 'st1',
    callId: 'c1',
    toolName: 'wiki_search',
    content: '{"results":[]}',
    summary: 'Search Wikipedia',
    isError: false,
  });
  await handlers.handleToolResult({
    sessionId: 's1',
    streamId: 'st1',
    callId: 'c2',
    toolName: 'wiki_read',
    content: '{"text":"lead"}',
    summary: 'Read article',
    isError: false,
  });
  assert.equal(queued.includes('livePatch'), false, 'wiki_search and wiki_read force structural re-render for citation chips');
});
