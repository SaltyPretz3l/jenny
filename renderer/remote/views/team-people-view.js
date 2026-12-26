'use strict';

// The team's people (row 277, Wave 5): who is waiting, who is in, and the open invites. Only the team's owner changes
// anything. What the other team screens share with this one is here too: the role's words, a row that opens nothing and
// sending a change that the PC answers with the new list.
const { el, button } = require('../remote-dom');
const {
  card, cardRow, optionRow, statusLine, glyph, pad, subhead,
} = require('../remote-places');
const {
  createRunScreen, confirmSheet, actionRow, addNote, grey, sheetOn,
} = require('./run-parts');
const { teamWords } = require('./team-words');

// A role in the team or in one of its projects.
function roleWords(role, jt) {
  if (role === 'owner') return jt('remote.pwa.teamwork.roleOwner', 'Owner');
  if (role === 'admin') return jt('remote.pwa.teamwork.roleAdmin', 'Admin');
  if (role === 'member' || role === 'writer') return jt('remote.pwa.teamwork.roleWrite', 'Can write');
  if (role === 'read_only' || role === 'reader') return jt('remote.pwa.teamwork.roleRead', 'Can read');
  return '';
}

const youName = (person, jt) => (person.me ? jt('remote.pwa.teamwork.you', '{name} · You', { name: person.name }) : person.name);

// A card row that opens nothing. `trailing` is its own control, where it has one.
function staticRow(doc, {
  iconName, label, value = '', trailing = null,
}) {
  return el(doc, 'div', { className: 'rp-set' }, [
    glyph(doc, iconName),
    el(doc, 'span', { className: 'rp-set__t', text: label }),
    value ? el(doc, 'span', { className: 'rp-set__v', text: value }) : null,
    trailing,
  ]);
}

function askRemove(screen, person, pending) {
  const { jt } = screen;
  const { team_id: teamId } = screen.params();
  confirmSheet(screen, {
    title: pending
      ? jt('remote.pwa.teamwork.turnAwayAsk', 'Turn {name} away?', { name: person.name })
      : jt('remote.pwa.connections.removeAsk', 'Remove {name}?', { name: person.name }),
    note: pending ? '' : jt('remote.pwa.teamwork.loseAccess', 'They lose access to the team at once.'),
    yes: pending ? jt('remote.pwa.teamwork.turnAway', 'Turn away') : jt('remote.pwa.teamwork.removeMember', 'Remove from the team'),
    no: jt('remote.pwa.approval.cancel', 'Cancel'),
    keys: ['confirm-remove', 'keep'],
    run: (line) => screen.send('team.member.remove', { team_id: teamId, member_id: person.member_id }, { line, whole: true }),
  });
}

function pendingSheet(screen, person) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const { team_id: teamId } = screen.params();
  const line = statusLine(doc);
  const admit = button(doc, { variant: 'primary', label: jt('remote.pwa.teamwork.letIn', 'Let in'), dataset: { key: 'admit' } });
  const turnAway = button(doc, { variant: 'ghost', label: jt('remote.pwa.teamwork.turnAway', 'Turn away'), dataset: { key: 'turn-away' } });
  const sheet = sheetOn(screen, person.name, [pad(doc, [line, admit, turnAway])]);
  admit.addEventListener('click', () => {
    void screen.once('admit', async () => {
      if (await screen.send('team.member.admit', { team_id: teamId, member_id: person.member_id }, { line, whole: true })) sheet.close();
    }, admit);
  });
  turnAway.addEventListener('click', () => { sheet.close(); askRemove(screen, person, true); });
}

function memberSheet(screen, person) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const { team_id: teamId } = screen.params();
  const line = statusLine(doc);
  let sheet = null;
  const choice = (role) => optionRow(doc, {
    label: roleWords(role, jt),
    pressed: person.role === role,
    data: { key: `role:${role}` },
    onPick: () => {
      if (person.role === role) { sheet.close(); return; }
      void screen.once('role', async () => {
        if (await screen.send('team.member.set_role', { team_id: teamId, member_id: person.member_id, role }, { line, whole: true })) sheet.close();
      });
    },
  });
  const remove = actionRow(doc, {
    iconName: 'trash',
    label: jt('remote.pwa.teamwork.removeMember', 'Remove from the team'),
    key: 'remove',
    onTap: () => { sheet.close(); askRemove(screen, person, false); },
  });
  sheet = sheetOn(screen, person.name, [card(doc, [choice('member'), choice('read_only')]), card(doc, [remove]), pad(doc, [line])]);
}

// Without the right to change anything a row is a name and nothing more.
function personRow(doc, screen, person, canManage) {
  const { jt } = screen;
  const pending = person.state === 'pending';
  const label = youName(person, jt);
  const value = canManage ? roleWords(person.role, jt) : '';
  if (!canManage || (!pending && (person.me || person.role === 'owner'))) return staticRow(doc, { iconName: 'person', label, value });
  const row = cardRow(doc, {
    iconName: 'person', label, value, data: { key: `person:${person.member_id}` },
  });
  row.addEventListener('click', () => (pending ? pendingSheet(screen, person) : memberSheet(screen, person)));
  return row;
}

function untilWords(millis, jt) {
  const when = new Date(millis).toLocaleString(globalThis.jennyI18n?.tag?.(), {
    day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  });
  return jt('remote.pwa.teamwork.worksUntil', 'Works until {when}', { when });
}

function inviteRow(doc, screen, invite) {
  const { jt } = screen;
  const { team_id: teamId } = screen.params();
  const cancel = button(doc, {
    variant: 'ghost', size: 'sm', className: 'rp-teamrow__act', label: jt('remote.pwa.approval.cancel', 'Cancel'), dataset: { key: `cancel:${invite.invite_id}` },
  });
  cancel.addEventListener('click', () => confirmSheet(screen, {
    title: jt('remote.pwa.teamwork.cancelInviteAsk', 'Cancel this invite?'),
    yes: jt('remote.pwa.teamwork.cancelInvite', 'Cancel the invite'),
    no: jt('remote.pwa.manage.keep', 'Keep it'),
    keys: ['confirm-cancel', 'keep'],
    run: (line) => screen.send('team.invite.cancel', { team_id: teamId, invite_id: invite.invite_id }, { line, whole: true }),
  }));
  const row = staticRow(doc, { iconName: 'link', label: roleWords(invite.role, jt), trailing: cancel });
  addNote(doc, row, untilWords(invite.expires_at, jt));
  return row;
}

function invites(doc, screen, open) {
  const { jt } = screen;
  const make = actionRow(doc, { iconName: 'plus', label: jt('remote.pwa.teamwork.inviteSomeone', 'Invite someone'), key: 'invite-someone' });
  addNote(doc, make, jt('remote.pwa.teamwork.inviteOnPc', 'An invite is a key, so you make it on your PC.'));
  grey(make, true);
  return [
    subhead(doc, jt('remote.pwa.teamwork.invites', 'Invites')),
    open.length ? null : el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.teamwork.noInvites', 'No open invites.') }),
    card(doc, [...open.map((invite) => inviteRow(doc, screen, invite)), make]),
  ];
}

function draw(doc, data, screen) {
  const { jt } = screen;
  const canManage = data.can_manage === true;
  const rows = (list) => card(doc, list.map((person) => personRow(doc, screen, person, canManage)));
  const waiting = data.members.filter((person) => person.state === 'pending');
  const others = data.members.filter((person) => person.state !== 'pending');
  return [
    ...(waiting.length ? [
      subhead(doc, jt('remote.pwa.teamwork.waitingToJoin', 'Waiting to join')), rows(waiting), subhead(doc, jt('remote.pwa.teamwork.everyone', 'Everyone')),
    ] : []),
    rows(others),
    ...(canManage ? invites(doc, screen, data.invites)
      : [el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.teamwork.ownerOnly', 'Only the team’s owner can change this.') })]),
  ];
}

const createTeamPeopleView = createRunScreen({
  operation: 'team.members.list',
  draw,
  wordsOf: teamWords,
  paramsOf: ({ team_id }) => ({ team_id }),
  headerOf: (_params, jt) => ({ title: jt('remote.pwa.teamwork.people', 'People') }),
});

module.exports = { createTeamPeopleView, roleWords, youName, staticRow };
