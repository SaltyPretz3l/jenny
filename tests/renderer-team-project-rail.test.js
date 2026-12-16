'use strict';

// new-test-file: the Team UI audit's rail findings P1 to P4 (docs/plans/TEAM_UI_UX_AUDIT_2026-12-14.md section 5): one label
// for a project's default channel, one noun for starting a Project Chat, the channel row aligned to the start, and the
// fold and "New channel" targets. renderer-team-projects-column.test.js is near its 600-line cap. The stylesheet cases read the
// declared rules from the parsed cascade (tests/helpers/css-cascade.js; JSDOM has no layout).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadCascade, assertDeclares } = require('./helpers/css-cascade');

const { P1, P2, project, listAnswer, openProjects: openHarness, flush } = require('./helpers/team-project-renderer-host');
const { chatPush, chatChannel } = require('./helpers/team-settings-harness');
const prefs = require('../renderer/team/renderer-team-list-prefs');
const jump = require('../renderer/team/renderer-team-search-jump');

const openProjects = async (options) => { prefs.reset(); return openHarness(options); };
const block = (h, id) => h.view.q(`[data-team-project="${id}"]`);

test('P1: the project\'s default channel is "#general in {project}" in the rail and in the Jump to search; a project name still finds it', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  const row = block(h, P1).querySelector(`[data-team-channel="chan_${P1}"]`);
  assert.deepEqual([row.querySelector('.team-row__glyph').textContent, row.querySelector('.team-row__name').textContent, row.getAttribute('aria-label')], ['#', 'general', '#general in jenny-site']);
  const column = require('../renderer/team/renderer-team-project-column');
  const view = column.columnView({ team: { team_id: 't', member_id: 'm', role: 'member', state: 'online' }, state: { projects: [{ id: P1, name: 'jenny-site', role: 'writer' }], conversations: [], unjoined: [] },
    channelRows: [chatChannel({ channel_id: 'chan_' + P1, kind: 'project' })] });
  const entries = column.jumpEntries(view, { channelRow: (channel, o) => `<button data-team-channel="${channel.channel_id}" data-meta="${o.meta}" aria-label="${o.title}">${o.name}</button>` });
  const found = entries.find((e) => e.html().includes('data-team-channel'));
  const parts = new h.window.DOMParser().parseFromString(found.html(), 'text/html').querySelector('button');
  assert.deepEqual([parts.textContent, parts.dataset.meta, parts.getAttribute('aria-label')], ['general', 'jenny-site', '#general in jenny-site'], 'search says the same label as the rail, the project as the quiet word');
  for (const query of ['jenny-site', 'general', '#general', 'jenny general']) assert.deepEqual(jump.match(query, entries).includes(found), true, 'found by: ' + query);
});

test('P2: the rail\'s start-a-chat row reads "New chat" and is named "New Project Chat in {project}", also while one is being created', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  const add = block(h, P1).querySelector('[data-team-tab-action="conv-new"]');
  assert.deepEqual([add.querySelector('.team-row__name').textContent, add.getAttribute('aria-label'), add.getAttribute('title')], ['New chat', 'New Project Chat in jenny-site', 'New Project Chat in jenny-site']);
  const column = require('../renderer/team/renderer-team-project-column');
  const team = { team_id: 't', member_id: 'm', role: 'member', state: 'online' };
  const busy = column.columnView({ team, making: true, state: { projects: [{ id: P1, name: 'jenny-site', role: 'writer' }], conversations: [], unjoined: [] }, channelRows: [] });
  const html = new h.window.DOMParser().parseFromString(column.sectionHtml(busy, { channelRow: () => '' }), 'text/html').querySelector('[data-team-tab-action="conv-new"]');
  assert.deepEqual([html.disabled, html.getAttribute('aria-label'), html.getAttribute('title')], [true, 'New Project Chat in jenny-site', 'A conversation is being created.'], 'the name stays; the tooltip says why it waits');
});

test('P3: a project channel row that is still loading keeps the # and its name together at the start, like a #team row', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  chatPush(h, { type: 'channels', channels: [chatChannel()] }); // the chat rows do not hold the project's channel yet
  await flush();
  const row = block(h, P1).querySelector(`[data-team-channel-loading="chan_${P1}"]`);
  assert.ok(row, 'the loading row is drawn');
  assert.deepEqual([...row.children].map((el) => el.className), ['team-row__glyph', 'team-row__name']);
  assert.ok(row.closest('.team-proj') && row.classList.contains('team-row'), 'the row is a project rail row');
  const css = loadCascade();
  assertDeclares(css, '.team-proj .team-row', { 'text-align': 'start' }); // a bare button centres its text; the name starts where the # ends
  assert.ok(css.rulesMatching(/\.team-row__name\b/).some((rule) => rule.declarations.some(([prop, value]) => prop === 'text-overflow' && value === 'ellipsis')), 'only the name is cut');
});

test('P3: right-to-left and long project names stay isolated in the row and only the name is cut', async (t) => {
  const hebrew = 'פרויקט-' + 'א'.repeat(120);
  const { h } = await openProjects({ list: listAnswer({ projects: [project(P1, hebrew, 'writer')], conversations: [] }) });
  t.after(h.restore);
  const name = block(h, P1).querySelector(`[data-team-tab-action="project-open"] .team-row__name`);
  assert.deepEqual([name.getAttribute('dir'), Array.from(name.textContent).length <= 80], ['auto', true]);
  const channel = block(h, P1).querySelector(`[data-team-channel="chan_${P1}"]`);
  assert.equal(channel.querySelector('.team-row__name').getAttribute('dir'), 'auto');
});

test('P4: the fold control is a 24 by 24 target; the project\'s New channel button is visible for an open or shown project, and is named apart from the global plus', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  const css = loadCascade();
  assert.ok(block(h, P1).querySelector('.team-proj__chev'));
  assert.equal(block(h, P1).querySelectorAll('.team-proj__chev > .inv-disclosure-chevron').length, 1, 'one shared chevron, a direct child of the fold button');
  assert.equal(block(h, P1).querySelector('.team-proj__chev svg'), null, 'no private SVG chevron');
  assertDeclares(css, '.team-proj__chev', { 'inline-size': '24px', 'block-size': '24px' });
  const add = (id) => block(h, id).querySelector('.team-proj__add');
  assertDeclares(css, '.team-icon-btn.team-proj__add', { opacity: '0' }, { at: null }); // quiet until hover or focus
  assertDeclares(css, '.team-proj[data-open="true"] .team-icon-btn.team-proj__add', { opacity: '1' }); // the open project's + is not hover-only
  assert.deepEqual([block(h, P1).dataset.open, block(h, P2).dataset.open], ['true', 'false'], 'the open project is the one whose + shows');
  assert.deepEqual([add(P1).getAttribute('aria-label'), add(P1).getAttribute('title')], ['New channel in jenny-site', 'New channel in jenny-site']);
  assert.equal(h.view.q('.team-projects [data-team-tab-action="project-new"]').getAttribute('aria-label'), 'New project', 'the global + is another name');
  // A folded project whose page is shown: its + shows too.
  h.view.q(`[data-team-tab-action="project-fold"][data-project-id="${P1}"]`).click();
  h.view.q(`[data-team-tab-action="project-open"][data-project-id="${P1}"]`).click();
  await flush();
  assert.equal(block(h, P1).dataset.open, 'false');
  assert.equal(block(h, P1).dataset.current, 'true', 'the block says it is the shown one');
  assertDeclares(css, '.team-proj[data-current="true"] .team-icon-btn.team-proj__add', { opacity: '1' }); // the shown project's + is not hover-only
});
