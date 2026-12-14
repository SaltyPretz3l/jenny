'use strict';

// A unified diff as plain text (row 229, phone C5 + v1.1 tint & wrap polish). The server sends the diff as one
// bounded string (services/remote/remote-diff-projector.js); every line reaches the page as a text node, so a file
// name or a changed line that looks like markup stays text. A Wrap lines toggle lets narrow phones read long lines.
const { el, button } = require('../remote-dom');
const { classifyUnifiedDiffLine } = require('../../../shared/unified-diff-lines');

const LINE_MODIFIER = Object.freeze({ meta: 'rp-meta', hunk: 'rp-hunk', add: 'rp-add', del: 'rp-del', ctx: '' });

function renderDiff(doc, diff, translate, { allowWrap = false, showHeader = false } = {}) {
  const jt = typeof translate === 'function' ? translate : (_k, d) => d;
  const block = el(doc, 'pre', { className: 'rp-code', data: { role: 'diff' } });
  const unified = diff && typeof diff.unified === 'string' ? diff.unified : '';
  const lines = unified === '' ? [] : unified.split('\n');
  lines.forEach((line, index) => {
    const row = el(doc, 'span', { className: 'rp-line', text: line });
    const modifier = LINE_MODIFIER[classifyUnifiedDiffLine(line, index)];
    if (modifier) row.classList.add(modifier);
    block.appendChild(row);
    block.appendChild(doc.createTextNode('\n'));
  });
  if (diff && diff.truncated === true) {
    // Row 214 Q7: a change to a credentials file arrives with counts and no lines.
    const note = diff.sensitive === true ? jt('remote.pwa.diff.hidden', 'Contents hidden (sensitive file).')
      : jt('remote.pwa.diff.truncated', 'The rest of the change is not shown.');
    block.appendChild(el(doc, 'span', { className: 'rp-line rp-meta', text: note }));
  }
  if (!allowWrap) return block;
  let wrapped = false;
  const wrapBtn = button(doc, {
    id: 'toggle-wrap',
    plain: true,
    className: 'rp-copybtn',
    label: jt('remote.pwa.diff.wrap', 'Wrap lines'),
    ariaPressed: false,
  });
  wrapBtn.addEventListener('click', () => {
    wrapped = !wrapped;
    if (wrapped) block.setAttribute('data-wrap', 'true');
    else block.removeAttribute('data-wrap');
    wrapBtn.setAttribute('aria-pressed', wrapped ? 'true' : 'false');
    wrapBtn.textContent = wrapped ? jt('remote.pwa.diff.noWrap', 'No wrap') : jt('remote.pwa.diff.wrap', 'Wrap lines');
  });
  const metaParts = [];
  if (showHeader && diff && diff.path_label) {
    metaParts.push(el(doc, 'span', { text: `${diff.path_label} · ` }));
  }
  if (diff && (Number.isFinite(diff.added) || Number.isFinite(diff.removed))) {
    metaParts.push(el(doc, 'span', { className: 'rp-diffadd', text: `+${diff.added || 0}` }));
    metaParts.push(' ');
    metaParts.push(el(doc, 'span', { className: 'rp-diffdel', text: `−${diff.removed || 0}` }));
  }
  const head = el(doc, 'div', { className: 'rp-diffhead' }, [
    el(doc, 'span', { className: 'rp-diffmeta' }, metaParts),
    wrapBtn,
  ]);
  return el(doc, 'div', { data: { role: 'diff-wrap' } }, [head, block]);
}

module.exports = { renderDiff };
