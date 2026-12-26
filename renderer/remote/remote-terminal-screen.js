'use strict';

// Draws an xterm buffer as rows of text (row 277): the library only interprets the output, since its own drawing writes
// style elements, which the page's policy refuses. Text only ever goes in through text nodes.
const { el, clear } = require('./remote-dom');

const CUBE = [0, 95, 135, 175, 215, 255];

// A colour beyond the 16 of the theme, from the 256 table or as the program gave it.
function fixedColor(value, palette) {
  if (!palette) return `rgb(${(value >> 16) & 255},${(value >> 8) & 255},${value & 255})`;
  if (value >= 232) {
    const grey = 8 + 10 * (value - 232);
    return `rgb(${grey},${grey},${grey})`;
  }
  const at = value - 16;
  return `rgb(${CUBE[Math.floor(at / 36)]},${CUBE[Math.floor(at / 6) % 6]},${CUBE[at % 6]})`;
}

// What one cell looks like: its classes and the colours that no class has.
function styleOf(cell) {
  const classes = [];
  const colors = [];
  if (cell.isBold()) classes.push('rp-tbold');
  if (cell.isDim()) classes.push('rp-tdim');
  if (cell.isItalic()) classes.push('rp-titalic');
  if (cell.isUnderline()) classes.push('rp-tunder');
  if (cell.isInverse()) classes.push('rp-tinv');
  for (const [at, set, value, palette] of [
    ['fg', cell.isFgPalette() || cell.isFgRGB(), cell.getFgColor(), cell.isFgPalette()],
    ['bg', cell.isBgPalette() || cell.isBgRGB(), cell.getBgColor(), cell.isBgPalette()],
  ]) {
    if (!set) continue;
    if (palette && value < 16) classes.push(`rp-t${at}${value}`);
    else colors.push([`--rp-t${at}`, fixedColor(value, palette)]);
    if (at === 'bg') classes.push(palette && value < 16 ? 'rp-ttint' : 'rp-tfull');
  }
  return { classes: classes.join(' '), colors };
}

// The runs of equal style in one line, without its plain blank end. `cursor` is the column of the cursor, else -1.
function runsOf(line, cols, cursor, cell) {
  const cells = [];
  let end = 0;
  for (let x = 0; x < cols; x += 1) {
    line.getCell(x, cell);
    // The second half of a wide character has no place of its own.
    if (cell.getWidth() === 0) continue;
    const text = cell.getChars() || ' ';
    const style = styleOf(cell);
    if (x === cursor) style.classes = `${style.classes} rp-tcursor`.trim();
    cells.push({ text, ...style });
    if (text !== ' ' || x === cursor || cell.isInverse() || cell.isBgPalette() || cell.isBgRGB()) end = cells.length;
  }
  const runs = [];
  let key = '';
  for (const one of cells.slice(0, end)) {
    const next = `${one.classes}|${one.colors}`;
    if (runs.length && next === key) runs.at(-1).text += one.text;
    else runs.push(one);
    key = next;
  }
  return runs;
}

function createTerminalScreen(doc, term) {
  const node = el(doc, 'div', { className: 'rp-term__rows', attrs: { role: 'log', 'aria-live': 'off' } });
  const keys = [];
  // Where the visible part began at the last paint, held by the library through lines that are dropped above it, and
  // what the paint was of. Everything above it can no longer change, so a long scrollback is not read again.
  let mark = null;
  let markLine = 0;
  let shape = '';
  let cursorRow = 0;

  // A repaint would take away what a person is selecting.
  function selecting() {
    const selection = doc.getSelection();
    return Boolean(selection && !selection.isCollapsed && (node.contains(selection.anchorNode) || node.contains(selection.focusNode)));
  }

  function fill(row, runs) {
    clear(row);
    for (const { text, classes, colors } of runs) {
      if (!classes && !colors.length) { row.append(doc.createTextNode(text)); continue; }
      const span = el(doc, 'span', { className: classes, text });
      for (const [name, value] of colors) span.style.setProperty(name, value);
      row.append(span);
    }
  }

  // Drops the rows whose lines the library dropped, and answers with the first row that may differ.
  function firstChanged(buffer) {
    const now = `${term.cols}:${term.rows}:${buffer.type}`;
    const same = now === shape && buffer.type === 'normal' && mark && !mark.isDisposed && mark.line >= 0;
    let from = 0;
    if (same) {
      const gone = markLine - mark.line;
      for (let count = 0; count < gone; count += 1) node.firstElementChild?.remove();
      keys.splice(0, gone);
      from = Math.min(mark.line, buffer.baseY, Math.max(0, cursorRow - gone));
    }
    mark?.dispose();
    mark = buffer.type === 'normal' ? term.registerMarker(-buffer.cursorY) : null;
    markLine = mark ? mark.line : 0;
    shape = now;
    cursorRow = buffer.baseY + buffer.cursorY;
    return from;
  }

  // Only the rows that differ are written. False when it left everything as it was.
  function paint() {
    if (selecting()) return false;
    const buffer = term.buffer.active;
    const cell = buffer.getNullCell();
    const cursorY = buffer.baseY + buffer.cursorY;
    // At the right edge the cursor stands on the last cell until the next character wraps.
    const cursorX = Math.min(buffer.cursorX, term.cols - 1);
    const from = firstChanged(buffer);
    while (node.childElementCount > buffer.length) node.lastElementChild.remove();
    keys.length = node.childElementCount;
    for (let y = from; y < buffer.length; y += 1) {
      const runs = runsOf(buffer.getLine(y), term.cols, y === cursorY ? cursorX : -1, cell);
      const key = JSON.stringify(runs);
      if (keys[y] === key) continue;
      keys[y] = key;
      let row = node.children[y];
      if (!row) {
        row = el(doc, 'div', { className: 'rp-term__row' });
        node.append(row);
      }
      fill(row, runs);
    }
    return true;
  }

  return Object.freeze({ node, paint });
}

module.exports = { createTerminalScreen };
