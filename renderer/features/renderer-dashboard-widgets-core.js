/* Core Home surface: the info strip (clock / greeting / today digest)
 * rendered directly into #homeInfoStrip by the dashboard manager, plus the
 * local date helpers the calendar family imports. The strip reads existing
 * renderer state slices (state.calendar, state.companion, state.scheduler)
 * — no new IPC.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardWidgetsCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function formatClockTime(now) {
    if (globalThis.jennyI18n?.timeOptions?.().hourCycle) return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    let hours = now.getHours();
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const meridiem = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    return `${hours}:${minutes} ${meridiem}`;
  }

  function formatClockDate(now) {
    try {
      return now.toLocaleDateString(globalThis.jennyI18n?.tag?.(), { weekday: 'long', month: 'long', day: 'numeric' });
    } catch (_error) {
      return now.toDateString();
    }
  }

  function pickGreeting(now) {
    const hour = now.getHours();
    if (hour >= 5 && hour < 12) {
      return jt('dashboard.widgets.info.goodMorning', 'Good morning');
    }
    if (hour >= 12 && hour < 17) {
      return jt('dashboard.widgets.info.goodAfternoon', 'Good afternoon');
    }
    if (hour >= 17 && hour < 22) {
      return jt('dashboard.widgets.info.goodEvening', 'Good evening');
    }
    return jt('dashboard.widgets.info.upLate', 'Up late');
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function parseLocalDateTime(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value || ''));
    if (!match) {
      return null;
    }
    const parsed = new Date(+match[1], +match[2] - 1, +match[3], +match[4], +match[5]);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  function formatLocalDate(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function startOfLocalDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
  }

  function addLocalDays(date, days) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
  }

  function formatTimeShort(date) {
    if (globalThis.jennyI18n?.timeOptions?.().hourCycle) return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    const hours24 = date.getHours();
    const minutes = date.getMinutes();
    const meridiem = hours24 < 12 ? 'AM' : 'PM';
    const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
    return minutes ? `${hours12}:${pad2(minutes)} ${meridiem}` : `${hours12} ${meridiem}`;
  }

  function formatDigestTime(startString) {
    const match = /T(\d{2}):(\d{2})/.exec(String(startString || ''));
    if (!match) {
      return '';
    }
    if (globalThis.jennyI18n?.timeOptions?.().hourCycle) return `${match[1]}:${match[2]}`;
    const hours24 = Number(match[1]);
    const minutes = match[2];
    const meridiem = hours24 < 12 ? 'AM' : 'PM';
    const hours12 = hours24 % 12 || 12;
    return minutes === '00' ? `${hours12} ${meridiem}` : `${hours12}:${minutes} ${meridiem}`;
  }

  // One-line "today digest": next timed calendar event, open-loop count, and
  // the next scheduled run. Every read is defensive — each segment simply
  // drops out when its source slice is absent or empty, and the whole line
  // disappears when nothing is worth saying.
  function formatTodayDigest(state, now) {
    const segments = [];
    const nowKey = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
      + `T${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    const instances = Array.isArray(state?.calendar?.instances) ? state.calendar.instances : [];
    const nextEvent = instances.find((instance) =>
      asObject(instance) && instance.allDay !== true && String(instance.start || '') > nowKey);
    if (nextEvent) {
      const title = String(nextEvent.title || '').trim() || 'event';
      const timeLabel = formatDigestTime(nextEvent.start);
      const sameDay = String(nextEvent.start).slice(0, 10) === nowKey.slice(0, 10);
      let dayLabel = '';
      if (!sameDay) {
        const dateMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(nextEvent.start);
        if (dateMatch) {
          try {
            dayLabel = new Date(+dateMatch[1], +dateMatch[2] - 1, +dateMatch[3])
              .toLocaleDateString(globalThis.jennyI18n?.tag?.(), { weekday: 'short' });
          } catch (_error) {
            dayLabel = '';
          }
        }
      }
      segments.push(jt('dashboard.widgets.info.nextEvent', 'Next: {title}{day}{time}', { title, day: dayLabel ? ` ${dayLabel}` : '', time: timeLabel ? ` ${sameDay ? 'at ' : ''}${timeLabel}` : '' }));
      // Tier up with the rest of today so the always-visible strip owns the
      // one-line glance (and the widget owns browse/edit). Only today's timed
      // events after the next one count toward "then" / "+N more today".
      const restToday = instances
        .filter((instance) => asObject(instance)
          && instance.allDay !== true
          && String(instance.start || '').slice(0, 10) === nowKey.slice(0, 10)
          && String(instance.start || '') > String(nextEvent.start || ''))
        .sort((a, b) => (String(a.start) < String(b.start) ? -1 : 1));
      if (restToday.length) {
        const thenTitle = String(restToday[0].title || '').trim() || 'event';
        const thenTime = formatDigestTime(restToday[0].start);
        segments.push(jt('dashboard.widgets.info.thenEvent', 'then {title}{time}', { title: thenTitle, time: thenTime ? ` ${thenTime}` : '' }));
        if (restToday.length > 1) {
          segments.push(jt('dashboard.widgets.info.moreToday', '+{count} more today', { count: restToday.length - 1 }));
        }
      }
    }
    const activeLoops = Number(state?.companion?.openLoopsBoard?.counts?.active);
    if (Number.isFinite(activeLoops) && activeLoops > 0) {
      segments.push(jtn('dashboard.widgets.info.openLoops', activeLoops, { count: activeLoops }, '{count} open loop', '{count} open loops'));
    }
    const nextRun = asObject(state?.scheduler?.upcoming?.[0]);
    if (nextRun && String(nextRun.label || '').trim()) {
      const eta = String(nextRun.eta || '').trim();
      segments.push(jt('dashboard.widgets.info.nextRun', 'Next run: {label}{eta}', { label: String(nextRun.label).trim(), eta: eta ? ` ${eta}` : '' }));
    }
    return segments.join(' · ');
  }

  function createInfoStripRenderer(deps = {}) {
    const nowProvider = typeof deps.nowProvider === 'function'
      ? deps.nowProvider
      : function defaultNowProvider() { return new Date(); };

    function ensureChrome(stripEl) {
      const documentRef = stripEl.ownerDocument;
      let chrome = stripEl.querySelector('.home-info-strip__chrome');
      if (chrome || !documentRef) {
        return chrome;
      }
      // A strip carrying a pre-split (flat) render is cleared once, here.
      stripEl.replaceChildren();
      chrome = documentRef.createElement('div');
      chrome.className = 'home-info-strip__chrome';
      stripEl.append(chrome);
      return chrome;
    }

    const renderedHtml = new WeakMap();
    function render(stripEl, ctx = {}) {
      if (!stripEl) {
        return;
      }
      const chromeEl = ensureChrome(stripEl);
      if (!chromeEl) {
        return;
      }
      const now = nowProvider();
      const digest = formatTodayDigest(ctx.state, now);
      // Lead = clock numeral + a stacked greeting/date heading (the
      // focus/edit controls live in the built-once page menu sibling);
      // digest wraps onto its own full-width line below. Leaf class names are
      // unchanged so the strip's selector-based tests keep matching.
      const html = ''
        + '<div class="home-info-strip__lead">'
        + `<span class="home-info-strip__time">${escapeHtml(formatClockTime(now))}</span>`
        + '<span class="home-info-strip__heading">'
        + `<span class="home-info-strip__greeting">${escapeHtml(pickGreeting(now))}</span>`
        + `<span class="home-info-strip__date">${escapeHtml(formatClockDate(now))}</span>`
        + '</span>'
        + '</div>'
        + (digest
          ? `<div class="home-info-strip__digest">${escapeHtml(digest)}</div>`
          : '');
      // Most paints change nothing here (same minute, same digest): skip the
      // rewrite so the strip does not dirty layout for the whole page.
      if (renderedHtml.get(chromeEl) !== html) {
        chromeEl.innerHTML = html;
        renderedHtml.set(chromeEl, html);
      }
      stripEl.hidden = false;
    }

    return { render };
  }

  return {
    createInfoStripRenderer,
    formatTodayDigest,
    pickGreeting,
    formatClockTime,
    parseLocalDateTime,
    pad2,
    formatLocalDate,
    startOfLocalDay,
    addLocalDays,
    formatTimeShort,
  };
});
