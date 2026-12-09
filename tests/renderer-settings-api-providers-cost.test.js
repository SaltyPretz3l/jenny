'use strict';

// new-test-file: the provider drawer's cost rows (row 166 P2: Prompt cache, Credit left, Warn me
// below, Tune…) are a surface of their own, and the row-78 file is at its 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { formatUsd } = require('../renderer/shell/renderer-settings-api-providers-view.js');
const { action, claude, click, credit, harness, providerState, settle } = require('./helpers/renderer-settings-api-providers-harness');

const field = (host, id) => host.querySelector(`[data-settings-field="${id}"]`);
const help = (host, id) => field(host, id).querySelector('.settings-field-help').textContent;
const labels = (host, id) => [...field(host, id).querySelectorAll('button:not([role="radio"])')].map((b) => b.textContent);
const openClaude = async (t, overrides, extra) => {
  const h = harness(t, providerState({ instances: [claude(overrides)] }), extra);
  h.controller.bind();
  await settle();
  return { ...h, host: h.open('api:anthropic') };
};
const type = (dom, input, value, eventName = 'change') => {
  input.value = value;
  input.dispatchEvent(new dom.window.Event(eventName, { bubbles: true }));
};

test('the cost rows sit after the key row and before the model list, in their unset forms', async (t) => {
  const h = await openClaude(t);
  const order = [...h.host.querySelectorAll('[data-settings-field], .api-providers-models')]
    .map((node) => node.getAttribute('data-settings-field') || 'models');
  assert.deepEqual(order, ['apiProvidersName', 'apiProvidersEndpoint', 'apiProvidersKey',
    'apiProvidersCacheTtlRow', 'apiProvidersCredit', 'apiProvidersCreditWarn', 'models', 'apiProvidersRemove']);
  assert.match(help(h.host, 'apiProvidersCacheTtlRow'), /^How long Anthropic keeps the start of a chat ready to reuse\./);
  assert.deepEqual([...h.host.querySelectorAll('[role="radio"]')].map((o) => [o.textContent, o.getAttribute('aria-checked')]), [['1 hour', 'true'], ['5 minutes', 'false']]);
  assert.match(help(h.host, 'apiProvidersCredit'), /^Type the credit the Console.s billing page shows/);
  assert.deepEqual(labels(h.host, 'apiProvidersCredit'), ['Save', 'Open Console']);
  assert.equal(field(h.host, 'apiProvidersCreditWarn').querySelector('input').disabled, true);
  assert.equal(help(h.host, 'apiProvidersCreditWarn'), 'Set a credit figure first.');
});

test('a set credit reads as an estimate with its sum in the help; amber below the warning level and at $0.00', async (t) => {
  const set = await openClaude(t, { credit: credit() });
  const value = field(set.host, 'apiProvidersCredit').querySelector('.api-providers-credit-value');
  assert.equal(value.textContent, 'about $35.83');
  assert.equal(value.classList.contains('api-providers-credit-value--low'), false);
  assert.equal(help(set.host, 'apiProvidersCredit'),
    'An estimate: the $50.00 you entered on 3 Dec, less about $14.17 Jenny has spent on this key since. Spending anywhere else on this account is not seen, so check the Console now and then.');
  assert.deepEqual(labels(set.host, 'apiProvidersCredit'), ['Update…', 'Open Console']);
  assert.equal(field(set.host, 'apiProvidersCreditWarn').querySelector('input').value, '5.00');
  assert.equal(help(set.host, 'apiProvidersCreditWarn'), 'When the estimate drops below this, a chat on this key says so once a day.');
  for (const [overrides, text] of [[{ estimateUsd: 3.62, spentUsd: 46.38, low: true }, 'about $3.62'],
    [{ estimateUsd: 0, low: true, outAt: '2026-12-05T10:00:00.000Z' }, 'about $0.00']]) {
    const h = await openClaude(t, { credit: credit(overrides) });
    const figure = field(h.host, 'apiProvidersCredit').querySelector('.api-providers-credit-value');
    assert.equal(figure.textContent, text);
    assert.ok(figure.classList.contains('api-providers-credit-value--low'), text);
  }
});

test('a provider that is not Anthropic-format greys the three rows with their reasons and sends nothing', async (t) => {
  const h = harness(t, providerState());
  h.controller.bind();
  await settle();
  const host = h.open();
  assert.match(help(host, 'apiProvidersCacheTtlRow'), /^Only Anthropic-format providers let Jenny choose how long the cache is kept\. This one keeps it its own way\.$/);
  assert.equal(host.querySelector('.inv-segmented').getAttribute('aria-disabled'), 'true');
  assert.equal(help(host, 'apiProvidersCredit'), 'Jenny can estimate spend, and so the credit left, only for Anthropic-format providers.');
  assert.equal(field(host, 'apiProvidersCredit').querySelector('input').disabled, true);
  assert.equal(action(host, 'apiProvidersCreditSave').disabled, true);
  assert.equal(field(host, 'apiProvidersCreditWarn').querySelector('input').disabled, true);
  assert.equal(help(host, 'apiProvidersCreditWarn'), 'Jenny can estimate spend only for Anthropic-format providers.');
  click(h.dom, host.querySelector('[data-value="5m"]'));
  click(h.dom, action(host, 'apiProvidersCreditSave'));
  await settle();
  assert.deepEqual(h.recorder.calls, []);
});

test('the prompt cache toggle saves at once; a refusal restores the old value and says why', async (t) => {
  const h = await openClaude(t);
  const cache = () => field(h.host, 'apiProvidersCacheTtlRow');
  click(h.dom, cache().querySelector('[data-value="5m"]'));
  await settle();
  assert.deepEqual(h.recorder.calls, [['setCacheTtl', { instanceId: 'anthropic', cacheTtl: '5m' }]]);
  h.recorder.push(providerState({ instances: [claude({ cacheTtl: '5m' })] }));
  await settle();
  assert.equal(cache().querySelector('[aria-checked="true"]').getAttribute('data-value'), '5m');
  h.recorder.bridge.setCacheTtl = async () => ({ ok: false, code: 'cache_ttl_unsupported' });
  click(h.dom, cache().querySelector('[data-value="1h"]'));
  await settle();
  assert.equal(cache().querySelector('[aria-checked="true"]').getAttribute('data-value'), '5m', 'the old value is back');
  assert.match(cache().querySelector('.settings-field-error').textContent, /Only Anthropic-format providers/);
});

test('Save sends the dollar amount with the warning level; empty clears; bad input sends nothing', async (t) => {
  const h = await openClaude(t);
  const input = () => field(h.host, 'apiProvidersCredit').querySelector('input');
  type(h.dom, input(), '50', 'input');
  click(h.dom, action(h.host, 'apiProvidersCreditSave'));
  await settle();
  assert.deepEqual(h.recorder.calls.at(-1), ['setCredit', { instanceId: 'anthropic', amountUsd: 50 }]);
  h.recorder.calls.length = 0;
  for (const bad of ['-1', '1000000.01', '1.234']) {
    type(h.dom, input(), bad, 'input');
    click(h.dom, action(h.host, 'apiProvidersCreditSave'));
    await settle();
    assert.match(field(h.host, 'apiProvidersCredit').querySelector('.settings-field-error').textContent, /\$0 to \$1,000,000/, bad);
  }
  assert.deepEqual(h.recorder.calls, [], 'invalid input never reaches the main process');
  type(h.dom, input(), '', 'input');
  click(h.dom, action(h.host, 'apiProvidersCreditSave'));
  await settle();
  assert.deepEqual(h.recorder.calls, [['setCredit', { instanceId: 'anthropic', amountUsd: null }]]);
});

test('Update… opens the dollar field, Cancel goes back, Save restarts the count with the stored warning level', async (t) => {
  const h = await openClaude(t, { credit: credit({ warnUsd: 8 }) });
  click(h.dom, action(h.host, 'apiProvidersCreditUpdate'));
  assert.deepEqual(labels(h.host, 'apiProvidersCredit'), ['Save', 'Cancel', 'Open Console']);
  assert.equal(h.doc.activeElement, field(h.host, 'apiProvidersCredit').querySelector('input'));
  click(h.dom, action(h.host, 'apiProvidersCreditCancel'));
  assert.equal(field(h.host, 'apiProvidersCredit').querySelector('.api-providers-credit-value').textContent, 'about $35.83');
  click(h.dom, action(h.host, 'apiProvidersCreditUpdate'));
  type(h.dom, field(h.host, 'apiProvidersCredit').querySelector('input'), '20.5', 'input');
  click(h.dom, action(h.host, 'apiProvidersCreditSave'));
  await settle();
  assert.deepEqual(h.recorder.calls.at(-1), ['setCredit', { instanceId: 'anthropic', amountUsd: 20.5 }]);
});

test('Warn me below saves the level alone (no amount); a bad level sends nothing', async (t) => {
  const h = await openClaude(t, { credit: credit() });
  const input = () => field(h.host, 'apiProvidersCreditWarn').querySelector('input');
  type(h.dom, input(), '7.5');
  await settle();
  assert.deepEqual(h.recorder.calls, [['setCredit', { instanceId: 'anthropic', warnUsd: 7.5 }]]);
  h.recorder.calls.length = 0;
  for (const bad of ['x1', '', '2000000']) type(h.dom, input(), bad);
  await settle();
  assert.deepEqual(h.recorder.calls, []);
  assert.match(field(h.host, 'apiProvidersCreditWarn').querySelector('.settings-field-error').textContent, /\$0 to \$1,000,000/);
});

test('the first credit enables Warn me below with the stored level, not the blank it had while disabled', async (t) => {
  const h = await openClaude(t);
  type(h.dom, field(h.host, 'apiProvidersCredit').querySelector('input'), '50', 'input');
  click(h.dom, action(h.host, 'apiProvidersCreditSave'));
  await settle();
  h.recorder.push(providerState({ instances: [claude({ credit: credit({ amountUsd: 50, spentUsd: 0, estimateUsd: 50, warnUsd: 5 }) })] }));
  await settle();
  const warn = field(h.host, 'apiProvidersCreditWarn').querySelector('input');
  assert.deepEqual([warn.disabled, warn.value], [false, '5.00']);
});

test('text the browser cannot read as a number is refused, not saved as a cleared credit', async (t) => {
  const h = await openClaude(t);
  const input = field(h.host, 'apiProvidersCredit').querySelector('input');
  input.value = '';
  Object.defineProperty(input, 'validity', { value: { badInput: true, valid: false } });
  click(h.dom, action(h.host, 'apiProvidersCreditSave'));
  await settle();
  assert.deepEqual(h.recorder.calls.filter(([name]) => name === 'setCredit'), []);
  assert.match(field(h.host, 'apiProvidersCredit').querySelector('.settings-field-error').textContent, /\$0 to \$1,000,000/);
});

test('a pushed credit change repaints the figure and keeps typing and focus where they were', async (t) => {
  const h = await openClaude(t, { credit: credit() });
  const warn = field(h.host, 'apiProvidersCreditWarn').querySelector('input');
  warn.value = '12';
  warn.focus();
  h.recorder.push(providerState({ instances: [claude({ credit: credit({ estimateUsd: 30, spentUsd: 20 }) })] }));
  await settle();
  assert.equal(field(h.host, 'apiProvidersCredit').querySelector('.api-providers-credit-value').textContent, 'about $30.00');
  const after = field(h.host, 'apiProvidersCreditWarn').querySelector('input');
  assert.deepEqual([after.value, h.doc.activeElement === after], ['12', true]);
  field(h.host, 'apiProvidersCacheTtlRow').querySelector('[data-value="1h"]').focus();
  h.recorder.push(providerState({ instances: [claude({ credit: credit() })] }));
  await settle();
  assert.equal(h.doc.activeElement, field(h.host, 'apiProvidersCacheTtlRow').querySelector('[data-value="1h"]'));
});

test('Tune… on each model row opens the Tune drawer for the namespaced id; Open Console opens the billing page', async (t) => {
  const tuned = [];
  let consoles = 0;
  const h = await openClaude(t, {}, { openModelTuning: (...args) => tuned.push(args), openConsole: () => { consoles += 1; } });
  const links = [...h.host.querySelectorAll('[data-action="apiProvidersTune"]')];
  assert.deepEqual(links.map((link) => link.getAttribute('data-model')), ['api-provider/anthropic/qwen/qwen4', 'api-provider/anthropic/zeta/unknown']);
  assert.ok(links.every((link) => link.textContent === 'Tune…' && link.classList.contains('cloud-models-link')));
  assert.match(links[0].parentElement.textContent, /Limits… · Tune…$/);
  click(h.dom, links[1]);
  assert.deepEqual(tuned, [['api-provider/anthropic/zeta/unknown', links[1]]]);
  click(h.dom, action(h.host, 'apiProvidersOpenConsole'));
  assert.equal(consoles, 1);
});
