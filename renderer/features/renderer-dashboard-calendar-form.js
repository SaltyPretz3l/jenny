/* Inline create/edit event form for the Home dashboard calendar widget.
 * Pure markup + DOM read helpers — the calendar controller owns state and
 * submission. All controls are inventory primitives (text/date/time/select
 * fields, toggle switch, action buttons); raw form elements are forbidden
 * outside renderer/inventory.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardCalendarForm = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const windowRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const { pad2 } = windowRef.rendererDashboardWidgetsCore
    || (typeof require === 'function' ? require('./renderer-dashboard-widgets-core') : {});

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function resolvePrimitives(deps = {}) {
    return {
      actionButton: deps.actionButton
        || (typeof windowRef.inventoryActionButton === 'function' ? windowRef.inventoryActionButton : null),
      urlField: deps.urlField
        || (typeof windowRef.inventoryUrlField === 'function' ? windowRef.inventoryUrlField : null),
      textField: deps.textField
        || (typeof windowRef.inventoryTextField === 'function' ? windowRef.inventoryTextField : null),
      dateField: deps.dateField
        || (typeof windowRef.inventoryDateField === 'function' ? windowRef.inventoryDateField : null),
      timeField: deps.timeField
        || (typeof windowRef.inventoryTimeField === 'function' ? windowRef.inventoryTimeField : null),
      selectField: deps.selectField
        || (typeof windowRef.inventorySelectField === 'function' ? windowRef.inventorySelectField : null),
      toggleSwitch: deps.toggleSwitch
        || windowRef.inventoryToggleSwitch
        || null,
    };
  }

  const RECURRENCE_OPTIONS = [
    { value: 'none', label: jt('dashboard.calendar.form.doesNotRepeat', 'Does not repeat') },
    { value: 'daily', label: jt('dashboard.calendar.form.daily', 'Daily') },
    { value: 'weekdays', label: jt('dashboard.calendar.form.weekdays', 'Weekdays (Mon–Fri)') },
    { value: 'weekly', label: jt('dashboard.calendar.form.weekly', 'Weekly') },
    { value: 'biweekly', label: jt('dashboard.calendar.form.everyTwoWeeks', 'Every two weeks') },
    { value: 'monthly', label: jt('dashboard.calendar.form.monthly', 'Monthly') },
    { value: 'yearly', label: jt('dashboard.calendar.form.yearly', 'Yearly') },
  ];

  // Default create values: the next half-hour slot (or an explicit slot the
  // controller derived from a grid click).
  function buildDefaultCreateValues(now, slot = null) {
    const reference = slot instanceof Date ? slot : (() => {
      const rounded = new Date(now.getTime());
      rounded.setMinutes(now.getMinutes() < 30 ? 30 : 60, 0, 0);
      return rounded;
    })();
    const end = new Date(reference.getTime() + 30 * 60000);
    const endValue = reference.getHours() === 23 && reference.getMinutes() === 30
      ? '23:59'
      : `${pad2(end.getHours())}:${pad2(end.getMinutes())}`;
    return {
      id: '',
      title: '',
      date: `${reference.getFullYear()}-${pad2(reference.getMonth() + 1)}-${pad2(reference.getDate())}`,
      start: `${pad2(reference.getHours())}:${pad2(reference.getMinutes())}`,
      end: endValue,
      allDay: false,
      categoryId: 'default',
      recurrence: 'none',
      notes: '',
    };
  }

  // Edit values seeded from the stored event (whole-series semantics: the
  // anchor start/end define the series, not the clicked occurrence).
  function buildEditValues(event) {
    const start = String(event?.start || '');
    const end = String(event?.end || '');
    return {
      id: String(event?.id || ''),
      title: String(event?.title || ''),
      date: start.slice(0, 10),
      start: start.slice(11, 16),
      end: end.slice(11, 16),
      originalStart: start,
      originalEnd: end,
      originalAllDay: event?.allDay === true,
      allDay: event?.allDay === true,
      categoryId: String(event?.categoryId || 'default'),
      recurrence: String(event?.recurrence || 'none'),
      notes: String(event?.notes || ''),
    };
  }

  function buildEventFormMarkup({ values, categories, error, deps } = {}) {
    const p = resolvePrimitives(deps);
    if (!p.actionButton || !p.textField || !p.dateField || !p.timeField || !p.selectField || !p.toggleSwitch) {
      return '';
    }
    const v = values || buildDefaultCreateValues(new Date());
    const isEdit = Boolean(v.id);
    // A recurring event opened from a specific occurrence can be saved for just
    // that occurrence or the whole series (scope buttons below).
    const occScope = isEdit && v.recurrence !== 'none' && Boolean(v.occurrenceStart);
    const categoryOptions = (Array.isArray(categories) && categories.length
      ? categories
      : [{ id: 'default', label: jt('dashboard.calendar.form.defaultCategory', 'Default') }]
    ).map((category) => ({ value: category.id, label: category.label }));

    const timeFields = v.allDay ? '' : ''
      + p.timeField({
        id: 'calFormStart', label: jt('dashboard.calendar.form.start', 'Start'), value: v.start, step: '300',
        dataset: { 'cal-form-field': 'start' },
      })
      + p.timeField({
        id: 'calFormEnd', label: jt('dashboard.calendar.form.end', 'End'), value: v.end, step: '300',
        dataset: { 'cal-form-field': 'end' },
      });

    return ''
      + '<div class="cal-form" data-cal-form="1" role="dialog" aria-labelledby="calFormHeading">'
      + `<div class="cal-form__heading" id="calFormHeading">${escapeHtml(isEdit ? jt('dashboard.calendar.form.editEvent', 'Edit event') : jt('dashboard.calendar.form.newEvent', 'New event'))}`
      + (isEdit && v.recurrence !== 'none'
        ? `<span class="cal-form__series-note">${occScope
          ? escapeHtml(jt('dashboard.calendar.form.recurringScopeHint', 'recurring event — choose a scope when saving'))
          : escapeHtml(jt('dashboard.calendar.form.wholeSeriesHint', 'edits apply to the whole series'))}</span>`
        : '')
      + '</div>'
      + (error ? `<div class="cal-form__error" role="alert">${escapeHtml(error)}</div>` : '')
      + '<div class="cal-form__row cal-form__row--title">'
      + p.textField({
        id: 'calFormTitle', label: jt('dashboard.calendar.form.title', 'Title'), value: v.title, maxLength: 200,
        placeholder: jt('dashboard.calendar.form.eventTitle', 'Event title'), spellcheck: true, dataset: { 'cal-form-field': 'title' },
      })
      + '</div>'
      + '<div class="cal-form__row">'
      + p.dateField({
        id: 'calFormDate', label: jt('dashboard.calendar.form.date', 'Date'), value: v.date,
        dataset: { 'cal-form-field': 'date' },
      })
      + timeFields
      + `<div class="cal-form__toggle">${p.toggleSwitch.toggleSwitch({
        id: 'calFormAllDay', label: jt('dashboard.calendar.form.allDay', 'All day'), checked: v.allDay === true,
      })}</div>`
      + '</div>'
      + '<div class="cal-form__row">'
      + p.selectField({
        id: 'calFormCategory', label: jt('dashboard.calendar.form.category', 'Category'), value: v.categoryId,
        options: categoryOptions, dataset: { 'cal-form-field': 'category' },
      })
      + p.selectField({
        id: 'calFormRecurrence', label: jt('dashboard.calendar.form.repeats', 'Repeats'), value: v.recurrence,
        options: RECURRENCE_OPTIONS, dataset: { 'cal-form-field': 'recurrence' },
      })
      + '</div>'
      + '<div class="cal-form__row cal-form__row--notes">'
      + p.textField({
        id: 'calFormNotes', label: jt('dashboard.calendar.form.notes', 'Notes'), value: v.notes, multiline: true, maxLength: 2000,
        spellcheck: true,
        dataset: { 'cal-form-field': 'notes' },
      })
      + '</div>'
      + '<div class="cal-form__actions">'
      + (occScope
        ? p.actionButton({ variant: 'primary', label: jt('dashboard.calendar.form.saveThisEvent', 'Save this event'), dataset: { 'cal-form-action': 'save-occurrence' } })
          + p.actionButton({ variant: 'secondary', label: jt('dashboard.calendar.form.saveAllEvents', 'Save all events'), dataset: { 'cal-form-action': 'save' } })
        : p.actionButton({ variant: 'primary', label: isEdit ? jt('common.save', 'Save') : jt('dashboard.calendar.form.create', 'Create'), dataset: { 'cal-form-action': 'save' } }))
      + p.actionButton({ variant: 'ghost', label: jt('common.cancel', 'Cancel'), dataset: { 'cal-form-action': 'cancel' } })
      + (isEdit
        ? p.actionButton({
          variant: 'danger', label: occScope ? jt('dashboard.calendar.form.deleteSeries', 'Delete series') : jt('common.delete', 'Delete'),
          dataset: { 'cal-form-action': 'delete' },
        })
        : '')
      + '</div>'
      + '</div>';
  }

  // Reads live field values back out of a rendered form (used on save, and
  // before any repaint that would rebuild the form's DOM).
  function readEventFormValues(rootEl, previous = {}) {
    if (!rootEl) {
      return { ...previous };
    }
    const read = (selector) => rootEl.querySelector(selector)?.value;
    const allDayEl = rootEl.querySelector('[data-inv-toggle="calFormAllDay"]');
    return {
      ...previous,
      title: read('#calFormTitle') ?? previous.title ?? '',
      date: read('#calFormDate') ?? previous.date ?? '',
      start: read('#calFormStart') ?? previous.start ?? '',
      end: read('#calFormEnd') ?? previous.end ?? '',
      allDay: allDayEl
        ? allDayEl.getAttribute('aria-checked') === 'true'
        : previous.allDay === true,
      categoryId: read('#calFormCategory') ?? previous.categoryId ?? 'default',
      recurrence: read('#calFormRecurrence') ?? previous.recurrence ?? 'none',
      notes: read('#calFormNotes') ?? previous.notes ?? '',
    };
  }

  const DAY_MS = 86400000;

  // Days between the stored event's start and end dates that a save keeps (the
  // form shows one date, so a multi-day event's end date rides along hidden).
  // A plain overnight timed event (next-day end clock before its start clock) is
  // exactly what buildEventPayload's rollover rebuilds from the typed times, so
  // it keeps no offset: shortening 22:00-02:00 to end 23:30 stays same-day.
  function endDayOffset(values) {
    const v = values || {};
    const originalStart = String(v.originalStart || '');
    const originalEnd = String(v.originalEnd || '');
    const originalDay = Date.parse(`${originalStart.slice(0, 10)}T00:00Z`);
    const originalEndDay = Date.parse(`${originalEnd.slice(0, 10)}T00:00Z`);
    if (!Number.isFinite(originalDay) || !Number.isFinite(originalEndDay)
      || (v.originalAllDay === true) !== (v.allDay === true)) {
      return 0;
    }
    const days = Math.round((originalEndDay - originalDay) / DAY_MS);
    const overnight = v.allDay !== true && days === 1
      && originalEnd.slice(11, 16) < originalStart.slice(11, 16);
    return overnight ? 0 : days;
  }

  function shiftLocalStamp(stamp, days) {
    // UTC is only a wall-clock arithmetic coordinate; stored values stay local.
    const clock = Date.parse(`${stamp}Z`);
    return Number.isFinite(clock) ? new Date(clock + days * DAY_MS).toISOString().slice(0, 16) : '';
  }

  // "Save all events" opened from a clicked occurrence: the form showed that
  // occurrence's date, so move the series anchor by the same day delta the user
  // applied to the occurrence rather than re-anchoring the series on it.
  function rebaseSeriesPayload(payload, values) {
    const anchorDay = Date.parse(`${String(values?.originalStart || '').slice(0, 10)}T00:00Z`);
    const occurrenceDay = Date.parse(`${String(values?.occurrenceStart || '').slice(0, 10)}T00:00Z`);
    if (!payload || !Number.isFinite(anchorDay) || !Number.isFinite(occurrenceDay)) {
      return payload;
    }
    const delta = Math.round((anchorDay - occurrenceDay) / DAY_MS);
    const start = shiftLocalStamp(payload.start, delta);
    const end = shiftLocalStamp(payload.end, delta);
    return delta && start && end ? { ...payload, start, end } : payload;
  }

  // Create payload for a fully parsed quick-add phrase (no form involved).
  function buildQuickAddPayload(parsed) {
    const start = parsed.allDay ? `${parsed.date}T00:00` : `${parsed.date}T${parsed.start}`;
    const end = parsed.allDay ? `${parsed.date}T00:00` : `${parsed.date}T${parsed.end}`;
    return {
      title: String(parsed.title || ''),
      start,
      end,
      allDay: parsed.allDay === true,
      categoryId: 'default',
      recurrence: 'none',
      notes: '',
    };
  }

  // Converts form values into a calendar.createEvent/updateEvent payload.
  // Returns { payload } or { error } — the schema-side normalizer is the
  // real validator; this only catches what would silently misfire.
  function buildEventPayload(values) {
    const v = values || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v.date || ''))) {
      return { error: jt('dashboard.calendar.form.pickDateError', 'Pick a date for the event.') };
    }
    if (v.allDay !== true) {
      if (!/^\d{2}:\d{2}$/.test(String(v.start || ''))) {
        return { error: jt('dashboard.calendar.form.pickStartTimeError', 'Pick a start time (or mark the event all-day).') };
      }
      if (!/^\d{2}:\d{2}$/.test(String(v.end || ''))) {
        return { error: jt('dashboard.calendar.form.pickEndTimeError', 'Pick an end time (or mark the event all-day).') };
      }
    }
    // A stored multi-day event keeps its hidden end-date offset (moved with
    // the date); the typed times win.
    const endOffset = endDayOffset(v) * DAY_MS;
    if (v.allDay !== true && String(v.end) === String(v.start) && endOffset === 0) {
      return { error: jt('dashboard.calendar.form.endAfterStartError', 'End time must be after start time.') };
    }
    const start = v.allDay === true ? `${v.date}T00:00` : `${v.date}T${v.start}`;
    // UTC is only a wall-clock arithmetic coordinate; stored values stay local.
    const startClock = Date.parse(`${start}Z`);
    let endClock = Date.parse(`${v.date}T${v.allDay === true ? '00:00' : v.end}Z`) + endOffset;
    if (v.allDay !== true && endClock <= startClock) endClock += DAY_MS;
    if (!Number.isFinite(startClock) || !Number.isFinite(endClock)) {
      return { error: jt('dashboard.calendar.form.pickEndTimeError', 'Pick an end time (or mark the event all-day).') };
    }
    const end = new Date(endClock).toISOString().slice(0, 16);
    return {
      payload: {
        title: String(v.title || ''),
        start,
        end,
        allDay: v.allDay === true,
        categoryId: String(v.categoryId || 'default'),
        recurrence: String(v.recurrence || 'none'),
        notes: String(v.notes || ''),
      },
    };
  }

  // ---- ICS feed manager panel ----

  function buildFeedRowMarkup(p, feed, meta) {
    const status = meta
      ? (meta.ok ? 'ok' : 'error')
      : 'pending';
    const statusText = meta?.warning || (status === 'ok' ? 'OK' : jt('dashboard.calendar.feeds.waitingForFirstFetch', 'waiting for first fetch'));
    return ''
      + `<div class="cal-feeds__row" data-state="${status}">`
      + `<span class="cal-feeds__name">${escapeHtml(feed.name || feed.id)}</span>`
      + `<span class="cal-feeds__url">${escapeHtml(feed.url || '')}</span>`
      + `<span class="cal-feeds__status">${escapeHtml(statusText)}</span>`
      + p.actionButton({
        variant: 'ghost', size: 'sm', label: jt('common.remove', 'Remove'),
        ariaLabel: jt('dashboard.calendar.form.removeFeed', 'Remove feed {name}', { name: feed.name || feed.id }),
        title: jt('dashboard.calendar.form.removeFeed', 'Remove feed {name}', { name: feed.name || feed.id }),
        dataset: { 'cal-feed-remove': String(feed.id || '') },
      })
      + '</div>';
  }

  /**
   * Feeds panel: configured ICS subscriptions (from homeConfig) with their
   * live fetch status (from the calendar snapshot's feeds meta), plus an
   * add-feed row. Colors come from the palette-safe category enum.
   */
  function buildFeedsPanelMarkup({ feeds, feedsMeta, categories, error, deps } = {}) {
    const p = resolvePrimitives(deps);
    if (!p.actionButton || !p.textField || !p.urlField || !p.selectField) {
      return '';
    }
    const configured = Array.isArray(feeds) ? feeds : [];
    const metaById = new Map((Array.isArray(feedsMeta) ? feedsMeta : []).map((meta) => [meta.id, meta]));
    const colorOptions = (Array.isArray(categories) && categories.length
      ? categories
      : [{ id: 'default', label: jt('dashboard.calendar.form.defaultCategory', 'Default') }]
    ).map((category) => ({ value: category.id, label: category.label }));
    return ''
      + '<div class="cal-feeds" data-cal-feeds="1">'
      + '<div class="cal-form__heading">' + escapeHtml(jt('dashboard.calendar.form.calendarFeeds', 'Calendar feeds'))
      + '<span class="cal-form__series-note">' + escapeHtml(jt('dashboard.calendar.form.feedSubscriptionHint', 'read-only ICS subscriptions (Outlook/Google publish links)')) + '</span>'
      + '</div>'
      + (error ? `<div class="cal-form__error" role="alert">${escapeHtml(error)}</div>` : '')
      + (configured.length
        ? configured.map((feed) => buildFeedRowMarkup(p, feed, metaById.get(feed.id))).join('')
        : '<div class="cal-feeds__empty">' + escapeHtml(jt('dashboard.calendar.form.noFeeds', 'No feeds yet.')) + '</div>')
      + '<div class="cal-feeds__add">'
      + p.textField({
        id: 'calFeedName', label: jt('dashboard.calendar.form.feedName', 'Name'), placeholder: jt('dashboard.calendar.form.teamCalendarPlaceholder', 'Team calendar'), maxLength: 80,
        dataset: { 'cal-feed-field': 'name' },
      })
      + p.urlField({
        id: 'calFeedUrl', label: jt('dashboard.calendar.form.icsUrl', 'ICS URL'), placeholder: jt('dashboard.calendar.form.icsUrlPlaceholder', 'https://…/calendar.ics'),
        dataset: { 'cal-feed-field': 'url' },
      })
      + p.selectField({
        id: 'calFeedColor', label: jt('dashboard.calendar.form.color', 'Color'), value: 'default', options: colorOptions,
        dataset: { 'cal-feed-field': 'color' },
      })
      + p.actionButton({ variant: 'secondary', size: 'sm', label: jt('dashboard.calendar.form.addFeed', 'Add feed'), dataset: { 'cal-feed-add': '1' } })
      + '</div>'
      + `<div class="cal-form__actions">${p.actionButton({
        variant: 'ghost', label: jt('common.done', 'Done'), dataset: { 'cal-feeds-close': '1' },
      })}</div>`
      + '</div>';
  }

  function readFeedFormValues(rootEl) {
    if (!rootEl) {
      return { name: '', url: '', colorId: 'default' };
    }
    return {
      name: String(rootEl.querySelector('#calFeedName')?.value || '').trim(),
      url: String(rootEl.querySelector('#calFeedUrl')?.value || '').trim(),
      colorId: String(rootEl.querySelector('#calFeedColor')?.value || 'default'),
    };
  }

  return {
    buildDefaultCreateValues,
    buildEditValues,
    buildEventFormMarkup,
    buildEventPayload,
    buildFeedsPanelMarkup,
    buildQuickAddPayload,
    endDayOffset,
    readEventFormValues,
    rebaseSeriesPayload,
    readFeedFormValues,
  };
});
