'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { budgetAttachmentEntries } = require('../services/attachment-service');
const { buildPromptWithAttachments, buildPreparedMessages } = require('../services/backend/chat-stream-reasoning');

test('budgetAttachmentEntries reports exact source-char ranges excluding the truncation marker and supports startChar continuations', () => {
  const source = '0123456789'.repeat(20); // 200 chars
  const first = budgetAttachmentEntries(
    [{ kind: 'text', displayName: 'long.txt', promptName: 'long.txt', text: source, truncatedFromChars: source.length }],
    { totalCharLimit: 80 }
  );
  assert.equal(first.accepted.length, 1);
  assert.equal(first.skipped.length, 0);
  const entry = first.accepted[0];
  // 80 limit minus 15-char "\n...[truncated]" marker = 65 source chars delivered.
  assert.equal(entry.deliveredChars, 65);
  assert.deepEqual(entry.deliveredRange, { startChar: 0, endChar: 65 });
  assert.equal(entry.omittedChars, 135);
  assert.equal(entry.hasRemaining, true);
  assert.equal(entry.deliveredChars + entry.omittedChars, source.length);

  // Follow-up chunk from endChar delivers the remainder cleanly.
  const second = budgetAttachmentEntries(
    [{ kind: 'text', displayName: 'long.txt', promptName: 'long.txt', text: source, startChar: entry.deliveredRange.endChar, truncatedFromChars: source.length }],
    { totalCharLimit: 200 }
  );
  assert.equal(second.accepted.length, 1);
  assert.deepEqual(second.accepted[0].deliveredRange, { startChar: 65, endChar: 200 });
  assert.equal(second.accepted[0].deliveredChars, 135);
  assert.equal(second.accepted[0].omittedChars, 0);
  assert.equal(second.accepted[0].hasRemaining, false);

  // Low context window token budgeting truncates first file and skips second with honest prompt notice.
  const lowCtxPrompt = buildPromptWithAttachments(
    'Summarize these files',
    [
      { kind: 'text', displayName: 'a.txt', promptName: 'a.txt', text: 'A'.repeat(2000), truncatedFromChars: 2000 },
      { kind: 'text', displayName: 'b.txt', promptName: 'b.txt', text: 'B'.repeat(2000), truncatedFromChars: 2000 },
    ],
    { contextWindowTokens: 4096, historyTokens: 1800, instructionsTokens: 200, replyReserveTokens: 2048 }
  );
  // Available tokens = 4096 - 1800 - 200 - 2048 = 48 -> 168 chars.
  assert.match(lowCtxPrompt, /\[Delivered chars 0\.\.153 of 2000; 1847 chars omitted\]/);
  assert.match(lowCtxPrompt, /\[Omitted: 0 of 2000 chars delivered/);

  // buildPreparedMessages automatically factors history tokens into attachmentBudget.
  const history = [{ role: 'user', content: 'H'.repeat(8000) }];
  const prepared = buildPreparedMessages(history, 'Read attached', {
    attachments: [{ kind: 'text', displayName: 'c.txt', promptName: 'c.txt', text: 'C'.repeat(3000), truncatedFromChars: 3000 }],
    attachmentBudget: { contextWindowTokens: 4200, instructionsTokens: 100 },
  });
  const userTurn = prepared[prepared.length - 1].content;
  assert.match(userTurn, /\[Delivered chars 0\.\./);
});
