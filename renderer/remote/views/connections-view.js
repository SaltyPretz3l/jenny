'use strict';

// Connections from a phone with Full control (row 277, G16): the outside tools Jenny may use, each with its state.
const { el } = require('../remote-dom');
const { card, cardRow, glyph } = require('../remote-places');
const { createRunScreen, grey } = require('./run-parts');
const {
  openConnection, openAddConnection, connectionWords, readOnlyText,
} = require('./connection-sheet');

// What one open screen keeps between reads: the open sheet that follows them.
const pages = new WeakMap();

function stateText(row, jt) {
  if (row.state === 'failed' || row.state === 'cooldown') return jt('remote.pwa.connections.notWorking', 'Not working');
  if (!row.approved) return jt('remote.pwa.connections.notApproved', 'Not approved yet');
  return row.on ? jt('remote.pwa.full.on', 'On') : jt('remote.pwa.full.off', 'Off');
}

function draw(doc, data, screen) {
  const { jt } = screen;
  if (!pages.has(screen)) pages.set(screen, { follow: null });
  const page = pages.get(screen);
  const rows = data.connections.map((row) => {
    // The built-in one cannot be tested, switched or removed: it is its state and no more.
    if (row.builtin) {
      return el(doc, 'div', { className: 'rp-set' }, [
        glyph(doc, 'plug'),
        el(doc, 'span', { className: 'rp-set__t', text: row.name }),
        el(doc, 'span', { className: 'rp-set__v', text: stateText(row, jt) }),
      ]);
    }
    const node = cardRow(doc, { iconName: 'plug', label: row.name, value: stateText(row, jt), data: { key: `conn:${row.name}` } });
    node.addEventListener('click', () => openConnection(doc, screen, page, row.name));
    return node;
  });
  const add = cardRow(doc, { iconName: 'plus', label: jt('remote.pwa.connections.add', 'Add a connection'), data: { key: 'add-connection' } });
  add.addEventListener('click', () => openAddConnection(doc, screen, page));
  grey(add, data.read_only);
  page.follow?.(data);
  return [card(doc, [...rows, add]), data.read_only ? el(doc, 'p', { className: 'rp-hint', text: readOnlyText(jt) }) : null];
}

const createConnectionsView = createRunScreen({
  operation: 'connections.list',
  draw,
  busy: (data) => data.connections.some((row) => row.test?.state === 'running'),
  wordsOf: connectionWords,
});

module.exports = { createConnectionsView };
