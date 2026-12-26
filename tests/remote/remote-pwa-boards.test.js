'use strict';

// Boards on the phone (row 277, Wave 5): the list, one board drawn and as a list, its cards, changes and proposals.
// new-test-file: two new screens with their own fake transport; no earlier test file covers them.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createRemoteState } = require('../../renderer/remote/remote-state');
const { createBoardsView, boardCommand } = require('../../renderer/remote/views/boards-view');
const { createBoardView } = require('../../renderer/remote/views/board-view');

const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => { setTimeout(resolve, 6); }); };
const refusal = (reason, detail = '') => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };
const gate = () => {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
};
const HOSTILE = '<img src=x onerror=alert(1)>';
const HASH = 'a'.repeat(64);
const OWN = { board_id: 'b1', project_id: 'project_general', name: 'Plan', backTo: { route: 'boards', params: { project_id: 'project_general' } } };
const TEAM = { team_id: 't1', project_id: 'tp1', board_id: 'b1', name: 'Plan', can_write: true, backTo: { route: 'boards', params: { team_id: 't1', project_id: 'tp1' } } };

const at = (card_id, kind, x, y, more = {}) => ({
  card_id, kind, x, y, w: 200, h: 100, z: 0, group_id: '', tone: '', geo_rev: 2, content_rev: 5, ...more,
});
const board = (over = {}) => ({
  board_id: 'b1',
  name: 'Plan',
  rev: 1,
  cards: [
    at('n1', 'note', 0, 0, { text: `${HOSTILE}\nsecond line`, tone: 'amber' }),
    at('f1', 'file', 400, 0, { title: '', path: 'docs/plan.md' }),
    at('i1', 'image', 0, 300, { picture: HASH, alt: 'A sketch' }),
    at('l1', 'link', 400, 300, { title: 'Site', url: 'https://example.test/a' }),
    at('c1', 'chat', 0, 600, { session_id: 's9', title: 'Beds', excerpt: 'What to sow' }),
    at('c2', 'chat', 400, 600, { hidden: true }),
    at('d1', 'diagram', 100, 900, { title: 'Flow', group_id: 'g1' }),
  ],
  connectors: [
    { from: 'n1', to: 'f1', label: HOSTILE, dashed: false, ends: 'end' },
    { from: 'i1', to: 'n1', label: '', dashed: true, ends: 'both' },
  ],
  groups: [{ group_id: 'g1', title: 'Later', tone: 'blue', x: 80, y: 860, w: 300, h: 200 }],
  ...over,
});
const answer = (over = {}) => ({ board: board(), read_only: false, can_undo: true, proposals: [], ...over });

function rig(t, createView, { params = OWN, answers = {}, asset } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  // jsdom draws every 16 ms of real time, which a busy PC stretches past `settle`.
  dom.window.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  dom.window.cancelAnimationFrame = clearTimeout;
  const doc = dom.window.document;
  const urls = { made: 0, revoked: [] };
  const opened = [];
  dom.window.URL.createObjectURL = () => { urls.made += 1; return `blob:test/${urls.made}`; };
  dom.window.URL.revokeObjectURL = (url) => urls.revoked.push(url);
  dom.window.open = (...args) => opened.push(args);
  const calls = [];
  const went = [];
  const headers = [];
  const timers = new Map();
  let timerId = 0;
  const env = {
    setTimer: (fn, ms) => { timerId += 1; timers.set(timerId, { fn, ms }); return timerId; },
    clearTimer: (id) => timers.delete(id),
  };
  const transport = {
    async command(operation, given) {
      calls.push([operation, given]);
      const reply = answers[operation];
      if (!reply) throw refusal('invalid_request', 'unknown');
      return structuredClone(await reply(given, calls.filter((call) => call[0] === operation).length));
    },
    asset: asset || (async () => new dom.window.Blob(['x'], { type: 'image/png' })),
  };
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  const nav = {
    go: (...args) => went.push(args), back() {}, setHeader: (header) => headers.push(header), place: () => 'here',
  };
  const view = createView({ state, transport, nav, jt, env });
  view.mount(doc.getElementById('host'), params);
  t.after(() => view.unmount());

  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => all('[data-key]').find((node) => node.getAttribute('data-key') === name);
  const sheets = () => all('[data-role="sheet"]').filter((node) => !node.closest('[data-leaving]'));
  const sheet = () => sheets().at(-1) || null;
  const tap = async (name) => {
    const node = key(name);
    assert.ok(node, `a control ${name}`);
    node.click();
    await settle();
  };
  const type = (value) => {
    const input = sheet().querySelector('.inv-text-field-control');
    input.value = value;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return input;
  };
  const fire = async (ms) => {
    for (const [id, timer] of [...timers]) {
      if (timer.ms !== ms) continue;
      timers.delete(id);
      timer.fn();
    }
    await settle();
  };
  const press = (label) => all('button').find((node) => node.textContent === label && !node.closest('[data-leaving]'));
  return {
    dom, doc, calls, went, headers, timers, urls, opened, view, all, key, sheet, sheets, tap, type, fire, press,
    q: (selector) => doc.querySelector(selector),
    status: () => sheet().querySelector('[role="status"]').textContent,
    sent: (operation) => calls.filter((call) => call[0] === operation).map((call) => call[1]),
    toast: () => doc.querySelector('[data-role="toast"]')?.textContent,
    text: () => doc.body.textContent,
    openMore: async () => { headers.at(-1).trailing.click(); await settle(); },
  };
}

async function openBoard(t, { get = () => answer(), answers = {}, params = OWN, ...more } = {}) {
  const op = params.team_id ? 'team.board.get' : 'boards.get';
  const page = rig(t, createBoardView, { params, answers: { [op]: get, ...answers }, ...more });
  await settle();
  return page;
}

test('one function turns the route into the owner’s or the team’s commands', () => {
  assert.deepEqual(boardCommand(OWN, 'list'), ['boards.list', { project_id: 'project_general' }]);
  assert.deepEqual(boardCommand(OWN, 'create', { name: 'A' }), ['boards.create', { project_id: 'project_general', name: 'A' }]);
  assert.deepEqual(boardCommand(OWN, 'get'), ['boards.get', { board_id: 'b1' }]);
  assert.deepEqual(boardCommand(OWN, 'undo'), ['boards.undo', { board_id: 'b1' }]);
  const where = { team_id: 't1', project_id: 'tp1' };
  assert.deepEqual(boardCommand(TEAM, 'list'), ['team.boards.list', where]);
  assert.deepEqual(boardCommand(TEAM, 'create', { name: 'A' }), ['team.board.create', { ...where, name: 'A' }]);
  assert.deepEqual(boardCommand(TEAM, 'decide', { accept: false }), ['team.board.decide', { ...where, board_id: 'b1', accept: false }]);
});

test('the list: names stay text, the project is chosen in a sheet, General first', async (t) => {
  const page = rig(t, createBoardsView, {
    params: { name: 'Boards' },
    answers: {
      'boards.list': () => ({ boards: [{ board_id: 'b1', name: HOSTILE, updated_at: '2026-03-04T10:00:00Z' }] }),
      'projects.list': () => ({ projects: [{ project_id: 'p1', name: 'Garden', general: false }, { project_id: 'project_general', name: 'General', general: true }] }),
    },
  });
  await settle();
  assert.deepEqual(page.headers[0], { title: 'Boards' });
  assert.deepEqual(page.sent('boards.list'), [{ project_id: 'project_general' }]);
  assert.match(page.key('project').textContent, /Project.*No project/);
  assert.equal(page.key('board:b1').querySelector('.rp-set__t').textContent, HOSTILE);
  assert.notEqual(page.key('board:b1').querySelector('.rp-set__v').textContent, '');
  assert.equal(page.q('img'), null);

  await page.tap('project');
  assert.deepEqual([...page.sheet().querySelectorAll('.rp-opt')].map((row) => [row.textContent, row.getAttribute('aria-pressed')]),
    [['No project', 'true'], ['Garden', 'false']]);
  await page.tap('project:p1');
  assert.deepEqual(page.went, [['boards', { name: 'Boards', project_id: 'p1', project_name: 'Garden' }]]);

  await page.tap('board:b1');
  assert.deepEqual(page.went.at(-1), ['board', {
    project_id: 'project_general', project_name: '', board_id: 'b1', name: HOSTILE, backTo: { route: 'boards', params: { name: 'Boards' } },
  }]);
});

test('a new board: a name of at most 120, a refusal keeps it, a double tap sends once, then it opens', async (t) => {
  const waiting = gate();
  let reply = refuse('invalid_request', 'board_limit');
  const page = rig(t, createBoardsView, {
    params: {},
    answers: { 'boards.list': () => ({ boards: [] }), 'boards.create': (given) => reply(given) },
  });
  await settle();
  assert.match(page.text(), /No boards yet\./);
  await page.tap('new-board');
  assert.equal(page.key('save').disabled, true);
  const input = page.type('  Spring ');
  assert.equal(input.getAttribute('maxlength'), '120');
  await page.tap('save');
  assert.equal(page.status(), 'This board cannot hold more.');
  assert.equal(input.value, '  Spring ');

  reply = () => waiting.promise;
  page.key('save').click();
  page.key('save').click();
  await settle();
  assert.equal(page.sent('boards.create').length, 2);
  assert.deepEqual(page.sent('boards.create')[1], { project_id: 'project_general', name: 'Spring' });
  waiting.resolve({ board: { board_id: 'b7', name: 'Spring', updated_at: '' } });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(page.went[0][0], 'board');
  assert.equal(page.went[0][1].board_id, 'b7');
});

test('a team project’s list says whose it is, and a reader’s New board is greyed with the reason', async (t) => {
  const page = rig(t, createBoardsView, {
    params: { team_id: 't1', project_id: 'tp1', name: 'Harvest', can_write: false },
    answers: { 'team.boards.list': () => ({ boards: [{ board_id: 'b1', name: 'Plan', updated_at: '' }] }) },
  });
  await settle();
  assert.deepEqual(page.headers[0], { title: 'Harvest', sub: 'Boards' });
  assert.deepEqual(page.sent('team.boards.list'), [{ team_id: 't1', project_id: 'tp1' }]);
  assert.equal(page.key('project'), undefined);
  assert.equal(page.key('new-board').disabled, true);
  assert.match(page.key('new-board').textContent, /You can read here, not write\./);
  await page.tap('new-board');
  assert.equal(page.sheet(), null);
});

test('the drawn board: cards as text, lines with their ends and labels, groups behind, and nothing sent', async (t) => {
  const page = await openBoard(t);
  assert.equal(page.headers.at(-1).title, 'Plan');
  assert.deepEqual(page.calls, [['boards.get', { board_id: 'b1' }]]);
  assert.equal(page.all('.rp-bcard').length, 7);
  assert.equal(page.key('card:n1').querySelector('.rp-bcard__full').textContent, `${HOSTILE}\nsecond line`);
  assert.equal(page.key('card:n1').getAttribute('data-tone'), 'amber');
  assert.equal(page.key('card:n1').getAttribute('aria-label'), HOSTILE);
  assert.equal(page.q('img'), null);
  assert.equal(page.key('card:n1').style.transform, 'translate(0px, 0px)');
  assert.equal(page.key('card:f1').style.getPropertyValue('inline-size'), '200px');
  assert.equal(page.q('.rp-bgroup').textContent, 'Later');
  assert.equal(page.all('.rp-bconns .rp-bconns__line').length, 2);
  assert.equal(page.all('.rp-bconns .rp-bconns__line[data-dashed]').length, 1);
  assert.equal(page.all('.rp-bconns .rp-bconns__end').length, 3, 'one end, then both ends');
  assert.equal(page.q('.rp-bconns text').textContent, HOSTILE);
  assert.match(page.q('.rp-board__plane').style.transform, /^translate\(.+px, .+px\) scale\(0\.\d+\)$/, 'it starts fitted');
});

test('the list holds the same cards in reading order, under their groups', async (t) => {
  const page = await openBoard(t);
  const list = page.all('[role="radio"]').find((node) => node.textContent === 'List');
  list.click();
  await settle();
  assert.equal(page.q('.rp-board__plane'), null);
  assert.deepEqual(page.all('.rp-set__t').map((node) => node.textContent), [
    HOSTILE, 'plan.md', 'A sketch', 'Site', 'Beds', 'A chat you can open on your PC.', 'Flow',
  ]);
  assert.deepEqual(page.all('.rp-subhead').map((node) => node.textContent), ['Later']);
  await page.tap('card:n1');
  assert.match(page.sheet().textContent, /Leads to plan\.md: <img/);
  assert.match(page.sheet().textContent, /Linked both ways with A sketch/);
});

test('a board only the PC can read says so, with no foot', async (t) => {
  const page = await openBoard(t, { get: () => ({ board: null, read_only: true, can_undo: false, proposals: [] }) });
  assert.match(page.text(), /This board can only be read on your PC\./);
  assert.equal(page.q('.rp-foot'), null);
});

test('Add a note sends the words once, takes the answered board without reading again, and keeps them on a refusal', async (t) => {
  let reply = refuse('invalid_request', 'board_limit');
  const page = await openBoard(t, { answers: { 'boards.change': (given) => reply(given) } });
  await page.tap('add-note');
  assert.equal(page.key('save').disabled, true);
  const input = page.type('Water them');
  assert.equal(input.getAttribute('maxlength'), '4000');
  await page.tap('save');
  assert.equal(page.status(), 'This board cannot hold more.');
  assert.equal(input.value, 'Water them');

  const waiting = gate();
  reply = () => waiting.promise;
  page.key('save').click();
  page.key('save').click();
  await settle();
  assert.equal(page.sent('boards.change').length, 2);
  assert.deepEqual(page.sent('boards.change')[1], { board_id: 'b1', action: 'add_note', text: 'Water them' });
  waiting.resolve(answer({ board: board({ rev: 2, cards: [at('n2', 'note', 0, 0, { text: 'Water them' })] }) }));
  await settle();
  assert.equal(page.sheet(), null);
  assert.deepEqual(page.all('.rp-bcard').map((node) => node.getAttribute('data-key')), ['card:n2']);
  assert.equal(page.sent('boards.get').length, 1);
});

test('a note that changed on the PC: said so, read again, the typed words kept, then saved on the new revision', async (t) => {
  let rev = 5;
  let reply = () => { rev = 6; throw refusal('stale_approval', 'card_changed'); };
  const get = () => answer({ board: board({ cards: [at('n1', 'note', 0, 0, { text: rev === 5 ? 'Old' : 'Newer', content_rev: rev })] }) });
  const page = await openBoard(t, { get, answers: { 'boards.change': () => reply() } });
  await page.tap('card:n1');
  assert.equal(page.key('save').disabled, true, 'nothing has changed yet');
  const input = page.type('Mine');
  await page.tap('save');
  assert.equal(page.status(), 'It changed since you opened it. Look again and try once more.');
  assert.equal(page.sent('boards.get').length, 2);
  assert.equal(input.value, 'Mine');
  assert.match(page.sheet().textContent, /On your PC it now saysNewer/);
  reply = () => get();
  await page.tap('save');
  assert.deepEqual(page.sent('boards.change'), [5, 6].map((content_rev) => ({
    board_id: 'b1', action: 'edit_note', card_id: 'n1', content_rev, text: 'Mine',
  })));
  assert.equal(page.sheet(), null);
});

test('a note is saved on the text the sheet has shown, not on what a move read meanwhile', async (t) => {
  let rev = 5;
  const get = () => answer({ board: board({ rev, cards: [at('n1', 'note', 0, 0, { text: rev === 5 ? 'Old' : 'Newer', content_rev: rev })] }) });
  const page = await openBoard(t, { get, answers: { 'boards.change': () => { rev = 6; return get(); } } });
  await page.tap('card:n1');
  page.type('Mine');
  await page.tap('move-up');
  await page.fire(600);
  await page.tap('save');
  assert.deepEqual(page.sent('boards.change').map((given) => given.content_rev), [undefined, 5]);
});

test('the arrows move a card 40 a tap and send once, after the last tap has rested', async (t) => {
  const page = await openBoard(t, { answers: { 'boards.change': () => answer() } });
  await page.tap('card:f1');
  await page.tap('move-right');
  await page.tap('move-right');
  await page.tap('move-down');
  assert.deepEqual(page.sent('boards.change'), []);
  assert.equal([...page.timers.values()].filter((timer) => timer.ms === 600).length, 1);
  await page.fire(600);
  assert.deepEqual(page.sent('boards.change'), [{ board_id: 'b1', action: 'move', card_id: 'f1', geo_rev: 2, x: 480, y: 40 }]);
  await page.tap('move-up');
  await page.tap('move-down');
  await page.tap('move-left');
  await page.tap('move-right');
  await page.fire(600);
  assert.equal(page.sent('boards.change').length, 1, 'back where it was: nothing to send');
  await page.tap('move-up');
  page.q('[data-action="sheet-close"]').click();
  await page.fire(600);
  assert.equal(page.sent('boards.change').length, 1, 'a closed card moves nothing (JB-524)');
});

test('Remove is asked once; Keep it sends nothing', async (t) => {
  const page = await openBoard(t, { answers: { 'boards.change': () => answer({ board: board({ rev: 2, cards: [] }) }) } });
  await page.tap('card:d1');
  assert.match(page.sheet().textContent, /Open it on your PC to see the drawing\./);
  await page.tap('remove');
  await page.tap('keep-card');
  assert.deepEqual(page.sent('boards.change'), []);
  await page.tap('remove');
  const yes = page.key('confirm-remove');
  yes.click();
  yes.click();
  await settle();
  assert.deepEqual(page.sent('boards.change'), [{ board_id: 'b1', action: 'remove', card_id: 'd1', content_rev: 5 }]);
  assert.equal(page.sheet(), null);
});

test('file, link and chat cards open only by their own button', async (t) => {
  const page = await openBoard(t);
  const close = async () => { page.q('[data-action="sheet-close"]').click(); await settle(); };
  await page.tap('card:f1');
  assert.equal(page.sheet().querySelector('.rp-path').textContent, 'docs/plan.md');
  await page.tap('open-card');
  assert.deepEqual(page.went.at(-1), ['file', {
    project_id: 'project_general', path: 'docs/plan.md', name: undefined, backTo: { route: 'board', params: OWN },
  }]);
  await close();
  await page.tap('card:l1');
  assert.deepEqual(page.opened, []);
  assert.equal(page.sheet().querySelector('a'), null);
  await page.tap('open-card');
  assert.deepEqual(page.opened, [['https://example.test/a', '_blank', 'noopener,noreferrer']]);
  await close();
  await page.tap('card:c1');
  assert.match(page.sheet().textContent, /What to sow/);
  await page.tap('open-card');
  assert.deepEqual(page.went.at(-1), ['chat', { session_id: 's9', backTo: { route: 'board', params: OWN } }]);
  await close();
  await page.tap('card:c2');
  assert.match(page.sheet().textContent, /A chat you can open on your PC\./);
  assert.equal(page.key('open-card'), undefined);
});

test('a link that is not a web address is never opened', async (t) => {
  const bad = at('l1', 'link', 0, 0, { title: 'No', url: 'javascript:alert(1)' });
  const page = await openBoard(t, { get: () => answer({ board: board({ cards: [bad], connectors: [] }) }) });
  await page.tap('card:l1');
  assert.equal(page.key('open-card').disabled, true);
  await page.tap('open-card');
  assert.deepEqual(page.opened, []);
});

test('on a team board a file has no Open and a chat opens its team room', async (t) => {
  const page = await openBoard(t, { params: TEAM });
  await page.tap('card:f1');
  assert.equal(page.key('open-card'), undefined);
  page.q('[data-action="sheet-close"]').click();
  await page.tap('card:c1');
  await page.tap('open-card');
  assert.deepEqual(page.went.at(-1), ['team-room', {
    team_id: 't1', can_write: true, kind: 'project', project_id: 'tp1', session_id: 's9', name: 'Beds', backTo: { route: 'board', params: TEAM },
  }]);
});

test('a picture is read only when its card is opened, and freed when the sheet closes', async (t) => {
  const asked = [];
  const page = await openBoard(t, {
    answers: { 'boards.picture': () => ({ asset_id: 'asset1' }) },
    asset: async (id) => { asked.push(id); return {}; },
  });
  assert.deepEqual(page.sent('boards.picture'), []);
  await page.tap('card:i1');
  assert.deepEqual(page.sent('boards.picture'), [{ board_id: 'b1', picture: HASH }]);
  assert.deepEqual(asked, ['asset1']);
  assert.equal(page.sheet().querySelector('img').getAttribute('alt'), 'A sketch');
  page.q('[data-action="sheet-close"]').click();
  await settle();
  assert.deepEqual(page.urls.revoked, ['blob:test/1']);
});

const PROPOSED = [{
  proposal_id: 'p1',
  changes: [
    { n: 1, adds: true, type: 'note', summary: { text: HOSTILE } },
    { n: 2, adds: false, type: 'edit', summary: { before: 'Old words', after: 'New words' } },
    { n: 3, adds: true, type: 'connect', summary: { from: 'Seeds', to: 'Beds', label: 'then' } },
  ],
}];
const UNNAMED = [{
  proposal_id: 'p3',
  changes: [
    { n: 1, adds: false, type: 'remove', summary: {} },
    { n: 2, adds: true, type: 'connect', summary: { from: 'Seeds' } },
  ],
}];

test('what Jenny proposes is shown in words and put on the board only by a tap', async (t) => {
  let left = PROPOSED[0].changes;
  const get = () => answer({ proposals: left.length ? [{ proposal_id: 'p1', changes: left }] : [] });
  const decide = (given) => {
    left = given.n === undefined ? left.filter((change) => given.accept && !change.adds) : left.filter((change) => change.n !== given.n);
    return get();
  };
  const page = await openBoard(t, { get, answers: { 'boards.decide': decide } });
  assert.deepEqual(page.sent('boards.decide'), []);
  assert.match(page.key('proposals').textContent, /Jenny proposes changes.*3/);
  await page.tap('proposals');
  const words = page.sheet().textContent;
  assert.match(words, /Add a note.*<img src=x/);
  assert.match(words, /Change a text.*Before.*Old words.*After.*New words/);
  assert.match(words, /Connect Seeds to Beds.*then/);
  assert.equal(page.q('img'), null);
  assert.deepEqual(page.sent('boards.decide'), []);

  const accept = page.key('accept:p1:2');
  accept.click();
  accept.click();
  await settle();
  assert.deepEqual(page.sent('boards.decide'), [{ board_id: 'b1', proposal_id: 'p1', accept: true, n: 2 }]);
  assert.equal(page.key('accept:p1:2'), undefined);
  await page.tap('decline:p1:3');
  await page.tap('accept-all:p1');
  assert.deepEqual(page.sent('boards.decide').slice(1), [
    { board_id: 'b1', proposal_id: 'p1', accept: false, n: 3 }, { board_id: 'b1', proposal_id: 'p1', accept: true },
  ]);
  assert.equal(page.sheet(), null, 'nothing is left to decide');
  assert.equal(page.key('proposals'), undefined);
  assert.equal(page.sent('boards.get').length, 1);
});

test('Accept everything is offered only where something is added, and a refusal stays in the sheet', async (t) => {
  const only = [{ proposal_id: 'p2', changes: [{ n: 1, adds: false, type: 'remove', summary: { label: 'Seeds' } }] }];
  const page = await openBoard(t, {
    get: () => answer({ proposals: only }),
    answers: { 'boards.decide': refuse('invalid_request', 'board_proposal_additions_first') },
  });
  await page.tap('proposals');
  assert.match(page.sheet().textContent, /Remove Seeds/);
  assert.equal(page.key('accept-all:p2'), undefined);
  await page.tap('decline-all:p2');
  assert.deepEqual(page.sent('boards.decide'), [{ board_id: 'b1', proposal_id: 'p2', accept: false }]);
  assert.equal(page.status(), 'Accept what it adds first.');
});

test('the more button: undo, rename, delete asked once, and the line that puts it back', async (t) => {
  const page = await openBoard(t, {
    get: (_given, nth) => answer({ can_undo: nth === 1 }),
    answers: {
      'boards.undo': () => answer({ can_undo: false }),
      'boards.rename': () => ({ board: {} }),
      'boards.delete': () => ({ restorable_until: '2026-03-05T10:00:00Z' }),
      'boards.restore': () => ({ restored: true }),
    },
  });
  await page.openMore();
  await page.tap('undo');
  assert.deepEqual(page.sent('boards.undo'), [{ board_id: 'b1' }]);
  assert.equal(page.sheet(), null);
  await page.openMore();
  assert.equal(page.key('undo').disabled, true);
  assert.match(page.key('undo').textContent, /There is nothing to undo\./);
  await page.tap('rename');
  page.type('Autumn');
  await page.tap('save');
  assert.deepEqual(page.sent('boards.rename'), [{ board_id: 'b1', name: 'Autumn' }]);
  assert.equal(page.sent('boards.get').length, 2);

  await page.openMore();
  await page.tap('delete');
  await page.tap('keep-board');
  assert.deepEqual(page.sent('boards.delete'), []);
  await page.openMore();
  await page.tap('delete');
  await page.tap('confirm-delete');
  assert.deepEqual(page.sent('boards.delete'), [{ board_id: 'b1' }]);
  assert.deepEqual(page.went, [['boards', { project_id: 'project_general' }]]);
  assert.match(page.toast(), /Board deleted\./);
  page.press('Undo').click();
  await settle();
  assert.deepEqual(page.sent('boards.restore'), [{ board_id: 'b1' }]);
  assert.equal(page.went.length, 2, 'the list is read again');
});

test('a reader sees every control greyed with the reason once, and none sends', async (t) => {
  const page = await openBoard(t, { params: { ...TEAM, can_write: false }, get: () => answer({ can_undo: false, proposals: PROPOSED }) });
  const reason = 'You can read here, not write.';
  const once = () => assert.equal(page.sheet().textContent.split(reason).length, 2);
  assert.equal(page.key('add-note').disabled, true);
  assert.equal(page.q('.rp-foot .rp-note').textContent, reason);
  await page.tap('card:n1');
  assert.deepEqual(['save', 'move-up', 'move-left', 'remove'].map((name) => page.key(name).disabled), [true, true, true, true]);
  assert.equal(page.sheet().querySelector('.inv-text-field-control').readOnly, true);
  once();
  page.q('[data-action="sheet-close"]').click();
  await page.tap('proposals');
  assert.equal(page.key('accept:p1:1'), undefined, 'what a proposal adds is taken together');
  assert.deepEqual(['accept:p1:2', 'decline:p1:1', 'accept-all:p1', 'decline-all:p1'].map((name) => page.key(name).disabled), [true, true, true, true]);
  once();
  page.q('[data-action="sheet-close"]').click();
  await page.openMore();
  assert.equal(page.key('undo'), undefined, 'a team board has no undo');
  assert.deepEqual(['rename', 'delete'].map((name) => page.key(name).disabled), [true, true]);
  once();
  assert.deepEqual(page.calls.map((call) => call[0]), ['team.board.get']);
});

test('a card a proposal may not name is a card', async (t) => {
  const page = await openBoard(t, { get: () => answer({ proposals: UNNAMED }) });
  await page.tap('proposals');
  assert.match(page.sheet().textContent, /Remove a card.*Connect Seeds to a card/);
});

test('a finger that travels moves the board and opens nothing; one that rests opens the card', async (t) => {
  const page = await openBoard(t);
  const plane = page.q('.rp-board__plane');
  const pointer = (type, id, clientX, clientY) => {
    const event = new page.dom.window.MouseEvent(type, { bubbles: true, clientX, clientY });
    Object.defineProperty(event, 'pointerId', { value: id });
    page.key('card:n1').dispatchEvent(event);
  };
  const click = () => page.key('card:n1').dispatchEvent(new page.dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  const place = () => plane.style.transform.match(/-?[\d.]+/g).map(Number);
  const [x, y, scale] = place();

  pointer('pointerdown', 1, 100, 100);
  pointer('pointermove', 1, 130, 110);
  pointer('pointerup', 1, 130, 110);
  click();
  await settle();
  assert.equal(page.sheet(), null);
  assert.deepEqual(place(), [x + 30, y + 10, scale]);

  pointer('pointerdown', 1, 100, 100);
  pointer('pointerdown', 2, 200, 100);
  pointer('pointermove', 2, 300, 100);
  pointer('pointerup', 1, 100, 100);
  pointer('pointerup', 2, 300, 100);
  await settle();
  assert.ok(Math.abs(place()[2] - scale * 2) < 1e-6, 'twice as far apart is twice as large');

  page.key('zoom-out').click();
  await settle();
  assert.ok(place()[2] < scale * 2);
  page.key('zoom-fit').click();
  await settle();
  assert.deepEqual(place(), [x, y, scale]);

  pointer('pointerdown', 3, 100, 100);
  pointer('pointermove', 3, 104, 103);
  pointer('pointerup', 3, 104, 103);
  click();
  await settle();
  assert.equal(page.sheet().querySelector('h2').textContent, 'Note');
});

test('a board that did not change its revision is not built again', async (t) => {
  const page = await openBoard(t, { get: () => answer({ proposals: PROPOSED }), answers: { 'boards.decide': () => answer() } });
  const plane = page.q('.rp-board__plane');
  await page.tap('proposals');
  await page.tap('decline-all:p1');
  assert.equal(page.key('proposals'), undefined);
  assert.equal(page.q('.rp-board__plane'), plane);
});
