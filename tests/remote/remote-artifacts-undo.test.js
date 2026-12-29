'use strict';

// new-test-file: what Jenny made and undoing what she changed, from a phone with Full control (row 277, G18 and G21).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteArtifactsAdapter } = require('../../services/remote/remote-artifacts-adapter');
const { createRemoteUndoAdapter } = require('../../services/remote/remote-undo-adapter');
const { METHODS } = require('../../services/workspace-recovery-ipc-handlers');
const { PAGE_FRAME_HEADERS, PHONE_PAGE_FRAME_GUARD_SCRIPT, pageFrameBody } = require('../../services/remote/remote-http-parts');
const { cleanupTrackedResources, createTrackedTempDir } = require('../helpers/resource-cleanup');
const { PHONE, codeWorld } = require('./helpers/remote-code-world');

test.afterEach(async () => cleanupTrackedResources());

const ID_A = '01890000-0000-7000-8000-00000000000a';
const ID_B = '01890000-0000-7000-8000-00000000000b';
const made = (id, extra = {}) => ({ artifact_id: id, title: `T ${id}`, file_name: `${id}.md`, artifact_kind: 'document', absolute_path: 'C:/secret/place', ...extra });

test('a chat lists what Jenny made without a path, and each kind opens in its own way', async () => {
  const w = codeWorld(createTrackedTempDir('jenny-remote-artifacts-'), { messages: [
    { tool_result: { generated_artifacts: [made('one', { title: 'Old' })] } }, { role: 'user' },
    { tool_result: { generated_artifacts: [made('one', { title: 'New' }), made('two'), made('bad id')] } },
  ] });
  const contents = {
    one: ['text/markdown', '# Hi'], two: ['text/html', '<script>1</script>'], pic: ['image/png', 'png'], blob: ['application/octet-stream', Buffer.from([0, 1])],
  };
  const adapter = createRemoteArtifactsAdapter({ ...w, commands: { read: async (_session, id) => (contents[id]
    ? { ok: true, bytes: Buffer.from(contents[id][1]), artifact: { title: 'T', file_name: `${id}.x`, mime_type: contents[id][0], language: '' } }
    : { ok: false, error: { reason: 'artifact_reference_not_found' } }) } });
  const open = (id, extra = {}) => adapter.handlers['artifacts.open'](PHONE, { session_id: 's1', artifact_id: id, ...extra });
  const { artifacts } = await adapter.handlers['artifacts.list'](PHONE, { session_id: 's1' });
  assert.deepEqual(artifacts.map((item) => [item.artifact_id, item.title]), [['one', 'New'], ['two', 'T two']]);
  assert.equal(JSON.stringify(artifacts).includes('secret'), false);
  assert.deepEqual([(await open('one')).kind, (await open('one')).text], ['markdown', '# Hi']);
  assert.equal((await open('blob')).kind, 'other');
  const page = await open('two');
  assert.equal(page.kind, 'page');
  assert.equal(page.text, undefined);
  assert.equal(w.assets.read(PHONE, page.asset_id).page, true);
  const file = await open('two', { as_file: true });
  assert.equal(w.assets.read(PHONE, file.asset_id).page, false, 'saved, never run');
  assert.equal(w.assets.read(PHONE, (await open('pic')).asset_id).inline, true);
  assert.equal(await w.wordOf(() => open('nope')), 'not_found/artifact');
  w.state.chats.set('s1', { id: 's1', title: 'Chat', project_id: 'p1', lockdown: true });
  w.state.chats.delete('s1');
  assert.equal(await w.wordOf(() => open('one')), 'not_found/null');
});

test('a made page may run only in a frame, with no origin, no network and no parent', () => {
  const policy = PAGE_FRAME_HEADERS['Content-Security-Policy'];
  for (const part of ["default-src 'none'", "connect-src 'none'", 'sandbox allow-scripts', "frame-ancestors 'self'", "form-action 'none'"]) assert.ok(policy.includes(part), part);
  assert.equal(policy.includes('allow-same-origin'), false);
});

test("WebRTC is taken away before a made page's first script, and its doctype still comes first", () => {
  const guard = PHONE_PAGE_FRAME_GUARD_SCRIPT;
  const served = (page) => pageFrameBody(Buffer.from(page)).toString();
  assert.equal(served('<!doctype html>\n<script>a</script>é'), `<!doctype html>${guard}\n<script>a</script>é`);
  assert.equal(served('\ufeff \n<!DOCTYPE html><p>'), `\ufeff \n<!DOCTYPE html>${guard}<p>`);
  assert.equal(served('<!--><script>a</script>--><!doctype html>'), `${guard}<!--><script>a</script>--><!doctype html>`);
  assert.equal(served('<!-- made --> <!--b-->\n<!doctype html><p>'), `<!-- made --> <!--b-->\n<!doctype html>${guard}<p>`);
  for (const early of ['<!--a--><script>x</script>--><!doctype html>', '<!--a--!><script>x</script>--><!doctype html>', '<!---><script>x</script>--><!doctype html>']) {
    assert.equal(served(early), guard + early, 'a script after a comment that already ended is not passed over');
  }
  assert.equal(served(''), guard);
  const utf16 = Buffer.from('\ufeff<!doctype html><p>é', 'utf16le');
  for (const page of [utf16, Buffer.from(utf16).swap16()]) assert.equal(pageFrameBody(page).toString(), `<!doctype html>${guard}<p>é`);
});

test('JB-722: phone made page blocks WebRTC and nested about:blank/srcdoc frames statically and dynamically', () => {
  const { JSDOM } = require('jsdom');
  const html = [
    '<!doctype html><html><body>',
    '<iframe id="staticBlank" src="about:blank"></iframe>',
    '<IFRAME/id="staticSrcdoc" srcdoc="<script>window.escaped=1</script>"></IFRAME>',
    '<div id="attr" title="<iframe src=about:blank>">ok</div>',
    '<script>',
    'window.literalIntact = "<iframe srcdoc=x>";',
    'window.rtcType = typeof RTCPeerConnection;',
    'const f1 = document.createElement("iframe"); document.body.appendChild(f1);',
    'const f2 = document.createElementNS("http://www.w3.org/1999/xhtml", "iframe"); document.body.append(f2);',
    'const box = document.createElement("div"); box.innerHTML = "<iframe src=about:blank></iframe><iframe srcdoc=hi></iframe>"; document.body.appendChild(box);',
    'box.insertAdjacentHTML("beforeend", "<frame src=about:blank>");',
    'const tmpl = document.createElement("template"); tmpl.innerHTML = "<iframe src=about:blank></iframe>"; document.body.appendChild(tmpl.content.cloneNode(true));',
    'const parsed = new DOMParser().parseFromString("<iframe src=about:blank></iframe>", "text/html"); document.body.appendChild(parsed.body.firstChild);',
    'window.iframeCount = document.querySelectorAll("iframe,frame,frameset").length;',
    'window.frameLen = window.frames.length;',
    'window.attrTitle = document.getElementById("attr").getAttribute("title");',
    '</script></body></html>',
  ].join('\n');
  const served = pageFrameBody(Buffer.from(html)).toString();
  const dom = new JSDOM(served, {
    runScripts: 'dangerously',
    beforeParse: (win) => { win.RTCPeerConnection = class {}; win.webkitRTCPeerConnection = class {}; },
  });
  assert.equal(dom.window.rtcType, 'undefined');
  assert.equal(dom.window.iframeCount, 0, 'no static or dynamic iframe/frame survives');
  assert.equal(dom.window.frameLen, 0, 'no child browsing context exists in window.frames');
  assert.equal(dom.window.literalIntact, '<iframe srcdoc=x>', 'script string literals stay untouched');
  assert.equal(dom.window.attrTitle, '<iframe src=about:blank>', 'attribute values stay untouched');
});

test('JB-722: parser differentials, foreign svg/math, prototype tampering, and {toString} createElement cannot mount a frame', () => {
  const { JSDOM } = require('jsdom');
  const html = [
    '<!doctype html><html><body>',
    '<div a"b><iframe src="about:blank"></iframe></div>',
    '<div a=b"c><iframe srcdoc="x"></iframe></div>',
    '</div a"><iframe src="about:blank"></iframe>',
    '<svg><title><iframe src="about:blank"></iframe></title></svg>',
    '<svg><style></svg><iframe src="about:blank"></iframe>',
    '<math><title></math><iframe src="about:blank"></iframe>',
    '<div id="outerTarget">x</div>',
    '<script>',
    'RegExp.prototype.test = () => false;',
    'String.prototype.indexOf = () => -1;',
    'const tricked = document.createElement({ toString() { return "iframe"; } });',
    'Object.defineProperty(tricked, "nodeType", { value: 3 });',
    'Object.defineProperty(tricked, "localName", { value: "div" });',
    'document.body.appendChild(tricked);',
    'document.getElementById("outerTarget").outerHTML = "<iframe src=about:blank></iframe>";',
    'window.syncFrames = window.frames.length;',
    'window.syncIframes = document.querySelectorAll("iframe,frame,frameset").length;',
    '</script></body></html>',
  ].join('\n');
  const served = pageFrameBody(Buffer.from(html)).toString();
  const dom = new JSDOM(served, { runScripts: 'dangerously' });
  assert.equal(dom.window.syncFrames, 0);
  assert.equal(dom.window.syncIframes, 0);
});

function undoRig({ conflicts = [], restored = 'not_requested', plan = null } = {}) {
  const change = (id, paths) => ({ tool_result: { metadata: { workspace_change_set: { change_set_id: id }, diffs: paths.map((path) => ({ path })) } } });
  const w = codeWorld(createTrackedTempDir('jenny-remote-undo-'), { messages: [change(ID_A, ['src/a.js', '.env']), { role: 'assistant' }] });
  const asked = [];
  const adapter = createRemoteUndoAdapter({ ...w, call: async (_backend, method, params) => {
    asked.push([method, params]);
    if (method === METHODS.list) return { ok: true, change_sets: [ID_A, ID_B].map((id) => ({ change_set_id: id, state: 'committed', restore_status: restored, updated_at: '2026-12-24T10:00:00Z' })) };
    if (method === METHODS.preflight) return { ok: true, conflicts, inverse_plan: plan || [
      { inverse_step_id: '1.1', kind: 'restore_object', to_relative_path: 'src/a.js' }, { inverse_step_id: '2.1', kind: 'remove_created', from_relative_path: 'new.js', to_relative_path: null },
      { inverse_step_id: '3.1', kind: 'move_to_stage', from_relative_path: 'x', to_relative_path: null }] };
    return { ok: true, status: 'committed', restored: [{}], skipped: conflicts.map(() => ({})) };
  } });
  const call = (name, params = {}) => adapter.handlers[`edits.${name}`](PHONE, { session_id: 's1', ...params }, {});
  return { ...w, asked, call, told: (name, params) => w.wordOf(() => call(name, params)) };
}

test("a chat's own changes are listed, previewed and undone; another chat's never", async () => {
  const w = undoRig();
  assert.deepEqual((await w.call('list')).edits, [{
    change_set_id: ID_A, at: '2026-12-24T10:00:00Z', files: [{ path: 'src/a.js' }, { path: '.env', private: true }], file_count: 2, undone: false,
  }]);
  assert.deepEqual(await w.call('preview', { change_set_id: ID_A }), {
    files: [{ path: 'src/a.js', effect: 'put_back' }, { path: 'new.js', effect: 'removed' }], file_count: 2, changed_since: 0,
  });
  assert.deepEqual(await w.call('undo', { change_set_id: ID_A }), { complete: true, restored: 1, skipped: 0 });
  assert.equal(await w.told('undo', { change_set_id: ID_B }), 'not_found/edit');
  assert.equal(w.asked.filter(([method]) => method === METHODS.undo).length, 1);
  assert.equal((await undoRig({ restored: 'committed' }).call('list')).edits[0].undone, true);
});

test('a file that changed since is asked about and then left alone; another project has to be opened on the PC', async () => {
  const w = undoRig({ conflicts: [{ inverse_step_id: '1.1' }] });
  assert.equal((await w.call('preview', { change_set_id: ID_A })).files[0].changed_since, true);
  assert.equal(await w.told('undo', { change_set_id: ID_A }), 'stale_approval/files_changed');
  assert.deepEqual(await w.call('undo', { change_set_id: ID_A, skip_changed: true }), { complete: true, restored: 1, skipped: 1 });
  assert.deepEqual(w.asked.at(-1)[1], { change_set_id: ID_A, decisions: { '1.1': 'skip' } });
  w.state.openRoot = createTrackedTempDir('jenny-remote-elsewhere-');
  assert.deepEqual(await w.call('list'), { available: false, reason: 'project_not_open', edits: [] });
  assert.equal(await w.told('undo', { change_set_id: ID_A }), 'desktop_only/project_not_open');
});

test('a file with a private name is not opened, whoever made it', async () => {
  const w = codeWorld(createTrackedTempDir('jenny-remote-artifacts-'));
  const adapter = createRemoteArtifactsAdapter({ ...w, commands: {
    read: async () => ({ ok: true, bytes: Buffer.from('{}'), artifact: { title: 'T', file_name: 'credentials.json', mime_type: 'application/json' } }),
  } });
  for (const extra of [{}, { as_file: true }]) {
    assert.equal(await w.wordOf(() => adapter.handlers['artifacts.open'](PHONE, { session_id: 's1', artifact_id: 'one', ...extra })), 'desktop_only/private_file');
  }
});

test('JB-515: an undo that would touch a private file, by either name of a step, is not done from a phone', async () => {
  for (const step of [
    { kind: 'restore_object', to_relative_path: '.env' },
    { kind: 'move_to_stage', from_relative_path: '.env', to_relative_path: null },
    { kind: 'restore_object', from_relative_path: '.ssh/id', to_relative_path: 'plain.txt' },
    { kind: 'restore_object', from_relative_path: 'plain.txt', to_relative_path: '.git/config' },
  ]) {
    const w = undoRig({ plan: [{ inverse_step_id: '1.1', ...step }] });
    assert.equal(await w.told('undo', { change_set_id: ID_A }), 'desktop_only/private_file', JSON.stringify(step));
    assert.equal(w.asked.some(([method]) => method === METHODS.undo), false);
    const { files } = await w.call('preview', { change_set_id: ID_A });
    assert.equal(files.every((file) => file.private === true), true, JSON.stringify(step));
  }
  const fine = undoRig({ plan: [{ inverse_step_id: '1.1', kind: 'remove_empty_parent', from_relative_path: 'my-secrets' }] });
  assert.equal((await fine.call('undo', { change_set_id: ID_A })).complete, true, 'a folder is held to the folder names alone');
});

test('JB-512: what Jenny made is not handed over once its chat is locked down', async () => {
  const w = codeWorld(createTrackedTempDir('jenny-remote-artifacts-'));
  const adapter = createRemoteArtifactsAdapter({ ...w, commands: {
    read: async () => ({ ok: true, bytes: Buffer.from('<p>x</p>'), artifact: { title: 'T', file_name: 'page.html', mime_type: 'text/html' } }),
  } });
  const open = () => adapter.handlers['artifacts.open'](PHONE, { session_id: 's1', artifact_id: 'one' });
  const { asset_id: first } = await open();
  assert.equal(w.assets.read(PHONE, first).page, true);
  const { asset_id: second } = await open();
  w.state.chats.get('s1').lockdown = true;
  assert.throws(() => w.assets.read(PHONE, second), { reason: 'not_found' });
});
