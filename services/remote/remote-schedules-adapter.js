'use strict';

// Reminders and Jenny's scheduled checks from a phone with Full control (row 277, G13). They are the records Home and
// the Jenny chat already keep. A check is made and changed through the same port as Jenny's own schedule tool
// (primary-schedule-service.js), a plain reminder through Home's write path, so the limits, the history and the
// re-arming are the PC's.
const { remoteError } = require('./remote-errors');
const { cleanText } = require('./remote-snapshot-projector');
const { PC_TOOLS } = require('./remote-authority');
const { usesDesktopOnlyFamily } = require('./remote-policy');
const { cadenceOf, parseCadence } = require('../primary-schedule-service');
const { nextReminderOccurrences } = require('../shell-config-followups-schema');
const { prepareReminderUpsert, reminderDeleteEvent } = require('../main/proactive-reminder-upsert');
const { assertProactiveReminderIpcPayload } = require('../ipc-validation-helpers');

const CHECK = 'jenny_turn';
const REMINDER_MIN_MINUTES = 5;
const HELD_REASONS = new Set(['model_too_small', 'model_unavailable']);
const CHANGE_REFUSALS = Object.freeze({
  disabled: ['invalid_request', 'checks_off'], denied: ['not_reachable', 'backend'], limit_reached: ['invalid_request', 'too_many_schedules'],
  not_found: ['not_found'], not_a_check: ['not_found'], invalid_input: ['invalid_request', 'bad_schedule'],
});

// A time as the PC's own clock shows it, as every other time of a schedule is: the phone may be in another zone.
function pcClock(millis) {
  const at = new Date(millis);
  const two = (value) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}`;
}

function createRemoteSchedulesAdapter({ backendService, sessionAccess, now = Date.now } = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the schedules adapter needs the backend and session access');
  const config = () => backendService.configService;

  function records() {
    let rows = null;
    try { rows = config()?.getState?.()?.proactive?.reminders; } catch { /* unreadable */ }
    if (!Array.isArray(rows)) throw remoteError('not_reachable', 'backend');
    return rows.filter((row) => row && typeof row === 'object');
  }

  // The Jenny chat, or '' while phones may not see it: then its checks are not there for them either.
  function primary() {
    let id;
    try { id = String(backendService.primaryChatControls?.primarySessionId?.() || ''); } catch { return ''; }
    return id && sessionAccess.isVisible(id) ? id : '';
  }

  function shown(chat = primary()) {
    const all = records();
    return chat ? all : all.filter((row) => row.action !== CHECK);
  }

  function stored(id) {
    const found = shown().find((row) => row.id === id);
    if (!found) throw remoteError('not_found');
    return found;
  }

  function heldRows() {
    try { return backendService.primaryScheduledChecks?.listHeld?.() || []; } catch { return []; }
  }

  // A check runs in the Jenny chat with that chat's tools, so giving it words is sending a message there.
  function demandChatTools(authority) {
    const id = primary();
    if (!id) throw remoteError('invalid_request', 'checks_off');
    if (usesDesktopOnlyFamily(sessionAccess.requireVisible(id))) authority.demand(PC_TOOLS, id);
  }

  function row(reminder, held) {
    const next = reminder.enabled === false ? [] : nextReminderOccurrences(reminder, now(), 1);
    const waiting = held.find((entry) => entry.reminder_id === reminder.id);
    return {
      id: String(reminder.id || ''),
      kind: reminder.action === CHECK ? 'check' : 'reminder',
      label: cleanText(reminder.label, 200),
      words: cleanText(reminder.prompt, 4000),
      cadence: cadenceOf(reminder),
      on: reminder.enabled !== false,
      next_at: Number.isFinite(next[0]) ? pcClock(next[0]) : '',
      held: waiting ? (HELD_REASONS.has(waiting.reason) ? waiting.reason : 'waiting') : '',
    };
  }

  function list() {
    const held = heldRows();
    const chat = primary();
    const flags = backendService.featureFlags || {};
    return {
      today: pcClock(now()).slice(0, 10),
      schedules: shown(chat).map((reminder) => row(reminder, held)),
      // A check needs the Jenny chat it runs in.
      can_add_check: flags.primary_chat !== false && flags.primary_scheduled_checks !== false && Boolean(chat),
    };
  }

  function announce() {
    try { backendService.homeAssistantService?.announceReminders?.(); } catch { /* Home reads them when it opens */ }
  }

  function changeCheck(input) {
    const answer = backendService.primarySchedules?.change?.({ ...input, caller_session_id: primary() });
    if (answer?.ok !== true) {
      const [word, detail] = CHANGE_REFUSALS[answer?.reason] || ['not_reachable', 'backend'];
      throw remoteError(word, detail);
    }
    announce();
    return answer.check.reminder_id;
  }

  // Home's own path for a plain reminder: merge over the stored one, its limits, then the write.
  function saveReminder(partial) {
    try {
      const { reminder, event } = prepareReminderUpsert(config(), partial, now());
      assertProactiveReminderIpcPayload(config(), reminder);
      config().upsertReminder(reminder);
      if (event) backendService.primaryChatControls?.recordScheduleEvent?.(event);
    } catch (err) {
      throw remoteError(...(err?.code === 'proactive_reminder_write_failed' ? ['not_reachable', 'backend']
        : ['invalid_request', records().length >= 50 && !partial.id ? 'too_many_schedules' : 'bad_schedule']));
    }
    announce();
  }

  function cadenceFields(cadence) {
    const fields = parseCadence(cadence, now(), { minMinutes: REMINDER_MIN_MINUTES });
    if (!fields) throw remoteError('invalid_request', 'bad_schedule');
    return fields;
  }

  const rowOf = (id) => ({ schedule: row(stored(id), heldRows()) });

  function create(_actor, params, { authority }) {
    if (!params.label.trim()) throw remoteError('invalid_request', 'bad_schedule');
    if (params.kind === 'check') {
      demandChatTools(authority);
      return rowOf(changeCheck({ action: 'create', label: params.label, instruction: params.words, cadence: params.cadence }));
    }
    const before = new Set(records().map((entry) => entry.id));
    saveReminder({ label: params.label.trim(), prompt: params.words.trim(), ...cadenceFields(params.cadence), enabled: true });
    const made = records().find((entry) => !before.has(entry.id));
    if (!made) throw remoteError('not_reachable', 'backend');
    return rowOf(made.id);
  }

  function update(_actor, params, { authority }) {
    const prior = stored(params.id);
    if (params.label !== undefined && !params.label.trim()) throw remoteError('invalid_request', 'bad_schedule');
    if (prior.action === CHECK) {
      // Another time can be a minute from now, which is running it.
      if (params.words !== undefined || params.cadence !== undefined || params.on === true) demandChatTools(authority);
      const edits = {
        ...(params.label === undefined ? {} : { label: params.label }),
        ...(params.words === undefined ? {} : { instruction: params.words }),
        ...(params.cadence === undefined ? {} : { cadence: params.cadence }),
      };
      if (Object.keys(edits).length) changeCheck({ action: 'update', reminder_id: prior.id, ...edits });
      if (params.on !== undefined && params.on !== (prior.enabled !== false)) changeCheck({ action: params.on ? 'enable' : 'disable', reminder_id: prior.id });
      return rowOf(prior.id);
    }
    const cadence = params.cadence === undefined ? {} : cadenceFields(params.cadence);
    saveReminder({
      id: prior.id, ...cadence,
      // A one-off moved to a new time rings again.
      ...(cadence.onceAt && cadence.onceAt !== prior.onceAt ? { lastFiredAt: '' } : {}),
      ...(params.label === undefined ? {} : { label: params.label.trim() }),
      ...(params.words === undefined ? {} : { prompt: params.words.trim() }),
      ...(params.on === undefined ? {} : { enabled: params.on }),
    });
    return rowOf(prior.id);
  }

  function remove(_actor, params) {
    const { id } = stored(params.id);
    const event = reminderDeleteEvent(config(), id);
    try { config().deleteReminder(id); } catch { throw remoteError('not_reachable', 'backend'); }
    try { if (event) backendService.primaryChatControls?.recordScheduleEvent?.(event); } catch { /* the log never blocks the delete */ }
    announce();
    return { deleted: true };
  }

  const heldAnswer = (answer) => {
    if (answer?.ok === true) return { done: true };
    throw remoteError('invalid_request', answer?.reason === 'still_waiting' ? 'still_waiting' : 'not_held');
  };

  async function runHeld(_actor, params, { authority }) {
    stored(params.id);
    demandChatTools(authority);
    return heldAnswer(await backendService.primaryScheduledChecks?.runHeld?.(params.id));
  }

  const handlers = Object.freeze({
    'schedules.list': list,
    'schedules.create': create,
    'schedules.update': update,
    'schedules.delete': remove,
    'schedules.run_held': runHeld,
    'schedules.skip_held': async (_actor, params) => heldAnswer(await backendService.primaryScheduledChecks?.skipHeld?.(stored(params.id).id)),
  });
  return Object.freeze({ handlers });
}

module.exports = { createRemoteSchedulesAdapter };
