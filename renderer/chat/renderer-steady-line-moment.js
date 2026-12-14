/* renderer/chat/renderer-steady-line-moment.js -- what the steady line says for a running turn's entries (row 206 C3).
 * Pure: reads the turn's rows ({ row, markup } in list order) and answers one moment (a thought, a running step,
 * a wait for the owner, a plan or question card, or idle). renderer-steady-line.js keeps the line's state and DOM. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSteadyLineMoment = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const WAIT_STATUSES = new Set(['awaiting_approval', 'pending_approval', 'pending_user_input']);
  const LIVE_STATUSES = new Set(['pending', 'queued', 'requested', 'approved', 'running', 'executing']);
  const CARD_TOOLS = new Map([['ask_user', 'question'], ['exit_plan_mode', 'plan']]);

  function sibling(globalName, modulePath) {
    if (globalThis[globalName]) return globalThis[globalName];
    if (typeof require === 'function') {
      try { return require(modulePath); } catch (_error) { /* not available */ }
    }
    return null;
  }
  const normalizeId = (value) => String(value == null ? '' : value).trim();
  const lastWholeSentence = (text) => ((sibling('reasoningRowV2Utils', './reasoning-row-v2-utils') || {}).lastWholeSentence || (() => ''))(text);

  const openTag = (markup) => { const text = String(markup || ''); return text.slice(0, text.indexOf('>') + 1); };
  const payloadOf = (entry) => (entry && entry.row && entry.row.payload && typeof entry.row.payload === 'object' ? entry.row.payload : {});
  function normalizeStatus(status) {
    const value = normalizeId(status);
    const normalize = sibling('toolCallUtils', './tool-call-utils')?.normalizeToolStatus;
    return value && typeof normalize === 'function' ? normalize(value) : value;
  }
  const thoughtText = (entry) => (Array.isArray(payloadOf(entry).entries) ? payloadOf(entry).entries : [])
    .map((item) => String(item && item.text || '').trim()).filter(Boolean).join('\n\n');
  const thoughtKey = (entry, readMarkupAttribute) => readMarkupAttribute(entry.markup, 'data-row-id') || normalizeId(payloadOf(entry).thinking_id);

  function waitLabel(member) {
    if (!member) return '';
    const name = normalizeId(member.toolLabel);
    const summary = normalizeId(member.label);
    return summary && summary !== name
      ? jt('chat.steadyLine.waitingStep', '{tool} · {summary}', { tool: name, summary }) : name;
  }

  /**
   * What the line says for a turn's entries ({ row, markup } in list order), or null while a note
   * or the answer streams. { kind, name, label, tone, anchorKey, anchorMs, thought? }.
   */
  function describeMoment(entries, host) {
    const list = Array.isArray(entries) ? entries.filter((entry) => entry && entry.row) : [];
    const kindOf = (entry) => normalizeId(entry.row.kind);
    const last = list[list.length - 1];
    // Or the pending stream names it (a chat opened mid-answer stores none).
    if (last && kindOf(last) === 'assistant_text' && (openTag(last.markup).includes('data-streaming-row="true"')
      || (host.pendingMessageIds || []).includes(normalizeId(last.row.primary_message_id)))
      && !openTag(last.markup).includes('data-row-visually-empty="true"')) return null;
    const membersByCall = new Map();
    const waiting = new Map();
    let card = '';
    let planEntry = null;
    let active = null;
    list.forEach((entry, index) => {
      const kind = kindOf(entry);
      const payload = payloadOf(entry);
      const callId = normalizeId(entry.row.tool_call_id || payload.tool_call_id) || `row:${index}`;
      if (kind === 'tool_call' || kind === 'tool_step') {
        // A settled step says nothing on the line: only one that runs or waits is read in full.
        const status = normalizeStatus(host.readMarkupAttribute(entry.markup, 'data-tool-status') || payload.state);
        const tool = WAIT_STATUSES.has(status) || LIVE_STATUSES.has(status) ? host.readToolEntry(entry) : null;
        if (!tool) return;
        membersByCall.set(callId, tool.member);
        if (WAIT_STATUSES.has(status)) {
          if (CARD_TOOLS.has(tool.fold.toolName)) card = CARD_TOOLS.get(tool.fold.toolName);
          else waiting.set(callId, tool.member);
        } else if (LIVE_STATUSES.has(status)) {
          active = { kind: 'step', tool, callId };
        }
      } else if (kind === 'approval_gap') {
        if (host.readMarkupAttribute(entry.markup, 'data-approval-status') === 'pending' && !waiting.has(callId)) waiting.set(callId, null);
      } else if (kind === 'plan_document') {
        if (normalizeId(payload.state || payload.transition) === 'pending') { card = 'plan'; planEntry = entry; }
      } else if (kind === 'reasoning' && String(entry.markup || '').includes('data-reasoning-live-tail="true"')) {
        active = { kind: 'thinking', entry };
      }
    });
    const waitingName = jt('chat.steadyLine.waitingForYou', 'Waiting for you');
    const thinkingName = jt('chat.steadyLine.thinking', 'Thinking');
    if (waiting.size) {
      const callIds = [...waiting.keys()];
      const label = callIds.length > 1
        ? jtn('chat.steadyLine.waitingSteps', callIds.length, { count: callIds.length }, '{count} step', '{count} steps')
        : waitLabel(waiting.get(callIds[0]) || membersByCall.get(callIds[0]));
      return { kind: 'waiting', name: waitingName, label, tone: 'pending', anchorKey: `wait:${callIds.join(',')}`, anchorMs: 0 };
    }
    if (card) {
      const label = card === 'plan'
        ? jt('chat.steadyLine.reviewPlan', 'Review the plan above')
        : jt('chat.steadyLine.answerQuestion', 'Answer the question above');
      return { kind: 'card', name: waitingName, label, tone: 'pending', anchorKey: `card:${card}`, anchorMs: 0, card, planEntry };
    }
    if (active && active.kind === 'step') {
      const member = active.tool.member || {};
      const name = normalizeId(member.toolLabel);
      const summary = normalizeId(member.label);
      return {
        kind: 'step', name, label: summary === name ? '' : summary, tone: 'active', anchorKey: `step:${active.callId}`,
        anchorMs: Number(member.startedAtMs) || Number(active.tool.payload && active.tool.payload.running_started_at_ms) || 0,
      };
    }
    if (active && active.kind === 'thinking') {
      const payload = payloadOf(active.entry);
      const key = thoughtKey(active.entry, host.readMarkupAttribute);
      const text = thoughtText(active.entry);
      return {
        kind: 'thinking', name: thinkingName, label: lastWholeSentence(text), tone: 'active', anchorKey: `thought:${key}`,
        anchorMs: Date.parse(String(payload.started_at || '')) || 0,
        thought: { key, thinkingId: normalizeId(payload.thinking_id), text },
      };
    }
    const lastId = last ? host.readMarkupAttribute(last.markup, 'data-row-id') : '';
    return { kind: 'idle', name: thinkingName, label: '', tone: 'active', anchorKey: `idle:${lastId}`, anchorMs: 0 };
  }

  return { describeMoment, payloadOf, thoughtText, thoughtKey };
});
