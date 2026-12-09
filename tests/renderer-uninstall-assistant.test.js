'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// The assistant is a self-initializing IIFE reading its deps from globals, so
// the harness stages the globals, requires the file fresh, and restores after.
async function bootAssistant({ previewWorkspaceArchive, prepareRemoval = null, i18n = null, overview = { ok: true } }) {
  const dom = new JSDOM('<!doctype html><body><div id="dataLifecycleAssistant"></div></body>');
  const previous = {};
  const globals = {
    document: dom.window.document,
    inventoryActionButton: require('../renderer/inventory/action-button'),
    inventoryTextField: require('../renderer/inventory/text-field'),
    inventoryToggleSwitch: require('../renderer/inventory/toggle-switch'),
    inventoryProgressBar: require('../renderer/inventory/progress-bar'),
    dataLifecycleUtils: require('../renderer/features/renderer-data-lifecycle-utils'),
    rendererAsyncFence: require('../renderer/shared/async-fence'),
    jennyI18n: i18n,
    jennyUninstall: {
      getOverview: async () => overview,
      onProgress: () => () => {},
      previewWorkspaceArchive,
      ...(prepareRemoval ? { prepareRemoval } : {}),
    },
  };
  for (const key of Object.keys(globals)) {
    previous[key] = globalThis[key];
    globalThis[key] = globals[key];
  }
  const modulePath = require.resolve('../renderer/uninstall/renderer-uninstall-assistant');
  delete require.cache[modulePath];
  require(modulePath);
  await settle();
  const host = dom.window.document.getElementById('dataLifecycleAssistant');
  const restore = () => {
    delete require.cache[modulePath];
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete globalThis[key];
      else globalThis[key] = previous[key];
    }
  };
  return { dom, host, restore };
}

function click(host, dom, action) {
  const target = host.querySelector(`[data-action="${action}"]`);
  assert.ok(target, `control [data-action="${action}"] renders`);
  target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
}

test('a double-clicked workspace review runs once and a stale rejection cannot replace the successful review (hyg-W4-60-F05)', async (t) => {
  let previewCalls = 0;
  let resolveFirst = null;
  let rejectSecond = null;
  const preview = () => {
    previewCalls += 1;
    if (previewCalls === 1) {
      return new Promise((resolve) => { resolveFirst = resolve; });
    }
    return new Promise((_resolve, reject) => { rejectSecond = reject; });
  };
  const { dom, host, restore } = await bootAssistant({ previewWorkspaceArchive: preview });
  t.after(restore);

  click(host, dom, 'review-archive');
  host.dispatchEvent(new dom.window.CustomEvent('inv-toggle-change', {
    detail: { id: 'include-workspace', checked: true },
  }));

  click(host, dom, 'archive-remove');
  click(host, dom, 'archive-remove');
  await settle();
  assert.equal(previewCalls, 1, 'the in-flight guard must swallow the second click');

  resolveFirst({ ok: true, reviewId: 'review-1', workspace: { fileCount: 1, totalBytes: 10, topFolders: [] } });
  await settle();
  if (rejectSecond) rejectSecond(new Error('stale rejection'));
  await settle();

  assert.ok(
    host.querySelector('[data-action="archive-remove"]'),
    'the archive review view survives — no stale continuation flipped it to the error view'
  );
});

test('translated uninstall copy is escaped and the permanent confirmation token stays English', async (t) => {
  const calls = [];
  const interpolate = (value, params) => String(value).replace(/\{(\w+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(params || {}, name) ? String(params[name]) : match
  ));
  const i18n = {
    tag: () => 'qps-ploc',
    t(key, englishDefault, params) {
      calls.push({ key, params });
      if (key === 'uninstall.landing.archiveTitle') return '<b>Localized archive</b>';
      return interpolate(englishDefault, params);
    },
    tn(key, count, params, one, other) {
      calls.push({ key, count, params });
      return interpolate(count === 1 ? one : other, params);
    },
  };
  const { dom, host, restore } = await bootAssistant({ previewWorkspaceArchive: async () => ({ ok: true }), i18n });
  t.after(restore);

  assert.match(host.textContent, /<b>Localized archive<\/b>/);
  assert.equal(host.querySelector('h2 b'), null, 'translated HTML is rendered as text');
  click(host, dom, 'review-permanent');
  const confirmation = host.querySelector('#permanentConfirmation');
  assert.equal(confirmation.placeholder, 'REMOVE JENNY');
  assert.match(host.textContent, /Type REMOVE JENNY to continue/);
  assert.equal(calls.find((call) => call.key === 'uninstall.permanent.confirmationInstruction').params.phrase, 'REMOVE JENNY');
});

test('a failed archive that left an unfinished copy names the folder in the error view', async (t) => {
  const partialPath = 'D:\\Archives\\Jenny-2026-10-02.partial';
  const results = [
    { ok: false, error: { reason: 'archive_write_failed' }, retainedPartial: { path: `${partialPath}<b>` } },
    { ok: false, error: { reason: 'archive_write_failed' } },
  ];
  const { dom, host, restore } = await bootAssistant({
    previewWorkspaceArchive: async () => ({ ok: true }),
    prepareRemoval: async () => results.shift(),
  });
  t.after(restore);

  click(host, dom, 'review-archive');
  click(host, dom, 'plain');
  click(host, dom, 'archive-remove');
  await settle();

  const warning = host.querySelector('.data-lifecycle-result--error .data-lifecycle-warning');
  assert.ok(warning, 'the error view carries the unfinished-copy notice');
  assert.ok(warning.textContent.includes(partialPath));
  assert.equal(warning.querySelector('b'), null, 'the path is rendered as text');

  click(host, dom, 'retry-archive');
  click(host, dom, 'archive-remove');
  await settle();

  assert.ok(host.querySelector('.data-lifecycle-result--error'));
  assert.equal(host.querySelector('.data-lifecycle-result--error .data-lifecycle-warning'), null,
    'a later failure without a leftover copy does not repeat the notice');
});

// Row 103: ~/.companion/skills holds the user's own skills. Both removal reviews
// offer "Also remove my skills", off by default; only a checked toggle sends it.
test('the skills option is unchecked by default and sent only when checked', async (t) => {
  const payloads = [];
  const { dom, host, restore } = await bootAssistant({
    previewWorkspaceArchive: async () => ({ ok: true }),
    prepareRemoval: async (options) => { payloads.push(options); return { ok: false, error: { reason: 'stop' } }; },
  });
  t.after(restore);
  const skillsSwitch = () => host.querySelector('[data-inv-toggle="remove-skills"]');
  const toggleSkills = (checked) => host.dispatchEvent(new dom.window.CustomEvent('inv-toggle-change', {
    detail: { id: 'remove-skills', checked },
  }));

  click(host, dom, 'review-permanent');
  assert.ok(skillsSwitch(), 'the permanent review offers the skills option');
  assert.equal(skillsSwitch().getAttribute('aria-checked'), 'false');
  assert.match(host.textContent, /Also remove my skills/);
  click(host, dom, 'permanent-remove');
  await settle();
  assert.equal(payloads.at(-1).removeSkills, false);

  click(host, dom, 'back');
  click(host, dom, 'review-permanent');
  toggleSkills(true);
  click(host, dom, 'permanent-remove');
  await settle();
  assert.equal(payloads.at(-1).removeSkills, true);

  click(host, dom, 'back');
  click(host, dom, 'review-archive');
  assert.equal(skillsSwitch().getAttribute('aria-checked'), 'false', 'a new review starts unchecked again');
  click(host, dom, 'plain');
  click(host, dom, 'archive-remove');
  await settle();
  assert.equal(payloads.at(-1).choice, 'archive_and_remove');
  assert.equal(payloads.at(-1).removeSkills, false);

  click(host, dom, 'retry-archive');
  toggleSkills(true);
  click(host, dom, 'archive-remove');
  await settle();
  assert.equal(payloads.at(-1).removeSkills, true);

  click(host, dom, 'app-only');
  await settle();
  assert.equal(payloads.at(-1).choice, 'app_only');
  assert.equal(Object.hasOwn(payloads.at(-1), 'removeSkills'), false);
});

// Row 216 phase 2: a models folder outside the profile is its own choice in both removal reviews,
// named with its folder and size, off by default, and sent only when checked.
test('a separate models folder is offered by name and size, off by default, sent only when checked', async (t) => {
  const payloads = [];
  const folder = 'G:\\llmmodels\\jenny<b>';
  const { dom, host, restore } = await bootAssistant({
    previewWorkspaceArchive: async () => ({ ok: true }),
    prepareRemoval: async (options) => { payloads.push(options); return { ok: false, error: { reason: 'stop' } }; },
    overview: { ok: true, storageModels: { path: folder, bytes: 3 * 1024 * 1024 * 1024 } },
  });
  t.after(restore);
  const modelsSwitch = () => host.querySelector('[data-inv-toggle="remove-models-folder"]');
  const toggleModels = (checked) => host.dispatchEvent(new dom.window.CustomEvent('inv-toggle-change', {
    detail: { id: 'remove-models-folder', checked },
  }));

  click(host, dom, 'review-permanent');
  assert.ok(modelsSwitch(), 'the permanent review offers the models folder');
  assert.equal(modelsSwitch().getAttribute('aria-checked'), 'false');
  assert.match(host.textContent, /Also remove my models folder/);
  assert.ok(host.textContent.includes(folder), 'the folder path is named');
  assert.match(host.textContent, /3(\.0)? GB/, 'its size is named');
  assert.equal(host.querySelector('.data-lifecycle-review-card b'), null, 'the path is rendered as text');
  click(host, dom, 'permanent-remove');
  await settle();
  assert.equal(payloads.at(-1).removeStorageModels, false);

  click(host, dom, 'back');
  click(host, dom, 'review-permanent');
  toggleModels(true);
  click(host, dom, 'permanent-remove');
  await settle();
  assert.equal(payloads.at(-1).removeStorageModels, true);

  click(host, dom, 'back');
  click(host, dom, 'review-archive');
  assert.ok(modelsSwitch(), 'the archive review offers it too');
  assert.equal(modelsSwitch().getAttribute('aria-checked'), 'false', 'a new review starts unchecked again');
  click(host, dom, 'plain');
  toggleModels(true);
  click(host, dom, 'archive-remove');
  await settle();
  assert.equal(payloads.at(-1).choice, 'archive_and_remove');
  assert.equal(payloads.at(-1).removeStorageModels, true);

  click(host, dom, 'app-only');
  await settle();
  assert.equal(payloads.at(-1).choice, 'app_only');
  assert.equal(Object.hasOwn(payloads.at(-1), 'removeStorageModels'), false);
});

test('a models folder size the walk cut short is named as a lower bound', async (t) => {
  const { dom, host, restore } = await bootAssistant({
    previewWorkspaceArchive: async () => ({ ok: true }),
    overview: { ok: true, storageModels: { path: 'G:\\llmmodels\\jenny', bytes: 3 * 1024 * 1024 * 1024, partial: true } },
  });
  t.after(restore);
  click(host, dom, 'review-permanent');
  assert.match(host.textContent, /at least 3(\.0)? GB/);
});

test('without a separate models folder the reviews offer no models option and send nothing about it', async (t) => {
  const payloads = [];
  for (const overview of [{ ok: true }, { ok: true, storageModels: { path: '', bytes: 5 } }, { ok: true, storageModels: 'x' }]) {
    const { dom, host, restore } = await bootAssistant({
      previewWorkspaceArchive: async () => ({ ok: true }),
      prepareRemoval: async (options) => { payloads.push(options); return { ok: false, error: { reason: 'stop' } }; },
      overview,
    });
    t.after(restore);
    click(host, dom, 'review-permanent');
    assert.equal(host.querySelector('[data-inv-toggle="remove-models-folder"]'), null);
    assert.doesNotMatch(host.textContent, /models folder/);
    click(host, dom, 'permanent-remove');
    await settle();
    assert.equal(payloads.at(-1).removeStorageModels, false);
    restore();
  }
});
