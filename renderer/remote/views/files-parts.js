'use strict';

// What the project's file screens share (files-view.js, file-view.js): whether the PC allows opening files, the words
// for a refusal or a row that does not open, and the lines that stand in for something that could not be shown.
const { el, button } = require('../remote-dom');
const { refusalText } = require('./inbox-view');
const { keepChatDraft, readChatDraft } = require('./chat-drafts');

const fullOn = (state) => state.get().full?.state === 'on';
const filesOn = (state) => state.get().bootstrap?.capabilities?.files === true;
const turnedOff = (error) => Boolean(error && error.detail === 'files_off');
const baseName = (path) => String(path || '').split('/').pop();
const folderOf = (path) => String(path || '').split('/').slice(0, -1).join('/');

const offText = (jt) => jt('remote.pwa.files.off', 'Turned off on your PC.');
const privateText = (jt) => jt('remote.pwa.files.private', 'Private. Opens only on your PC.');
const notTextText = (jt) => jt('remote.pwa.files.notText', 'This is not a text file. Open it on your PC.');

// The words for one refusal that the phone makes itself.
const refusedText = (detail, jt) => problemText({ detail }, jt);

const saveText = (jt) => jt('remote.pwa.files.saveToPhone', 'Save to this phone');

// A size in the words of the phone: whole kilobytes, or megabytes with one decimal.
function sizeText(bytes, jt) {
  if (bytes < 1024 * 1024) return jt('remote.pwa.files.sizeKb', '{size} KB', { size: Math.max(1, Math.round(bytes / 1024)) });
  return jt('remote.pwa.files.sizeMb', '{size} MB', { size: (bytes / (1024 * 1024)).toFixed(1) });
}

// Shows a fetched picture in `img` by the type the PC found; returns what lets go of it. An SVG becomes a `data:`
// address: opened on its own, that is a page of no site, while a blob address would be one of Jenny's (JB-560).
function showPicture(img, blob, mime) {
  const win = img.ownerDocument.defaultView;
  const typed = blob.slice(0, blob.size, mime || blob.type);
  if (mime !== 'image/svg+xml') {
    const url = win.URL.createObjectURL(typed);
    img.src = url;
    return () => win.URL.revokeObjectURL(url);
  }
  const reader = new win.FileReader();
  reader.onload = () => { img.src = reader.result; };
  reader.readAsDataURL(typed);
  return () => { reader.onload = null; };
}

// What a file command is sent for: the chat's own folder, or a project's. Every file screen carries one of the two.
const targetOf = (params) => (params.project_id ? { project_id: params.project_id } : { session_id: params.session_id });

// The refusals of the commands that change files.
const REFUSED = Object.freeze({
  name_taken: (jt) => jt('remote.pwa.files.nameTaken', 'Something with that name is already there.'),
  bad_name: (jt) => jt('remote.pwa.files.badName', 'That name cannot be used on your PC.'),
  into_itself: (jt) => jt('remote.pwa.files.intoItself', 'A folder cannot go inside itself.'),
  file_too_big: (jt) => jt('remote.pwa.files.tooBig', 'This file is too big for that here. Use your PC.'),
  recycle_bin: (jt) => jt('remote.pwa.files.recycleBin', 'Your PC could not move it to the Recycle Bin, so it was not deleted.'),
  no_file: (jt) => jt('remote.pwa.files.gone', 'It is not there any more.'),
  no_folder: (jt) => jt('remote.pwa.files.noFolder', 'This project has no folder on your PC.'),
  search_busy: (jt) => jt('remote.pwa.files.searchBusy', 'Another search is still running. Try again in a moment.'),
  file_changed: (jt) => jt('remote.pwa.files.changedSince', 'The file changed on your PC since you opened it.'),
});

// A closed passkey check means nothing happened, so there is nothing to say: ''.
function problemText(error, jt) {
  const detail = error && error.detail;
  if (error && error.reason === 'check_needed') return '';
  if (detail && Object.hasOwn(REFUSED, detail)) return REFUSED[detail](jt);
  if (detail === 'files_off') return offText(jt);
  if (error && error.reason === 'desktop_only' && ['full_off', 'full_command'].includes(detail)) {
    return jt('remote.pwa.pc.needsFull', 'Needs Full control, which you turn on at your PC.');
  }
  if (detail === 'folder') return jt('remote.pwa.files.unreachable', "Your PC cannot open this project's folder right now.");
  if (detail === 'private_file') return privateText(jt);
  if (error && error.reason === 'payload_too_large') return REFUSED.file_too_big(jt);
  return refusalText(error && error.reason, jt);
}

// `kind` is the second class of the line, '' for a plain one.
function note(doc, text, role, kind = 'rp-empty') {
  return el(doc, 'p', { className: kind ? `rp-note ${kind}` : 'rp-note', text, data: { role } });
}

function retryButton(doc, id, jt, onRetry) {
  const retry = button(doc, { id, variant: 'ghost', size: 'sm', className: 'rp-morebtn', label: jt('remote.pwa.chat.retry', 'Try again') });
  retry.addEventListener('click', onRetry);
  return retry;
}

// The refusal and a way to ask again.
function problemParts(doc, error, jt, onRetry) {
  const line = note(doc, problemText(error, jt), 'files-problem', 'rp-notice');
  line.setAttribute('role', 'status');
  return [line, retryButton(doc, 'retry-files', jt, onRetry)];
}

// Opens a chat with the file named in the message field, for the person to finish: the chat the files belong to, or a new
// one in their project. Throws what the PC refused with.
async function askJennyAbout({ state, transport, nav, jt }, params, path) {
  let { session_id: sessionId } = params;
  if (!sessionId) {
    const { session } = await transport.command('sessions.create', { project_id: params.project_id });
    state.set({ sessions: [session, ...state.get().sessions.filter((row) => row.session_id !== session.session_id)] });
    sessionId = session.session_id;
  }
  const words = jt('remote.pwa.files.askWords', 'About the file {path}: ', { path });
  const written = readChatDraft(sessionId);
  keepChatDraft(sessionId, written ? `${written}\n${words}` : words);
  nav.go('chat', { session_id: sessionId });
}

module.exports = {
  fullOn, targetOf, askJennyAbout, problemText, refusedText, filesOn, turnedOff, baseName, folderOf, offText, privateText, notTextText, saveText, sizeText, showPicture, note, retryButton, problemParts,
};
