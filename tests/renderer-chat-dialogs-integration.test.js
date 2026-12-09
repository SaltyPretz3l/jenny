// new-test-file: the real dialog primitive with the real Memory and Instructions dialogs, through the Session column's opener (a separate jsdom lane from the unit file)
'use strict';

/* Row 206 wave 7 end to end in jsdom: renderer-chat-dialogs.js builds the real master-detail dialog with the real
   Memory and Instructions dialogs, over fake bridges. Covers the seams the slices were built against separately: the
   page behind is inert, a Forget shows Undo in the footer, agentj.md is edited and saved with the read's fingerprint,
   Esc with a change keeps the dialog, and closing reads the row's count again. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const masterDetail = require('../renderer/inventory/master-detail-dialog');
const memoryDialog = require('../renderer/features/renderer-memory-dialog');
const instructionsDialog = require('../renderer/features/renderer-instructions-dialog');
const instructionsSources = require('../renderer/features/renderer-instructions-sources');
const { createOverlayManager } = require('../renderer/shell/renderer-overlay-manager');
const { createChatDialogs } = require('../renderer/chat/renderer-chat-dialogs');

const FP = 'a'.repeat(64);

function setup() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="appShell"><button id="row" type="button">Memory</button></div></body></html>');
  const win = dom.window;
  win.HTMLElement.prototype.getClientRects = function getClientRects() { return [{}]; };
  const calls = { deleted: [], undone: [], written: [] };
  let agentj = { text: 'Be brief.\n', fingerprint: FP };
  win.jennyShell = {
    chatWorkspace: {
      getSummary: async ({ session_id: sid }) => ({ ok: true, summary: { session_id: sid, environment: { data: { display_path: 'G:\\Work\\app', project_name: 'app' } } } }),
      getInstructionFile: async ({ file }) => (file === 'agentj'
        ? { ok: true, file, name: 'agentj.md', text: agentj.text, truncated: false, size_bytes: agentj.text.length, max_bytes: 8192, modified_at: new Date().toISOString(), fingerprint: agentj.fingerprint }
        : { ok: false, reason: 'file_missing' }),
      writeInstructionFile: async (request) => {
        calls.written.push(request);
        if (request.fingerprint !== agentj.fingerprint) return { ok: false, reason: 'file_changed' };
        agentj = { text: request.text, fingerprint: 'b'.repeat(64) };
        return { ok: true, file: 'agentj', name: 'agentj.md', size_bytes: request.text.length, max_bytes: 8192, modified_at: new Date().toISOString(), fingerprint: agentj.fingerprint, created: false };
      },
    },
    memory: {
      listApproved: async () => ({ memories: [
        { id: 1, title: 'Metric units', lesson_text: 'Use <b>metric</b>.', lesson_kind: 'preference', project_id: '', origin: 'user', always_on: true, status: 'active', created_at: '2026-03-12T10:00:00Z' },
        { id: 2, title: 'Other project', lesson_text: 'x', lesson_kind: 'fact', project_id: 'project_other', status: 'active', created_at: '2026-03-12T10:00:00Z' },
      ].filter((row) => !calls.deleted.includes(row.id) || calls.undone.length) }),
      delete: async (id, projectId, options) => { calls.deleted.push(id); return { deleted: true, undoable: true, operation_id: 'op_1', projectId, options }; },
      undoChange: async (operationId, projectId) => { calls.undone.push([operationId, projectId]); return { status: 'saved' }; },
    },
    personality: { getState: async () => ({ files: { personality: { body: 'Warm and direct.', chars: 16 } } }) },
  };
  win.inventoryMasterDetailDialog = masterDetail;
  win.rendererMemoryDialog = memoryDialog;
  win.rendererInstructionsDialog = instructionsDialog;
  win.rendererInstructionsSources = instructionsSources;
  win.rendererContextPreview = { formatTokens: (n) => String(n), latest: () => null, project: () => ({ detail: null }) };
  win.rendererOverlayManagerController = createOverlayManager({ documentRef: win.document });
  globalThis.rendererOverlayManagerController = win.rendererOverlayManagerController;
  const settings = [];
  const dialogs = createChatDialogs({ windowRef: win, openMemoryInSettings: (memory) => settings.push(['memory', memory.id]) });
  dialogs.configure({ state: { sessions: [{ id: 'sess_a', project_id: 'project_app' }], features: { memory: {} }, backend: { mode: 'local' } }, openSettings: (...args) => settings.push(args) });
  const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const q = (selector) => win.document.querySelector(selector);
  const key = (target, name) => target.dispatchEvent(new win.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  return { dom, win, dialogs, calls, settings, flush, q, key, close: () => { dialogs.dispose(); delete globalThis.rendererOverlayManagerController; win.close(); } };
}

test('the Memory dialog lists this chat’s memories over an inert page, forgets with Undo in its footer, and Edit opens Settings', async (t) => {
  const h = setup();
  t.after(h.close);
  h.q('#row').focus();
  assert.equal(h.dialogs.open('memory', { sessionId: 'sess_a', opener: h.q('#row') }), true);
  await h.flush();
  assert.equal(h.q('#appShell').hasAttribute('inert'), true, 'the page behind cannot be reached');
  const options = [...h.win.document.querySelectorAll('[role="option"]')];
  assert.deepEqual(options.map((el) => el.querySelector('.inv-md-dialog__option-label').textContent), ['Metric units'], 'another project’s memory is not listed');
  assert.match(h.q('.memory-dialog-facts-line').textContent, /^Preference · Everywhere · Saved /);
  assert.match(h.q('.memory-dialog-meta').textContent, /Always on.*Saved by you/);
  assert.equal(h.q('.memory-dialog-text').textContent, 'Use <b>metric</b>.', 'memory text is text');
  h.q('[data-memory-dialog-action="forget"]').click();
  await h.flush();
  assert.deepEqual(h.calls.deleted, [1]);
  assert.match(h.q('.inv-md-dialog__footer-status').textContent, /Forgotten\./);
  h.q('[data-memory-dialog-footer="undo"]').click();
  await h.flush();
  assert.deepEqual(h.calls.undone, [['op_1', undefined]]);
  assert.equal(h.win.document.querySelectorAll('[role="option"]').length, 1, 'the memory is back');
  h.q('[data-memory-dialog-action="edit"]').click();
  await h.flush();
  assert.deepEqual(h.settings.at(-1), ['memory', 1]);
  assert.equal(h.q('#appShell').hasAttribute('inert'), false, 'closing gives the page back');
  assert.equal(h.win.document.activeElement, h.q('#row'), 'focus returns to the row that opened it');
});

test('the Instructions dialog edits agentj.md with the read’s fingerprint, keeps a changed draft on Esc, and offers Reload on file_changed', async (t) => {
  const h = setup();
  t.after(h.close);
  h.dialogs.open('instructions', { sessionId: 'sess_a', opener: h.q('#row') });
  await h.flush();
  const labels = [...h.win.document.querySelectorAll('[role="option"] .inv-md-dialog__option-label')].map((el) => el.textContent);
  assert.deepEqual(labels, ['agentj.md', 'Jenny\u2019s personality'.replace('\u2019', '\'')]);
  assert.match(h.q('.instr-detail-meta').textContent, /^Workspace instructions · about /);
  assert.equal(h.q('.instr-path').textContent, ['G:', 'Work', 'app', 'agentj.md'].join(String.fromCharCode(92)));
  h.q('[data-instr-action="edit"]').click();
  const field = h.q('textarea');
  assert.equal(field.value, 'Be brief.\n');
  assert.equal(h.q('[data-instr-action="save"]').disabled, true, 'Save waits for a change');
  field.value = 'Be brief.\nUse metric.\n';
  field.dispatchEvent(new h.win.Event('input', { bubbles: true }));
  h.key(field, 'Escape');
  assert.ok(h.q('[role="dialog"]'), 'Esc with a change keeps the dialog');
  assert.equal(h.q('textarea').value, 'Be brief.\nUse metric.\n', 'and the draft');
  assert.match(h.q('.instr-unsaved').textContent, /Unsaved changes in agentj\.md/, 'and asks once, in the unsaved bar');
  h.q('[data-instr-action="keep"]').click();
  h.q('[data-instr-action="save"]').click();
  await h.flush();
  assert.deepEqual(h.calls.written.at(-1), { schema_version: 1, session_id: 'sess_a', file: 'agentj', text: 'Be brief.\nUse metric.\n', fingerprint: FP });
  assert.equal(h.q('textarea'), null, 'a save leaves the field');
  assert.equal(h.q('[data-instr-text]').textContent, 'Be brief.\nUse metric.\n');

  // A second save from a stale fingerprint: the draft stays and Reload is offered.
  h.q('[data-instr-action="edit"]').click();
  await h.flush();
  const again = h.q('textarea');
  again.value = 'stale draft';
  again.dispatchEvent(new h.win.Event('input', { bubbles: true }));
  h.win.jennyShell.chatWorkspace.writeInstructionFile = async () => ({ ok: false, reason: 'file_changed' });
  h.q('[data-instr-action="save"]').click();
  await h.flush();
  assert.equal(h.q('textarea').value, 'stale draft');
  assert.match(h.q('[data-instr-note]').textContent, /agentj\.md changed since you opened it\./);
  assert.ok(h.q('[data-instr-action="reload"]'));
});
