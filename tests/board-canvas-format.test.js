'use strict';

// new-test-file: a new surface (row 189): a JSON Canvas 1.0 file read as a project board
// (services/boards/board-canvas-format.js), with the file the Board page's export writes read back, and hostile files.

const test = require('node:test');
const assert = require('node:assert/strict');

const model = require('../services/boards/board-model');
const { CUT_MARK, fromCanvas } = require('../services/boards/board-canvas-format');
const { boardToCanvas } = require('../renderer/features/board/board-export');

const NOW = '2026-12-07T10:00:00.000Z';
const PROJECT = 'project_alpha';
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function read(value, extra = {}) {
  let seq = 5000;
  return fromCanvas(typeof value === 'string' ? value : JSON.stringify(value),
    { makeId: () => uid(++seq), now: NOW, projectId: PROJECT, newBoardId: `board_${uid(1)}`, name: 'Plan', ...extra });
}
const node = (id, type, fields = {}) => ({ id, type, x: 0, y: 0, width: 200, height: 100, ...fields });
const cardsOf = (board) => Object.values(board.cards).sort((a, b) => a.z - b.z);

test('a board exported as JSON Canvas reads back with its notes, links, files, groups, tones and arrows', () => {
  const made = model.createBoard({ id: `board_${uid(2)}`, project_id: PROJECT, name: 'Source', now: NOW }).board;
  const ops = [
    { op: 'group.add', group: { id: uid(10), title: 'Ideas', x: 0, y: 400, w: 600, h: 300, tone: 'green' } },
    { op: 'card.add', card: { id: uid(11), kind: 'note', data: { text: 'First\nline two', tone: 'amber' }, x: 20, y: 0, w: 220, h: 120 } },
    { op: 'card.add', card: { id: uid(12), kind: 'link', data: { url: 'https://example.com/a?b=1', title: 'Example' }, x: 300, y: 0, w: 360, h: 220 } },
    { op: 'card.add', card: { id: uid(13), kind: 'file', data: { path: 'src/app.js', title: 'app.js' }, x: 20, y: 460, w: 200, h: 80, group_id: uid(10) } },
    { op: 'card.add', card: { id: uid(14), kind: 'chat', data: { session_id: 'sess_1', message_id: null, title: 'A chat', excerpt: 'what was said' }, x: 300, y: 460, w: 200, h: 80, group_id: uid(10) } },
    { op: 'card.add', card: { id: uid(15), kind: 'image', data: { asset: 'a'.repeat(64), width: 4, height: 4, alt: 'Logo' }, x: 1000, y: 0 } },
    { op: 'connector.add', connector: { id: uid(20), from: uid(11), to: uid(12), label: 'see', tone: 'red' } },
    { op: 'connector.add', connector: { id: uid(21), from: uid(13), to: uid(14), label: '', ends: 'both' } },
    { op: 'connector.add', connector: { id: uid(22), from: uid(12), to: uid(15), label: '', ends: 'none' } },
  ];
  const board = model.applyBatch(made, { batch_id: 'seed', board_id: made.id, actor: 'owner', ops }, { now: NOW, authority: true }).board;
  const text = boardToCanvas(board);
  assert.equal(boardToCanvas(model.normalizeBoard(JSON.parse(JSON.stringify(board))).board), text, 'the same board gives the same file');
  const file = JSON.parse(text);
  assert.deepEqual(Object.keys(file), ['nodes', 'edges']);
  assert.deepEqual(file.nodes.map((n) => n.type), ['group', 'text', 'link', 'file', 'text', 'text'], 'the group lies under the cards');
  assert.deepEqual(file.nodes[0], { id: uid(10), type: 'group', x: 0, y: 400, width: 600, height: 300, label: 'Ideas', color: '4' });
  assert.deepEqual(file.nodes[1], { id: uid(11), type: 'text', x: 20, y: 0, width: 220, height: 120, text: 'First\nline two', color: '2' });
  assert.equal(file.nodes[4].text, 'A chat\n\nwhat was said');
  assert.equal(file.nodes[5].text, 'Picture: Logo', 'a .canvas file holds no pictures');
  assert.deepEqual(file.edges, [
    { id: uid(20), fromNode: uid(11), toNode: uid(12), toEnd: 'arrow', color: '1', label: 'see' },
    { id: uid(21), fromNode: uid(13), toNode: uid(14), fromEnd: 'arrow', toEnd: 'arrow' },
    { id: uid(22), fromNode: uid(12), toNode: uid(15), toEnd: 'none' },
  ]);

  const checked = [];
  const back = read(text, { checkFile: (p) => { checked.push(p); return { ok: true, relativePath: p }; } });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual(back.changes, { cut: 0, converted: 0, dropped: 0 });
  assert.deepEqual(checked, ['src/app.js']);
  const cards = cardsOf(back.board);
  assert.deepEqual(cards.map((c) => [c.kind, c.x, c.y, c.w, c.h]), [['note', 20, 0, 220, 120], ['link', 300, 0, 360, 220], ['file', 20, 460, 200, 80],
    ['note', 300, 460, 200, 80], ['note', 1000, 0, cards[4].w, cards[4].h]]);
  assert.deepEqual(cards[0].data, { text: 'First\nline two', tone: 'amber' });
  assert.deepEqual(cards[1].data, { url: 'https://example.com/a?b=1', title: '' });
  assert.deepEqual(cards[2].data, { path: 'src/app.js', title: 'app.js' });
  const [group] = Object.values(back.board.groups);
  assert.deepEqual([group.title, group.tone, group.alias], ['Ideas', 'green', 'g1']);
  assert.deepEqual(cards.map((c) => c.group_id), [null, null, group.id, group.id, null], 'a card inside a group joins it');
  assert.deepEqual(cards.map((c) => c.alias), ['n2', 'l3', 'f4', 'n5', 'n6']);
  assert.equal(back.board.next_alias, 7);
  assert.ok(cards.every((c) => c.created_by === 'owner' && c.created_at === NOW && c.id !== uid(11)), 'new ids, the owner wrote them now');
  const ends = Object.values(back.board.connectors).map((c) => [cards.findIndex((x) => x.id === c.from), cards.findIndex((x) => x.id === c.to), c.ends, c.label, c.tone]);
  assert.deepEqual(ends, [[0, 1, 'end', 'see', 'red'], [2, 3, 'both', '', null], [1, 4, 'none', '', null]]);
  assert.deepEqual([back.board.name, back.board.project_id, back.board.rev], ['Plan', PROJECT, 0]);
});

test('the spec\'s defaults and the repairs: arrow ends, colours, unknown types, a bad address and a file that is not in the project', () => {
  const calls = [];
  const checkFile = (p) => {
    calls.push(p);
    if (p === 'boom.md') throw new Error('disk');
    return p === 'notes/a.md' ? { ok: true, relativePath: 'notes/a.md' } : { ok: false, reason: 'outside' };
  };
  const out = read({
    nodes: [
      node('a', 'text', { text: 'A', color: '1' }), node('b', 'text', { text: 'B', color: '3' }), node('c', 'text', { text: 'C', color: '6' }),
      node('d', 'text', { text: 'D', color: '#FF0000' }), node('e', 'text', { text: 'E', color: '5' }),
      node('f', 'file', { file: 'notes/a.md', subpath: '#heading' }), node('g', 'file', { file: 'C:\\Windows\\win.ini' }), node('h', 'file', { file: 'boom.md' }),
      node('i', 'link', { url: 'javascript:alert(1)' }), node('j', 'link', { url: 'https://ok.example/x' }),
      node('k', 'video', { text: 'kept text' }), node('l', 'embed'), node('m', 'group', { label: '' }), node('n', 'file'),
    ],
    edges: [
      { id: 'e1', fromNode: 'a', toNode: 'b' },
      { id: 'e2', fromNode: 'a', toNode: 'c', fromEnd: 'arrow', toEnd: 'none', label: 'two\nlines' },
      { id: 'e3', fromNode: 'a', toNode: 'd', fromEnd: 'arrow' },
      { id: 'e4', fromNode: 'a', toNode: 'e', toEnd: 'none', color: '4' },
    ],
    extra: { ignored: true },
  }, { checkFile });
  assert.equal(out.ok, true, JSON.stringify(out));
  const cards = cardsOf(out.board);
  assert.deepEqual(cards.slice(0, 5).map((c) => c.data.tone), ['red', 'amber', null, null, 'blue']);
  assert.deepEqual(cards.slice(5).map((c) => [c.kind, c.data.text === undefined ? c.data.path || c.data.url : c.data.text]), [
    ['file', 'notes/a.md'], ['note', 'C:\\Windows\\win.ini'], ['note', 'boom.md'], ['note', 'javascript:alert(1)'], ['link', 'https://ok.example/x'],
    ['note', 'kept text'], ['note', 'embed'], ['note', '']]);
  assert.deepEqual(calls, ['notes/a.md', 'C:\\Windows\\win.ini', 'boom.md'], 'a file node with no path is not checked');
  assert.equal(Object.values(out.board.groups)[0].title, 'Group');
  assert.deepEqual(out.changes, { cut: 0, converted: 6, dropped: 0 });
  const at = (id) => cards.findIndex((c) => c.id === id);
  assert.deepEqual(Object.values(out.board.connectors).map((c) => [at(c.from), at(c.to), c.ends, c.label, c.tone]), [
    [0, 1, 'end', '', null], [2, 0, 'end', 'two lines', null], [0, 3, 'both', '', null], [0, 4, 'none', '', 'green']],
  'an arrow at the start only turns the connector round');
  assert.equal(read({ nodes: [node('f', 'file', { file: 'notes/a.md' })] }).board.cards[uid(5001)].kind, 'note', 'no file check: a note');
});

test('a hostile file is repaired or refused, never thrown on: shapes, ids, numbers, control characters and the caps', () => {
  // Text that is not JSON, and JSON that holds neither `nodes` nor `edges` but other keys, is not a canvas (gate run
  // 2026-12-08: a garbage .canvas read "not a Jenny board", and {"hello":1} imported as an empty board).
  for (const [text, reason] of [['nope', 'canvas_format'], ['[]', 'canvas_format'], ['null', 'canvas_format'], ['"x"', 'canvas_format'],
    ['{"nodes":{}}', 'canvas_format'], ['{"edges":7}', 'canvas_format'], ['{"hello":1}', 'canvas_format']]) assert.deepEqual(read(text), { ok: false, reason });
  assert.deepEqual(fromCanvas(42), { ok: false, reason: 'canvas_format' });
  assert.deepEqual(fromCanvas('{}', {}), { ok: false, reason: 'invalid' }, 'no id maker');
  const empty = read('{}');
  assert.deepEqual([empty.ok, Object.keys(empty.board.cards).length, empty.board.next_alias], [true, 0, 1], 'an empty canvas is an empty board');
  assert.equal(read('{}', { name: ` a${String.fromCharCode(0x2028)}b\n ` }).board.name, 'a b');
  assert.equal(read('{}', { name: '\n' }).board.name, 'Canvas');

  const separators = String.fromCharCode(0x2028, 0x2029, 0x7f, 0x1b);
  const out = read(`{"__proto__":{"nodes":[1]},"nodes":[
    {"id":"a","type":"text","x":1.6,"y":-2.4,"width":1,"height":9e9,"text":"one\\r\\ntwo\\ttab${JSON.stringify(separators).slice(1, -1)}\\u0000end"},
    {"id":"a","type":"text","x":0,"y":0,"width":10,"height":10,"text":"same id"},
    {"id":"b","type":"text","x":"0","y":0,"width":10,"height":10},
    {"id":"c","type":"text","x":0,"y":0,"width":10},
    {"id":7,"type":"text","x":0,"y":0,"width":10,"height":10},
    {"id":"d","type":"text","x":-9e99,"y":9e99,"width":10,"height":10,"text":{"not":"text"},"color":{"toString":1}},
    {"id":"__proto__","type":"group","x":0,"y":0,"width":10,"height":10,"label":["x"]},
    null, 7, "node", [], {"id":"constructor","type":"toString","x":0,"y":0,"width":10,"height":10}
  ],"edges":[{"fromNode":"a","toNode":"a"},{"fromNode":"a","toNode":"missing"},{"fromNode":"__proto__","toNode":"a"},{"fromNode":"a"},null,
    {"fromNode":"a","toNode":"d","label":{"a":1},"fromEnd":7,"toEnd":["none"],"color":6}]}`);
  assert.equal(out.ok, true, JSON.stringify(out));
  const cards = cardsOf(out.board);
  assert.deepEqual(cards.map((c) => [c.x, c.y, c.w, c.h, c.data.text, c.data.tone]), [[2, -2, 8, 1e6, 'one\ntwo\ttabend', null],
    [-1e6, 1e6, 10, 10, '', null], [0, 0, 10, 10, 'toString', null]]);
  assert.equal(Object.values(out.board.groups)[0].title, 'Group');
  assert.deepEqual(Object.values(out.board.connectors).map((c) => [c.ends, c.label, c.tone]), [['end', '', null]]);
  assert.deepEqual(out.changes, { cut: 0, converted: 1, dropped: 13 });
  assert.equal({}.nodes, undefined, 'nothing reached Object.prototype');

  const long = `${'x'.repeat(3990)}\ud83d\ude00${'y'.repeat(50)}`;
  const cut = read({ nodes: [node('a', 'text', { text: long }), node('b', 'text', { text: 'x'.repeat(4000) }), node('c', 'group', { label: 'L'.repeat(300) })] });
  const [first, second] = cardsOf(cut.board);
  assert.equal(first.data.text.length <= 4000 && first.data.text.endsWith(CUT_MARK), true);
  assert.equal(/[\ud800-\udbff]$/.test(first.data.text.slice(0, -CUT_MARK.length)), false, 'no half of a pair is left at the cut');
  assert.equal(second.data.text.length, 4000, 'exactly the cap is not cut');
  assert.equal(Object.values(cut.board.groups)[0].title.length, 200);
  assert.deepEqual(cut.changes, { cut: 1, converted: 0, dropped: 0 });
  // Only the first 64 KiB of one text is cleaned: a huge text of control characters is cut, not scanned.
  const huge = read({ nodes: [node('a', 'text', { text: `ab${'\r'.repeat(200000)}tail` }), node('g', 'group', { label: `${'\n'.repeat(200000)}late` })] });
  assert.equal(cardsOf(huge.board)[0].data.text.endsWith(CUT_MARK) && !cardsOf(huge.board)[0].data.text.includes('tail'), true);
  assert.deepEqual([Object.values(huge.board.groups)[0].title, huge.changes.cut], ['Group', 1]);
  assert.deepEqual(read(`{"pad":"${'x'.repeat(8 * 1024 * 1024)}"}`), { ok: false, reason: 'too_large', limit: 'canvas_bytes' });
});

test('past 500 cards, 50 groups or 1,000 connectors the rest is left out and counted, and no file is checked for it', () => {
  let checks = 0;
  const nodes = [];
  for (let i = 0; i < 60; i += 1) nodes.push(node(`g${i}`, 'group', { x: i * 1000, label: `G${i}` }));
  for (let i = 0; i < 620; i += 1) nodes.push(node(`n${i}`, 'file', { file: `f${i}.md`, x: i * 10 }));
  const edges = [];
  for (let i = 0; i < 1100; i += 1) edges.push({ id: `e${i}`, fromNode: `n${i % 400}`, toNode: `n${(i % 400) + 1 + Math.floor(i / 400)}` });
  const out = read({ nodes, edges }, { checkFile: () => { checks += 1; return { ok: false, reason: 'not_found' }; } });
  assert.equal(out.ok, true, JSON.stringify(out).slice(0, 300));
  assert.deepEqual([Object.keys(out.board.cards).length, Object.keys(out.board.groups).length, Object.keys(out.board.connectors).length],
    [model.LIMITS.cards, model.LIMITS.groups, model.LIMITS.connectors]);
  assert.equal(checks, model.LIMITS.cards);
  assert.deepEqual(out.changes, { cut: 0, converted: 500, dropped: 10 + 120 + 100 });

  const heavy = read({ nodes: Array.from({ length: 500 }, (_, i) => node(`n${i}`, 'text', { text: 'é'.repeat(4000) })),
    edges: [{ id: 'e', fromNode: 'n0', toNode: 'n1' }, { id: 'f', fromNode: 'n0', toNode: 'n499' }] });
  assert.equal(heavy.ok, true, 'cards past the 2 MiB document cap are left out, so the board model takes the rest');
  const kept = Object.keys(heavy.board.cards).length;
  assert.ok(kept > 200 && kept < 300, `about 250 notes of 8,000 bytes fit (${kept})`);
  assert.ok(model.boardBytes(heavy.board) <= model.LIMITS.document_bytes);
  assert.deepEqual([heavy.changes.dropped, Object.keys(heavy.board.connectors).length], [500 - kept + 1, 1]);
  // Once the size cap refuses cards, the nodes after the 500th are not read at all: no file is checked for them, and
  // a card that was left out is not also counted as cut or turned into a note.
  let late = 0;
  const flood = read({ nodes: Array.from({ length: 300 }, (_, i) => node(`n${i}`, 'text', { text: 'é'.repeat(5000) }))
    .concat(Array.from({ length: 5000 }, (_, i) => node(`f${i}`, 'file', { file: `${'p'.repeat(900)}${i}.md` }))) },
  { checkFile: () => { late += 1; return { ok: false, reason: 'not_found' }; } });
  const held = Object.values(flood.board.cards);
  assert.equal(late, 200, 'at most 500 nodes are read as cards');
  assert.deepEqual([flood.changes.cut, flood.changes.converted, flood.changes.dropped],
    [held.filter((c) => c.data.text.endsWith(CUT_MARK)).length, held.filter((c) => c.data.text.startsWith('p')).length, 5300 - held.length]);
});
