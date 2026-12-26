'use strict';

// One file on a phone with Full control (row 277, Wave 4): its colours, a picture, a PDF, and the plain editor.
// new-test-file: views/file-edit-view.js, views/code-text.js, views/pdf-pages.js and remote-code-colors.js are new
// phone surfaces, and remote-pwa-files.test.js keeps to reading.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createFileView } = require('../../renderer/remote/views/file-view');
const { createFileEditView, moveDrafts } = require('../../renderer/remote/views/file-edit-view');
const { renderCodeText } = require('../../renderer/remote/views/code-text');

const HOSTILE = '<img src=x onerror=alert(1)>';
const settle = () => new Promise((resolve) => { setTimeout(resolve, 15); });
const refusal = (reason, detail) => Object.assign(new Error(detail), { reason, detail });
const CHAT = { session_id: 's1' };
const PROJECT = { project_id: 'p1' };

function page() {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div id="host"></div></div></body>', { pretendToBeVisual: true });
  return { dom, doc: dom.window.document };
}

function rig(createView, {
  params = {}, answers = {}, asset = null, full = true, state = null, shared = null,
} = {}) {
  const { dom, doc } = shared || page();
  let kept = state;
  if (!kept) {
    kept = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
    kept.set({ bootstrap: { projects: [], capabilities: { files: true } }, full: { state: full ? 'on' : 'off' } });
  }
  const calls = [];
  const opened = [];
  const headers = [];
  const assets = [];
  const view = createView({
    state: kept,
    jt,
    env: {},
    transport: {
      async command(operation, given) {
        calls.push([operation, given]);
        return answers[operation] ? answers[operation](given) : {};
      },
      async asset(id) { assets.push(id); return asset(dom.window, id); },
    },
    nav: { go: (...args) => opened.push(args), back() {}, setHeader: (header) => headers.push(header), refresh: async () => {} },
  });
  const host = doc.getElementById('host');
  host.textContent = '';
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const w = {
    dom, doc, state: kept, view, host, calls, opened, headers, assets, all,
    q: (selector) => doc.querySelector(selector),
    asked: (operation) => calls.filter((call) => call[0] === operation).map((call) => call[1]),
    button: (label) => all('button').find((node) => node.textContent === label && !node.closest('[data-leaving]')),
    type(value) {
      const control = doc.querySelector('textarea');
      control.value = value;
      control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    },
  };
  view.mount(host, params);
  return w;
}

// ---- colours ----

test('colours keep every line exactly as it was, whatever it holds', () => {
  const { colorLines } = require('../../renderer/remote/remote-code-colors');
  const nasty = [
    'const a = "unclosed', 'const r = /\'"`/g; // \'', '/* opens', 'still */ let b = `tpl ${x}', 'more \\` end` + 1;',
    'x = \'\'\'', 'inside 😀', '\'\'\' + 1', '<!-- c', '--> <a href="x">don\'t</a>', '```js', 'code', '```', '# head `in` line',
    '', '\t', `${'y'.repeat(2500)}"`, '\\', '"\\', HOSTILE,
  ];
  for (const name of ['a.js', 'a.py', 'a.html', 'a.sql', 'a.md', 'a.yml', 'a.sh', 'a.css', 'a.rs', 'Dockerfile', 'a.bin', '']) {
    const colored = colorLines(nasty, name);
    assert.equal(colored.length, nasty.length, name);
    assert.deepEqual(colored.map((pieces) => pieces.map(([, text]) => text).join('')), nasty, name);
    for (const pieces of colored) for (const [kind] of pieces) assert.match(kind, /^tok-(comment|string|number|keyword|type|function|property|tag|constant|default)$/);
  }
  assert.deepEqual(colorLines([`${'y'.repeat(2500)}"`], 'a.js')[0].map(([kind]) => kind), ['tok-default']);
  assert.deepEqual(colorLines(['"a" 1'], 'a.bin')[0], [['tok-default', '"a" 1']]);
});

test('colours carry comments and long strings over lines, and 200 KB takes well under a second', () => {
  const { colorLines } = require('../../renderer/remote/remote-code-colors');
  const kinds = (lines, name) => colorLines(lines, name).map((pieces) => pieces.filter(([, text]) => text.trim()).map(([kind]) => kind));
  assert.deepEqual(kinds(['/* a', 'const */', 'const'], 'a.js'), [['tok-comment'], ['tok-comment'], ['tok-keyword']]);
  assert.deepEqual(kinds(['`a', 'const`'], 'a.ts'), [['tok-string'], ['tok-string']]);
  assert.deepEqual(kinds(['"""a', 'def', '"""', 'def'], 'a.py'), [['tok-string'], ['tok-string'], ['tok-string'], ['tok-keyword']]);
  assert.deepEqual(kinds(['<!--', 'div -->'], 'a.html'), [['tok-comment'], ['tok-comment']]);
  assert.deepEqual(kinds(['```', 'x', '```', '# H'], 'a.md'), [['tok-string'], ['tok-string'], ['tok-string'], ['tok-keyword']]);
  const one = colorLines(['const n = call(12, true); // why'], 'a.js')[0];
  for (const [kind, text] of [['tok-keyword', 'const'], ['tok-function', 'call'], ['tok-number', '12'], ['tok-constant', 'true'], ['tok-comment', '// why']]) {
    assert.ok(one.some((piece) => piece[0] === kind && piece[1] === text), `${kind} ${text}`);
  }
  const big = Array.from({ length: 4000 }, () => 'const value = call("x", 12) + other; // note /* ');
  const started = Date.now();
  colorLines(big, 'a.js');
  colorLines([`"${'\\'.repeat(1999)}`, `/*${'*'.repeat(1900)}`, `a${' '.repeat(1998)}`], 'a.js');
  assert.ok(Date.now() - started < 1000);
});

test('code text puts colours in as nodes, never markup, and lights the asked line', async () => {
  const { dom, doc } = page();
  let scrolled = 0;
  dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled += 1; };
  const code = renderCodeText(doc, { text: `const a = "${HOSTILE}";\nlet b;\n`, name: 'x.js', jt, line: 2 });
  doc.body.append(code.node);
  assert.equal(code.node.querySelector('.rp-diffmeta').textContent, '2 lines');
  assert.equal(code.node.querySelector('img'), null);
  assert.equal(code.node.querySelectorAll('.rp-line').length, 2);
  assert.equal(code.node.querySelector('.tok.tok-keyword').textContent, 'const');
  assert.equal(code.node.querySelector('.tok.tok-string').textContent, `"${HOSTILE}"`);
  assert.deepEqual([...code.node.querySelectorAll('.rp-line--lit')].map((node) => node.textContent), ['let b;\n']);
  await settle();
  assert.equal(scrolled, 1);
  code.stop();
  const long = renderCodeText(doc, { text: 'const a;\n'.repeat(5001), name: 'x.js', jt });
  assert.equal(long.node.querySelector('.tok'), null);
  long.stop();
});

// ---- reading with Full control ----

const reading = (params, answers = {}, options = {}) => rig(createFileView, {
  params: {
    path: 'src/math.js', name: 'Bike shop', backTo: { route: 'files', params: { session_id: 's1' } }, ...params,
  },
  answers: { 'files.read': () => ({ kind: 'text', text: 'let a;', line_count: 1 }), ...answers },
  ...options,
});

test('a project file has Edit at its foot and never asks the chat\'s change commands', async () => {
  const w = reading(PROJECT, { 'git.status': () => ({ files: [{ path: 'src/math.js' }] }) });
  await settle();
  assert.deepEqual(w.asked('files.read'), [{ project_id: 'p1', path: 'src/math.js' }]);
  assert.deepEqual(w.asked('git.status'), [{ project_id: 'p1' }]);
  assert.deepEqual(w.asked('files.changes'), []);
  assert.deepEqual(w.all('.rp-foot button').map((node) => node.textContent), ['Edit']);
  w.button('Edit').click();
  const [route, given] = w.opened[0];
  assert.equal(route, 'file-edit');
  assert.deepEqual([given.project_id, given.session_id, given.path, given.name, given.backTo.route, given.backTo.params.path],
    ['p1', undefined, 'src/math.js', 'Bike shop', 'file', 'src/math.js']);
  assert.equal(w.headers.at(-1).trailing.getAttribute('data-action'), 'file-more');
});

test('a phone without Full control has no Edit and no more button', async () => {
  const w = reading(CHAT, {}, { full: false });
  await settle();
  assert.equal(w.button('Edit'), undefined);
  assert.equal(w.headers.length, 1);
  assert.ok(w.q('.tok-keyword'), 'colours are for everyone');
});

test('a picture is fetched as a file, never as text, and its address is let go on leaving', async () => {
  const made = [];
  const dropped = [];
  const shared = page();
  shared.dom.window.URL.createObjectURL = (blob) => { made.push(blob.type); return 'blob:one'; };
  shared.dom.window.URL.revokeObjectURL = (url) => dropped.push(url);
  const w = reading({ ...PROJECT, path: 'art/LOGO.PNG' }, {
    'files.get': () => ({ asset_id: 'a1', name: 'LOGO.PNG', size: 10, kind: 'image', mime: 'image/png' }),
  }, { shared, asset: (win) => new win.Blob(['<svg/>']) });
  await settle();
  assert.deepEqual(w.asked('files.read'), []);
  assert.deepEqual(w.asked('files.get'), [{ project_id: 'p1', path: 'art/LOGO.PNG' }]);
  assert.deepEqual(w.assets, ['a1']);
  assert.deepEqual(made, ['image/png']);
  const tap = w.q('.rp-picture__tap');
  assert.equal(tap.querySelector('img').getAttribute('src'), 'blob:one');
  tap.click();
  assert.equal(tap.getAttribute('aria-pressed'), 'true');
  assert.equal(w.button('Edit'), undefined);
  w.view.unmount();
  assert.deepEqual(dropped, ['blob:one']);
});

test('an SVG file is shown without an address of the page (JB-560)', async () => {
  const shared = page();
  shared.dom.window.URL.createObjectURL = () => { throw new Error('a blob address'); };
  const w = reading({ ...PROJECT, path: 'art/LOGO.SVG' }, {
    'files.get': () => ({ asset_id: 'a1', name: 'LOGO.SVG', size: 10, kind: 'image', mime: 'image/svg+xml' }),
  }, { shared, asset: (win) => new win.Blob(['<svg/>']) });
  for (let turn = 0; turn < 50 && !w.q('.rp-picture__tap img')?.src; turn += 1) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.match(w.q('.rp-picture__tap img').getAttribute('src'), /^data:image\/svg\+xml;base64,/);
  w.view.unmount();
});

test('a file that is neither text nor a picture says its size and can be saved to the phone', async () => {
  const shared = page();
  const shares = [];
  Object.assign(shared.dom.window.navigator, { canShare: () => true, share: async (data) => shares.push(data.files[0].name) });
  const w = reading({ ...CHAT, path: 'data.bin' }, {
    'files.read': () => ({ kind: 'other' }),
    'files.changes': () => ({ files: [] }),
    'files.get': () => ({ asset_id: 'a2', name: 'data.bin', size: 2048, kind: 'other', mime: 'application/octet-stream' }),
  }, { shared, asset: (win) => new win.Blob(['xx']) });
  await settle();
  assert.equal(w.q('[data-role="not-shown"]').textContent, 'This kind of file does not open here.');
  assert.equal(w.q('[data-role="file-size"]').textContent, '2 KB');
  w.button('Save to this phone').click();
  await settle();
  assert.deepEqual(shares, ['data.bin']);
});

test('pages of a PDF are drawn one under another, and a broken one says so', async () => {
  const asked = [];
  const rendered = [];
  const shared = page();
  const pdf = {
    numPages: 12,
    getPage: async (number) => ({
      getViewport: ({ scale }) => ({ width: 100 * scale, height: 200 * scale }),
      render: () => { rendered.push(number); return { promise: Promise.resolve(), cancel() {} }; },
    }),
  };
  let destroyed = 0;
  let broken = false;
  shared.dom.window.jennyRemoteChunks = { pdf: { getDocument: (options) => {
    asked.push(options);
    return { promise: broken ? Promise.reject(new Error('password')) : Promise.resolve(pdf), destroy: async () => { destroyed += 1; } };
  } } };
  const open = () => reading({ ...PROJECT, path: 'a.pdf' }, {
    'git.status': () => ({ files: [] }),
    'files.get': () => ({ asset_id: 'a3', name: 'a.pdf', size: 3, kind: 'pdf', mime: 'application/pdf' }),
  }, { shared, asset: (win) => Object.assign(new win.Blob(['pdf']), { arrayBuffer: async () => new ArrayBuffer(3) }) });
  const w = open();
  await settle();
  assert.equal(asked[0].isEvalSupported, false);
  assert.equal(asked[0].disableFontFace, true);
  assert.equal(asked[0].useSystemFonts, false);
  assert.equal(w.q('[data-role="pdf-pages"]').textContent, '12 pages');
  assert.equal(w.all('.rp-pdf__page').length, 12);
  assert.equal(rendered.length, 10, 'without IntersectionObserver, the first ten');
  assert.equal(w.all('canvas').length, 10);
  assert.ok(w.button('Save to this phone'));
  w.view.unmount();
  assert.equal(destroyed, 1);
  broken = true;
  const bad = open();
  await settle();
  assert.equal(bad.q('[data-role="pdf-problem"]').textContent, 'This PDF cannot be opened here.');
  assert.ok(bad.button('Save to this phone'));
});

// ---- the editor ----

const opened = (text = 'one\ntwo\n', version = 'v1') => () => ({ path: 'a.js', kind: 'text', text, version });
const editor = (target = PROJECT, answers = {}, options = {}) => rig(createFileEditView, {
  params: { ...target, path: 'src/a.js', backTo: { route: 'file', params: {} } },
  answers: { 'files.open': opened(), 'files.save': () => ({ version: 'v2' }), ...answers },
  ...options,
});

test('the editor saves what was typed for a chat and for a project, once for a double tap', async () => {
  for (const target of [CHAT, PROJECT]) {
    const w = editor(target);
    await settle();
    assert.deepEqual(w.headers[0], { title: 'a.js', sub: 'Editing' });
    const control = w.q('textarea');
    assert.equal(control.value, 'one\ntwo\n');
    for (const [name, value] of [['spellcheck', 'false'], ['autocapitalize', 'off'], ['autocorrect', 'off'], ['wrap', 'off']]) assert.equal(control.getAttribute(name), value, name);
    assert.equal(w.button('Save').disabled, true);
    assert.equal(w.button('Discard').disabled, true);
    w.type('one\nTWO\n');
    assert.equal(w.q('[data-role="edit-state"]').textContent, 'Not saved');
    w.button('Save').click();
    w.button('Save').click();
    await settle();
    assert.deepEqual(w.asked('files.save'), [{ ...target, path: 'src/a.js', version: 'v1', text: 'one\nTWO\n' }]);
    assert.equal(w.button('Save').disabled, true);
    assert.equal(w.q('[data-role="edit-state"]').textContent, '');
    assert.equal(w.q('[data-role="toast"]').textContent, 'Saved');
    w.view.unmount();
  }
});

test('typing done while a save runs stays not saved and goes with the new version', async () => {
  let finish;
  const w = editor(PROJECT, { 'files.save': () => new Promise((resolve) => { finish = resolve; }) });
  await settle();
  w.type('first');
  w.button('Save').click();
  w.type('second');
  finish({ version: 'v2' });
  await settle();
  assert.equal(w.q('textarea').value, 'second');
  assert.equal(w.q('[data-role="edit-state"]').textContent, 'Not saved');
  w.button('Save').click();
  assert.deepEqual(w.asked('files.save')[1], { project_id: 'p1', path: 'src/a.js', version: 'v2', text: 'second' });
});

test('over 200 KB nothing is sent, and a failed save keeps everything', async () => {
  const w = editor(PROJECT, { 'files.save': () => { throw refusal('not_reachable', 'folder'); } });
  await settle();
  w.type('é'.repeat(103000));
  w.button('Save').click();
  await settle();
  assert.deepEqual(w.asked('files.save'), []);
  assert.equal(w.q('[data-role="notice"]').textContent, 'This file is too big for that here. Use your PC.');
  w.type('kept');
  w.button('Save').click();
  await settle();
  assert.equal(w.q('[data-role="notice"]').textContent, 'Your PC cannot open this project\'s folder right now.');
  assert.equal(w.q('textarea').value, 'kept');
  assert.equal(w.button('Save').disabled, false);
});

test('a file changed on the PC is never overwritten: Keep editing keeps the text, Read it again drops it', async () => {
  let server = opened();
  const w = editor(PROJECT, {
    'files.open': () => server(),
    'files.save': () => { throw refusal('stale_approval', 'file_changed'); },
  });
  await settle();
  w.type('mine');
  w.button('Save').click();
  await settle();
  assert.equal(w.q('[role="dialog"] h2').textContent, 'The file changed on your PC since you opened it.');
  w.button('Keep editing').click();
  assert.equal(w.q('textarea').value, 'mine');
  server = () => { throw refusal('not_reachable', 'folder'); };
  w.button('Save').click();
  await settle();
  w.button('Read it again').click();
  await settle();
  assert.equal(w.q('textarea').value, 'mine', 'a read that fails drops nothing');
  assert.ok(w.button('Read it again'), 'the sheet stays');
  server = opened('theirs', 'v9');
  w.button('Read it again').click();
  await settle();
  assert.equal(w.q('textarea').value, 'theirs');
  assert.equal(w.q('[data-role="edit-state"]').textContent, '');
  assert.equal(w.asked('files.save').length, 2);
  // Read again, it may no longer be a file for this editor: then the field and the foot go.
  server = () => ({ kind: 'other' });
  w.type('mine again');
  w.button('Save').click();
  await settle();
  w.button('Read it again').click();
  await settle();
  assert.ok(w.q('[data-role="not-editable"]'));
  assert.equal(w.q('.rp-foot'), null);
  // What was typed is not lost with it.
  assert.equal(w.q('textarea').value, 'mine again');
  assert.equal(w.q('textarea').readOnly, true);
  w.button('Discard').click();
  assert.equal(w.q('textarea'), null);
});

test('typed text is there when the file no longer opens, and goes along when the file or its folder gets another name', async () => {
  const first = editor();
  await settle();
  first.type('half done');
  first.view.unmount();
  const gone = editor(PROJECT, { 'files.open': () => { throw refusal('not_found', 'no_file'); } }, { state: first.state });
  await settle();
  assert.equal(gone.q('[data-role="typed-before"] textarea').value, 'half done');
  const { path: from } = first.asked('files.open')[0];
  const folder = from.split('/')[0];
  moveDrafts(first.state, { session_id: 'other' }, from, 'x.js');
  moveDrafts(first.state, PROJECT, folder, 'moved');
  const params = { ...PROJECT, path: `moved${from.slice(folder.length)}`, backTo: { route: 'file', params: {} } };
  const later = editor(PROJECT, {}, { state: first.state, params });
  await settle();
  assert.equal(later.q('textarea').value, 'half done');
});

test('unsaved text survives leaving, keeps the version it was based on, and Discard asks once', async () => {
  const first = editor();
  await settle();
  first.type('half done');
  first.view.unmount();
  const back = editor(PROJECT, { 'files.open': opened('changed there', 'v5') }, { state: first.state });
  await settle();
  assert.equal(back.q('textarea').value, 'half done');
  assert.equal(back.q('[data-role="edit-state"]').textContent, 'Not saved');
  back.button('Save').click();
  await settle();
  assert.equal(back.asked('files.save')[0].version, 'v1');
  back.view.unmount();
  const other = editor(CHAT, {}, { state: first.state });
  await settle();
  assert.equal(other.q('textarea').value, 'one\ntwo\n', 'kept by target and path');
  other.view.unmount();
  const again = editor(PROJECT, {}, { state: first.state });
  await settle();
  again.type('something');
  again.button('Discard').click();
  assert.equal(again.q('textarea').value, 'something');
  again.all('[role="dialog"] button').find((node) => node.textContent === 'Discard').click();
  await settle();
  assert.equal(again.q('textarea').value, 'one\ntwo\n');
  assert.equal(again.button('Save').disabled, true);
});

test('only ten files keep their unsaved text, the oldest going first', async () => {
  const shared = page();
  let state = null;
  const at = async (number) => {
    const w = rig(createFileEditView, { params: { ...PROJECT, path: `f${number}` }, answers: { 'files.open': opened() }, shared, state });
    state = w.state;
    await settle();
    return w;
  };
  for (let number = 0; number < 11; number += 1) {
    const w = await at(number);
    w.type(`text ${number}`);
    w.view.unmount();
  }
  assert.equal((await at(0)).q('textarea').value, 'one\ntwo\n');
  assert.equal((await at(1)).q('textarea').value, 'text 1');
});

test('Tab puts in the file\'s own indent', async () => {
  for (const [text, indent] of [['a\n\tb', '\t'], ['/**\n * x\n */\n    b', '    '], ['plain', '  ']]) {
    const w = editor(PROJECT, { 'files.open': opened(text) });
    await settle();
    const control = w.q('textarea');
    control.setSelectionRange(0, 0);
    w.button('Tab').click();
    assert.equal(control.value, `${indent}${text}`);
    assert.equal(w.button('Save').disabled, false);
    w.view.unmount();
  }
});

test('a file that cannot be edited here says why, and untrusted text stays text', async () => {
  for (const [kind, words] of [['other', 'This file cannot be edited here. Edit it on your PC.'],
    ['mixed_line_ends', 'This file mixes two kinds of line ends. Edit it on your PC.']]) {
    const w = editor(PROJECT, { 'files.open': () => ({ path: 'src/a.js', kind }) });
    await settle();
    assert.equal(w.q('[data-role="not-editable"]').textContent, words);
    assert.equal(w.q('textarea'), null);
    assert.equal(w.q('.rp-foot'), null);
    w.view.unmount();
  }
  const hostile = editor(PROJECT, { 'files.open': opened(`</textarea>${HOSTILE}`) });
  await settle();
  assert.equal(hostile.q('textarea').value, `</textarea>${HOSTILE}`);
  assert.equal(hostile.q('img'), null);
});
