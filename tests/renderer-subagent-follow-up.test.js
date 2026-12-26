'use strict';
// new-test-file: Follow up on a finished helper (row 257 3D) is a new lazily loaded module with its own preview cache, dialogs and IPC calls.

/* The Follow up composer of the helper detail on a fake `subagentControl` and a fake confirm dialog: what the preview enables, what the
 * three answers of resumeHelper do (started, settings changed, fresh only), the refusals, the one in-flight request and the size cap. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const followUpModule = require('../renderer/chat/renderer-subagent-follow-up');

const flush = async (n = 8) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const RESUME_ID = /^[A-Za-z0-9_-]{8,128}$/;
const AVAILABLE = { ok: true, state: 'available', attempt: 2, source: { provider: 'local', model: 'glimmer', effort: 'low' }, report: 'Done.' };

function finished(extra = {}) {
  return { key: 'session:hs-1', label: 'Reader', terminal: true, status: 'completed', terminalReason: '', source: 'session', helperSessionId: 'hs-1', endedAt: 5_000, attempt: 1, ...extra };
}

function rig(t, { child = finished(), preview = AVAILABLE, replies = [], confirms = [], previewImpl = null } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { url: 'https://jenny.local/chat' });
  const win = dom.window;
  const doc = win.document;
  const calls = { preview: [], resume: [], confirm: [], opened: [] };
  const queue = [...replies];
  const answers = [...confirms];
  win.jennyShell = { subagentControl: {
    previewResume: async (request) => { calls.preview.push(request); if (previewImpl) return previewImpl(request); if (preview instanceof Error) throw preview; return preview; },
    resumeHelper: async (request) => {
      calls.resume.push(request);
      const reply = queue.length > 1 ? queue.shift() : queue[0];
      if (reply instanceof Error) throw reply;
      if (typeof reply === 'function') return reply(request);
      return reply;
    },
  } };
  const host = doc.getElementById('host');
  let current = child;
  const c = {
    windowRef: win, documentRef: doc, idSuffix: '', isDisposed: () => false, log: () => {},
    root: () => host, sessionId: () => 'chat-1', model: () => ({ selected: current }), session: () => null,
    source: () => 'helpers', origin: () => null,
    announce: (message) => { const el = host.querySelector('[data-subagent-announce]'); if (el) el.textContent = message; },
    openSession: async (id) => { calls.opened.push(id); return true; },
    confirm: async (spec) => { calls.confirm.push(spec); return answers.length ? answers.shift() : true; },
    render: () => paint(),
  };
  const fu = followUpModule.createFollowUp(c);
  function paint() {
    const field = host.querySelector('textarea');
    const keep = field ? field.value : null;
    host.innerHTML = `<span data-subagent-announce></span>${fu.composer(current, '')}`;
    const next = host.querySelector('textarea');
    if (next && keep !== null && next.value !== keep) next.value = keep;
    fu.sync();
  }
  host.addEventListener('click', (event) => fu.handleClick(event));
  host.addEventListener('input', (event) => fu.handleInput(event));
  t.after(() => { fu.dispose(); win.close(); });
  const rig = {
    win, doc, host, calls, fu,
    $: (selector) => host.querySelector(selector),
    follow: () => host.querySelector('[data-subagent-follow-up="auto"]'),
    fresh: () => host.querySelector('[data-subagent-follow-up="fresh"]'),
    field: () => host.querySelector('textarea[data-subagent-follow-up-text]'),
    live: () => host.querySelector('[data-subagent-announce]').textContent,
    note: () => host.querySelector('.subagent-follow-up-note')?.textContent || '',
    type(text) { const field = rig.field(); field.value = text; field.dispatchEvent(new win.Event('input', { bubbles: true })); },
    setChild(next) { current = next; },
    async open() { paint(); await flush(); },
  };
  return rig;
}

test('before the preview answers both buttons are disabled with no message; an available helper enables both', async (t) => {
  const r = rig(t);
  r.host.innerHTML = `<span data-subagent-announce></span>${r.fu.composer(finished(), '')}`;
  assert.equal(r.follow().getAttribute('aria-disabled'), 'true');
  assert.equal(r.fresh().getAttribute('aria-disabled'), 'true');
  assert.equal(r.follow().getAttribute('title'), null);
  assert.equal(r.note(), '');
  assert.equal(r.field().getAttribute('aria-label'), 'Follow up on this helper');
  assert.equal(r.field().getAttribute('placeholder'), 'Ask a follow-up question');
  assert.equal(r.follow().textContent, 'Follow up');
  assert.equal(r.fresh().textContent, 'Start fresh');
  r.fu.sync();
  await flush();
  assert.deepEqual(r.calls.preview, [{ sessionId: 'chat-1', helperSessionId: 'hs-1' }]);
  r.fu.sync();
  await flush();
  assert.equal(r.calls.preview.length, 1, 'one preview per helper and end time');
  assert.equal(r.follow().hasAttribute('aria-disabled'), false);
  assert.equal(r.fresh().hasAttribute('aria-disabled'), false);
});

test('a running helper, or one with no helper session, has no Follow up composer', async (t) => {
  const r = rig(t);
  assert.equal(r.fu.composer(finished({ terminal: false, status: 'running' }), ''), '');
  assert.equal(r.fu.composer(finished({ helperSessionId: '' }), ''), '');
  assert.equal(r.fu.composer(finished({ terminalReason: 'needs_attention' }), ''), '');
  assert.equal(r.fu.composer(finished({ sessionState: 'promoted' }), ''), '');
});

test('Follow up sends mode auto with a fresh resume id and the trimmed text, clears the composer, says the attempt and opens it', async (t) => {
  const r = rig(t, { replies: [{ ok: true, helperSessionId: 'hs-2', workId: 'w2', attempt: 2, mode: 'exact' }] });
  await r.open();
  r.type('  What about b.js?  ');
  r.follow().click();
  await flush();
  assert.equal(r.calls.resume.length, 1);
  const [request] = r.calls.resume;
  assert.equal(request.sessionId, 'chat-1');
  assert.equal(request.helperSessionId, 'hs-1');
  assert.equal(request.text, 'What about b.js?');
  assert.equal(request.mode, 'auto');
  assert.match(request.resumeId, RESUME_ID);
  assert.equal('confirmDigest' in request, false);
  assert.equal(r.field().value, '', 'the composer is cleared');
  assert.deepEqual(r.calls.opened, ['hs-2']);
  assert.equal(r.live(), 'Following up as attempt 2.');
});

test('an answer without an attempt says Following up.', async (t) => {
  const r = rig(t, { replies: [{ ok: true, helperSessionId: 'hs-2', workId: 'w2', replayed: true }] });
  await r.open();
  r.type('Again');
  r.follow().click();
  await flush();
  assert.equal(r.live(), 'Following up.');
});

test('settings changed: the confirm names the old and new model and effort, Continue sends changed with the digest and a new id', async (t) => {
  const changed = { ok: false, reason: 'settings_changed', changes: ['model'], blocked: false, confirmDigest: 'digest-1',
    change: { from: { provider: 'local', engine: 'llama', model: 'glimmer', effort: 'low' }, to: { provider: 'local', engine: 'llama', model: 'glimmer-2', effort: null } } };
  const r = rig(t, { replies: [changed, { ok: true, helperSessionId: 'hs-2', workId: 'w2', attempt: 2, mode: 'changed' }], confirms: [true] });
  await r.open();
  r.type('Go on');
  r.follow().click();
  await flush();
  assert.equal(r.calls.confirm.length, 1);
  const spec = r.calls.confirm[0];
  assert.equal(spec.title, 'Continue with the new settings?');
  assert.match(spec.message, /ran on glimmer at low effort\. Continuing now uses glimmer-2 at default effort\./);
  assert.match(spec.message, /use Start fresh\.$/);
  assert.equal(spec.confirmLabel, 'Continue');
  assert.equal(spec.cancelLabel, 'Cancel');
  assert.equal(r.calls.resume.length, 2);
  const [first, second] = r.calls.resume;
  assert.equal(second.mode, 'changed');
  assert.equal(second.confirmDigest, 'digest-1');
  assert.equal(second.text, 'Go on');
  assert.notEqual(second.resumeId, first.resumeId);
  assert.match(second.resumeId, RESUME_ID);
  assert.deepEqual(r.calls.opened, ['hs-2']);
});

test('settings changed names a different provider and falls back to a plain line when only other settings changed', async (t) => {
  const provider = { ok: false, reason: 'settings_changed', changes: ['route'], blocked: false, confirmDigest: 'd',
    change: { from: { provider: 'local', engine: 'llama', model: 'm', effort: 'low' }, to: { provider: 'chatgpt', engine: 'chatgpt', model: 'm', effort: 'low' } } };
  const r = rig(t, { replies: [provider], confirms: [false] });
  await r.open();
  r.type('x');
  r.follow().click();
  await flush();
  assert.match(r.calls.confirm[0].message, /ran on m \(local\) at low effort\. Continuing now uses m \(chatgpt\) at low effort\./);
  const other = { ok: false, reason: 'settings_changed', changes: ['instructions'], blocked: false, confirmDigest: 'd',
    change: { from: { provider: 'local', engine: 'llama', model: 'm', effort: 'low' }, to: { provider: 'local', engine: 'llama', model: 'm', effort: 'low' } } };
  const r2 = rig(t, { replies: [other], confirms: [false] });
  await r2.open();
  r2.type('x');
  r2.follow().click();
  await flush();
  assert.match(r2.calls.confirm[0].message, /^This chat's settings changed since this helper ran\./);
});

test('settings changed names each changed setting, old and new, after a model change or on its own', async (t) => {
  const same = { provider: 'local', engine: 'llama', model: 'm', effort: 'low' };
  const ask = async (to, settings) => {
    const r = rig(t, { confirms: [false], replies: [{ ok: false, reason: 'settings_changed', changes: ['settings'], blocked: false,
      confirmDigest: 'd', change: { from: same, to: { ...same, ...to }, settings } }] });
    await r.open();
    r.type('x');
    r.follow().click();
    await flush();
    return r.calls.confirm[0].message;
  };
  assert.equal(await ask({}, [{ key: 'include_memory', from: true, to: false }, { key: 'memory_opt_out', from: false, to: true },
    { key: 'engine', from: 'llama', to: 'ollama' }, { key: 'connection' }]),
  "This chat's settings changed since this helper ran. Use memory in this chat: on, now off. Don't remember this chat: off, now on. "
    + "Engine: llama, now ollama. The model's connection settings changed. To start over without its conversation, use Start fresh.");
  assert.match(await ask({ model: 'm2' }, [{ key: 'include_personality', from: true, to: false }, { key: 'who_knows' }]),
    /uses m2 at low effort\. Personality: on, now off\. Another setting changed\. To start over/);
});

test('settings changed then Cancel sends nothing more, keeps the text and returns focus to Follow up', async (t) => {
  const changed = { ok: false, reason: 'settings_changed', changes: ['model'], blocked: false, confirmDigest: 'd',
    change: { from: { provider: 'local', engine: 'e', model: 'a', effort: 'low' }, to: { provider: 'local', engine: 'e', model: 'b', effort: 'low' } } };
  const r = rig(t, { replies: [changed], confirms: [false] });
  await r.open();
  r.type('Keep me');
  r.follow().click();
  await flush();
  assert.equal(r.calls.resume.length, 1, 'Cancel sends nothing');
  assert.equal(r.field().value, 'Keep me');
  assert.equal(r.doc.activeElement, r.follow());
  assert.deepEqual(r.calls.opened, []);
});

test('settings changed while blocked asks nothing and says the changed_blocked line', async (t) => {
  const blocked = { ok: false, reason: 'settings_changed', changes: ['route'], blocked: true, confirmDigest: 'd', change: { from: {}, to: {} } };
  const r = rig(t, { replies: [blocked] });
  await r.open();
  r.type('Go');
  r.follow().click();
  await flush();
  assert.equal(r.calls.confirm.length, 0);
  assert.equal(r.calls.resume.length, 1);
  assert.equal(r.live(), "This chat's settings changed, and Force local or this chat's lockdown keeps the new ones from being used. Use Start fresh instead.");
  assert.equal(r.field().value, 'Go');
});

test('fresh_only from Follow up confirms with the reason, then sends mode fresh with a new id', async (t) => {
  const r = rig(t, { replies: [{ ok: false, reason: 'fresh_only', why: 'pruned', report: 'r' }, { ok: true, helperSessionId: 'hs-3', workId: 'w3', attempt: 2, mode: 'fresh' }], confirms: [true] });
  await r.open();
  r.type('Try again');
  r.follow().click();
  await flush();
  const spec = r.calls.confirm[0];
  assert.equal(spec.title, 'Start fresh?');
  assert.equal(spec.message, "Its conversation was cleared to save space. A new helper starts with this helper's first task and your follow-up. It won't see the earlier conversation.");
  assert.equal(spec.confirmLabel, 'Start fresh');
  const [first, second] = r.calls.resume;
  assert.equal(second.mode, 'fresh');
  assert.equal('confirmDigest' in second, false);
  assert.notEqual(second.resumeId, first.resumeId);
  assert.deepEqual(r.calls.opened, ['hs-3']);
});

test('Start fresh confirms first: Cancel sends nothing, Start fresh sends mode fresh', async (t) => {
  const r = rig(t, { replies: [{ ok: true, helperSessionId: 'hs-3', workId: 'w3', attempt: 2, mode: 'fresh' }], confirms: [false, true] });
  await r.open();
  r.type('Start over');
  r.fresh().click();
  await flush();
  assert.equal(r.calls.confirm.length, 1);
  assert.equal(r.calls.confirm[0].title, 'Start fresh?');
  assert.equal(r.calls.confirm[0].message, "A new helper starts with this helper's first task and your follow-up. It won't see the earlier conversation.");
  assert.equal(r.calls.resume.length, 0);
  assert.equal(r.doc.activeElement, r.fresh());
  r.fresh().click();
  await flush();
  assert.equal(r.calls.resume.length, 1);
  assert.equal(r.calls.resume[0].mode, 'fresh');
  assert.equal(r.calls.resume[0].text, 'Start over');
});

test('a preview of fresh_only disables Follow up with its reason and keeps Start fresh enabled', async (t) => {
  const r = rig(t, { preview: { ok: true, state: 'fresh_only', reason: 'interrupted', attempt: 1, source: {}, report: '' }, replies: [{ ok: true, helperSessionId: 'hs-3', workId: 'w', attempt: 2, mode: 'fresh' }] });
  await r.open();
  assert.equal(r.follow().getAttribute('aria-disabled'), 'true');
  assert.equal(r.follow().getAttribute('title'), 'It stopped before finishing.');
  assert.equal(r.fresh().hasAttribute('aria-disabled'), false);
  assert.equal(r.note(), 'It stopped before finishing.');
  r.type('Hello');
  r.follow().click();
  await flush();
  assert.equal(r.calls.resume.length, 0, 'a disabled button sends nothing');
  assert.equal(r.live(), 'It stopped before finishing.');
});

test('a preview of busy or not_latest disables both buttons with the refusal copy', async (t) => {
  for (const [reason, copy] of [['busy', 'This helper is already following up.'], ['not_latest', 'Follow up from its latest attempt.'], ['too_many_attempts', 'This helper has reached its follow-up limit. Start a new helper instead.']]) {
    const r = rig(t, { preview: { ok: true, state: 'busy', reason } });
    await r.open();
    for (const button of [r.follow(), r.fresh()]) {
      assert.equal(button.getAttribute('aria-disabled'), 'true', reason);
      assert.equal(button.getAttribute('title'), copy, reason);
    }
    assert.equal(r.note(), copy, reason);
    r.type('x');
    r.fresh().click();
    await flush();
    assert.equal(r.calls.confirm.length + r.calls.resume.length, 0, reason);
    assert.equal(r.live(), copy);
    assert.ok(r.field(), 'disabled, never hidden');
  }
});

test('a failed preview, a disabled feature and a thrown preview disable both buttons with a reason', async (t) => {
  for (const [preview, copy] of [[{ ok: false, reason: 'disabled' }, 'Following up on helpers is turned off.'], [{ ok: false, reason: 'not_found' }, 'This helper is no longer available.'], [new Error('ipc'), "This helper couldn't continue."]]) {
    const r = rig(t, { preview });
    await r.open();
    assert.equal(r.follow().getAttribute('aria-disabled'), 'true', copy);
    assert.equal(r.fresh().getAttribute('aria-disabled'), 'true', copy);
    assert.equal(r.follow().getAttribute('title'), copy);
    assert.equal(r.note(), copy);
  }
});

test('a refusal says its line, keeps the text and leaves focus on the button', async (t) => {
  const r = rig(t, { replies: [{ ok: false, reason: 'storage_low' }] });
  await r.open();
  r.type('Keep this');
  r.follow().focus();
  r.follow().click();
  await flush();
  assert.equal(r.live(), 'Not enough disk space to follow up. Free some space and try again.');
  assert.equal(r.field().value, 'Keep this');
  assert.equal(r.doc.activeElement, r.follow());
  assert.deepEqual(r.calls.opened, []);
  for (const [reason, copy] of [['busy', 'This helper is already following up.'], ['not_latest', 'Follow up from its latest attempt.'], ['too_many_attempts', 'This helper has reached its follow-up limit. Start a new helper instead.'], ['not_found', 'This helper is no longer available.'],
    ['stale', 'Its settings changed again. Try again.'], ['disabled', 'Following up on helpers is turned off.'], ['route_unavailable', "This chat's model isn't available right now."], ['invalid', "This helper couldn't continue."], ['surprise', "This helper couldn't continue."]]) {
    assert.equal(followUpModule.refusalCopy(reason), copy, reason);
  }
});

test('a second click while a request is in flight sends once', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const r = rig(t, { replies: [() => gate.then(() => ({ ok: true, helperSessionId: 'hs-2', workId: 'w', attempt: 2, mode: 'exact' }))] });
  await r.open();
  r.type('Once');
  r.follow().click();
  r.follow().click();
  r.fresh().click();
  await flush();
  assert.equal(r.calls.resume.length, 1);
  release();
  await flush();
  assert.equal(r.calls.resume.length, 1);
  assert.deepEqual(r.calls.opened, ['hs-2']);
});

test('empty text and text past 16,000 UTF-8 bytes are refused before anything is sent', async (t) => {
  const r = rig(t, { replies: [{ ok: true, helperSessionId: 'hs-2', workId: 'w', attempt: 2, mode: 'exact' }] });
  await r.open();
  r.type('   ');
  r.follow().click();
  await flush();
  assert.equal(r.live(), 'Write a follow-up first.');
  r.type('a'.repeat(16001));
  r.follow().click();
  await flush();
  assert.equal(r.live(), 'Your follow-up is too long. Shorten it and try again.');
  r.type('€'.repeat(6000)); // 18,000 bytes in 6,000 characters
  r.fresh().click();
  await flush();
  assert.equal(r.live(), 'Your follow-up is too long. Shorten it and try again.');
  assert.equal(r.calls.resume.length + r.calls.confirm.length, 0);
  assert.equal(r.field().getAttribute('maxlength'), '16000');
  r.type('a'.repeat(16000));
  r.follow().click();
  await flush();
  assert.equal(r.calls.resume.length, 1, 'exactly the cap goes through');
});

test('a rejected call is retried with the same resume id; a new choice gets a new one', async (t) => {
  const r = rig(t, { replies: [new Error('ipc down'), { ok: true, helperSessionId: 'hs-2', workId: 'w', replayed: true }] });
  await r.open();
  r.type('Same words');
  r.follow().click();
  await flush();
  assert.equal(r.live(), "This helper couldn't continue.");
  r.follow().click();
  await flush();
  assert.equal(r.calls.resume.length, 2);
  assert.equal(r.calls.resume[1].resumeId, r.calls.resume[0].resumeId, 'the identical request replays');
  const r2 = rig(t, { replies: [new Error('ipc down'), { ok: false, reason: 'busy' }, { ok: true, helperSessionId: 'h', workId: 'w' }] });
  await r2.open();
  r2.type('One');
  r2.follow().click();
  await flush();
  r2.type('Two');
  r2.follow().click();
  await flush();
  assert.notEqual(r2.calls.resume[1].resumeId, r2.calls.resume[0].resumeId, 'other words, a new id');
});

test('invalidate keeps the old answer on screen while the preview is read again', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let n = 0;
  const r = rig(t, { previewImpl: async () => { n += 1; if (n === 2) await gate; return n === 2 ? { ok: true, state: 'busy', reason: 'busy' } : AVAILABLE; } });
  await r.open();
  assert.equal(r.follow().hasAttribute('aria-disabled'), false);
  r.fu.invalidate();
  r.fu.sync();
  await flush();
  assert.equal(r.calls.preview.length, 2);
  assert.equal(r.follow().hasAttribute('aria-disabled'), false, 'the earlier answer stays while the new one is out');
  release();
  await flush();
  assert.equal(r.follow().getAttribute('aria-disabled'), 'true');
  assert.equal(r.note(), 'This helper is already following up.');
});

test('a list refresh asks again only when the shown helper\'s attempts changed', async (t) => {
  const r = rig(t);
  const row = (id, state, endedAt) => ({ helperSessionId: id, helperId: 'work-1', state, endedAt });
  r.fu.invalidate([row('hs-1', 'completed', 5_000), row('hs-other', 'running', null)]);
  await r.open();
  assert.equal(r.calls.preview.length, 1);
  // Another helper's progress: same chain for hs-1, so no new preview.
  r.fu.invalidate([row('hs-1', 'completed', 5_000), { helperSessionId: 'hs-x', helperId: 'work-9', state: 'running' },
    row('hs-other', 'running', null)]);
  r.fu.sync();
  await flush();
  assert.equal(r.calls.preview.length, 1, 'an unrelated row does not re-ask');
  // A sibling attempt of the same chain finishing does.
  r.fu.invalidate([row('hs-1', 'completed', 5_000), row('hs-other', 'completed', 6_000)]);
  r.fu.sync();
  await flush();
  assert.equal(r.calls.preview.length, 2);
});

test('the draft of one helper stays with it when another is shown', async (t) => {
  const r = rig(t);
  await r.open();
  r.type('Half written');
  r.setChild(finished({ key: 'session:hs-9', helperSessionId: 'hs-9', label: 'Other' }));
  r.fu.sync();
  await flush();
  r.host.innerHTML = `<span data-subagent-announce></span>${r.fu.composer(finished({ key: 'session:hs-9', helperSessionId: 'hs-9' }), '')}`;
  assert.equal(r.field().value, '');
  r.setChild(finished());
  r.host.innerHTML = `<span data-subagent-announce></span>${r.fu.composer(finished(), '')}`;
  assert.equal(r.field().value, 'Half written');
});

// ---- Wired into the real monitor controller ---------------------------------------------------------------------------

const { createSubagentMonitorController } = require('../renderer/chat/renderer-subagent-monitor-controller');
const sessionDetail = require('../renderer/chat/renderer-subagent-session-detail');

const HELPER = (extra = {}) => ({
  helperSessionId: 'hs-1', workId: 'work-1', title: 'Survey the renderer', state: 'completed', background: true, model: 'glimmer', provider: 'local', effort: 'low',
  startedAt: 1_000, endedAt: 9_000, lastStep: null, terminalReason: '', toolCallId: 'call-1', ordinal: 1, prompt: { text: 'Read a.js and report.', truncated: false },
  steps: [], stepCount: 0, answer: 'Done.', answerTruncated: false, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, attempt: 1, ...extra,
});

test('in the monitor: the composer appears once the module loads, the preview enables it, a list refresh asks again, and a started attempt opens', async (t) => {
  const dom = new JSDOM('<!doctype html><body><aside id="subagentInspector" hidden aria-hidden="true"></aside></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const timers = new Map();
  let nextTimer = 1;
  win.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  win.clearTimeout = (id) => { timers.delete(id); };
  const listeners = new Set();
  const [previews, resumes] = [[], []];
  let detail = HELPER();
  win.jennyShell = { subagentControl: {
    listHelpers: async () => ({ ok: true, helpers: [detail] }),
    getHelperDetail: async () => ({ ok: true, helper: detail }),
    previewResume: async (request) => { previews.push(request); return { ok: true, state: 'available', attempt: 2, source: {}, report: '' }; },
    resumeHelper: async (request) => { resumes.push(request); detail = HELPER({ helperSessionId: 'hs-2', workId: 'work-2', state: 'running', endedAt: null, attempt: 2 }); return { ok: true, helperSessionId: 'hs-2', workId: 'work-2', attempt: 2, mode: 'exact' }; },
    onChanged: (handler) => { listeners.add(handler); return () => listeners.delete(handler); },
  } };
  win.rendererSubagentSessionDetail = sessionDetail;
  const inspector = win.document.getElementById('subagentInspector');
  const controller = createSubagentMonitorController({ state: { currentSessionId: 'session-1' }, windowRef: win, documentRef: win.document, inspector, getMessages: () => [] });
  controller.bind();
  t.after(() => { controller.dispose(); win.close(); });
  assert.equal(await controller.openHelperSession('hs-1'), true);
  await flush();
  assert.equal(inspector.querySelector('[data-subagent-follow-up]'), null, 'no composer until the module is there');
  win.rendererSubagentFollowUp = followUpModule;
  controller.render({ force: true });
  await flush();
  const follow = () => inspector.querySelector('[data-subagent-follow-up="auto"]');
  assert.deepEqual(previews, [{ sessionId: 'session-1', helperSessionId: 'hs-1' }]);
  assert.equal(follow().hasAttribute('aria-disabled'), false, 'the preview enabled it');
  controller.render({ force: true });
  await flush();
  assert.equal(previews.length, 1, 'repaints do not ask again');
  listeners.forEach((fn) => fn({ kind: 'helper_finished', sessionId: 'session-1' }));
  const debounce = [...timers.entries()].find(([, entry]) => entry.ms === 200);
  timers.delete(debounce[0]);
  debounce[1].fn();
  await flush();
  assert.equal(previews.length, 2, 'a list refresh asks again');
  const field = inspector.querySelector('textarea[data-subagent-follow-up-text]');
  field.value = 'And b.js?';
  field.dispatchEvent(new win.Event('input', { bubbles: true }));
  controller.render({ force: true });
  assert.equal(inspector.querySelector('textarea[data-subagent-follow-up-text]').value, 'And b.js?', 'a repaint keeps the typed text');
  win.rendererIdeConfirmDialog = { createIdeConfirmDialog: () => ({ confirm: async () => true }) };
  follow().click();
  await flush();
  assert.deepEqual(resumes.map((entry) => [entry.helperSessionId, entry.mode, entry.text]), [['hs-1', 'auto', 'And b.js?']]);
  assert.equal(inspector.querySelector('[data-subagent-announce]').textContent, 'Following up as attempt 2.');
  assert.ok(inspector.querySelector('[data-subagent-message]'), 'the new attempt runs: its message box, not a composer');
  assert.equal(inspector.querySelector('[data-subagent-follow-up]'), null);
  assert.match(inspector.querySelector('.subagent-detail-chips').textContent, /Attempt 2/);
});

// ---- Settings > Chat > Helpers: Let Jenny resume helpers ---------------------------------------------------------------

test('Settings: Let Jenny resume helpers follows the wake switch in the Helpers group, greyed with its reason per flag, never hidden', async (t) => {
  const { loadRendererApp, waitForUi } = require('./helpers/renderer-shell-harness');
  const { window, shell, dispose } = await loadRendererApp();
  t.after(dispose);
  const doc = window.document;
  doc.getElementById('settingsTopRailTab').click();
  await waitForUi(window, 20);
  doc.querySelector('.settings-nav-item[data-settings-section="chat"]').click();
  await waitForUi(window, 30);
  const chat = doc.querySelector('.settings-card[data-settings-section="chat"]');
  const row = () => chat.querySelector('[data-settings-field="helpersModelResumeToggle"]');
  const switchOf = () => row().querySelector('[data-inv-toggle="helpersModelResumeToggle"]');
  assert.equal(row().closest('.settings-group'), doc.getElementById('chatHelpersHeading').closest('.settings-group'), 'in the Helpers group');
  assert.equal(row().closest('[data-setting-mount]').previousElementSibling.getAttribute('data-setting-mount'), 'helpersWakeJennyToggle', 'right after the wake switch');
  assert.equal(row().querySelector('.settings-field-reason'), null);
  assert.equal(switchOf().disabled, false);
  const cases = [
    [{ subagent_unified_runtime: false }, 'Helpers are turned off.'],
    [{ subagent_model_resume: false }, 'Resuming helpers is turned off.'],
    [{ subagent_resume: false }, 'Resuming helpers is turned off.'],
  ];
  for (const [flags, reason] of cases) {
    await shell.__emitFeaturesChanged({ featureFlags: flags });
    await waitForUi(window, 10);
    assert.ok(row().querySelector('.settings-field-reason').textContent.startsWith(reason), JSON.stringify(flags));
    assert.equal(switchOf().disabled, true, `${JSON.stringify(flags)}: greyed out, not hidden`);
    await shell.__emitFeaturesChanged({ featureFlags: { subagent_unified_runtime: true, subagent_model_resume: true, subagent_resume: true } });
    await waitForUi(window, 10);
    assert.equal(row().querySelector('.settings-field-reason'), null, 'the reason leaves with the flag');
  }
  assert.equal(require('../renderer/shell/renderer-settings-search').buildSettingsSearchIndex().find((entry) => entry.id === 'helpersModelResumeToggle')?.sectionId, 'chat');
});

test('row 257 Wave 5: a follow-up whose specialist is gone says so, and Start fresh stays', async (t) => {
  const why = 'Its specialist is no longer approved or was removed. You can start a new helper with the same task.';
  const r = rig(t, { preview: { ok: true, state: 'fresh_only', reason: 'specialist_gone', attempt: 1, source: {}, report: '' } });
  await r.open();
  assert.equal(r.note(), why);
  assert.equal(r.follow().getAttribute('title'), why);
  assert.equal(r.fresh().hasAttribute('aria-disabled'), false);
});

test('JB-331: a follow-up that starts after another helper is shown leaves that helper\'s draft in the field', async (t) => {
  let answer;
  const r = rig(t, { replies: [() => new Promise((resolve) => { answer = resolve; })] });
  await r.open();
  r.type('first');
  r.follow().click();
  await flush();
  r.setChild(finished({ key: 'session:hs-2', helperSessionId: 'hs-2' }));
  await r.open();
  r.type('second');
  answer({ ok: true, attempt: 2 });
  await flush();
  assert.equal(r.field().value, 'second');
});
