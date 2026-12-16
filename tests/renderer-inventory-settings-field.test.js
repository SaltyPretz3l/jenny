const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const settingsField = require('../renderer/inventory/settings-field');

/* ── Rendering / anatomy ── */

test('settingsField renders the CSS-contract anatomy: text block, control slot, hidden error slot', () => {
  const html = settingsField({
    id: 'exampleToggle',
    label: 'Example setting',
    help: 'Demonstrate the inventory anatomy.',
    controlHtml: '<button class="inv-toggle-track" role="switch"></button>',
  });

  const dom = new JSDOM(`<div>${html}</div>`);
  const { document } = dom.window;
  const root = document.querySelector('.settings-field');
  assert.ok(root, 'root .settings-field renders');
  assert.equal(root.getAttribute('data-settings-field'), 'exampleToggle');
  assert.ok(root.classList.contains('settings-field--inline'), 'defaults to inline variant');

  const text = root.querySelector('.settings-field-text');
  assert.ok(text, 'text wrapper present');
  const title = text.querySelector('.settings-field-title');
  const help = text.querySelector('.settings-field-help');
  assert.equal(title.textContent, 'Example setting');
  assert.equal(help.textContent, 'Demonstrate the inventory anatomy.');

  const control = root.querySelector('.settings-field-control');
  assert.ok(control, 'control slot present');
  assert.ok(control.querySelector('.inv-toggle-track'), 'controlHtml rendered inside the control slot');

  const errorEl = root.querySelector('.settings-field-error');
  assert.ok(errorEl, 'error slot present');
  assert.equal(errorEl.hidden, true, 'error slot hidden by default');
  assert.equal(errorEl.textContent, '');

  // Anatomy order: text, control, error — matches the CSS doc comment.
  const children = [...root.children].map((el) => el.className);
  assert.deepEqual(children, [
    'settings-field-text',
    'settings-field-control',
    'settings-field-error',
  ]);
});

test('settingsField requires an id: missing/invalid id renders nothing', () => {
  assert.equal(settingsField({ label: 'No id' }), '');
  assert.equal(settingsField({ id: '', label: 'Empty id' }), '');
  assert.equal(settingsField({ id: 'has spaces', label: 'Bad id' }), '');
});

test('settingsField omits the text wrapper entirely when label and help are both absent', () => {
  const html = settingsField({ id: 'bareField', controlHtml: '<input>' });
  const dom = new JSDOM(`<div>${html}</div>`);
  const root = dom.window.document.querySelector('.settings-field');
  assert.equal(root.querySelector('.settings-field-text'), null);
});

/* ── Escaping ── */

test('settingsField HTML-escapes label and help but inserts controlHtml verbatim (unescaped)', () => {
  const html = settingsField({
    id: 'escapeField',
    label: '<script>alert(1)</script>',
    help: '<img src=x onerror=alert(2)>',
    controlHtml: '<span data-trusted="yes">trusted markup</span>',
  });

  assert.ok(!html.includes('<script>alert(1)</script>'), 'label script tag must not appear raw');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'label is escaped');
  assert.ok(!html.includes('<img src=x onerror=alert(2)>'), 'help markup must not appear raw');
  assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'), 'help is escaped');

  // controlHtml is a trusted slot: inserted verbatim, not escaped.
  assert.ok(html.includes('<span data-trusted="yes">trusted markup</span>'), 'controlHtml passes through unescaped');

  const dom = new JSDOM(`<div>${html}</div>`);
  const { document } = dom.window;
  assert.equal(document.querySelectorAll('script').length, 0, 'no live <script> element was created');
  assert.ok(document.querySelector('.settings-field-control span[data-trusted="yes"]'), 'trusted control markup rendered as real DOM');
});

test('settingsField error option is HTML-escaped when it pre-populates the error slot', () => {
  const html = settingsField({
    id: 'errField',
    error: '<b>bad</b> value',
  });
  const dom = new JSDOM(`<div>${html}</div>`);
  const root = dom.window.document.querySelector('.settings-field');
  assert.equal(root.getAttribute('data-state'), 'error');
  const errorEl = root.querySelector('.settings-field-error');
  assert.equal(errorEl.hidden, false);
  assert.equal(errorEl.textContent, '<b>bad</b> value');
  assert.equal(root.querySelectorAll('b').length, 0, 'error text did not become live markup');
});

/* ── Meta slot ── */

test('settingsField metaHtml renders on the title line, trusted, and only when given', () => {
  const plain = settingsField({ id: 'm1', label: 'Palette', help: 'Pick one' });
  const plainRoot = new JSDOM(`<div>${plain}</div>`).window.document.querySelector('.settings-field');
  assert.equal(plainRoot.querySelector('.settings-field-title-row'), null, 'no wrapper without meta');
  assert.ok(plainRoot.querySelector('.settings-field-text > .settings-field-title'));

  const withMeta = settingsField({
    id: 'm2', label: 'Palette', help: 'Pick one',
    metaHtml: '<span class="settings-field-meta"><span class="settings-field-meta-default">Default 20</span></span>',
  });
  const root = new JSDOM(`<div>${withMeta}</div>`).window.document.querySelector('.settings-field');
  const row = root.querySelector('.settings-field-text > .settings-field-title-row');
  assert.ok(row, 'title row wraps title + meta');
  assert.equal(row.children[0].className, 'settings-field-title');
  assert.ok(row.querySelector('.settings-field-meta-default'), 'meta markup inserted verbatim (trusted slot)');
  assert.ok(root.querySelector('.settings-field-text > .settings-field-help'), 'help still follows the title line');
  assert.equal(root.querySelector('.settings-field-control .settings-field-meta'), null, 'meta is not in the control column');
});

/* ── Variants ── */

test('settingsField variant classes: inline (default), stacked, toggle', () => {
  const inline = settingsField({ id: 'v1' });
  const stacked = settingsField({ id: 'v2', variant: 'stacked' });
  const toggle = settingsField({ id: 'v3', variant: 'toggle' });
  const row = settingsField({ id: 'v5', variant: 'row' });
  const bogus = settingsField({ id: 'v4', variant: 'not-a-real-variant' });

  const classesOf = (html) => new JSDOM(`<div>${html}</div>`).window.document.querySelector('.settings-field').className;

  assert.ok(classesOf(inline).includes('settings-field--inline'));
  assert.ok(classesOf(stacked).includes('settings-field--stacked'));
  assert.ok(classesOf(toggle).includes('settings-field--toggle'));
  assert.ok(classesOf(row).includes('settings-field--row'), 'row is the flat list variant');
  assert.ok(classesOf(bogus).includes('settings-field--inline'), 'unknown variant falls back to inline');
});

/* ── data-state precedence at render time ── */

test('settingsField initial data-state: error wins over busy when both are set', () => {
  const html = settingsField({ id: 'stateField', error: 'Something broke', busy: true });
  const dom = new JSDOM(`<div>${html}</div>`);
  const root = dom.window.document.querySelector('.settings-field');
  assert.equal(root.getAttribute('data-state'), 'error');
});

test('settingsField initial data-state: busy alone sets data-state="busy"', () => {
  const html = settingsField({ id: 'busyField', busy: true });
  const dom = new JSDOM(`<div>${html}</div>`);
  const root = dom.window.document.querySelector('.settings-field');
  assert.equal(root.getAttribute('data-state'), 'busy');
});

/* ── setFieldError / setFieldBusy / findField (imperative) ── */

function buildFieldDom() {
  const html = settingsField({ id: 'liveField', label: 'Live field', controlHtml: '<input>' });
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { pretendToBeVisual: true });
  const { document } = dom.window;
  return { dom, document, root: document.querySelector('.settings-field') };
}

test('setFieldError sets data-state="error" and unhides/populates the error slot', () => {
  const { root } = buildFieldDom();
  settingsField.setFieldError(root, 'Value must be a number');
  assert.equal(root.getAttribute('data-state'), 'error');
  const errorEl = root.querySelector('.settings-field-error');
  assert.equal(errorEl.hidden, false);
  assert.equal(errorEl.textContent, 'Value must be a number');
});

test('setFieldError with null/empty clears the error state and hides the slot', () => {
  const { root } = buildFieldDom();
  settingsField.setFieldError(root, 'Boom');
  settingsField.setFieldError(root, null);
  assert.equal(root.hasAttribute('data-state'), false);
  const errorEl = root.querySelector('.settings-field-error');
  assert.equal(errorEl.hidden, true);
  assert.equal(errorEl.textContent, '');

  settingsField.setFieldError(root, 'Boom again');
  settingsField.setFieldError(root, '   ');
  assert.equal(root.hasAttribute('data-state'), false, 'whitespace-only message also clears');
});

test('setFieldBusy toggles data-state="busy" on and off', () => {
  const { root } = buildFieldDom();
  settingsField.setFieldBusy(root, true);
  assert.equal(root.getAttribute('data-state'), 'busy');
  settingsField.setFieldBusy(root, false);
  assert.equal(root.hasAttribute('data-state'), false);
});

test('setFieldBusy does not clobber an existing error state — error wins', () => {
  const { root } = buildFieldDom();
  settingsField.setFieldError(root, 'Already broken');
  settingsField.setFieldBusy(root, true);
  assert.equal(root.getAttribute('data-state'), 'error', 'busy must not override error');

  // Clearing the error does not auto-restore busy — caller must re-request it.
  settingsField.setFieldError(root, null);
  assert.equal(root.hasAttribute('data-state'), false);
  settingsField.setFieldBusy(root, true);
  assert.equal(root.getAttribute('data-state'), 'busy', 'busy applies once error is cleared');
});

test('setFieldError/setFieldBusy are no-ops on a null root (no throw, no side effects)', () => {
  const { root } = buildFieldDom();
  settingsField.setFieldError(root, 'existing error');

  assert.equal(settingsField.setFieldError(null, 'x'), undefined);
  assert.equal(settingsField.setFieldBusy(null, true), undefined);

  // The null-root calls must not have leaked onto the unrelated real field.
  assert.equal(root.getAttribute('data-state'), 'error');
  assert.equal(root.querySelector('.settings-field-error').textContent, 'existing error');
});

test('findField locates a rendered field by id, and returns null when absent', () => {
  const { document } = buildFieldDom();
  const found = settingsField.findField(document, 'liveField');
  assert.ok(found);
  assert.equal(found.getAttribute('data-settings-field'), 'liveField');
  assert.equal(settingsField.findField(document, 'nope'), null);
  assert.equal(settingsField.findField(null, 'liveField'), null);
});

/* ── Barrel wiring ── */

test('inventory barrel exposes settingsField with setFieldError/setFieldBusy/findField', () => {
  const prevInventory = global.inventory;
  const prevDocument = global.document;
  const prevHandlersInstalled = global.__inventoryHandlersInstalled;
  const prevSettingsField = global.inventorySettingsField;

  const dom = new JSDOM('<div></div>', { pretendToBeVisual: true });
  global.document = dom.window.document;
  global.__inventoryHandlersInstalled = false;
  global.inventorySettingsField = settingsField;

  delete require.cache[require.resolve('../renderer/inventory/index')];
  const inventory = require('../renderer/inventory/index');

  assert.equal(typeof inventory.settingsField, 'function', 'settingsField reachable via barrel');
  assert.equal(typeof inventory.settingsField.setFieldError, 'function');
  assert.equal(typeof inventory.settingsField.setFieldBusy, 'function');
  assert.equal(typeof inventory.settingsField.findField, 'function');

  global.inventory = prevInventory;
  global.document = prevDocument;
  global.__inventoryHandlersInstalled = prevHandlersInstalled;
  global.inventorySettingsField = prevSettingsField;
});


test('row title, detail and revert slots keep their order and escape plain text', (t) => {
  const dom = new JSDOM(settingsField({ id: 'detailRow', variant: 'row', label: 'Title', labelFor: 'control', titleId: 'title', help: 'Help', helpId: 'help',
    detail: '<extra> "detail"', detailLabel: 'More "Title"', metaHtml: '<span class="settings-field-meta">Modified</span>',
    revertSlot: true, revertSlotId: 'part', revertHtml: '<button data-setting-revert="part">Revert</button>', controlHtml: '<input id="control">' }));
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const title = doc.querySelector('.settings-field-title');
  assert.equal(title.tagName, 'LABEL');
  assert.equal(title.htmlFor, 'control');
  assert.equal(title.id, 'title');
  assert.equal(doc.querySelector('.settings-field-help').id, 'help');
  const detail = doc.querySelector('.settings-field-detail');
  assert.equal(detail.dataset.tooltip, '<extra> "detail"');
  assert.equal(detail.getAttribute('aria-label'), 'More "Title"');
  // "Modified" and the revert share one tail on the title line, so they never split.
  assert.deepEqual([...title.parentElement.children].map((el) => el.className), ['settings-field-title', 'settings-field-detail inv-tooltip-pin', 'settings-field-title-tail']);
  const slot = doc.querySelector('[data-setting-revert-slot="part"]');
  assert.equal(slot.parentElement.className, 'settings-field-title-tail');
  assert.equal(slot.previousElementSibling.className, 'settings-field-meta');
  assert.equal(doc.querySelector('.settings-field-control').firstElementChild.id, 'control');
  assert.ok(slot.querySelector('button'));
  assert.equal(doc.querySelector('extra'), null);
});

test('the detail button is described by its text at render time and still is after its tooltip shows and hides', (t) => {
  const Tooltip = require('../renderer/inventory/tooltip');
  const dom = new JSDOM(settingsField({ id: 'detailRow', variant: 'row', label: 'Title', detail: 'Longer detail.', detailLabel: 'More about Title' }));
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const button = doc.querySelector('.settings-field-detail');
  assert.equal(button.getAttribute('aria-description'), 'Longer detail.');
  assert.equal(button.hasAttribute('aria-describedby'), false);
  assert.equal(button.dataset.tooltipPlacement, 'below', 'the detail opens under the row');
  Tooltip.show(button, button.dataset.tooltip);
  assert.equal(doc.getElementById(button.getAttribute('aria-describedby')).textContent, 'Longer detail.', 'the shown tooltip is the description, once');
  Tooltip.hide({ force: true });
  assert.equal(button.hasAttribute('aria-describedby'), false);
  assert.equal(button.getAttribute('aria-description'), 'Longer detail.');
});

test('selectField groups options and preserves the flat option markup', (t) => {
  const selectField = require('../renderer/inventory/select-field');
  const flat = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B', disabled: true }];
  // Row 255: the list opens with the customizable-select trigger; options and groups follow unchanged.
  assert.equal(selectField.optionsMarkup(flat, 'a'), '<button class="inv-select-field-trigger"><selectedcontent></selectedcontent></button>'
    + '<option value="a" selected>A</option><option value="b" disabled>B</option>');
  const options = [{ label: 'Group <one>', options: flat }, { value: 'c', label: 'C' }];
  const dom = new JSDOM(selectField({ id: 'grouped', options, value: 'b' }));
  t.after(() => dom.window.close());
  const select = dom.window.document.querySelector('select');
  assert.equal(select.querySelector('optgroup').label, 'Group <one>');
  assert.equal(select.querySelector('optgroup').children.length, 2);
  assert.equal(select.value, 'b');
  select.innerHTML = selectField.optionsMarkup(options, 'c');
  assert.equal(select.value, 'c');
});

test('setFieldError leaves an unchanged reason alone, so a poll does not announce the alert again', () => {
  const { root } = buildFieldDom();
  settingsField.setFieldError(root, 'Boom');
  const written = root.querySelector('.settings-field-error').firstChild;
  settingsField.setFieldError(root, 'Boom');
  assert.equal(root.querySelector('.settings-field-error').firstChild, written);
  settingsField.setFieldError(root, 'Other');
  assert.equal(root.querySelector('.settings-field-error').textContent, 'Other');
});

/* ── Row 193: tag and reason ── */

function fieldRoot(opts) {
  const dom = new JSDOM(`<div>${settingsField(Object.assign({ id: 'row193', variant: 'row', label: 'Title', help: 'Help text.', helpId: 'row193Help', controlHtml: '<input id="c">' }, opts))}</div>`);
  return { dom, root: dom.window.document.querySelector('.settings-field') };
}

test('settingsField tag renders one tag on the title line with its tone', (t) => {
  const restart = fieldRoot({ tag: { text: 'Restart to apply', tone: 'restart' } });
  const managed = fieldRoot({ tag: { text: 'Managed', tone: 'managed' } });
  const none = fieldRoot({});
  t.after(() => { restart.dom.window.close(); managed.dom.window.close(); none.dom.window.close(); });
  const tag = restart.root.querySelector('.settings-field-title-row .settings-field-tag');
  assert.equal(tag.textContent, 'Restart to apply');
  assert.equal(tag.getAttribute('data-tone'), 'restart');
  assert.equal(restart.root.getAttribute('data-tag'), 'restart');
  assert.equal(restart.root.querySelectorAll('.settings-field-tag').length, 1);
  assert.equal(managed.root.querySelector('.settings-field-tag').getAttribute('data-tone'), 'managed');
  assert.equal(none.root.querySelector('.settings-field-tag'), null, 'no tag unless asked for');
});

test('settingsField reason takes the help paragraph, keeps the line count and the help for assistive reading', (t) => {
  const plain = fieldRoot({});
  const reasoned = fieldRoot({ reason: 'Turn on "A" to change this.' });
  t.after(() => { plain.dom.window.close(); reasoned.dom.window.close(); });
  const lines = (root) => root.querySelectorAll('.settings-field-text > p').length;
  assert.equal(lines(reasoned.root), lines(plain.root), 'the row keeps its line count');
  const p = reasoned.root.querySelector('.settings-field-help');
  assert.ok(p.classList.contains('settings-field-reason'));
  assert.equal(p.id, 'row193Help', 'the control still points at the same element');
  assert.equal(p.firstChild.textContent, 'Turn on "A" to change this.');
  assert.equal(p.querySelector('.settings-field-help-original').textContent.trim(), 'Help text.');
  assert.equal(plain.root.querySelector('.settings-field-reason'), null);
});

test('setFieldTag and setFieldReason set and clear without rebuilding the row', (t) => {
  const { dom, root } = fieldRoot({ metaHtml: '<span class="settings-field-meta"><span class="settings-field-meta-modified" hidden>Modified</span></span>', revertSlot: true });
  t.after(() => dom.window.close());
  settingsField.setFieldTag(root, { text: 'Managed', tone: 'managed' });
  settingsField.setFieldTag(root, { text: 'Restart to apply', tone: 'restart' });
  assert.equal(root.querySelectorAll('.settings-field-tag').length, 1, 'one tag at most');
  assert.equal(root.querySelector('.settings-field-tag').getAttribute('data-tone'), 'restart');
  settingsField.setFieldModified(root, true);
  assert.equal(root.querySelector('.settings-field-meta-modified').hidden, true, 'a tag stands in the place of Modified');
  settingsField.setFieldTag(root, null);
  assert.equal(root.querySelector('.settings-field-tag'), null);
  assert.equal(root.hasAttribute('data-tag'), false);
  assert.equal(root.querySelector('.settings-field-meta-modified').hidden, false, 'Modified returns when the tag leaves');

  settingsField.setFieldReason(root, 'Because.');
  const p = root.querySelector('.settings-field-help');
  assert.equal(p.firstChild.textContent, 'Because.');
  assert.ok(p.classList.contains('settings-field-reason'));
  settingsField.setFieldReason(root, 'Again.');
  assert.equal(p.querySelector('.settings-field-help-original').textContent.trim(), 'Help text.', 'the help survives a second reason');
  settingsField.setFieldReason(root, '');
  assert.equal(p.classList.contains('settings-field-reason'), false);
  assert.equal(p.textContent, 'Help text.');
  settingsField.setFieldTag(null, { text: 'x' });
  settingsField.setFieldReason(null, 'x');
});
