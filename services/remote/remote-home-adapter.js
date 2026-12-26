'use strict';

// Home, the calendar and usage from a phone with Full control (row 277, G24): the open loops, the notes of the
// scratchpad, the calendar and what Jenny used, through the writers the PC's own Home uses. Reminders are with the
// schedules (remote-schedules-adapter.js). A loop kept from a chat phones may not see is not there for them.
const { remoteError } = require('./remote-errors');
const { cleanText } = require('./remote-snapshot-projector');
const { multiline } = require('./remote-board-parts');
const { REMOTE_LIMITS } = require('./remote-limits');
const { computeUsageStats, localDateKey } = require('../usage-rollup-stats');
const { isLocalEngine } = require('../backend/session-lockdown-gate');

const LOOPS_MAX = 100;
const DONE_MAX = 20;
const EVENTS_MAX = 400;
const EVENT_FIELDS = Object.freeze({ title: 'title', start: 'start', end: 'end', all_day: 'allDay', notes: 'notes', repeats: 'recurrence', category: 'categoryId' });
const USAGE_RANGES = Object.freeze(['1d', '7d', '30d', 'all']);

function createRemoteHomeAdapter({ backendService, sessionAccess, appServices = {}, now = () => new Date() } = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the Home adapter needs the backend and session access');

  function config() {
    const service = backendService.configService;
    if (typeof service?.getHomeConfig !== 'function') throw remoteError('not_reachable', 'backend');
    return service;
  }

  function calendar() {
    const service = appServices.getCalendar?.() || null;
    if (!service) throw remoteError('not_reachable', 'calendar');
    return service;
  }

  /* ---- open loops ---- */

  function loops() {
    const rows = config().getState()?.followUps;
    return (Array.isArray(rows) ? rows : []).filter((row) => row && !row.archivedAt && !(row.sessionId && sessionAccess.isHidden(row.sessionId)));
  }

  function loopRow(row) {
    return {
      loop_id: String(row.id), label: cleanText(row.label, 200), details: multiline(row.body, 4000),
      state: row.status === 'resolved' ? 'done' : row.status === 'deferred' ? 'later' : 'open',
      until: row.status === 'deferred' ? cleanText(row.deferredUntil, 40) : '', updated_at: cleanText(row.updatedAt, 40),
      session_id: row.sessionId && sessionAccess.isVisible(row.sessionId) ? row.sessionId : '',
    };
  }

  function requireLoop(id) {
    const found = loops().find((row) => row.id === id);
    if (!found) throw remoteError('not_found');
    return found;
  }

  const write = (work) => {
    try { work(config()); } catch (err) {
      if (err?.name === 'RemoteError') throw err;
      throw remoteError('not_reachable', 'home');
    }
    return home();
  };

  function home() {
    const newest = (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt));
    const rows = loops();
    const live = rows.filter((row) => row.status !== 'resolved').sort(newest);
    const done = rows.filter((row) => row.status === 'resolved').sort(newest);
    return {
      loops: [...live.slice(0, LOOPS_MAX), ...done.slice(0, DONE_MAX)].map(loopRow),
      notes: config().getHomeConfig().scratchpad.notes.map((note) => ({
        note_id: note.id, title: cleanText(note.title, 60), text: note.text, updated_at: note.updatedAt,
      })),
    };
  }

  const loopAdd = (_actor, params) => write((service) => service.upsertFollowUp({ label: params.label, body: params.details || '' }));

  const loopEdit = (_actor, params) => write((service) => {
    requireLoop(params.loop_id);
    const patch = {};
    if (params.label !== undefined) patch.label = params.label;
    if (params.details !== undefined) patch.body = params.details;
    service.updateFollowUp(params.loop_id, patch);
  });

  const loopMove = (_actor, params) => write((service) => {
    const row = requireLoop(params.loop_id);
    if (params.to === 'done') service.resolveFollowUp(row.id);
    else if (params.to === 'open') service.activateFollowUp(row.id);
    else {
      if (row.status === 'resolved') throw remoteError('invalid_request', 'loop_done');
      service.deferFollowUp(row.id, params.to);
    }
  });

  const loopDelete = (_actor, params) => write((service) => { requireLoop(params.loop_id); service.deleteFollowUp(params.loop_id); });

  const noteSave = (_actor, params) => write((service) => {
    const { notes } = service.getHomeConfig().scratchpad;
    const note = notes.find((entry) => entry.id === params.note_id);
    if (!note) throw remoteError('not_found');
    if (note.text !== params.was && note.text !== params.text) throw remoteError('stale_approval', 'note_changed');
    const next = notes.map((entry) => (entry === note ? { ...entry, text: params.text, updatedAt: now().toISOString() } : entry));
    service.updateHomeConfig({ scratchpad: { notes: next } });
  });

  /* ---- the calendar ---- */

  function eventsBetween(service, { start, end }) {
    const state = service.getState({ start, end });
    const source = new Map(state.events.map((event) => [event.id, event]));
    const rows = state.instances.slice(0, EVENTS_MAX).map((item) => ({
      event_id: item.readonly ? '' : String(item.eventId || ''), title: cleanText(item.title, 200), start: item.start, end: item.end,
      all_day: item.allDay === true, notes: multiline(item.notes, 2000), category: cleanText(item.categoryId, 40),
      repeats: source.get(item.eventId)?.recurrence || 'none', changed_at: String(source.get(item.eventId)?.updatedAt || ''),
      // Where a repeating event began: an edit of every time of it starts from there.
      first_start: source.get(item.eventId)?.start || item.start, first_end: source.get(item.eventId)?.end || item.end,
    }));
    return {
      events: rows, more: state.instances.length > EVENTS_MAX, today: localDateKey(now()),
      categories: state.categories.map((entry) => ({ id: entry.id, label: cleanText(entry.label, 40) })),
      not_loaded: (state.uncoveredFeeds || []).map((name) => cleanText(name, 80)).slice(0, 20),
    };
  }

  const calendarList = (_actor, params) => {
    if (params.end < params.start) throw remoteError('invalid_request', 'bad_params');
    return eventsBetween(calendar(), params);
  };

  function eventOf(params) {
    const event = {};
    for (const [from, to] of Object.entries(EVENT_FIELDS)) if (params[from] !== undefined) event[to] = params[from];
    return event;
  }

  // The service refuses by throwing; what it can refuse here is a time that is not one and a calendar that is full.
  function changeCalendar(work) {
    const service = calendar();
    try { work(service); } catch (err) {
      if (err?.name === 'RemoteError') throw err;
      throw remoteError('invalid_request', /full/.test(String(err?.message)) ? 'calendar_full' : 'bad_event');
    }
    return { saved: true };
  }

  function requireEvent(service, id) {
    const found = service.getState().events.find((event) => event.id === id);
    if (!found) throw remoteError('not_found');
    return found;
  }

  const calendarCreate = (_actor, params) => changeCalendar((service) => service.createEvent(eventOf(params)));
  const calendarUpdate = (_actor, params) => changeCalendar((service) => {
    const found = requireEvent(service, params.event_id);
    // An edit carries every field, so one made on an older reading would take back what the PC changed since.
    if (String(found.updatedAt || '') !== params.seen_at) throw remoteError('stale_approval', 'event_changed');
    const only = params.only !== undefined && found.recurrence !== 'none';
    // One time of a repeating event becomes an event of its own, which holds only what it is given.
    const base = only ? { title: found.title, notes: found.notes, allDay: found.allDay, categoryId: found.categoryId } : {};
    service.updateEvent(found.id, { ...base, ...eventOf(params), ...(only ? { occurrenceStart: params.only } : {}) });
  });
  const calendarDelete = (_actor, params) => changeCalendar((service) => { requireEvent(service, params.event_id); service.deleteEvent(params.event_id); });

  /* ---- usage: totals and model names only, never a chat ---- */

  function usage() {
    let rollup;
    try { rollup = backendService.usageHistory?.getRollupSnapshot?.() ?? null; } catch { throw remoteError('not_reachable', 'usage'); }
    const stats = computeUsageStats(rollup, { now: now(), isLocalProvider: (provider) => isLocalEngine(provider) });
    return {
      ranges: Object.fromEntries(USAGE_RANGES.filter((key) => stats.ranges?.[key]).map((key) => {
        const range = stats.ranges[key];
        return [key, {
          turns: range.turns, total_tokens: range.total_tokens,
          local_share: range.local_share, active_days: range.active_days, tokens_per_second: range.avg_tokens_per_second,
          models: range.top_models.map((entry) => ({ model: cleanText(entry.model, REMOTE_LIMITS.DEVICE_LABEL_MAX * 2), total_tokens: entry.total_tokens, share: entry.share })),
        }];
      })),
      days: stats.heatmap,
    };
  }

  return Object.freeze({
    handlers: Object.freeze({
      'usage.stats': usage,
      'home.get': home, 'home.loop_add': loopAdd, 'home.loop_edit': loopEdit, 'home.loop_move': loopMove, 'home.loop_delete': loopDelete,
      'home.note_save': noteSave,
      'calendar.list': calendarList, 'calendar.create': calendarCreate, 'calendar.update': calendarUpdate, 'calendar.delete': calendarDelete,
    }),
  });
}

module.exports = { createRemoteHomeAdapter };
