'use strict';

// The Team stop on the phone (row 229, R4.2). The header names the team and its host ("Hosted by <owner>", from the
// row's host_name; "Hosted by you" when this PC owns it), and with more than one team the name opens a picker; the chosen team lives in memory only. One list under
// three headings in this order: Channels, Project chats, Direct messages. A heading with nothing under it is left out.
// A row has a name, one fact and one signal: the unread number, or a dot while Jenny works or waits there.
// Headings and rows are keyed lists, so a refresh touches only what changed. With Full control a card stands above
// them and a new direct message can be started (team-hub.js).
const {
  el, clear, button, rowButton,
} = require('../remote-dom');
const { reconcileList } = require('../remote-list');
const { enter } = require('../remote-motion');
const { openSheet } = require('../remote-overlay');
const { skeleton } = require('../remote-skeleton');
const { teamProblem } = require('./team-room-composer');
const { keepTeamDrafts } = require('./team-room-drafts');
const { fullOn } = require('./files-parts');
const { hubCard, newMessageCard, openNewMessage } = require('./team-hub');

const COUNT_CAP = 99;

// What a project chat's room is opened with, here and from the project's own screen.
function projectRoomParams({ team_id: teamId, can_write: canWrite }, row) {
  return {
    team_id: teamId, can_write: canWrite !== false, kind: 'project', project_id: row.project_id, session_id: row.session_id, name: row.title || '',
  };
}

function createTeamView({
  state, transport, nav, jt,
}) {
  let container = null;
  let unsubscribe = null;
  let openedSheet = null;
  let data = null;
  let failed = '';
  let loading = false;
  let again = false;
  let body = null;
  // What the body holds now: the list of one team, or one of the states that stand in for it.
  let shown = '';
  // Whether the list on screen was drawn for Full control.
  let drawnFull = false;
  // Row key -> where its tap goes, and row node -> the signal it shows, so both change without a new row.
  const targets = new Map();
  const signals = new WeakMap();

  const teams = () => {
    const now = state.get();
    if (Array.isArray(now.teams) && now.teams.length) return now.teams;
    return (now.bootstrap && Array.isArray(now.bootstrap.teams_summary)) ? now.bootstrap.teams_summary : [];
  };
  const current = () => {
    const rows = teams();
    return rows.find((row) => row.team_id === state.get().teamId) || rows[0] || null;
  };

  function closeSheet() {
    if (openedSheet) openedSheet.close();
    openedSheet = null;
  }

  // ---- header and picker ----

  function subLine(team) {
    const can = team.can_write !== false;
    if (team.role === 'owner') {
      return can ? jt('remote.pwa.team.hostedWrite', 'Hosted by you · you can write') : jt('remote.pwa.team.hostedRead', 'Hosted by you · you can read');
    }
    const host = typeof team.host_name === 'string' ? team.host_name : '';
    if (host) {
      return can ? jt('remote.pwa.team.hostedByWrite', 'Hosted by {host} · you can write', { host })
        : jt('remote.pwa.team.hostedByRead', 'Hosted by {host} · you can read', { host });
    }
    return can ? jt('remote.pwa.team.canWrite', 'You can write') : jt('remote.pwa.team.canRead', 'You can read');
  }

  function setHeader() {
    const team = current();
    if (!team) return;
    nav.setHeader({
      title: team.name || jt('remote.pwa.team.team', 'Team'),
      sub: subLine(team),
      ...(teams().length > 1 ? { onTitle: openPicker } : {}),
    });
  }

  function choose(team) {
    closeSheet();
    if (team.team_id === (current() || {}).team_id) return;
    data = null;
    failed = '';
    state.set({ teamId: team.team_id });
    setHeader();
    render();
    void load();
  }

  function openPicker() {
    if (!container) return;
    const doc = container.ownerDocument;
    closeSheet();
    const list = el(doc, 'ul', { className: 'rp-list' }, teams().map((team) => {
      const row = rowButton(doc, { title: team.name || jt('remote.pwa.team.team', 'Team'), fact: subLine(team), data: { 'team-id': team.team_id } });
      row.addEventListener('click', () => choose(team));
      return el(doc, 'li', {}, [row]);
    }));
    openedSheet = openSheet(doc, container, { title: jt('remote.pwa.team.pickTeam', 'Team'), children: [list] });
  }

  // ---- reading ----

  async function loadOnce(team) {
    try {
      const [channels, projects] = await Promise.all([
        transport.command('team.channels.list', { team_id: team.team_id }),
        transport.command('team.projects.list', { team_id: team.team_id }),
      ]);
      const now = current();
      if (!container || !now || now.team_id !== team.team_id) return;
      data = { team_id: team.team_id, channels, projects };
      failed = '';
    } catch (error) {
      if (!container) return;
      if (data === null) failed = teamProblem(error, jt);
    }
    render();
  }

  // Reads never overlap: a request that arrives during a read asks for one more after it.
  async function load() {
    const team = current();
    if (!container || !team || team.state !== 'online') { render(); return; }
    if (loading) { again = true; return; }
    loading = true;
    try {
      do { again = false; await loadOnce(current() || team); } while (again && container);
    } finally { loading = false; }
  }

  // ---- the list ----

  function selfId(team, dms) {
    if (typeof team.member_id === 'string' && team.member_id) return team.member_id;
    if (dms.length < 2) return '';
    // Every direct message holds this person: the one id common to all of them is theirs.
    const common = dms.map((dm) => new Set(dm.participants.map((person) => person.member_id))).reduce((left, right) => new Set([...left].filter((id) => right.has(id))));
    return common.size === 1 ? [...common][0] : '';
  }

  function dmName(dm, me) {
    const others = dm.participants.filter((person) => person.member_id !== me);
    const named = (others.length ? others : dm.participants).map((person) => person.display_name || jt('remote.pwa.team.someone', 'someone'));
    return named.join(', ');
  }

  function listRow(doc, item) {
    const row = rowButton(doc, { title: item.title, fact: item.fact, data: { role: 'team-row', kind: item.kind } });
    row.addEventListener('click', () => nav.go('team-room', targets.get(item.key)));
    return el(doc, 'li', {}, [row]);
  }

  // The unread number, or else the dot, put into a row that is already there. A number that changes pops.
  function paintSignal(node, { unread = 0, tone = '' }) {
    const before = signals.get(node);
    const count = unread > 0 ? String(Math.min(unread, COUNT_CAP)) : '';
    const dotTone = count ? '' : tone;
    signals.set(node, { count, dotTone });
    const row = node.firstElementChild;
    const doc = node.ownerDocument;
    let dot = row.querySelector('.rp-dot');
    if (!dotTone) {
      if (dot) dot.remove();
    } else {
      if (!dot) {
        dot = el(doc, 'span', { className: 'rp-dot' });
        row.insertBefore(dot, row.firstChild);
      }
      if (dot.getAttribute('data-tone') !== dotTone) dot.setAttribute('data-tone', dotTone);
    }
    let badge = row.querySelector('.rp-count');
    if (!count) {
      if (badge) badge.remove();
      return;
    }
    if (!badge) {
      badge = el(doc, 'span', { className: 'rp-count' });
      row.appendChild(badge);
    }
    if (badge.textContent !== count) badge.textContent = count;
    // Only a row the reader has already seen pops: a new row moves in as a whole.
    if (before && before.count !== count) enter(badge, 'pop');
  }

  function newMessage(team, me) {
    const doc = container.ownerDocument;
    const base = { team_id: team.team_id, can_write: team.can_write !== false };
    closeSheet();
    openedSheet = openNewMessage(doc, container, {
      transport,
      jt,
      teamId: team.team_id,
      members: (data.channels.members || []).filter((person) => person.member_id !== me),
      onOpen: (channelId, name) => nav.go('team-room', {
        ...base, kind: 'dm', channel_id: channelId, name,
      }),
    });
  }

  function sectionsOf(team) {
    const writable = team.can_write !== false;
    const base = { team_id: team.team_id, can_write: writable };
    const channels = Array.isArray(data.channels.channels) ? data.channels.channels : [];
    const dms = Array.isArray(data.channels.dms) ? data.channels.dms.filter((dm) => Array.isArray(dm.participants)) : [];
    const projects = data.projects.projects || [];
    const conversations = Array.isArray(data.projects.conversations) ? data.projects.conversations : [];
    const me = selfId(team, dms);
    const sections = [
      {
        key: 'channels',
        heading: jt('remote.pwa.team.channels', 'Channels'),
        rows: channels.map((row) => ({
          key: row.channel_id,
          kind: 'channel',
          title: `#${row.name || jt('remote.pwa.team.channel', 'channel')}`,
          unread: row.unread,
          params: {
            ...base, kind: 'channel', channel_id: row.channel_id, name: row.name || '', ...(row.kind ? { channel_kind: row.kind } : {}),
          },
        })),
      },
      {
        key: 'projects',
        heading: jt('remote.pwa.team.projectChats', 'Project chats'),
        rows: conversations.map((row) => {
          const project = projects.find((item) => item.project_id === row.project_id);
          const busy = row.running === true || (row.waiting_approvals || 0) + (row.waiting_questions || 0) > 0;
          return {
            key: row.session_id,
            kind: 'project',
            title: row.title || jt('remote.pwa.team.untitled', 'Team chat'),
            fact: project ? project.name : '',
            tone: busy ? (row.running ? 'running' : 'waiting') : '',
            params: projectRoomParams(team, row),
          };
        }),
      },
      {
        key: 'dms',
        heading: jt('remote.pwa.team.directMessages', 'Direct messages'),
        rows: dms.map((dm) => {
          const name = dmName(dm, me);
          return {
            key: dm.channel_id, kind: 'dm', title: name, unread: dm.unread, params: { ...base, kind: 'dm', channel_id: dm.channel_id, name },
          };
        }),
      },
    ];
    drawnFull = fullOn(state);
    if (drawnFull) {
      // Direct messages stay under their heading with none yet: the way to start one is there.
      Object.assign(sections[2], { sign: `dms:${writable}`, foot: (doc) => newMessageCard(doc, { jt, canWrite: writable, onTap: () => newMessage(team, me) }) });
    }
    const listed = sections.filter((entry) => entry.rows.length || entry.foot);
    if (drawnFull) return [{ key: 'hub', teamId: team.team_id, rows: [] }, ...listed];
    return listed.length ? listed : [{ key: 'empty', rows: [] }];
  }

  function buildSection(doc, section) {
    if (section.key === 'empty') return el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.team.empty', 'Nothing here yet.') });
    if (section.key === 'hub') return hubCard(doc, { nav, jt, teamId: section.teamId });
    return el(doc, 'div', { className: 'rp-team__section', data: { section: section.key } }, [
      el(doc, 'p', { className: 'rp-heading', data: { role: 'heading' }, text: section.heading }),
      el(doc, 'ul', { className: 'rp-list' }),
      section.foot ? section.foot(doc) : null,
    ]);
  }

  // The rows of one heading: the same node for the same chat, its signal painted over it.
  function paintRows(doc, list, rows) {
    for (const item of rows) targets.set(item.key, item.params);
    const rowNode = (key) => [...list.children].find((node) => node.dataset.key === String(key) && !node.hasAttribute('data-leaving'));
    // A row that is built again (a new name) gives focus on to the one that takes its place.
    const held = list.contains(doc.activeElement) ? doc.activeElement.closest('li').dataset.key : '';
    reconcileList(list, rows, {
      key: (item) => item.key,
      signature: (item) => JSON.stringify([item.title, item.fact || '']),
      build: (item) => {
        const node = listRow(doc, item);
        node.dataset.key = item.key;
        return node;
      },
    });
    for (const item of rows) paintSignal(rowNode(item.key), item);
    if (held && !list.contains(doc.activeElement)) rowNode(held)?.firstElementChild.focus({ preventScroll: true });
  }

  function paintList(doc, team) {
    const sections = sectionsOf(team);
    reconcileList(body, sections, { key: (entry) => entry.key, signature: (entry) => entry.sign || entry.key, build: (entry) => buildSection(doc, entry) });
    for (const section of sections) {
      const list = body.querySelector(`[data-section="${section.key}"]:not([data-leaving]) > ul`);
      if (list) paintRows(doc, list, section.rows);
    }
  }

  // A state that stands in for the list. Told the same state again, it leaves the nodes alone.
  function showState(key, build) {
    if (shown === key) return;
    shown = key;
    clear(body);
    for (const node of build()) body.appendChild(node);
  }

  function note(doc, text, retry) {
    const parts = [el(doc, 'p', { className: 'rp-note rp-empty', data: { role: 'status' }, text })];
    if (retry) {
      const retryButton = button(doc, { id: 'retry', variant: 'ghost', size: 'sm', label: jt('remote.pwa.team.retry', 'Try again') });
      retryButton.addEventListener('click', () => { failed = ''; render(); void load(); });
      parts.push(retryButton);
    }
    return parts;
  }

  function render() {
    if (!container) return;
    const doc = container.ownerDocument;
    const team = current();
    if (!team) { showState('none', () => []); return; }
    if (team.state !== 'online') {
      showState(`offline:${team.team_id}`, () => note(doc, jt('remote.pwa.team.offline', 'Your PC is not connected to this team right now.'), false));
      return;
    }
    if (!data || data.team_id !== team.team_id) {
      if (failed) showState(`failed:${team.team_id}:${failed}`, () => note(doc, failed, true));
      else showState(`loading:${team.team_id}`, () => [skeleton(doc, 'rows', jt('remote.pwa.team.loading', 'Loading…'))]);
      return;
    }
    const key = `list:${team.team_id}`;
    const first = shown !== key;
    if (first) {
      // A fresh body, so nothing of the last state moves out of the way and the list fades in as one.
      const next = body.cloneNode(false);
      body.replaceWith(next);
      body = next;
      shown = key;
    }
    paintList(doc, team);
    if (first) enter(body, 'fade', { duration: 'regular', ease: 'standard' });
  }

  // ---- events and lifecycle ----

  const REREAD = new Set(['team_channels', 'team_messages', 'team_activity', 'team_state', 'team_conversation', 'resync_required']);

  function onEvent(event) {
    if (!container || !REREAD.has(event.type)) return;
    const teamId = event.data && event.data.team_id;
    const team = current();
    if (teamId && team && teamId !== team.team_id) return;
    setHeader();
    void load();
  }

  function mount(host) {
    container = host;
    clear(host);
    body = el(host.ownerDocument, 'div', { className: 'rp-body rp-body--flush', data: { role: 'team-list' } });
    host.appendChild(body);
    shown = '';
    setHeader();
    render();
    void load();
    unsubscribe = state.subscribe((now) => {
      if (!container) return;
      setHeader();
      // A team this device no longer belongs to takes its unsent text with it.
      if (Array.isArray(now.teams)) keepTeamDrafts(now.teams.map((row) => row.team_id));
      // Full control is heard after the page opens, and can be taken back at any time.
      if (fullOn(state) !== drawnFull) render();
    });
  }

  function unmount() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    closeSheet();
    container = null;
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = { createTeamView, projectRoomParams };
