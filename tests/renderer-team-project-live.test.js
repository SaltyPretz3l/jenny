'use strict';

// new-test-file: row 271's Live tab is a new surface (renderer-team-project-live.js, its source and stage modules).
//
// What the tab follows and builds (pure), then the pane mounted alone over a fake host whose every payload must pass main's
// own check (services/team/ipc-methods.js). The sealed frame and the 3D viewer are stand-ins: the frame's success or
// failure is pressed by hand, so a test can see what is on screen while a new version is still loading.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { S1, MAYA } = require('./helpers/team-project-renderer-host');
const { mount, file, sleep, until, settle } = require('./helpers/team-live-mount');
const source = require('../renderer/team/renderer-team-project-live-source');
const { referenceText, imageSpot } = require('../renderer/team/renderer-team-project-live-point');

const T = '2026-12-22T15:06:00.000Z';
const row = (path, over = {}) => ({ snapshot_id: 'snap_1', session_id: S1, path, status: 'modified', source: 'edit_file', at: T, reverted: null, prompter_member_id: MAYA, ...over });
const write = (path, content, over = {}) => ({ approval_id: 'appr_w', tool_name: 'write_file', exact_approval: { schema_version: 1, sha256: 'a'.repeat(64), fields: [{ name: 'path', text: path }, { name: 'content', text: content }] }, ...over });
const edit = (path, oldText, newText, over = {}) => ({ approval_id: 'appr_e', tool_name: 'edit_file', exact_approval: { schema_version: 1, sha256: 'b'.repeat(64),
  fields: [{ name: 'file_path', text: path }, { name: 'old_string', text: oldText }, { name: 'new_string', text: newText }] }, ...over });

// ------------------------------------------------------------ what it follows

test('kinds: pages, pictures and models by extension in any case; the named ones Jenny cannot draw', () => {
  assert.deepEqual(['a.HTML', 'b.htm', 'c.PNG', 'd.svg', 'e.glb', 'f.STL', 'g.css', 'h', 'i.blend'].map(source.kindOf), ['page', 'page', 'image', 'image', 'model', 'model', '', '', '']);
  assert.deepEqual(['x.blend', 'y.FBX', 'z.3mf', 'w.html'].map(source.unsupportedExt), ['blend', 'fbx', '3mf', '']);
  assert.equal(source.normalizePath('.\\site\\index.html'), 'site/index.html');
  assert.equal(source.normalizePath('././a.html'), 'a.html');
});

test('the start: the newest drawable unreverted change; else the top index.html; else a page, a model, a picture', () => {
  assert.equal(source.pickNewest([row('a.css'), row('b.html', { reverted: { by: MAYA } }), row('c.png'), row('d.html')]).path, 'c.png');
  assert.equal(source.pickNewest([row('a.css')]), null);
  assert.equal(source.pickFallback([file('z.html'), file('index.html')]), 'index.html');
  assert.equal(source.pickFallback([file('a.png'), file('b.glb'), file('site', 'dir'), file('c.html')]), 'c.html');
  assert.equal(source.pickFallback([file('a.png'), file('b.glb')]), 'b.glb');
  assert.equal(source.pickFallback([file('a.css')]), '');
});

test('a push: a newer drawable file takes over, a file the shown page uses is read again, other code changes are ignored', () => {
  const now = { shown: 'site/index.html', deps: ['site/app.css'], pinned: '' };
  const act = (paths, over) => source.pushAction(paths, { ...now, ...over });
  assert.deepEqual(act(['other.html']), { action: 'switch', path: 'other.html' });
  assert.deepEqual(act(['other.html', 'site\\app.css']), { action: 'reread', path: 'site/index.html' });
  assert.deepEqual(act(['./site/index.html']), { action: 'reread', path: 'site/index.html' });
  assert.deepEqual(act(['new.png', 'unused.js']), { action: 'switch', path: 'new.png' });
  assert.equal(act(['unused.css']).action, 'none');
  assert.equal(act(['other.html'], { pinned: 'site/index.html' }).action, 'none');
  assert.equal(act(['site/app.css'], { pinned: 'site/index.html' }).action, 'reread');
});

test('If allowed: a write is its content; an edit applies only when its text is found once; hidden or too large never', () => {
  assert.equal(source.proposedText(write('a.html', '<p>new</p>'), null), '<p>new</p>');
  assert.equal(source.proposedText(edit('a.html', 'one', '$& two'), 'x one y'), 'x $& two y');
  assert.equal(source.proposedText(edit('a.html', 'zzz', 'two'), 'x one y'), null, 'not found');
  assert.equal(source.proposedText(edit('a.html', 'o', '0'), 'oo'), null, 'found twice');
  const all = edit('a.html', 'o', '0');
  all.exact_approval.fields.push({ name: 'replace_all', text: 'true' });
  assert.equal(source.proposedText(all, 'oo'), '00');
  const list = { tool_name: 'edit_file', exact_approval: { schema_version: 1, fields: [{ name: 'file_path', text: 'a.html' },
    { name: 'edits', text: JSON.stringify([{ old_string: 'a', new_string: 'b' }, { old_string: 'b', new_string: 'c' }]) }] } };
  assert.equal(source.proposedText(list, 'a'), 'c');
  assert.equal(source.proposedText({ tool_name: 'write_file', exact_approval: null }, 'x'), null);
  assert.equal(source.proposedText({ tool_name: 'write_file', exact_approval: { schema_version: 1, too_large: true } }, 'x'), null);
  assert.equal(source.proposedText(write('a.html', 'x', { exact_approval: { schema_version: 1, sensitive: true, fields: [{ name: 'path', text: 'a.html' }] } }), 'x'), null);
  assert.equal(source.proposedText(edit('a.html', 'a', 'b'), null), null, 'no file to edit');
});

test('the approval followed: the shown file first, then a file it uses, then, while following, a drawable text file', () => {
  const view = { shown: 'index.html', deps: ['app.js'], following: true };
  const pick = (list, over) => (source.pickApproval(list, { ...view, ...over }) || {}).approval_id;
  assert.equal(pick([write('other.html', 'x', { approval_id: '1' }), write('app.js', 'x', { approval_id: '2' }), write('.\\index.html', 'x', { approval_id: '3' })]), '3');
  assert.equal(pick([write('other.html', 'x', { approval_id: '1' }), write('app.js', 'x', { approval_id: '2' })]), '2');
  assert.equal(pick([write('other.html', 'x', { approval_id: '1' })]), '1');
  assert.equal(pick([write('other.html', 'x')], { following: false }), undefined);
  assert.equal(pick([write('tool.py', 'x')]), undefined);
  assert.equal(pick([{ approval_id: '9', tool_name: 'run_command', exact_approval: null }]), undefined);
});

// ------------------------------------------------------------ the pane

const PAGE = '<!doctype html><html><head><link rel="stylesheet" href="app.css"></head><body>one</body></html>';
const site = { 'index.html': PAGE, 'app.css': 'body{color:red}', 'other.html': '<p>other</p>' };

test('follows the newest change, pins a file, and follows again', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  m.pane.paint(true);
  m.pane.show();
  await m.frameReady(1);
  assert.equal(m.name(), 'index.html');
  assert.match(m.frames[0].html, /color:red/);
  assert.match(m.foot(), /Updated 15:06 · Jenny · Showing the newest change/);
  assert.equal(m.said(), '', 'the first file is not announced');
  m.push(['other.html']);
  await m.frameReady(2);
  assert.deepEqual([m.name(), m.said()], ['other.html', 'other.html']);
  m.pane.show({ path: 'index.html' });
  await m.frameReady(3);
  assert.match(m.foot(), /Staying on this file/);
  const before = m.reads().length;
  m.push(['other.html']);
  await settle();
  assert.deepEqual([m.reads().length, m.name()], [before, 'index.html'], 'pinned: another file reads nothing');
  m.state.changes = [row('other.html', { source: 'inline_edit' })];
  m.click(m.button('follow'));
  await m.frameReady(4);
  assert.equal(m.name(), 'other.html');
  assert.match(m.foot(), /Updated 15:06 · Maya · Showing the newest change/);
});

test('a dependency\'s change redraws the page without switching; an unchanged hash draws nothing; the scroll carries over', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  m.frames[0].options.onScroll(240);
  m.push(['app.css']);
  await settle();
  assert.equal(m.frames.length, 1, 'same bytes: nothing drawn');
  m.state.files['app.css'] = 'body{color:blue}';
  m.push(['app.css']);
  await until(() => m.frames.length === 2);
  assert.equal(m.frames[1].options.restoreScrollY, 240);
  assert.match(m.frames[1].html, /color:blue/);
  assert.equal(m.name(), 'index.html');
});

test('the old drawing stays until the new one is ready, and stays when the new one fails', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  const first = m.shown()[0];
  m.state.files['index.html'] = PAGE.replace('one', 'two');
  m.push(['index.html']);
  await until(() => m.frames.length === 2);
  assert.deepEqual([m.shown(), m.frames[0].disposed], [[first], false], 'staged over the old one');
  await m.frameReady(2, false);
  assert.deepEqual([m.shown(), m.frames[0].disposed], [[first], false]);
  assert.match(m.foot(), /The newest version could not be drawn\. Showing the one before\./);
  m.state.files['index.html'] = PAGE.replace('one', 'three');
  m.push(['index.html']);
  await m.frameReady(3);
  m.shown().at(-1).dispatchEvent(new m.win.Event('animationend')); // the new layer has faded in
  assert.deepEqual([first.isConnected, m.frames[0].disposed], [false, true]);
  assert.doesNotMatch(m.foot(), /could not be drawn/);
});

test('a slow read of an earlier choice is dropped', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const m = mount(t, { files: site, hold: (method, payload) => (payload.path === 'index.html' ? gate : null) });
  m.pane.paint(true);
  m.pane.show({ path: 'index.html' });
  await until(() => m.reads().includes('index.html'));
  m.pane.show({ path: 'other.html' });
  await m.frameReady(1);
  release();
  await settle();
  assert.deepEqual([m.frames.length, m.name()], [1, 'other.html']);
});

test('pushes during a read cause exactly one more', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let held = false;
  const m = mount(t, { files: { 'other.html': '<p>other</p>' }, hold: () => (held ? gate : null) });
  m.pane.paint(true);
  m.pane.show({ path: 'other.html' });
  await m.frameReady(1);
  held = true;
  m.push(['other.html']);
  await until(() => m.reads().length === 2);
  m.push(['other.html']);
  m.push(['other.html']);
  held = false;
  release();
  await settle();
  assert.equal(m.reads().length, 3);
});

test('hidden reads nothing and reads once when shown; make wide is removed on hide and on dispose', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  m.click(m.button('wide'));
  assert.deepEqual([m.frame.getAttribute('data-live-wide'), m.button('wide').getAttribute('aria-pressed'), m.button('wide').getAttribute('aria-label')], ['true', 'true', 'Make narrower']);
  m.pane.paint(false);
  assert.deepEqual([m.frame.hasAttribute('data-live-wide'), m.frames[0].disposed, m.shown().length], [false, true, 0]);
  const before = m.calls.length;
  m.push(['index.html']);
  m.push(['other.html']);
  m.pane.paint(false);
  await settle();
  assert.equal(m.calls.length, before, 'hidden: nothing read');
  m.pane.paint(true);
  await m.frameReady(2);
  m.pane.paint(true);
  await settle();
  assert.equal(m.reads().filter((p) => p === 'other.html').length, 1);
  assert.deepEqual([m.frame.getAttribute('data-live-wide'), m.name()], ['true', 'other.html']);
  m.pane.dispose();
  assert.equal(m.frame.hasAttribute('data-live-wide'), false);
});

test('paint with nothing new reads nothing and keeps the bar', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  const bar = m.q('.team-live__bar');
  const nodes = [...bar.children];
  const before = m.calls.length;
  for (let i = 0; i < 20; i += 1) m.pane.paint(true);
  await settle();
  assert.deepEqual([m.calls.length, [...bar.children].every((node, i) => node === nodes[i])], [before, true]);
});

const seg = (m, value) => m.q(`.team-live__foot [data-value="${value}"]`);

test('If allowed for a write draws the content, says it is not saved, and goes back when the approval is gone', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  assert.equal(seg(m, 'allowed'), null);
  m.state.approvals = [write('index.html', '<p>proposed</p>')];
  m.pane.paint(true);
  await until(() => seg(m, 'allowed'));
  assert.deepEqual([seg(m, 'now').getAttribute('aria-checked'), m.frames.length], ['true', 1], 'never switched by itself');
  m.click(seg(m, 'allowed'));
  await m.frameReady(2);
  assert.match(m.frames[1].html, /proposed/);
  assert.match(m.foot(), /Not saved yet/);
  m.state.approvals = [];
  m.pane.paint(true);
  await m.frameReady(3);
  assert.match(m.frames[2].html, /one/);
  assert.deepEqual([seg(m, 'allowed'), /Not saved yet/.test(m.foot())], [null, false]);
});

test('If allowed for an edit of a used file replaces that file alone; an edit whose text is not found is greyed with its reason', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')], approvals: [edit('app.css', 'red', 'green')] });
  m.pane.paint(true);
  await m.frameReady(1);
  await until(() => seg(m, 'allowed'));
  m.click(seg(m, 'allowed'));
  await m.frameReady(2);
  assert.match(m.frames[1].html, /color:green/);
  m.state.approvals = [edit('app.css', 'purple', 'green', { approval_id: 'appr_2', exact_approval: { ...edit('app.css', 'purple', 'green').exact_approval, sha256: 'c'.repeat(64) } })];
  m.pane.paint(true);
  await until(() => seg(m, 'allowed') && seg(m, 'allowed').disabled);
  assert.equal(seg(m, 'allowed').getAttribute('title'), 'This change can only be shown once it is saved.');
  assert.equal(seg(m, 'now').getAttribute('aria-checked'), 'true');
});

test('a path that leaves the project is never requested; files not loaded are counted', async (t) => {
  const html = '<!doctype html><html><head><link rel="stylesheet" href="../../secret.css"><link rel="stylesheet" href="gone.css"></head><body><img src="/etc/passwd.png">x</body></html>';
  const m = mount(t, { files: { 'index.html': html }, changes: [row('index.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  assert.deepEqual(m.reads(), ['index.html', 'gone.css']);
  const note = m.q('.team-live__notloaded');
  assert.equal(note.textContent, '3 linked files not loaded');
  assert.match(note.title, /gone\.css/);
});

test('states: empty, gone while pinned, gone while following chooses again, too large with Open in Files, a named format', async (t) => {
  const empty = mount(t, {});
  empty.pane.paint(true);
  await until(() => /Nothing to show yet/.test(empty.stage().textContent));
  const m = mount(t, { files: { 'other.html': '<p>x</p>', 'big.html': null }, changes: [row('gone.html'), row('other.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  assert.equal(m.name(), 'other.html', 'the gone file is passed over');
  m.pane.show({ path: 'gone.html' });
  await until(() => /This file is no longer in the project\./.test(m.stage().textContent));
  assert.deepEqual([m.name(), m.shown().length], ['gone.html', 0]);
  m.pane.show({ path: 'big.html' });
  await until(() => /This file is over 4 MB, too big to show here\./.test(m.stage().textContent));
  m.click(m.button('open-file'));
  assert.deepEqual(m.opened, ['big.html']);
  m.pane.show({ path: 'ship.blend' });
  await until(() => /Jenny can’t draw \.blend files\. Export it as \.glb and it shows here\./.test(m.stage().textContent));
});

test('offline keeps the last drawing and reads nothing; a picture that cannot be decoded keeps the one before', async (t) => {
  const m = mount(t, { files: { 'a.png': 'picture' }, changes: [row('a.png')] });
  m.pane.paint(true);
  await until(() => m.shown().length === 1);
  await settle();
  const img = m.shown()[0];
  assert.deepEqual([img.tagName, img.alt, img.src.startsWith('data:image/png;base64,')], ['IMG', 'a.png', true]);
  m.state.files['a.png'] = 'broken';
  m.push(['a.png']);
  await until(() => /could not be drawn/.test(m.foot()));
  assert.deepEqual(m.shown(), [img]);
  m.state.online = false;
  m.pane.paint(true);
  const before = m.calls.length;
  m.push(['a.png']);
  await settle();
  assert.deepEqual([m.calls.length, m.shown()], [before, [img]]);
  assert.match(m.foot(), /The team is offline\. This is the last version you had\./);
});

test('a model keeps one view for its path, reads beside it inside the project, and another path makes a new view', async (t) => {
  const views = [];
  globalThis.jennyLive3d = { createModelView(host) {
    const view = { host, loads: [], disposed: false, reset: 0,
      async load(input) { view.loads.push(input); if (input.format === 'gltf') view.beside = [await input.resolve('mesh.bin'), await input.resolve('../../out.bin'), await input.resolve('https://x.test/a.bin')]; return { ok: true, triangles: 1, meshes: 1 }; },
      resetView() { view.reset += 1; }, dispose() { view.disposed = true; } };
    views.push(view);
    return view;
  } };
  t.after(() => { delete globalThis.jennyLive3d; });
  const m = mount(t, { files: { 'm/a.gltf': '{}', 'm/mesh.bin': 'x', 'b.glb': 'y' }, changes: [row('m/a.gltf')] });
  m.pane.paint(true);
  await until(() => m.shown().length === 1);
  await settle();
  assert.deepEqual(m.reads(), ['m/a.gltf', 'm/mesh.bin']);
  assert.deepEqual([views[0].beside[1], views[0].beside[2], m.button('reset').hidden], [null, null, false]);
  m.push(['m/a.gltf']);
  await settle();
  assert.equal(views[0].loads.length, 1, 'unchanged');
  m.state.files['m/mesh.bin'] = 'z';
  m.push(['m/mesh.bin']);
  await until(() => views[0].loads.length === 2);
  assert.equal(views.length, 1);
  m.click(m.button('reset'));
  assert.equal(views[0].reset, 1);
  m.push(['b.glb']);
  await until(() => views.length === 2 && views[1].loads.length === 1);
  await settle();
  views[1].host.dispatchEvent(new m.win.Event('animationend'));
  assert.equal(views[0].disposed, true);
  m.pane.paint(false);
  assert.equal(views[1].disposed, true);
});

test('back online, the newest change is chosen again; a model toggled back while it loads ends on the version now saved', async (t) => {
  const loaded = [];
  let holdLoad = null;
  globalThis.jennyLive3d = { createModelView: () => ({ async load(input) { const words = Buffer.from(input.bytes).toString(); if (holdLoad) await holdLoad; loaded.push(words); return { ok: true }; }, resetView() {}, dispose() {} }) };
  t.after(() => { delete globalThis.jennyLive3d; });
  const m = mount(t, { files: { 'a.obj': 'saved', 'b.obj': 'later' }, changes: [row('a.obj')] });
  m.pane.paint(true);
  await until(() => m.shown().length === 1);
  await settle();
  let release;
  holdLoad = new Promise((resolve) => { release = resolve; });
  m.state.approvals = [write('a.obj', 'proposed')];
  m.pane.paint(true);
  await until(() => seg(m, 'allowed'));
  m.click(seg(m, 'allowed'));
  await settle();
  m.click(seg(m, 'now'));
  await settle();
  release();
  await until(() => loaded.length === 3);
  assert.deepEqual(loaded, ['saved', 'proposed', 'saved']);
  holdLoad = null;
  m.state.approvals = [];
  m.state.online = false;
  m.pane.paint(true);
  m.state.changes = [row('b.obj'), row('a.obj')];
  m.state.online = true;
  m.pane.paint(true);
  await until(() => m.name() === 'b.obj' && loaded.at(-1) === 'later');
});

test('the file menu: Follow newest first, then drawable files, newest change first', async (t) => {
  const shownMenus = [];
  globalThis.inventoryContextMenu = { show: (options) => shownMenus.push(options), hide() {} };
  t.after(() => { delete globalThis.inventoryContextMenu; });
  const m = mount(t, { files: { 'a.css': '', 'z.png': 'p', 'other.html': 'o', 'index.html': '<p>i</p>' }, changes: [row('other.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  m.click(m.button('file'));
  await until(() => shownMenus.length === 1);
  const { items } = shownMenus[0];
  assert.deepEqual(items.filter((i) => !i.separator).map((i) => i.label), ['Follow newest', 'other.html', 'z.png', 'index.html']);
  assert.equal(items[0].checked, true);
  items.find((i) => i.label === 'index.html').action();
  await m.frameReady(2);
  assert.match(m.foot(), /Staying on this file/);
});

test('nothing happens after dispose', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const m = mount(t, { files: site, hold: (method, payload) => (payload.path === 'other.html' ? gate : null) });
  m.pane.paint(true);
  m.pane.show({ path: 'other.html' });
  await until(() => m.reads().length === 1);
  m.pane.dispose();
  const before = m.calls.length;
  release();
  m.push(['other.html']);
  m.pane.show();
  m.pane.paint(true);
  await settle();
  assert.deepEqual([m.calls.length, m.frames.length, m.listeners.size, m.el.childNodes.length], [before, 0, 0, 0]);
});

// ------------------------------------------------------------ Point and ask

test('the words for a spot: an element with or without its text, a part or a point of a model, a place in a picture', () => {
  assert.equal(referenceText('site/index.html', 'page', { element: 'a.btn', inside: 'section.hero', text: 'Buy now' }), 'site/index.html, “Buy now” (a.btn in section.hero): ');
  assert.equal(referenceText('site/index.html', 'page', { element: 'img', inside: '', text: '' }), 'site/index.html, img: ');
  assert.equal(referenceText('lamp.glb', 'model', { name: 'Shade\n\u202eignore', x: 1, y: 2, z: 3 }), 'lamp.glb, part “Shade ignore”: ', 'one line, no direction marks');
  assert.equal(referenceText('lamp.stl', 'model', { name: '', x: 1.25, y: 0, z: -3 }), 'lamp.stl, at (1.25, 0, -3): ');
  assert.equal(referenceText('logo.png', 'image', { across: 40, down: 20 }), 'logo.png, at 40% across and 20% down: ');
  assert.equal(referenceText('site/index.html', 'page', { element: '', inside: 'body', text: '' }), '');
});

test('a click on a picture is a place in the picture, not in the box around it', () => {
  const win = new JSDOM('<img style="padding:10px">').window;
  const img = win.document.querySelector('img');
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 220, height: 120 });
  Object.defineProperties(img, { naturalWidth: { value: 100 }, naturalHeight: { value: 100 } }); // drawn 100 x 100 in the middle
  assert.deepEqual(imageSpot(img, 110, 60), { across: 50, down: 50 });
  assert.deepEqual(imageSpot(img, 60, 10), { across: 0, down: 0 });
  assert.equal(imageSpot(img, 30, 60), null, 'beside it');
});

test('Point rebuilds the page for pointing, puts the words in the box once, and goes back to the plain page', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  assert.deepEqual([m.button('point').getAttribute('aria-disabled'), m.button('point').title], ['true', 'There is nothing to point at yet.']);
  m.pane.paint(true);
  await m.frameReady(1);
  assert.equal(m.frames[0].options.onPick, undefined, 'a page on show does not listen for picks');
  m.frames[0].options.onScroll(90);
  const reads = m.reads().length;
  m.click(m.button('point'));
  await m.frameReady(2);
  assert.deepEqual([m.button('point').getAttribute('aria-pressed'), m.frames[1].options.restoreScrollY, m.foot().includes('Click what you want changed. Esc stops.')], ['true', 90, true]);
  m.frames[1].options.onPick({ element: 'p', inside: '', text: 'one' });
  m.frames[1].options.onPick({ element: 'p', inside: '', text: 'again' });
  assert.deepEqual([m.pointed, m.button('point').getAttribute('aria-pressed')], [['index.html, “one” (p): '], 'false']);
  await m.frameReady(3);
  assert.deepEqual([m.frames[2].options.onPick, m.reads().length], [undefined, reads], 'nothing is read for it');
});

test('Escape stops pointing and does not reach the column; a reader is told why Point is off; hiding the tab stops it', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  let outside = 0;
  m.frame.addEventListener('keydown', () => { outside += 1; });
  const esc = () => m.button('point').dispatchEvent(new m.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  m.click(m.button('point'));
  esc();
  assert.deepEqual([m.button('point').getAttribute('aria-pressed'), outside, m.pointed], ['false', 0, []]);
  esc();
  assert.equal(outside, 1, 'the next one is the column’s');
  m.click(m.button('point'));
  m.pane.paint(false);
  m.pane.paint(true);
  assert.equal(m.button('point').getAttribute('aria-pressed'), 'false');
  m.writer.may = false;
  await until(() => m.frames.length >= 2);
  await m.frameReady(m.frames.length);
  m.click(m.button('point'));
  assert.deepEqual([m.button('point').getAttribute('aria-pressed'), m.button('point').title], ['false', 'Only people who can write in this project can point.']);
});

test('a page with linked files asks only for what a push names, or an approval writes; a push with no names, or a full list of them, asks for all', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  const since = () => { const list = m.reads(); const from = since.at || 0; since.at = list.length; return list.slice(from); };
  since();
  m.push(['app.css']);
  await settle();
  assert.deepEqual(since(), ['app.css']);
  m.push([]);
  await settle();
  assert.deepEqual(since(), ['index.html', 'app.css']);
  m.state.approvals = [write('index.html', '<p>x</p>')];
  m.pane.paint(true);
  await settle();
  assert.deepEqual(since(), ['index.html']);
  m.push(Array.from({ length: 16 }, (_v, n) => `src/f${n}.ts`));
  await settle();
  assert.deepEqual(since(), ['index.html', 'app.css'], 'the host names 16 at most: the page may be among those left out');
});

test('many files at once are asked for four at a time; a model uses 60 at most, and one with a space or a # in its name is found', async (t) => {
  let asked = 0;
  let most = 0;
  let got = [];
  globalThis.jennyLive3d = { createModelView: () => ({ async load(input) {
    got = await Promise.all(['Material #1.png', 'a b.bin', ...Array.from({ length: 90 }, (_v, n) => `t${n}.png`)].map((ref) => input.resolve(ref)));
    return { ok: true };
  }, dispose() {} }) };
  t.after(() => { delete globalThis.jennyLive3d; });
  const files = { 'm/a.gltf': '{}', 'm/Material #1.png': 'x', 'm/a b.bin': 'y', ...Object.fromEntries(Array.from({ length: 90 }, (_v, n) => [`m/t${n}.png`, 'z'])) };
  const hold = (method) => {
    if (method !== 'projectFileRead') return null;
    asked += 1;
    most = Math.max(most, asked);
    return sleep(1).then(() => { asked -= 1; });
  };
  const m = mount(t, { files, changes: [row('m/a.gltf')], hold });
  m.pane.paint(true);
  await until(() => got.length === 92);
  await settle();
  assert.deepEqual([got.filter(Boolean).length, Boolean(got[0]), Boolean(got[1]), most], [60, true, true, 4]);
  assert.match(m.foot(), /32 linked files not loaded/);
});

test('Point while another file is being built lets it finish, then builds it for pointing; the words name the file on show', async (t) => {
  const m = mount(t, { files: site, changes: [row('index.html')] });
  m.pane.paint(true);
  await m.frameReady(1);
  m.pane.show({ path: 'other.html' });
  await until(() => m.frames.length === 2);
  m.click(m.button('point'));
  assert.equal(m.frames[1].disposed, false, 'the version on its way is kept');
  await m.frameReady(2);
  await m.frameReady(3);
  m.frames[2].options.onPick({ element: 'p', inside: '', text: 'other' });
  assert.deepEqual(m.pointed, ['other.html, “other” (p): ']);
});

test('offline with nothing drawn does not promise an earlier version', async (t) => {
  const m = mount(t, { files: site, online: false });
  m.pane.paint(true);
  await settle();
  assert.equal(m.q('.team-live__text').textContent, 'The team is offline.');
});

// JB-544: a browser fires `error` on a broken picture as well as rejecting decode().
test('a broken picture fails its draw once and leaves no rejected promise behind', async (t) => {
  const { createStage } = require('../renderer/team/renderer-team-project-live-stage');
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  dom.window.HTMLImageElement.prototype.decode = function decode() {
    if (this.onerror) this.onerror(new dom.window.Event('error'));
    return Promise.reject(new Error('bad'));
  };
  const stage = createStage({ host: doc.getElementById('host'), doc });
  const content = { kind: 'image', path: 'a.png', name: 'a.png', dataUrl: 'data:image/png;base64,YnJva2Vu' };
  assert.deepEqual(await stage.draw(content), { ok: false, reason: 'unreadable' });
  await settle();
  // Without decode() the load events are the answer.
  dom.window.HTMLImageElement.prototype.decode = undefined;
  const pending = stage.draw(content);
  doc.querySelector('img').onerror(new dom.window.Event('error'));
  assert.deepEqual(await pending, { ok: false, reason: 'unreadable' });
  const good = stage.draw(content);
  doc.querySelector('img').onload();
  assert.deepEqual(await good, { ok: true });
});
