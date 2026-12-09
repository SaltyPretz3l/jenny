(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSubagentMonitorModel = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const TERMINAL = new Set([
    'completed', 'partial', 'failed', 'cancelled', 'rejected', 'skipped_budget',
  ]);

  function normalizeText(value, max = 1000) {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
  }

  function normalizeUsage(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const usage = {};
    for (const key of [
      'input_tokens', 'output_tokens', 'total_tokens', 'last_request_input_tokens',
      'context_tokens_estimate', 'context_window', 'compact_threshold_tokens',
    ]) {
      if (Number.isSafeInteger(value[key]) && value[key] >= 0) usage[key] = value[key];
    }
    const provider = normalizeText(value.provider, 96);
    const model = normalizeText(value.model, 138);
    if (provider) usage.provider = provider;
    if (model) usage.model = model;
    if (!Object.keys(usage).length) return null;
    usage.estimated = value.estimated === true;
    if (value.partial === true) usage.partial = true;
    return usage;
  }

  function terminalCopy(reason, status) {
    const copy = {
      deadline_exceeded: jt('chat.subagentMonitor.ranOutOfTime', 'Ran out of time'),
      budget_exhausted: jt('chat.subagentMonitor.reachedWorkLimit', 'Reached its work limit'),
      max_iterations_summary: jt('chat.subagentMonitor.reachedWorkLimit', 'Reached its work limit'),
      capacity_unavailable: jt('chat.subagentMonitor.capacityUnavailable', 'Did not start — no subagent slot was available'),
      cancelled: 'Cancelled',
      invalid_report: jt('chat.subagentMonitor.invalidReport', 'Finished, but the result could not be validated'),
      runtime_unavailable: jt('chat.subagentMonitor.runtimeUnavailable', 'Could not start the subagent runtime'),
      rejected: jt('chat.subagentMonitor.couldNotStart', 'Could not start'),
    };
    return copy[reason] || statusLabel(status);
  }

  const normalizedActivities = new WeakSet();
  function normalizeChildActivity(value) {
    if (value && normalizedActivities.has(value)) return value;
    if (!value || typeof value !== 'object' || !Number.isSafeInteger(value.sequence) || value.sequence < 1) return null;
    const count = Number.isSafeInteger(value.step_count) ? Math.max(0, value.step_count) : 0;
    const estimate = value.visible_output_tokens_estimate;
    const activity = {
      sequence: value.sequence,
      steps: normalizeSteps(value.steps),
      step_count: Math.min(2147483647, count),
      text: normalizeText(value.text, 4000),
      text_truncated: value.text_truncated === true,
      visible_output_tokens_estimate: Number.isSafeInteger(estimate) && estimate >= 0 ? Math.min(2147483647, estimate) : null,
    };
    // Sent only when it changed; a frame without one keeps the last (agent-status merge).
    if (Array.isArray(value.transcript)) {
      activity.transcript = normalizeTranscript(value.transcript);
      activity.transcript_version = Number.isSafeInteger(value.transcript_version) ? value.transcript_version : 0;
    }
    normalizedActivities.add(activity);
    return activity;
  }

  // A live frame carries the transcript only when it changed, so the
  // agent-status merge keeps the last one. The copy stays marked normalized:
  // a second pass would read the camelCase entries as raw ones and blank them.
  function carryTranscript(next, previous) {
    if (!next || Array.isArray(next.transcript) || !Array.isArray(previous?.transcript)) return next;
    const carried = { ...next, transcript: previous.transcript, transcript_version: previous.transcript_version };
    if (normalizedActivities.has(next)) normalizedActivities.add(carried);
    return carried;
  }

  // The child's reduced transcript (Electron already bounded and redacted
  // it): the known kinds and fields, in order.
  const TRANSCRIPT_STATUSES = ['running', 'completed', 'failed', 'interrupted'];
  function normalizeTranscript(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 80).map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const ms = Number.isSafeInteger(entry.ms) && entry.ms >= 0 ? entry.ms : 0;
      if (entry.kind === 'thought') {
        return { kind: 'thought', text: normalizeText(entry.text, 1500), live: entry.live === true, truncated: entry.truncated === true, ms };
      }
      if (entry.kind === 'text') {
        const text = normalizeText(entry.text, 1500);
        return text ? { kind: 'text', text, truncated: entry.truncated === true } : null;
      }
      const tool = entry.kind === 'tool' ? normalizeText(entry.tool, 64) : '';
      if (!tool) return null;
      return {
        kind: 'tool', tool, callId: normalizeText(entry.call_id, 200),
        display: normalizeText(entry.display, 64) || tool,
        status: TRANSCRIPT_STATUSES.includes(entry.status) ? entry.status : 'completed',
        input: normalizeText(entry.input, 1000), inputTruncated: entry.input_truncated === true,
        output: normalizeText(entry.output, 2000),
        outputChars: Number.isSafeInteger(entry.output_chars) && entry.output_chars > 0 ? entry.output_chars : 0,
        errorCode: normalizeText(entry.error_code, 64), ms,
      };
    }).filter(Boolean);
  }

  function toneForStatus(status) {
    if (status === 'completed') return 'success';
    if (status === 'failed') return 'danger';
    if (status === 'partial' || status === 'skipped_budget') return 'warning';
    if (status === 'cancelled' || status === 'rejected' || status === 'queued') return 'muted';
    return 'pending';
  }

  function normalizeSteps(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 40).map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const tool = normalizeText(entry.tool, 64);
      const display = normalizeText(entry.display, 64) || tool;
      if (!display) return null;
      const step = { tool, display, ok: entry.ok !== false };
      if (['running', 'completed', 'failed', 'interrupted'].includes(entry.status)) step.status = entry.status;
      const target = normalizeText(entry.target, 160);
      const range = normalizeText(entry.range, 40);
      const path = normalizeText(entry.path, 300);
      const detail = normalizeText(entry.detail, 160);
      if (target) step.target = target;
      if (range) step.range = range;
      if (step.ok && path) step.path = path;
      if (!step.ok && detail) step.detail = detail;
      return step;
    }).filter(Boolean);
  }

  // Consecutive successful calls of one tool on one target collapse into one
  // group (the ranges they read, in order); a failed or running call always
  // stands alone. A singleton is a group of one.
  function groupSteps(steps) {
    const groups = [];
    (Array.isArray(steps) ? steps : []).forEach((step, start) => {
      const mergeable = step.ok && step.status !== 'running' && step.status !== 'interrupted';
      const last = groups[groups.length - 1];
      if (mergeable && last?.mergeable && last.tool === step.tool && last.target === (step.target || '')) {
        last.calls.push(step);
        if (step.range && !last.ranges.includes(step.range)) last.ranges.push(step.range);
        return;
      }
      groups.push({
        start,
        tool: step.tool,
        display: step.display,
        target: step.target || '',
        mergeable,
        ranges: step.range ? [step.range] : [],
        calls: [step],
      });
    });
    // A whole-file read has no range: a merged list would read as if it did.
    for (const group of groups) {
      if (group.calls.some((call) => !call.range)) group.ranges = [];
    }
    return groups;
  }

  // The plain state word for a status ("Completed", "Running", ...); the
  // reason copy (terminalCopy) refines it when the report names a reason.
  function statusLabel(status) {
    const label = {
      completed: 'Completed',
      partial: jt('chat.subagentMonitor.partiallyCompleted', 'Partially completed'),
      failed: 'Failed',
      cancelled: 'Cancelled',
      rejected: jt('chat.subagentMonitor.couldNotStart', 'Could not start'),
      skipped_budget: jt('chat.subagentMonitor.reachedWorkLimit', 'Reached its work limit'),
      queued: 'Queued',
    };
    return label[status] || 'Running';
  }

  function normalizeEvidence(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 12).map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const result = {};
      for (const key of [
        'source', 'source_tool', 'summary', 'quote', 'relative_path', 'fact', 'value',
      ]) {
        const text = normalizeText(entry[key], 300);
        if (text) result[key] = text;
      }
      if (Number.isSafeInteger(entry.line_start) && entry.line_start > 0) {
        result.line_start = entry.line_start;
        result.line_end = Number.isSafeInteger(entry.line_end) && entry.line_end >= entry.line_start
          ? entry.line_end
          : entry.line_start;
      }
      if (entry.provenance === 'tool_observed') result.provenance = 'tool_observed';
      return Object.keys(result).length ? result : null;
    }).filter(Boolean);
  }

  function childFromReport(value, index) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const status = normalizeText(source.status, 40).toLowerCase() || 'failed';
    const reason = normalizeText(source.terminal_reason, 64).toLowerCase();
    const steps = normalizeSteps(source.steps);
    const budget = source.budget && typeof source.budget === 'object' ? { ...source.budget } : {};
    const usage = normalizeUsage(source.usage);
    const used = Number.isSafeInteger(budget.tool_results_used) && budget.tool_results_used > 0 ? budget.tool_results_used : 0;
    const maxTurns = Number.isSafeInteger(budget.max_steps) && budget.max_steps > 0 ? budget.max_steps : 0;
    const turnsUsed = Number.isSafeInteger(budget.iterations_used) && budget.iterations_used > 0 ? budget.iterations_used : 0;
    return {
      key: normalizeText(source.task_id || source.agent_id, 200) || `child-${index + 1}`,
      taskId: normalizeText(source.task_id, 200),
      agentId: normalizeText(source.agent_id, 200),
      parentAgentId: normalizeText(source.parent_agent_id, 200),
      ordinal: Number.isSafeInteger(source.ordinal) ? source.ordinal : index + 1,
      label: normalizeText(source.label, 80) || jt('chat.subagentMonitor.researchTask', 'Research task {index}', { index: index + 1 }),
      status,
      terminal: TERMINAL.has(status),
      success: status === 'completed',
      summary: normalizeText(source.summary, 1000) || jt('chat.subagentMonitor.detailsUnavailable', 'Details unavailable.'),
      answer: normalizeText(source.answer, 4000),
      answerTruncated: source.answer_truncated === true,
      prompt: normalizeText(source.prompt, 2000),
      transcript: normalizeTranscript(source.transcript),
      transcriptDropped: Number.isSafeInteger(source.transcript_dropped) && source.transcript_dropped > 0 ? source.transcript_dropped : 0,
      // The child spent every model turn it had: its answer may be cut short.
      // A reason that already says so (work limit) needs no second note, and
      // a failed or cancelled child has no answer to doubt.
      stepLimit: maxTurns && turnsUsed >= maxTurns && (status === 'completed' || status === 'partial')
        && !['budget_exhausted', 'max_iterations_summary'].includes(reason)
        ? { used: turnsUsed, max: maxTurns } : null,
      steps,
      stepCount: Math.max(steps.length, used),
      evidence: normalizeEvidence(source.evidence),
      tools: Array.isArray(source.tools_used) ? source.tools_used.map((item) => normalizeText(item, 64)).filter(Boolean).slice(0, 20) : [],
      uncertainties: Array.isArray(source.uncertainties) ? source.uncertainties.map((item) => normalizeText(item, 300)).filter(Boolean).slice(0, 8) : [],
      usage,
      budget,
      elapsedMs: Math.max(0, Number(budget.elapsed_ms) || 0),
      model: normalizeText(source.model, 138) || usage?.model || '',
      provider: normalizeText(source.provider, 96) || usage?.provider || '',
      reasoningEffort: normalizeText(source.reasoning_effort, 16),
      worktree: normalizeWorktree(source.worktree),
      error: source.error && typeof source.error === 'object' ? { ...source.error } : null,
      terminalReason: reason,
      terminalCopy: terminalCopy(reason, status),
      statusLabel: statusLabel(status),
      tone: toneForStatus(status),
      authoritative: true,
    };
  }

  // Row 184 W3: a write task's branch and change counts (null counts: git was unreadable).
  function normalizeWorktree(value) {
    if (!value || typeof value !== 'object' || typeof value.kept !== 'boolean') return null;
    const branch = normalizeText(value.branch, 200);
    if (!branch) return null;
    const count = (item) => (Number.isSafeInteger(item) && item >= 0 ? item : null);
    return {
      branch, path: normalizeText(value.path, 2000), kept: value.kept,
      filesChanged: count(value.files_changed), insertions: count(value.insertions),
      deletions: count(value.deletions), commits: count(value.commits),
    };
  }

  function childFromStep(value, index) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const status = normalizeText(source.status, 40).toLowerCase() || 'running';
    const reason = normalizeText(source.terminalReason || source.terminal_reason, 64).toLowerCase();
    const taskId = normalizeText(source.childTaskId || source.child_task_id || source.taskId || source.task_id, 200);
    const agentId = normalizeText(source.childAgentId || source.child_agent_id || source.agentId || source.agent_id, 200);
    const startedAt = Number.isFinite(Number(source.startedAt)) ? Number(source.startedAt) : 0;
    const updatedAt = Number.isFinite(Number(source.updatedAt)) ? Number(source.updatedAt) : startedAt;
    const activity = normalizeChildActivity(source.childActivity);
    return {
      key: taskId || agentId || `child-${index + 1}`,
      toolCallId: normalizeText(source.toolCallId || source.tool_call_id, 200),
      taskId,
      agentId,
      parentAgentId: normalizeText(source.parentAgentId || source.parent_agent_id, 200),
      ordinal: Number.isSafeInteger(source.childOrdinal) ? source.childOrdinal : index + 1,
      count: Number.isSafeInteger(source.childCount) ? source.childCount : null,
      label: normalizeText(source.childLabel || source.child_label, 80) || jt('chat.subagentMonitor.researchSubagent', 'Research subagent'),
      status,
      stage: normalizeText(source.stage, 80),
      terminal: source.childTerminal === true || source.terminal === true || TERMINAL.has(status),
      success: source.childSuccess === true || source.success === true,
      summary: normalizeText(source.summary, 240) || jt('chat.subagentMonitor.working', 'Working on it.'),
      answer: '', answerTruncated: false, prompt: '', stepLimit: null,
      transcript: activity?.transcript || [], transcriptDropped: 0,
      steps: activity?.steps || [], stepCount: activity?.step_count || 0,
      activity,
      reasoningEffort: normalizeText(source.reasoningEffort, 16),
      evidence: [], tools: [], uncertainties: [],
      usage: normalizeUsage(source.usage),
      budget: {}, error: null, elapsedMs: 0,
      model: normalizeText(source.model, 138),
      provider: normalizeText(source.provider, 96),
      terminalReason: reason,
      terminalCopy: terminalCopy(reason, status),
      statusLabel: statusLabel(status),
      tone: toneForStatus(status),
      startedAt,
      updatedAt,
      authoritative: false,
    };
  }

  function extractTerminalReport(metadata) {
    const source = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    if (source.subagent_batch_report && typeof source.subagent_batch_report === 'object') {
      return { kind: 'batch', report: source.subagent_batch_report };
    }
    if (source.subagent_report && typeof source.subagent_report === 'object') {
      return { kind: 'single', report: source.subagent_report };
    }
    return null;
  }

  // Whether a message carries anything the monitor renders a trigger for.
  function hasDelegationData(message) {
    return (Array.isArray(message?.agent_status_steps) && message.agent_status_steps.length > 0)
      || (Array.isArray(message?.agent_progress_snapshot) && message.agent_progress_snapshot.length > 0)
      || Boolean(extractTerminalReport(message?.tool_result?.metadata));
  }

  function selectLiveDelegationSteps(value) {
    const steps = Array.isArray(value) ? value : [];
    const groups = new Map();
    steps.forEach((step, index) => {
      const source = step && typeof step === 'object' ? step : {};
      const toolCallId = normalizeText(source.toolCallId || source.tool_call_id, 200);
      const key = toolCallId || '__legacy_delegate__';
      const timestamp = Number(
        source.updatedAt ?? source.updated_at ?? source.startedAt ?? source.started_at
      );
      const recency = Number.isFinite(timestamp) ? timestamp : index;
      const group = groups.get(key) || { steps: [], recency: -Infinity, order: index };
      group.steps.push(step);
      group.recency = Math.max(group.recency, recency);
      group.order = Math.max(group.order, index);
      groups.set(key, group);
    });
    const candidates = [...groups.values()].map((group) => ({
      ...group,
      terminal: buildMonitorViewModel({ steps: group.steps }).terminal,
    }));
    const active = candidates.filter((group) => !group.terminal);
    const pool = active.length ? active : candidates;
    pool.sort((left, right) => right.recency - left.recency || right.order - left.order);
    return pool[0]?.steps || [];
  }

  function buildMonitorViewModel(input = {}) {
    const steps = Array.isArray(input.steps) ? input.steps : [];
    const terminal = input.terminal && typeof input.terminal === 'object' ? input.terminal : null;
    const liveByKey = new Map();
    steps.forEach((step, index) => {
      const source = step && typeof step === 'object' ? step : {};
      const isBatchAggregate = ['subagent_batch', 'delegate'].includes(String(source.source || ''))
        && !normalizeText(source.childTaskId || source.child_task_id || source.childAgentId || source.child_agent_id, 200);
      if (isBatchAggregate) return;
      const child = childFromStep(step, index);
      const current = liveByKey.get(child.key);
      if (!current || child.updatedAt >= current.updatedAt) liveByKey.set(child.key, child);
    });
    let children = [...liveByKey.values()];
    // The live steps are not kept on messages: a monitor already on screen
    // hands its last children back so a settled-but-too-large delegation keeps them.
    if (!children.length && input.detailsUnavailable === true && Array.isArray(input.carryChildren)) {
      children = input.carryChildren.slice();
    }
    let status = 'running';
    let usage = null;
    let authoritative = false;
    if (terminal?.kind === 'batch') {
      const tasks = Array.isArray(terminal.report.tasks) ? terminal.report.tasks : [];
      children = tasks.map(childFromReport);
      status = normalizeText(terminal.report.status, 40).toLowerCase() || 'failed';
      usage = normalizeUsage(terminal.report.usage);
      authoritative = true;
    } else if (terminal?.kind === 'single') {
      children = [childFromReport(terminal.report, 0)];
      status = children[0].status;
      usage = children[0].usage;
      authoritative = true;
    } else if (input.detailsUnavailable === true) {
      // The report was too large to reach the renderer: the delegation is over
      // and any child still shown as running settles with it.
      status = input.detailsFailed === true ? 'failed' : 'completed';
      children = children.map((child) => (child.terminal ? child : {
        ...child, status, terminal: true, success: status === 'completed',
        statusLabel: statusLabel(status), tone: toneForStatus(status),
        terminalCopy: terminalCopy(child.terminalReason, status),
      }));
    } else if (children.length) {
      if (children.some((child) => ['running', 'queued'].includes(child.status))) status = 'running';
      else if (children.some((child) => child.status === 'failed')) status = 'failed';
      else if (children.every((child) => child.status === 'completed')) status = 'completed';
      else status = children.some((child) => child.terminal) ? 'partial' : 'queued';
    }
    children.sort((a, b) => a.ordinal - b.ordinal);
    const nowMs = Number(input.now || Date.now());
    for (const child of children) {
      if (!child.authoritative) {
        const endMs = child.terminal ? child.updatedAt : nowMs;
        child.elapsedMs = child.startedAt ? Math.max(0, endMs - child.startedAt) : 0;
      }
    }
    const active = children.find((child) => !child.terminal && child.status === 'running');
    const failed = children.find((child) => child.status === 'failed');
    const selectedKey = normalizeText(input.selectedKey, 200);
    const selected = children.find((child) => child.key === selectedKey) || active || failed || children[0] || null;
    const elapsedMs = authoritative
      ? Math.max(0, Number(terminal?.report?.budget?.elapsed_ms) || selected?.elapsedMs || 0)
      : (selected?.elapsedMs || 0);
    const completed = children.filter((child) => child.status === 'completed').length;
    const runningCount = children.filter((child) => !child.terminal).length;
    // responding: the parent's answer still streams; done: it settled;
    // waiting / synthesizing: children run / all finished, no answer yet.
    const parentStateKey = input.parentResponding === true
      ? 'responding'
      : (input.parentDone === true ? 'done' : (runningCount ? 'waiting' : 'synthesizing'));
    const childUsageTotal = children.reduce((sum, child) => (
      Number.isSafeInteger(child.usage?.total_tokens) ? sum + child.usage.total_tokens : sum
    ), 0);
    const totalTokens = Number.isSafeInteger(usage?.total_tokens)
      ? usage.total_tokens
      : (children.some((child) => Number.isSafeInteger(child.usage?.total_tokens)) ? childUsageTotal : null);
    const partialUsage = totalTokens != null && (usage?.partial === true || children.some((child) => child.usage?.partial === true)
      || (!Number.isSafeInteger(usage?.total_tokens)
        && children.some((child) => !['queued', 'rejected', 'skipped_budget'].includes(child.status)
          && !['rejected', 'capacity_unavailable'].includes(child.terminalReason) && !Number.isSafeInteger(child.usage?.total_tokens))));
    return {
      key: normalizeText(input.key, 200) || normalizeText(input.toolCallId, 200) || selected?.toolCallId || selected?.key || '',
      toolCallId: normalizeText(input.toolCallId, 200) || selected?.toolCallId || '',
      status,
      tone: toneForStatus(status),
      terminal: authoritative || input.detailsUnavailable === true
        || (children.length > 0 && children.every((child) => child.terminal)),
      authoritative,
      detailsUnavailable: input.detailsUnavailable === true,
      children,
      childCount: children.length,
      partialUsage,
      completedCount: completed,
      runningCount,
      parentStateKey,
      totalSteps: children.reduce((sum, child) => sum + (child.stepCount || 0), 0),
      totalTokens,
      selected,
      selectedKey: selected?.key || '',
      elapsedMs,
      usage,
      parentState: {
        responding: jt('chat.subagentMonitor.responding', 'Responding'),
        done: terminalCopy(selected?.terminalReason, status),
        waiting: jt('chat.subagentMonitor.waitingOnChild', 'Waiting on child'),
      }[parentStateKey] || jt('chat.subagentMonitor.synthesizingResults', 'Synthesizing results'),
      summaryLabel: terminal?.kind === 'batch' || children.length > 1 ? jt('chat.subagentMonitor.delegatedResearch', 'Delegated research') : (selected?.label || jt('chat.subagentMonitor.delegatedResearch', 'Delegated research')),
      statusCopy: terminalCopy(selected?.terminalReason, status),
    };
  }

  // The delegate call's own input names each helper's task and mode. It is untrusted model output: only the task
  // text (cut at 2000) and the mode are read. No call, or no readable input, gives no tasks (nothing is guessed).
  const parsedDelegates = new WeakMap(); // a delegate call's tasks, parsed once per call object
  function delegateTasks(list, key) {
    const call = list.find((m) => m?.kind === 'tool_use' && m.tool_call?.tool_name === 'delegate' && m.tool_call.call_id === key)?.tool_call;
    if (!call || parsedDelegates.has(call)) return call ? parsedDelegates.get(call) : [];
    let input = call.input;
    if (!input || typeof input !== 'object') try { input = JSON.parse(call.input_json); } catch (_error) { input = null; }
    const items = input && typeof input === 'object' ? (input.tasks ?? input.task ?? input.prompt) : null;
    const tasks = items == null ? [] : (Array.isArray(items) ? items : [items]).map((item) => ({
      prompt: normalizeText(item && typeof item === 'object' ? (item.task ?? item.prompt) : item, 2000),
      mode: item?.mode === 'write' ? 'write' : 'read',
    }));
    parsedDelegates.set(call, tasks);
    return tasks;
  }

  function buildMonitorFromMessages(messages, key, selectedKey, now, carryChildren) {
    const list = Array.isArray(messages) ? messages : [];
    let terminal = null;
    let toolCallId = '';
    let terminalMessageIndex = -1;
    let tooLarge = null;
    const steps = [];
    for (let messageIndex = 0; messageIndex < list.length; messageIndex += 1) {
      const message = list[messageIndex];
      for (const step of (Array.isArray(message?.agent_status_steps) ? message.agent_status_steps : [])) {
        const stepKey = normalizeText(step?.toolCallId || step?.tool_call_id || step?.childTaskId || step?.taskId, 200);
        if (!key || !stepKey || stepKey === key) steps.push(step);
      }
      for (const step of (Array.isArray(message?.agent_progress_snapshot) ? message.agent_progress_snapshot : [])) {
        const stepKey = normalizeText(step?.toolCallId || step?.tool_call_id || step?.childTaskId || step?.taskId, 200);
        if (!key || !stepKey || stepKey === key) steps.push(step);
      }
      const result = message?.tool_result;
      const report = extractTerminalReport(result?.metadata);
      const callId = normalizeText(result?.call_id, 200);
      if (report && (!key || callId === key || report.report?.task_id === key || report.report?.batch_id === key)) {
        terminal = report;
        toolCallId = callId;
        terminalMessageIndex = messageIndex;
      } else if (!report && result?.metadata?._externalized === true
        && (key ? callId === key : String(result?.tool_name || '') === 'delegate')) {
        // The sidecar's inline limit moved the whole report to a file the
        // renderer never reads: the delegation finished, its details did not arrive.
        tooLarge = { callId, isError: result.is_error === true };
        terminalMessageIndex = messageIndex;
      }
    }
    if (terminal) tooLarge = null;
    // The parent's answer after the report: "Responding" only while it still
    // streams; once it settled the delegation is simply done (HB-019).
    const parentAnswer = terminalMessageIndex >= 0 ? list.slice(terminalMessageIndex + 1).find((message) => (
      String(message?.role || '').toLowerCase() === 'assistant' && Boolean(normalizeText(message?.content, 1))
    )) : null;
    const parentResponding = Boolean(parentAnswer) && String(parentAnswer.status || '') === 'streaming';
    const monitor = buildMonitorViewModel({
      steps, terminal, key: key || toolCallId || tooLarge?.callId || '', toolCallId: toolCallId || tooLarge?.callId || '',
      selectedKey, now, parentResponding,
      parentDone: Boolean(parentAnswer) && !parentResponding,
      detailsUnavailable: tooLarge !== null, detailsFailed: tooLarge?.isError === true, carryChildren,
    });
    const tasks = monitor.childCount ? delegateTasks(list, monitor.key) : [];
    for (const child of monitor.children) { // a running helper has no prompt of its own: its call's task is it
      const task = tasks[child.ordinal - 1];
      if (task && !child.prompt) child.prompt = task.prompt;
      child.access = child.worktree ? 'write' : (task?.mode || '');
    }
    return monitor;
  }

  // What a repaint depends on: every model field but the clock ones (the tick
  // owns elapsed text). A transcript stands in by its length and live version:
  // a settled one never changes, a live one bumps its version on every change.
  function signatureState(monitor) {
    return {
      selected: monitor.selectedKey,
      status: monitor.status,
      tone: monitor.tone,
      terminal: monitor.terminal,
      detailsUnavailable: monitor.detailsUnavailable,
      parentState: monitor.parentState,
      usage: monitor.usage,
      children: monitor.children.map((child) => ({
        ...child, elapsedMs: 0, startedAt: 0, updatedAt: 0, transcript: child.transcript.length,
        activity: child.activity && { ...child.activity, transcript: child.activity.transcript_version },
      })),
    };
  }

  function formatElapsed(ms) {
    const seconds = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return `${minutes}m ${String(remainder).padStart(2, '0')}s`;
  }

  function formatTokens(value) {
    if (value === undefined || value === null || value === '') return jt('chat.subagentMonitor.tokensNotReported', 'Tokens not reported');
    const count = Number(value);
    if (!Number.isFinite(count) || count < 0) return jt('chat.subagentMonitor.tokensNotReported', 'Tokens not reported');
    if (count >= 1000000) return `${(count / 1000000).toFixed(count >= 10000000 ? 0 : 1)}m`;
    if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
    return String(Math.round(count));
  }

  return {
    buildMonitorFromMessages,
    buildMonitorViewModel,
    extractTerminalReport,
    formatElapsed,
    hasDelegationData,
    formatTokens,
    groupSteps,
    normalizeUsage,
    normalizeChildActivity,
    carryTranscript,
    selectLiveDelegationSteps,
    signatureState,
    terminalCopy,
    toneForStatus,
  };
});
