'use strict';

// new-test-file: the helper panel's behaviour over the real rail and the real chat path handler (links, following, view
// switches, lazy wiring); the controller and rail test files are at the 600-line cap.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const controls = require('../renderer/chat/renderer-subagent-controls');
const { createChatPathOpenController } = require('../renderer/chat/renderer-chat-path-open');
const { createSubagentRail } = require('../renderer/features/renderer-subagent-rail');
const { createSubagentMonitorController } = require('../renderer/chat/renderer-subagent-monitor-controller');

const PAGE = '<!doctype html><html><body><div id="chatView"><div id="stage">'
  + '<div class="chat-thread-shell"><button id="card" data-subagent-open="call-1">Open</button></div>'
  + '<div id="chatTimeline"></div><aside id="subagentInspector" data-chat-node="subagentInspector" hidden></aside></div></div>'
  + '<div id="ideChatDock"></div>'
  + '<aside id="artifactReviewPanel"><div id="preview"></div></aside></body></html>';

const ANSWER = 'Look at `src/a.js:4` and `state.ui.x`.\n\n```\nsrc/pre.js\n```\n';

function reportMessages(tasks) {
  return [{ tool_result: { call_id: 'call-1', metadata: { subagent_batch_report: { status: 'completed', tasks } } } }];
}
const finished = (extra = {}) => reportMessages([{ task_id: 'a', label: 'Survey', status: 'completed', summary: 'Done.', answer: ANSWER, ...extra }]);
const running = (ids = ['a']) => [{ agent_status_steps: ids.map((id, index) => ({ source: 'subagent_batch', toolCallId: 'call-1', childTaskId: id,
  childOrdinal: index + 1, childCount: ids.length, childLabel: `Helper ${id}`, status: 'running', startedAt: 1_000, updatedAt: 1_500 })) }];

const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

function rig(t, { messages = finished(), dock = false, paths = true, extraWin = {}, openIde = null } = {}) {
  const dom = new JSDOM(PAGE, { url: 'https://jenny.local/chat', pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const previous = { window: globalThis.window, document: globalThis.document };
  globalThis.window = win;
  globalThis.document = doc;
  // jsdom has no layout: every element is 300 tall and as long as `metrics.height`.
  const metrics = { height: 1000 };
  Object.defineProperty(win.Element.prototype, 'scrollHeight', { configurable: true, get: () => metrics.height });
  Object.defineProperty(win.Element.prototype, 'clientHeight', { configurable: true, get: () => 300 });
  if (dock) doc.getElementById('ideChatDock').appendChild(doc.getElementById('stage'));
  // The new height (and a probe control) arrive with the paint itself, as they do in a browser.
  const pending = { height: 0, probe: null };
  const keepPlace = (host, place, write) => controls.keepPlace(host, place, () => {
    write();
    if (pending.height) { metrics.height = pending.height; pending.height = 0; }
    if (pending.probe && !pending.probe.isConnected) host.querySelector('.subagent-monitor-body')?.appendChild(pending.probe);
  });
  Object.assign(win, { rendererSubagentControls: { ...controls, keepPlace } }, extraWin);
  const byId = (id) => doc.getElementById(id);
  const state = { ui: { activeView: 'chat', artifactReview: { mode: 'subagents', enabled: true } }, currentSessionId: 's1', workspaceRoot: { path: 'G:/ws' } };
  const calls = { opened: [], events: [], toasts: [], copied: [] };
  win.jennyShell = { ...(win.jennyShell || {}), clipboard: { writeText: async (text) => { calls.copied.push(text); } } };
  win.addEventListener('ide:open-file-at-line', (event) => calls.events.push(event.detail));
  const disposePaths = paths ? createChatPathOpenController({
    windowRef: win, chatTimeline: byId('chatTimeline'), pathRoots: [byId('subagentInspector')], state,
    openIdeFileAtLine: (path, line, column) => { calls.opened.push({ path, line, column }); return openIde ? openIde() : Promise.resolve(true); },
    showToastMessage: (message) => calls.toasts.push(message),
  }).attach() : null;
  const surface = { previewContent: byId('preview') };
  let rail = null;
  if (!dock) {
    rail = createSubagentRail({ state, windowRef: win, dom: { artifactReviewPanel: byId('artifactReviewPanel') },
      openArtifactRail: () => 'subagents', renderArtifactReviewPanel: () => rail.renderSubagentsSurface(surface) });
    rail.bind();
  }
  let current = messages;
  const controller = createSubagentMonitorController({ state, windowRef: win, documentRef: doc, inspector: byId('subagentInspector'),
    getSessionId: () => state.currentSessionId, getMessages: () => current });
  controller.bind();
  t.after(() => {
    controller.dispose(); rail?.dispose(); disposePaths?.(); controls.dispose(); dom.window.close();
    globalThis.window = previous.window; globalThis.document = previous.document;
  });
  const host = () => (dock ? byId('subagentInspector') : byId('preview'));
  const r = {
    win, doc, state, controller, calls, metrics, host,
    body: () => host().querySelector('.subagent-monitor-body'),
    open() { byId('card').click(); },
    childKey: () => host().querySelector('[data-subagent-view]').getAttribute('data-subagent-view'),
    tab(value) { host().querySelector('[data-subagent-view]').dispatchEvent(new win.CustomEvent('inv-segmented-change', { bubbles: true, detail: { value } })); },
    checked: () => host().querySelector('[data-subagent-view] [aria-checked="true"]'),
    grow(height, next) { pending.height = height; if (next) current = next; controller.render({ force: true }); },
    // A control slice C draws: put it in the body and click it.
    press(markup) {
      byId('probe')?.remove();
      r.body().insertAdjacentHTML('beforeend', `<button type="button" id="probe" ${markup}>go</button>`);
      pending.probe = byId('probe');
      pending.probe.click();
    },
    code(text) {
      const note = doc.createElement('div');
      note.className = 'subagent-transcript-note';
      note.innerHTML = `<code>${text}</code>`;
      r.body().appendChild(note);
      return note.querySelector('code');
    },
    answerCode: (text) => [...host().querySelectorAll('.subagent-answer code')].find((el) => el.textContent.trim() === text),
    enter(el) { el.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); },
  };
  return r;
}

for (const dock of [false, true]) {
  describe(`file names in the ${dock ? 'dock aside' : 'panel'}`, () => {
    test('a file name in the report opens once by click and by Enter, with its line', async (t) => {
      const r = rig(t, { dock });
      r.open();
      r.answerCode('src/a.js:4').click();
      await flush();
      assert.deepEqual(r.calls.opened, [{ path: 'src/a.js', line: 4, column: null }]);
      assert.equal(r.calls.events.length, 1, 'answered once');
      r.enter(r.answerCode('src/a.js:4'));
      await flush();
      assert.equal(r.calls.opened.length, 2);
      assert.equal(r.calls.events.length, 2);
    });

    test('code the chat would resolve opens too, column included; property access and <pre> stay inert', async (t) => {
      const r = rig(t, { dock });
      r.open();
      r.code('src/b.js:7:3').click();
      await flush();
      assert.deepEqual(r.calls.opened, [{ path: 'src/b.js', line: 7, column: 3 }]);
      r.answerCode('state.ui.x').click();
      r.host().querySelector('.subagent-answer pre code').click();
      r.code('state.ui.x').click();
      await flush();
      assert.equal(r.calls.events.length, 1);
      assert.deepEqual(r.calls.toasts, []);
    });

    test('an absolute path outside the workspace copies, and a missing file says so, as in the chat', async (t) => {
      const r = rig(t, { dock, openIde: () => Promise.reject(Object.assign(new Error('gone'), { error_code: 'CMP-WORKSPACEFS-0004' })) });
      r.open();
      r.code('C:\\other\\z.js').click();
      await flush();
      assert.deepEqual(r.calls.copied, ['C:\\other\\z.js']);
      r.answerCode('src/a.js:4').click();
      await flush();
      assert.equal(r.calls.toasts.length, 2, 'the copy note and the failure');
      assert.match(r.calls.toasts[1], /file not found/);
    });
  });
}

test('without the chat path handler a file chip still opens through the open-file event', (t) => {
  const r = rig(t, { paths: false });
  r.open();
  r.answerCode('src/a.js:4').click();
  assert.deepEqual(r.calls.events, [{ path: 'src/a.js', line: 4, column: null }]);
});

for (const dock of [false, true]) {
  describe(`following in the ${dock ? 'dock aside' : 'panel'}`, () => {
    test('a running transcript opens at its end, follows new steps, stops when scrolled up and resumes with Jump to latest', (t) => {
      const r = rig(t, { dock, messages: running() });
      r.open();
      assert.equal(r.body().scrollTop, 0, 'the Overview does not follow');
      r.grow(1200);
      assert.equal(r.body().scrollTop, 0);
      r.tab('transcript');
      assert.equal(r.body().scrollTop, 1200, 'the first paint of the tab is at the end');
      r.grow(1500);
      assert.equal(r.body().scrollTop, 1500, 'a new step is followed');
      r.body().scrollTop = 500;
      r.grow(1800);
      assert.equal(r.body().scrollTop, 500, 'scrolled up, it stays');
      r.body().scrollTop = 1470; // 30 px from the end
      r.grow(2000);
      assert.equal(r.body().scrollTop, 2000, 'back near the end, it follows again');
      r.body().scrollTop = 100;
      r.press('data-subagent-jump-latest');
      r.grow(2400);
      assert.equal(r.body().scrollTop, 2400);
    });
  });
}

test('selected text or focus inside an opened row stops the following', (t) => {
  const r = rig(t, { messages: running() });
  r.open();
  r.tab('transcript');
  const range = r.doc.createRange();
  range.selectNodeContents(r.body().querySelector('.subagent-detail-head')); // text the repaint keeps
  r.win.getSelection().removeAllRanges(); // the tab click left a caret
  r.win.getSelection().addRange(range);
  r.grow(1600);
  assert.equal(r.body().scrollTop, 1000, 'selected text: not moved');
  r.win.getSelection().removeAllRanges();
  r.body().scrollTop = 1300;
  const row = '<div role="button" tabindex="0" data-inv-collapsible="row-1" aria-controls="row-1" aria-expanded="true">row</div><div id="row-1"><button type="button" id="inrow">copy</button></div>';
  r.body().insertAdjacentHTML('beforeend', row);
  r.doc.getElementById('inrow').focus();
  assert.equal(r.doc.activeElement.id, 'inrow');
  controls.keepPlace(r.host(), { key: 'k', tab: 'transcript', running: true }, () => {});
  r.body().scrollTop = 1300;
  r.metrics.height = 1600;
  controls.keepPlace(r.host(), { key: 'k', tab: 'transcript', running: true }, () => {});
  assert.equal(r.body().scrollTop, 1300, 'focus in an opened row: not moved');
});

test('a finished transcript opens at the top and does not follow', (t) => {
  const r = rig(t, { messages: finished({ transcript: [{ kind: 'text', text: 'note' }] }) });
  r.open();
  r.body().scrollTop = 700; // the Overview's place
  r.tab('transcript');
  assert.equal(r.body().scrollTop, 0);
  r.body().scrollTop = 700;
  r.grow(1400);
  assert.equal(r.body().scrollTop, 700);
  r.tab('');
  assert.equal(r.body().scrollTop, 700, 'the Overview keeps its own place');
});

test('the paint that finishes a followed transcript still shows its end; later ones do not follow', (t) => {
  const r = rig(t, { messages: running() });
  r.open();
  r.tab('transcript');
  r.grow(1300, finished({ transcript: [{ kind: 'text', text: 'note' }] }));
  assert.equal(r.body().scrollTop, 1300);
  r.grow(1600);
  assert.equal(r.body().scrollTop, 1300);
});

test('two helpers keep their own positions', (t) => {
  const r = rig(t, { messages: running(['a', 'b']) });
  r.open();
  const [first, second] = [...r.host().querySelectorAll('[data-subagent-select]')].map((el) => el.getAttribute('data-subagent-select'));
  r.controller.select(first);
  r.tab('transcript');
  r.body().scrollTop = 120;
  r.controller.back();
  r.controller.select(second);
  r.tab('transcript');
  assert.equal(r.body().scrollTop, 1000, 'the second one is at its end');
  r.body().scrollTop = 340;
  r.controller.back();
  r.controller.select(first);
  assert.equal(r.body().scrollTop, 120);
  r.controller.back();
  r.controller.select(second);
  assert.equal(r.body().scrollTop, 340);
});

test('the Read and Work buttons switch the tab and focus it: a running transcript at its newest step, the Overview at the top', (t) => {
  const r = rig(t, { messages: running() });
  r.open();
  const key = r.childKey();
  r.press(`data-subagent-show-view="${key}" data-view="transcript"`);
  assert.equal(r.checked().getAttribute('data-value'), 'transcript');
  assert.equal(r.doc.activeElement, r.checked());
  assert.equal(r.body().scrollTop, 1000);
  r.body().scrollTop = 600;
  r.press(`data-subagent-show-view="${key}" data-view="overview"`);
  assert.equal(r.checked().getAttribute('data-value'), 'overview');
  assert.equal(r.doc.activeElement, r.checked());
  assert.equal(r.body().scrollTop, 0);
});

test('Try again asks the session source, and the source is told when the transcript is shown', (t) => {
  const seen = { retry: 0, attach: 0, options: null };
  const source = { attach: () => { seen.attach += 1; }, sync: () => {}, detach: () => {}, dispose: () => {}, poke: () => {}, overlay: (model) => model, helpers: () => [], retry: () => { seen.retry += 1; } };
  const r = rig(t, {
    messages: finished({ helper_id: 'helper-1', transcript: [{ kind: 'text', text: 'note' }] }),
    extraWin: { rendererSubagentSessionDetail: { createSessionSource: (options) => { seen.options = options; return source; } }, jennyShell: { subagentControl: {} } },
  });
  r.open();
  assert.ok(seen.attach > 0, 'a settled foreground helper with a helper id is read');
  assert.equal(seen.options.wantsTranscript(), false);
  r.tab('transcript');
  assert.equal(seen.options.wantsTranscript(), true);
  r.tab('');
  assert.equal(seen.options.wantsTranscript(), false);
  r.press(`data-subagent-retry-read="${r.childKey()}"`);
  assert.equal(seen.retry, 1);
});

test('a view button pressed before the routing module has loaded is held and replayed; the transcript module is asked for', async (t) => {
  const loads = [];
  const asked = [];
  const scriptLoaderUtils = { ensureScript: ({ src, isReady }) => new Promise((resolve) => {
    asked.push(src);
    loads.push(() => {
      if (src.endsWith('monitor-host.js')) globalThis.window.rendererSubagentMonitorHost = require('../renderer/chat/renderer-subagent-monitor-host');
      resolve(isReady());
    });
  }) };
  const r = rig(t, { messages: running(), extraWin: { scriptLoaderUtils } });
  r.open();
  assert.ok(asked.includes('renderer/chat/renderer-subagent-monitor-transcript.js'));
  const key = r.childKey();
  r.press(`data-subagent-show-view="${key}" data-view="transcript"`);
  assert.equal(r.checked().getAttribute('data-value'), 'overview', 'held');
  loads.splice(0).forEach((done) => done());
  await flush();
  assert.equal(r.checked().getAttribute('data-value'), 'transcript');
});
