const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeChatMessages } = require('../renderer/chat/chat-message-utils');
const { projectTurnTree } = require('../renderer/chat/renderer-turn-tree-projector');

// Open WebUI 0.13.4 review (2026-12-07): a looping saved history froze their tab. Duplicate
// message ids can give a two-step parent loop; branch resolution must stop, not spin.
test('projectTurnTree (persisted) resolves a branch through a two-step parent loop without hanging', () => {
  const threadTree = { nodeById: new Map([
    ['user_stream_loop', { id: 'user_stream_loop', parentId: 'assistant_stream_loop' }],
    ['assistant_stream_loop', { id: 'assistant_stream_loop', parentId: 'user_stream_loop' }],
  ]) };
  const result = projectTurnTree({
    messages: normalizeChatMessages([
      { id: 'user_stream_loop', role: 'user', content: 'go', parent_stream_id: 'stream_loop' },
      { id: 'assistant_stream_loop', role: 'assistant', content: 'done', parent_stream_id: 'stream_loop' },
    ]),
    threadTree,
    turn_event_log_version: 2,
    turn_events: [
      { event_id: 'stream_loop:user_prompt:0', event_seq: 0, turn_id: 'stream_loop', kind: 'user_prompt',
        primary_message_id: 'user_stream_loop', source_message_ids: ['user_stream_loop'], payload: { content: 'go', attachments: [] } },
      { event_id: 'stream_loop:assistant_text_segment:0', event_seq: 1, turn_id: 'stream_loop', kind: 'assistant_text_segment',
        primary_message_id: 'assistant_stream_loop', source_message_ids: ['assistant_stream_loop'], payload: { text: 'done', segment_group_index: 0 } },
    ],
  });
  assert.equal(result.turns.length, 1);
  assert.ok(['user_stream_loop', 'assistant_stream_loop'].includes(result.turns[0].branch_id));
});
