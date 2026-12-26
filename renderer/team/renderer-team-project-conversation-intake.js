/* Team tab: what a shared conversation takes in (moved out of renderer-team-project-conversation.js in row 236, slice W4.2): a
 * snapshot (`take`), a stream frame (`onStream`) and a conversation event (`onEvent`), each applied to the view's state `s` and
 * to the controllers that hold a part of it. It draws nothing itself: it calls the view's `draw`.
 *
 * `createIntake({ s, history, typing, nextUp, rulesWatch, approvals, pop, plan, titles, kept, staged, ch, painter, clock, remember,
 * filesChanged, questionsIn, running, authorOf, draw, stopClock, exec, execSoon, timers, projectId, outbox, arrived(messages) })`
 * -> { take, onEvent, changed, stopFiles }. It is built inside `createConversation` once those controllers exist. `changed` takes the
 * store's `changes` (a file of the project was written), `arrived` the messages a later snapshot brings. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-timeline'));
    return;
  }
  root.rendererTeamProjectConversationIntake = factory(root.rendererTeamProjectTimeline);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (tl) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const ENDS = tl.ENDS;
  const SNAPSHOT_FOLLOWS = new Set(['chat_saved', 'renamed', 'preferences', 'message']); // main re-reads after these (project-conversations.js)
  const FILES_AFTER_MS = 300; // one files read for a burst of writes

  function createIntake({ s, history, typing, nextUp, rulesWatch, approvals, pop, plan, titles, kept, staged, ch, painter, fastLane, clock, remember, filesChanged, questionsIn, running, authorOf, draw, stopClock, exec, execSoon, timers, projectId, outbox, arrived }) {
    let filesTimer = null;
    let heard = false; // this turn's host says each write as it happens
    const filesSoon = () => {
      if (filesTimer !== null) timers.clear(filesTimer);
      filesTimer = timers.set(() => { filesTimer = null; filesChanged(); }, FILES_AFTER_MS);
    };
    function changed(change) {
      if (change.project_id !== projectId) return;
      heard = true;
      filesSoon();
    }
    // A view that closes with a read still owed tells the open panes at once.
    function stopFiles() {
      if (filesTimer === null) return;
      timers.clear(filesTimer);
      filesTimer = null;
      filesChanged();
    }

    function take(snapshot) {
      // Jenny's messages this snapshot brings: the answer of a turn that ended is among them once it is saved.
      const known = new Set(history.messages().map((m) => m.id));
      const answered = snapshot.messages.some((m) => m.role === 'assistant' && !known.has(m.id));
      // A teammate whose message landed has stopped typing.
      for (const m of snapshot.messages) if (m.kind === 'team_message' && !known.has(m.id)) typing.done(authorOf(m));
      // What arrived: not the first page, nor a page that no longer joins what is held (a gap after a resync).
      if (s.snapshot && (!known.size || snapshot.messages.some((m) => known.has(m.id)))) {
        const fresh = snapshot.messages.filter((m) => !known.has(m.id) && m.kind !== 'tool_use' && m.kind !== 'tool_result' && m.kind !== 'team_message_rejected');
        if (fresh.length) arrived(fresh);
      }
      s.snapshot = snapshot;
      s.seq += 1; pop.sync(); // its thread counts, before the log is drawn
      if (Object.hasOwn(snapshot, 'gpu_wait')) s.gpu = snapshot.gpu_wait || null;
      if (nextUp.taken()) s.asked = true;
      if ((snapshot.pending_approvals && snapshot.pending_approvals.length) || (snapshot.session && snapshot.session.file_tools === 'available')) rulesWatch.check();
      history.take(snapshot);
      // Row 145 C7: a command whose result is saved is drawn from it; its live output goes.
      for (const m of snapshot.messages) if (m.tool_result && m.tool_result.call_id) exec.settle(m.tool_result.call_id);
      approvals.taken(snapshot);
      for (const ref of [...s.answeredQ.keys()]) if (!questionsIn(snapshot).some((p) => p.question_ref === ref)) s.answeredQ.delete(ref);
      // A snapshot read while a turn runs (an approval, a question, a rename) does not take the running reply away.
      s.stream = tl.streamAfter(s.stream, snapshot, clock(), answered);
      if (running()) return;
      s.settling = false;
      s.asked = false;
      s.gpu = null;
      if (s.noteWait) { s.note = ''; s.noteWait = false; }
    }

    function onStream(event) {
      const type = event.event && event.event.type;
      const before = s.stream;
      s.stream = tl.applyStream(s.stream, event, clock()); if (type === 'tool_result' && /^(write|edit)_file$/.test(String(event.event.tool_name))) s.wrote = true;
      // A new turn: its row is the stream's until a snapshot names its saved turn.
      if (type === 'started') { heard = false; s.settling = false; s.liveTurn = ''; s.streamEpoch = (s.streamEpoch || 0) + 1; if (fastLane) fastLane.reset(); }
      else if (type === 'stream_reset') { s.streamEpoch = (s.streamEpoch || 0) + 1; if (fastLane) fastLane.reset(); }
      else if (ENDS.has(type)) {
        if (fastLane) fastLane.reset();
        // The reply stays until the snapshot that holds it lands (main reads one at a turn's end).
        if (s.snapshot && s.snapshot.active_turn) s.snapshot = { ...s.snapshot, active_turn: null };
        if (before && !before.ended && before.startedAt && s.liveTurn) { remember(s.thought, s.liveTurn, clock() - before.startedAt); ch.invalidate(); }
        s.settling = true;
        s.gpu = null;
        // For a host that says nothing as Jenny writes. A word that comes late reads again, but a whole wait later.
        s.lastEnd = type; if (s.wrote) { s.wrote = false; if (!heard) filesChanged(); }
        if (s.noteWait) { s.note = ''; s.noteWait = false; }
      } else if (type === 'delta' && !Array.isArray(event.event && event.event.reasoning) && typeof painter.tryFastText === 'function' && painter.tryFastText()) {
        return;
      }
      painter.soon();
    }

    function onEvent(payload) {
      const event = payload.event || {};
      switch (payload.event_type) {
        case 'chat_stream': onStream(event); return;
        case 'decision_changed':
          if (event.question_ref) { remember(s.answeredQ, event.question_ref, true); draw(); } else if (!plan.decided(event)) approvals.decided(event);
          return;
        case 'session_changed':
          if (event.state === 'deleted') { s.closed = jt('team.conv.deleted', 'This conversation was deleted.'); titles.close(); kept.forget(); staged.discard(); outbox.forget(); stopClock(); }
          if (event.state === 'deleted' || !SNAPSHOT_FOLLOWS.has(event.reason)) draw(); // else main's snapshot push draws
          return;
        // Row 223: typing (live only), the GPU wait, Next up (main pushes the snapshot again) and a thread's counts (Phase 2).
        case 'team_conv_thread_changed': pop.changed(event); return;
        case 'team_conv_typing': typing.heard(event.member_id); return;
        case 'team_conv_gpu_wait': s.gpu = Number.isSafeInteger(event.position) ? { position: event.position, member_id: event.member_id || null } : null; draw(); return; // the log memo keys on the wait
        case 'team_conv_queue_changed': if (Array.isArray(event.dropped)) nextUp.dropped(event.dropped); return;
        case 'team_exec_output': if (exec.take(event)) execSoon(); return; // row 145 C6: a command's output, one paint a window
        default: draw();
      }
    }

    return { take, onEvent, changed, stopFiles };
  }

  return { createIntake };
});
