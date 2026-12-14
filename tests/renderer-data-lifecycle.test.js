'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const utils = require('../renderer/features/renderer-data-lifecycle-utils');

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('data lifecycle UI utilities produce bounded summary copy', () => {
  assert.equal(utils.formatCount(1, 'chat', 'chats'), '1 chat');
  assert.equal(utils.formatCount(2, 'chat', 'chats'), '2 chats');
  assert.equal(utils.formatBytes(1536), '1.5 KB');
  assert.deepEqual(utils.normalizeOverview({
    ok: true,
    counts: { chats: -1, attachments: 2, memory: 3, workspace: 4 },
    workspace: { available: true, name: 'Project' },
    appearance: { paletteId: 'paper' },
  }), {
    chats: 0,
    attachments: 2,
    memory: 3,
    workspace: 4,
    workspaceAvailable: true,
    workspaceName: 'Project',
    defaultArchiveRoot: '',
    appearance: { paletteId: 'paper' },
  });
});

// Both surfaces are self-initialising scripts that read their dependencies from the page globals, so the
// harness gives each a JSDOM window as its global, as index.html / uninstall.html do, and evaluates the source in it.
function boot(file, html, globals) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/' });
  Object.assign(dom.window, {
    inventoryActionButton: require('../renderer/inventory/action-button'),
    inventoryTextField: require('../renderer/inventory/text-field'),
    inventoryToggleSwitch: require('../renderer/inventory/toggle-switch'),
    inventoryProgressBar: require('../renderer/inventory/progress-bar'),
    dataLifecycleUtils: utils,
    rendererAsyncFence: require('../renderer/shared/async-fence'),
    stringUtils: require('../shared/string-utils'),
  }, globals);
  dom.window.eval(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'));
  return dom;
}

const OVERVIEW = { ok: true, counts: { chats: 2, attachments: 1, memory: 1, workspace: 3 }, workspace: { available: true, name: 'Project' } };
const REVIEW = { ok: true, reviewId: 'review-1', itemCount: 3, totalBytes: 10, scope: 'the .jenny folder', workspace: { id: 'w1', name: 'Project', fileCount: 3, totalBytes: 10, topFolders: [] } };
const mojibake = /\u00c2/;
const click = (dom, el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

async function bootAssistant(t, uninstall) {
  const dom = boot('renderer/uninstall/renderer-uninstall-assistant.js', '<!doctype html><body><div id="dataLifecycleAssistant"></div></body>', {
    jennyUninstall: { getOverview: async () => OVERVIEW, onProgress: () => () => {}, previewWorkspaceArchive: async () => REVIEW, ...uninstall },
  });
  t.after(() => dom.window.close());
  await settle();
  const host = dom.window.document.getElementById('dataLifecycleAssistant');
  const act = async (action) => {
    const target = host.querySelector(`[data-action="${action}"]`);
    assert.ok(target, `control [data-action="${action}"] renders`);
    click(dom, target);
    await settle();
  };
  const toggle = (id, checked) => host.dispatchEvent(new dom.window.CustomEvent('inv-toggle-change', { detail: { id, checked } }));
  return { dom, host, act, toggle };
}

test('assistant markup has no raw controls', () => {
  const { document } = new JSDOM(fs.readFileSync(path.join(__dirname, '..', 'uninstall.html'), 'utf8')).window;
  assert.equal(document.querySelectorAll('button, input, select, textarea').length, 0);
});

test('the assistant leads with the outcome, asks for the typed confirmation, and prints no stray characters', async (t) => {
  const { host, act } = await bootAssistant(t, {});
  assert.equal(host.querySelector('h1').textContent, 'Before Jenny leaves this device');
  const copy = [...host.querySelectorAll('h2, [data-action]')].map((node) => node.textContent);
  for (const heading of ['Keep a recoverable archive', 'Remove app only and leave Jenny data in place', 'Permanently remove everything']) {
    assert.ok(copy.includes(heading), heading);
  }
  assert.doesNotMatch(host.textContent, mojibake);
  await act('review-archive');
  assert.doesNotMatch(host.textContent, mojibake);
  await act('back');
  await act('review-permanent');
  assert.equal(host.querySelector('#permanentConfirmation').placeholder, 'REMOVE JENNY');
  assert.doesNotMatch(host.textContent, mojibake);
});

test('an overview that is not ok lands on the error view', async (t) => {
  for (const overview of [{ ok: false }, null]) {
    const { host } = await bootAssistant(t, { getOverview: async () => overview });
    assert.ok(host.querySelector('.data-lifecycle-result--error'), JSON.stringify(overview));
    assert.equal(host.querySelector('[data-action="review-archive"]'), null);
  }
});

test('the workspace is off by default, reviewed once per attempt, and the review id travels with the archive', async (t) => {
  const payloads = [];
  let previews = 0;
  const { host, act, toggle } = await bootAssistant(t, {
    previewWorkspaceArchive: async () => ({ ...REVIEW, reviewId: `review-${++previews}` }),
    prepareRemoval: async (payload) => { payloads.push(payload); return { ok: false, error: { reason: 'stop' } }; },
  });
  await act('review-archive');
  await act('archive-remove');
  assert.equal(payloads[0].archive.includeWorkspace, false, 'a plain attempt leaves the workspace out');
  assert.equal(previews, 0);
  await act('retry-archive');
  toggle('include-workspace', true);
  await act('archive-remove');
  assert.equal(previews, 1, 'the first click reviews the scope');
  assert.equal(payloads.length, 1, 'and removes nothing');
  await act('archive-remove');
  assert.equal(payloads[1].archive.includeWorkspace, true);
  assert.equal(payloads[1].archive.workspaceReviewId, 'review-1', 'the second click carries the reviewed scope');
  await act('retry-archive');
  await act('archive-remove');
  assert.equal(previews, 2, 'a retry reviews the scope again');
  await act('archive-remove');
  assert.equal(payloads[2].archive.workspaceReviewId, 'review-2');
  assert.equal(host.querySelector('.data-lifecycle-result--error') !== null, true);
});

test('a retry after a failed archive does not keep the passphrase, and Change destination leaves the error view for the archive view', async (t) => {
  const payloads = [];
  const { host, act } = await bootAssistant(t, {
    prepareRemoval: async (payload) => { payloads.push(payload); return { ok: false, error: { reason: 'stop' } }; },
    chooseArchiveDestination: async () => ({ ok: true, destinationRoot: 'D:\\Elsewhere' }),
  });
  await act('review-archive');
  host.querySelector('#archivePassphrase').value = 'correct horse battery';
  await act('archive-remove');
  assert.equal(payloads[0].archive.passphrase, 'correct horse battery');
  await act('retry-archive');
  assert.equal(host.querySelector('#archivePassphrase').value, '', 'the passphrase is not remembered');
  await act('archive-remove');
  assert.ok(host.querySelector('.data-lifecycle-result--error'));
  await act('change-destination');
  assert.ok(host.querySelector('[data-action="archive-remove"]'), 'the archive view is back');
  assert.equal(host.querySelector('.data-lifecycle-result--error'), null);
  assert.ok(host.textContent.includes('D:\\Elsewhere'));
});

test('JB-006: a declined plain-archive warning returns the assistant to the archive view, and an unpicked folder asks for Change destination', async (t) => {
  const answers = [{ ok: true, status: 'canceled' }, { ok: false, error: { reason: 'destination_not_chosen' } }];
  const { host, act } = await bootAssistant(t, { prepareRemoval: async () => answers.shift() });
  await act('review-archive');
  await act('plain');
  await act('archive-remove');
  assert.equal(host.querySelector('.data-lifecycle-result--error'), null, 'a cancel is not an error');
  assert.ok(host.querySelector('[data-action="archive-remove"]'), 'the archive view is back');
  await act('archive-remove');
  assert.ok(host.querySelector('.data-lifecycle-result--error'));
  assert.match(host.textContent, /Choose the archive folder again with Change destination/);
  assert.ok(host.querySelector('[data-action="change-destination"]'));
});

const CANDIDATE = { archivePath: 'D:\\Archives\\jenny-1', fingerprint: 'fp-1', createdAt: '2026-10-01', encrypted: false, counts: { entries: 2, bytes: 2048 } };

async function bootSettings(t, shell, { storage = {} } = {}) {
  const dom = boot('renderer/features/renderer-data-lifecycle.js',
    '<!doctype html><body><div id="dataLifecycleSettingsMount"></div></body>', {
      jennyShell: { dataLifecycle: {
        getOverview: async () => OVERVIEW,
        findRestoreCandidates: async () => ({ ok: true, freshProfile: false, candidates: [CANDIDATE] }),
        onProgress: () => () => {},
        syncPortablePreferences: async () => {},
        ...shell,
      } },
    });
  t.after(() => dom.window.close());
  for (const [key, value] of Object.entries(storage)) dom.window.localStorage.setItem(key, value);
  await settle();
  await settle();
  const { document } = dom.window;
  const act = async (action) => {
    const target = document.querySelector(`[data-action="${action}"]`);
    assert.ok(target, `control [data-action="${action}"] renders`);
    click(dom, target);
    await settle();
    await settle();
  };
  const status = () => document.getElementById('dataLifecycleSettingsStatus').textContent;
  const modalStatus = () => document.getElementById('dataLifecycleModalStatus')?.textContent;
  return { dom, document, act, status, modalStatus };
}

test('the archive modal leads with encrypted, keeps readable plain behind Advanced with its warning, and starts with the workspace off', async (t) => {
  const created = [];
  const { document, act } = await bootSettings(t, { createArchive: async (options) => { created.push(options); return { ok: true }; } });
  assert.doesNotMatch(document.body.textContent, mojibake);
  assert.match(document.body.textContent, /Preferences included · 1 memory store/);
  await act('settings-create-archive');
  const modal = document.querySelector('.data-lifecycle-modal');
  assert.equal(modal.querySelector('[data-action="modal-mode-encrypted"]').textContent, 'Encrypted (recommended)');
  assert.equal(modal.querySelector('[data-action="modal-mode-encrypted"]').getAttribute('aria-pressed'), 'true');
  const advanced = modal.querySelector('details.data-lifecycle-advanced');
  assert.equal(advanced.open, false);
  assert.equal(advanced.querySelector('summary').textContent, 'Advanced');
  assert.equal(advanced.querySelector('[data-action="modal-mode-plain"]').textContent, 'Use readable plain archive');
  assert.match(advanced.querySelector('.data-lifecycle-privacy-warning').textContent, /Plain archives have no password protection/);
  assert.equal(modal.querySelector('[data-inv-toggle="settings-archive-workspace"]').getAttribute('aria-checked'), 'false');
  assert.doesNotMatch(modal.textContent, mojibake);
  await act('modal-mode-plain');
  await act('modal-create-archive');
  assert.equal(created[0].encrypted, false);
  assert.equal(created[0].includeWorkspace, false);
});

test('Restore workspace data is offered only when a workspace is current', async (t) => {
  const withWorkspace = await bootSettings(t, {});
  assert.ok(withWorkspace.document.querySelector('[data-action="settings-restore-workspace"]'));
  const without = await bootSettings(t, { getOverview: async () => ({ ok: true }) });
  assert.equal(without.document.querySelector('[data-action="settings-restore-workspace"]'), null);
});

test('a workspace archive reviews its scope first, then sends the reviewed id once, and a failure does not leave the modal busy', async (t) => {
  const created = [];
  let previews = 0;
  const { dom, document, act, modalStatus } = await bootSettings(t, {
    previewWorkspaceArchive: async () => ({ ...REVIEW, reviewId: `review-${++previews}` }),
    createArchive: async (options) => { created.push(options); return { ok: false, error: { reason: 'disk' } }; },
  });
  await act('settings-create-archive');
  click(dom, document.querySelector('[data-inv-toggle="settings-archive-workspace"]'));
  await act('modal-create-archive');
  assert.equal(previews, 1);
  assert.equal(created.length, 0, 'the first click only reviews');
  assert.match(modalStatus(), /Click Create archive again to approve this exact scope/);
  await act('modal-create-archive');
  assert.equal(created[0].workspaceReviewId, 'review-1');
  assert.equal(created[0].includeWorkspace, true);
  assert.match(modalStatus(), /Archive failed safely: disk/);
  await act('modal-create-archive');
  assert.equal(previews, 2, 'the used review id is gone: the scope is reviewed again');
  await act('modal-close');
  assert.equal(document.querySelector('.data-lifecycle-modal'), null, 'the modal is not stuck busy');
});

test('a workspace restore reviews the target first, then restores with the reviewed id once', async (t) => {
  const calls = [];
  const { document, act, status, modalStatus } = await bootSettings(t, {
    previewWorkspaceRestore: async (payload) => {
      calls.push(['preview', payload]);
      return { ok: true, reviewId: `wr-${calls.length}`, workspace: { id: 'w1', name: 'Project' }, scope: 'the .jenny folder', itemCount: 2, totalBytes: 2048, conflictCount: 1, conflicts: ['notes.md'] };
    },
    restoreWorkspace: async (payload) => { calls.push(['restore', payload]); return { ok: true }; },
  });
  await act('settings-restore-workspace');
  assert.match(document.querySelector('.data-lifecycle-modal header h2').textContent, /Restore workspace data/);
  await act('modal-review-workspace-restore');
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['preview', { archivePath: CANDIDATE.archivePath, passphrase: '' }]]); // the payloads are built in the page's realm
  assert.match(document.getElementById('settingsWorkspaceRestoreReview').textContent, /Project \(w1\)/);
  assert.match(document.getElementById('settingsWorkspaceRestoreReview').textContent, /notes\.md/);
  assert.equal(document.querySelector('[data-action="modal-review-workspace-restore"]').textContent, 'Approve and restore workspace');
  assert.match(modalStatus(), /approve the workspace mutation/);
  await act('modal-review-workspace-restore');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), ['restore', { archivePath: CANDIDATE.archivePath, passphrase: '', reviewId: 'wr-1' }]);
  assert.match(status(), /Workspace data restored/);
  assert.equal(document.querySelector('.data-lifecycle-modal'), null);
});

test('a used workspace restore review id is gone: a failed restore reviews the target again', async (t) => {
  const calls = [];
  const { act } = await bootSettings(t, {
    previewWorkspaceRestore: async () => { calls.push('preview'); return { ok: true, reviewId: 'wr', workspace: { id: 'w1', name: 'P' }, scope: 's', itemCount: 1, totalBytes: 1 }; },
    restoreWorkspace: async () => { calls.push('restore'); return { ok: false, error: { reason: 'conflict' } }; },
  });
  await act('settings-restore-workspace');
  await act('modal-review-workspace-restore');
  await act('modal-review-workspace-restore');
  await act('modal-review-workspace-restore');
  assert.deepEqual(calls, ['preview', 'restore', 'preview']);
});

test('JB-006: a declined plain-archive warning leaves the modal ready, and an unpicked folder asks to choose it again', async (t) => {
  const answers = [{ ok: true, status: 'canceled' }, { ok: false, status: 'failed', error: { code: 'CMP-DATA-0001', reason: 'destination_not_chosen' } }];
  const { document, act, status, modalStatus } = await bootSettings(t, { createArchive: async () => answers.shift() });
  await act('settings-create-archive');
  await act('modal-mode-plain');
  await act('modal-create-archive');
  assert.ok(document.querySelector('.data-lifecycle-modal'), 'the modal stays open');
  assert.equal(modalStatus(), '', 'and says nothing');
  assert.equal(status(), '', 'no "Archive created"');
  await act('modal-create-archive');
  assert.match(modalStatus(), /Choose the archive folder again/);
  assert.doesNotMatch(modalStatus(), /Archive failed/);
  await act('modal-close');
  assert.equal(document.querySelector('.data-lifecycle-modal'), null, 'the modal is not stuck busy');
});

test('a result that arrives after the page is hidden does not touch the page', async (t) => {
  let finish = null;
  const { dom, document, act, status } = await bootSettings(t, {
    createArchive: () => new Promise((resolve) => { finish = resolve; }),
  });
  await act('settings-create-archive');
  await act('modal-create-archive');
  dom.window.dispatchEvent(new dom.window.Event('pagehide'));
  finish({ ok: true });
  await settle();
  assert.equal(status(), '', 'no "Archive created" after the page is gone');
  assert.ok(document.querySelector('.data-lifecycle-modal'), 'and the modal is not closed behind it');
});

test('a fresh profile with an archive is offered a restore, unless it was declined or another dialog is open', async (t) => {
  const fresh = { ok: true, freshProfile: true, candidates: [CANDIDATE] };
  const offered = await bootSettings(t, { findRestoreCandidates: async () => fresh });
  assert.match(offered.document.querySelector('.data-lifecycle-modal header h2').textContent, /Restore Jenny profile/);

  const declined = await bootSettings(t, { findRestoreCandidates: async () => fresh }, { storage: { 'jenny.restore.suppressedFingerprint.v1': CANDIDATE.fingerprint } });
  assert.equal(declined.document.querySelector('.data-lifecycle-modal'), null);

  let release = null;
  const busy = await bootSettings(t, { findRestoreCandidates: () => new Promise((resolve) => { release = resolve; }) });
  await busy.act('settings-create-archive');
  release(fresh);
  await settle();
  assert.match(busy.document.querySelector('.data-lifecycle-modal header h2').textContent, /Create a Jenny archive/, 'the open dialog is not replaced');
  assert.equal(busy.document.querySelectorAll('.data-lifecycle-modal').length, 1);
});
