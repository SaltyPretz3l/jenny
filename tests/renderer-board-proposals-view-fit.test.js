'use strict';

// new-test-file: renderer-board-proposals-view.test.js is at the 600-line ceiling. This is the view fitting itself to a
// proposal that arrives, so its cards are not under the toolbars.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const actionButton = require('../renderer/inventory/action-button');
const { createProposalsView } = require('../renderer/features/board/board-proposals-view');

const BOARD = 'board_00000000-0000-4000-8000-000000000001';
const flush = async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const rectOf = (left, top, width, height) => () => ({ left, top, width, height, right: left + width, bottom: top + height });

function harness(t, { place, view = { x: 0, y: 0, zoom: 1 } }) {
  const { window } = new JSDOM('<!doctype html><body><div class="centre"><div class="canvas"><div class="layer"></div></div></div><div id="host"></div><textarea id="typing"></textarea></body>');
  const doc = window.document;
  const canvas = doc.querySelector('.canvas');
  canvas.getBoundingClientRect = rectOf(0, 0, 800, 600);
  // The proposal bar floats under the toolbar: its bottom edge is what the cards must clear.
  window.HTMLElement.prototype.getBoundingClientRect = function rect() {
    return this.hasAttribute('data-board-proposal-bar') ? rectOf(200, 60, 400, 40)() : rectOf(0, 0, 0, 0)();
  };
  const listeners = new Set();
  const moves = [];
  const open = (id) => ({ id, open: true, state: 'pending', changes: [{ n: 1, type: 'note', class: 'addition', state: 'pending', summary: { text: 'A' } }],
    counts: { total: 1, pending: 1, additions: 1, edits: 0, removals: 0 }, preview: { cards: [{ n: 1, ...place }], groups: [], connectors: [] } });
  let proposals = [];
  const source = { listProposals: async () => ({ ok: true, proposals }), decideProposal: async () => ({ ok: true }),
    onChanged(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  let current = { ...view };
  const part = createProposalsView({ document: doc, windowRef: window, source, actionButton,
    editor: { getBoard: () => ({ id: BOARD }), onChange: () => () => {} },
    surface: { element: canvas, layer: doc.querySelector('.layer'), getView: () => ({ ...current }), setView(next) { current = { ...next }; moves.push(next); } },
    context: { getChangesHost: () => doc.getElementById('host') } });
  t.after(() => { part.dispose(); window.close(); });
  return {
    window, doc, canvas, moves,
    async arrive(id = 'p1') { await flush(); proposals = [open(id)]; listeners.forEach((fn) => fn({ boardId: BOARD, kind: 'proposals' })); await flush(); },
    onScreen() { const v = current; return { top: place.y * v.zoom + v.y, bottom: (place.y + place.h) * v.zoom + v.y, left: place.x * v.zoom + v.x, right: (place.x + place.w) * v.zoom + v.x }; },
  };
}

const HIDDEN = { x: 100, y: 0, w: 200, h: 100 }; // under the toolbar and the bar
const CLEAR = { x: 100, y: 200, w: 200, h: 100 };

test('a proposal whose cards sit under the toolbars is brought clear of them, once', async (t) => {
  const h = harness(t, { place: HIDDEN });
  await h.arrive();
  const seen = h.onScreen();
  assert.equal(h.moves.length, 1);
  assert.ok(seen.top >= 100, `top ${seen.top} clears the bar`);
  assert.ok(seen.bottom <= 600 && seen.left >= 0 && seen.right <= 800);
  await h.arrive('p1');
  assert.equal(h.moves.length, 1, 'the same proposal read again moves nothing');
});

test('a proposal already in view leaves the view alone', async (t) => {
  const h = harness(t, { place: CLEAR });
  await h.arrive();
  assert.equal(h.moves.length, 0);
});

test('a proposal too large for the room is scaled down to fit under the bar', async (t) => {
  const h = harness(t, { place: { x: 0, y: 0, w: 2000, h: 1500 } });
  await h.arrive();
  const seen = h.onScreen();
  assert.ok(seen.top >= 100 && seen.bottom <= 600 && seen.left >= 0 && seen.right <= 800, JSON.stringify(seen));
});

test('the view is not moved while the user holds the pointer down or is typing', async (t) => {
  const dragging = harness(t, { place: HIDDEN });
  dragging.doc.body.dispatchEvent(new dragging.window.Event('pointerdown', { bubbles: true }));
  await dragging.arrive();
  assert.equal(dragging.moves.length, 0);
  dragging.doc.body.dispatchEvent(new dragging.window.Event('pointerup', { bubbles: true }));
  await dragging.arrive('p2');
  assert.equal(dragging.moves.length, 1, 'the next proposal after the drag is brought into view');

  const typing = harness(t, { place: HIDDEN });
  const box = typing.doc.getElementById('typing');
  box.value = 'half a sentence';
  box.focus();
  await typing.arrive();
  assert.equal(typing.moves.length, 0);
});
