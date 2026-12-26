/* renderer/chat/renderer-stream-activity-typed.js - what the activity row's typed state reads as, and who hears it change (UMD) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererStreamActivityTyped = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || ((k, d, p) => p ? d.replace(/\{(\w+)\}/g, (m, n) => String(p[n] ?? m)) : d);
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || ((k, count, params, one, other) => jt.call(null, k, count === 1 ? one : other, params));
  /* The activity row (renderer-stream-activity-row.js) owns the tracked entries.
     The timeline sprite reads their typed state (tool-input drafting,
     compaction, a wait) from here instead of from the row's DOM: a frozen
     snapshot per stream, and a callback that fires only when that snapshot's
     tuple changes, never on a heartbeat or an elapsed-time tick. */

  const CHECKLIST_VALUE_MAX_CHARS = 300;
  const CHECKLIST_KEY_MAX_CHARS = 32;
  const JSON_ESCAPES = { n: ' ', r: ' ', t: ' ', b: '', f: '' };

  // Incremental reader for a checklist call's streaming JSON arguments. It
  // carries string/escape state across deltas, so keys and escapes split at
  // any byte, any JSON whitespace, and "content" text inside an item's own
  // value are all read correctly. Each watched key keeps a bounded decoded
  // value (the newest occurrence) and a count of how many values began.
  function createChecklistScanner(watchedKeys) {
    return {
      watched: new Set(watchedKeys),
      inString: false,
      escape: null,
      valueKey: '',
      text: '',
      candidateKey: '',
      pendingValueKey: '',
      counts: Object.create(null),
      values: Object.create(null),
    };
  }

  function appendScannedText(scanner, decoded) {
    if (scanner.valueKey) {
      const current = scanner.values[scanner.valueKey];
      if (current.length < CHECKLIST_VALUE_MAX_CHARS) {
        scanner.values[scanner.valueKey] = (current + decoded).slice(0, CHECKLIST_VALUE_MAX_CHARS);
      }
    } else if (scanner.text.length < CHECKLIST_KEY_MAX_CHARS) {
      scanner.text += decoded;
    }
  }

  function scanEscapeChar(scanner, ch) {
    if (scanner.escape === '') {
      if (ch === 'u') {
        scanner.escape = 'u';
        return;
      }
      scanner.escape = null;
      appendScannedText(scanner, Object.prototype.hasOwnProperty.call(JSON_ESCAPES, ch) ? JSON_ESCAPES[ch] : ch);
      return;
    }
    scanner.escape += ch;
    if (scanner.escape.length < 5) return;
    const code = parseInt(scanner.escape.slice(1), 16);
    scanner.escape = null;
    if (Number.isFinite(code)) appendScannedText(scanner, String.fromCharCode(code));
  }

  function scanStringChar(scanner, ch) {
    if (scanner.escape !== null) {
      scanEscapeChar(scanner, ch);
    } else if (ch === '\\') {
      scanner.escape = '';
    } else if (ch === '"') {
      scanner.inString = false;
      // A finished non-value string is a key only if a colon follows it.
      scanner.candidateKey = scanner.valueKey ? '' : scanner.text;
      scanner.valueKey = '';
    } else {
      appendScannedText(scanner, ch);
    }
  }

  function scanStructuralChar(scanner, ch) {
    if (ch === '"') {
      scanner.inString = true;
      scanner.text = '';
      scanner.valueKey = scanner.pendingValueKey;
      scanner.pendingValueKey = '';
      if (scanner.valueKey) {
        scanner.counts[scanner.valueKey] = (scanner.counts[scanner.valueKey] || 0) + 1;
        scanner.values[scanner.valueKey] = '';
      }
      return;
    }
    if (/\s/.test(ch)) return;
    scanner.pendingValueKey = ch === ':' && scanner.watched.has(scanner.candidateKey) ? scanner.candidateKey : '';
    scanner.candidateKey = '';
  }

  function scanChecklistArguments(scanner, argumentsDelta) {
    for (const ch of String(argumentsDelta || '')) {
      if (scanner.inString) scanStringChar(scanner, ch);
      else scanStructuralChar(scanner, ch);
    }
  }

  function checklistValue(scanner, key) {
    return scanner ? String(scanner.values[key] || '').replace(/\s+/g, ' ').trim() : '';
  }

  function checklistCount(scanner, key) {
    return scanner ? scanner.counts[key] || 0 : 0;
  }

  function normalizeId(value) {
    return String(value == null ? '' : value).trim();
  }

  // The tuple the sprite derives from. Checklist tools name the list work;
  // `waitState` is the waiting line's own classification ('stuck' or not).
  function readTypedActivity(entry) {
    const typed = entry && entry.typed;
    if (!typed) return null;
    return Object.freeze({
      kind: typed.kind,
      toolName: typed.kind === 'tool_input' ? typed.toolName : '',
      checklist: typed.checklist === true,
      waitState: typed.kind === 'waiting' ? typed.waitState : '',
    });
  }

  function typedActivityKey(entry) {
    const activity = readTypedActivity(entry);
    return activity ? [activity.kind, activity.toolName, activity.checklist, activity.waitState].join('\n') : '';
  }

  function createTypedActivityTracker(tracked) {
    const listeners = new Set();
    // entry -> the key its listeners last heard.
    const announced = new WeakMap();

    function announce(streamId, entry, key) {
      if (key) announced.set(entry, key);
      else announced.delete(entry);
      for (const listener of [...listeners]) {
        try { listener({ streamId, sessionId: entry.sessionId }); } catch (_error) { /* affordance only */ }
      }
    }

    return {
      // After an event settled: announce the stream's typed state if it changed.
      sync(streamId) {
        const entry = tracked.get(streamId);
        if (!entry) return;
        const key = typedActivityKey(entry);
        if (key !== (announced.get(entry) || '')) announce(streamId, entry, key);
      },
      // The entry is leaving the tracker: a typed state that was heard ends.
      release(streamId, entry) {
        if (announced.get(entry)) announce(streamId, entry, '');
      },
      queries: {
        getTypedActivity: (streamId) => readTypedActivity(tracked.get(normalizeId(streamId))),
        onTypedActivityChange(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      },
    };
  }

  function applyPrefill(entry, payload, timestamp) {
    const p = payload.progress;
    if (!p || p.sessionId !== payload.sessionId || p.requestId !== payload.streamId) return false;
    if (p.state === 'start') {
      entry.prefill = { attemptId: p.attemptId, sequence: p.sequence, startedAt: timestamp, closed: false };
      entry.typed = null;
      return true;
    }
    const previous = entry.prefill;
    if (!previous || previous.closed || previous.attemptId !== p.attemptId || p.sequence <= previous.sequence) return true;
    previous.sequence = p.sequence;
    if (p.state !== 'sample' || ![p.total, p.cached, p.processed].every(Number.isSafeInteger)
        || p.cached < 0 || p.processed < p.cached || p.processed > p.total || p.total <= 0 || p.total > 1048576) {
      previous.closed = true;
      entry.typed = null;
      return true;
    }
    entry.typed = { kind: 'prefill', ...p, startedAt: previous.startedAt };
    entry.armed = true;
    return true;
  }

  const TASK_BOARD_NAMES = {
    add: jt('chat.streamActivity.addingTask', 'Adding a task'),
    update: jt('chat.streamActivity.updatingTask', 'Updating a task'),
    complete: jt('chat.streamActivity.completingTask', 'Completing a task'),
    list: jt('chat.streamActivity.readingTaskBoard', 'Reading the task board'),
  };

  // Name + label for a typed tool_input row. Checklist tools say what the
  // list work is; every other tool uses its transcript display name.
  function describeToolInput(typed, resolveDisplayName) {
    const composing = jt('chat.streamActivity.composingArguments', 'Composing…');
    if (typed.toolName === 'todo_write') {
      return {
        name: jt('chat.streamActivity.updatingChecklist', 'Updating checklist'),
        copy: checklistValue(typed.scanner, 'content') || composing,
        isPath: false,
      };
    }
    if (typed.toolName === 'task_board') {
      const action = checklistValue(typed.scanner, 'action');
      return {
        name: TASK_BOARD_NAMES[action] || jt('chat.streamActivity.updatingTaskBoard', 'Updating the task board'),
        copy: checklistValue(typed.scanner, 'title') || composing,
        isPath: false,
      };
    }
    if (typed.toolName === 'exit_plan_mode') {
      return {
        name: jt('chat.streamActivity.preparingPlan', 'Preparing the plan'),
        copy: checklistValue(typed.scanner, 'title') || composing,
        isPath: false,
      };
    }
    let name = typed.toolName;
    try {
      name = typed.toolName === 'list_dir' ? jt('chat.toolCall.listing', 'Listing') : String(resolveDisplayName(typed.toolName) || typed.toolName);
    } catch (_error) { /* raw id fallback */ }
    return { name, copy: typed.path || composing, isPath: Boolean(typed.path) };
  }

  // Name + label for a typed compaction row: what is being summarized, when known.
  function describeCompaction(typed) {
    const name = typed.phase === 'tool_loop'
      ? jt('chat.streamActivity.compactingMidTask', 'Compacting context mid-task')
      : jt('chat.streamActivity.compacting', 'Compacting context');
    const parts = [
      typed.messageCount > 0
        ? jtn('chat.streamActivity.summarizingOlderMessages', typed.messageCount, { count: typed.messageCount.toLocaleString() }, 'summarizing {count} older message', 'summarizing {count} older messages')
        : '',
      typed.tokensBefore > 0
        ? jt('chat.streamActivity.tokenCount', '{count} tokens', { count: typed.tokensBefore.toLocaleString() })
        : '',
    ].filter(Boolean);
    return { name, copy: parts.join(' · ') || jt('chat.streamActivity.summarizingOlderContext', 'summarizing older context…') };
  }

  // The name and label of a prefill sample (the row adds its reused count and progress).
  function prefillWords(typed, locale) {
    const fresh = typed.total - typed.cached;
    const done = typed.processed - typed.cached;
    const count = value => new Intl.NumberFormat(locale).format(value);
    const reusing = jt('chat.streamActivity.reusingTokens', 'Reusing {cached} cached tokens', { cached: count(typed.cached) });
    return {
      fresh, done,
      name: fresh > 0 ? jt('chat.streamActivity.readingConversation', 'Reading the conversation') : reusing,
      label: fresh > 0 ? jt('chat.streamActivity.prefillTokens', '{done} of {total} new tokens', { done: count(done), total: count(fresh) }) : reusing,
    };
  }

  // Row 206 C3: the words a typed state puts on the steady line, or null.
  // deps: { getToolDisplayName, locale }.
  function describeTypedWords(entry, deps = {}) {
    const typed = entry && entry.typed;
    if (!typed) return null;
    const anchorMs = Number(typed.startedAt) || 0;
    // A wait keeps its own row, which has controls (Open that chat, Restart engine): the line yields its place.
    if (typed.kind === 'waiting') return { kind: 'waiting', name: '', label: '', yields: true, anchorMs };
    if (typed.kind === 'compaction') {
      const words = describeCompaction(typed);
      return { kind: 'compaction', name: words.name, label: words.copy, anchorMs };
    }
    if (typed.kind === 'tool_input') {
      const words = describeToolInput(typed, deps.getToolDisplayName || ((name) => name));
      // The checklist's label is the item being written, not the one in progress: the line says
      // which item it is (the activity row says it in its meta, which the line does not draw).
      const itemCount = typed.toolName === 'todo_write' ? checklistCount(typed.scanner, 'content') : 0;
      const label = itemCount > 0 && checklistValue(typed.scanner, 'content')
        ? jt('chat.steadyLine.checklistItem', 'item {count} · {item}', { count: itemCount, item: words.copy })
        : words.copy;
      return { kind: 'tool_input', name: words.name, label, anchorMs };
    }
    if (typed.kind === 'prefill') {
      const words = prefillWords(typed, deps.locale);
      return { kind: 'prefill', name: words.name, label: words.fresh > 0 ? words.label : '', anchorMs };
    }
    return null;
  }

  // m:ss since a typed state began (the activity row's own tick between the shared clock's syncs).
  function formatElapsedLabel(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return '';
    const total = Math.floor(value / 1000);
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
  }

  // Right-hand meta for a typed row: checklist rows count items, argument
  // rows show size, compaction shows elapsed only.
  function typedElapsedText(typed, timestamp, formatElapsed) {
    const elapsed = formatElapsed(timestamp - typed.startedAt);
    if (typed.kind !== 'tool_input') return elapsed;
    if (typed.checklist) {
      const itemCount = checklistCount(typed.scanner, 'content');
      return itemCount > 0
        ? jt('chat.streamActivity.itemAndElapsed', 'item {count} · {elapsed}', { count: itemCount, elapsed })
        : elapsed;
    }
    const size = typed.bytes < 1024
      ? jt('chat.streamActivity.bytes', '{count} B', { count: typed.bytes })
      : jt('chat.streamActivity.kilobytes', '{count} KB', { count: (typed.bytes / 1024).toFixed(1) });
    return jt('chat.streamActivity.sizeAndElapsed', '{size} · {elapsed}', { size, elapsed });
  }

  function renderPrefill(node, typed, timestamp, formatElapsed) {
    const locale = node.ownerDocument.documentElement.lang || undefined;
    const { fresh, done, name, label: labelText } = prefillWords(typed, locale);
    const compact = value => new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
    node.setAttribute('data-prefill-cached', String(fresh === 0));
    node.setAttribute('aria-label', name);
    node.setAttribute('aria-live', 'polite');
    node.setAttribute('aria-atomic', 'false');
    if (node.querySelector('.turn-activity-name').textContent !== name) node.querySelector('.turn-activity-name').textContent = name;
    node.querySelector('.turn-activity-name').hidden = false;
    const label = node.querySelector('.turn-activity-label');
    label.classList.remove('turn-activity-label--path');
    label.setAttribute('aria-live', 'off');
    label.hidden = fresh === 0;
    label.textContent = labelText;
    let reused = node.querySelector('.turn-activity-reused');
    if (!reused) {
      reused = node.ownerDocument.createElement('span');
      reused.className = 'turn-activity-reused';
      reused.setAttribute('aria-live', 'off');
      label.after(reused);
    }
    reused.textContent = fresh > 0 && typed.cached > 0
      ? jt('chat.streamActivity.reusedTokens', '{cached} reused', { cached: compact(typed.cached) }) : '';
    const meta = node.querySelector('.turn-activity-elapsed');
    meta.removeAttribute('data-turn-elapsed');
    meta.setAttribute('aria-live', 'off');
    meta.textContent = `${formatElapsed(timestamp - typed.startedAt)}${fresh > 0 ? ` · ${new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(Math.floor(done / fresh * 100) / 100)}` : ''}`;
    node.style.setProperty('--prefill-cache', String(typed.cached / typed.total));
    node.style.setProperty('--prefill-done', String(typed.processed / typed.total));
  }

  return { createTypedActivityTracker, applyPrefill, renderPrefill, describeToolInput, describeCompaction, describeTypedWords, typedElapsedText, formatElapsedLabel,
    createChecklistScanner, scanChecklistArguments, checklistValue, checklistCount };
});
