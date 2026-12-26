'use strict';

// The scripted chats the timeline reference records. Every text, path and answer is made up.

const READ = { name: 'read_file', input: { path: 'notes/plan.txt' }, output: 'First line of the plan.' };
const WRITE = { name: 'write_file', input: { path: 'notes/new.txt', content: 'A new line.\n' } };
const QUESTION = {
  name: 'ask_user',
  input: { questions: [{ id: 'colour', prompt: 'Which colour should the page use?', options: ['Blue', 'Green'] }] },
};
const PLAN = {
  title: 'Add a notes page', summary: 'A small page that lists the notes.',
  steps: ['Create the page', 'Link it from the menu'],
};

const answerText = (...chunks) => async (wire) => { await wire.text(chunks); return wire.done(); };
const approve = (rig) => () => rig.answerCard('.tool-approve-btn:not(.tool-approve-always-btn)', 'Allow button');
const deny = (rig) => () => rig.answerCard('.tool-deny-btn', 'Deny button');

async function toolThenAnswer(wire, call, ...chunks) {
  await wire.tool(call);
  await wire.beginIteration();
  await wire.text(chunks);
  return wire.done();
}

// The write a scenario asks approval for, up to its answered card.
async function askToWrite(wire, callId, answer) {
  await wire.text(['I will add ', 'the file.']);
  return wire.approval({ callId, ...WRITE, answer });
}

const stopWaiting = async (rig) => {
  for (const streamId of [...rig.host.backend.activeStreams.keys()]) rig.host.backend.cancelChatStream(streamId);
  await rig.settled();
};

// Turns that run to their own end.
const COMPLETED_TURNS = [
  { id: 'plain-answer', run: (rig) => rig.ask('Say hello.', answerText('Hello', ' there,', ' friend', '.')) },
  {
    id: 'reasoning-then-answer',
    run: (rig) => rig.ask('Which is larger, 9 or 7?', async (wire) => {
      await wire.reasoning(['Compare the ', 'two numbers.']);
      await wire.text(['Nine is ', 'larger.']);
      return wire.done();
    }),
  },
  {
    id: 'one-tool',
    run: (rig) => rig.ask('Read the plan.', async (wire) => {
      await wire.reasoning(['The file ', 'is named.']);
      await wire.text(['Let me ', 'read it.']);
      await wire.tool({ callId: 'call_read', ...READ });
      await wire.reset('tool_continuation');
      await wire.beginIteration();
      await wire.text(['The plan has ', 'one line.']);
      return wire.done();
    }),
  },
  {
    id: 'interleaved-tools',
    run: (rig) => rig.ask('Read both files.', async (wire) => {
      const first = { callId: 'call_first', ...READ };
      const second = { callId: 'call_second', ...READ, input: { path: 'notes/other.txt' }, output: 'The other file.' };
      await wire.toolStart(first);
      await wire.toolStart(second);
      await wire.toolResult(second);
      await wire.toolResult(first);
      await wire.beginIteration();
      await wire.text(['Both files ', 'are short.']);
      return wire.done();
    }),
  },
  {
    id: 'approval-allowed',
    run: (rig) => rig.ask('Add the file.', async (wire) => {
      await askToWrite(wire, 'call_write', approve(rig));
      return toolThenAnswer(wire, { callId: 'call_write', ...WRITE, output: 'Wrote 12 bytes to notes/new.txt' }, 'The file ', 'is there.');
    }),
  },
  {
    id: 'approval-denied',
    run: (rig) => rig.ask('Add the file.', async (wire) => {
      await askToWrite(wire, 'call_write', deny(rig));
      return wire.denied('write_file');
    }),
  },
  {
    id: 'exact-content-approval',
    run: (rig) => rig.ask('Run the listing.', async (wire) => {
      const call = { callId: 'call_command', name: 'run_command', input: { command: 'dir notes' } };
      await wire.text(['I will list ', 'the folder.']);
      await wire.approval({ ...call, answer: approve(rig), params: { policy_scope: 'Local computer' } });
      return toolThenAnswer(wire, { ...call, output: 'new.txt\nplan.txt' }, 'Two files ', 'are listed.');
    }),
  },
  {
    id: 'plan-approval',
    run: async (rig) => {
      await rig.host.backend.setSessionPreferences(rig.sessionId, { plan_mode: true, run_mode: 'plan' });
      await rig.openPage();
      await rig.ask('Plan a notes page.', async (wire) => {
        const call = { callId: 'call_plan', name: 'exit_plan_mode', input: PLAN };
        await wire.text(['Here is ', 'the plan.']);
        const { decision, feedback } = await wire.approval({
          ...call, answer: () => rig.answerCard('[data-plan-decision="approved"]', 'Build it button'),
          params: { policy_scope: 'Local computer' },
        });
        await wire.electronTool({
          ...call, params: { plan_mode: true, read_only: true, plan_decision: decision, plan_feedback: feedback },
        });
        await wire.beginIteration();
        await wire.text(['The plan ', 'is approved.']);
        return wire.done();
      });
    },
  },
  {
    id: 'question-answered',
    run: (rig) => rig.ask('Pick a colour with me.', async (wire) => {
      await wire.electronTool({ callId: 'call_question', ...QUESTION, answer: () => rig.answerQuestion('Green') });
      await wire.beginIteration();
      await wire.text(['Green ', 'it is.']);
      return wire.done();
    }),
  },
  {
    id: 'tool-errors',
    run: (rig) => rig.ask('Read a file that is not there.', async (wire) => {
      await wire.tool({
        callId: 'call_missing', name: 'read_file', input: { path: 'notes/none.txt' }, success: false, errorCode: 'CMP-TOOL-0004',
        output: "Tool 'read_file' failed: path does not exist: notes/none.txt.", metadata: { failure_class: 'bad_arguments', effects: 'none' },
      });
      await wire.beginIteration();
      await wire.tool({
        callId: 'call_invalid', name: 'read_file', input: { bogus: 1 }, success: false, errorCode: 'CMP-LOOP-0016',
        output: "Tool 'read_file' rejected malformed arguments: missing required argument 'path'.",
        metadata: { validation_error: "missing required argument 'path'" },
      });
      await wire.beginIteration();
      await wire.text(['I could not ', 'read it.']);
      return wire.done();
    }),
  },
];

// Turns that are cut short, started over, repeated in one chat or still open when the page reopens.
const DISTURBED_TURNS = [
  {
    id: 'stream-reset-after-text',
    run: (rig) => rig.ask('Say hello.', async (wire) => {
      await wire.text(['A first try ', 'that breaks'], { complete: false });
      await wire.providerRetry();
      await wire.text(['Hello ', 'again.']);
      return wire.done();
    }),
  },
  {
    id: 'stream-error',
    run: (rig) => rig.ask('Read the plan.', async (wire) => {
      await wire.text(['Let me ', 'read it.']);
      await wire.tool({ callId: 'call_read', ...READ });
      await wire.reset('tool_continuation');
      await wire.beginIteration();
      await wire.text(['The plan ', 'says'], { complete: false });
      return wire.fail('model generation failed: the engine closed the stream');
    }),
  },
  {
    id: 'stop-during-tool',
    run: (rig) => rig.ask('Read the plan.', async (wire) => {
      await wire.text(['Let me ', 'read it.']);
      await wire.toolStart({ callId: 'call_read', ...READ });
      const stopped = wire.untilStopped();
      rig.stop();
      return stopped;
    }),
  },
  {
    id: 'follow-up-turn',
    run: async (rig) => {
      await rig.ask('Say hello.', answerText('Hello ', 'there.'));
      await rig.ask('Say it again.', answerText('Hello ', 'again.'));
    },
  },
  {
    id: 'retry-after-failed-turn',
    run: async (rig) => {
      await rig.ask('Say hello.', async (wire) => {
        await wire.beginIteration();
        return wire.fail('model generation failed: the engine did not answer', { retryable: true });
      });
      await rig.retry(answerText('Hello ', 'at last.'));
    },
  },
  {
    id: 'tool-call-id-reused',
    run: async (rig) => {
      await rig.ask('Read the plan.', (wire) => toolThenAnswer(wire, { callId: 'call_1', ...READ }, 'One ', 'line.'));
      await rig.ask('Read the other one.', (wire) => toolThenAnswer(wire, {
        callId: 'call_1', ...READ, input: { path: 'notes/other.txt' }, output: 'The other file.',
      }, 'Another ', 'line.'));
    },
  },
  {
    id: 'reasoning-phase-reused',
    run: (rig) => rig.ask('Read the plan.', async (wire) => {
      const phase = { phaseId: 'phase_reasoning_shared', thinkingId: 'think_shared' };
      await wire.reasoning(['I should ', 'read it.'], phase);
      await wire.tool({ callId: 'call_read', ...READ });
      await wire.beginIteration();
      await wire.reasoning(['Now I can ', 'answer.'], phase);
      await wire.text(['The plan has ', 'one line.']);
      return wire.done();
    }),
  },
  {
    id: 'split-emoji',
    // U+1F642 as its two halves, each in its own delta and its own flush.
    run: (rig) => rig.ask('Send a smile.', answerText('Here', ' \ud83d', '\ude42 for', ' you.')),
  },
  {
    id: 'context-compaction',
    run: (rig) => rig.ask('Read the plan.', async (wire) => {
      await wire.tool({ callId: 'call_read', ...READ });
      await wire.compacted();
      await wire.beginIteration();
      await wire.text(['The plan has ', 'one line.']);
      return wire.done();
    }),
  },
  {
    id: 'steer-mid-turn',
    run: (rig) => rig.ask('Read the plan.', async (wire) => {
      await wire.text(['Let me ', 'read it.']);
      await wire.toolStart({ callId: 'call_read', ...READ });
      const itemIds = await rig.steer('Keep it short.');
      await wire.toolResult({ callId: 'call_read', ...READ });
      await wire.steerConsumed(itemIds);
      await wire.beginIteration();
      await wire.text(['One ', 'line.']);
      return wire.done();
    }),
  },
  {
    id: 'unsaved-reply',
    run: async (rig) => {
      await rig.ask('Say hello.', async (wire) => {
        await wire.text(['Hello ', 'there.']);
        rig.refuseSaves();
        return wire.done();
      });
    },
  },
  {
    id: 'approval-pending-at-reopen',
    run: (rig) => rig.askAndWait('Add the file.', async (wire, waiting) => {
      await askToWrite(wire, 'call_write', waiting);
      return wire.untilStopped();
    }),
    cleanUp: stopWaiting,
  },
  {
    id: 'question-pending-at-reopen',
    run: (rig) => rig.askAndWait('Pick a colour with me.', async (wire, waiting) => {
      await wire.electronTool({ callId: 'call_question', ...QUESTION, answer: waiting });
      return wire.untilStopped();
    }),
    cleanUp: stopWaiting,
  },
  {
    id: 'paused-turn-at-reopen',
    run: (rig) => rig.askAndWait('Add the file.', async (wire, waiting) => {
      await askToWrite(wire, 'call_write', waiting);
      return wire.untilStopped();
    }),
    beforeReopen: (rig) => rig.restartAfterCrash(),
  },
];

module.exports = { COMPLETED_TURNS, DISTURBED_TURNS, SCENARIOS: [...COMPLETED_TURNS, ...DISTURBED_TURNS] };
