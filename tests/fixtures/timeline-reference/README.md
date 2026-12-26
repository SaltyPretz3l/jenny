# Timeline reference

What the chat timeline does today, recorded from production code. Nothing here is written by hand
except the reasons in `differences.json`.

- `traces/<scenario>.json`: one scripted chat. `traces/corpus-stored.json`: what the 28 saved sessions of
  `../timeline-replay/` show when they are opened.
- `differences.json`: every way the references of one chat differ, each with a class. `expected` follows
  from how the app works, `keep` is an oddity to leave alone, `suspected-bug` is for the owner to decide.

## Record and check

```
node scripts/dev/record-timeline-reference.js                 # rewrite the traces
node scripts/dev/record-timeline-reference.js --only one-tool
node scripts/dev/record-timeline-reference.js --check         # exit 1 at the first difference
node scripts/run-node-tests-safe.js tests/timeline-reference-behaviours.test.js tests/timeline-reference-disturbed-turns.test.js
```

A changed trace is a changed behaviour: read its diff before you save it.

## How a chat is recorded

A scripted sidecar plays the turn into a real `BackendService` with a real session store in a temporary
folder. The real stream bridge sends the payloads, and the real renderer draws them in jsdom. The person's
actions are clicks on that page. The scripts are in `tests/helpers/timeline-reference-scenarios.js`; the
order of their notifications was copied from captures of the real sidecar.

| Part | What it is |
|---|---|
| `payloads` | What the bridge sent to the page, in order |
| `checkpoints` | The rows and open decisions of the page after each payload that is not a text delta |
| `stored` | The rows of the saved record alone, through the hydration code of the page |
| `reopened` | The rows and open decisions of a second page that opens the same chat |

`phase` of a checkpoint is `live` while the turn runs, `ending` right after its last payload and
`terminal` once the turn is saved and the page has loaded it again. The comparison uses the last `live`
checkpoint of a turn and its `terminal` one. A turn that still waits at reopen has no `terminal`
checkpoint, so its live rows are compared with `stored`.

A row is the merged projection row the page draws from, not its markup:

- `drawn_from: "message"` means the page draws a chat message that has no row, such as the prompt of a
  running turn.
- Some rows share one card on screen, such as a plan and its tool call.
- A tool result the page does not draw on its own is left out. Its text is in the tool call row.

Random ids, times and durations are placeholders, numbered in order of first appearance
(`<turn-1>`, `<time>`). A row text of 200 characters or more is a digest and a length, taken after the ids
are replaced. Payloads keep their full text.

## Not covered

- **A denial with guidance.** The desktop deny call carries only the call id. `approval-denied` is a plain
  denial.
- **The sidecar's own code.** Its order of notifications is a copy, so a change in `sidecar/` does not
  change a trace. Runtime admission requests, `context.usage` and `tool_call_requested` events are not
  played.
- **A real disk fault.** `unsaved-reply` makes the store refuse the write. The code that notices and repairs
  it is the real one.
- **Text deltas.** They have no checkpoint of their own; their effect shows at the next payload.
