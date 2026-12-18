'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ALL, D, JSDOM, binding, flush, harness, inventory, normalize } = require('./helpers/settings-field-binding-harness');

test('renderSettingRow renders each kind through its inventory primitive with the meta line', (t) => {
  const h = harness({ initial: { count: 7, mode: 'b' } });
  t.after(() => h.dispose());
  const countRow = h.row(D.count);
  assert.ok(countRow.classList.contains('settings-field--row'));
  assert.equal(countRow.querySelector('.settings-field-title').textContent, 'Count');
  assert.equal(countRow.querySelector('.settings-field-help').textContent, 'How many.');
  assert.equal(countRow.querySelector('.settings-field-meta-default'), null);
  // The revert is the glyph alone; its tooltip and accessible name say the default.
  assert.equal(countRow.querySelector('[data-setting-revert]').textContent, '↺');
  assert.equal(countRow.querySelector('[data-setting-revert]').getAttribute('title'), 'Revert to 4 items');
  assert.ok(countRow.querySelector('.settings-field-title-row [data-setting-revert-slot]'), 'the revert sits on the title line');
  assert.equal(countRow.querySelector('.settings-field-meta-modified').textContent, 'Modified');
  assert.equal(countRow.querySelector('[data-setting-revert="bindTestCount"]').getAttribute('aria-label'), 'Revert Count to 4 items');
  assert.equal(h.input(D.count).value, '7');
  assert.equal(countRow.querySelectorAll('[data-setting-preset="bindTestCount"]').length, 2);
  assert.ok(h.host.querySelector('[data-inv-toggle="bindTestFlag"]'), 'boolean rows are the toggle itself');
  assert.equal(h.host.querySelector('[data-inv-toggle="bindTestFlag"]').getAttribute('aria-checked'), 'true');
  assert.equal(h.row(D.flag).querySelector('.settings-field-meta'), null, 'no meta for a boolean');
  const group = h.host.querySelector('[data-inv-segmented="bindTestMode"]');
  assert.ok(group, 'a 2-option enum is segmented');
  assert.equal(group.querySelector('[data-value="b"]').getAttribute('aria-checked'), 'true');
  assert.equal(h.row(D.mode).querySelector('[data-setting-revert]').getAttribute('title'), 'Revert to A');
  assert.equal(h.host.querySelector('[data-inv-toggle="bindTestGuardToggle"]'), null, 'optionalInteger has no toggle');
  assert.equal(h.input(D.guard).disabled, false, 'the empty number stays enabled');
  assert.equal(h.input(D.guard).value, '');
  assert.equal(h.input(D.name).tagName, 'INPUT');
});

test('a valid edit writes the normalized value, is acknowledged, and flips the meta line', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  assert.equal(h.row(D.count).querySelector('.settings-field-meta-modified').hidden, true);
  h.change(D.count, '6');
  assert.equal(h.row(D.count).getAttribute('data-state'), 'busy');
  assert.equal(h.input(D.count).disabled, true, 'busy disables the control');
  assert.equal(h.host.querySelector('[data-setting-preset="bindTestCount"]').disabled, true, 'busy disables the presets');
  await flush();
  assert.deepEqual(h.calls, [normalize({ count: 6 })], 'object adapters write the whole object');
  assert.equal(h.registry.read(D.count), 6);
  assert.equal(h.row(D.count).getAttribute('data-state'), null);
  assert.equal(h.input(D.count).disabled, false);
  assert.equal(h.row(D.count).getAttribute('data-modified'), 'true');
  assert.equal(h.row(D.count).querySelector('.settings-field-meta-modified').textContent, 'Modified');
  assert.ok(h.row(D.count).querySelector('[data-setting-revert="bindTestCount"]'));
  assert.equal(h.host.querySelector('[data-setting-preset-value="8"]').getAttribute('aria-pressed'), 'false');
  h.click('[data-setting-preset-value="8"]');
  await flush();
  assert.equal(h.registry.read(D.count), 8);
  assert.equal(h.host.querySelector('[data-setting-preset-value="8"]').getAttribute('aria-pressed'), 'true');
  h.click('[data-setting-revert="bindTestCount"]');
  await flush();
  assert.equal(h.registry.read(D.count), 4, 'Revert writes the default through the same adapter');
  assert.equal(h.row(D.count).getAttribute('data-modified'), null);
  assert.equal(h.calls.length, 3);
});

test('an invalid edit is rejected with the field error and never written', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  h.change(D.count, '11');
  await flush();
  assert.deepEqual(h.calls, []);
  assert.equal(h.row(D.count).getAttribute('data-state'), 'error');
  assert.equal(h.row(D.count).querySelector('.settings-field-error').textContent, 'Enter a whole number from 0 to 10.');
  assert.equal(h.input(D.count).value, '4', 'the control keeps the last acknowledged value');
  h.change(D.name, 'toolong');
  await flush();
  assert.equal(h.row(D.name).querySelector('.settings-field-error').textContent, 'Keep it under 5 characters.');
  assert.deepEqual(h.calls, []);
  h.change(D.count, '3');
  await flush();
  assert.equal(h.row(D.count).getAttribute('data-state'), null, 'a valid edit clears the error');
  assert.equal(h.registry.read(D.count), 3);
});

test('a failed write rolls the field back, shows the error inline and leaves the control enabled', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  h.setMode('reject');
  h.change(D.count, '9');
  assert.equal(h.registry.read(D.count), 9, 'optimistic while in flight');
  await flush();
  assert.equal(h.registry.read(D.count), 4);
  assert.equal(h.input(D.count).value, '4');
  assert.equal(h.input(D.count).disabled, false);
  assert.equal(h.row(D.count).getAttribute('data-state'), 'error');
  assert.equal(h.row(D.count).querySelector('.settings-field-error').textContent, 'disk full');
  assert.deepEqual(h.errors.map((e) => e.message), ['disk full', 'disk full'], 'adapter.onError and the binding onError both hear it');
  assert.equal(h.errors[1].inline, true);

  h.setMode('undefined');
  h.change(D.count, '2');
  await flush();
  assert.equal(h.registry.read(D.count), 4, 'an undefined result is never success');
  h.setMode('throw');
  h.toggle('bindTestFlag', false);
  await flush();
  assert.equal(h.registry.read(D.flag), true, 'a missing bridge rejects and rolls back');
  assert.equal(h.host.querySelector('[data-inv-toggle="bindTestFlag"]').getAttribute('aria-checked'), 'true');
  assert.equal(h.errors[h.errors.length - 1].inline, true, 'a switch shows its reason under itself');
  h.setMode('mismatch');
  h.change(D.count, '5');
  await flush();
  assert.equal(h.registry.read(D.count), 4, 'an acknowledgement that differs is a failure');
});

test('decisive scenario: two fields of one object, one write fails, the other survives; older acks never win', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  h.setMode('hold');
  h.change(D.count, '6');
  h.toggle('bindTestFlag', false);
  assert.equal(h.pendingWrites.length, 1, 'one write in flight; the second field waits');
  assert.equal(h.registry.read(D.count), 6);
  assert.equal(h.registry.read(D.flag), false, 'both show optimistically');
  h.pendingWrites[0].reject(new Error('count refused'));
  await flush();
  assert.equal(h.registry.read(D.count), 4, 'the failed field rolled back');
  assert.equal(h.registry.read(D.flag), false, 'the queued field kept its edit');
  assert.equal(h.pendingWrites.length, 2, 'and was written from the acknowledged baseline');
  assert.deepEqual(h.pendingWrites[1].payload, normalize({ count: 4, nested: { flag: false } }));
  h.pendingWrites[1].resolve(h.pendingWrites[1].payload);
  await flush();
  assert.equal(h.registry.read(D.flag), false);
  assert.equal(h.host.querySelector('[data-inv-toggle="bindTestFlag"]').getAttribute('aria-checked'), 'false');
  assert.equal(h.row(D.count).querySelector('.settings-field-error').textContent, 'count refused');

  // Generation fencing: a stale acknowledgement carrying an older value never
  // overwrites the newer request that is still queued behind it.
  h.change(D.count, '1');
  h.change(D.count, '2');
  assert.equal(h.pendingWrites.length, 3);
  h.pendingWrites[2].resolve(h.pendingWrites[2].payload);
  await flush();
  assert.equal(h.registry.read(D.count), 2, 'the newer request still shows');
  assert.equal(h.pendingWrites.length, 4);
  assert.equal(h.pendingWrites[3].payload.count, 2);
  h.pendingWrites[3].resolve(h.pendingWrites[3].payload);
  await flush();
  assert.equal(h.registry.read(D.count), 2);
  assert.equal(h.input(D.count).value, '2');
});

test('patch-mode adapters send only the batch keys and apply after acknowledgement when not optimistic', async (t) => {
  const h = harness({ mode: 'patch', optimistic: false });
  t.after(() => h.dispose());
  h.change(D.name, 'abc');
  assert.equal(h.state.store.name, '', 'nothing applied before the ack');
  assert.equal(h.registry.read(D.name), 'abc', 'the requested value is what the control shows meanwhile');
  assert.deepEqual(h.applied, []);
  await flush();
  assert.deepEqual(h.calls, [{ name: 'abc' }]);
  assert.equal(h.registry.read(D.name), 'abc');
  assert.deepEqual(h.applied, [['name']]);
});

test('optionalInteger: clearing writes Off and busy never lifts a restriction', async (t) => {
  const h = harness({ initial: { guard: 15 } });
  t.after(() => h.dispose());
  assert.equal(h.input(D.guard).value, '15');
  h.change(D.guard, '');
  await flush();
  assert.equal(h.registry.read(D.guard), 0);
  assert.equal(h.input(D.guard).disabled, false);
  assert.equal(h.input(D.guard).value, '');
  h.change(D.guard, '30');
  await flush();
  assert.equal(h.registry.read(D.guard), 30);
  binding.setRowDisabled(h.host, D.guard, true);
  binding.setRowBusy(h.host, D.guard, true, { inventory });
  binding.setRowBusy(h.host, D.guard, false, { inventory });
  assert.equal(h.input(D.guard).disabled, true);
});

test('a switch row dims and announces only what availability says, not the write lock', (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const track = h.host.querySelector('[data-inv-toggle="bindTestFlag"]');
  const label = track.closest('label.inv-toggle');
  const shown = () => [track.disabled, track.getAttribute('aria-disabled'), label.getAttribute('aria-disabled'), label.classList.contains('inv-toggle--disabled')];
  binding.setRowDisabled(h.host, D.flag, true);
  assert.deepEqual(shown(), [true, 'true', 'true', true]);
  binding.setRowDisabled(h.host, D.flag, false);
  assert.deepEqual(shown(), [false, null, null, false]);
  binding.setRowBusy(h.host, D.flag, true, { inventory });
  binding.setRowDisabled(h.host, D.flag, false);
  assert.deepEqual(shown(), [true, null, null, false], 'a write in flight stays locked without the dimmed look');
});

test('readControlValue ignores events that belong to other controls', () => {
  const dom = new JSDOM('<body><input id="other"></body>');
  const target = dom.window.document.getElementById('other');
  assert.equal(binding.readControlValue(D.count, { type: 'change', target }), null);
  assert.equal(binding.readControlValue(D.flag, { type: 'inv-toggle-change', detail: { id: 'someoneElse', checked: true } }), null);
  assert.deepEqual(binding.readControlValue(D.mode, { type: 'inv-segmented-change', detail: { id: 'bindTestMode', value: 'b' } }), { value: 'b' });
  assert.deepEqual(binding.readControlValue(D.count, { type: 'change', target: { id: 'bindTestCount', value: ' 7 ' } }), { value: 7 });
  assert.ok(Number.isNaN(binding.readControlValue(D.count, { type: 'change', target: { id: 'bindTestCount', value: '7.5' } }).value));
  dom.window.close();
});

test('a single-line text field commits trimmed; a textarea keeps its text as typed', async (t) => {
  assert.deepEqual(binding.readControlValue(D.name, { type: 'change', target: { id: 'bindTestName', tagName: 'INPUT', value: ' ab \t' } }), { value: 'ab' });
  assert.deepEqual(binding.readControlValue(D.name, { type: 'change', target: { id: 'bindTestName', tagName: 'TEXTAREA', value: ' a\nb \n' } }), { value: ' a\nb \n' });
  const h = harness();
  t.after(() => h.dispose());
  // A pasted trailing space is not part of the value, so the acknowledgement matches.
  h.change(D.name, ' ab ');
  await flush();
  assert.equal(h.registry.read(D.name), 'ab');
  assert.equal(h.calls.at(-1).name, 'ab');
  assert.equal(h.input(D.name).value, 'ab', 'the field shows what was saved');
  assert.equal(h.row(D.name).getAttribute('data-state'), null, 'no error');
});

test('the registry rejects unregistered owners and malformed adapters', () => {
  const registry = binding.createSettingsAdapterRegistry();
  assert.throws(() => registry.read(D.count), /not registered/);
  assert.throws(() => registry.register({ id: 'x', read() {} }), /normalize/);
  assert.equal(binding.bindSettingFields({ container: null }), null);
});

test('busy survives an optimistic re-render and lifts only when the last write for the field settles', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  // Sections that re-render their rows on apply (Notifications) replace the busy nodes.
  const render = () => { h.host.innerHTML = ALL.map((d) => binding.renderSettingRow(d, h.registry.read(d), { inventory })).join(''); };
  const adapter = h.registry.get('bindTest');
  const apply = adapter.apply;
  adapter.apply = (next, keys) => { apply(next, keys); render(); };
  h.setMode('hold');
  h.change(D.count, '6');
  assert.equal(h.input(D.count).disabled, true, 'busy again on the re-rendered node');
  assert.equal(h.input(D.count).hasAttribute('data-setting-busy'), true);
  h.change(D.count, '7');
  assert.equal(h.pendingWrites.length, 1, 'the second edit queues behind the first');
  h.pendingWrites[0].resolve(h.pendingWrites[0].payload);
  await flush();
  assert.equal(h.pendingWrites.length, 2);
  assert.equal(h.input(D.count).disabled, true, 'the queued write keeps the field busy');
  h.pendingWrites[1].resolve(h.pendingWrites[1].payload);
  await flush();
  assert.equal(h.input(D.count).disabled, false);
  assert.equal(h.input(D.count).value, '7');
});

test('a background sync leaves a focused input alone; a settled edit always reconciles it', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const input = h.input(D.count);
  input.focus();
  input.value = '9';
  binding.syncSettingRow(h.host, D.count, 4, { inventory });
  assert.equal(input.value, '9', 'typing in progress is never overwritten by a poll');
  binding.syncSettingRow(h.host, D.count, 4, { inventory, force: true });
  assert.equal(input.value, '4', 'a settled edit reconciles even while focused');
  h.setMode('reject');
  input.focus();
  h.change(D.count, '9');
  await flush();
  assert.equal(input.value, '4', 'a refused write rolls the focused field back to the acknowledged value');
  assert.equal(h.row(D.count).getAttribute('data-state'), 'error');
});

test('a re-render caused by another field\'s optimistic apply keeps every pending sibling busy', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const render = () => { h.host.innerHTML = ALL.map((d) => binding.renderSettingRow(d, h.registry.read(d), { inventory })).join(''); };
  const adapter = h.registry.get('bindTest');
  const apply = adapter.apply;
  adapter.apply = (next, keys) => { apply(next, keys); render(); };
  h.setMode('hold');
  h.change(D.count, '6');
  h.change(D.name, 'abc');
  assert.equal(h.pendingWrites.length, 1);
  assert.equal(h.input(D.count).disabled, true, 'the first field stays busy after the sibling re-rendered it');
  assert.equal(h.input(D.name).disabled, true);
  h.pendingWrites[0].resolve(h.pendingWrites[0].payload);
  await flush();
  assert.equal(h.input(D.count).disabled, false, 'settled');
  assert.equal(h.input(D.name).disabled, true, 'still in flight after the sibling settled and re-rendered');
  h.pendingWrites[1].resolve(h.pendingWrites[1].payload);
  await flush();
  assert.equal(h.input(D.name).disabled, false);
});

test('a refused segmented choice rolls back its selection and its tab stop', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const group = h.host.querySelector('[data-inv-segmented="bindTestMode"]');
  const option = (value) => group.querySelector(`[data-value="${value}"]`);
  h.setMode('reject');
  inventory.segmentedControl.select(group, 'b');
  assert.equal(option('b').getAttribute('aria-checked'), 'true', 'the click marks the option at once');
  await flush();
  assert.equal(option('a').getAttribute('aria-checked'), 'true');
  assert.equal(option('b').getAttribute('aria-checked'), 'false');
  assert.equal(option('a').getAttribute('tabindex'), '0', 'the tab stop returns with the selection');
  assert.equal(option('b').getAttribute('tabindex'), '-1');
  assert.equal(option('b').disabled, false, 'and the control is usable again');
});

test('a mounted row follows availability, and a settling write never lifts it', () => {
  const dom = new JSDOM('<!doctype html><body><div data-setting-mount="bindTestMode"></div></body>');
  const mount = dom.window.document.querySelector('[data-setting-mount]');
  const options = () => [...mount.querySelectorAll('.inv-segmented-option')];
  const group = () => mount.querySelector('[data-inv-segmented="bindTestMode"]');
  const revert = () => mount.querySelector('[data-setting-revert="bindTestMode"]');

  binding.mountSettingRow(mount, D.mode, 'b', { inventory, disabled: true });
  const first = group();
  assert.equal(first.getAttribute('aria-disabled'), 'true');
  assert.equal(first.classList.contains('inv-segmented--disabled'), false, 'dimmed once, by its disabled options');
  assert.ok(options().every((el) => el.disabled), 'no option can be chosen while unavailable');
  assert.equal(revert().disabled, true, 'Revert is unavailable too');

  binding.mountSettingRow(mount, D.mode, 'b', { inventory, disabled: false });
  assert.equal(group(), first, 'the row is patched in place');
  assert.equal(first.hasAttribute('aria-disabled'), false);
  assert.ok(options().every((el) => !el.disabled));
  assert.equal(revert().disabled, false);

  // A write in flight, then the section becomes unavailable before it settles.
  binding.setRowBusy(mount, D.mode, true, { inventory });
  binding.mountSettingRow(mount, D.mode, 'b', { inventory, disabled: true });
  binding.setRowBusy(mount, D.mode, false, { inventory });
  assert.ok(options().every((el) => el.disabled), 'the settle leaves the availability restriction in place');
  binding.mountSettingRow(mount, D.mode, 'b', { inventory, disabled: false });
  assert.ok(options().every((el) => !el.disabled));
  dom.window.close();
});

test('a Revert that appears while the row is locked is locked with it', () => {
  const dom = new JSDOM('<!doctype html><body><div data-setting-mount="bindTestMode"></div></body>');
  const mount = dom.window.document.querySelector('[data-setting-mount]');
  const revert = () => mount.querySelector('[data-setting-revert="bindTestMode"]');

  // Busy: a background render patches the meta line while the save is in flight.
  binding.mountSettingRow(mount, D.mode, 'a', { inventory });
  assert.equal(revert(), null, 'the default value has no Revert');
  binding.setRowBusy(mount, D.mode, true, { inventory });
  binding.mountSettingRow(mount, D.mode, 'b', { inventory });
  assert.equal(revert().disabled, true, 'busy covers the new Revert');
  binding.setRowBusy(mount, D.mode, false, { inventory });
  assert.equal(revert().disabled, false, 'and the settle releases it');

  // Rendered unavailable from the start.
  const html = binding.renderSettingRow(D.mode, 'b', { inventory, disabled: true });
  mount.innerHTML = html;
  assert.equal(revert().disabled, true, 'a row rendered disabled cannot be reverted');
  dom.window.close();
});

test('the control that had focus when its write began gets it back on settle, unless the person moved on', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  h.setMode('hold');
  const input = h.input(D.count);
  // A browser drops focus from a control that becomes disabled; jsdom keeps it, so move it off by hand.
  const dropFocus = () => {
    const other = h.document.body.appendChild(h.document.createElement('button'));
    other.focus();
    other.blur();
    other.remove();
  };
  input.focus();
  h.change(D.count, '6');
  assert.equal(input.disabled, true);
  dropFocus();
  assert.equal(h.document.activeElement, h.document.body);
  h.pendingWrites[0].resolve(h.pendingWrites[0].payload);
  await flush();
  assert.equal(h.document.activeElement, input, 'focus returns to the edited control');

  input.focus();
  h.change(D.count, '7');
  dropFocus();
  h.input(D.name).focus();
  h.pendingWrites[1].resolve(h.pendingWrites[1].payload);
  await flush();
  assert.equal(h.document.activeElement, h.input(D.name), 'focus the person moved elsewhere is not taken back');
});

test('an arrow-key choice keeps focus on the chosen option across its save, and on the restored one after a refusal', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  inventory.segmentedControl.initSegmentedHandlers(h.document);
  const group = h.host.querySelector('[data-inv-segmented="bindTestMode"]');
  const option = (value) => group.querySelector(`[data-value="${value}"]`);
  const arrow = (from, key) => from.dispatchEvent(new h.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const dropFocus = () => {
    const other = h.document.body.appendChild(h.document.createElement('button'));
    other.focus();
    other.blur();
    other.remove();
  };

  h.setMode('hold');
  option('a').focus();
  arrow(option('a'), 'ArrowRight');
  assert.equal(option('b').disabled, true, 'the row locks while the save is in flight');
  dropFocus();
  h.pendingWrites[0].resolve(h.pendingWrites[0].payload);
  await flush();
  assert.equal(option('b').getAttribute('aria-checked'), 'true');
  assert.equal(h.document.activeElement, option('b'), 'focus is on the chosen option, so the next arrow continues from it');

  h.setMode('reject');
  arrow(option('b'), 'ArrowLeft');
  await flush();
  assert.equal(option('b').getAttribute('aria-checked'), 'true', 'the refused choice rolled back');
  assert.equal(h.document.activeElement, option('b'), 'and focus went back with the selection');
});

test('focus comes back to the chosen option when the save repainted the row', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  inventory.segmentedControl.initSegmentedHandlers(h.document);
  const option = (value) => h.host.querySelector(`[data-inv-segmented="bindTestMode"] [data-value="${value}"]`);
  h.setMode('hold');
  const first = option('a');
  first.focus();
  first.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  // A section that rebuilds its rows on apply: the focused node is gone.
  h.host.innerHTML = ALL.map((d) => binding.renderSettingRow(d, h.registry.read(d), { inventory })).join('');
  assert.equal(h.document.activeElement, h.document.body);
  h.pendingWrites[0].resolve(h.pendingWrites[0].payload);
  await flush();
  assert.notEqual(option('b'), null);
  assert.equal(h.document.activeElement, option('b'));
});

// Settings › Tools switches stay usable while a save is in flight; the coordinator queues the
// next write, so the last click wins (owner, 2026-11-15). Other switches keep the lock.
test('a switch that opts out of the save lock stays usable and its last click wins', async (t) => {
  const { descriptors } = require('./helpers/settings-field-binding-harness');
  const live = descriptors.defineSettingDescriptor({ id: 'bindTestLiveFlag', sectionId: 'tools', kind: 'boolean', default: true, adapterId: 'bindTestLive', key: 'nested.flag', lockWhileSaving: false, copy: { label: 'Live', description: 'A switch.' } });
  assert.equal(D.flag.lockWhileSaving, true, 'locking stays the default');
  assert.equal(descriptors.getSettingDescriptor('settings-tool-config-fileTools').lockWhileSaving, false);
  const h = harness({ descriptors: [live] });
  t.after(() => h.dispose());
  const track = h.host.querySelector('[data-inv-toggle="bindTestLiveFlag"]');
  h.setMode('hold');
  h.toggle('bindTestLiveFlag', false);
  assert.equal(h.row(live).getAttribute('data-state'), 'busy', 'the row still shows the save');
  assert.equal(track.disabled, false, 'the switch takes another click');
  h.toggle('bindTestLiveFlag', true);
  assert.equal(h.pendingWrites.length, 1, 'the second click queues behind the first');
  h.pendingWrites[0].resolve(h.pendingWrites[0].payload);
  await flush();
  assert.equal(track.disabled, false);
  h.pendingWrites[1].resolve(h.pendingWrites[1].payload);
  await flush();
  assert.equal(h.registry.read(live), true, 'the last click is what is saved');
  assert.equal(h.calls.at(-1).nested.flag, true);
  assert.equal(track.getAttribute('aria-checked'), 'true');
});

/* ── Row 193 C4: the switch revert, and the group helper (D2 A) ── */

test('a changed switch has a revert slot naming its default; an unchanged one has an empty slot and no Modified', async (t) => {
  const changed = harness({ initial: { nested: { flag: false } } });
  const same = harness();
  t.after(() => { changed.dispose(); same.dispose(); });
  const row = changed.row(D.flag);
  assert.equal(row.getAttribute('data-setting-kind'), 'toggle');
  const revert = row.querySelector('.settings-field-title-row [data-setting-revert-slot="bindTestFlag"] [data-setting-revert="bindTestFlag"]');
  assert.ok(revert, 'the revert sits on the name line');
  assert.equal(revert.getAttribute('title'), 'Revert to On');
  assert.equal(revert.getAttribute('aria-label'), 'Revert Flag to On');
  assert.equal(row.querySelector('.settings-field-meta'), null, 'a switch shows no Modified word');
  const slot = same.row(D.flag).querySelector('[data-setting-revert-slot="bindTestFlag"]');
  assert.ok(slot, 'the slot is always laid out');
  assert.equal(slot.innerHTML, '', 'and empty while the switch is at its default');
  assert.equal(same.row(D.flag).querySelector('.settings-field-meta'), null);
  changed.click('[data-setting-revert="bindTestFlag"]');
  await flush();
  assert.equal(changed.registry.read(D.flag), true, 'the revert writes the default');
  assert.equal(changed.row(D.flag).querySelector('[data-setting-revert-slot]').innerHTML, '');
  same.toggle('bindTestFlag', false);
  await flush();
  assert.equal(same.row(D.flag).querySelector('[data-setting-revert="bindTestFlag"]').getAttribute('title'), 'Revert to On', 'a switch changed here gets its revert in place');
});

test('dropdowns, numbers and text keep Modified and the revert exactly as before', (t) => {
  const h = harness({ initial: { count: 7 } });
  t.after(() => h.dispose());
  const row = h.row(D.count);
  assert.equal(row.querySelector('.settings-field-meta-modified').textContent, 'Modified');
  assert.equal(row.querySelector('[data-setting-revert]').getAttribute('title'), 'Revert to 4 items');
  assert.equal(row.getAttribute('data-setting-kind'), null);
});

test('the group helper writes the off reason once on the master row and as each child control description', (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const master = h.row(D.flag);
  const children = [h.row(D.count), h.row(D.mode)];
  binding.applyGroupOffReason(master, children, { off: true });
  const lines = master.querySelectorAll('.settings-field-reason');
  assert.equal(lines.length, 1, 'written once');
  assert.equal(lines[0].textContent, 'Off. The settings below keep their values and can be changed again when this is on.');
  assert.equal(master.querySelector('.settings-field-help').textContent, 'A switch.', 'the help stays; the reason is a second line');
  children.forEach((child) => {
    assert.equal(child.getAttribute('data-setting-parent-off'), 'true');
    assert.equal(child.querySelector('.settings-field-reason'), null, 'no child prints the reason');
    const described = child.querySelectorAll('.settings-field-control [aria-description]');
    assert.ok(described.length >= 1, 'the control carries the description');
    described.forEach((el) => assert.equal(el.getAttribute('aria-description'), 'Turn on "Flag" to change this.'));
    assert.equal(child.querySelector('.settings-field-control [title]').getAttribute('title'), 'Turn on "Flag" to change this.');
  });
  binding.applyGroupOffReason(master, children, { off: true });
  assert.equal(master.querySelectorAll('.settings-field-reason').length, 1, 'a repeat does not stack lines');
  binding.applyGroupOffReason(master, children, { off: false });
  assert.equal(master.querySelector('.settings-field-reason'), null);
  children.forEach((child) => {
    assert.equal(child.hasAttribute('data-setting-parent-off'), false);
    assert.equal(child.querySelector('[aria-description]'), null);
  });
});

test('row 193 C5: Language is restart-required, so its row shows Restart to apply while a restart is owed', (t) => {
  const { restartList } = require('../renderer/shell/renderer-settings-foundation.js');
  const language = require('../renderer/shell/renderer-settings-field-descriptors.js').getSettingDescriptor('uiLanguageSelect');
  restartList.clear();
  t.after(() => restartList.clear());
  const optionSources = { uiLanguages: [{ value: 'en', label: 'English' }, { value: 'ja', label: 'Japanese' }] };
  const paint = () => new JSDOM('<body>' + binding.renderSettingRow(language, 'ja', { inventory, optionSources }) + '</body>').window.document.querySelector('.settings-field');
  assert.equal(language.restartRequired, true);
  assert.equal(paint().querySelector('.settings-field-tag'), null, 'nothing owed at start');
  restartList.track(language.id, 'Language', 'en', 'ja');
  const tag = paint().querySelector('.settings-field-tag');
  assert.equal(tag.textContent, 'Restart to apply');
  assert.equal(tag.getAttribute('data-tone'), 'restart');
  restartList.track(language.id, 'Language', 'en', 'en');
  assert.equal(paint().querySelector('.settings-field-tag'), null, 'reverting clears the tag');
});

test('row 202 S2: committed edits and reverts record before/after and who; failed writes and no-ops do not', async (t) => {
  const recorded = [];
  const prevShell = globalThis.jennyShell;
  globalThis.jennyShell = { settingsChangeLog: { record: (entry) => { recorded.push(entry); return Promise.resolve({ ok: true }); } } };
  const h = harness({ initial: { count: 4, nested: { flag: true } } });
  t.after(() => { h.dispose(); globalThis.jennyShell = prevShell; });

  h.change(D.count, '7');
  await flush();
  assert.deepEqual(recorded, [{ settingId: D.count.id, before: 4, after: 7, who: 'you' }]);

  h.click('[data-setting-revert="bindTestCount"]');
  await flush();
  assert.deepEqual(recorded[1], { settingId: D.count.id, before: 7, after: 4, who: 'reset' });

  // No-op does not record.
  h.change(D.count, '4');
  await flush();
  assert.equal(recorded.length, 2);

  // Refused write does not record.
  h.setMode('reject');
  h.toggle('bindTestFlag', false);
  await flush();
  assert.equal(recorded.length, 2);
});
