'use strict';

// What Jenny made in a chat, on a phone with Full control (row 277): the list, and one item. An item is shown as text,
// as a picture, or, for an HTML page, in a frame that is fenced off because the page is untrusted code.
const {
  el, clear, button,
} = require('../remote-dom');
const { icon } = require('../remote-icons');
const { card, cardRow, statusLine } = require('../remote-places');
const { openSaveSheet } = require('../remote-save');
const { skeleton } = require('../remote-skeleton');
const { renderMarkdown } = require('../remote-markdown');
const { renderCodeText } = require('./code-text');
const { createRunScreen, addNote } = require('./run-parts');
const {
  problemText, note, retryButton, sizeText, saveText, showPicture,
} = require('./files-parts');

const listTitle = (jt) => jt('remote.pwa.made.title', 'Made in this chat');

function drawList(doc, data, screen) {
  const { jt, nav } = screen;
  if (!data.artifacts.length) return [note(doc, jt('remote.pwa.made.none', 'Jenny has not made anything in this chat yet.'), 'made-none')];
  return [card(doc, data.artifacts.map((made) => {
    const title = made.title || made.file_name;
    const row = cardRow(doc, { iconName: made.kind === 'image' ? 'image' : 'file', label: title, data: { key: `made:${made.artifact_id}` } });
    addNote(doc, row, made.file_name);
    row.addEventListener('click', () => nav.go('made-item', {
      session_id: screen.params().session_id, artifact_id: made.artifact_id, title, backTo: { route: 'made', params: screen.params() },
    }));
    return row;
  }))];
}

const createMadeView = createRunScreen({
  operation: 'artifacts.list',
  draw: drawList,
  paramsOf: ({ session_id: id }) => ({ session_id: id }),
  headerOf: (_params, jt) => ({ title: listTitle(jt) }),
});

function problemWords(error, jt) {
  const { reason, detail } = error || {};
  if (reason === 'not_found' && detail === 'artifact') return jt('remote.pwa.made.gone', 'It is not there any more.');
  if (reason === 'payload_too_large') return jt('remote.pwa.made.tooBig', 'It is too big to open here.');
  if (reason === 'stale_approval' && detail === 'file_changed') return jt('remote.pwa.made.changed', 'It changed while it was read. Try again.');
  return problemText(error, jt);
}

// Route `made-item { session_id, artifact_id, title, backTo }`.
function createMadeItemView({ transport, nav, jt }) {
  let doc = null;
  let body = null;
  let asked = null;
  let code = null;
  let dropPicture = null;

  function release() {
    if (code) code.stop();
    code = null;
    dropPicture?.();
    dropPicture = null;
  }

  function show(...nodes) {
    release();
    body.classList.remove('rp-made--page');
    clear(body);
    body.append(...nodes);
  }

  // The PC lets an asset be read once, so a second load means the page went somewhere by itself: the frame goes.
  function pageFrame(data) {
    const frame = doc.createElement('iframe');
    frame.className = 'rp-made__frame';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('allow', '');
    frame.setAttribute('title', data.title || data.file_name);
    let loads = 0;
    frame.addEventListener('load', () => {
      loads += 1;
      if (loads < 2 || !frame.isConnected) return;
      const again = button(doc, {
        variant: 'ghost', size: 'sm', className: 'rp-morebtn', label: jt('remote.pwa.made.openAgain', 'Open it again'), dataset: { key: 'open-again' },
      });
      again.addEventListener('click', () => { void open(); });
      show(note(doc, jt('remote.pwa.made.wentElsewhere', 'This page tried to open something else, so it was closed.'), 'made-closed'), again);
    });
    // Only now, with the fence up.
    frame.setAttribute('src', transport.assetUrl(data.asset_id));
    return frame;
  }

  async function draw(data) {
    if (data.kind === 'text') {
      const shown = renderCodeText(doc, { text: data.text, name: data.file_name, jt });
      show(shown.node);
      code = shown;
    } else if (data.kind === 'markdown') {
      show(el(doc, 'div', { className: 'rp-md' }, [renderMarkdown(doc, data.text, { jt })]));
    } else if (data.kind === 'image') {
      const screen = body;
      const blob = await transport.asset(data.asset_id);
      if (body !== screen) return;
      // A picture is only ever an img, an SVG too: as markup it could run script.
      const picture = doc.createElement('img');
      picture.className = 'rp-made__image';
      picture.alt = data.title || data.file_name;
      show(picture);
      dropPicture = showPicture(picture, blob, data.mime);
    } else if (data.kind === 'page') {
      show(
        note(doc, jt('remote.pwa.made.apart', 'Runs apart from Jenny and without the internet.'), 'made-hint', ''),
        pageFrame(data),
      );
      body.classList.add('rp-made--page');
    } else {
      show(
        note(doc, sizeText(data.size, jt), 'made-size'),
        note(doc, jt('remote.pwa.made.noOpen', 'This kind of file does not open here.'), 'made-other'),
      );
    }
  }

  async function open() {
    const screen = body;
    show(skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')));
    try {
      const data = await transport.command('artifacts.open', asked);
      if (body === screen) await draw(data);
    } catch (error) {
      if (body !== screen) return;
      const line = statusLine(doc);
      line.textContent = problemWords(error, jt);
      show(line, retryButton(doc, 'retry-made', jt, () => { void open(); }));
    }
  }

  async function fileToSave() {
    const data = await transport.command('artifacts.open', { ...asked, as_file: true });
    return { name: data.file_name, blob: await transport.asset(data.asset_id) };
  }

  return Object.freeze({
    mount(host, params = {}) {
      doc = host.ownerDocument;
      asked = { session_id: params.session_id, artifact_id: params.artifact_id };
      body = el(doc, 'div', { className: 'rp-body rp-made' });
      clear(host);
      host.append(body);
      const label = saveText(jt);
      const save = button(doc, {
        plain: true, className: 'rp-roundbtn', ariaLabel: label, dataset: { key: 'save-made' }, children: [icon(doc, 'download')],
      });
      save.addEventListener('click', () => openSaveSheet(doc, host, {
        jt, title: label, load: fileToSave, problem: (error) => problemWords(error, jt),
      }));
      nav.setHeader({ title: params.title || listTitle(jt), trailing: save });
      void open();
    },
    unmount() {
      release();
      body = null;
    },
  });
}

module.exports = { createMadeView, createMadeItemView };
