/* Team tab: what a shared conversation's channel shows, from the controller's state (row 171). The controller
 * (renderer-team-project-conversation.js) owns the state, the events and the writes; this builds, for one frame:
 * - `view()`: the held messages as channel items (timeline `groupTurns`, kept while the messages and the active turn
 *   stay the same) and the turn running, or just ended and not yet saved, apart as `live` (its row is redrawn with the
 *   stream; a turn the host has not named yet is the stream's own row);
 * - the markup of the log and the live region (renderer-team-project-rows.js), Jenny's work
 *   under her words (row 221: the heading of her steps, "Details", the quiet step lines of renderer-team-turn-steps.js
 *   and the one live line; kept per turn while it says the same) and the cards a running turn waits on (one form per
 *   question card: the card's radio names repeat across cards);
 * - the transcript popover's model (renderer-team-turn-pop.js), and what the polite live region says when a turn's
 *   state changes (not its clock).
 * `o`: { s (the controller's state), history, approvals, rows, clock, me(), nameOf(id), role(), mayWrite(),
 * canStop() (the running turn's prompter or a project admin, row 223 C4), gpuWait() (row 223: where the running turn waits for a
 * shared GPU, in words, or ''), running(), streamId(), asking(), projectName(), modelName(saved), liveText() (the stream's words last parsed),
 * notes() (row 172: the quiet lines of changes to Jenny's model and tools, in time order; they join the log by time),
 * stepNotes(item) (row 221 C6: Map(call id -> note)), settledMessages(item) (a call that never ran, as its receipt says),
 * exec (row 145 C6, C7: renderer-team-exec-live.js, a running command's live output; optional),
 * outbox (your own messages on their way, renderer-team-project-outbox.js; optional), pinned() (the log's scroll pin) }. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-timeline'), require('./renderer-team-message-row'), require('./renderer-team-project-column'),
      require('./renderer-team-turn-pop'), require('./renderer-team-project-conversation-parts'),
      require('./renderer-team-turn-adapter'), require('./renderer-team-turn-steps'));
    return;
  }
  root.rendererTeamProjectChannel = factory(root.rendererTeamProjectTimeline, root.rendererTeamMessageRow, root.rendererTeamProjectColumn,
    root.rendererTeamTurnPop, root.rendererTeamProjectConversationParts, root.rendererTeamTurnAdapter, root.rendererTeamTurnSteps);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (tl, msgRow, column, turnPop, parts, adapter, steps) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  // The inventory's button builder: the app's global, or under Node the module at first use (the app's `require` throws).
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  // Row 271: which rows arrived live (renderer-team-motion.js, resolved when used).
  const motion = () => globalThis.rendererTeamMotion || (typeof require === 'function' ? require('./renderer-team-motion') : null);
  const STOPS = new Set(['cancelled', 'canceled']);
  const FENCE = '```';
  // A conversation that failed to open: why, and Try again. The controller handles `project-action="reopen"` (opens it again).
  const failedHtml = (why) => '<p class="team-page__lede" role="status">' + escapeHtml(why) + '</p>'
    + actionButton({ plain: true, label: jt('team.chat.tryAgain', 'Try again'), dataset: { 'project-action': 'reopen' } });
  const itemId = (item) => (item.kind === 'turn' ? item.id : item.message.id);
  const NO_NOTES = new Map();

  function createChannel(o) {
    const s = o.s;
    const plan = o.plan || { blank: (x) => x, cardsHtml: () => '', aboveHtml: () => '', footHtml: () => '', popHtml: () => '', version: () => 0 }; // row 175 item 7
    const exec = o.exec || { noteMode() {}, mode: () => '', lastLine: () => '', decorate() {} }; // row 145: a command's live output (renderer-team-exec-live.js)
    const outbox = o.outbox || { rows: () => [], items: () => [], footOf: () => '', pendingHtml: (html) => html, reconcile() {}, version: () => 0 };
    const grouped = { held: null, active: null, items: [] };
    const leads = new Map(); // turn id -> { sig, model, notes, open, keep, html }
    const stepMemo = new Map(); // turn id -> { src, tools, running, sig, model, locals, calls }: a turn's steps are read once per change
    let stepVer = 0; // counts the changes of any turn's drawn step lines (`data-keep`, see `sync`)
    const noteMemo = new Map(); // turn id -> { src, key, map }
    const settledMemo = new Map(); // turn id -> { src, key, status, list }
    let folds = 0; // a turn's steps were folded or opened by hand: the log is drawn again
    // The log is drawn again only when something it shows changed (a frame of the stream changes the live row only).
    const logMemo = { key: [], html: '' };
    const popMemo = { src: null, prompt: null, base: [], byId: new Map(), key: [], list: [] }; // byId: id -> { m, json } of the last base
    let rev = 0;
    const arrivals = motion().createArrivals();
    const waiting = new Set(); // ids of new rows whose markup is not written yet
    const pending = () => o.approvals.pending();

    // What a running turn waits on in its own row: a plan and Jenny's questions. An approval is answered in the dock
    // above the box and nowhere else (row 221 C1): the live region holds only its empty row, `approvals.rowsHtml()`.
    function cardsHtml() {
      const question = (p) => {
        const prompter = p.prompter_member_id || '';
        return '<form class="team-conv__qform">' + tl.questionHtml(p, { prompter: prompter ? o.nameOf(prompter) : '', mine: prompter === o.me(), canAnswer: o.role() !== 'reader' }) + '</form>';
      };
      return plan.cardsHtml() + o.asking().map(question).join('');
    }

    function view() {
      const held = o.history.messages();
      outbox.reconcile(held);
      const active = o.running() && s.snapshot ? s.snapshot.active_turn : null;
      if (grouped.held !== held || grouped.active !== active) Object.assign(grouped, { held, active, items: tl.groupTurns(plan.blank(held), { activeTurn: active }) });
      const items = grouped.items.slice();
      const stream = s.stream;
      let at = items.findIndex((i) => i.kind === 'turn' && i.status === 'running');
      if (at < 0 && stream && s.liveTurn) at = items.findIndex((i) => i.kind === 'turn' && i.id === s.liveTurn);
      // Teammates' messages posted while Jenny answers sit under the running turn: they move to the live region with it, so
      // its words keep streaming and the order stays.
      const running = at >= 0 && items.slice(at + 1).every((i) => i.kind !== 'turn');
      const tail = running ? items.splice(at + 1) : [];
      let live = running ? items.pop() : null;
      if (!live && at < 0 && stream && (!stream.ended || stream.text)) {
        live = { kind: 'turn', id: s.liveTurn || stream.id || 'live', prompt: null, messages: [], text: '', tools: 0, status: 'running', startedAt: '', finishedAt: '', model: '', headless: false };
      }
      if (live && stream) live = { ...live, status: !stream.ended ? 'running' : stream.ended === 'complete' ? 'done' : STOPS.has(stream.ended) ? 'stopped' : 'failed', reason: stream.reason || live.reason || '' };
      // The open popover, the steps' fold and what was last said follow the turn when the saved turn id replaces the stream's.
      if (live && s.liveTurn && live.id !== s.liveTurn) {
        if (s.popTurn === s.liveTurn) s.popTurn = live.id;
        if (s.steps.has(s.liveTurn)) { s.steps.set(live.id, s.steps.get(s.liveTurn)); s.steps.delete(s.liveTurn); }
        if (s.announced.startsWith(s.liveTurn + '|')) s.announced = live.id + s.announced.slice(s.liveTurn.length);
      }
      s.liveTurn = live ? live.id : stream ? s.liveTurn : '';
      return { items, live, tail, turns: items.filter((i) => i.kind === 'turn').concat(live ? [live] : []) };
    }

    const waitingCalls = () => (o.approvals.waitingCalls ? o.approvals.waitingCalls() : new Set());
    const waitsDurably = (item) => {
      const calls = waitingCalls();
      return calls.size > 0 && (item.messages || []).some((m) => m.tool_call && calls.has(m.tool_call.call_id));
    };

    function chipOf(item, v) {
      const isLive = item === v.live;
      // Row 145 C6: the mode a command's approval named is kept for the line that says it runs; who pressed Stop here, for the line that says it stopped.
      for (const a of pending()) if (a.exec && a.call_id) exec.noteMode(a.call_id, a.exec.mode);
      const stoppedBy = s.stoppedBy && item.id === s.stoppedFor ? (s.stoppedBy === o.me() ? jt('team.turn.stoppedByYou', 'you') : o.nameOf(s.stoppedBy)) : '';
      const st = tl.chipState({ turn: item, stream: isLive ? s.stream : null, question: isLive && o.asking().length > 0, approval: isLive && pending().length > 0, planWaits: isLive && Boolean(plan.box?.().planWaits), now: o.clock(),
        thoughtMs: s.thought.get(item.id), execMode: exec.mode, stoppedBy });
      // A turn waiting on a person does not tick: the row's cards keep what was picked and typed.
      if (st.state === 'asks') return { ...st, elapsed: '' };
      return st.state === 'done' && waitsDurably(item) ? { ...st, label: jt('team.conv.waitingApproval', 'Waiting for approval') } : st;
    }
    // The turn's messages with the calls that never ran settled, kept while its messages and the receipts stay the same.
    function messagesOf(item) {
      if (!o.settledMessages) return item.messages;
      const key = o.underKey ? o.underKey() : '';
      const hit = settledMemo.get(item.id);
      if (hit && hit.src === item.messages && hit.key === key && hit.status === item.status) return hit.list;
      const list = o.settledMessages(item);
      settledMemo.set(item.id, { src: item.messages, key, status: item.status, list });
      return list;
    }
    // A turn's steps (renderer-team-turn-steps.js `read`): its saved tool messages through the panel's whitelist, and
    // while it runs the tools with no saved row yet. Read again only when one of them changed, never per streamed frame.
    function stepsOf(item, v) {
      const stream = item === v.live ? s.stream : null;
      const tools = stream && !stream.ended && Array.isArray(stream.tools) && stream.tools.length ? stream.tools : null;
      const hit = stepMemo.get(item.id);
      const running = item.status === 'running';
      const messages = messagesOf(item);
      if (hit && hit.src === messages && hit.tools === tools && hit.running === running) return hit.model;
      // Row 249: the keys are the calls' content (renderer-team-turn-adapter.js `stepKeyOf`), so a page of fresh objects with
      // the same content changes nothing; each call's local messages (`locals`) and rows and line (`calls`) are kept while
      // its key holds, so a long turn is not read again whole as each call arrives.
      const locals = (hit && hit.locals) || new Map(); // call id -> its local messages (renderer-team-turn-steps.js `localSteps`)
      const calls = (hit && hit.calls) || new Map(); // call id -> its rows and line (renderer-team-turn-steps.js `read`)
      const made = steps.localSteps(messages, locals);
      const sig = made.key + '|' + (tools ? tools.map((t) => [t.id, t.name, t.state].join(':')).join(',') : '') + '|' + running;
      let model = hit && hit.sig === sig ? hit.model : null;
      if (!model) {
        const liveOf = (base) => (tools ? adapter.liveToolMessages(tools, base.map((m) => (m.tool_call ? m.tool_call.call_id : '')).filter(Boolean), item.id, adapter.nextEventSeq(base)) : []);
        model = steps.read({ messages: made.messages(liveOf), turnId: item.id, live: running, cache: calls });
      }
      // A turn that is over keeps its model alone: a later change reads it once.
      const over = !running && !tools;
      stepMemo.set(item.id, { src: messages, tools, running, sig, model, locals: over ? null : locals, calls: over ? null : calls });
      return model;
    }
    // The answers that are notes on this turn's steps (row 221 C6), kept while the host's receipts and the turn stay the same.
    function notesOf(item) {
      if (!o.stepNotes) return NO_NOTES;
      const key = (o.underKey ? o.underKey() : '') + '|' + rev;
      const hit = noteMemo.get(item.id);
      if (hit && hit.src === item.messages && hit.key === key) return hit.map;
      // The same notes as last time are the same Map (and none is the one empty Map), so a turn's line is not built again.
      const made = o.stepNotes(item);
      const map = !made.size ? NO_NOTES : hit && hit.map.size === made.size && [...made].every(([id, html]) => hit.map.get(id) === html) ? hit.map : made;
      noteMemo.set(item.id, { src: item.messages, key, map });
      return map;
    }
    // What the first waiting approval asks, in the host's own summary ("Write README.md"), else its tool.
    const waitsFor = () => { const a = pending()[0]; return a ? column.clean(String(a.summary || '').replace(/[.\s]+$/, ''), 120) || tl.toolWhat(a.tool_name) : ''; };
    const stepsOpen = (item) => s.steps.get(item.id) === true;
    const domId = (kind, id) => (o.idPrefix || '') + kind + String(id).replace(/[^\w-]/g, '_');
    const hasRunningTool = (item, v) => {
      const stream = item === v.live ? s.stream : null;
      return Boolean(stream && !stream.ended && Array.isArray(stream.tools) && stream.tools.some((t) => t && t.state === 'running'));
    };

    // Chronological turn assembly (D1 A, D2 A, D3 B): `before` holds pre-tool lead-in (while working before final text)
    // and the work block above the answer; `after` holds the quiet Writing/Waiting/End status line, reason, compaction,
    // unattached receipts, and pending cards below the answer.
    function workParts(item, { st, model, notes, open, pane, canStop, canRetry, waits, gpu, keep, leadInHtml, leadInCount, hasFinal, runningTools, watch, ran }) {
      const details = (watch ? steps.watchHtml() : '') + steps.detailsHtml({ turnId: item.id, pane, popId: (o.idPrefix || '') + 'teamTurnPop' });
      const label = gpu || (waits ? jt('team.turn.tool', '{tool} · {subject}', { tool: st.label, subject: waits }) : st.label);
      const out = st.exec ? exec.lastLine(st.exec.callId) : '';
      const isToolWorking = model.count > 0 && st.state === 'live' && (runningTools || !hasFinal);
      const isWriting = st.state === 'live' && !isToolWorking && hasFinal;
      if (model.count > 0) {
        const showLeadBefore = Boolean(leadInHtml && !hasFinal);
        const tuckLead = Boolean(leadInHtml && hasFinal);
        const work = steps.workHtml(model, { turnId: item.id, open, notes, bodyId: domId('teamSteps-', item.id), keep,
          leadInHtml: tuckLead ? leadInHtml : '', leadInCount: tuckLead ? leadInCount : 0, liveLabel: isToolWorking ? label : '' });
        const headLine = isToolWorking
          ? steps.liveWorkLineHtml({ head: work.html, elapsed: st.elapsed, canStop, tail: details, command: Boolean(st.exec), out })
          : tl.turnLineHtml({ head: work.html, label: st.label, ran, tail: details });
        const before = (showLeadBefore ? '<div class="team-msg__lead-in team-msg__lead-in--before chat-bubble-markdown" dir="auto">' + leadInHtml + '</div>' : '')
          + '<div class="team-work-block team-work-block--above">' + headLine + work.body + '</div>';
        const status = st.state === 'done' || isToolWorking ? ''
          : steps.liveLineHtml({ state: st.state, label, elapsed: st.elapsed, canStop, command: Boolean(st.exec), out: '',
            tail: canRetry ? tl.sendAgainHtml(item.id) : '', className: isWriting ? 'team-live-line--writing' : '' });
        return { before, after: status + tl.reasonHtml(st.reason) };
      }
      const settled = st.state === 'done';
      const after = settled
        ? tl.turnLineHtml({ head: '', label: st.label, ran, tail: details })
        : steps.liveLineHtml({ state: st.state, label: ran ? label + ' \u00b7 ' + ran : label, elapsed: st.elapsed, canStop, command: Boolean(st.exec), out,
          tail: details + (canRetry ? tl.sendAgainHtml(item.id) : ''), className: isWriting ? 'team-live-line--writing' : '' }) + tl.reasonHtml(st.reason);
      return { before: '', after };
    }
    // "Ran on {name}'s PC", in a channel reply's words, for a finished turn whose answer says who served it.
    function ranLine(item) {
      if (item.status === 'running') return '';
      const answer = (item.messages || []).findLast((m) => m.role === 'assistant' && m.served_by);
      if (!answer) return '';
      const former = jt('team.chat.formerMember', 'Former member'); // what `nameOf` answers for someone not known here
      const jenny = globalThis.rendererTeamChannelJenny || require('./renderer-team-channel-jenny');
      return jenny.ranOn(answer.served_by, { me: o.me(), knownName: (id) => { const name = o.nameOf(id); return name === former ? '' : name; } });
    }
    function turnSlots(item, v, speech, includeAfter = true) {
      if (item.kind !== 'turn') return { before: '', after: includeAfter && o.under ? o.under(item) : '' };
      const prompter = item.prompt && item.prompt.author ? item.prompt.author.member_id : '';
      const st = chipOf(item, v);
      const pane = s.popTurn === item.id;
      const model = stepsOf(item, v);
      const notes = model.count ? notesOf(item) : NO_NOTES;
      const open = model.count > 0 && stepsOpen(item);
      const canStop = item.status === 'running' && o.canStop() && Boolean(o.streamId());
      const canRetry = item.status === 'failed' && prompter === o.me() && o.mayWrite() && Boolean(item.prompt && item.prompt.content);
      // Row 223: a running turn that waits for a shared GPU says where, in that line.
      const gpu = item === v.live && item.status === 'running' && st.state !== 'asks' && o.gpuWait ? o.gpuWait() : '';
      const compacted = Math.max(item.compactions || 0, item === v.live && s.stream ? s.stream.compacted || 0 : 0);
      const waits = item === v.live && st.state === 'asks' && pending().length ? waitsFor() : '';
      const hasFinal = speech ? Boolean(speech.finalText) : Boolean(item.finalText || (item === v.live && s.stream && s.stream.text && !hasRunningTool(item, v)));
      const runningTools = hasRunningTool(item, v);
      const leadInHtml = speech && speech.leadInHtml ? speech.leadInHtml : '';
      const leadInCount = speech && speech.leadInCount ? speech.leadInCount : 0;
      const tucked = hasFinal ? leadInHtml : '';
      const ran = ranLine(item);
      const sig = [ran, st.state, st.label, st.elapsed, pane, open, canStop, canRetry, st.reason || '', compacted, waits, gpu,
        hasFinal ? 1 : 0, runningTools ? 1 : 0, leadInHtml, leadInCount, st.exec ? st.exec.callId + '\u0001' + exec.lastLine(st.exec.callId) : ''].join('\u0000');
      const hit = leads.get(item.id);
      const same = Boolean(hit) && hit.sig === sig && hit.model === model && hit.notes === notes;
      const keep = hit && hit.model === model && hit.notes === notes && hit.open === open && hit.tucked === tucked ? hit.keep : (stepVer += 1);
      const built = same ? { before: hit.before, after: hit.after }
        : (() => {
          const w = workParts(item, { st, model, notes, open, pane, canStop, canRetry, waits, gpu, keep, leadInHtml, leadInCount, hasFinal, runningTools, ran,
            watch: item === v.live && st.state !== 'done' && Boolean(s.wrote && o.mayWatch && o.mayWatch()) });
          return { before: w.before, after: w.after + tl.compactionLinesHtml(compacted) };
        })();
      if (!same) leads.set(item.id, { sig, model, notes, open, keep, tucked, before: built.before, after: built.after });
      if (!includeAfter) return { before: built.before, after: '' };
      const noted = notes.size ? new Set(model.rows.map((row) => row.id).filter((id) => notes.has(id))) : null;
      return { before: built.before, after: built.after + (o.under ? o.under(item, noted) : '') + (item === v.live ? cardsHtml() : '') };
    }
    const beforeOf = (item, v, speech) => turnSlots(item, v, speech, false).before + plan.aboveHtml(item);
    const afterOf = (item, v, speech) => turnSlots(item, v, speech).after;
    const leadOf = (item, v, speech) => { const p = turnSlots(item, v, speech); return p.before + p.after; };
    // The running turn's words: what it has saved, then what streams (a turn that worked between two answers keeps the first).
    const liveBody = (item) => (s.stream && s.stream.text && item.id === s.liveTurn ? tl.liveWords(item.text, o.liveText(), item.messages) : null);
    const liveStreamKey = (item) => (o.liveStreamKey && item.id === s.liveTurn ? o.liveStreamKey(item) : '');
    const lastOf = (v) => v.items[v.items.length - 1];

    // A row's time as the rows draw it (a turn's first message, else its start).
    const ms = (value) => (typeof value === 'number' ? value : Date.parse(value));
    const timeOf = (item) => ms(item.kind === 'turn' ? ((item.messages || [])[0] || {}).timestamp || item.startedAt : item.message.timestamp);
    // The rows with the quiet lines put before the first row later than each.
    function withNotes(items, notes) {
      const out = [];
      let next = 0;
      for (const item of items) {
        while (next < notes.length && timeOf(item) > notes[next].at) out.push(notes[next++]);
        out.push(item);
      }
      return out.concat(notes.slice(next));
    }

    // Row 271: the log and the live region are one log for what is new: a row that lands while the reader is scrolled up
    // does not move. A turn whose id changes, or that moves from the live region, is not new again, nor is your own
    // message that takes its waiting row's place.
    function arrive(v) {
      const mine = (author) => Boolean(author && author.member_id === o.me());
      const list = v.items.concat(v.live ? [v.live, ...v.tail] : []).filter((i) => i.kind === 'turn' || i.kind === 'member').map((i) => (i.kind === 'turn'
        ? { key: i.id, own: mine(i.prompt && i.prompt.author), as: 'turn', temp: true }
        : { key: i.message.id, own: mine(i.message.author), as: mine(i.message.author) ? 'own' : '' }))
        .concat(outbox.rows().map((e) => ({ key: e.key, own: true, as: 'own', temp: true })));
      if (waiting.size > 20) waiting.clear();
      for (const key of arrivals.draw('conversation', list, { ready: Boolean(s.snapshot && !s.error), pinned: o.pinned ? o.pinned() : true })) waiting.add(key);
    }

    function logHtml(v) {
      const top = o.history.topHtml();
      const notes = o.notes ? o.notes() : [];
      const key = [grouped.items, v.items.length, s.popTurn, s.error, s.closed, Boolean(s.snapshot), Boolean(s.stream), o.me(), o.role(), o.mayWrite(), o.canStop(), o.gpuWait ? o.gpuWait() : '', o.streamId(), rev, folds, top,
        msgRow.dayKey(o.clock()), pending().length, [...waitingCalls()].join(), o.asking().length, notes, o.underKey ? o.underKey() : '', plan.version(), outbox.version()];
      if (key.length === logMemo.key.length && key.every((k, i) => k === logMemo.key[i])) return logMemo.html;
      keep(v);
      arrive(v);
      logMemo.key = key;
      if (s.error) logMemo.html = failedHtml(s.error);
      else if (!s.snapshot) logMemo.html = '';
      else if (!v.items.length && !v.live && !o.history.more() && !s.stream && !pending().length && !o.asking().length && !outbox.rows().length) {
        logMemo.html = s.closed ? '' : tl.heroHtml({ projectName: o.projectName(), canWrite: o.role() !== 'reader' });
      } else logMemo.html = top + o.rows.html(withNotes(v.items, notes), { beforeOf: (i, sp) => beforeOf(i, v, sp), afterOf: (i, sp) => afterOf(i, v, sp), leadOf: (i, sp) => leadOf(i, v, sp), footOf: plan.footHtml });
      logMemo.html = motion().markHtml(arrivals, logMemo.html, waiting);
      return logMemo.html;
    }
    // Your messages still on their way, after everything the host holds (the running turn's row too): where they land.
    function waitingHtml(v) {
      const items = outbox.items();
      if (!items.length) return '';
      return outbox.pendingHtml(motion().markHtml(arrivals, o.rows.html(items, { footOf: outbox.footOf, after: v.tail[v.tail.length - 1] || v.live || lastOf(v) }), waiting));
    }
    function liveHtml(v) {
      arrive(v);
      if (s.error) return '';
      if (!s.snapshot) return waitingHtml(v);
      const row = v.live ? o.rows.html([v.live, ...v.tail], { beforeOf: (i, sp) => beforeOf(i, v, sp), afterOf: (i, sp) => afterOf(i, v, sp), leadOf: (i, sp) => leadOf(i, v, sp),
        footOf: plan.footHtml, bodyOf: liveBody, toolsRunningOf: (i) => hasRunningTool(i, v), streamKeyOf: liveStreamKey, after: lastOf(v) }) : cardsHtml();
      const receipts = o.approvals.receiptsHtml(o.placed);
      return motion().markHtml(arrivals, row, waiting) + waitingHtml(v) + o.approvals.rowsHtml() + (receipts ? '<div class="team-conv__receipts">' + receipts + '</div>' : '') + parts.noteLine(s.closed);
    }
    // Only the rows shown keep their markup.
    function keep(v) {
      const kept = v.items.concat(v.live ? [v.live, ...v.tail] : []).map(itemId);
      o.rows.keep(kept);
      const set = new Set(kept);
      for (const memo of [leads, stepMemo, noteMemo, settledMemo]) for (const id of [...memo.keys()]) if (!set.has(id)) memo.delete(id);
    }

    // The saved messages of the turn, then (while its stream is held) what is not saved yet: the running tools with no
    // row, then the words and reasoning past what the saved segments cover (the tail takes the next event_seq, so the
    // chain sorts it last).
    function withTail(base, stream, t) {
      const cursors = tl.savedCursors(stream, base);
      const callIds = base.map((m) => (m.tool_call ? m.tool_call.call_id : '')).filter(Boolean);
      const seq = adapter.nextEventSeq(base);
      const tools = stream.ended ? [] : adapter.liveToolMessages(stream.tools, callIds, t.id, seq);
      const tail = adapter.liveMessage({ stream, turnId: t.id, model: o.modelName(t.model), saved: base, savedTextLength: cursors.textLength,
        savedReasoningIds: cursors.reasoningIds, eventSeq: Number.isInteger(seq) ? seq + tools.length : undefined,
        compacted: Math.min(1, Math.max(0, (stream.compacted || 0) - (t.compactions || 0))) });
      return tools.length || tail ? base.concat(tools, tail ? [tail] : []) : base;
    }
    // The same list while the turn's messages and the stream's words, reasoning, tools and end stay the same: the popover then skips its body.
    function popMessages(t, v) {
      const messages = messagesOf(t);
      if (popMemo.src !== messages || popMemo.prompt !== t.prompt) {
        // Built per turn (a result's diff comes from its call's input), then each message equal to the last build's keeps that object:
        // a saved message landing leaves every other local message its identity, so the panel's row memos hold.
        const byId = new Map();
        const base = turnPop.toLocalMessages(t.prompt ? [t.prompt, ...messages] : messages).map((m) => {
          const json = JSON.stringify(m);
          const old = m.id ? popMemo.byId.get(m.id) : null;
          const kept = old && old.json === json ? old.m : m;
          if (m.id) byId.set(m.id, { m: kept, json });
          return kept;
        });
        Object.assign(popMemo, { src: messages, prompt: t.prompt, base, byId, key: [], list: base });
      }
      const stream = t === v.live ? s.stream : null;
      const key = stream ? [stream.id, stream.text, stream.reasoning, stream.tools, stream.ended, stream.compacted] : [];
      if (key.length === popMemo.key.length && key.every((k, i) => k === popMemo.key[i])) return popMemo.list;
      popMemo.key = key;
      popMemo.list = stream ? withTail(popMemo.base, stream, t) : popMemo.base;
      return popMemo.list;
    }

    // The popover's turn: its prompt and saved messages through the whitelist, and the live turn's unsaved tail.
    function popModel(v) {
      const at = v.turns.findIndex((t) => t.id === s.popTurn);
      if (at < 0) return null;
      const t = v.turns[at];
      const isLive = t === v.live && t.status === 'running';
      const messages = popMessages(t, v);
      const author = t.prompt && t.prompt.author ? t.prompt.author.member_id : '';
      const by = author ? o.nameOf(author) : '';
      const st = chipOf(t, v);
      const sub = [by ? jt('team.turn.whose', '{name}’s turn', { name: by }) : '', msgRow.timeText(t.startedAt), isLive ? st.elapsed : st.label, column.clean(o.modelName(t.model), 64)];
      // A turn that failed or was stopped says so in its line's words; the popover draws the line.
      const end = t.status === 'failed' || t.status === 'stopped'
        ? { kind: t.status, text: st.reason ? jt('team.turn.endWhy', '{label}. {reason}', { label: st.label, reason: st.reason }) : st.label } : null;
      return { turnId: t.id, title: jt('team.turn.title', 'Jenny’s work'), sub: sub.filter(Boolean).join(' · '), promptBy: by, live: isLive, end,
        canStop: isLive && o.canStop() && Boolean(o.streamId()),
        canPrev: at > 0 || o.history.more(), canNext: at < v.turns.length - 1, messages, decorate: (el) => { steps.applyNotes(el, notesOf(t)); exec.decorate(el, messages); },
        // The panel never draws an approval card (row 221 C5) nor a question card (row 249 D4: the one card is in the
        // conversation's live row): while one waits it says so in one line.
        extraHtml: (t === v.live ? (pending().length ? steps.waitsHtml(waitsFor()) : '') + (o.asking().length ? steps.asksHtml() : '')
          + plan.cardsHtml() : '') + plan.popHtml(t) };
    }

    // What to say when a turn's state changed since `said` (the last key), or null: working, waiting on a person, how it ended.
    function announce(v, said) {
      const was = said.slice(0, said.lastIndexOf('|'));
      const turn = v.live && v.live.status === 'running' ? v.live : was ? v.turns.find((t) => t.id === was) || v.turns.at(-1) : null; // a resumed turn is saved under its first id
      if (!turn) return null;
      const st = chipOf(turn, v);
      const key = turn.id + '|' + (turn.status === 'running' ? st.state : turn.status);
      return key === said ? null : { key, text: st.state === 'live' ? jt('team.turn.working', 'Jenny is working') : st.label };
    }

    // `invalidate()`: names, the project or a turn's time changed, so the log is drawn again.
    return { view, chipOf, logHtml, liveHtml, popModel, announce, invalidate: () => { rev += 1; }, fold: (id, open) => { s.steps.set(id, open === true); folds += 1; }, clear: () => { leads.clear(); stepMemo.clear(); noteMemo.clear(); logMemo.key = []; arrivals.reset(); waiting.clear(); } };
  }

  // `el`'s children made to match `html` node by node: a node whose tag stays is kept and only its attributes and text
  // change, so a button pressed while the stream repaints is still there for its click, and an animation runs on. A node
  // whose `data-keep` token stays (a turn's step lines) is left as it is: nothing under it changed.
  function patch(el, html) {
    const template = el.ownerDocument.createElement('template');
    template.innerHTML = html;
    sync(el, template.content);
  }
  function sync(to, from) {
    const want = Array.from(from.childNodes);
    want.forEach((next, i) => {
      const have = to.childNodes[i];
      if (!have) { to.appendChild(next); return; }
      if (have.nodeType !== next.nodeType || have.nodeName !== next.nodeName) { to.replaceChild(next, have); return; }
      if (have.nodeType !== 1) { if (have.nodeValue !== next.nodeValue) have.nodeValue = next.nodeValue; return; }
      const kept = have.getAttribute('data-keep');
      // Row 271: a node patched in place keeps its arrival mark until the mark's timer takes it off.
      for (const name of have.getAttributeNames()) if (!next.hasAttribute(name) && name !== 'data-arrived') have.removeAttribute(name);
      for (const name of next.getAttributeNames()) if (have.getAttribute(name) !== next.getAttribute(name)) have.setAttribute(name, next.getAttribute(name));
      if (kept === null || kept !== next.getAttribute('data-keep')) sync(have, next);
    });
    while (to.childNodes.length > want.length) to.removeChild(to.lastChild);
  }

  // A code fence around what is picked in `field` (or an empty one), the caret inside it.
  function fence(field) {
    const from = field.selectionStart ?? field.value.length;
    const to = field.selectionEnd ?? from;
    const picked = field.value.slice(from, to);
    const text = (from > 0 && field.value[from - 1] !== '\n' ? '\n' : '') + FENCE + '\n' + picked + '\n' + FENCE;
    if (typeof field.setRangeText === 'function') field.setRangeText(text, from, to, 'end'); else field.value = field.value.slice(0, from) + text + field.value.slice(to);
    const caret = from + text.length - FENCE.length - 1;
    field.focus();
    field.setSelectionRange(caret, caret);
  }

  return { createChannel, fence, patch };
});
