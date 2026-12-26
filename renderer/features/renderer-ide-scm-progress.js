/* renderer/features/renderer-ide-scm-progress.js - the Git panel's progress block (row 269):
 * a breathing dot, a title, a clock, one bar, the current step and Cancel. A commit's hooks
 * and Fetch, Pull and Push each own one instance.
 *
 * The panel writes the mount (`mountMarkup()`), which never changes while the step runs, so
 * its content-hash guards stay quiet. `paint()` adopts the block in the first mount, patches
 * it in place once a second and moves that same element into every later mount. The bar fills
 * only from a real count or percentage; with neither, a short piece travels along the track. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeScmProgress = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const progressBar = globalThis.inventoryProgressBar
    || (typeof require === 'function' ? require('../inventory/progress-bar') : null);

  const TICK_MS = 1000;
  const QUIET_AFTER_MS = 60_000;
  const SIGN_IN_AFTER_MS = 5_000;
  const MAX_LOG_LINES = 40;

  function formatClock(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    return seconds < 60
      ? jt('ide.scmProgress.seconds', '{seconds} s', { seconds })
      : jt('ide.scmProgress.minutesSeconds', '{minutes} min {seconds} s', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
  }

  function createScmProgress(deps) {
    const d = deps || {};
    const { kind, actionButton } = d;
    const getHost = typeof d.getHost === 'function' ? d.getHost : () => null;
    const now = typeof d.now === 'function' ? d.now : () => Date.now();
    const client = d.client && typeof d.client.cancelOperation === 'function' ? d.client : null;
    const network = kind === 'net'; // these may wait silently for Git's own sign-in
    let run = null; // the running step, or null

    // What the block says right now, from the facts and the clock alone.
    function view() {
      const at = now();
      const silence = at - run.lastOutputAt;
      const signIn = network && !run.heard && silence >= SIGN_IN_AFTER_MS;
      const quiet = (!network || run.heard) && silence >= QUIET_AFTER_MS;
      const counted = run.total > 0;
      let line = run.line;
      let announce = '';
      if (signIn) {
        line = announce = jt('ide.scmProgress.signIn', 'Waiting for Git’s sign-in. If its window opened, finish there.');
      } else if (quiet) {
        const time = formatClock(silence);
        line = counted && run.label
          ? jt('ide.scmProgress.quietOn', 'Nothing new for {time}. It may be stuck on “{step}”.', { time, step: run.label })
          : jt('ide.scmProgress.quiet', 'Nothing new for {time}. It may be stuck on the last step.', { time });
        // Said once, without the clock that would repeat it every second.
        announce = jt('ide.scmProgress.quietAnnounce', 'Nothing new for a minute. It may be stuck.');
      } else if (counted) {
        line = [jt('ide.scmProgress.count', '{step} of {total}', { step: run.step, total: run.total }), run.label].filter(Boolean).join(' · ');
      }
      return {
        clock: formatClock(at - run.startedAt), line, announce, quiet, wraps: quiet || signIn,
        value: counted ? run.step : run.percent || 0, max: counted ? run.total : 100,
      };
    }

    // The two controls, rebuilt only when what they say changes.
    function patchFoot() {
      const canCancel = Boolean(client) && run.cancellable;
      const key = `${run.open}/${canCancel}/${run.cancelling}`;
      if (!actionButton || run.foot === key) return;
      run.foot = key;
      const foot = run.el.querySelector('.ide-scm-progress-foot');
      const doc = foot.ownerDocument;
      const focused = foot.contains(doc.activeElement) ? doc.activeElement.dataset.ideScmAction : '';
      const link = (label, action, extra) => actionButton.createElement(doc, { plain: true, className: 'ide-scm-link', label, dataset: { 'ide-scm-action': action }, ...extra });
      const links = [link(run.open ? jt('ide.scmProgress.hideOutput', 'Hide output') : jt('ide.scmProgress.showOutput', 'Show output'),
        `${kind}-output`, { ariaExpanded: run.open ? 'true' : 'false' })];
      if (canCancel) {
        links.push(link(run.cancelling ? jt('ide.scmProgress.stopping', 'Stopping…') : jt('ide.scmProgress.cancel', 'Cancel'), `${kind}-cancel`, { disabled: run.cancelling }));
      }
      foot.replaceChildren(...links);
      if (focused) links.find((el) => el.dataset.ideScmAction === focused)?.focus();
    }

    function setText(selector, text) {
      const el = run.el.querySelector(selector);
      if (el.textContent !== text) el.textContent = text;
      return el;
    }

    function patch() {
      const v = view();
      setText('.ide-scm-progress-title', run.title);
      setText('.ide-scm-progress-time', v.clock);
      setText('.sr-only', v.announce);
      const line = setText('.ide-scm-progress-line', v.line);
      line.title = v.wraps ? '' : v.line;
      line.classList.toggle('ide-scm-progress-line--quiet', v.wraps);
      const dot = run.el.querySelector('.ide-scm-dot');
      dot.classList.toggle('ide-scm-dot--warn', v.quiet);
      dot.classList.toggle('ide-scm-dot--busy', !v.quiet);
      const bar = run.el.querySelector('.ide-scm-progress-bar');
      bar.classList.toggle('ide-scm-progress-bar--moving', !v.value);
      bar.classList.toggle('ide-scm-progress-bar--quiet', v.quiet);
      bar.style.setProperty('--progress', `${v.value ? Math.round((v.value / v.max) * 100) : 0}%`);
      // An unknown amount has no value for assistive technology either.
      if (v.value) bar.setAttribute('aria-valuenow', String(v.value)); else bar.removeAttribute('aria-valuenow');
      bar.setAttribute('aria-valuemax', String(v.max));
      const log = run.el.querySelector('.ide-scm-progress-log');
      log.hidden = !run.open;
      if (run.open) {
        const pinned = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
        setText('.ide-scm-progress-log', run.log.join('\n'));
        if (pinned) log.scrollTop = log.scrollHeight;
      }
      patchFoot();
    }

    // The block's fixed parts; patch() fills in every text.
    function skeletonMarkup() {
      return '<div class="ide-scm-progress"><div class="ide-scm-progress-head"><span class="ide-scm-dot" aria-hidden="true"></span>'
        + '<span class="ide-scm-progress-title" role="status"></span><span class="ide-scm-progress-time"></span></div>'
        // Thresholds above 1: a nearly finished bar is good news, never red.
        + progressBar({ value: 0, max: 100, label: run.title, warningThreshold: 2, dangerThreshold: 2, className: 'ide-scm-progress-bar' })
        + '<div class="ide-scm-progress-line"></div><span class="sr-only" role="status"></span>'
        + '<pre class="ide-scm-error-log ide-scm-progress-log" hidden></pre><div class="ide-scm-progress-foot"></div></div>';
    }

    // Put the block in its mount (a fresh one after a panel re-render) and bring it up to date.
    function paint() {
      const mount = run ? getHost()?.querySelector(`[data-ide-scm-progress="${kind}"]`) : null;
      if (!mount) return;
      if (!run.el) run.el = mount.firstElementChild;
      else if (run.el.parentNode !== mount) mount.replaceChildren(run.el);
      patch();
    }

    function onEvent(event) {
      if (!run || !event || event.operationId !== run.operationId) return;
      if (event.phase === 'applying' && run.cancellable) {
        Object.assign(run, { cancellable: false, heard: true, lastOutputAt: now(), step: 0, total: 0, percent: 0, label: '' });
        run.line = jt('ide.scmProgress.updatingFiles', 'Updating your files');
      }
      if (typeof event.line === 'string' && event.line) {
        run.heard = true;
        run.lastOutputAt = now();
        run.line = event.line;
        run.step = Number(event.step) || 0;
        run.total = Number(event.total) || 0;
        run.percent = Number(event.percent) || 0;
        run.label = String(event.label || '');
        if (Array.isArray(event.lines)) run.log = run.log.concat(event.lines.map(String)).slice(-MAX_LOG_LINES);
      }
      paint();
    }

    function end() {
      if (!run) return;
      clearInterval(run.timer);
      run.unsubscribe?.();
      run = null;
    }

    return {
      // Start the clock. The returned id goes with the request, so its progress and Cancel find it.
      begin({ title }) {
        end();
        const at = now();
        run = {
          title, operationId: client ? globalThis.crypto.randomUUID() : undefined,
          startedAt: at, lastOutputAt: at, heard: false, line: '', step: 0, total: 0, percent: 0, label: '', log: [],
          open: false, cancellable: true, cancelling: false, el: null, foot: '',
        };
        run.unsubscribe = client?.onOperationProgress?.(onEvent);
        run.timer = setInterval(paint, TICK_MS);
        run.timer?.unref?.(); // Node test runs only: a clock never keeps the process alive
        return run.operationId;
      },
      end,
      isCancelling: () => run?.cancelling === true,
      mountMarkup: () => (run ? `<div data-ide-scm-progress="${kind}">${skeletonMarkup()}</div>` : ''),
      paint,
      // The block's own two controls; true when the action was one of them.
      handleAction(action) {
        if (action !== `${kind}-output` && action !== `${kind}-cancel`) return false;
        if (!run) return true;
        if (action === `${kind}-output`) run.open = !run.open;
        else if (client && run.cancellable && !run.cancelling) {
          const stopping = run;
          run.cancelling = true;
          Promise.resolve(client.cancelOperation({ operationId: run.operationId })).then((result) => {
            // Not found: the request never arrived or already settled. Let the owner try again.
            if (run === stopping && result?.cancelled !== true) { run.cancelling = false; paint(); }
          });
        }
        paint();
        return true;
      },
    };
  }

  return { createScmProgress, formatClock };
});
