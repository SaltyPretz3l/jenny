'use strict';

// Files in a channel or a direct message and their side threads (row 277, Wave 5), for a phone with Full control: a row
// for each file of a message, one file looked at, and the files waiting above the message field until they are sent.
// Picked files are only references, held for as long as the room is open.
const inventoryFileInput = require('../../inventory/file-input');
const { el, clear, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { openSheet } = require('../remote-overlay');
const { statusLine, pad } = require('../remote-places');
const { skeleton } = require('../remote-skeleton');
const { fullOn, sizeText } = require('./files-parts');
const { roomProblem } = require('./team-room-composer');
const { card, optionRow } = require('../remote-places');
const { createPhoneMarkup, canMarkUp } = require('./picture-markup');

// The team's own limits.
const FILE_MAX = 4 * 1024 * 1024;
const FILES_MAX = 8;

// What a file is, at the start of its row.
const fileParts = (doc, jt, { name, size }, image) => [
  icon(doc, image ? 'image' : 'file'),
  el(doc, 'span', { className: 'rp-tfile__t', text: name }),
  el(doc, 'span', { className: 'rp-tfile__size', text: sizeText(size, jt) }),
];

// createRoomFiles returns { filesOf(row), fileRow(row, file), attach(composer, onChange), sync(busy), picked(),
// send(text, extra, onStep), clear(), close() }. `where()` names the channel for the PC.
function createRoomFiles(doc, {
  jt, state, transport, host, where,
}) {
  // { key, file, assetId, original, marks } `assetId` once the PC holds it, until the post is sent. A marked-up picture
  // keeps the file picked as `original`.
  let chosen = [];
  let picks = 0;
  let posting = false; // a send has taken the files as they are: no editor may open on one now
  let sheet = null;
  let field = null; // { composer, input, plus, list, placeholder, onChange }
  const markup = createPhoneMarkup(doc, { jt, host, onProblem: (text) => { field.composer.problem.textContent = text; } });

  const filesOf = (row) => (fullOn(state) && Array.isArray(row.files) ? row.files : []);

  // ---- looking at one ----

  function open(file) {
    if (sheet) return;
    let url = '';
    let shut = false;
    const body = el(doc, 'div', {}, [skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…'))]);
    sheet = openSheet(doc, host(), {
      title: file.name,
      children: [pad(doc, [body])],
      onClose: () => {
        shut = true;
        sheet = null;
        if (url) doc.defaultView.URL.revokeObjectURL(url);
      },
    });
    const show = (...nodes) => { clear(body); body.append(...nodes); };
    const say = (text) => el(doc, 'p', { className: 'rp-note', text });
    void (async () => {
      try {
        const data = await transport.command('team.channel.file', { ...where(), file_id: file.file_id, name: file.name });
        if (shut) return;
        if (data.kind === 'image') {
          const blob = await transport.asset(data.asset_id);
          if (shut) return;
          url = doc.defaultView.URL.createObjectURL(blob);
          // A picture is only ever an img: as markup it could run script.
          const picture = doc.createElement('img');
          picture.className = 'rp-made__image';
          picture.alt = file.name;
          picture.src = url;
          show(picture);
        } else if (data.kind === 'text') {
          show(
            el(doc, 'pre', { className: 'rp-code rp-code--plain rp-tfile__text', text: data.text }),
            ...(data.truncated ? [say(jt('remote.pwa.team.firstPart', 'Only the first part is shown.'))] : []),
          );
        } else {
          show(say(jt('remote.pwa.team.openOnPc', 'Open it on your PC.')));
        }
      } catch (error) {
        if (shut) return;
        const line = statusLine(doc);
        line.textContent = roomProblem(error, jt);
        show(line);
      }
    })();
  }

  function fileRow(row, file) {
    const control = button(doc, {
      plain: true, className: 'rp-tfile', dataset: { key: `file:${row.message_id}:${file.file_id}` }, children: fileParts(doc, jt, file, file.image),
    });
    control.addEventListener('click', () => open(file));
    return control;
  }

  // ---- the files that wait to be sent ----

  // Done: the new file takes the pick's place. It has no upload yet, so an earlier one is never posted.
  function swapPicture(entry, made) {
    if (!chosen.includes(entry)) return;
    const win = doc.defaultView;
    const file = made ? new win.File([made.blob], made.name, { type: made.mimeType }) : entry.original;
    const next = { key: entry.key, file, assetId: '', original: entry.original, marks: made ? made.marks : [] };
    chosen = chosen.map((other) => (other === entry ? next : other));
    drawPicks(false);
    field.onChange();
  }

  function editPicture(entry, opener) {
    void markup.open({
      opener,
      blob: entry.original,
      name: entry.original.name,
      marks: entry.marks,
      mimeType: entry.original.type,
      maxBytes: FILE_MAX,
      isShown: () => !posting && chosen.includes(entry),
      onDone: async (made) => swapPicture(entry, made),
    });
  }

  function markUp(entry, opener) {
    if (!entry.marks.length) { editPicture(entry, opener); return; }
    if (sheet) return;
    const pick = (label, name, act) => optionRow(doc, { label, data: { markup: name }, onPick: () => { sheet.close(); act(); } });
    sheet = openSheet(doc, host(), {
      title: entry.file.name,
      children: [card(doc, [
        pick(jt('remote.pwa.markup.changeMarks', 'Change marks'), 'change', () => editPicture(entry, opener)),
        pick(jt('remote.pwa.markup.startOver', 'Start over'), 'start-over', () => {
          swapPicture(entry, null);
          field.list.querySelector(`[data-key="markup-pick:${entry.key}"]`)?.focus({ preventScroll: true });
        }),
      ])],
      onClose: () => { sheet = null; },
    });
  }

  function markButton(entry, busy) {
    const { key, file, marks } = entry;
    if (!canMarkUp(entry.original.type)) return null;
    const control = button(doc, {
      plain: true,
      className: 'rp-quietbtn rp-tpick__mark',
      ariaLabel: marks.length
        ? jt('remote.pwa.markup.change', 'Marked up. Change {name}', { name: file.name })
        : jt('remote.pwa.markup.open', 'Mark up {name}', { name: file.name }),
      disabled: busy,
      dataset: { key: `markup-pick:${key}`, action: 'pick-markup' },
      children: [icon(doc, 'pen')],
    });
    if (marks.length) control.setAttribute('data-marked', 'true');
    control.addEventListener('click', () => markUp(entry, control));
    return control;
  }

  function drawPicks(busy) {
    clear(field.list);
    for (const entry of chosen) {
      const { key, file } = entry;
      const remove = button(doc, {
        plain: true,
        className: 'rp-quietbtn',
        ariaLabel: jt('remote.pwa.chat.removeAttachment', 'Remove {name}', { name: file.name }),
        disabled: busy,
        dataset: { key: `unpick:${key}` },
        children: [icon(doc, 'x')],
      });
      remove.addEventListener('click', () => {
        chosen = chosen.filter((entry) => entry.key !== key);
        drawPicks(false);
        field.onChange();
        field.plus.focus({ preventScroll: true });
      });
      field.list.appendChild(el(doc, 'div', { className: 'rp-tpick' }, [...fileParts(doc, jt, file, false), markButton(entry, busy), remove]));
    }
  }

  // Said before anything is read.
  function take(files) {
    const problems = [];
    const fits = files.filter((file) => {
      if (file.size <= FILE_MAX) return true;
      problems.push(jt('remote.pwa.team.fileTooBig', '{name} is too big. A file can be 4 MB at most.', { name: file.name }));
      return false;
    });
    if (chosen.length + fits.length > FILES_MAX) problems.push(jt('remote.pwa.team.tooManyFiles', 'Up to 8 files at a time.'));
    for (const file of fits.slice(0, FILES_MAX - chosen.length)) {
      picks += 1;
      chosen.push({ key: picks, file, original: file, marks: [] });
    }
    field.composer.problem.textContent = problems.join(' ');
    drawPicks(false);
    field.onChange();
  }

  // Puts the plus button before the message field and the waiting files above it.
  function attach(composer, onChange) {
    const input = inventoryFileInput(doc, { hidden: true });
    input.multiple = true;
    input.addEventListener('change', () => {
      const files = [...(input.files || [])];
      try { input.value = ''; } catch { /* some phones refuse to reset a chooser */ }
      if (files.length) take(files);
    });
    const plus = button(doc, {
      plain: true, className: 'rp-round', ariaLabel: jt('remote.pwa.team.addFiles', 'Add files'), dataset: { action: 'add-files', key: 'add-files' }, children: [icon(doc, 'plus')],
    });
    plus.addEventListener('click', () => input.click());
    const list = el(doc, 'div', { className: 'rp-tpicks' });
    const row = composer.node.querySelector('[data-role="field"]');
    row.prepend(plus);
    composer.node.insertBefore(list, row);
    composer.node.appendChild(input);
    field = {
      composer, input, plus, list, onChange, placeholder: composer.control.getAttribute('placeholder') || '',
    };
  }

  // Keeps the button and the list in step with Full control and a send on its way.
  function sync(busy) {
    if (!field) return;
    field.plus.hidden = !fullOn(state);
    field.plus.disabled = busy;
    for (const remove of field.list.querySelectorAll('button')) remove.disabled = busy;
    // The team wants words with a file.
    field.composer.control.setAttribute('placeholder', chosen.length ? jt('remote.pwa.team.sayWhat', 'Say what this is') : field.placeholder);
  }

  // The room or thread was left: a send on its way stops before its next step (JB-519).
  let left = false;
  function stopIfLeft() {
    if (left) throw Object.assign(new Error('left'), { reason: 'left' });
  }

  // One upload after another, then the one post. `extra` adds the thread; a failure keeps the files, and those that
  // reached the PC before a dropped connection are not sent twice.
  async function send(text, extra, onStep) {
    posting = true;
    try { await post(text, extra, onStep); } finally { posting = false; }
  }

  async function post(text, extra, onStep) {
    const entries = [...chosen];
    const to = { ...where(), ...extra };
    for (const [index, entry] of entries.entries()) {
      if (entry.assetId) continue;
      onStep(jt('remote.pwa.files.sending', 'Sending {number} of {count}', { number: index + 1, count: entries.length }));
      const { file } = entry;
      stopIfLeft();
      entry.assetId = (await transport.upload({
        kind: 'raw', name: file.name, scope: 'team_file', targetId: '', bytes: file,
      })).asset_id;
    }
    stopIfLeft();
    const assetIds = entries.map((entry) => entry.assetId);
    // The PC lets go of them whatever it answers, so another try sends them again.
    for (const entry of entries) entry.assetId = '';
    await transport.command('team.channel.send_files', { ...to, text, asset_ids: assetIds });
  }

  return Object.freeze({
    filesOf,
    fileRow,
    attach,
    sync,
    send,
    picked: () => chosen.length,
    clear() {
      chosen = [];
      drawPicks(false);
      field.onChange();
    },
    close() {
      left = true;
      markup.dispose();
      if (sheet) sheet.close();
    },
  });
}

module.exports = { createRoomFiles };
