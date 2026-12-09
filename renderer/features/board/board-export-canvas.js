/* renderer/features/board/board-export-canvas.js - a board as a JSON Canvas 1.0 file (UMD, global
 * rendererBoardExportCanvas; row 189). Split from board-export.js, which is at its size limit and hands in the two things
 * it already owns: `titleOf(card)` (a card's one-line name, translated words included) and `groupsOf(board)` (the groups
 * in reading order). Pure: a board document in, text out, no DOM. Obsidian and other canvas tools open the file, and
 * services/boards/board-canvas-format.js reads it back.
 *
 * Groups come first (a canvas stacks nodes in file order), then the cards from the lowest up. A note, a link and a file
 * keep their kind; a picture, a chat and a drawing become text, as a .canvas file holds no pictures. Ids are the items'
 * own, so the same board gives the same file. A link's title and a connector's dashed style have no field in the format. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererBoardExportCanvas = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const COLOURS = Object.freeze({ red: '1', amber: '2', green: '4', blue: '5' }); // the spec's presets: red, orange, green, cyan
  const WEB_RE = /^https?:\/\/[^\s/?#]+\S*$/i;
  const hasOwn = Object.prototype.hasOwnProperty;
  const num = (v, fallback) => (typeof v === 'number' && isFinite(v) ? v : fallback);
  const str = (v) => (typeof v === 'string' ? v : '');
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const values = (map) => (map && typeof map === 'object' ? Object.keys(map).map((key) => map[key]) : []);
  const colourOf = (tone) => (typeof tone === 'string' && hasOwn.call(COLOURS, tone) ? { color: COLOURS[tone] } : {});

  function boardToCanvas(board, { titleOf, groupsOf }) {
    const node = (item, type, fields, tone) => Object.assign({ id: item.id, type, x: Math.round(num(item.x, 0)), y: Math.round(num(item.y, 0)),
      width: Math.max(8, Math.round(num(item.w, 200))), height: Math.max(8, Math.round(num(item.h, 100))) }, fields, colourOf(tone));
    const nodes = groupsOf(board).map((group) => node(group, 'group', { label: str(group.title) }, group.tone));
    values(board.cards).sort((a, b) => num(a.z, 0) - num(b.z, 0) || byId(a, b)).forEach((card) => {
      const d = card.data || {};
      if (card.kind === 'note') nodes.push(node(card, 'text', { text: str(d.text) }, d.tone));
      else if (card.kind === 'link' && WEB_RE.test(str(d.url))) nodes.push(node(card, 'link', { url: d.url }));
      else if (card.kind === 'file') nodes.push(node(card, 'file', { file: str(d.path) }));
      else nodes.push(node(card, 'text', { text: [titleOf(card), card.kind === 'chat' ? str(d.excerpt) : ''].filter(Boolean).join('\n\n') }));
    });
    const cards = board.cards || {};
    const edges = values(board.connectors).sort(byId).filter((con) => cards[con.from] && cards[con.to] && con.from !== con.to)
      .map((con) => Object.assign({ id: con.id, fromNode: con.from, toNode: con.to }, con.ends === 'both' ? { fromEnd: 'arrow' } : {},
        { toEnd: con.ends === 'none' ? 'none' : 'arrow' }, colourOf(con.tone), str(con.label) ? { label: con.label } : {}));
    return JSON.stringify({ nodes, edges }, null, '\t');
  }

  return { boardToCanvas };
});
