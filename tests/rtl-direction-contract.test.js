const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
const textField = require('../renderer/inventory/text-field');
const { buildInlineUserMessageEditorMarkup } = require('../renderer/inventory/inline-text-editor');

const ROOT = path.join(__dirname, '..');

const fragment = (html) => JSDOM.fragment(html);

test('RTL isolation and directional icon contracts are present', () => {
  // foundation.css is linked from index.html ahead of the manifest's block, so it is parsed on its own.
  const foundation = loadCascade({ sheets: ['styles/foundation.css'] });
  const isolated = foundation.rulesMatching((rule) => rule.selectors.some((selector) => /^\[dir="rtl"\] :is\(.+\)$/.test(selector)));
  assert.ok(isolated.some((rule) => ['direction: ltr', 'unicode-bidi: isolate', 'text-align: start'].every((want) => rule.declarations.some(([prop, value]) => `${prop}: ${value}` === want))), 'an RTL isolation rule');
  assertDeclares(foundation, '[dir="rtl"] .icon-mirror-rtl', { transform: 'scaleX(-1)' });
});

// Directional glyphs (a chevron, a skip arrow) point the wrong way under RTL unless they carry the mirror class the
// rule above acts on: render each through its own module and read the class off the markup.
test('directional glyphs rendered by the chat chrome carry the RTL mirror class', () => {
  const { escapeHtml } = require('../shared/string-utils');
  const errorRecovery = require('../renderer/chat/renderer-error-recovery-utils');
  const fileDiffView = require('../renderer/chat/renderer-file-diff-view');
  const reviewFindings = require('../renderer/chat/renderer-review-findings');

  const skip = fragment(errorRecovery.buildActionButton({ id: 'skip', label: 'Skip', icon: 'skip' }, {}));
  assert.ok(skip.querySelector('svg.icon-mirror-rtl'), 'the error card skip arrow mirrors');

  const diff = fragment(fileDiffView.buildFileDiffMarkup({ path: 'src/a.js', diffId: 'diff-1', expandable: true }));
  assert.ok(diff.querySelector('.file-diff-chevron.inv-disclosure-chevron'), 'the file diff chevron is the shared span, which mirrors itself in RTL');

  const parsed = reviewFindings.parseReviewFindings(JSON.stringify({
    kind: 'review_findings', version: 1, scope: 'working tree', summary: '', counts: { high: 1, medium: 0, low: 0 }, dropped: 0, note: '',
    findings: [{ index: 1, severity: 'high', title: 'subtotal skips the first item', body: 'The loop starts at 1.', file: 'src/a.js', line: 7, end_line: 7, excerpt: null }],
  }));
  const block = fragment(reviewFindings.buildReviewFindingsBlockMarkup(parsed, { escapeHtml, toolCallId: 'call-1', sessionId: 'session-1' }));
  assert.ok(block.querySelector('.review-finding-chevron.inv-disclosure-chevron'), 'the review finding chevron is the shared span, which mirrors itself in RTL');
});

test('the static chat textarea carries automatic direction', () => {
  const document = new JSDOM(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')).window.document;
  // Attribute adjacency is not the contract: the textarea carrying dir="auto"
  // is (split view W0-6 added data-chat-node between the two).
  assert.equal(document.getElementById('chatInput').getAttribute('dir'), 'auto');
});

test('inventory text editors use automatic direction except for passwords', () => {
  const dirOf = (html, selector) => fragment(html).querySelector(selector).getAttribute('dir');
  assert.equal(dirOf(textField({ id: 'plain' }), 'input[type="text"]'), 'auto');
  assert.equal(dirOf(textField({ id: 'multiline', multiline: true }), 'textarea'), 'auto');
  assert.equal(dirOf(textField({ id: 'secret', type: 'password' }), 'input[type="password"]'), null);
  assert.equal(dirOf(buildInlineUserMessageEditorMarkup({ messageId: 'message-1' }), 'textarea'), 'auto');
});

// 2026-09-27 gate N4: under Arabic, an English reply rendered right-to-left
// with its period on the wrong side (".nothing at all"). Message bodies carry
// their own direction; the row chrome keeps inheriting the document's RTL.
test('message bodies take their direction from their text while the timeline chrome stays RTL', async (t) => {
  const { loadRendererApp, waitForUi } = require('./helpers/renderer-shell-harness');
  const stream = 'stream_session-rtl';
  const app = await loadRendererApp({
    shell: {
      sessions: [{
        id: 'session-rtl', title: 'RTL chat', session_type: 'chat', conversation_mode: 'chat',
        preferred_model: 'gpt-test', reasoning_effort: 'default', interactive_round_count: 0,
        interactive_sequence_state: 'idle', pending_question_batch: null, updated_at: new Date().toISOString(),
      }],
      workspaceState: { activeSessionId: 'session-rtl', openSessionIds: ['session-rtl'] },
      sessionMessagePayloads: { 'session-rtl': { data: [
        { id: 'user_rtl', role: 'user', content: 'What changed?', status: 'complete' },
        {
          id: 'assistant_rtl', role: 'assistant', content: 'nothing at all.', status: 'complete',
          streamId: stream, finalizedAt: '2026-09-27T10:00:00.000Z',
          reasoning: { source: 'provider', entries: [{ text: 'Checking the diff.' }] },
        },
      ] } },
    },
  });
  t.after(() => app.dispose());
  const { window } = app;
  const doc = window.document;
  doc.documentElement.dir = 'rtl';
  await waitForUi(window, 150);

  const timeline = doc.getElementById('chatTimeline');
  const bubbles = Array.from(timeline.querySelectorAll('.chat-bubble'));
  assert.ok(bubbles.some((bubble) => bubble.textContent.includes('What changed?')), 'precondition: the user bubble rendered');
  assert.ok(bubbles.some((bubble) => bubble.textContent.includes('nothing at all.')), 'precondition: the reply rendered');
  for (const bubble of bubbles) assert.equal(bubble.getAttribute('dir'), 'auto', `${bubble.className} takes its text's direction`);
  for (const chrome of timeline.querySelectorAll('.chat-entry, .chat-row')) {
    assert.equal(chrome.hasAttribute('dir'), false, `${chrome.className} inherits the document direction`);
  }
  const reasoningBodies = Array.from(timeline.querySelectorAll('.reasoning-row-panel-body'));
  assert.equal(reasoningBodies.length, 1, 'precondition: the reasoning body rendered');
  assert.equal(reasoningBodies[0].getAttribute('dir'), 'auto', 'model reasoning takes the direction of its text');
  assert.equal(doc.documentElement.dir, 'rtl');
});
