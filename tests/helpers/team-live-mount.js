'use strict';

// The Live tab's pane alone over a fake host (tests/renderer-team-project-live.test.js): every payload must pass main's own
// check. The sealed frame is a stand-in whose success or failure is pressed by hand (`frameReady`).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { JSDOM } = require('jsdom');

const { P1, S1, OTHER, DOT, MAYA } = require('./team-project-renderer-host');
const { validatePayload } = require('../../services/team/ipc-methods');
const { createLivePane } = require('../../renderer/team/renderer-team-project-live');

const file = (path, kind = 'file') => ({ path, size: 1, kind });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what = 'the pane') {
  for (let i = 0; i < 400; i += 1) { if (check()) return; await sleep(3); }
  assert.fail('timed out waiting for ' + what);
}
const settle = () => sleep(40);

function mount(t, { files = {}, changes = [], online = true, approvals = [], hold = null, gapMs = 0 } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="frame"><div id="el" class="team-col__pane team-live"></div></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  win.HTMLImageElement.prototype.decode = function decode() { return this.src.includes('YnJva2Vu') ? Promise.reject(new Error('bad')) : Promise.resolve(); }; // "broken"
  const state = { files: { ...files }, changes: [...changes], online, approvals: [...approvals], hold };
  const calls = [];
  const refused = [];
  const frames = [];
  const listeners = new Set();
  const call = (method, payload) => {
    calls.push({ method, payload });
    if (!validatePayload(method, payload).ok) refused.push(method);
    const held = state.hold && state.hold(method, payload);
    const answer = () => {
      if (method === 'projectChangesList') return { ok: true, changes: state.changes, more: false };
      if (method === 'projectFiles') return { ok: true, entries: Object.keys(state.files).map((path) => file(path)), next_cursor: null, total: 0, capped: false };
      const body = state.files[payload.path];
      if (body === undefined) return { ok: false, error: { reason: 'team_not_found' } };
      if (body === null) return { ok: true, path: payload.path, size: 5e6, too_large: true };
      const bytes = Buffer.from(body);
      return { ok: true, path: payload.path, size: bytes.length, raw: { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), data_base64: bytes.toString('base64') } };
    };
    return held ? held.then(answer) : Promise.resolve(answer());
  };
  const frameUtils = { createHtmlArtifactFrame(host, html, options) {
    const record = { host, html, options, disposed: false };
    const iframe = win.document.createElement('iframe');
    host.append(iframe);
    frames.push(record);
    return { dispose() { record.disposed = true; iframe.remove(); } };
  } };
  const el = win.document.getElementById('el');
  const frame = win.document.getElementById('frame');
  const opened = [];
  const pointed = [];
  const writer = { may: true };
  const pane = createLivePane({ el, doc: win.document, frame, teamId: OTHER, projectId: P1, projectName: () => 'jenny-site', call,
    listen: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }, approvals: () => state.approvals, online: () => state.online,
    nameOf: (id) => ({ [MAYA]: 'Maya', [DOT]: 'Dot' })[id] || '', timeText: (iso) => iso.slice(11, 16), errorText: (e) => 'E:' + e.reason,
    openFile: (path) => opened.push(path), frameUtils, gapMs, mayPoint: () => writer.may, onPoint: (text) => pointed.push(text) });
  t.after(() => { pane.dispose(); assert.deepEqual(refused, [], 'main would refuse these payloads'); });
  const m = {
    win, el, frame, pane, state, calls, frames, listeners, opened, pointed, writer,
    reads: () => calls.filter((c) => c.method === 'projectFileRead').map((c) => c.payload.path),
    push: (paths, over = {}) => { for (const fn of [...listeners]) fn({ type: 'changes', team_id: OTHER, project_id: P1, session_id: S1, paths, ...over }); },
    q: (selector) => el.querySelector(selector),
    stage: () => el.querySelector('.team-live__stage'),
    foot: () => el.querySelector('.team-live__foot').textContent,
    name: () => el.querySelector('.team-live__name').textContent,
    said: () => el.querySelector('[role="status"]').textContent,
    button: (action) => el.querySelector(`[data-live-action="${action}"]`),
    click: (node) => node.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })),
    shown: () => [...el.querySelectorAll('.team-live__layer:not(.team-live__layer--pending)')],
    // The next frame asked for, loaded (or failed) by hand.
    async frameReady(n, ok = true) {
      await until(() => frames.length >= n, 'frame ' + n);
      if (ok) frames[n - 1].options.onSuccess({ ok: true }); else frames[n - 1].options.onFailure({ ok: false });
      await settle();
    },
  };
  return m;
}

module.exports = { mount, file, sleep, until, settle };
