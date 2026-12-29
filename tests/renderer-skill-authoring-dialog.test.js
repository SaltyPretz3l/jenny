'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const createDOMPurify = require('dompurify');
const { openSkillAuthoringDialog } = require('../renderer/features/renderer-skill-authoring-dialog');
const segmentedControl = require('../renderer/inventory/segmented-control');
const { initToggleHandlers } = require('../renderer/inventory/toggle-switch');

function makeDom(t) {
  const prevPurify = globalThis.DOMPurify;
  globalThis.DOMPurify = createDOMPurify;
  t?.after?.(() => { globalThis.DOMPurify = prevPurify; });
  const dom = new JSDOM('<!doctype html><body><button id="trigger">Open</button></body>');
  dom.window.DOMPurify = createDOMPurify;
  segmentedControl.initSegmentedHandlers(dom.window.document);
  initToggleHandlers(dom.window.document);
  return dom;
}

test('chat-opened dialog auto-drafts when available, supports Stop, Redraft, validation, and Save with Use toast', async (t) => {
  const dom = makeDom(t);
  const doc = dom.window.document;
  const trigger = doc.getElementById('trigger');
  trigger.focus();

  const calls = { draft: [], cancel: [], save: [], toasts: [], used: [] };
  let draftResolve;
  const shell = {
    skills: {
      prepareDraft: async () => ({
        ok: true,
        chatTitle: 'Fix narrow sidebar wrap',
        scopes: {
          user: { enabled: false, path: '~/.companion/skills', priorCount: 2 },
          project: { available: true, enabled: false, projectId: 'project_jenny', projectName: 'jenny', path: '', priorCount: 0 },
        },
        draftAvailability: { available: true, model: 'qwen4-35b' },
        starter: { name: 'Fix narrow sidebar wrap', command: 'fix-narrow-sidebar-wrap', allowedTools: ['read_file'] },
      }),
      draftFromChat: (req) => {
        calls.draft.push(req);
        if (calls.draft.length === 1) {
          return new Promise((resolve) => { draftResolve = resolve; });
        }
        return Promise.resolve({
          ok: true,
          model: 'qwen4-35b',
          draft: {
            name: 'CSS Narrow Gate',
            command: 'css-narrow-gate',
            description: 'Verify narrow CSS and tests.',
            instructions: '## Steps\n1. Check 240px.\n2. Run tests.',
            allowedTools: ['read_file', 'run_command'],
            autoIndex: false,
          },
        });
      },
      cancelDraft: (id) => { calls.cancel.push(id); draftResolve?.({ ok: false, reason: 'cancelled' }); return { ok: true, cancelled: true }; },
      save: async (payload) => {
        calls.save.push(payload);
        return {
          ok: true,
          scopeActivated: true,
          skill: { id: 'user/css-narrow-gate', scope: 'user', name: payload.draft.name, command: payload.draft.command },
        };
      },
    },
  };

  const resultPromise = openSkillAuthoringDialog({
    windowRef: dom.window,
    documentRef: doc,
    shell,
    sessionId: 'sess-1',
    existingEntries: [{ id: 'bundled/review', scope: 'bundled', name: 'Review', command: 'review' }],
    returnFocusTo: trigger,
    showToastMessage: (msg, opts) => calls.toasts.push({ msg, opts }),
    onUseSkill: (skill) => calls.used.push(skill),
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.draft.length, 1);
  assert.ok(doc.querySelector('[data-sk-draft-bar="drafting"]'), 'auto-draft starts immediately (D3 A)');
  assert.match(doc.querySelector('#sk-scope-note').textContent, /turns Personal skills on \(also enables 2 existing skill/);

  // Stop cancels the first draft cleanly
  doc.querySelector('[data-sk-action="stop-draft"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.cancel.length, 1);
  assert.ok(doc.querySelector('[data-sk-draft-bar="idle"]'));

  // Redraft fills fields
  doc.querySelector('[data-sk-action="redraft"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(doc.querySelector('[data-sk-draft-bar="drafted"]'));
  assert.equal(doc.querySelector('#sk-name').value, 'CSS Narrow Gate');
  assert.equal(doc.querySelector('#sk-command').value, 'css-narrow-gate');

  assert.equal(doc.querySelector('[data-sk-locked-note]'), null);

  // JB-684: the switch is one for every project, and the dialog says so before Save.
  doc.querySelector('[data-inv-segmented="sk-where"] [data-value="project"]').click();
  assert.match(doc.querySelector('#sk-scope-note').textContent, /turns Project skills on for every project/);
  doc.querySelector('[data-inv-segmented="sk-where"] [data-value="user"]').click();

  // Collision check rejects /review
  const cmdInput = doc.querySelector('#sk-command');
  cmdInput.value = 'review';
  cmdInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  doc.querySelector('[data-sk-action="save"]').click();
  assert.match(doc.querySelector('#sk-err-command').textContent, /already used/);
  assert.equal(calls.save.length, 0);

  // Valid command saves with autoIndex: false
  const freshCmdInput = doc.querySelector('#sk-command');
  freshCmdInput.value = 'css-narrow-gate';
  freshCmdInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  doc.querySelector('[data-sk-action="save"]').click();
  const res = await resultPromise;
  assert.equal(res.ok, true);
  assert.equal(calls.save.length, 1);
  assert.equal(calls.save[0].draft.autoIndex, false);
  assert.equal(calls.toasts.length, 1);
  assert.equal(calls.toasts[0].opts.actions?.[0]?.label, 'Use /css-narrow-gate');
  calls.toasts[0].opts.actions[0].onClick();
  assert.equal(calls.used[0].command, 'css-narrow-gate');
});

test('unavailable draft and General chat keep controls disabled-not-hidden with one-line reasons and Escape closes', async (t) => {
  const dom = makeDom(t);
  const doc = dom.window.document;
  const shell = {
    skills: {
      prepareDraft: async () => ({
        ok: true,
        chatTitle: 'Locked chat',
        chatLocked: true,
        scopes: {
          user: { enabled: true, path: '~/.companion/skills', priorCount: 0 },
          project: { available: false, enabled: false, projectId: '', projectName: '', path: '', priorCount: 0 },
        },
        draftAvailability: { available: false, reason: 'chat_locked' },
        starter: { name: 'Locked chat', command: 'locked-chat', allowedTools: [] },
      }),
      save: async () => ({ ok: true }),
    },
  };

  const p = openSkillAuthoringDialog({ windowRef: dom.window, documentRef: doc, shell, sessionId: 'sess-locked' });
  await new Promise((r) => setTimeout(r, 20));
  const bar = doc.querySelector('[data-sk-draft-bar="unavailable"]');
  assert.ok(bar);
  assert.match(bar.textContent, /Offline lockdown/);
  assert.equal(doc.querySelector('[data-action="sk-draft-btn"]').getAttribute('aria-disabled'), 'true');
  // What is saved from a locked chat is no longer behind its lock.
  assert.match(doc.querySelector('[data-sk-locked-note]').textContent, /other chats can load it, also with a cloud model/);
  const projOpt = doc.querySelector('[data-inv-segmented="sk-where"] [data-value="project"]');
  assert.equal(projOpt.disabled, true);
  assert.match(doc.querySelector('#sk-where-reason').textContent, /needs a project with a folder/);

  // Typed edits are not lost to one key: the first Escape goes to Cancel.
  const name = doc.querySelector('#sk-name');
  name.value = 'Typed';
  name.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const escape = () => doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  escape();
  assert.equal(doc.activeElement?.textContent.trim(), 'Cancel');
  escape();
  const res = await p;
  assert.equal(res.cancelled, true);
  assert.equal(doc.querySelector('[data-skill-authoring-backdrop]'), null);
});
