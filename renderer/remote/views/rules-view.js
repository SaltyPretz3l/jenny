'use strict';

// Every saved permission, from a phone with Full control (row 277, G17): read, and taken away. Nothing is made or
// widened here, so what was left out of a folder is only put back in on the PC.
const { el } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, statusLine,
} = require('../remote-places');
const { createRunScreen } = require('./run-parts');

// [effect, glyph, subhead], in the order of the page.
const sectionsOf = (jt) => [
  ['allow', 'check', jt('remote.pwa.rules.allow', 'Jenny does these without asking')],
  ['ask', 'shield', jt('remote.pwa.rules.ask', 'Jenny asks every time')],
  ['deny', 'lock', jt('remote.pwa.rules.deny', 'Jenny never does these')],
];

// The Jenny chat's own rules are about a fixed word such as send_message.
function subjectOf(rule) {
  if (!rule.kind.startsWith('jenny_')) return rule.subject;
  const words = rule.subject.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// How far it reaches: by name, or in words where the name may not be shown.
function reachOf(rule, jt) {
  if (rule.project) return rule.project;
  if (rule.reach === 'one_chat') return jt('remote.pwa.rules.oneChat', 'One chat');
  if (rule.reach === 'one_project') return jt('remote.pwa.rules.oneProject', 'One project');
  if (rule.reach === 'started_chats') return jt('remote.pwa.rules.startedChats', 'Chats Jenny started');
  return jt('remote.pwa.rules.everyProject', 'Every project');
}

// The whole subject and what there is to know about it, on the page and in the sheet.
function factsOf(doc, rule, jt) {
  const facts = [
    // Some rules are about a whole tool, which is then what they are called.
    rule.tool === rule.subject ? '' : rule.tool,
    reachOf(rule, jt),
    rule.any_ending ? jt('remote.pwa.rules.anyEnding', 'and anything after it') : '',
  ].filter(Boolean).join(' · ');
  const stale = rule.state === 'ok' ? '' : jt('remote.pwa.rules.stale', 'Does not apply now: its folder or server changed.');
  return [
    el(doc, 'span', { className: 'rp-rule__subject', text: subjectOf(rule) }),
    el(doc, 'span', { className: 'rp-set__note', text: facts }),
    ...(stale ? [el(doc, 'span', { className: 'rp-set__note', text: stale })] : []),
  ];
}

function openRule(doc, rule, screen) {
  const { jt } = screen;
  const line = statusLine(doc);
  // Taking this one away would let Jenny read more files, which only the PC does.
  const onPcOnly = rule.kind === 'file_exclusion';
  const remove = (node) => screen.once('remove', async () => {
    const params = { kind: rule.kind, id: rule.id, ...(rule.project_id ? { project_id: rule.project_id } : {}) };
    if (await screen.send('rules.remove', params, { line })) sheet.close();
  }, node);

  let after = null;
  if (!onPcOnly) {
    after = rule.loosens
      ? jt('remote.pwa.rules.loosens', 'Without it, Jenny may do this after asking you, or on her own where something else allows it.')
      : jt('remote.pwa.rules.asksNext', 'Jenny asks you the next time.');
  }
  const action = optionRow(doc, {
    label: jt('remote.pwa.rules.remove', 'Remove'),
    note: onPcOnly ? jt('remote.pwa.rules.onPc', 'Change this on your PC, under Settings, Permissions.') : '',
    disabled: onPcOnly,
    data: { action: 'rule-remove', key: 'rule-remove' },
    onPick: (event) => { void remove(event.currentTarget); },
  });
  const sheet = openSheet(doc, screen.host(), {
    title: jt('remote.pwa.rules.one', 'Saved permission'),
    children: [
      card(doc, [el(doc, 'div', { className: 'rp-set' }, [el(doc, 'span', { className: 'rp-set__t' }, factsOf(doc, rule, jt))])]),
      after ? el(doc, 'p', { className: 'rp-hint', text: after }) : null,
      card(doc, [action]),
      line,
    ],
  });
}

function ruleRow(doc, rule, iconName, screen) {
  const row = cardRow(doc, { iconName, label: '', data: { key: `rule:${rule.kind}:${rule.id}` } });
  row.querySelector('.rp-set__t').append(...factsOf(doc, rule, screen.jt));
  row.addEventListener('click', () => openRule(doc, rule, screen));
  return row;
}

function draw(doc, data, screen) {
  const { jt } = screen;
  const hint = (text) => el(doc, 'p', { className: 'rp-hint', text });
  const sections = sectionsOf(jt).flatMap(([effect, iconName, title]) => {
    const mine = data.rules.filter((rule) => rule.effect === effect);
    if (!mine.length) return [];
    return [el(doc, 'h2', { className: 'rp-subhead', text: title }), card(doc, mine.map((rule) => ruleRow(doc, rule, iconName, screen)))];
  });
  return [
    hint(jt('remote.pwa.rules.made', 'New rules are made on your PC, or with Always allow on a request.')),
    ...(sections.length ? sections : [el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.rules.none', 'Nothing is saved.') })]),
    data.truncated ? hint(jt('remote.pwa.rules.truncated', 'Only the first rules are shown. The rest are on your PC.')) : null,
  ];
}

const createRulesView = createRunScreen({
  operation: 'rules.list',
  draw,
  wordsOf: (jt) => ({ rule_not_removed: () => jt('remote.pwa.rules.notRemoved', 'Your PC could not remove it.') }),
});

module.exports = { createRulesView };
