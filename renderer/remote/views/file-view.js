'use strict';

// One file of a chat's or a project's folder, and one change of a chat's (row 229). With Full control (row 277) a
// picture or a PDF opens too and a text file can be edited. File text and names reach the page as text nodes, and
// nothing is kept once the screen closes.
const {
  el, clear, button,
} = require('../remote-dom');
const { icon } = require('../remote-icons');
const { skeleton } = require('../remote-skeleton');
const { saveFile } = require('../remote-save');
const { showToast } = require('../remote-toast');
const { renderCodeText } = require('./code-text');
const { renderPdf } = require('./pdf-pages');
const { renderDiff } = require('./diff-view');
const { openItemActions } = require('./files-actions');
const { EDIT_MAX_BYTES } = require('./file-edit-view');
const {
  filesOn, fullOn, targetOf, turnedOff, baseName, folderOf, offText, privateText, notTextText, saveText, sizeText, showPicture, refusedText, note, problemParts,
} = require('./files-parts');

// With Full control these are fetched as files and never asked for as text.
const CARRIED = /\.(?:png|jpe?g|webp|gif|svg|pdf)$/i;

// What both screens are: a header naming the file, a body, sometimes a button at the foot, and one answer from the PC.
function createScreen({
  state, nav, jt,
}, fill) {
  // `stops` let go of what a screen holds: frames, object addresses, a PDF.
  const screen = {
    doc: null, host: null, body: null, params: {}, title: null, alive: false, stops: [],
  };
  let foot = null;

  screen.setFoot = ({
    id, label, onPress, reason = '',
  }) => {
    const action = button(screen.doc, { id, label, disabled: Boolean(reason), ariaDescription: reason });
    if (!reason) action.addEventListener('click', onPress);
    foot = el(screen.doc, 'div', { className: reason ? 'rp-foot rp-foot--stack' : 'rp-foot' }, [
      reason ? note(screen.doc, reason, 'foot-reason', '') : null,
      action,
    ]);
    screen.host.appendChild(foot);
  };

  screen.show = (...nodes) => {
    if (foot) foot.remove();
    foot = null;
    clear(screen.body);
    screen.body.append(...nodes);
  };

  screen.wait = () => screen.show(skeleton(screen.doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')));

  // Asks `read` and hands the answer to `draw`, unless the screen was left meanwhile.
  screen.ask = async (read, draw) => {
    screen.wait();
    try {
      const data = await read();
      if (screen.alive) draw(data);
    } catch (error) {
      if (!screen.alive) return;
      if (turnedOff(error)) screen.show(note(screen.doc, offText(jt), 'files-off'));
      else screen.show(...problemParts(screen.doc, error, jt, () => { void screen.ask(read, draw); }));
    }
  };

  function mount(host, params = {}) {
    screen.doc = host.ownerDocument;
    screen.host = host;
    screen.params = params;
    screen.alive = true;
    screen.body = el(screen.doc, 'div', { className: 'rp-body' });
    foot = null;
    host.appendChild(screen.body);
    const project = params.name || params.backTo?.params?.name || '';
    screen.title = { title: baseName(params.path), sub: folderOf(params.path) || project };
    nav.setHeader(screen.title);
    fill(screen, filesOn(state));
  }

  function unmount() {
    screen.alive = false;
    for (const stop of screen.stops.splice(0)) stop();
  }

  return Object.freeze({ mount, unmount });
}

// A picture on the page's own ground, as wide as the page; a tap shows it at its real size and back.
function pictureParts(screen, blob, mime, jt) {
  const { doc, params } = screen;
  const picture = doc.createElement('img');
  screen.stops.push(showPicture(picture, blob, mime));
  picture.alt = baseName(params.path);
  const tap = button(doc, {
    plain: true,
    className: 'rp-picture__tap',
    ariaPressed: false,
    ariaLabel: jt('remote.pwa.files.realSize', 'Show {name} at its real size', { name: baseName(params.path) }),
    dataset: { key: 'real-size' },
    children: [picture],
  });
  tap.addEventListener('click', () => tap.setAttribute('aria-pressed', String(tap.getAttribute('aria-pressed') !== 'true')));
  return el(doc, 'div', { className: 'rp-picture' }, [tap]);
}

// Route `file { target, path, name, own, changed, line, backTo }`. `changed` is null when the screen before did not
// know yet.
function createFileView({
  state, transport, nav, jt,
}) {
  const projectName = (params) => params.name || params.backTo?.params?.name;

  function drawText(screen, data) {
    const { doc, params } = screen;
    const code = renderCodeText(doc, {
      text: data.text, name: params.path, jt, line: params.line,
    });
    screen.stops.push(code.stop);
    screen.show(code.node, ...(data.truncated ? [note(doc, jt('remote.pwa.files.firstPart', 'Only the first part is shown. Open it on your PC to see the rest.'), 'file-cut', '')] : []));
    if (fullOn(state)) {
      screen.setFoot({
        id: 'edit-file',
        label: jt('remote.pwa.files.edit', 'Edit'),
        reason: data.truncated || new TextEncoder().encode(data.text).length > EDIT_MAX_BYTES ? refusedText('file_too_big', jt) : '',
        onPress: () => nav.go('file-edit', {
          ...targetOf(params), path: params.path, name: projectName(params), backTo: { route: 'file', params: { ...params, changed: null } },
        }),
      });
    }
    findChange(screen);
  }

  // A chat knows its changes from its own command; a project from Git.
  async function findChange(screen) {
    const { params } = screen;
    if (params.session_id && params.changed !== null) {
      if (params.changed) offerChange(screen);
      return;
    }
    try {
      const data = params.session_id
        ? await transport.command('files.changes', { session_id: params.session_id })
        : await transport.command('git.status', targetOf(params));
      if (screen.alive && (data.files || []).some((row) => row.path === params.path)) offerChange(screen);
    } catch { /* the file itself is shown; only the way to its change is missing */ }
  }

  // With Full control the way to the change is in the "more" sheet and the foot is for Edit.
  function offerChange(screen) {
    const { params } = screen;
    const label = jt('remote.pwa.files.seeChange', 'See what changed');
    const open = params.session_id
      ? () => nav.go('change', {
        session_id: params.session_id, path: params.path, own: params.own, backTo: params.backTo,
      })
      : () => nav.go('git-change', {
        ...targetOf(params), path: params.path, name: projectName(params), backTo: { route: 'file', params },
      });
    if (fullOn(state)) screen.change = { key: 'see-change', iconName: 'diff', label, onPick: open };
    else screen.setFoot({ id: 'see-change', label, onPress: open });
  }

  function addMore(screen) {
    const { doc, params } = screen;
    const more = button(doc, {
      id: 'file-more', plain: true, className: 'rp-roundbtn', ariaLabel: jt('remote.pwa.files.more', 'More'), dataset: { key: 'file-more' }, children: [icon(doc, 'more')],
    });
    more.addEventListener('click', () => openItemActions({
      state, transport, nav, jt,
    }, {
      host: screen.host,
      params,
      path: params.path,
      kind: 'file',
      extra: screen.change ? [screen.change] : [],
      // The person may have gone on before the PC answered.
      onMoved: (path) => {
        if (!screen.alive) return;
        nav.go('file', {
          ...params, path, changed: null, line: 0,
        });
      },
      onDeleted: () => { if (screen.alive) nav.go(params.backTo.route, params.backTo.params); },
    }));
    nav.setHeader({ ...screen.title, trailing: more });
  }

  function addSave(screen, info, blob) {
    screen.setFoot({
      id: 'save-to-phone',
      label: saveText(jt),
      onPress: () => {
        // The bytes are here already, so the share sheet opens inside this tap.
        saveFile(screen.doc, { name: info.name, parts: [blob], type: info.mime }).catch((error) => {
          // Closing the share sheet is a choice, not a failure.
          if (error?.name !== 'AbortError') showToast(screen.doc, jt('remote.pwa.save.failed', 'This phone could not save the file.'));
        });
      },
    });
  }

  function drawCarried(screen, { info, blob }) {
    const { doc } = screen;
    if (info.kind === 'image') screen.show(pictureParts(screen, blob, info.mime, jt));
    else if (info.kind === 'pdf') {
      const pdf = renderPdf(doc, blob, { jt });
      screen.stops.push(pdf.stop);
      screen.show(pdf.node);
      addSave(screen, info, blob);
    } else {
      screen.show(
        note(doc, sizeText(info.size, jt), 'file-size'),
        note(doc, jt('remote.pwa.files.notShown', 'This kind of file does not open here.'), 'not-shown'),
      );
      addSave(screen, info, blob);
    }
    findChange(screen);
  }

  // The id of a fetched file can be read once, so another try asks for a new one.
  function fetchFile(screen) {
    const { params } = screen;
    return screen.ask(async () => {
      const info = await transport.command('files.get', { ...targetOf(params), path: params.path });
      return { info, blob: await transport.asset(info.asset_id) };
    }, (file) => drawCarried(screen, file));
  }

  return createScreen({ state, nav, jt }, (screen, on) => {
    const { doc, params } = screen;
    screen.change = null;
    if (!on) { screen.show(note(doc, offText(jt), 'files-off')); return; }
    const full = fullOn(state);
    if (full) addMore(screen);
    if (full && CARRIED.test(params.path)) { void fetchFile(screen); return; }
    void screen.ask(
      () => transport.command('files.read', { ...targetOf(params), path: params.path }),
      (data) => {
        if (data && data.kind === 'text') drawText(screen, data);
        else if (full) void fetchFile(screen);
        else screen.show(note(doc, notTextText(jt), 'not-text'));
      },
    );
  });
}

// Route `change { session_id, path, own, backTo }`.
function createChangeView({
  state, transport, nav, jt,
}) {
  function diffParts(doc, data) {
    if (data.since === 'commit') {
      return [
        note(doc, jt('remote.pwa.files.sinceCommit', 'Since the last commit'), 'change-since', ''),
        renderDiff(doc, data.diff, jt, { allowWrap: true }),
      ];
    }
    const diffs = Array.isArray(data.diffs) ? data.diffs : [];
    const some = data.truncated ? [note(doc, jt('remote.pwa.files.newestEdits', 'Only the newest edits are shown.'), 'edits-cut', '')] : [];
    return some.concat(diffs.flatMap((diff, index) => [
      note(doc, jt('remote.pwa.files.editOf', 'Edit {number} of {count}', { number: index + 1, count: diffs.length }), 'change-since', ''),
      renderDiff(doc, diff, jt, { allowWrap: true }),
    ]));
  }

  // Why the whole file does not open from here, or ''.
  function closedReason(data) {
    if (data.exists === false) return jt('remote.pwa.files.deleted', 'This file was deleted.');
    const diffs = data.diff ? [data.diff] : (data.diffs || []);
    return diffs.some((diff) => diff && diff.sensitive === true) ? privateText(jt) : '';
  }

  function openWhole(screen, reason) {
    const { params } = screen;
    screen.setFoot({
      id: 'open-file',
      label: jt('remote.pwa.files.openWhole', 'Open the whole file'),
      reason,
      onPress: () => nav.go('file', {
        session_id: params.session_id, path: params.path, changed: true, name: params.backTo?.params?.name, own: params.own, backTo: params.backTo,
      }),
    });
  }

  return createScreen({ state, nav, jt }, (screen, on) => {
    const { doc, params } = screen;
    // With the switch off, the diff the chat already had is all there is to show.
    const showOwn = () => {
      const kept = (Array.isArray(params.own) ? params.own : []).find((item) => item.path_label === params.path);
      screen.show(kept && kept.diff ? renderDiff(doc, kept.diff, jt, { allowWrap: true }) : note(doc, offText(jt), 'files-off'));
      openWhole(screen, offText(jt));
    };
    if (!on) { showOwn(); return; }
    void screen.ask(async () => {
      try {
        return await transport.command('files.change', { session_id: params.session_id, path: params.path });
      } catch (error) {
        if (turnedOff(error)) return null;
        throw error;
      }
    }, (data) => {
      if (!data) { showOwn(); return; }
      if (data.kind === 'other') { screen.show(note(doc, notTextText(jt), 'not-text')); return; }
      screen.show(...diffParts(doc, data));
      openWhole(screen, closedReason(data));
    });
  });
}

module.exports = { createFileView, createChangeView };
