'use strict';

// A text shown as code: numbered lines, colours by the file's name, a Wrap lines button. File text reaches the page
// as text nodes only, and a long one is built a piece per frame so a slow phone does not freeze.
const { el } = require('../remote-dom');
const { colorLines } = require('../remote-code-colors');
const { wrapButton } = require('./diff-view');

const LINES_PER_FRAME = 500;
// Past these a text is shown without colours: working them out would be felt.
const COLORED_MAX_LINES = 5000;
const COLORED_MAX_BYTES = 512 * 1024;

function lineNode(doc, text, pieces) {
  const node = el(doc, 'span', { className: 'rp-line' });
  if (!pieces) node.textContent = `${text}\n`;
  else {
    for (const [kind, part] of pieces) {
      node.append(kind === 'tok-default' ? part : el(doc, 'span', { className: `tok ${kind}`, text: part }));
    }
    node.append('\n');
  }
  return node;
}

// `line` (from a search hit) is lit and brought into view once. Returns { node, stop() }.
function renderCodeText(doc, {
  text, name, jt, line = 0,
}) {
  const source = String(text || '');
  const lines = source.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const colored = lines.length <= COLORED_MAX_LINES && new TextEncoder().encode(source).length <= COLORED_MAX_BYTES
    ? colorLines(lines, name) : null;
  const block = el(doc, 'pre', { className: 'rp-code rp-file', data: { role: 'file-text' }, attrs: { dir: 'ltr' } });
  const count = lines.length;
  const head = el(doc, 'div', { className: 'rp-diffhead' }, [
    el(doc, 'span', {
      className: 'rp-diffmeta', text: count === 1 ? jt('remote.pwa.files.oneLine', '1 line') : jt('remote.pwa.files.lines', '{count} lines', { count }),
    }),
    wrapButton(doc, block, jt),
  ]);
  const win = doc.defaultView;
  const paints = typeof win.requestAnimationFrame === 'function';
  let pending = null;
  let stopped = false;
  let at = 0;
  const step = () => {
    pending = null;
    if (stopped) return;
    const piece = doc.createDocumentFragment();
    let lit = null;
    for (let index = at; index < Math.min(lines.length, at + LINES_PER_FRAME); index += 1) {
      const row = lineNode(doc, lines[index], colored && colored[index]);
      if (index === line - 1) { row.classList.add('rp-line--lit'); lit = row; }
      piece.appendChild(row);
    }
    block.appendChild(piece);
    // The first piece is built before the caller has put the block on the page.
    if (lit) win.queueMicrotask(() => lit.scrollIntoView?.({ block: 'center' }));
    at += LINES_PER_FRAME;
    if (at >= lines.length) return;
    pending = paints ? win.requestAnimationFrame(step) : win.setTimeout(step, 16);
  };
  step();
  return {
    node: el(doc, 'div', {}, [head, block]),
    stop() {
      stopped = true;
      if (pending === null) return;
      if (paints) win.cancelAnimationFrame(pending); else win.clearTimeout(pending);
      pending = null;
    },
  };
}

module.exports = { renderCodeText };
