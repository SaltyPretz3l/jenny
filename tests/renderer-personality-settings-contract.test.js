const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { getSettingsFieldCopy, listSettingsFieldCopyEntries } = require('../renderer/shell/renderer-settings-field-copy');
const { createPersonalityEditor } = require('../renderer/features/renderer-personality-utils');

const root = path.join(__dirname, '..');

let page = null;
function readIndexHtml() {
  page ||= new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8')).window;
  return page.document;
}

function section(sectionId) {
  return readIndexHtml().querySelector(`[data-settings-section="${sectionId}"]`);
}

// Every attribute name and value, and the text (inline scripts and styles included), under a parsed page or
// section: what a reader or a script can find in it. A Document has no textContent of its own, so its root is read.
function pageStrings(node) {
  const root = node.documentElement || node;
  return [...root.querySelectorAll('*')].flatMap((el) => [...el.attributes].flatMap((attr) => [attr.name, attr.value])).concat(root.textContent).join('\n');
}

test('Personality Settings removes only the retired overlay playground controls', () => {
  const doc = readIndexHtml();

  assert.doesNotMatch(pageStrings(doc), /settingsOverlayToggle|settingsOverlayList|settingsPlayground/);
  assert.equal(getSettingsFieldCopy('settingsOverlayToggle'), null);
  assert.ok(doc.querySelector('[data-settings-merged-section="home"]'));
  assert.ok(doc.querySelector('[data-setting-mount="appearanceSurfaceEffectSelect"]'));
  assert.equal(fs.existsSync(path.join(root, 'services', 'companion-service.js')), true);
  // The comet companion was removed outright (sweep S9, 2026-09-25).
  assert.equal(fs.existsSync(path.join(root, 'renderer', 'app', 'renderer-app-comet-runtime.js')), false);
  assert.equal(fs.existsSync(path.join(root, 'comet')), false);
  assert.doesNotMatch(pageStrings(doc), /comet/i);
});

test('the Personality card is flat: no tabs, no badge, no details, no preview box', () => {
  const personality = section('personality');
  assert.ok(personality, 'the Personality section still exists');

  assert.equal(personality.querySelector('details'), null);
  assert.doesNotMatch(pageStrings(personality), /data-personality-tab|personality-tabs|personalityTabs/);
  assert.doesNotMatch(pageStrings(personality), /settings-badge|personalityBadge/);
  assert.doesNotMatch(pageStrings(personality), /personality-overflow|personalityPreview|personality-preview/);
  assert.doesNotMatch(pageStrings(personality), /personalityWorkspacePath|Name & profile/);
  assert.doesNotMatch(pageStrings(personality), /settings-summary-row|personalitySummary/);
  // Every control is rendered by the controller through inventory primitives.
  assert.equal(personality.querySelector('button, input, select, textarea'), null);
});

test('the Personality card keeps its one status line, one footer and the exact-text disclosure', () => {
  const personality = section('personality');

  assert.equal(personality.querySelector('#personalityStatus').getAttribute('aria-live'), 'polite');
  for (const id of ['personalityFormHost', 'personalityTokenLine', 'personalityExactHost', 'personalityExactPanelHost', 'personalityActions']) {
    assert.ok(personality.querySelector(`#${id}`), id);
  }
  assert.doesNotMatch(pageStrings(personality), /IDENTITY\.md|SOUL\.md|MEMORY\.md|daily record/);
});

test('the shared form owns the Personality note copy and the Show exact text affordance', async (t) => {
  const dom = new JSDOM('<span id="status"></span><div id="form"></div><span id="tokens"></span><div id="exactHost"></div><div id="exactPanel"></div><div id="actions"></div>');
  t.after(() => dom.window.close());
  dom.window.jennyShell = { personality: { async getState() {
    return { agentName: 'Jenny', files: { personality: { body: '' }, user: { body: '' } }, budgets: { personality: 1500, user: 1000, memory: 1500 },
      compiled: { text: '', chars: 0, tokensEstimate: 0, sections: [] }, schemaVersion: 3 };
  } } };
  const el = (id) => dom.window.document.getElementById(id);
  const state = { personality: { agentName: 'Jenny', personality: '', user: '', saved: { agentName: 'Jenny', personality: '', user: '' }, notesBody: '', dirty: false, loading: false, saving: false,
    savedAt: 0, actionStatus: '', loadStatus: '', schemaVersion: 0, budgets: { personality: 1500, user: 1000, memory: 1500 }, compiled: { text: '', chars: 0, tokensEstimate: 0, sections: [] } } };
  const controller = createPersonalityEditor({ state, windowRef: dom.window, now: () => 1700000000000,
    dom: { personalityStatus: el('status'), personalityFormHost: el('form'), personalityTokenLine: el('tokens'), personalityExactHost: el('exactHost'),
      personalityExactPanelHost: el('exactPanel'), personalityActions: el('actions') },
    callbacks: { escapeHtml: (value) => String(value == null ? '' : value) } });
  t.after(() => controller.dispose());
  await controller.refreshPersonalityWorkspace();

  const labels = [...el('form').querySelectorAll('label')].map((label) => label.textContent);
  assert.ok(labels.some((text) => text.includes('Personality note')), 'the note is labelled Personality note');
  assert.ok(labels.some((text) => text.includes('About you')), 'the user field is labelled About you');
  assert.equal(el('exactHost').textContent.trim(), 'Show exact text');
  assert.equal(
    fs.existsSync(path.join(root, 'renderer', 'features', 'assistant-identity-form.js')),
    false,
    'assistant-identity-form.js is retired by personality-form.js'
  );
});

// Row 58 W4: the Memory page links USER.md and MEMORY.md (opened in the OS
// default app) instead of editing MEMORY.md inline.
test('Memory links the notes files instead of an inline editor, and has no daily record twin', () => {
  const memory = section('memories');
  assert.ok(memory, 'the Memory section still exists');

  assert.match(memory.textContent, /Your notes files/);
  assert.ok(memory.querySelector('#memoryFilesHost'));
  assert.doesNotMatch(pageStrings(memory), /memoryNotesFieldHost|memoryNotesCounter|memoryNotesActions/);
  assert.doesNotMatch(pageStrings(memory), /daily record|memoryContextTabs|memoryContextEditor|memoryContextFilesGroup/);
  assert.equal(memory.querySelector('button, input, select, textarea'), null);
});

test('the retired per-file personality IPC surface is gone from the renderer', () => {
  const rendererRoot = path.join(root, 'renderer');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.js')) continue;
      // source-text: a retired call must not come back anywhere in the renderer tree; there is no one place to run it
      const text = fs.readFileSync(full, 'utf8');
      if (/personality\.(getWorkspaceState|listFiles|readFile|writeFile|resetFile|getCompiledContext)\b/.test(text)
        || /contextFiles\.readFile\b/.test(text)) {
        offenders.push(path.relative(root, full));
      }
    }
  };
  walk(rendererRoot);
  assert.deepEqual(offenders, [], 'renderer must call only personality.getState/save/clear');
});

test('the context toggle reads "Personality and notes"; the /context row is covered by renderer-slash-command-context.test.js', () => {
  assert.equal(getSettingsFieldCopy('contextIncludePersonalityToggle').label, 'Personality and notes');
  assert.doesNotMatch(JSON.stringify(listSettingsFieldCopyEntries()), /Include advanced personality files/);
});
