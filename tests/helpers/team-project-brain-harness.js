'use strict';

// The brain part's jsdom rig for tests/renderer-team-project-brain.test.js (moved here when that file reached its 600-line cap):
// the ids, the answer builders and `open()`, which mounts the real module over a fake `call`.

const { JSDOM } = require('jsdom');

const { settle } = require('./team-settings-harness');
const brainModule = require('../../renderer/team/renderer-team-project-brain');
const words = require('../../renderer/shell/renderer-settings-team-strings');

const TEAM = 'team_BBBBBBBBBBBBBBBBBBBBBB';
const PROJECT = 'project_aaaaaaaaaaaa';
const MAYA = 'member_maya';
const DOT = 'member_dot';
const CHANNEL = 'chan_project_aaaaaaaaaaaa';
const SESSION = 'sess_' + 'a'.repeat(32);
const NAMES = { [MAYA]: 'Maya', [DOT]: 'Dot' };
const refusal = (reason) => ({ ok: false, error: { code: 'CMP-HOST-0001', reason } });
// The part's lines as the page draws them open: each body, or why there is none.
const rowsHtml = (rows) => Object.entries(rows).map(([id, row]) => (row ? '<div data-row="' + id + '"><span data-now>' + row.now + '</span>' + (row.body || '') + '</div>' : '')).join('');
const flush = async () => { for (let i = 0; i < 12; i += 1) await settle(); };

const briefIn = (rev, over = {}) => ({ text: 'jenny-site is **Jenny’s** public website.', updated_by: MAYA, updated_at: '2026-12-05T10:00:00.000Z', rev, include_jenny_md: true, ...over });
const briefAnswer = (rev, over = {}, mdAvailable = true) => ({ ok: true, rev, brief: briefIn(3, over), jenny_md_available: mdAvailable });
const dec = (id, title, body, day, over = {}) => ({ id, title, body, created_by: MAYA, created_at: day + 'T09:00:00.000Z', updated_at: day + 'T09:00:00.000Z', source_ref: null, archived: false, ...over });
const FOUR = () => [
  dec('dec_old', 'One change per pull request', 'Small pull requests.', '2026-12-02', { source_ref: { kind: 'turn', session_id: SESSION, message_id: 'm1' } }),
  dec('dec_gone', 'The docs site builds with Webpack', 'Replaced by the Vite decision.', '2026-11-20', { archived: true, created_by: DOT }),
  dec('dec_new', 'The docs site builds with Vite', 'One config to learn.', '2026-12-06', { source_ref: { kind: 'message', channel_id: CHANNEL, message_id: 'msg_1' } }),
  dec('dec_mid', 'Node 22 is the floor', 'CI and the build use Node 22.', '2026-12-03', { created_by: DOT }),
];
const listAnswer = (rev, decisions = FOUR()) => ({ ok: true, rev, decisions });
const written = (rev, brief, decisions) => ({ ok: true, rev, brief, decisions });

function open(t, { admin = true, write = true, answers = {}, name = 'jenny-site', stubNames = true } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const saved = { window: globalThis.window, document: globalThis.document, inventory: globalThis.inventory, inventoryTextField: globalThis.inventoryTextField, markdownUtils: globalThis.markdownUtils };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.inventory = { actionButton: require('../../renderer/inventory/action-button'), toggleSwitch: require('../../renderer/inventory/toggle-switch').toggleSwitch };
  globalThis.inventoryTextField = require('../../renderer/inventory/text-field');
  globalThis.markdownUtils = require('../../renderer/shared/markdown-utils');
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  const calls = [];
  const answer = { projectBriefGet: briefAnswer(7), projectDecisionsList: listAnswer(7), ...answers };
  const call = async (method, payload) => {
    calls.push({ method, payload });
    const next = answer[method];
    return typeof next === 'function' ? next(payload) : next;
  };
  const opened = [];
  const root = dom.window.document.getElementById('root');
  const brain = brainModule.createBrain({ teamId: TEAM, projectId: PROJECT, call, isAdmin: () => admin, canWrite: () => admin || write, projectName: () => name,
    nameOf: (id) => NAMES[id] || 'Former member', conversationTitle: (id) => (id === SESSION ? 'Release checklist' : ''), timeText: (ms) => new Date(ms).toISOString().slice(0, 10),
    errorText: (error) => words.errorText(error), ...(stubNames ? { channelName: (id) => (id === CHANNEL ? 'jenny-site' : '') } : {}), open: (intent) => opened.push(intent),
    onChange: () => { root.innerHTML = rowsHtml(brain.rows()); } });
  root.innerHTML = rowsHtml(brain.rows());
  root.addEventListener('click', (event) => brain.onClick(event));
  root.addEventListener('input', (event) => brain.onInput(event.target));
  root.addEventListener('keydown', (event) => brain.onKeydown(event));
  root.addEventListener('toggle', (event) => brain.onToggle(event), true);
  const win = dom.window;
  const q = (selector) => root.querySelector(selector);
  const qa = (selector) => [...root.querySelectorAll(selector)];
  const act = (name, id) => q('[data-project-action="' + name + '"]' + (id ? '[data-decision-id="' + id + '"]' : ''));
  const type = (el, value) => { el.value = value; el.dispatchEvent(new win.Event('input', { bubbles: true })); };
  const key = (el, init) => el.dispatchEvent(new win.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  const sentOf = (method) => calls.filter((c) => c.method === method).map((c) => c.payload);
  const rows = () => qa('[data-team-project-section="decisions"] > ul > li').map((li) => li.querySelector('.team-set-person__name').textContent);
  return { brain, root, q, qa, act, type, key, calls, sentOf, answer, opened, win, rows };
}

module.exports = { rowsHtml, TEAM, PROJECT, MAYA, DOT, CHANNEL, SESSION, NAMES, refusal, flush, briefIn, briefAnswer, dec, FOUR, listAnswer, written, open };
