'use strict';

// What Full control adds to the Team list (row 277, Wave 5): the card with the ways into tickets, projects and people,
// and starting a direct message.
const { el, button, setText } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { card, cardRow, optionRow, statusLine, pad } = require('../remote-places');
const { runProblem, createOnce, actionRow, addNote, grey } = require('./run-parts');
const { teamWords, readOnlyText } = require('./team-words');

// The team takes a direct conversation between this person and at most seven others.
const OTHERS_MAX = 7;

// The Team is a stop, so the screens opened from here go back to it without being told a way.
function hubCard(doc, { nav, jt, teamId }) {
  return card(doc, [
    ['team-tickets', 'ticket', jt('remote.pwa.teamwork.tickets', 'Tickets')],
    ['team-projects', 'folder', jt('remote.pwa.run.projects', 'Projects')],
    ['team-people', 'team', jt('remote.pwa.teamwork.people', 'People')],
  ].map(([route, iconName, label]) => {
    const row = cardRow(doc, { iconName, label, data: { key: route } });
    row.addEventListener('click', () => nav.go(route, { team_id: teamId }));
    return row;
  }));
}

function newMessageCard(doc, { jt, canWrite, onTap }) {
  const row = actionRow(doc, {
    iconName: 'plus', label: jt('remote.pwa.teamwork.newMessage', 'New message'), key: 'new-message', onTap,
  });
  if (!canWrite) addNote(doc, row, readOnlyText(jt));
  grey(row, !canWrite);
  return card(doc, [row]);
}

// `members` are the others. `onOpen(channelId, name)` follows once the team has the conversation, unless the sheet was
// closed meanwhile. Answers with the sheet.
function openNewMessage(doc, host, {
  transport, jt, teamId, members, onOpen,
}) {
  // Person id -> the name picked, in the order it was picked.
  const picked = new Map();
  const once = createOnce();
  const line = statusLine(doc);
  const start = button(doc, {
    variant: 'primary', label: jt('remote.pwa.teamwork.start', 'Start'), disabled: true, dataset: { key: 'start-message' },
  });
  let open = true;
  let sheet = null;
  const rows = members.map((person) => {
    const id = person.member_id;
    const name = person.display_name || jt('remote.pwa.team.someone', 'someone');
    return optionRow(doc, {
      label: name,
      pressed: false,
      data: { key: `pick:${id}` },
      onPick: () => {
        if (!picked.delete(id)) picked.set(id, name);
        rows.forEach((row, at) => {
          const on = picked.has(members[at].member_id);
          row.setAttribute('aria-pressed', String(on));
          row.disabled = !on && picked.size >= OTHERS_MAX;
        });
        start.disabled = !picked.size;
      },
    });
  });
  start.addEventListener('click', () => {
    void once('start', async () => {
      setText(line, '');
      try {
        const answer = await transport.command('team.dm.open', { team_id: teamId, member_ids: [...picked.keys()] });
        if (!open) return;
        sheet.close();
        onOpen(answer.channel_id, [...picked.values()].join(', '));
      } catch (error) {
        setText(line, runProblem(error, jt, teamWords(jt)));
      }
    }, start);
  });
  const hint = el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.teamwork.pickPeople', 'Pick up to seven people.') });
  sheet = openSheet(doc, host, {
    title: jt('remote.pwa.teamwork.newMessage', 'New message'),
    children: [
      rows.length ? card(doc, rows) : el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.teamwork.nobodyElse', 'Nobody else is in this team yet.') }),
      pad(doc, [hint, line, start]),
    ],
    onClose: () => { open = false; },
  });
  return sheet;
}

module.exports = { hubCard, newMessageCard, openNewMessage };
