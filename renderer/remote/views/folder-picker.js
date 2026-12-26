'use strict';

// Walking the PC's folders to pick one (row 277, G12). The PC lists them and says which may be used; nothing of them
// is kept once the sheet closes.
const { el, clear, button, setText } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { card, cardRow, statusLine } = require('../remote-places');
const { skeleton } = require('../remote-skeleton');
const { retryButton } = require('./files-parts');
const { runProblem } = require('./run-parts');

// `onUse(path, line)` gets the chosen folder and the sheet's status line. Returns the sheet, for the caller to close.
function openFolderPicker(doc, host, {
  transport, jt, words, title, useLabel, note = '', onUse,
}) {
  let here = null;
  // Only the answer to the newest tap counts.
  let asked = 0;
  const list = el(doc, 'div', {}, [skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…'))]);
  const path = el(doc, 'p', { className: 'rp-path' });
  const why = el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.folders.pickInside', 'Pick a folder inside this one.') });
  path.hidden = true;
  why.hidden = true;
  const line = statusLine(doc);
  const use = button(doc, {
    id: 'use-folder', variant: 'primary', label: useLabel, disabled: true, dataset: { key: 'use' },
  });
  const sheet = openSheet(doc, host, {
    title,
    children: [
      note ? el(doc, 'p', { className: 'rp-hint', text: note }) : null,
      list,
      el(doc, 'div', { className: 'rp-picker__foot rp-checkpad' }, [line, path, why, use]),
    ],
  });
  sheet.panel.classList.add('rp-picker');

  function row(key, iconName, label, to) {
    const node = cardRow(doc, { iconName, label, data: { key } });
    node.addEventListener('click', () => { void walk(to); });
    return node;
  }

  function draw() {
    const rows = here.folders.map((folder) => row(
      `folder:${folder.path}`,
      folder.home ? 'home' : 'folder',
      folder.home ? jt('remote.pwa.folders.home', 'Home folder') : folder.name,
      folder.path,
    ));
    // `parent` is null on the first list, and '' where the first list is the step up.
    if (here.parent !== null) {
      const up = row('up', 'back', jt('remote.pwa.folders.up', 'Up'), here.parent);
      up.lastElementChild.remove();
      rows.unshift(up);
    }
    // The tapped row goes away with the old folder, and focus must stay in the sheet.
    const held = list.contains(doc.activeElement);
    clear(list);
    list.append(card(doc, rows));
    if (here.truncated) list.append(el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.folders.truncated', 'Only the first folders are shown.') }));
    setText(path, here.path);
    path.hidden = !here.path;
    why.hidden = here.can_use;
    use.disabled = !here.can_use;
    sheet.panel.scrollTop = 0;
    if (held) sheet.panel.focus({ preventScroll: true });
  }

  async function walk(to) {
    asked += 1;
    const mine = asked;
    setText(line, '');
    try {
      const answer = await transport.command('folders.list', to ? { path: to } : {});
      if (mine !== asked) return;
      here = answer;
      draw();
    } catch (error) {
      if (mine !== asked) return;
      setText(line, runProblem(error, jt, words));
      if (here) return;
      const retry = retryButton(doc, 'retry-folders', jt, () => { void walk(); });
      retry.setAttribute('data-key', 'retry-folders');
      clear(list);
      list.append(retry);
    }
  }

  use.addEventListener('click', async () => {
    if (use.getAttribute('aria-busy') === 'true') return;
    use.setAttribute('aria-busy', 'true');
    setText(line, '');
    await onUse(here.path, line);
    use.removeAttribute('aria-busy');
  });

  void walk();
  return sheet;
}

module.exports = { openFolderPicker };
