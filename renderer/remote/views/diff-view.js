'use strict';

// A change as the desktop draws it (row 229). The server sends the diff as one bounded unified string
// (services/remote/remote-diff-projector.js); it is split into hunks and handed to the desktop's own diff body and
// file row (renderer/chat/renderer-file-diff-view.js). Those builders escape everything they are given, so a file
// name or a changed line that looks like markup stays text. A Wrap lines toggle lets narrow phones read long lines.
const { el, button, fromHtml } = require('../remote-dom');
const { buildFileDiffBodyMarkup, buildFileDiffMarkup } = require('../../chat/renderer-file-diff-view');
const { getLanguageId, getLanguageDot } = require('../../chat/renderer-code-highlight');
const { classifyUnifiedDiffLine, parseUnifiedDiffHunks } = require('../../../shared/unified-diff-lines');

function hunksOf(unified) {
  const hunks = parseUnifiedDiffHunks(unified);
  if (hunks.length) return hunks;
  // The PC always sends a hunk header. Without one the lines are still shown, so nothing is allowed unread.
  const lines = unified.split('\n').filter((line, index) => line !== ''
    && classifyUnifiedDiffLine(line, index) !== 'meta' && !line.startsWith('@@') && !line.startsWith('\\'));
  return lines.length ? [{
    oldStart: 1, oldLines: lines.length, newStart: 1, newLines: lines.length, lines,
  }] : [];
}

// Wraps the long lines of `block`, or lets them scroll again, without moving the page.
function wrapButton(doc, block, jt) {
  const control = button(doc, {
    id: 'toggle-wrap', variant: 'ghost', size: 'sm', label: jt('remote.pwa.diff.wrap', 'Wrap lines'), ariaPressed: false,
  });
  control.addEventListener('click', () => {
    const scroller = control.closest('.rp-body, .rp-sheet');
    const top = scroller ? scroller.scrollTop : 0;
    const wrapped = block.getAttribute('data-wrap') !== 'true';
    if (wrapped) block.setAttribute('data-wrap', 'true'); else block.removeAttribute('data-wrap');
    control.setAttribute('aria-pressed', String(wrapped));
    control.textContent = wrapped ? jt('remote.pwa.diff.noWrap', 'No wrap') : jt('remote.pwa.diff.wrap', 'Wrap lines');
    if (scroller) scroller.scrollTop = top;
  });
  return control;
}

function renderDiff(doc, diff, translate, { allowWrap = false } = {}) {
  const jt = typeof translate === 'function' ? translate : (_k, d) => d;
  const unified = diff && typeof diff.unified === 'string' ? diff.unified : '';
  const rows = buildFileDiffBodyMarkup({ hunks: hunksOf(unified), path: diff && diff.path_label, wholeLines: true });
  const block = fromHtml(doc, `<div class="file-diff-body" role="list" data-role="diff">${rows}</div>`);
  if (diff && diff.truncated === true) {
    // Row 214 Q7: a change to a credentials file arrives with counts and no lines.
    const note = diff.sensitive === true ? jt('remote.pwa.diff.hidden', 'Contents hidden (sensitive file).')
      : jt('remote.pwa.diff.truncated', 'The rest of the change is not shown.');
    block.appendChild(el(doc, 'div', { className: 'diff-gap', attrs: { role: 'listitem' } }, [
      el(doc, 'span', { className: 'diff-gap-label', text: note }),
    ]));
  }
  if (!allowWrap) return block;
  const counts = [];
  if (diff && (Number.isFinite(diff.added) || Number.isFinite(diff.removed))) {
    counts.push(el(doc, 'span', { className: 'file-diff-counts' }, [
      el(doc, 'span', { className: 'file-diff-count-add', text: `+${diff.added || 0}` }),
      ' ',
      el(doc, 'span', { className: 'file-diff-count-remove', text: `−${diff.removed || 0}` }),
    ]));
  }
  const head = el(doc, 'div', { className: 'rp-diffhead' }, [el(doc, 'span', { className: 'rp-diffmeta' }, counts), wrapButton(doc, block, jt)]);
  return el(doc, 'div', { data: { role: 'diff-wrap' } }, [head, block]);
}

// A changed file as one button that looks like the desktop's two-line row: language dot, name, folder under it
// and the counts.
function fileRow(doc, {
  path, added, removed, note, data,
} = {}) {
  const full = String(path || '');
  const name = full.slice(Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\')) + 1);
  const dot = getLanguageDot(getLanguageId(name));
  const markup = buildFileDiffMarkup({
    path: full, diffId: 'row', stacked: true, languageDot: dot, additions: added, deletions: removed, notes: note ? [note] : [],
  });
  // The builder writes the dot's colour as a style attribute, which the page's content security policy
  // refuses: it comes off before the markup is parsed and is set on the node instead.
  const holder = markup ? fromHtml(doc, markup.replace(/ style="--lang-dot: [^"]*"/, '')) : null;
  const line = holder ? holder.querySelector('.file-diff-toggle') : null;
  if (line) line.querySelector('.file-diff-language-dot').style.setProperty('--lang-dot', dot);
  return button(doc, {
    plain: true,
    className: 'rp-filerow file-diff-list file-diff file-diff--stacked',
    dataset: data || {},
    children: [line],
  });
}

module.exports = { renderDiff, wrapButton, fileRow };
