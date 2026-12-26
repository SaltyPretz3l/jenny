'use strict';

// The helpers and background jobs of one chat (row 277, G11): what each one is doing, and Stop. The list is asked for
// again while the sheet is open and the page is in view.
const {
  el, clear, button, setText, formatClock,
} = require('../remote-dom');
const { icon } = require('../remote-icons');
const { openSheet } = require('../remote-overlay');
const { statusLine } = require('../remote-places');
const { reconcileList } = require('../remote-list');
const { sprite } = require('../remote-sprite');
const { skeleton } = require('../remote-skeleton');
const { retryButton } = require('./files-parts');
const { problemWords } = require('./chat-how');
const { elapsedText } = require('./chat-activity');

const WORK_EVERY_MS = 3000;
// Every other state has ended, a word this page does not know among them.
const GOING = new Set(['queued', 'running', 'stopping', 'killing', 'waiting']);

function stateWords(state, jt) {
  if (state === 'queued') return jt('remote.pwa.work.waiting', 'Waiting');
  if (state === 'running') return jt('remote.pwa.chats.working', 'Working');
  if (state === 'stopping' || state === 'killing') return jt('remote.pwa.work.stopping', 'Stopping');
  if (state === 'waiting') return jt('remote.pwa.inbox.heading', 'Needs you');
  if (state === 'completed') return jt('remote.pwa.full.done', 'Done');
  if (state === 'failed') return jt('remote.pwa.work.failed', 'Failed');
  if (state === 'promoted') return jt('remote.pwa.work.promoted', 'Opened as a chat');
  return jt('remote.pwa.work.stopped', 'Stopped');
}

function factWords(item, jt) {
  let time = '';
  if (GOING.has(item.state)) {
    if (item.started_at !== null) {
      time = jt('remote.pwa.work.runningFor', 'for {time}', { time: elapsedText(Math.max(0, Math.floor((Date.now() - item.started_at) / 1000))) });
    }
  } else if (item.ended_at !== null) {
    time = jt('remote.pwa.work.endedAt', 'ended {time}', { time: formatClock(item.ended_at) });
  }
  return [stateWords(item.state, jt), time].filter(Boolean).join(' · ');
}

function openChatWork(doc, host, { transport, jt, sessionId }) {
  let open = true;
  let timer = null;
  // The last list the PC gave; null until the first one.
  let last = null;
  // By id: a Stop that is on its way ('sent') or taken ('answered') and not yet seen in a read.
  const stops = new Map();
  const rows = new WeakMap();
  const body = el(doc, 'div', { data: { role: 'work' } });
  const notice = statusLine(doc, 'work-notice');
  const empty = el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.work.empty', 'No helpers or jobs in this chat.') });
  const sections = [
    ['helpers', 'helper_id', 'chat.helper_stop', 'team', jt('remote.pwa.how.helpers', 'Helpers')],
    ['jobs', 'job_id', 'chat.job_stop', 'terminal', jt('remote.pwa.work.jobs', 'Background jobs')],
  ].map(([name, idKey, operation, iconName, heading]) => {
    const list = el(doc, 'ul', { className: 'rp-list rp-card' });
    const node = el(doc, 'section', { data: { section: name } }, [el(doc, 'h3', { className: 'rp-subhead', text: heading }), list]);
    return {
      name, idKey, operation, iconName, list, node,
    };
  });

  async function stop(section, id) {
    if (stops.has(id)) return;
    stops.set(id, 'sent');
    notice.textContent = '';
    draw();
    try {
      await transport.command(section.operation, { session_id: sessionId, [section.idKey]: id });
      stops.set(id, 'answered');
    } catch (error) {
      stops.delete(id);
      if (open) notice.textContent = problemWords(error, jt);
    }
    if (open) draw();
  }

  // A row is built once and then only told what changed, so its place, its focus and whether it is open stay.
  function buildRow(section, id) {
    const mark = el(doc, 'span', { className: 'rp-chatrow__mark' });
    const title = el(doc, 'span', { className: 'rp-row__title' });
    const fact = el(doc, 'span', { className: 'rp-row__fact' });
    const more = el(doc, 'span', { className: 'rp-row__fact' });
    const main = button(doc, {
      plain: true, className: 'rp-row', children: [mark, el(doc, 'span', { className: 'rp-row__text' }, [title, fact, more])],
    });
    main.setAttribute('aria-expanded', 'false');
    main.addEventListener('click', () => main.setAttribute('aria-expanded', String(main.getAttribute('aria-expanded') !== 'true')));
    const halt = button(doc, { id: 'work-stop', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.stop', 'Stop') });
    halt.addEventListener('click', () => { void stop(section, id); });
    const node = el(doc, 'li', { className: 'rp-work', data: { id } }, [main]);
    let working = null;
    rows.set(node, (item) => {
      setText(title, String((section.name === 'helpers' ? item.title : item.command) || ''));
      setText(fact, factWords(item, jt));
      setText(more, String((section.name === 'helpers' ? GOING.has(item.state) && item.step : item.address) || ''));
      // The sprite is kept while the work goes on, so its movement does not start again with every read.
      if (working !== (item.state === 'running')) {
        working = item.state === 'running';
        clear(mark);
        mark.appendChild(working ? sprite(doc, section.name === 'helpers' ? 'think' : 'run') : icon(doc, section.iconName));
      }
      if (stops.get(id) === 'answered' && !item.can_stop) stops.delete(id);
      if (item.can_stop) {
        if (halt.parentNode !== node) node.appendChild(halt);
        if (stops.has(id)) halt.setAttribute('aria-busy', 'true'); else halt.removeAttribute('aria-busy');
      } else if (halt.parentNode === node) {
        if (doc.activeElement === halt) main.focus({ preventScroll: true });
        halt.remove();
      }
    });
    return node;
  }

  function draw() {
    if (!last) return;
    for (const section of sections) {
      const items = last[section.name] || [];
      reconcileList(section.list, items, {
        key: (item) => item[section.idKey], signature: () => '', build: (item) => buildRow(section, item[section.idKey]),
      });
      const byId = new Map(items.map((item) => [String(item[section.idKey]), item]));
      for (const node of section.list.children) {
        const item = byId.get(node.getAttribute('data-id'));
        if (item) rows.get(node)(item);
      }
      section.node.hidden = !items.length;
    }
    empty.hidden = sections.some((section) => !section.node.hidden);
  }

  function showLoading() {
    clear(body);
    body.appendChild(skeleton(doc, 'rows', jt('remote.pwa.work.loading', 'Loading helpers and jobs…')));
  }

  function showProblem(error) {
    clear(body);
    const words = problemWords(error, jt);
    if (words) body.appendChild(el(doc, 'p', { className: 'rp-note rp-notice', text: words, attrs: { role: 'status' } }));
    body.appendChild(retryButton(doc, 'retry-work', jt, () => {
      showLoading();
      void look();
    }));
  }

  // One read at a time: the next is timed only once this one has ended.
  async function look() {
    if (!open) return;
    if (!doc.hidden) {
      // Only a Stop taken before this read was asked can be judged by it.
      const taken = [...stops].filter(([, step]) => step === 'answered').map(([id]) => id);
      try {
        const work = await transport.command('chat.work', { session_id: sessionId });
        if (!open) return;
        for (const id of taken) stops.delete(id);
        if (!last) {
          clear(body);
          body.append(notice, empty, ...sections.map((section) => section.node));
        }
        last = work;
        draw();
      } catch (error) {
        if (!open) return;
        if (!last) { showProblem(error); return; }
      }
    }
    timer = setTimeout(look, WORK_EVERY_MS);
    timer.unref?.();
  }

  showLoading();
  const sheet = openSheet(doc, host, {
    title: jt('remote.pwa.work.title', 'Helpers and jobs'),
    children: [body],
    onClose: () => { open = false; clearTimeout(timer); },
  });
  void look();
  return sheet.close;
}

module.exports = { openChatWork };
