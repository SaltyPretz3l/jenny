'use strict';

// Who is in one project of the team (row 277, Wave 5): those in it, then the rest. An admin sets each person's role.
const { el } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, statusLine, pad, subhead,
} = require('../remote-places');
const { createRunScreen, confirmSheet } = require('./run-parts');
const { roleWords, youName } = require('./team-people-view');
const { isAdmin, adminOnlyText } = require('./team-projects-view');
const { teamWords } = require('./team-words');

const CHOICES = ['admin', 'writer', 'reader', 'none'];

const notInProject = (jt) => jt('remote.pwa.teamwork.notInProject', 'Not in this project');

function personSheet(screen, person) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const { team_id: teamId, project_id: projectId } = screen.params();
  const send = (role, line) => screen.send('team.project.member_set', {
    team_id: teamId, project_id: projectId, member_id: person.member_id, role,
  }, { line, whole: true });
  const line = statusLine(doc);
  let sheet = null;
  const pick = (role) => {
    if (person.role === role) { sheet.close(); return; }
    if (role === 'none') {
      sheet.close();
      confirmSheet(screen, {
        title: jt('remote.pwa.teamwork.takeOutAsk', 'Take {name} out of this project?', { name: person.name }),
        yes: jt('remote.pwa.teamwork.takeOut', 'Take out'),
        no: jt('remote.pwa.approval.cancel', 'Cancel'),
        keys: ['confirm-out', 'keep'],
        run: (said) => send(role, said),
      });
      return;
    }
    void screen.once('member', async () => { if (await send(role, line)) sheet.close(); });
  };
  const rows = CHOICES.map((role) => {
    // Someone who can only read in the team can only read in its projects.
    const capped = person.read_only && (role === 'admin' || role === 'writer');
    return optionRow(doc, {
      label: role === 'none' ? notInProject(jt) : roleWords(role, jt),
      note: capped ? jt('remote.pwa.teamwork.readOnlyHere', 'Can only read in this team.') : '',
      pressed: person.role === role,
      disabled: capped,
      data: { key: `set:${role}` },
      onPick: () => pick(role),
    });
  });
  sheet = openSheet(doc, screen.host(), { title: person.name, children: [card(doc, rows), pad(doc, [line])] });
}

function draw(doc, data, screen) {
  const { jt } = screen;
  // An admin who has just stepped down in this very list is one no longer.
  const mine = data.members.find((person) => person.me)?.role;
  const admin = isAdmin(screen.params().role) && mine !== 'writer' && mine !== 'reader';
  const rows = (people) => card(doc, people.map((person) => {
    const row = cardRow(doc, {
      iconName: 'person', label: youName(person, jt), value: roleWords(person.role, jt), data: { key: `person:${person.member_id}` },
    });
    // The team's owner is in every project, whatever its admins say.
    row.disabled = !admin || person.role === 'owner';
    row.addEventListener('click', () => personSheet(screen, person));
    return row;
  }));
  const inside = data.members.filter((person) => person.role !== 'none');
  const outside = data.members.filter((person) => person.role === 'none');
  return [
    inside.length ? rows(inside) : null,
    outside.length ? subhead(doc, notInProject(jt)) : null,
    outside.length ? rows(outside) : null,
    admin ? null : el(doc, 'p', { className: 'rp-hint', text: adminOnlyText(jt) }),
  ];
}

const createTeamProjectPeopleView = createRunScreen({
  operation: 'team.project.members',
  draw,
  wordsOf: teamWords,
  paramsOf: ({ team_id, project_id }) => ({ team_id, project_id }),
  headerOf: ({ name }, jt) => ({ title: jt('remote.pwa.teamwork.people', 'People'), sub: name }),
});

module.exports = { createTeamProjectPeopleView };
