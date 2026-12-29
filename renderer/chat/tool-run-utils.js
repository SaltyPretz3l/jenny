/* renderer/chat/tool-run-utils.js owns tool runs (row 21) and the steps heading
 * (row 192): folding, grouping, summary sentence and state, toggle markup and
 * the member stamps the live patch lane reads back. tool-call-utils.js binds
 * it at factory time (vocabulary, i18n) and re-exports it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.toolRunUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createToolRunUtils(deps) {
    const {
      normalizeString, normalizeToolKind, normalizeToolStatus, getToolDisplayName,
      statusToneFor, formatToolDurationMs, escapeHtml: defaultEscapeHtml, jt, jtn,
    } = deps || {};
    if ([normalizeString, normalizeToolKind, normalizeToolStatus, getToolDisplayName, statusToneFor,
      formatToolDurationMs, jt, jtn].some((fn) => typeof fn !== 'function')) {
      throw new TypeError('tool-run-utils dependencies must be functions');
    }

    // ── Tool runs (row 21) ── Two or more consecutive steps fold into one
    // summary row; render and patch lanes both reduce through summarizeToolRun.
    const TOOL_RUN_VERB_BY_KIND = Object.freeze({
      Read: 'read',
      list_dir: 'list',
      Glob: 'search', Grep: 'search', knowledge_search: 'search',
      Edit: 'edit', Write: 'edit', Move: 'edit', delete_file: 'edit',
      Bash: 'run', python_execute: 'run',
      dataset_inspect: 'data', dataset_query: 'data', // row 238
      run_temp_script: 'run', web_search: 'web', fetch_url: 'fetch',
      wiki_search: 'wiki_search', wiki_read: 'wiki_read',
      git_status: 'git', git_log: 'git', git_diff: 'git', git_show: 'git',
      todo_write: 'checklist',
      browser: 'browser',
    });
    function toolRunVerb(name) {
      return TOOL_RUN_VERB_BY_KIND[normalizeToolKind(name)] || '';
    }
    // Rows that carry their own content (questions, plans, images, diagrams,
    // artifacts, spawned tasks, calendar blocks, notes rows, proposal cards) never fold into a run.
    const TOOL_RUN_UNFOLDABLE_TOOLS = new Set([
      'ask_user', 'exit_plan_mode', 'image_generate', 'mermaid_generate', 'create_artifact',
      'workspace_present', 'preview_test', 'session_spawn', 'delegate', 'subagent_run', 'subagent_batch', 'home', 'project_notes', 'memory', 'propose_git_action', 'propose_command', 'propose_helper_merge', 'propose_session', 'complete_session_handoff', 'report_findings', 'suggest_next_step',
    ]);
    // A step waiting on the user ends the run and stays its own open card.
    const TOOL_RUN_BREAK_STATUSES = new Set(['awaiting_approval', 'pending_user_input']);
    const TOOL_RUN_LIVE_STATUSES = new Set(['pending', 'queued', 'requested', 'approved', 'running', 'executing']);
    // Run statuses use the one-liner vocabulary (normalizeToolStatus) so the
    // render and patch lanes agree; an empty status is settled, not requested.
    function toolRunStatus(status) {
      return normalizeString(status) ? normalizeToolStatus(status) : '';
    }
    // "Failed" is the one-liner's error tone: a timeout, stop or denial reads
    // amber or muted on its own row, so it does not turn the run red either.
    function isToolRunMemberFailed(member, status) {
      // isError decides only for a member with no status word of its own.
      return statusToneFor(status) === 'error' || (member.isError === true && !status);
    }
    // A step that ended without running (denied, blocked, stopped, timed out) is said in its own
    // words after the sentence and is not counted in it. The status words are the one-liner's.
    const TOOL_RUN_NOT_RUN_BUCKET = Object.freeze({
      denied: 'denied', blocked: 'blocked', cancelled: 'stopped', interrupted: 'stopped', abandoned: 'stopped', timed_out: 'timedOut',
    });

    // Lines changed (row 206). One step's count, as stamped on its row: { additions, deletions }, '?'
    // (an edit that finished but has no count) or null (not an edit, or it did not finish or failed).
    const isLineCount = (value) => Number.isSafeInteger(value) && value >= 0;
    function toolRunMemberLines(tool, status, isError, counts) {
      if (counts && isLineCount(counts.additions) && isLineCount(counts.deletions)) return { additions: counts.additions, deletions: counts.deletions };
      const finished = toolRunStatus(status) === 'completed' && isError !== true;
      return finished && (counts || /^(Edit|Write)$/.test(normalizeToolKind(tool))) ? '?' : null;
    }
    // The sum over members, or null when none edited or any editing member has no count (never a short sum).
    function sumToolRunLines(list) {
      let additions = 0;
      let deletions = 0;
      let counted = false;
      for (const member of list) {
        const lines = member.lines;
        if (lines === '?') return null;
        if (lines && typeof lines === 'object') {
          additions += lines.additions;
          deletions += lines.deletions;
          counted = true;
        }
      }
      return counted ? { additions, deletions } : null;
    }
    function toolRunLinesStamp(lines) {
      if (lines === '?') return '?';
      return lines && typeof lines === 'object' ? `${lines.additions},${lines.deletions}` : '';
    }
    function parseToolRunLinesStamp(value) {
      if (value === '?') return '?';
      const match = /^(\d+),(\d+)$/.exec(String(value || ''));
      return match ? { additions: Number(match[1]), deletions: Number(match[2]) } : null;
    }
    // The patch lane's write: stamp (or clear) a member row's lines from the same reader the full render uses.
    function stampToolRunMemberLines(node, lines) {
      const stamp = toolRunLinesStamp(lines);
      if (stamp) node.setAttribute('data-ledger-lines', stamp); else node.removeAttribute('data-ledger-lines');
    }

    /**
     * Whether a step may join a run. A step ever gated stays its own row in an
     * Answers run (no jump when the approval resolves); under the steps heading
     * (scope 'ledger') it folds like any other, its answer on its own row.
     */
    function isToolRunFoldable({ toolName, status, approvalRequested, hasOwnContent, scope } = {}) {
      if ((approvalRequested && scope !== 'ledger') || hasOwnContent) return false;
      if (TOOL_RUN_UNFOLDABLE_TOOLS.has(normalizeString(toolName))) return false;
      return !TOOL_RUN_BREAK_STATUSES.has(toolRunStatus(status));
    }

    /**
     * Group roles ('member' | 'transparent' | 'break', breakBefore?) into runs
     * of two or more members. Transparent rows neither start nor break a run;
     * those between two members are its `interior`.
     */
    function groupToolRuns(entries) {
      const runs = [];
      let current = null;
      let pendingTransparent = [];
      const close = () => {
        if (current && current.members.length >= 2) runs.push(current);
        current = null;
        pendingTransparent = [];
      };
      (Array.isArray(entries) ? entries : []).forEach((entry, index) => {
        if (entry && entry.breakBefore) close();
        const role = entry && entry.role;
        if (role === 'member') {
          if (current) current.interior.push(...pendingTransparent);
          else current = { members: [], interior: [] };
          pendingTransparent = [];
          current.members.push(index);
        } else if (role === 'transparent') {
          if (current) pendingTransparent.push(index);
        } else {
          close();
        }
      });
      close();
      return runs;
    }

    function toolRunVerbPhrase(verb, count, toolLabel) {
      switch (verb) {
        case 'read': return jtn('chat.toolRun.read', count, null, 'read a file', 'read {count} files');
        case 'list': return jtn('chat.toolRun.list', count, null, 'listed a folder', 'listed {count} folders');
        case 'search': return jtn('chat.toolRun.search', count, null, 'searched once', 'searched {count} times');
        case 'edit': return jtn('chat.toolRun.edit', count, null, 'edited a file', 'edited {count} files');
        case 'run': return jtn('chat.toolRun.run', count, null, 'ran a command', 'ran {count} commands');
        case 'web': return jtn('chat.toolRun.web', count, null, 'searched the web', 'searched the web {count} times');
        case 'fetch': return jtn('chat.toolRun.fetch', count, null, 'fetched a page', 'fetched {count} pages');
        case 'wiki_search': return jtn('chat.toolRun.wikiSearch', count, null, 'searched Wikipedia', 'searched Wikipedia {count} times');
        case 'wiki_read': return jtn('chat.toolRun.wikiRead', count, null, 'read a Wikipedia article', 'read {count} Wikipedia articles');
        case 'git': return jtn('chat.toolRun.git', count, null, 'checked Git', 'checked Git {count} times');
        case 'data': return jtn('chat.toolRun.data', count, null, 'looked at data once', 'looked at data {count} times');
        case 'checklist': return jtn('chat.toolRun.checklist', count, null, 'updated the checklist', 'updated the checklist {count} times');
        case 'browser': return jtn('browserUse.row.run', count, null, 'took a browser step', 'took {count} browser steps');
        default: return jtn('chat.toolRun.used', count, { tool: toolLabel }, 'used {tool}', 'used {tool} {count} times');
      }
    }

    /**
     * Reduce run members to the summary model. members: [{ tool, toolLabel,
     * status, isError, durationMs, label, startedAtMs }].
     */
    function summarizeToolRun(members, scope) {
      const list = Array.isArray(members) ? members.filter(Boolean) : [];
      const verbs = new Map();
      const notRun = { denied: 0, blocked: 0, stopped: 0, timedOut: 0 };
      const notRunTools = { denied: [], blocked: [] };
      let failedCount = 0, neverRan = false;
      let durationMs = 0;
      let liveMember = null;
      let doneCount = 0;
      list.forEach((member) => {
        const status = toolRunStatus(member.status);
        const ms = Number(member.durationMs);
        if (Number.isFinite(ms) && ms > 0) durationMs += ms;
        // A step a patch moved to an approval wait is not done: the next
        // structural render splits it out of the run. A step in flight or
        // waiting is not in the sentence.
        if (isToolRunLiveStatus(status) || TOOL_RUN_BREAK_STATUSES.has(status)) {
          liveMember = member;
          return;
        }
        doneCount += 1;
        const bucket = scope === 'ledger' ? TOOL_RUN_NOT_RUN_BUCKET[status] : ''; // an Answers run counts every step, as it did
        if (bucket) {
          notRun[bucket] += 1;
          notRunTools[bucket]?.push(normalizeString(member.toolLabel) || getToolDisplayName(member.tool));
          // A command that was stopped, or that ran into its own time limit (member.ran), did run.
          neverRan = neverRan || toolRunVerb(member.tool) !== 'run' || !(bucket === 'stopped' || (bucket === 'timedOut' && member.ran === true));
          return;
        }
        const verb = toolRunVerb(member.tool);
        const toolLabel = normalizeString(member.toolLabel) || getToolDisplayName(member.tool);
        const key = verb || `used:${toolLabel}`;
        const entry = verbs.get(key) || { verb, toolLabel, count: 0, files: new Set() };
        // Edits count files, not steps (as the reply's "N files changed" does); a step with no known file counts.
        const file = verb === 'edit' ? normalizeString(member.path).replace(/\\/g, '/') : '';
        if (!file || !entry.files.has(file)) entry.count += 1;
        if (file) entry.files.add(file);
        verbs.set(key, entry);
        if (isToolRunMemberFailed(member, status)) failedCount += 1;
      });
      const notRunCount = notRun.denied + notRun.blocked + notRun.stopped + notRun.timedOut;
      const last = list[list.length - 1];
      const phrases = Array.from(verbs.values()).map((entry) => toolRunVerbPhrase(entry.verb, entry.count, entry.toolLabel));
      const joined = phrases.join(jt('chat.toolRun.separator', ', '));
      // Only commands that were cut short: they ran, so the sentence says it, not "Nothing ran" beside a count.
      const cutShort = joined || neverRan || !notRunCount ? '' : notRun.stopped ? 'stopped' : 'timedOut';
      const commands = cutShort ? notRun[cutShort] : 0;
      if (cutShort) notRun[cutShort] = 0;
      return {
        memberCount: list.length,
        sentence: joined ? joined.charAt(0).toLocaleUpperCase() + joined.slice(1)
          : cutShort === 'timedOut' ? jtn('chat.toolRun.commandTimedOut', commands, { count: commands }, '{count} command timed out', '{count} commands timed out')
          : cutShort ? jtn('chat.toolRun.commandStopped', commands, { count: commands }, '{count} command stopped', '{count} commands stopped')
            : (notRunCount > 0 ? jt('chat.toolRun.nothingRan', 'Nothing ran') : ''),
        failedCount,
        notRun, notRunTools,
        notRunCount,
        drawn: doneCount > 0,
        lines: sumToolRunLines(list),
        lastFailed: !liveMember && Boolean(last) && isToolRunMemberFailed(last, toolRunStatus(last.status)),
        live: Boolean(liveMember),
        liveLabel: liveMember ? (normalizeString(liveMember.label) || normalizeString(liveMember.toolLabel)) : '',
        liveStartedAtMs: liveMember ? Number(liveMember.startedAtMs) || 0 : 0,
        doneCount,
        durationMs,
      };
    }

    function toolRunState(summary) {
      if (summary && summary.live) return 'live';
      return summary && summary.lastFailed ? 'failed' : 'ok';
    }

    function formatToolRunDuration(ms) {
      const value = Number(ms);
      if (!(Number.isFinite(value) && value >= 10000)) return formatToolDurationMs(value);
      if (value < 60000) return `${Math.round(value / 1000)}s`;
      const totalSeconds = Math.round(value / 1000);
      return `${Math.floor(totalSeconds / 60)}m ${String(totalSeconds % 60).padStart(2, '0')}s`;
    }

    function buildElapsedMarkup(startedAtMs, helpers, esc) {
      const clock = globalThis.rendererTurnElapsedClock
        || (typeof require === 'function' ? require('./renderer-turn-elapsed-clock') : null);
      const now = helpers && typeof helpers.now === 'function' ? helpers.now() : Date.now();
      return startedAtMs > 0 && clock && typeof clock.formatElapsedLabel === 'function'
        ? `<span class="tool-result-duration" data-turn-elapsed="true" data-elapsed-started-at="${esc(startedAtMs)}" data-elapsed-running="true">${esc(clock.formatElapsedLabel(Math.max(0, now - startedAtMs)))}</span>`
        : '';
    }

    // Row 206 C5: the words the turn's clock allows now (helpers.hold: { scope, slot, immediate }); both lanes ask.
    function holdWords(model, helpers) {
      const hold = helpers && helpers.hold;
      return hold ? (globalThis.rendererTurnWordsClock?.holdRunWords?.(model, hold) || model) : model;
    }

    function buildToolRunFailedMarkup(model, esc) {
      return model.failedCount > 0
        ? `<span class="tool-run-failed">${esc(jt('chat.toolRun.failed', '{count} failed', { count: model.failedCount }))}</span>`
        : '';
    }

    // The words for steps that ended without running, after the sentence: "1 denied", "2 timed out".
    function buildToolRunNotRunMarkup(notRun, esc, tools) {
      const count = (key) => ({ count: notRun[key] });
      // A denied or blocked count names its tools: the sentence beside it names only the steps that ran.
      const named = (key, words) => (tools?.[key]?.length
        ? jt('chat.toolRun.notRunTools', '{words}: {tools}', { words, tools: [...new Set(tools[key])].join(jt('chat.toolRun.separator', ', ')) }) : words);
      return [['denied', () => jt('chat.toolRun.denied', '{count} denied', count('denied'))],
        ['blocked', () => jt('chat.toolRun.blocked', '{count} blocked', count('blocked'))],
        ['stopped', () => jt('chat.toolRun.stopped', '{count} stopped', count('stopped'))],
        ['timedOut', () => jt('chat.toolRun.timedOut', '{count} timed out', count('timedOut'))]]
        .filter(([key]) => notRun && notRun[key] > 0)
        .map(([key, words]) => `<span class="tool-run-notrun" data-not-run="${key}">${esc(named(key, words()))}</span>`)
        .join(' ');
    }

    // Lines changed and folded thought count sit outside the sentence so a narrow row never cuts them.
    function buildToolRunLinesMarkup(lines, esc) {
      if (!lines || typeof lines !== 'object' || !(lines.additions + lines.deletions > 0)) return '';
      return `<span class="tool-run-lines"><span class="tool-run-lines-add">+${esc(lines.additions)}</span> <span class="tool-run-lines-del">\u2212${esc(lines.deletions)}</span></span>`;
    }
    const buildToolRunThoughtsMarkup = (count, esc) => (count > 0
      ? `<span class="tool-run-thoughts">${esc(jtn('chat.toolRun.thoughts', count, { count }, '· {count} thought', '· {count} thoughts'))}</span>` : '');

    function buildLedgerToggleMarkup(model, metaMarkup, esc) {
      return [
        `<span class="tool-run-summary" title="${esc(model.sentence)}">${esc(model.sentence)}</span>`,
        buildToolRunLinesMarkup(model.lines, esc),
        buildToolRunFailedMarkup(model, esc),
        buildToolRunNotRunMarkup(model.notRun, esc, model.notRunTools),
        buildToolRunThoughtsMarkup(model.thoughtCount, esc),
        `<span class="tool-call-status-cluster">${metaMarkup}<span class="tool-call-disclosure inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span></span>`,
      ].filter(Boolean).join(' ');
    }

    /**
     * Inner markup of the summary row's toggle, in the one-liner grammar:
     * dot · sentence (or the live step, shimmering) · failed count · meta · caret.
     * While live, the meta carries a ticking elapsed node for the running step
     * (renderer-turn-elapsed-clock scans [data-turn-elapsed]). With helpers.scope
     * 'ledger' (under the steps heading) it is the heading's shape instead.
     */
    function buildToolRunToggleInner(summary, helpers) {
      const esc = helpers && typeof helpers.escapeHtml === 'function' ? helpers.escapeHtml : defaultEscapeHtml;
      const model = summary || {};
      const ledger = Boolean(helpers && helpers.scope === 'ledger');
      let metaMarkup;
      if (model.live) {
        const done = !ledger && model.doneCount > 0
          ? `<span class="tool-call-meta">${esc(jt('chat.toolRun.done', '{count} done', { count: model.doneCount }))}</span>`
          : '';
        metaMarkup = [done, buildElapsedMarkup(model.liveStartedAtMs, helpers, esc)].filter(Boolean).join(' ');
      } else {
        const duration = formatToolRunDuration(model.durationMs);
        metaMarkup = duration ? `<span class="tool-result-duration">${esc(duration)}</span>` : '';
      }
      // A run line none of whose steps has finished (steps started together) names the step in flight, never nothing;
      // skip the words clock until a step ends so the transient live label is never held over the first finished sentence.
      if (ledger) return buildLedgerToggleMarkup(!model.sentence && model.live ? { ...model, sentence: model.liveLabel } : holdWords(model, helpers), metaMarkup, esc);
      const state = toolRunState(model);
      const tone = state === 'live' ? 'active' : (state === 'failed' ? 'error' : 'ok');
      const text = model.live && model.liveLabel ? model.liveLabel : model.sentence;
      return `<span class="status-dot status-dot--${tone}" aria-hidden="true"></span>` + [
        `<span class="tool-run-summary${model.live ? ' shimmer-active' : ''}" title="${esc(text)}">${esc(text)}</span>`,
        buildToolRunFailedMarkup(model, esc),
        `<span class="tool-call-status-cluster">${metaMarkup}<span class="tool-call-disclosure inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span></span>`,
      ].filter(Boolean).join(' ');
    }

    // Member rows carry their descriptor as data-run-* attributes (data-ledger-*
    // under the steps heading): the row-list builder writes them and the live
    // patch lane reads them back.
    function buildToolRunMemberAttributes(member, escapeHtml, prefix = 'run') {
      const esc = typeof escapeHtml === 'function' ? escapeHtml : defaultEscapeHtml;
      const model = member || {};
      const p = prefix === 'ledger' ? 'ledger' : 'run';
      const lines = p === 'ledger' ? toolRunLinesStamp(model.lines) : '';
      return `data-${p}-member="step" data-${p}-tool="${esc(model.tool)}" data-${p}-tool-label="${esc(model.toolLabel)}"`
        + (model.path ? ` data-${p}-path="${esc(model.path)}"` : '')
        + ` data-${p}-label="${esc(model.label)}" data-${p}-duration-ms="${esc(String(Number(model.durationMs) || 0))}"`
        + (p === 'ledger' && model.ran ? ' data-ledger-ran="true"' : '')
        + (lines ? ` data-ledger-lines="${esc(lines)}"` : '');
    }

    function readToolRunMemberAttributes(node, prefix = 'run') {
      const p = prefix === 'ledger' ? 'ledger' : 'run';
      return {
        tool: node.getAttribute(`data-${p}-tool`) || '',
        toolLabel: node.getAttribute(`data-${p}-tool-label`) || '',
        label: node.getAttribute(`data-${p}-label`) || '',
        path: node.getAttribute(`data-${p}-path`) || '',
        durationMs: Number(node.getAttribute(`data-${p}-duration-ms`)) || 0,
        ran: node.getAttribute('data-ledger-ran') === 'true',
        ...(p === 'ledger' ? { lines: parseToolRunLinesStamp(node.getAttribute('data-ledger-lines')) } : {}),
      };
    }

    // ── Steps heading (row 192; Thinking, Everything) ── One heading per turn
    // decides which flat rows are in view (data-ledger-show); text stays put and
    // the steps between notes fold into run lines (C15). Render, toggles and
    // patch lane share these reducers.

    // What a closed heading keeps in view: pinned rows always; with no text everything folds (but the first finished opening
    // thought while options.drawn is false); with text, run lines, lone steps, finished thoughts and an open run's rows stay.
    function workLedgerTail(members, options) {
      const list = Array.isArray(members) ? members : [];
      const tail = list.map((member) => Boolean(member && member.pinned));
      if (options && options.drawn === false) {
        const firstStep = list.findIndex((member) => member && member.kind === 'step');
        const thoughts = list.slice(0, firstStep < 0 ? list.length : firstStep);
        if (thoughts[0] && thoughts[0].reasoning) {
          const first = thoughts.findIndex((member) => member && member.reasoning && !member.streaming);
          if (first >= 0) tail[first] = true;
        }
        return tail;
      }
      if (!list.some((member) => member && member.text)) return tail;
      list.forEach((member, index) => {
        if (member) tail[index] ||= member.kind !== 'note' || Boolean(member.inRun) || Boolean(member.reasoning && !member.streaming);
      });
      return tail;
    }

    // A member in view, nested one indent in (a step of an opened run line), or on the turn's edge (a closed heading
    // only nests). The row says so itself: a rule that looked for the heading restyled the whole turn per row (row 268).
    function workLedgerShow(member, expanded) {
      if (expanded) return { show: member.kind !== 'run', nested: false, edge: false };
      const open = Boolean(member.inRun && member.runExpanded && member.tail);
      return { show: member.inRun ? open : Boolean(member.tail), nested: open, edge: !open };
    }

    // Re-derives a member row's view from its stamps; true when one changed.
    function applyWorkLedgerShow(node, expanded, tail = node.getAttribute('data-ledger-tail') === 'true') {
      const view = workLedgerShow({ kind: node.getAttribute('data-ledger-member'), tail, inRun: node.hasAttribute('data-run-member'),
        runExpanded: node.getAttribute('data-run-expanded') === 'true' }, expanded);
      let changed = false;
      for (const [name, on] of [['data-ledger-tail', tail], ['data-ledger-show', view.show], ['data-ledger-nested', view.nested], ['data-ledger-edge', view.edge]]) {
        if (on === (node.getAttribute(name) === 'true')) continue;
        if (on) node.setAttribute(name, 'true'); else node.removeAttribute(name);
        changed = true;
      }
      return changed;
    }

    /**
     * The heading model for a turn's steps (summarizeToolRun members).
     * context: { live, failed, startedAtMs }. state: live | waiting | ok | failed.
     */
    function summarizeWorkLedger(steps, context) {
      const ctx = context || {};
      const list = Array.isArray(steps) ? steps.filter(Boolean) : [];
      const summary = summarizeToolRun(list, 'ledger');
      const live = ctx.live === true;
      const waiting = live && list.some((member) => TOOL_RUN_BREAK_STATUSES.has(toolRunStatus(member.status)));
      const state = live ? (waiting ? 'waiting' : 'live') : (ctx.failed === true ? 'failed' : 'ok');
      // The heading is drawn once a step has ended; a settled turn always draws it.
      return { ...summary, state, drawn: summary.drawn || !live, startedAtMs: Number(ctx.startedAtMs) || 0, thoughtCount: Number(ctx.thoughtCount) || 0 };
    }

    function workLedgerToggleTitle(expanded) {
      return expanded ? jt('chat.workLedger.hideSteps', 'Hide the steps') : jt('chat.workLedger.showSteps', 'Show every step');
    }

    /**
     * Inner markup of the heading's toggle: the sentence of the steps that
     * have finished (never a step in flight or waiting), lines changed, failed
     * count, the words for steps that did not run, time, caret. While the turn
     * runs the time is a ticking elapsed node (renderer-turn-elapsed-clock),
     * once settled the steps' total.
     */
    function buildWorkLedgerToggleInner(model, helpers) {
      const esc = helpers && typeof helpers.escapeHtml === 'function' ? helpers.escapeHtml : defaultEscapeHtml;
      const ledger = model || {};
      let metaMarkup;
      if (ledger.state === 'live' || ledger.state === 'waiting') {
        metaMarkup = buildElapsedMarkup(ledger.startedAtMs, helpers, esc);
      } else {
        const duration = formatToolRunDuration(ledger.durationMs);
        metaMarkup = duration ? `<span class="tool-result-duration">${esc(duration)}</span>` : '';
      }
      // A heading that is not drawn yet has no words to hold; where it shows (Everything) it names the step in flight.
      return buildLedgerToggleMarkup(ledger.drawn === false ? { ...ledger, sentence: ledger.liveLabel } : holdWords(ledger, helpers), metaMarkup, esc);
    }

    // ── Steps heading rows (row 192): which rows of a turn are its work, and the heading row itself ──
    const LEDGER_NOTE_PHASES = new Set(['commentary', 'intermediate']);
    const LEDGER_STOP_STATES = new Set(['cancelled', 'interrupted', 'abandoned']);

    // What one entry is to the heading: a 'step' (a tool row), a 'note'
    // (thinking, an orphan result, an approval row, mid-turn text: pinned, C15),
    // 'prose' (text with no phase: a note only before the last step), or null
    // (the answer, an error card, anything else that is not the work).
    function describeLedgerEntry(entry, host) {
      const { normalizeId, readMarkupAttribute } = host;
      const row = entry.row;
      const kind = normalizeId(row && row.kind);
      if (kind === 'tool_call' || kind === 'tool_step') {
        const tool = host.readToolEntry(entry);
        const rowKey = readMarkupAttribute(tool.toolTag, 'data-tool-row-key');
        // A row the user opened (or search revealed) stays in view, so opening one never folds it away.
        const opened = Boolean(rowKey) && host.getExpansion(rowKey) === true;
        return {
          kind: 'step',
          // A step waiting for an answer is not held in view: its card is in the dock (row 206 C11).
          pinned: opened || (!isToolRunFoldable({ ...tool.fold, scope: 'ledger' }) && toolRunStatus(tool.fold.status) !== 'awaiting_approval'),
          status: tool.fold.status,
          member: tool.member,
          startedAtMs: Number(tool.payload.running_started_at_ms) || 0,
        };
      }
      if (kind === 'approval_gap') {
        const empty = entry.markup.slice(0, entry.markup.indexOf('>') + 1).includes('data-row-visually-empty="true"');
        const status = readMarkupAttribute(entry.markup, 'data-approval-status');
        // An open card (or one paused for Resume, or one stored for the owner) is always in view; an answered one renders empty.
        return { kind: 'note', empty, pinned: empty || status === 'pending' || status === 'paused' || status === 'parked' };
      }
      if (kind === 'reasoning') return { kind: 'note', reasoning: true, streaming: readMarkupAttribute(entry.markup, 'data-reasoning-status') === 'streaming' };
      if (kind === 'tool_result') return { kind: 'note' };
      if (kind === 'assistant_text') {
        const phase = normalizeId(row.assistant_phase);
        if (phase === 'final_answer' || /^[^>]*data-assistant-lead-in="true"/.test(entry.markup)) return null;
        const text = !/^[^>]*data-row-visually-empty="true"/.test(entry.markup);
        return { kind: LEDGER_NOTE_PHASES.has(phase) ? 'note' : 'prose', text, pinned: text };
      }
      return null;
    }

    // A settled turn reads failed or stopped with an error card, or when it ends on a stopped step with no reply after it.
    function isLedgerTurnFailed(entries, lastStepStatus, lastStepIndex, normalizeId) {
      const rowOf = (entry) => entry.row || {};
      if (entries.some((entry) => normalizeId(rowOf(entry).kind) === 'system_notice'
        && normalizeId(rowOf(entry).payload && rowOf(entry).payload.subkind) === 'assistant_error')) return true;
      const answered = entries.some((entry, index) => index > lastStepIndex && normalizeId(rowOf(entry).kind) === 'assistant_text');
      return !answered && LEDGER_STOP_STATES.has(normalizeId(lastStepStatus).toLowerCase());
    }

    // The running heading's elapsed anchor: the earliest step start or message time of the work.
    function ledgerStartedAtMs(entries, memberIndexes, descriptors, messageById, normalizeId) {
      let earliest = 0;
      const consider = (ms) => { if (ms > 0 && (!earliest || ms < earliest)) earliest = ms; };
      for (const index of memberIndexes) {
        consider(descriptors[index].startedAtMs || 0);
        const message = messageById && typeof messageById.get === 'function'
          ? messageById.get(normalizeId(entries[index].row && entries[index].row.primary_message_id)) : null;
        consider(Date.parse(String(message && message.timestamp || '')) || 0);
      }
      return earliest;
    }

    // The heading row, emitted first; members are stamped data-ledger-*. Only a whole turn of the projected chat timeline
    // gets one (turnId + projectionContext). `runs`: groupToolRuns runs with `expanded`; their summary rows get runStamps.
    function buildWorkLedger(entries, renderOptions, messageById, host, runs = []) {
      const { normalizeId, escapeHtml, getExpansion } = host;
      const view = normalizeId(renderOptions.transcriptView);
      const turnId = normalizeId(renderOptions.turnId);
      if (view === 'answers' || !turnId || !renderOptions.projectionContext) return null;
      const descriptors = entries.map((entry) => describeLedgerEntry(entry, host));
      const lastStep = descriptors.reduce((last, descriptor, index) => (descriptor && descriptor.kind === 'step' ? index : last), -1);
      if (lastStep < 0) return null;
      const memberIndexes = descriptors.reduce((list, descriptor, index) => {
        if (descriptor && (descriptor.kind !== 'prose' || index < lastStep)) list.push(index);
        return list;
      }, []);
      const members = memberIndexes.map((index) => ({ ...descriptors[index], kind: descriptors[index].kind === 'step' ? 'step' : 'note' }));
      const live = renderOptions.turnLive === true;
      const startedAtMs = live ? ledgerStartedAtMs(entries, memberIndexes, descriptors, messageById, normalizeId) : 0;
      const thoughtCount = members.some((member) => member.text) ? 0 : members.filter((member) => member.reasoning && !member.streaming).length;
      const model = summarizeWorkLedger(members.filter((member) => member.kind === 'step').map((member) => member.member), {
        live, startedAtMs, thoughtCount, failed: !live && isLedgerTurnFailed(entries, descriptors[lastStep].status, lastStep, normalizeId),
      });
      const key = host.buildToolRowKey({ sessionId: renderOptions.sessionId, turnId, rowId: 'work_ledger' });
      const override = getExpansion(key);
      const expanded = override === undefined ? view === 'everything' : override === true;
      const runOf = new Map();
      runs.forEach((run) => [...run.members, ...run.interior].forEach((index) => runOf.set(index, run)));
      // List order: a run line sits right before its first step.
      const rows = [];
      memberIndexes.forEach((index, position) => {
        const run = runOf.get(index);
        if (run && run.members[0] === index) rows.push({ kind: 'run', run });
        rows.push({ ...members[position], index, inRun: Boolean(run), runExpanded: Boolean(run && run.expanded) });
      });
      const tail = workLedgerTail(rows, { drawn: model.drawn });
      // Said once (owner 2026-12-25): a settled turn drops the line of its only run, or of a first one the heading already words.
      const sep = jt('chat.toolRun.separator', ', ');
      if (!live) rows.forEach(({ kind, run }, at) => {
        if (kind !== 'run' || run.expanded) return;
        const line = summarizeToolRun(run.members.map((index) => descriptors[index].member), 'ledger');
        const first = () => !rows.slice(0, at).some((above, i) => tail[i] && !above.text && !above.empty)
          && !line.failedCount && !line.notRunCount && `${model.sentence}${sep}`.startsWith(`${line.sentence}${sep}`);
        if (line.memberCount === model.memberCount || first()) tail[at] = false;
      });
      const stampByIndex = new Map();
      const runStamps = new Map();
      rows.forEach((row, position) => {
        const shown = workLedgerShow({ ...row, tail: tail[position] }, expanded);
        const attrs = [row.kind === 'step'
          ? buildToolRunMemberAttributes(row.member, escapeHtml, 'ledger') : `data-ledger-member="${row.kind}"`];
        const flags = { pin: row.pinned, tail: tail[position], ...shown };
        for (const name of Object.keys(flags)) if (flags[name]) attrs.push(`data-ledger-${name}="true"`);
        if (row.kind === 'run') runStamps.set(row.run.members[0], attrs.join(' '));
        else stampByIndex.set(row.index, attrs.join(' '));
      });
      const rowId = `${turnId}:work_ledger`;
      const expandedText = expanded ? 'true' : 'false';
      const hold = live && host.wordsHold ? { ...host.wordsHold, slot: 'heading' } : null;
      const startedAttr = (startedAtMs > 0 ? ` data-ledger-started-at="${escapeHtml(String(startedAtMs))}"` : '')
        + (hold ? ` data-ledger-scope="${escapeHtml(hold.scope)}"` : '');
      return {
        stampByIndex,
        runStamps,
        rowId,
        markup: `<div class="chat-row" data-row-id="${escapeHtml(rowId)}" data-row-kind="work_ledger" data-ledger-expanded="${expandedText}" data-ledger-state="${model.state}" data-ledger-drawn="${model.drawn}"${startedAttr}>`
          + `<div class="tool-run-row work-ledger" data-tool-run-state="${model.state === 'failed' ? 'ok' : model.state}">`
          + `<div class="tool-run-toggle" role="button" tabindex="0" data-tool-run-toggle="true" data-tool-run-key="${escapeHtml(key)}" aria-expanded="${expandedText}" title="${escapeHtml(workLedgerToggleTitle(expanded))}">`
          + `${buildWorkLedgerToggleInner(model, { escapeHtml, hold })}</div></div></div>`,
      };
    }

    // The summary row and member rows of one run inside a .turn-row-list.
    function getToolRunRows(scope, runId) {
      if (!runId || typeof scope?.querySelectorAll !== 'function') return [];
      return Array.from(scope.querySelectorAll('.chat-row[data-run-id]'))
        .filter((node) => node.getAttribute('data-run-id') === runId);
    }

    function isToolRunLiveStatus(status) {
      return TOOL_RUN_LIVE_STATUSES.has(toolRunStatus(status));
    }

    return {
      isToolRunFoldable, groupToolRuns, summarizeToolRun, toolRunState, toolRunVerb, formatToolRunDuration,
      buildToolRunToggleInner, buildToolRunMemberAttributes, readToolRunMemberAttributes, getToolRunRows, isToolRunLiveStatus,
      workLedgerTail, workLedgerShow, applyWorkLedgerShow, summarizeWorkLedger, workLedgerToggleTitle, buildWorkLedgerToggleInner, buildWorkLedger,
      toolRunMemberLines, stampToolRunMemberLines,
    };
  }

  return { createToolRunUtils };
});
