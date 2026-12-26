'use strict';

// Giving a file to the phone (row 277): its share sheet where it takes files, else a download. iOS allows either only
// inside a tap, so a file that has to be fetched first is offered with a button of its own once it is here.
const { el, button, setText } = require('./remote-dom');
const { openSheet } = require('./remote-overlay');
const { pad, statusLine } = require('./remote-places');
const { skeleton } = require('./remote-skeleton');

// Long enough for the phone to have read the file before its address is let go.
const REVOKE_MS = 30000;

async function saveFile(doc, { name, parts, type = 'application/octet-stream' }, { setTimer = (fn, ms) => setTimeout(fn, ms) } = {}) {
  const win = doc.defaultView;
  const file = new win.File(parts, name, { type });
  if (win.navigator.canShare?.({ files: [file] })) {
    await win.navigator.share({ files: [file] });
    return;
  }
  const url = win.URL.createObjectURL(file);
  el(doc, 'a', { attrs: { href: url, download: name } }).click();
  setTimer(() => win.URL.revokeObjectURL(url), REVOKE_MS)?.unref?.();
}

// `load()` answers `{ name, blob }`; `problem(error)` says why it did not.
function openSaveSheet(doc, host, {
  jt, title, load, problem,
}) {
  const line = statusLine(doc);
  const body = pad(doc, [line, skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…'))]);
  const sheet = openSheet(doc, host, { title, children: [body] });
  const show = (node) => { body.lastChild.replaceWith(node); };
  load().then(({ name, blob }) => {
    const save = button(doc, { variant: 'primary', label: jt('remote.pwa.manage.saveFile', 'Save the file'), dataset: { key: 'save-file' } });
    save.addEventListener('click', () => {
      saveFile(doc, { name, parts: [blob], type: blob.type }).then(sheet.close, (error) => {
        // Closing the share sheet is a choice, not a failure.
        if (error?.name !== 'AbortError') setText(line, jt('remote.pwa.save.failed', 'This phone could not save the file.'));
      });
    });
    show(save);
    save.focus();
  }, (error) => {
    show(el(doc, 'span'));
    setText(line, problem(error));
  });
  return sheet;
}

module.exports = { saveFile, openSaveSheet };
