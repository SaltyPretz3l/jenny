/* Left-rail markup and projections for the Home dashboard calendar. The rail
 * derives entirely from the visible week and current snapshot; it owns no
 * independent navigation or persistence state.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardCalendarRail = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const windowRef = typeof globalThis !== 'undefined' ? globalThis : {};
  // Sunday-first single letters, matching grid.js's computeWeekStart anchor —
  // the mini-month and the week strip both index straight off this array.
  const WEEKDAY_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const MAX_STRIP_DOTS = 3;

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function resolveActionButton(actionButton) {
    if (typeof actionButton === 'function') {
      return actionButton;
    }
    return typeof windowRef.inventoryActionButton === 'function'
      ? windowRef.inventoryActionButton
      : null;
  }

  const { addLocalDays, startOfLocalDay } = windowRef.rendererDashboardWidgetsCore
    || (typeof require === 'function' ? require('./renderer-dashboard-widgets-core') : {});

  // Shared event helpers live in the grid module; resolved lazily so a harness
  // that assigns the global after this factory runs still gets it.
  function resolveGridModule() {
    return windowRef.rendererDashboardCalendarGrid
      || (typeof require === 'function' ? require('./renderer-dashboard-calendar-grid') : null);
  }

  function categoryClass(instance) {
    return resolveGridModule().categoryClass(instance);
  }

  function instanceOverlapsDay(instance, day, gridModule) {
    return gridModule.instanceOverlapsRange(instance, startOfLocalDay(day).getTime(), addLocalDays(day, 1).getTime());
  }

  function findUpNext(instances, now, gridModule) {
    return (Array.isArray(instances) ? instances : [])
      .filter((instance) => {
        if (instance.allDay === true || !instanceOverlapsDay(instance, now, gridModule)) {
          return false;
        }
        const end = gridModule.parseLocalDateTime(instance.end);
        return end && end.getTime() > now.getTime();
      })
      .sort((a, b) => String(a.start).localeCompare(String(b.start)))[0] || null;
  }

  function formatRelative(now, start) {
    return resolveGridModule().formatRelative(now, start);
  }

  function buildUpNextMarkup({ instances, now, gridModule, compact = false } = {}) {
    if (!gridModule || !(now instanceof Date)) {
      return '';
    }
    const instance = findUpNext(instances, now, gridModule);
    if (!instance) {
      return '';
    }
    const start = gridModule.parseLocalDateTime(instance.start);
    const end = gridModule.parseLocalDateTime(instance.end);
    if (!start || !end) {
      return '';
    }
    const title = resolveGridModule().instanceTitle(instance);
    const time = `${gridModule.formatTimeShort(start)} – ${gridModule.formatTimeShort(end)}`;
    if (compact) {
      return '<div class="cal-compact-up-next">'
        + '<span class="cal-rail__eyebrow">' + escapeHtml(jt('dashboard.calendar.rail.upNext', 'Up next')) + '</span>'
        + `<span class="cal-compact-up-next__text">${escapeHtml(title)} · ${escapeHtml(time)} · <span data-cal-rel="1" data-cal-start="${escapeHtml(instance.start)}">${escapeHtml(formatRelative(now, start))}</span></span>`
        + '</div>';
    }
    return '<section class="cal-rail__section cal-rail__up-next">'
      + '<div class="cal-rail__eyebrow">' + escapeHtml(jt('dashboard.calendar.rail.upNext', 'Up next')) + '</div>'
      + `<div class="cal-rail__up-next-title">${escapeHtml(title)}</div>`
      + `<div class="cal-rail__up-next-meta">${escapeHtml(time)} · <span data-cal-rel="1" data-cal-start="${escapeHtml(instance.start)}">${escapeHtml(formatRelative(now, start))}</span></div>`
      + '</section>';
  }

  function chooseDayCategory(instances) {
    const counts = new Map();
    let best = null;
    for (let index = 0; index < instances.length; index += 1) {
      const instance = instances[index];
      const id = String(instance.categoryId || 'default');
      const current = counts.get(id) || { count: 0, firstIndex: index, instance };
      current.count += 1;
      counts.set(id, current);
      if (!best || current.count > best.count
        || (current.count === best.count && current.firstIndex < best.firstIndex)) {
        best = current;
      }
    }
    return best?.instance || null;
  }

  // Instances per mini-month cell in start order: one stable sort, then each
  // instance walks only the days it covers (half-open end, as in
  // instanceOverlapsDay), so a cell never re-filters the whole snapshot.
  function bucketMiniMonthDays(instances, gridStart, dayCount, gridModule) {
    const buckets = Array.from({ length: dayCount }, () => []);
    const gridStartMs = startOfLocalDay(gridStart).getTime();
    const sorted = (Array.isArray(instances) ? instances : []).slice()
      .sort((a, b) => String(a.start).localeCompare(String(b.start)));
    for (const instance of sorted) {
      const start = gridModule.parseLocalDateTime(instance?.start);
      const end = gridModule.parseLocalDateTime(instance?.end);
      if (!start || !end) {
        continue;
      }
      const endMs = end.getTime();
      let index = Math.max(0, Math.round((startOfLocalDay(start).getTime() - gridStartMs) / 86400000));
      while (index < dayCount && addLocalDays(gridStart, index).getTime() < endMs) {
        buckets[index].push(instance);
        index += 1;
      }
    }
    return buckets;
  }

  function buildMiniMonth({ weekStart, instances, now, selectedDayKey, actionButton, gridModule } = {}) {
    const button = resolveActionButton(actionButton);
    if (!button || !gridModule || !(weekStart instanceof Date)) {
      return '';
    }
    const rangeAnchor = addLocalDays(weekStart, 3);
    const monthDate = new Date(rangeAnchor.getFullYear(), rangeAnchor.getMonth(), 1);
    const monthEnd = new Date(monthDate.getFullYear(), monthDate.getMonth() + 1, 0);
    const gridStart = gridModule.computeWeekStart(monthDate, 0);
    const finalWeekStart = gridModule.computeWeekStart(monthEnd, 0);
    const dayCount = Math.round((startOfLocalDay(finalWeekStart) - startOfLocalDay(gridStart)) / 86400000) + 7;
    const todayKey = gridModule.formatLocalDate(now);
    const buckets = bucketMiniMonthDays(instances, gridStart, dayCount, gridModule);
    const days = [];
    for (let index = 0; index < dayCount; index += 1) {
      const day = addLocalDays(gridStart, index);
      const dayKey = gridModule.formatLocalDate(day);
      const dayInstances = buckets[index];
      const dotInstance = chooseDayCategory(dayInstances);
      const outside = day.getMonth() !== monthDate.getMonth();
      const fullLabel = gridModule.formatFullDateLabel(day);
      days.push(button({
        plain: true,
        className: `cal-rail-month__day${outside ? ' cal-rail-month__day--outside' : ''}`,
        ariaPressed: dayKey === selectedDayKey,
        ariaLabel: dayKey === todayKey ? jtn('dashboard.calendar.rail.todayEventCount', dayInstances.length, { date: fullLabel, count: dayInstances.length }, 'Today, {date}, {count} event', 'Today, {date}, {count} events') : jtn('dashboard.calendar.rail.dateEventCount', dayInstances.length, { date: fullLabel, count: dayInstances.length }, '{date}, {count} event', '{date}, {count} events'),
        dataset: { 'cal-day-cell': dayKey },
        trustedHtml: `<span class="cal-rail-month__number${dayKey === todayKey ? ' cal-rail-month__number--today' : ''}">${day.getDate()}</span>`
          + `<span class="cal-rail-month__dot ${dotInstance ? categoryClass(dotInstance) : ''}" aria-hidden="true"></span>`,
      }));
    }
    const weekdays = WEEKDAY_LABELS.map((label) => `<span>${label}</span>`).join('');
    return '<section class="cal-rail__section cal-rail-month">'
      + '<div class="cal-rail-month__heading">'
      + `<span class="cal-rail__eyebrow">${escapeHtml(monthDate.toLocaleDateString(globalThis.jennyI18n?.tag?.(), { month: 'long', year: 'numeric' }))}</span>`
      + '<span class="cal-rail-month__nav">'
      + button({ variant: 'ghost', size: 'sm', label: '‹', ariaLabel: jt('dashboard.calendar.rail.previousMonth', 'Previous month'), dataset: { 'cal-rail-nav': 'prev' } })
      + button({ variant: 'ghost', size: 'sm', label: '›', ariaLabel: jt('dashboard.calendar.rail.nextMonth', 'Next month'), dataset: { 'cal-rail-nav': 'next' } })
      + '</span></div>'
      + `<div class="cal-rail-month__weekdays" aria-hidden="true">${weekdays}</div>`
      + `<div class="cal-rail-month__grid" role="group" aria-label="${escapeHtml(jt('dashboard.calendar.rail.jumpToDate', 'Jump to a date'))}">${days.join('')}</div>`
      + '</section>';
  }

  // Distinct category ids for a day, in first-appearance order, capped so a busy
  // day shows a legible cluster instead of a smear.
  function stripDotCategories(dayInstances) {
    const seen = [];
    for (const instance of dayInstances) {
      const id = String(instance?.categoryId || 'default');
      if (!seen.includes(id)) {
        seen.push(id);
      }
      if (seen.length >= MAX_STRIP_DOTS) {
        break;
      }
    }
    return seen;
  }

  function listStripDays(weekStart, weekInstances, gridModule) {
    const safeInstances = Array.isArray(weekInstances) ? weekInstances : [];
    return Array.from({ length: 7 }, (_, index) => {
      const day = addLocalDays(weekStart, index);
      const dayInstances = safeInstances
        .filter((instance) => instanceOverlapsDay(instance, day, gridModule))
        .sort((a, b) => String(a.start).localeCompare(String(b.start)));
      return {
        day,
        index,
        dayKey: gridModule.formatLocalDate(day),
        count: dayInstances.length,
        dots: stripDotCategories(dayInstances),
      };
    });
  }

  /**
   * Seven-cell week strip that lives INSIDE the Daybook agenda card. Cells reuse
   * the mini-month's `data-cal-day-cell` hook, so the calendar controller's
   * existing delegation selects a day (and re-anchors the week) for free.
   */
  function buildWeekStripMarkup({
    weekStart, weekInstances, now, selectedDayKey, actionButton, gridModule,
  } = {}) {
    const button = resolveActionButton(actionButton);
    if (!button || !gridModule || !(weekStart instanceof Date)) {
      return '';
    }
    const todayKey = now instanceof Date ? gridModule.formatLocalDate(now) : '';
    const cells = listStripDays(weekStart, weekInstances, gridModule).map((entry) => {
      const isToday = entry.dayKey === todayKey;
      const dots = entry.dots
        .map((id) => `<span class="cal-week-strip__dot ${categoryClass({ categoryId: id })}"></span>`)
        .join('');
      return button({
        plain: true,
        className: `cal-week-strip__day${isToday ? ' cal-week-strip__day--today' : ''}`
          + `${entry.dayKey === selectedDayKey ? ' cal-week-strip__day--selected' : ''}`,
        ariaPressed: entry.dayKey === selectedDayKey,
        ariaLabel: isToday ? jtn('dashboard.calendar.rail.todayEventCount', entry.count, { date: gridModule.formatFullDateLabel(entry.day), count: entry.count }, 'Today, {date}, {count} event', 'Today, {date}, {count} events') : jtn('dashboard.calendar.rail.dateEventCount', entry.count, { date: gridModule.formatFullDateLabel(entry.day), count: entry.count }, '{date}, {count} event', '{date}, {count} events'),
        dataset: { 'cal-day-cell': entry.dayKey },
        trustedHtml: `<span class="cal-week-strip__letter" aria-hidden="true">${WEEKDAY_LABELS[entry.index]}</span>`
          + `<span class="cal-week-strip__num" aria-hidden="true">${entry.day.getDate()}</span>`
          + `<span class="cal-week-strip__dots" aria-hidden="true">${dots}</span>`,
      });
    });
    return '<div class="cal-week-strip" role="group" aria-label="' + escapeHtml(jt('dashboard.calendar.rail.jumpToDayThisWeek', 'Jump to a day this week')) + '">'
      + cells.join('')
      + '</div>';
  }

  // Repaint key for the strip: the anchor, today, the selection, and each day's
  // count + dot categories. Without it a category change inside an unchanged
  // week would leave stale dots on screen.
  function computeWeekStripDigest({ weekStart, weekInstances, now, selectedDayKey, gridModule } = {}) {
    if (!gridModule || !(weekStart instanceof Date)) {
      return null;
    }
    return [
      gridModule.formatLocalDate(weekStart),
      now instanceof Date ? gridModule.formatLocalDate(now) : '',
      String(selectedDayKey || ''),
      listStripDays(weekStart, weekInstances, gridModule)
        .map((entry) => [entry.dayKey, entry.count, entry.dots]),
    ];
  }

  function buildAgendaSummary({ weekInstances, categories, configFeeds, feeds, actionButton } = {}) {
    const button = resolveActionButton(actionButton);
    if (!button) {
      return '';
    }
    const safeInstances = Array.isArray(weekInstances) ? weekInstances : [];
    const categoryCounts = new Map();
    safeInstances.forEach((instance) => {
      const id = String(instance.categoryId || 'default');
      categoryCounts.set(id, (categoryCounts.get(id) || 0) + 1);
    });
    const categoryRows = (Array.isArray(categories) ? categories : [])
      .filter((category) => categoryCounts.has(String(category.id)))
      .map((category) => '<div class="cal-rail__summary-row">'
        + `<span class="cal-rail__summary-dot ${categoryClass({ categoryId: category.id })}" aria-hidden="true"></span>`
        + `<span>${escapeHtml(category.label || category.id)}</span>`
        + `<span class="cal-rail__summary-count">${categoryCounts.get(String(category.id))}</span>`
        + '</div>');
    const metaById = new Map((Array.isArray(feeds) ? feeds : []).map((feed) => [String(feed.id), feed]));
    const feedRows = (Array.isArray(configFeeds) ? configFeeds : []).map((feed, index) => {
      const meta = metaById.get(String(feed.id));
      const ok = meta?.ok === true && !meta?.warning;
      const status = ok ? '✓' : '!';
      return button({
        plain: true,
        className: 'cal-rail__feed-row',
        ariaLabel: ok ? jt('dashboard.calendar.rail.manageHealthyFeed', 'Manage feed {name}, healthy', { name: feed.name || feed.id }) : jt('dashboard.calendar.rail.manageFeedNeedsAttention', 'Manage feed {name}, needs attention', { name: feed.name || feed.id }),
        dataset: {
          'cal-feeds-toggle': '1',
          'cal-feed-id': String(feed.id || ''),
          'cal-feed-focus': `feed-${index}`,
        },
        trustedHtml: '<span class="cal-rail__feed-icon" aria-hidden="true">◔</span>'
          + `<span>${escapeHtml(feed.name || feed.id)}</span>`
          + `<span class="cal-rail__feed-status" data-state="${ok ? 'ok' : 'warning'}" aria-hidden="true">${status}</span>`,
      });
    });
    if (!categoryRows.length && !feedRows.length) {
      return '';
    }
    return '<section class="cal-rail__section cal-rail__summary">'
      + '<div class="cal-rail__eyebrow">' + escapeHtml(jt('dashboard.calendar.rail.thisWeek', 'This week')) + '</div>'
      + categoryRows.join('')
      + feedRows.join('')
      + '</section>';
  }

  function formatBookedMinutes(minutes) {
    const safe = Math.max(0, Math.round(minutes));
    const hours = Math.floor(safe / 60);
    const rest = safe % 60;
    return hours ? `${hours}h${rest ? ` ${rest}m` : ''}` : `${rest}m`;
  }

  function buildWeekSummary({ weekStart, weekInstances, actionButton, gridModule } = {}) {
    const button = resolveActionButton(actionButton);
    if (!button || !gridModule || !(weekStart instanceof Date)) {
      return '';
    }
    const weekEnd = addLocalDays(weekStart, 7);
    const safeInstances = Array.isArray(weekInstances) ? weekInstances : [];
    let bookedMinutes = 0;
    safeInstances.forEach((instance) => {
      if (instance.allDay === true) return;
      const start = gridModule.parseLocalDateTime(instance.start);
      const end = gridModule.parseLocalDateTime(instance.end);
      if (!start || !end) return;
      const clippedStart = Math.max(start.getTime(), weekStart.getTime());
      const clippedEnd = Math.min(end.getTime(), weekEnd.getTime());
      bookedMinutes += Math.max(0, clippedEnd - clippedStart) / 60000;
    });
    const allDay = safeInstances.filter((instance) => instance.allDay === true);
    const allDayRows = allDay.map((instance) => {
      const title = resolveGridModule().instanceTitle(instance);
      const dataset = resolveGridModule().eventDataset(instance);
      return button({
        plain: true,
        className: `cal-rail__allday-row ${categoryClass(instance)}`,
        ariaLabel: instance.readonly === true ? jt('dashboard.calendar.rail.readOnlyAllDayEvent', '{title}, all day, read-only', { title }) : jt('dashboard.calendar.rail.allDayEvent', '{title}, all day', { title }),
        dataset,
        trustedHtml: '<span class="cal-rail__summary-dot" aria-hidden="true"></span>'
          + `<span>${escapeHtml(title)}</span>`,
      });
    });
    return '<section class="cal-rail__section cal-rail__week-summary">'
      + '<div class="cal-rail__eyebrow">' + escapeHtml(jt('dashboard.calendar.rail.thisWeek', 'This week')) + '</div>'
      + `<div class="cal-rail__booked">${escapeHtml(jtn('dashboard.calendar.rail.weekBookedSummary', safeInstances.length, { count: safeInstances.length, duration: formatBookedMinutes(bookedMinutes) }, '{count} event · {duration} booked', '{count} events · {duration} booked'))}</div>`
      + (allDayRows.length
        ? `<div class="cal-rail__allday"><div class="cal-rail__eyebrow">${escapeHtml(jt('dashboard.calendar.agenda.allDay', 'All day'))}</div>${allDayRows.join('')}</div>`
        : '')
      + '</section>';
  }

  function buildRailMarkup(opts = {}) {
    const gridModule = opts.gridModule || windowRef.rendererDashboardCalendarGrid || null;
    if (!gridModule || opts.mode === 'month') {
      return '';
    }
    const upNext = buildUpNextMarkup({ ...opts, gridModule });
    if (opts.mode === 'week') {
      return '<aside class="cal-rail" aria-label="' + escapeHtml(jt('dashboard.calendar.rail.summaryLabel', 'Calendar summary')) + '">'
        + upNext
        + buildWeekSummary({ ...opts, gridModule })
        + '</aside>';
    }
    return '<aside class="cal-rail" aria-label="' + escapeHtml(jt('dashboard.calendar.rail.navigationSummaryLabel', 'Calendar navigation and summary')) + '">'
      + buildMiniMonth({ ...opts, gridModule })
      + upNext
      + buildAgendaSummary(opts)
      + '</aside>';
  }

  function buildCompactUpNextMarkup(opts = {}) {
    const gridModule = opts.gridModule || windowRef.rendererDashboardCalendarGrid || null;
    if (!gridModule || opts.mode === 'month') {
      return '';
    }
    return buildUpNextMarkup({ ...opts, compact: true, gridModule });
  }

  function computeRailDigest({ weekStart, instances, weekInstances, categories, configFeeds, feeds, mode, gridModule, now } = {}) {
    if (!gridModule || mode === 'month') {
      return null;
    }
    const rangeAnchor = weekStart instanceof Date ? addLocalDays(weekStart, 3) : null;
    const monthKey = rangeAnchor ? `${rangeAnchor.getFullYear()}-${rangeAnchor.getMonth() + 1}` : '';
    let visibleMonthInstances = [];
    if (mode === 'agenda' && rangeAnchor) {
      const monthKeyOf = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
      const fromKey = monthKeyOf(new Date(rangeAnchor.getFullYear(), rangeAnchor.getMonth() - 1, 1));
      const toKey = monthKeyOf(new Date(rangeAnchor.getFullYear(), rangeAnchor.getMonth() + 1, 1));
      visibleMonthInstances = (Array.isArray(instances) ? instances : []).filter((instance) => {
        const key = String(instance.start || '').slice(0, 7);
        return key >= fromKey && key <= toKey;
      });
    }
    const upNext = now instanceof Date ? findUpNext(instances, now, gridModule) : null;
    return [
      monthKey,
      upNext ? [upNext.instanceId, upNext.start, upNext.end, upNext.title] : null,
      visibleMonthInstances.map((instance) => [instance.instanceId, instance.start, instance.end, instance.categoryId]),
      (Array.isArray(weekInstances) ? weekInstances : []).map((instance) => [
        instance.instanceId, instance.start, instance.end, instance.title, instance.categoryId, instance.allDay,
      ]),
      (Array.isArray(categories) ? categories : []).map((category) => [category.id, category.label]),
      (Array.isArray(configFeeds) ? configFeeds : []).map((feed) => [feed.id, feed.name]),
      (Array.isArray(feeds) ? feeds : []).map((feed) => [feed.id, feed.ok, feed.warning]),
    ];
  }

  return {
    buildCompactUpNextMarkup,
    buildMiniMonth,
    buildRailMarkup,
    buildWeekStripMarkup,
    chooseDayCategory,
    computeRailDigest,
    computeWeekStripDigest,
    findUpNext,
  };
});
