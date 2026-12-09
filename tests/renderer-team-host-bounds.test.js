'use strict';
// new-test-file: row 223 L57. One place that fails when a bound the renderer copies from the team host drifts from the host's
// own constant. No existing test file spans both sides; each module's own tests only use its copy.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { LIMITS } = require('../server/team/collab-contract');
const { RULE_TOOL_NAMES } = require('../server/team/project-rules-match');
const chatSchema = require('../services/host/team-chat-schema');

const data = require('../renderer/team/renderer-team-project-data');
const brain = require('../renderer/team/renderer-team-project-brain');
const review = require('../renderer/team/renderer-team-approval-review');
const projectReview = require('../renderer/team/renderer-team-project-review');
const column = require('../renderer/team/renderer-team-project-column');
const queue = require('../renderer/team/renderer-team-project-queue');
const box = require('../renderer/team/renderer-team-project-box');
const refs = require('../renderer/team/renderer-team-refs');
const catchUp = require('../renderer/team/renderer-team-catch-up');
const fileEdit = require('../renderer/team/renderer-team-project-file-edit');
const changes = require('../renderer/team/renderer-team-project-changes');

test('the text bounds the forms count against are the host\'s', () => {
  assert.deepEqual(data.BOUNDS, { BRIEF_MAX: LIMITS.BRIEF_MAX_CHARS, TITLE_MAX: LIMITS.DECISION_TITLE_MAX_CHARS,
    BODY_MAX: LIMITS.DECISION_BODY_MAX_CHARS, DECISIONS_MAX: LIMITS.DECISIONS_MAX });
  assert.equal(brain.BRIEF_MAX, LIMITS.BRIEF_MAX_CHARS);
  assert.equal(brain.DECISIONS_MAX, LIMITS.DECISIONS_MAX);
  assert.equal(review.GUIDANCE_MAX, LIMITS.GUIDANCE_MAX_CHARS);
  assert.equal(review.NOTE_MAX, LIMITS.ASK_NOTE_MAX_CHARS);
  assert.equal(projectReview.PATHS_MAX, LIMITS.PROTECTED_PATHS_MAX);
  assert.equal(catchUp.TEXT_MAX_CHARS, LIMITS.CATCH_UP_MAX_CHARS);
  assert.equal(queue.QUEUE_PROMPT_MAX, LIMITS.MESSAGE_MAX_CHARS);
});

test('the counts the lists stop at are the host\'s', () => {
  assert.equal(queue.QUEUE_MAX, LIMITS.QUEUE_MAX);
  assert.equal(column.PSUB_MAX, LIMITS.SUB_CHANNELS_PER_PROJECT_MAX);
  assert.equal(refs.REFS_MAX, LIMITS.MESSAGE_REFS_MAX);
  assert.equal(refs.REFS_MAX, chatSchema.LIMITS.REFS_MAX);
  assert.equal(require('../renderer/team/renderer-team-project-thread').REPLY_FILES_MAX, LIMITS.THREAD_REPLY_ATTACHMENTS_MAX);
});

test('the file sizes the Files tab and Changes speak of are the host\'s', () => {
  assert.equal(fileEdit.INLINE_MAX_BYTES, LIMITS.INLINE_EDIT_MAX_BYTES);
  assert.equal(fileEdit.UPLOAD_MAX_BYTES, LIMITS.SINGLE_FILE_MAX_BYTES);
  assert.equal(changes.SNAPSHOT_PROJECT_MAX_BYTES, LIMITS.SNAPSHOTS_PER_PROJECT_MAX_BYTES);
});

test('the write tools a rule can allow are the host\'s list; Second Eyes adds only run_command', () => {
  assert.deepEqual([...box.ALWAYS_TOOLS].sort(), [...RULE_TOOL_NAMES].sort());
  assert.deepEqual([...review.WRITE_TOOLS].sort(), [...RULE_TOOL_NAMES, 'run_command'].sort());
});
