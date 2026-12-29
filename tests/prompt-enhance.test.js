'use strict';

// Row 247: the main-process half of Enhance prompt. Refusals, the lost-item check, cancel and logs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_DRAFT_CHARS, cancelEnhancePrompt, enhancePrompt, findLostItem } = require('../services/backend/prompt-enhance');

function setup({ answer = 'Fix the login bug.', session = null, ...over } = {}) {
  const calls = [];
  const logs = [];
  const service = {
    currentStatus: { model_loaded: true }, currentModel: 'local-1', currentEngineType: 'ollama', sidecarClient: {},
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) }, sessionStore: { getSession: () => session },
    featureFlags: { session_offline_lockdown: true },
    _emitServiceLog: (...entry) => logs.push(entry), ...over,
  };
  const requestInference = async (_service, method, params, options) => {
    calls.push({ method, params, options });
    return typeof answer === 'function' ? answer(options) : { text: answer };
  };
  let n = 0;
  const run = (draft = 'fix login bug', extra = {}) => enhancePrompt(service, { requestId: `r-${n += 1}`, sessionId: 's1', draft, ...extra }, { requestInference });
  return { calls, logs, service, run };
}

test('sends only the draft, preemptibly, and answers with the rewrite', async () => {
  const h = setup();
  assert.deepEqual(await h.run('  fix login bug '), { ok: true, text: 'Fix the login bug.' });
  assert.equal(h.calls[0].method, 'prompt.enhance');
  assert.deepEqual(Object.keys(h.calls[0].params).sort(), ['accept_version', 'draft']);
  assert.equal(h.calls[0].params.draft, 'fix login bug');
  assert.equal(h.calls[0].options.preemptible, true);
  assert.deepEqual(await setup({ answer: 'fix login bug' }).run(), { ok: true, text: 'fix login bug', unchanged: true });
});

test('a malformed request never reaches the model', async () => {
  const h = setup();
  for (const [draft, extra] of [['', {}], [' \n', {}], ['x'.repeat(MAX_DRAFT_CHARS + 1), {}], [42, {}], ['x', { requestId: 'a b' }], ['x', { requestId: null }]]) {
    assert.deepEqual(await h.run(draft, extra), { ok: false, reason: 'invalid' });
  }
  assert.deepEqual(await enhancePrompt(h.service, null), { ok: false, reason: 'invalid' });
  assert.equal(h.calls.length, 0);
});

test('says why it cannot run: off, starting, no model', async () => {
  const cases = [
    ['off', { featureFlags: { prompt_enhance: false } }],
    ['not_ready', { sidecarClient: null }],
    ['not_ready', { sidecarManager: { getStatus: () => ({ phase: 'starting' }) } }],
    ['no_model', { currentStatus: {}, currentModel: '' }],
  ];
  for (const [reason, over] of cases) {
    const h = setup(over);
    assert.equal((await h.run()).reason, reason);
    assert.equal(h.calls.length, 0);
  }
});

test('Force local switched on while a cloud model is loaded: the draft goes nowhere', async () => {
  const offlineIntelligenceService = { getMode: () => 'local_only' };
  const cloud = setup({ currentEngineType: 'chatgpt', currentModel: 'gpt-5.1', offlineIntelligenceService });
  assert.equal((await cloud.run()).reason, 'no_model');
  assert.equal(cloud.calls.length, 0);
  assert.equal((await setup({ offlineIntelligenceService }).run()).ok, true, 'a local model still rewrites');
});

test('a draft never reaches a cloud model its own chat would not use', async () => {
  const cloud = { currentEngineType: 'claude', currentModel: 'cloud-1' };
  const cases = [
    ['offline_chat', { lockdown: true, preferred_model: 'cloud-1' }],
    ['other_model', { preferred_model: 'local-1' }],
    [undefined, { preferred_model: 'cloud-1' }],
    [undefined, { preferred_model: '' }],
    [undefined, null],
  ];
  for (const [reason, session] of cases) {
    const h = setup({ ...cloud, session });
    assert.equal((await h.run()).reason, reason);
    assert.equal(h.calls.length, reason ? 0 : 1);
  }
  assert.equal((await setup({ session: { lockdown: true, preferred_model: 'local-2' } }).run()).ok, true, 'a local engine is always allowed');
});

test('a rewrite that loses a file, link, code, quote or number is refused and named', () => {
  const lost = [
    ['fix @src/a.js please', 'Fix it.', '@src/a.js'],
    ['see (@src/a.js), ok', 'See it.', '@src/a.js'],
    ['read https://x.test/a?b=1.', 'Read it.', 'https://x.test/a?b=1'],
    ['run `npm t`', 'Run the tests.', '`npm t`'],
    ['this:\n```js\nlet a;\n```', 'This: let a;', '```js\nlet a;\n```'],
    ['open C:\\work\\notes.txt', 'Open the notes.', 'C:\\work\\notes.txt'],
    ['csv-writer.js breaks', 'The writer breaks.', 'csv-writer.js'],
    ['call it "Blue Moon"', 'Call it Blue.', 'Blue Moon'],
    ['wait 1500 ms', 'Wait a while.', '1500'],
    ['use @a.js here', 'Use @a.jsx here.', '@a.js'],
    ['set it to 3.5', 'Set it to 35.', '3.5'],
    ['retry 3 times', 'Retry 5 times.', '3'],
  ];
  for (const [draft, rewrite, item] of lost) assert.equal(findLostItem(draft, rewrite), item, draft);
  const kept = [
    ['fix @src/a.js, thx', 'Fix @src/a.js, please.'],
    ['wait 1500 ms', 'Wait 1,500 ms.'],
    ['meet at 10:30', 'Meet at 10:30.'],
    ['i.e. mail me@x.test', 'That is, mail me@x.test.'],
    ['fix it.then test', 'Fix it. Then test.'],
    ['say "hi"', 'Say “hi”.'],
    ['a 2nd try', 'A second try.'],
    ['fix 3 things: a, b', 'Fix three things:\n1. a\n2. b'],
    ['rename "Save" so it says "Store"', 'Change the label "Save" to "Store".'],
  ];
  for (const [draft, rewrite] of kept) assert.equal(findLostItem(draft, rewrite), '', draft);
});

test('an unusable or lossy answer keeps the draft', async () => {
  assert.deepEqual(await setup({ answer: '' }).run(), { ok: false, reason: 'unusable' });
  assert.deepEqual(await setup({ answer: 'An essay. '.repeat(100) }).run(), { ok: false, reason: 'unusable' });
  assert.deepEqual(await setup({ answer: 'Fix it.' }).run('fix @a.js'), { ok: false, reason: 'lost_item', item: '@a.js' });
});

test('a full stop straight after an @file gets a space, so the file still attaches', async () => {
  assert.equal((await setup({ answer: 'Please fix @src/a.js. Then test.' }).run('fix @src/a.js then test')).text, 'Please fix @src/a.js . Then test.');
});

test('a full lane is busy, a preemption is a cancel, anything else a failure', async () => {
  const fail = (reason) => setup({ answer: () => { throw Object.assign(new Error('no: fix login bug'), { reason }); } });
  assert.equal((await fail('lane_capacity').run()).reason, 'busy');
  assert.equal((await fail('auxiliary_preempted').run()).reason, 'cancelled');
  const failed = fail('');
  assert.equal((await failed.run()).reason, 'failed');
  assert.equal(failed.logs[0][0], 'WARN');
});

test('cancel aborts the running request once', async () => {
  const h = setup({ answer: ({ cancelSignal }) => new Promise((_, reject) => { cancelSignal.addEventListener('abort', () => reject(new Error('aborted'))); }) });
  const pending = h.run('fix it', { requestId: 'mine' });
  assert.deepEqual(await h.run('fix it', { requestId: 'mine' }), { ok: false, reason: 'invalid' }, 'an id in use is refused');
  assert.deepEqual(cancelEnhancePrompt('mine'), { ok: true });
  assert.deepEqual(await pending, { ok: false, reason: 'cancelled' });
  assert.deepEqual(cancelEnhancePrompt('mine'), { ok: false });
});

test('the log carries sizes and an outcome, never the text', async () => {
  const h = setup({ answer: 'Fix the secret bug.' });
  await h.run('fix secret bug');
  assert.deepEqual(h.logs.map(([level, event, d]) => [level, event, d.outcome, d.draftChars]), [['INFO', 'prompt_enhance.finished', 'rewritten', 14]]);
  assert.doesNotMatch(JSON.stringify(h.logs), /secret/);
});

test('the usage records count in the draft\'s chat and never reach the answer', async () => {
  const noted = [];
  const h = setup({
    usageHistory: { noteAuxiliaryUsage: (...args) => noted.push(args) },
    sidecarClient: { request: async () => ({ text: 'Fix the login bug.', auxiliary_usage: [{ kind: 'assist' }] }) },
  });
  const answer = await enhancePrompt(h.service, { requestId: 'usage-1', sessionId: 's1', draft: 'fix login bug' });
  assert.deepEqual(answer, { ok: true, text: 'Fix the login bug.' });
  assert.deepEqual(noted, [['s1', { kind: 'assist' }]]);
});
