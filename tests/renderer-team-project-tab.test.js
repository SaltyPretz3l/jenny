'use strict';

// Row 259 (C5 / C8): read_only team role gating on Project Chats & project `+`, Project Chat Copy name / Copy link /
// Export / right-click focus restoration / keyboard contextmenu preventDefault / redraw toggle / teardown cleanup,
// and Project header right-click + keyboard context menu.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, P2, S1, S2, OTHER, project, listAnswer, openProjects, projectRow, region, flush, memberTeam } = require('./helpers/team-project-renderer-host');
const prefs = require('../renderer/team/renderer-team-list-prefs');

const column = new Proxy({}, { get: (_target, name) => require('../renderer/team/renderer-team-project-column')[name] });
const convRow = (h, id) => h.view.q(`[data-conv-row="${id}"]`);
const convLink = (h, id) => convRow(h, id).querySelector('[data-team-tab-action="conv-open"]');
const menuButton = (h, id) => convRow(h, id).querySelector('[data-team-tab-action="conv-menu"]');
const menuEl = (h) => h.window.document.querySelector('.inv-context-menu');
const menuItem = (h, value) => menuEl(h).querySelector(`[data-value="${value}"]`);
const menuItems = (h) => [...h.window.document.querySelectorAll('.inv-context-menu-item')];
const reasonOf = (el) => (el.querySelector('.inv-context-menu-description') || { textContent: '' }).textContent;
const press = (h, el, key, init = {}) => {
  const ev = new h.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(ev);
  return ev;
};
const escapeMenu = (h) => h.window.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
const rightClick = (h, el, button = 2) => {
  const ev = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button, clientX: 16, clientY: 18 });
  el.dispatchEvent(ev);
  return ev;
};

test('C5: read_only team member gets disabled Rename/Delete in rowMenu and disabled + / no New chat even with writer/admin project role', async (t) => {
  prefs.reset();
  assert.deepEqual(
    column.rowMenu({ role: 'admin', owner: false, running: false, teamRole: 'read_only' }).map((i) => [i.id, i.disabled, i.description]),
    [['rename', true, 'Only writers and admins can rename'], ['delete', true, 'Only the project’s admins can delete']]
  );
  assert.deepEqual(
    column.rowMenu({ role: 'writer', owner: true, running: false, teamRole: 'read_only' }).map((i) => [i.id, i.disabled]),
    [['rename', true], ['delete', true]]
  );

  const { h } = await openProjects({
    team: memberTeam({ role: 'read_only' }),
    list: listAnswer({ projects: [project(P1, 'jenny-site', 'admin'), project(P2, 'palette-tools', 'writer')] }),
  });
  t.after(h.restore);

  const addSub = h.view.q(`[data-team-project="${P1}"] [data-team-tab-action="psub-new"]`);
  assert.equal(addSub.disabled, true, '+ sub-channel button is disabled for read_only team member');
  assert.equal(h.view.q(`[data-team-project="${P1}"] [data-team-tab-action="conv-new"]`), null, 'no New chat row for read_only team member');

  menuButton(h, S1).click();
  assert.equal(menuItem(h, 'rename').disabled, true);
  assert.equal(menuItem(h, 'delete').disabled, true);
  escapeMenu(h);
});

test('C8: Project Chat row menu copies name & link, restores right-click focus to row link, prevents keyboard contextmenu leak, toggles across redraws, and cleans up on hideTeamTab', async (t) => {
  prefs.reset();
  const { h, push } = await openProjects();
  t.after(h.restore);

  // Copy name and Copy link.
  rightClick(h, convLink(h, S1));
  menuItem(h, 'copy-name').click();
  await flush();
  assert.deepEqual(h.copied, ['Palette loader cleanup']);

  rightClick(h, convLink(h, S1));
  menuItem(h, 'copy-link').click();
  await flush();
  assert.equal(h.copied[1], `jenny-team:${OTHER}/conv/${S1}`);

  // Right-click restores focus to conv-open link (not hover-only ⋯ button).
  rightClick(h, convLink(h, S1));
  escapeMenu(h);
  assert.equal(h.window.document.activeElement, convLink(h, S1), 'right-click Esc restores focus to row link');

  // Keyboard ContextMenu followed by non-button-2 contextmenu event calls preventDefault.
  convLink(h, S2).focus();
  assert.equal(press(h, convLink(h, S2), 'ContextMenu').defaultPrevented, true);
  assert.ok(menuEl(h));
  const followUp = rightClick(h, convLink(h, S2), 0);
  assert.equal(followUp.defaultPrevented, true, 'keyboard contextmenu follow-up calls preventDefault');
  escapeMenu(h);

  // ⋯ toggle closes menu cleanly even after a list redraw replaces the button node.
  menuButton(h, S1).click();
  assert.ok(menuEl(h));
  push({ kind: 'activity', session_id: S2, running: true, approvals: 0 });
  await flush();
  assert.ok(menuEl(h), 'menu still open after list redraw');
  menuButton(h, S1).click();
  assert.equal(menuEl(h), null, 'clicking ⋯ after redraw toggles menu closed via menuFor');

  // Hiding the Team tab closes any open Project Chat row menu (no orphan menu).
  rightClick(h, convLink(h, S1));
  assert.ok(menuEl(h));
  h.tab.hideTeamTab();
  assert.equal(menuEl(h), null, 'hideTeamTab tears down open menu');
});

test('C8: Project header right-click & keyboard menu offers actions, respects roles, opens Home/Settings, copies name, and collapses/expands all projects', async (t) => {
  prefs.reset();
  const { h } = await openProjects();
  t.after(h.restore);

  const p1Head = projectRow(h, P1);
  const ev = rightClick(h, p1Head);
  assert.equal(ev.defaultPrevented, true);
  assert.ok(menuEl(h));
  assert.equal(menuEl(h).querySelector('.inv-context-menu-heading').textContent, 'jenny-site');
  assert.deepEqual(
    menuItems(h).map((el) => el.dataset.value),
    ['conv-new', 'psub-new', 'project-home', 'project-settings', 'copy-name', 'toggle-all']
  );
  assert.equal(menuItem(h, 'conv-new').disabled, false);
  assert.equal(menuItem(h, 'psub-new').disabled, false);
  assert.equal(menuItem(h, 'toggle-all').textContent, 'Collapse all projects');

  // Copy project name.
  menuItem(h, 'copy-name').click();
  await flush();
  assert.deepEqual(h.copied, ['jenny-site']);

  // Collapse all projects -> both P1 and P2 closed; re-open shows Expand all projects -> both open.
  rightClick(h, projectRow(h, P1));
  menuItem(h, 'toggle-all').click();
  await flush();
  assert.equal(h.view.q(`[data-team-project="${P1}"]`).dataset.open, 'false');
  assert.equal(h.view.q(`[data-team-project="${P2}"]`).dataset.open, 'false');

  projectRow(h, P1).focus();
  assert.equal(press(h, projectRow(h, P1), 'F10', { shiftKey: true }).defaultPrevented, true);
  assert.equal(menuItem(h, 'toggle-all').textContent, 'Expand all projects');
  menuItem(h, 'toggle-all').click();
  await flush();
  assert.equal(h.view.q(`[data-team-project="${P1}"]`).dataset.open, 'true');
  assert.equal(h.view.q(`[data-team-project="${P2}"]`).dataset.open, 'true');

  // Open Project Settings & Open Project Home.
  rightClick(h, projectRow(h, P1));
  menuItem(h, 'project-settings').click();
  await flush();
  assert.ok(region(h), 'project page opened');
  assert.equal(region(h).querySelector('[data-inv-segmented="teamProjectView"] [aria-checked="true"]').dataset.value, 'settings');

  rightClick(h, projectRow(h, P1));
  menuItem(h, 'project-home').click();
  await flush();
  assert.equal(region(h).querySelector('[data-inv-segmented="teamProjectView"] [aria-checked="true"]').dataset.value, 'home');

  // Reader sees New Project Chat and New sub-channel disabled with plain reasons.
  const reader = await openProjects({
    team: memberTeam({ role: 'read_only' }),
    list: listAnswer({ projects: [project(P1, 'jenny-site', 'reader')] }),
  });
  t.after(reader.h.restore);
  rightClick(reader.h, projectRow(reader.h, P1));
  assert.equal(menuItem(reader.h, 'conv-new').disabled, true);
  assert.match(reasonOf(menuItem(reader.h, 'conv-new')), /Only jenny-site’s writers and admins can start chats\./);
  assert.equal(menuItem(reader.h, 'psub-new').disabled, true);
  assert.match(reasonOf(menuItem(reader.h, 'psub-new')), /Only jenny-site’s writers and admins can add channels\./);
});

test('C8: optional exportConversation callback adds Export conversation… to Project Chat row menu', async (t) => {
  prefs.reset();
  const { h } = await openProjects();
  t.after(h.restore);
  const projectTab = require('../renderer/team/renderer-team-project-tab');
  const projectStores = require('../renderer/team/renderer-team-project-store');
  const exported = [];
  const team = memberTeam();
  const glue = projectTab.createProjectTab({
    data: () => ({ teams: [team], lists: {} }),
    store: () => h.store,
    chat: () => h.chat,
    words: require('../renderer/shell/renderer-settings-team-strings'),
    teamStore: require('../renderer/team/renderer-team-store'),
    rows: require('../renderer/team/renderer-team-message-row'),
    rosterOf: () => [],
    timelineContext: () => ({ nameOf: () => '' }),
    selectedTeam: () => team,
    CHANNEL: 'chan_team',
    exportConversation: (teamId, pageId, sessionId) => exported.push([teamId, pageId, sessionId]),
    tab: { container: () => h.teamView, frame: () => null, live: () => ({ errors: {} }), turn: () => 0, render: () => {}, renderLists: () => {} },
  });
  const releases = glue.hold();
  t.after(() => releases.forEach((fn) => fn()));
  void projectStores;
  glue.action('conv-menu', menuButton(h, S1), team);
  const exp = menuItem(h, 'export');
  assert.ok(exp, 'Export conversation… appears when exportConversation callback is provided');
  exp.click();
  assert.deepEqual(exported, [[OTHER, `conv:${S1}`, S1]]);
});

test('Ask about file inserts in the current project only, including mounted conversations', () => {
  const files = require('../renderer/team/renderer-team-project-files');
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<div class="team-shell"><button></button><div class="team-project-root"><textarea data-project-input="prompt"></textarea></div></div>');
  const doc = dom.window.document;
  const shell = doc.querySelector('.team-shell');
  shell.dataset.teamId = OTHER;
  doc.querySelector('.team-project-root').dataset.projectId = P1;
  const insert = (projectId) => files.insertIntoComposer(doc, doc.querySelector('button'), { text: '@notes', teamId: OTHER, projectId });
  for (const id of ['chan_' + P1, 'proj:' + P1, 'conv:session_1', 'chan_psub_' + P1 + '_abcdefghijklmnop']) {
    shell.dataset.channelId = id;
    doc.querySelector('textarea').value = '';
    assert.equal(insert(P2), false);
    assert.equal(insert(P1), true);
    assert.equal(doc.querySelector('textarea').value, '@notes');
  }
  shell.dataset.channelId = 'chan_dm_example';
  assert.equal(insert(P1), false);
  dom.window.close();
});
