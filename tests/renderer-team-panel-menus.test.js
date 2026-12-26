'use strict';

// new-test-file: renderer-team-panel-menus.js is a new module (row 259, C13) and covers secondary Team panel
// context menus (Work tool rows, Project Brain/Decisions, Project Activity links/menus, Channel Attachments)
// because renderer-team-project-brain.test.js (570 lines) and renderer-team-attachments.test.js (589 lines)
// are near the 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const panelMenus = require('../renderer/team/renderer-team-panel-menus');
const activityModule = require('../renderer/team/renderer-team-project-activity');
const brainHarness = require('./helpers/team-project-brain-harness');
const { OTHER, ME, CHAN, flush, message, msgId, openChat } = require('./helpers/team-settings-harness');

function fireContextMenu(win, el, coords = { clientX: 40, clientY: 60 }) {
  const ev = new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, ...coords });
  el.dispatchEvent(ev);
  return ev;
}

function menuItems(doc) {
  return [...doc.querySelectorAll('.inv-context-menu .inv-context-menu-item')].map((el) => ({
    value: el.getAttribute('data-value'),
    label: el.querySelector('.inv-context-menu-label')?.textContent || el.textContent.trim(),
    disabled: el.disabled,
    el,
  }));
}

function installClipboard(win) {
  const copied = [];
  win.jennyShell = { ...(win.jennyShell || {}), clipboard: { writeText: async (text) => { copied.push(text); } } };
  return copied;
}

// ------------------------------------------------------------------ panelMenus core + tool rows

test('panelMenus.copyText uses jennyShell.clipboard, falls back to navigator.clipboard, and fails soft', async () => {
  const dom = new JSDOM('<!doctype html><body></body>');
  const { window } = dom;
  assert.equal(await panelMenus.copyText('', window.document), false);
  assert.equal(await panelMenus.copyText('hello', window.document), false, 'no clipboard available fails soft');

  const navWrites = [];
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { navWrites.push(t); } } });
  assert.equal(await panelMenus.copyText('via nav', window.document), true);
  assert.deepEqual(navWrites, ['via nav']);

  const shellWrites = installClipboard(window);
  assert.equal(await panelMenus.copyText('via shell', window.document), true);
  assert.deepEqual(shellWrites, ['via shell']);
});

test('panelMenus.openMenu prevents default, passes anchorX/Y & restoreFocusTo, and fails soft when menu API absent', () => {
  const dom = new JSDOM('<!doctype html><body><button id="btn">Target</button></body>');
  const { window } = dom;
  const btn = window.document.getElementById('btn');
  const savedInv = globalThis.inventory;
  const savedCtx = globalThis.inventoryContextMenu;
  delete globalThis.inventory;
  delete globalThis.inventoryContextMenu;
  try {
    const ev1 = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 34 });
    assert.equal(panelMenus.openMenu(ev1, [{ value: 'a', label: 'A' }]), false);
    assert.equal(ev1.defaultPrevented, false);

    const shown = [];
    globalThis.inventoryContextMenu = { show: (opts) => { shown.push(opts); } };
    const ev2 = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 34 });
    assert.equal(panelMenus.openMenu(ev2, [{ value: 'a', label: 'A' }], { restoreFocusTo: btn, ariaLabel: 'Custom' }), true);
    assert.equal(ev2.defaultPrevented, true);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].anchorX, 12);
    assert.equal(shown[0].anchorY, 34);
    assert.equal(shown[0].restoreFocusTo, btn);
    assert.equal(shown[0].ariaLabel, 'Custom');
  } finally {
    if (savedInv === undefined) delete globalThis.inventory; else globalThis.inventory = savedInv;
    if (savedCtx === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = savedCtx;
  }
});

test('panelMenus.openToolRowMenu shows Copy selection (when selected), Copy output, and Copy header', async (t) => {
  const dom = new JSDOM('<!doctype html><body><div class="tool-call-row" data-tool-name="read_file"><div class="tool-call-row-header">Read README.md</div><div class="tool-call-row-body"><pre>line 1\nline 2</pre></div></div><div class="tool-call-row" id="emptyRow"><div class="tool-call-row-header">Collapsed tool</div></div></body>');
  const { window } = dom;
  const doc = window.document;
  const saved = { window: globalThis.window, document: globalThis.document, inventoryContextMenu: globalThis.inventoryContextMenu };
  globalThis.window = window;
  globalThis.document = doc;
  globalThis.inventoryContextMenu = require('../renderer/inventory/context-menu');
  t.after(() => {
    globalThis.inventoryContextMenu.hide({ restoreFocus: false });
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
  });
  const copied = installClipboard(window);

  const row = doc.querySelector('.tool-call-row');
  const ev = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 });
  assert.equal(panelMenus.openToolRowMenu(ev, row), true);
  assert.equal(ev.defaultPrevented, true);
  let items = menuItems(doc);
  assert.deepEqual(items.map((i) => [i.value, i.disabled]), [['copy-output', false], ['copy-header', false]]);
  items[0].el.click();
  await flush();
  assert.equal(copied[0], 'line 1\nline 2');

  panelMenus.openToolRowMenu(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }), row);
  menuItems(doc).find((i) => i.value === 'copy-header').el.click();
  await flush();
  assert.equal(copied[1], 'Read README.md');

  // With text selection active -> Copy selection appears first
  doc.getSelection = () => ({ isCollapsed: false, toString: () => 'picked text' });
  panelMenus.openToolRowMenu(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }), row);
  items = menuItems(doc);
  assert.equal(items[0].value, 'copy-selection');
  items[0].el.click();
  await flush();
  assert.equal(copied[2], 'picked text');

  // Collapsed row with no output disables Copy output
  doc.getSelection = () => ({ isCollapsed: true, toString: () => '' });
  panelMenus.openToolRowMenu(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }), doc.getElementById('emptyRow'));
  items = menuItems(doc);
  assert.deepEqual(items.map((i) => [i.value, i.disabled]), [['copy-output', true], ['copy-header', false]]);
});

// ------------------------------------------------------------------ Project Brain: Decision Markdown + right-click menus

test('Project Brain renders Decision body as sanitized Markdown and binds Brief/Decision context menus', async (t) => {
  const savedCtx = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = require('../renderer/inventory/context-menu');
  t.after(() => {
    globalThis.inventoryContextMenu.hide({ restoreFocus: false });
    if (savedCtx === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = savedCtx;
  });

  const mdDec = brainHarness.dec('dec_md', 'Use strict mode', 'Keep **Vite** and `node 22`. <script>bad()</script>', '2026-12-06',
    { source_ref: { kind: 'message', channel_id: brainHarness.CHANNEL, message_id: 'msg_1' } });
  const h = brainHarness.open(t, { answers: {
    projectDecisionsList: brainHarness.listAnswer(7, [mdDec, brainHarness.dec('dec_plain', 'Plain', 'No source.', '2026-12-05')]),
    projectDecisionArchive: brainHarness.written(8, brainHarness.briefIn(3), [mdDec]),
  } });
  await brainHarness.flush();
  const copied = installClipboard(h.win);
  const doc = h.win.document;

  // Decision body rendered through Markdown with sanitization
  const bodyEl = h.q('li[data-decision-id="dec_md"] .team-brain__body');
  assert.ok(bodyEl.classList.contains('chat-bubble-markdown'));
  assert.equal(bodyEl.querySelector('strong').textContent, 'Vite');
  assert.equal(bodyEl.querySelector('code').textContent, 'node 22');
  assert.equal(bodyEl.querySelector('script'), null);

  // Brief right-click (writer): Copy brief + Edit brief
  const briefEl = h.q('.team-brief__text');
  const briefEv = fireContextMenu(h.win, briefEl);
  assert.equal(briefEv.defaultPrevented, true);
  let items = menuItems(doc);
  assert.deepEqual(items.map((i) => i.value), ['copy-brief', 'edit-brief']);
  items[0].el.click();
  await flush();
  assert.equal(copied[0], 'jenny-site is **Jenny’s** public website.');

  fireContextMenu(h.win, briefEl);
  menuItems(doc).find((i) => i.value === 'edit-brief').el.click();
  assert.ok(doc.querySelector('[data-step-modal] #teamBrainField'), 'Edit brief opened editor modal');
  doc.querySelector('[data-step-modal] [data-step-modal-action="cancel"]').click();

  // Decision right-click (writer, with source): Copy decision, Edit, Archive, Jump to source
  const card = h.q('li[data-decision-id="dec_md"]');
  fireContextMenu(h.win, card);
  items = menuItems(doc);
  assert.deepEqual(items.map((i) => i.value), ['copy-decision', 'edit-decision', 'archive-decision', 'jump-source']);
  items.find((i) => i.value === 'copy-decision').el.click();
  await flush();
  assert.equal(copied[1], 'Use strict mode\n\nKeep **Vite** and `node 22`. <script>bad()</script>');

  fireContextMenu(h.win, card);
  menuItems(doc).find((i) => i.value === 'jump-source').el.click();
  assert.deepEqual(h.opened, [{ kind: 'open', teamId: brainHarness.TEAM, channelId: brainHarness.CHANNEL, messageId: 'msg_1' }]);

  fireContextMenu(h.win, card);
  menuItems(doc).find((i) => i.value === 'edit-decision').el.click();
  assert.equal(doc.querySelector('[data-step-modal] #teamBrainTitle').value, 'Use strict mode');
  doc.querySelector('[data-step-modal] [data-step-modal-action="cancel"]').click();

  fireContextMenu(h.win, h.q('li[data-decision-id="dec_md"]'));
  menuItems(doc).find((i) => i.value === 'archive-decision').el.click();
  await brainHarness.flush();
  assert.equal(h.sentOf('projectDecisionArchive').length, 1);

  // Reader: omits Edit brief and Edit/Archive on decisions
  h.brain.dispose();
  const reader = brainHarness.open(t, { admin: false, write: false });
  await brainHarness.flush();
  fireContextMenu(reader.win, reader.q('.team-brief__text'));
  assert.deepEqual(menuItems(reader.win.document).map((i) => i.value), ['copy-brief']);
  fireContextMenu(reader.win, reader.q('li[data-decision-id="dec_mid"]'));
  assert.deepEqual(menuItems(reader.win.document).map((i) => i.value), ['copy-decision']);
  reader.brain.dispose();
});

// ------------------------------------------------------------------ Project Activity: clickable links + right-click menu

test('Project Activity makes conversation titles clickable and opens Copy entry / Open conversation context menu', async (t) => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const { window } = dom;
  const doc = window.document;
  const saved = { window: globalThis.window, document: globalThis.document, inventory: globalThis.inventory, inventoryContextMenu: globalThis.inventoryContextMenu };
  globalThis.window = window;
  globalThis.document = doc;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button') };
  globalThis.inventoryContextMenu = require('../renderer/inventory/context-menu');
  t.after(() => {
    globalThis.inventoryContextMenu.hide({ restoreFocus: false });
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
  });
  const copied = installClipboard(window);
  const opened = [];
  const root = doc.getElementById('root');
  const entries = [
    { seq: 1, at: 1000, kind: 'rule_added', actor_member_id: 'm1', tool_name: 'edit_file', session_id: null },
    { seq: 2, at: 2000, kind: 'conversation_resolved', actor_member_id: 'm1', session_id: 'sess_12345' },
  ];
  const activity = activityModule.createActivity({
    teamId: OTHER,
    projectId: 'project_a',
    call: async () => ({ ok: true, entries, next_cursor: null }),
    nameOf: () => 'Maya',
    conversationTitle: (id) => (id === 'sess_12345' ? 'Release checklist' : ''),
    timeText: () => '10:00',
    errorText: () => 'err',
    onOpenConversation: (sid) => opened.push(sid),
    onChange: () => { root.innerHTML = (activity.rows().activity || {}).body || ''; },
  });
  t.after(() => activity.dispose());
  root.addEventListener('click', (event) => {
    const target = event.target.closest('[data-project-action]');
    if (target) activity.onClick(target);
  });
  await flush();

  const link = root.querySelector('[data-project-action="activity-open"]');
  assert.ok(link, 'conversation title rendered as clickable button');
  assert.equal(link.textContent, 'Release checklist');
  assert.equal(link.dataset.sessionId, 'sess_12345');
  link.click();
  assert.deepEqual(opened, ['sess_12345']);

  const rows = [...root.querySelectorAll('ul.team-set-log > li')];
  // Newest first: rows[0] has session_id, rows[1] does not
  const evWithSession = fireContextMenu(window, rows[0]);
  assert.equal(evWithSession.defaultPrevented, true);
  let items = menuItems(doc);
  assert.deepEqual(items.map((i) => i.value), ['copy-entry', 'open-conversation']);
  items[0].el.click();
  await flush();
  assert.equal(copied[0], 'Maya resolved “Release checklist”.');

  fireContextMenu(window, rows[0]);
  menuItems(doc).find((i) => i.value === 'open-conversation').el.click();
  assert.deepEqual(opened, ['sess_12345', 'sess_12345']);

  fireContextMenu(window, rows[1]);
  items = menuItems(doc);
  assert.deepEqual(items.map((i) => i.value), ['copy-entry']);
});

// ------------------------------------------------------------------ Channel Attachments: right-click on .team-img and .team-file

test('Channel Attachments right-click menu supports View image/Open preview, Copy (non-GIF/text), Download, and Show in folder', async (t) => {
  const ATT = (n) => 'att_' + String(n).padStart(26, '0');
  const PNG = 'data:image/png;base64,iVBORw0KGgo=';
  const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const pngAtt = { id: ATT(1), name: 'shot.png', mime: 'image/png', size_bytes: 1024, kind: 'image' };
  const gifAtt = { id: ATT(2), name: 'wave.gif', mime: 'image/gif', size_bytes: 1024, kind: 'file' };
  const txtAtt = { id: ATT(3), name: 'notes.txt', mime: 'text/plain', size_bytes: 64, kind: 'file' };
  const pdfAtt = { id: ATT(4), name: 'doc.pdf', mime: 'application/pdf', size_bytes: 2048, kind: 'file' };

  const openedViewer = [];
  const savedViewer = globalThis.rendererImageViewerController;
  globalThis.rendererImageViewerController = { open: (arg) => { openedViewer.push(arg); return Promise.resolve(true); } };
  t.after(() => { if (savedViewer === undefined) delete globalThis.rendererImageViewerController; else globalThis.rendererImageViewerController = savedViewer; });

  const { h } = await openChat({
    messages: [message(1, { author: { kind: 'member', member_id: ME }, attachments: [pngAtt, gifAtt, txtAtt, pdfAtt] })],
    answers: {
      chatAttachmentImage: (p) => ({ ok: true, data_url: p.attachment_id === ATT(2) ? GIF : PNG }),
      chatAttachmentCopy: { ok: true },
      chatAttachmentSave: { ok: true, saved: true, folder: 'Downloads' },
      chatAttachmentReveal: { ok: true },
      chatAttachmentText: (p) => (p.peek ? { ok: true, lines: ['first line'] } : { ok: true, text: 'full text body' }),
    },
  });
  t.after(h.restore);
  const copied = installClipboard(h.window);
  const doc = h.window.document;

  // PNG image: View image, Copy, Download
  const pngBtn = h.view.q(`.team-img[data-team-att="${ATT(1)}"]`);
  assert.ok(pngBtn);
  const imgEv = fireContextMenu(h.window, pngBtn);
  assert.equal(imgEv.defaultPrevented, true);
  let items = menuItems(doc);
  assert.deepEqual(items.map((i) => i.value), ['view-image', 'copy', 'download']);
  items.find((i) => i.value === 'view-image').el.click();
  assert.equal(openedViewer.length, 1);

  fireContextMenu(h.window, pngBtn);
  menuItems(doc).find((i) => i.value === 'copy').el.click();
  await flush();
  assert.equal(h.sent('chatAttachmentCopy').length, 1);

  // GIF omits Copy
  const gifBtn = h.view.q(`.team-img[data-team-att="${ATT(2)}"]`);
  fireContextMenu(h.window, gifBtn);
  assert.deepEqual(menuItems(doc).map((i) => i.value), ['view-image', 'download']);

  // Text file: Open preview, Copy, Download; after Download -> Show in folder appears
  const previews = [];
  h.view.q('.team-scroll').addEventListener('team:file-preview', (e) => previews.push(e.detail));
  const txtRow = h.view.q(`.team-file[data-team-att="${ATT(3)}"]`);
  fireContextMenu(h.window, txtRow);
  items = menuItems(doc);
  assert.deepEqual(items.map((i) => i.value), ['open-preview', 'copy', 'download']);
  items.find((i) => i.value === 'open-preview').el.click();
  assert.equal(previews.length, 1);
  assert.equal(previews[0].attachment.id, ATT(3));

  fireContextMenu(h.window, txtRow);
  menuItems(doc).find((i) => i.value === 'copy').el.click();
  await flush();
  assert.equal(copied[0], 'full text body');

  fireContextMenu(h.window, txtRow);
  menuItems(doc).find((i) => i.value === 'download').el.click();
  await flush();
  assert.equal(h.sent('chatAttachmentSave').length, 1);

  // Re-query after redraw: Show in folder is now offered
  const txtRowAfter = h.view.q(`.team-file[data-team-att="${ATT(3)}"]`);
  fireContextMenu(h.window, txtRowAfter);
  items = menuItems(doc);
  assert.deepEqual(items.map((i) => i.value), ['open-preview', 'copy', 'download', 'reveal']);
  items.find((i) => i.value === 'reveal').el.click();
  await flush();
  assert.equal(h.sent('chatAttachmentReveal').length, 1);

  // Non-previewable PDF: Download only (before saving)
  const pdfRow = h.view.q(`.team-file[data-team-att="${ATT(4)}"]`);
  fireContextMenu(h.window, pdfRow);
  assert.deepEqual(menuItems(doc).map((i) => i.value), ['download']);
});
