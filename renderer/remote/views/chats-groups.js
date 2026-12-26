'use strict';

// The chat list's rows and its project groups that fold (row 277): Jenny's chat first, outside every group, then one
// line for each chat under its project, pinned ones first. A long press on a row asks for the chat's sheet.
// Which groups are folded is kept in memory while signed in, never stored.
const { el, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { watchHold } = require('../remote-hold');
const { sprite, jennyPicture } = require('../remote-sprite');
const { reconcileList } = require('../remote-list');
const { keptWhileSignedIn } = require('./chat-find-message');

const GENERAL_PROJECT_ID = 'project_general';
const DAY_MS = 24 * 60 * 60 * 1000;

const projectIdOf = (row) => row.project_id || GENERAL_PROJECT_ID;

function byActivity(left, right) {
  if (left.is_primary_jenny !== right.is_primary_jenny) return left.is_primary_jenny ? -1 : 1;
  return (Date.parse(right.updated_at) || 0) - (Date.parse(left.updated_at) || 0);
}

// "2:14 PM" today, Yesterday, the weekday inside a week, else a short date.
function whenText(iso, now, jt) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '';
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  try {
    if (at >= startOfToday) return new Date(at).toLocaleTimeString(globalThis.jennyI18n?.tag?.(), { hour: 'numeric', minute: '2-digit' });
    if (at >= startOfToday - DAY_MS) return jt('remote.pwa.chats.yesterday', 'Yesterday');
    if (at >= startOfToday - 6 * DAY_MS) return new Date(at).toLocaleDateString(globalThis.jennyI18n?.tag?.(), { weekday: 'long' });
    return new Date(at).toLocaleDateString(globalThis.jennyI18n?.tag?.(), { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

// A turn that stopped to ask is still running; what it needs from the person is what matters.
function toneOf(rows) {
  if (rows.some((row) => row.waiting_count > 0)) return 'approve';
  return rows.some((row) => row.is_running) ? 'tool' : '';
}

// The sprite is decoration, so these words say the same to a screen reader.
function toneWords(doc, tone, jt) {
  const text = tone === 'approve' ? jt('remote.pwa.chats.waiting', 'Waiting on you') : jt('remote.pwa.chats.working', 'Working');
  return el(doc, 'span', { className: 'rp-sr', text });
}

function chatTitle(row, jt) {
  return row.is_primary_jenny ? jt('remote.pwa.chats.jenny', 'Jenny') : (row.title || jt('remote.pwa.chats.untitled', 'Untitled chat'));
}

// Every project a chat can be in: General, then the named ones.
function projectChoices(projects, jt) {
  const named = (Array.isArray(projects) ? projects : []).filter((p) => p && p.project_id && p.project_id !== GENERAL_PROJECT_ID);
  return [{ id: GENERAL_PROJECT_ID, name: jt('remote.pwa.chats.general', 'General') }]
    .concat(named.map((p) => ({ id: p.project_id, name: p.name || jt('remote.pwa.chats.untitledProject', 'Untitled project') })));
}

function createChatGroups({
  state, nav, jt, now, redraw, canHold, onHold, setTimer, clearTimer,
}) {
  // Jenny's list and each group's parts. Each lasts as long as its place in the column does.
  let jennyList = null;
  const groups = new Map();
  const folded = () => keptWhileSignedIn(state, 'chat-groups', () => new Set());

  function describe(row, at) {
    return {
      title: chatTitle(row, jt),
      pinned: Boolean(row.pinned),
      when: whenText(row.updated_at, at, jt),
      tone: toneOf([row]),
      jenny: Boolean(row.is_primary_jenny),
    };
  }

  function rowNode(doc, sessionId, info) {
    let mark = null;
    if (info.tone) mark = sprite(doc, info.tone);
    else if (info.jenny) mark = jennyPicture(doc, 'row');
    const node = button(doc, {
      plain: true,
      className: 'rp-row rp-chatrow',
      dataset: { 'session-id': sessionId },
      children: [
        // Always there, so the titles line up.
        el(doc, 'span', { className: 'rp-chatrow__mark' }, [mark]),
        el(doc, 'span', { className: 'rp-row__text' }, [
          el(doc, 'span', { className: 'rp-row__title', text: info.title }),
          info.tone ? toneWords(doc, info.tone, jt) : null,
        ]),
        info.pinned ? icon(doc, 'pin', 'rp-chatrow__pin') : null,
        info.pinned ? el(doc, 'span', { className: 'rp-sr', text: jt('remote.pwa.chats.pinned', 'Pinned') }) : null,
        info.when ? el(doc, 'span', { className: 'rp-row__when', text: info.when }) : null,
      ],
    });
    const wasHeld = watchHold(node, {
      canHold, onHold: () => onHold(sessionId), setTimer, clearTimer,
    });
    node.addEventListener('click', () => { if (!wasHeld()) nav.go('chat', { session_id: sessionId }); });
    return el(doc, 'li', {}, [node]);
  }

  function fill(doc, list, rows, motion) {
    const at = now();
    reconcileList(list, rows.map((row) => ({ id: row.session_id, info: describe(row, at) })), {
      key: (entry) => entry.id,
      signature: (entry) => JSON.stringify(entry.info),
      build: (entry) => rowNode(doc, entry.id, entry.info),
      motion,
    });
  }

  function groupNodes(doc, id) {
    const name = el(doc, 'span', { className: 'rp-group__name' });
    const chev = icon(doc, 'chevDown', 'rp-group__chev');
    const head = button(doc, {
      plain: true, className: 'rp-group__head', dataset: { 'group-id': id }, children: [icon(doc, 'folder'), name, chev],
    });
    head.addEventListener('click', () => {
      if (!folded().delete(id)) folded().add(id);
      redraw();
    });
    const list = el(doc, 'ul', { className: 'rp-list' });
    return {
      section: el(doc, 'section', {}, [list]), head, name, chev, list, tone: '', signal: [],
    };
  }

  function drawGroup(doc, group, id, rows, { label, headed, motion }) {
    const { section, head, chev } = group;
    const shut = headed && folded().has(id);
    section.className = headed ? 'rp-group' : '';
    if (!headed) head.remove();
    // A new button still hangs in the box it was parsed in, so ask for this section.
    else if (head.parentNode !== section) section.prepend(head);
    if (group.name.textContent !== label) group.name.textContent = label;
    head.setAttribute('aria-expanded', String(!shut));
    // Folding never hides that Jenny is at work there, or needs the person.
    const tone = shut ? toneOf(rows) : '';
    if (tone !== group.tone) {
      for (const node of group.signal) node.remove();
      group.signal = tone ? [sprite(doc, tone), toneWords(doc, tone, jt)] : [];
      for (const node of group.signal) head.insertBefore(node, chev);
      group.tone = tone;
    }
    fill(doc, group.list, shut ? [] : rows, motion);
  }

  // The column's parts for these chats. They are taken newest first, so a group's place is that of its newest chat.
  function parts(doc, chats, projects, motion) {
    const rows = [...chats].sort(byActivity);
    const out = [];
    const jenny = rows.filter((row) => row.is_primary_jenny);
    if (jenny.length) {
      const list = jennyList || el(doc, 'ul', { className: 'rp-list', data: { role: 'jenny' } });
      jennyList = list;
      fill(doc, list, jenny, motion);
      out.push({ id: 'jenny', build: () => list });
    } else {
      jennyList = null;
    }
    const byProject = new Map();
    for (const row of rows) {
      if (row.is_primary_jenny) continue;
      const id = projectIdOf(row);
      if (!byProject.has(id)) byProject.set(id, []);
      byProject.get(id).push(row);
    }
    for (const id of [...groups.keys()]) if (!byProject.has(id)) groups.delete(id);
    // General alone needs no header: its chats just follow Jenny's.
    const headed = !(byProject.size === 1 && byProject.has(GENERAL_PROJECT_ID));
    const names = new Map(projectChoices(projects, jt).map((choice) => [choice.id, choice.name]));
    for (const [id, mine] of byProject) {
      // After the groups took their order from their newest chat.
      mine.sort((left, right) => Boolean(right.pinned) - Boolean(left.pinned));
      const group = groups.get(id) || groupNodes(doc, id);
      groups.set(id, group);
      const label = names.get(id) || jt('remote.pwa.chats.untitledProject', 'Untitled project');
      drawGroup(doc, group, id, mine, { label, headed, motion });
      out.push({ id: `group:${id}`, build: () => group.section });
    }
    return out;
  }

  return Object.freeze({
    parts,
    unfold: (id) => { folded().delete(id); },
    clear: () => { jennyList = null; groups.clear(); },
  });
}

module.exports = {
  createChatGroups, projectChoices, chatTitle, whenText, GENERAL_PROJECT_ID,
};
