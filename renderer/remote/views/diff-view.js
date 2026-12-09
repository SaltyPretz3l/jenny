'use strict';

// A unified diff as plain text (row 229, phone C5). The server sends the diff as one bounded string
// (services/remote/remote-diff-projector.js); every line reaches the page as a text node, so a file name
// or a changed line that looks like markup stays text. Lines do not wrap: the block scrolls sideways.
const { el } = require('../remote-dom');

// The first two lines are the headers (--- and +++); a hunk starts with @@; after that the first
// character is the operation. Judged by position so a changed line that starts with dashes is still a change.
function lineKind(line, index) {
  if (index === 0 && line.startsWith('---')) return 'meta';
  if (index === 1 && line.startsWith('+++')) return 'meta';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

// One modifier per line kind, added to the base `rp-line` class.
const LINE_MODIFIER = Object.freeze({ meta: 'rp-meta', hunk: 'rp-hunk', add: 'rp-add', del: 'rp-del', ctx: '' });

function renderDiff(doc, diff, jt) {
  const block = el(doc, 'pre', { className: 'rp-code', data: { role: 'diff' } });
  const unified = diff && typeof diff.unified === 'string' ? diff.unified : '';
  const lines = unified === '' ? [] : unified.split('\n');
  lines.forEach((line, index) => {
    const row = el(doc, 'span', { className: 'rp-line', text: line });
    const modifier = LINE_MODIFIER[lineKind(line, index)];
    if (modifier) row.classList.add(modifier);
    block.appendChild(row);
    block.appendChild(doc.createTextNode('\n'));
  });
  if (diff && diff.truncated === true) {
    block.appendChild(el(doc, 'span', { className: 'rp-line rp-meta', text: jt('remote.pwa.diff.truncated', 'The rest of the change is not shown.') }));
  }
  return block;
}

module.exports = { renderDiff };
