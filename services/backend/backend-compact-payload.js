const { buildResumePayload } = require('../session-recovery-service');
const { buildPreparedContextHistory } = require('./chat-stream-reasoning');
const { applyCompactionSnapshotToHistory, isCompactionSummaryMessage } = require('./session-compaction-snapshot');

// The compact wire carries what the model reads from a prepared chat.send row:
// role, text and tool identity. Envelopes and unknown fields stay behind.
function projectCompactRow(prepared) {
  const compactMessage = {
    role: String(prepared?.role || ''),
    content: prepared?.content == null ? '' : String(prepared.content),
  };
  if (prepared?.tool_calls) compactMessage.tool_calls = prepared.tool_calls;
  for (const field of ['tool_call_id', 'name', 'error_code']) {
    if (field in (prepared || {})) compactMessage[field] = prepared[field];
  }
  if (prepared?.is_error === true) compactMessage.is_error = true;
  return compactMessage;
}

// Addressed session messages (role context) stay out of the summarizer's input: a summary travels
// as trusted history, and a received body must never be paraphrased into it. A message folded
// into a compacted prefix leaves the model's history; the transcript keeps it for the user.
function prepareRows(rows, speakers) {
  return buildPreparedContextHistory(rows, null, { speakers }).map(projectCompactRow);
}

// A mid-turn snapshot is [summary, task pin]. The pin is a user row with no canonical row behind
// it, so a manual cut that starts its tail there can never be saved: the summary would be paid
// for and the snapshot rejected (row 230 audit H4). For chat.compact the pin's words ride inside
// the summary row instead, so every user row the sidecar can cut at is a canonical one.
function foldSnapshotTaskPin(history, origins) {
  const [summary, pin] = history;
  if (!isCompactionSummaryMessage(summary) || pin?.role !== 'user' || origins.has(pin)) return history;
  const task = typeof pin.content === 'string' ? pin.content.trim() : '';
  const quoted = task ? task.split('\n').map((line) => `> ${line}`).join('\n') : '';
  const content = quoted
    ? `${summary.content}\n\nThe task in progress when this summary was written:\n${quoted}`
    : summary.content;
  return [{ ...summary, content }, ...history.slice(2)];
}

// The history the next chat.send would carry, as the compact payload: the
// persisted snapshot substituted for its prefix, the send path's resume
// filters, the whole session history, and the send path's converters (a
// tool result carries its full output_text, not the stored one-line summary).
// The mid-turn resume prompt is a per-send addition, not history, so it stays
// out.
//
// `anchors` maps payload rows back to their canonical index (-1 for a snapshot
// row), so a result that keeps the latest round verbatim can be placed on the
// canonical boundary. The send path's only cross-row step folds assistant text
// into the tool call that follows it, so rows are prepared in runs that start
// at every row a fold cannot absorb (anything but a tool call); the
// concatenation of the runs is the send path's list.
// `speakers` (row 223): the host's names for a team conversation's project, so a summary keeps who said what.
function buildCompactPayload(canonicalMessages, { snapshot = null, speakers = null } = {}) {
  const canonical = Array.isArray(canonicalMessages) ? canonicalMessages : [];
  const origins = new Map(canonical.map((message, index) => [message, index]));
  const substituted = snapshot ? applyCompactionSnapshotToHistory(snapshot, canonical) : null;
  const history = substituted?.applied ? foldSnapshotTaskPin(substituted.messages, origins) : canonical;
  const resumable = buildResumePayload({ messages: history, active_turn: null }).messages;
  const messages = [];
  const anchors = [];
  let run = [];
  for (const message of resumable) {
    const [prepared] = prepareRows([message], speakers);
    if (prepared && !prepared.tool_calls) {
      messages.push(...prepareRows(run, speakers));
      run = [];
      anchors.push({ index: messages.length, origin: origins.has(message) ? origins.get(message) : -1 });
    }
    run.push(message);
  }
  messages.push(...prepareRows(run, speakers));
  return { messages, anchors };
}

module.exports = { buildCompactPayload };
