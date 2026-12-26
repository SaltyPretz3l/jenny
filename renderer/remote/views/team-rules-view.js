'use strict';

// What Jenny may do in one project of the team without asking (row 277, Wave 5): what was asked for and the rules. Only
// an admin of the project changes them; the host checks that again.
const { el, button, field } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, statusLine, pad, subhead,
} = require('../remote-places');
const { createRunScreen, confirmSheet, actionRow, addNote, grey } = require('./run-parts');
const { staticRow } = require('./team-people-view');
const { isAdmin, adminOnlyText } = require('./team-projects-view');
const { teamWords } = require('./team-words');

const REASON_MAX = 200;
const FOLDER_MAX = 255;
const TOOLS = ['edit_file', 'write_file'];

function toolWords(tool, jt) {
  if (tool === 'edit_file') return jt('remote.pwa.teamwork.changeFiles', 'Change files');
  if (tool === 'write_file') return jt('remote.pwa.teamwork.makeFiles', 'Make new files');
  return tool;
}

const toolIcon = (tool) => (tool === 'write_file' ? 'file' : 'pen');

const projectParams = (screen) => {
  const { team_id: teamId, project_id: projectId } = screen.params();
  return { team_id: teamId, project_id: projectId };
};

function requestSheet(screen, request) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const line = statusLine(doc);
  const label = jt('remote.pwa.teamwork.declineReason', 'Why not');
  const reason = field(doc, {
    id: 'rule-reason', ariaLabel: label, placeholder: label, maxLength: REASON_MAX, dataset: { key: 'reason' },
  });
  // A rule made while they are paused would answer nothing, so none is made then, as on the PC.
  const { paused } = screen.data();
  const allow = button(doc, {
    variant: 'primary', label: jt('remote.pwa.teamwork.allow', 'Allow'), disabled: Boolean(paused), ariaDescription: paused ? hintWords(paused, jt) : '', dataset: { key: 'allow' },
  });
  const decline = button(doc, {
    variant: 'ghost', label: jt('remote.pwa.teamwork.decline', 'Decline'), disabled: true, dataset: { key: 'decline' },
  });
  // Someone who has left the team since has no name any more.
  const name = request.asked_by || jt('remote.pwa.team.someone', 'someone');
  const asked = jt('remote.pwa.teamwork.askedFor', '{name} asked for: {what}', { name, what: toolWords(request.tool, jt) });
  const sheet = openSheet(doc, screen.host(), {
    title: toolWords(request.tool, jt),
    children: [pad(doc, [el(doc, 'p', { className: 'rp-note', text: asked }), line, allow, reason.root, decline])],
  });
  const answer = (more, control) => screen.once('answer', async () => {
    if (await screen.send('team.project.rules.answer', { ...projectParams(screen), request: request.request, ...more }, { line, whole: true })) sheet.close();
  }, control);
  reason.control.addEventListener('input', () => { decline.disabled = !reason.control.value.trim(); });
  allow.addEventListener('click', () => { void answer({ allow: true }, allow); });
  decline.addEventListener('click', () => { void answer({ allow: false, reason: reason.control.value.trim() }, decline); });
}

function addSheet(screen) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const line = statusLine(doc);
  const label = jt('remote.pwa.teamwork.folder', 'Folder');
  const folder = field(doc, {
    id: 'rule-folder', ariaLabel: label, placeholder: label, maxLength: FOLDER_MAX, dataset: { key: 'folder' },
  });
  const add = button(doc, {
    variant: 'primary', label: jt('remote.pwa.files.add', 'Add'), disabled: true, dataset: { key: 'add' },
  });
  let tool = '';
  const kinds = TOOLS.map((name) => optionRow(doc, {
    label: toolWords(name, jt),
    pressed: false,
    data: { key: `tool:${name}` },
    onPick: () => {
      tool = name;
      kinds.forEach((row, at) => row.setAttribute('aria-pressed', String(TOOLS[at] === tool)));
      add.disabled = false;
    },
  }));
  const sheet = openSheet(doc, screen.host(), {
    title: jt('remote.pwa.teamwork.addRule', 'Allow without asking'),
    children: [
      card(doc, kinds),
      pad(doc, [folder.root, el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.teamwork.folderNote', 'Leave empty for the whole project') }), line, add]),
    ],
  });
  add.addEventListener('click', () => {
    void screen.once('add', async () => {
      // The PC writes folders with forward slashes; none at all is the whole project.
      const wanted = folder.control.value.trim().replace(/\\/g, '/') || null;
      if (await screen.send('team.project.rules.add', { ...projectParams(screen), tool, folder: wanted }, { line, whole: true })) sheet.close();
    }, add);
  });
}

function usedWords(uses, jt) {
  if (!uses) return jt('remote.pwa.teamwork.notUsed', 'not used yet');
  if (uses === 1) return jt('remote.pwa.teamwork.usedOnce', 'used once');
  return jt('remote.pwa.teamwork.usedTimes', 'used {count} times', { count: uses });
}

function ruleRow(doc, screen, rule, admin) {
  const { jt } = screen;
  const remove = button(doc, {
    variant: 'ghost',
    size: 'sm',
    className: 'rp-teamrow__act',
    label: jt('remote.pwa.rules.remove', 'Remove'),
    disabled: !admin,
    dataset: { key: `remove:${rule.rule}` },
  });
  remove.addEventListener('click', () => confirmSheet(screen, {
    title: jt('remote.pwa.teamwork.removeRuleAsk', 'Remove this?'),
    note: jt('remote.pwa.teamwork.removeRuleNote', 'Jenny asks again from now on.'),
    yes: jt('remote.pwa.rules.remove', 'Remove'),
    no: jt('remote.pwa.manage.keep', 'Keep it'),
    keys: ['confirm-remove', 'keep'],
    run: (line) => screen.send('team.project.rules.remove', { ...projectParams(screen), rule: rule.rule }, { line, whole: true }),
  }));
  const row = staticRow(doc, { iconName: toolIcon(rule.tool), label: toolWords(rule.tool, jt), trailing: remove });
  addNote(doc, row, [
    rule.folder || jt('remote.pwa.teamwork.anywhere', 'Anywhere in the project'),
    rule.set_by ? jt('remote.pwa.teamwork.setBy', 'set by {name}', { name: rule.set_by }) : '',
    usedWords(rule.uses, jt),
    rule.waiting ? jt('remote.pwa.teamwork.ruleWaits', 'Waits for an admin on the PC') : '',
  ].filter(Boolean).join(' · '));
  return row;
}

// While they are paused no rule answers anything, so the usual hint would not be true.
function hintWords(paused, jt) {
  if (paused === 'second_eyes') return jt('remote.pwa.teamwork.pausedSecondEyes', 'Paused while Second Eyes is on: every change needs a second person.');
  if (paused) return jt('remote.pwa.teamwork.paused', 'Paused: every change asks a person.');
  return jt('remote.pwa.teamwork.rulesHint', 'She does these without asking. Everything else still asks.');
}

function draw(doc, data, screen) {
  const { jt } = screen;
  const admin = isAdmin(screen.params().role);
  const requests = data.requests.map((request) => {
    const row = cardRow(doc, {
      iconName: toolIcon(request.tool), label: toolWords(request.tool, jt), value: request.asked_by, data: { key: `request:${request.request}` },
    });
    row.disabled = !admin;
    row.addEventListener('click', () => requestSheet(screen, request));
    return row;
  });
  const add = actionRow(doc, {
    iconName: 'plus', label: jt('remote.pwa.files.add', 'Add'), key: 'add-rule', onTap: () => addSheet(screen),
  });
  grey(add, !admin || Boolean(data.paused));
  return [
    el(doc, 'p', { className: 'rp-hint', text: hintWords(data.paused, jt) }),
    requests.length ? subhead(doc, jt('remote.pwa.teamwork.askedForHeading', 'Asked for')) : null,
    requests.length ? card(doc, requests) : null,
    subhead(doc, jt('remote.pwa.teamwork.allowed', 'Allowed')),
    data.rules.length ? null : el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.teamwork.noRules', 'Nothing is allowed without asking yet.') }),
    card(doc, [...data.rules.map((rule) => ruleRow(doc, screen, rule, admin)), add]),
    admin ? null : el(doc, 'p', { className: 'rp-hint', text: adminOnlyText(jt) }),
  ];
}

const createTeamRulesView = createRunScreen({
  operation: 'team.project.rules.list',
  draw,
  wordsOf: teamWords,
  paramsOf: ({ team_id, project_id }) => ({ team_id, project_id }),
  headerOf: ({ name }, jt) => ({ title: jt('remote.pwa.chat.mayDoTitle', 'What Jenny may do'), sub: name }),
});

module.exports = { createTeamRulesView };
