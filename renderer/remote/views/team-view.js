'use strict';

// The Team stop on the phone (row 229, R4.2). The header names the team and its host ("Hosted by <owner>", from the
// row's host_name; "Hosted by you" when this PC owns it), and with more than one team the name opens a picker; the chosen team lives in memory only. One list under
// three headings in this order: Channels, Project chats, Direct messages. A heading with nothing under it is left out.
// A row has a name, one fact and one signal: the unread number, or a dot while Jenny works or waits there.
const {
  el, clear, button, rowButton, sheet,
} = require('../remote-dom');
const { teamProblem } = require('./team-room-composer');
const { keepTeamDrafts } = require('./team-room-drafts');

const COUNT_CAP = 99;

function createTeamView({
  state, transport, nav, jt,
}) {
  let container = null;
  let unsubscribe = null;
  let sheetNode = null;
  let data = null;
  let failed = '';
  let loading = false;
  let again = false;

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
    if (sheetNode && sheetNode.parentNode) sheetNode.parentNode.removeChild(sheetNode);
    sheetNode = null;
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
    sheetNode = sheet(doc, { title: jt('remote.pwa.team.pickTeam', 'Team'), children: [list], onDismiss: closeSheet });
    container.appendChild(sheetNode);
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

  function signal(unread, tone) {
    if (unread > 0) return { trailing: unread, tone: '' };
    return { trailing: 0, tone };
  }

  function listRow(doc, { kind, title, fact, unread = 0, tone = '', params }) {
    const sig = signal(unread, tone);
    const row = rowButton(doc, {
      title,
      fact,
      tone: sig.tone,
      trailing: sig.trailing > 0 ? el(doc, 'span', { className: 'rp-count', text: String(Math.min(sig.trailing, COUNT_CAP)) }) : null,
      data: { role: 'team-row', kind },
    });
    row.addEventListener('click', () => nav.go('team-room', params));
    return el(doc, 'li', {}, [row]);
  }

  function section(doc, heading, items) {
    if (!items.length) return [];
    return [
      el(doc, 'p', { className: 'rp-heading', data: { role: 'heading' }, text: heading }),
      el(doc, 'ul', { className: 'rp-list' }, items),
    ];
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
    const keep = sheetNode;
    clear(container);
    const body = el(doc, 'div', { className: 'rp-body rp-body--flush', data: { role: 'team-list' } });
    container.appendChild(body);
    if (keep) container.appendChild(keep);
    if (!team) return;
    if (team.state !== 'online') {
      for (const node of note(doc, jt('remote.pwa.team.offline', 'Your PC is not connected to this team right now.'), false)) body.appendChild(node);
      return;
    }
    if (!data || data.team_id !== team.team_id) {
      for (const node of note(doc, failed || jt('remote.pwa.team.loading', 'Loading…'), Boolean(failed))) body.appendChild(node);
      return;
    }
    const writable = team.can_write !== false;
    const base = { team_id: team.team_id, can_write: writable };
    const channels = Array.isArray(data.channels.channels) ? data.channels.channels : [];
    const dms = Array.isArray(data.channels.dms) ? data.channels.dms.filter((dm) => Array.isArray(dm.participants)) : [];
    const projects = data.projects.projects || [];
    const conversations = Array.isArray(data.projects.conversations) ? data.projects.conversations : [];
    const me = selfId(team, dms);
    const nodes = [
      ...section(doc, jt('remote.pwa.team.channels', 'Channels'), channels.map((row) => listRow(doc, {
        kind: 'channel',
        title: `#${row.name || jt('remote.pwa.team.channel', 'channel')}`,
        unread: row.unread,
        params: {
          ...base, kind: 'channel', channel_id: row.channel_id, name: row.name || '', ...(row.kind ? { channel_kind: row.kind } : {}),
        },
      }))),
      ...section(doc, jt('remote.pwa.team.projectChats', 'Project chats'), conversations.map((row) => {
        const project = projects.find((item) => item.project_id === row.project_id);
        const busy = row.running === true || (row.waiting_approvals || 0) + (row.waiting_questions || 0) > 0;
        return listRow(doc, {
          kind: 'project',
          title: row.title || jt('remote.pwa.team.untitled', 'Team chat'),
          fact: project ? project.name : '',
          tone: busy ? (row.running ? 'running' : 'waiting') : '',
          params: {
            ...base, kind: 'project', project_id: row.project_id, session_id: row.session_id, name: row.title || '',
          },
        });
      })),
      ...section(doc, jt('remote.pwa.team.directMessages', 'Direct messages'), dms.map((dm) => {
        const name = dmName(dm, me);
        return listRow(doc, {
          kind: 'dm', title: name, unread: dm.unread, params: { ...base, kind: 'dm', channel_id: dm.channel_id, name },
        });
      })),
    ];
    if (!nodes.length) body.appendChild(el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.team.empty', 'Nothing here yet.') }));
    for (const node of nodes) body.appendChild(node);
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
    setHeader();
    render();
    void load();
    unsubscribe = state.subscribe((now) => {
      if (!container) return;
      setHeader();
      // A team this device no longer belongs to takes its unsent text with it.
      if (Array.isArray(now.teams)) keepTeamDrafts(now.teams.map((row) => row.team_id));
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

module.exports = { createTeamView };
