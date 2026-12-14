'use strict';

// Scene table for the demo clip recorder (scripts/demo/record-demo-clips.js).
//
// Each scene is one Electron launch on a throwaway profile (demo-profile.js),
// driven by the ordered `steps` below and captured with page.screencast. The
// driver is a small generic interpreter over STEP_TYPES; every promo-facing
// choice (prompts, pacing, captions) lives here as data so a clip can be
// re-choreographed without touching the driver. Pure module: no I/O.
//
// Step vocabulary (the driver must implement exactly these):
//   record-start                       begin the screencast (exactly one per scene; steps before it are pre-roll)
//   goto-view {view}                   click #<view>TopRailTab, wait for activeView === view
//   send-prompt {text}                 window.__jennyAgent.sendPrompt(text)
//   wait-idle {timeoutMs}              window.__jennyAgent.waitForIdle({timeoutMs}) must resolve true
//   wait-selector {selector,timeoutMs} page.waitForSelector(selector, {state:'visible'})
//   wait-count {selector,count,timeoutMs}  until querySelectorAll(selector).length >= count
//   assert-absent {selector}           fail the scene if the selector is present
//   pause {ms}                         page.waitForTimeout(ms)
//   press {key}                        page.keyboard.press(key)
//   type {text, delayMs, seed}         type character by character with a seeded human cadence
//   move {selector, ms?}               glide the overlay cursor (and the real mouse) to the element's centre
//   click {selector, optional?}        move there if needed, click pulse, real mouse click at the centre
//   dom-click {selector, optional?}    plain page click, no cursor choreography (pre-roll only)
//   caption {text}                     show the overlay caption chip ('' hides it; no-op under --clean)
//   scroll-to {selector, block?|top?}  element.scrollIntoView({block}); with `top`, set container scrollTop
//   select-option {selector,value}     set <select>.value and dispatch `change`
//   screenshot {output}                save a PNG still into docs/media/<output>
//   setup-team                         pre-roll: deploy loopback Team host, share mock local GPU, seed Project Chat
//   setup-remote-phone                 pre-roll: enable Remote Control, pair mobile-viewport Playwright PWA
//   phone-wait-selector {selector,timeoutMs}  wait for a visible selector inside the paired mobile PWA
//   phone-click {selector, optional?}  click inside the paired mobile PWA viewport
//   phone-type {text, delayMs, seed}   type inside the paired mobile PWA viewport

const path = require('node:path');

const { VIEW_TAB_ORDER } = require('../dev/capture-scenarios');
const { getPalettePresets } = require('../../shared/appearance-utils');

const REPLAY_SCRIPT_DIR = path.join(__dirname, 'demo-replay-scripts');

const STEP_TYPES = Object.freeze([
  'record-start',
  'goto-view',
  'send-prompt',
  'wait-idle',
  'wait-selector',
  'wait-count',
  'assert-absent',
  'pause',
  'press',
  'type',
  'move',
  'click',
  'dom-click',
  'caption',
  'scroll-to',
  'select-option',
  'screenshot',
  'setup-team',
  'setup-remote-phone',
  'phone-wait-selector',
  'phone-click',
  'phone-type',
]);

// Recording geometry shared by every scene so clips match cleanly: the window
// opens maximized at device scale 1.75 so a 2560-wide display lays out at
// ~1460 CSS px and the 1280-wide capture keeps text crisp.
const RECORDING = Object.freeze({
  maximized: true,
  appZoomPercent: 100,
  deviceScaleFactor: 1.75,
  captureWidth: 1280,
  minViewportWidth: 1200,
  minViewportHeight: 640,
});

// Chrome the scripted engine cannot drive itself, pinned by the presentation
// layer for every scene: representative local GPU load and the local model
// label featured in launch material. Disclosed in docs/media/README.md.
const PRESENTATION_DEFAULTS = Object.freeze({
  telemetry: Object.freeze({ cpu: 28, gpu: 86, vramUsedGb: 18.4, vramTotalGb: 24, seed: 5, intervalMs: 1500 }),
  modelLabel: 'qwen4 · 35b-a3b',
});

// Env pins every replay scene needs so the replay call index stays deterministic.
const REPLAY_ENV_PINS = Object.freeze({
  JENNY_ENABLE_TOKEN_BUDGET: '0',
});

const SETTLE_TIMEOUT_MS = 60_000;
const UI_TIMEOUT_MS = 20_000;
const TAIL_HOLD_MS = 1500;
const PROMPT_TYPING_MS = 40;
const TARGET_SECONDS_MIN = 8;
const TARGET_SECONDS_MAX = 34;

// 1.11.2+ docks pending approval cards above the composer in .approval-dock;
// keep the inline fallback selector so either presentation resolves cleanly.
const APPROVAL_CARD = '.approval-dock[data-approval-dock] .tool-approval-block, #chatTimeline .tool-approval-block';
const APPROVE_ONCE_BUTTON = '.approval-dock[data-approval-dock] .tool-approve-btn[data-approval-scope="once"], '
  + '#chatTimeline .tool-approval-block .tool-approve-btn[data-approval-scope="once"]';
const EDIT_ROW_COMPLETED = ':nth-match(#chatTimeline .tool-call-row[data-tool-status="completed"], 2)';
const EDIT_ROW_TOGGLE = ':nth-match(#chatTimeline .tool-call-row, 2) >> [data-tool-row-toggle]';
const EXPANDED_ROW = '#chatTimeline .tool-call-row[data-expanded="true"]';
const BOARD_CARD = '.inv-board-canvas .inv-board-card[data-card-id]:not([data-card-id^="ghost-"])';
const BOARD_ACCEPT = '[data-board-proposal-bar] button[data-board-act="accept-additions"]';
const BOARD_FIT = '#boardView [data-board-zoom="fit"]';
const BOARD_TIDY = '#boardView [data-board-tool="kind-tidy"]';
const PHONE_ALLOW_ONCE = '[data-role="cards"] [data-action="allow-once"]';

// The seeded profile boots into its most recent chat, so chat scenes open a
// fresh project-assigned chat during pre-roll.
const FRESH_CHAT_PREROLL = Object.freeze([
  { type: 'goto-view', view: 'chat' },
  { type: 'dom-click', selector: '#newChatButton' },
  { type: 'pause', ms: 600 },
]);

function composerPromptSteps(text, seed) {
  return [
    { type: 'pause', ms: 450 },
    { type: 'move', selector: '#chatInput', ms: 700 },
    { type: 'click', selector: '#chatInput' },
    { type: 'pause', ms: 250 },
    { type: 'type', text, delayMs: PROMPT_TYPING_MS, seed },
    { type: 'pause', ms: 400 },
    { type: 'press', key: 'Enter' },
  ];
}

const DEMO_SCENES = Object.freeze([
  Object.freeze({
    id: 'ide-toolchains',
    title: 'Workspace IDE, toolchains, debugger, and docked approvals',
    outputBasename: 'demo-ide-toolchains',
    view: 'chat',
    replayScript: 'ide-toolchains.json',
    replayDelayMs: 32,
    targetSeconds: [18, 32],
    leadInMs: 200,
    tailHoldMs: TAIL_HOLD_MS,
    env: REPLAY_ENV_PINS,
    presentation: Object.freeze({ crossfade: false }),
    steps: Object.freeze([
      ...FRESH_CHAT_PREROLL,
      { type: 'record-start' },
      { type: 'pause', ms: 350 },
      { type: 'move', selector: '#ideTopRailTab', ms: 650 },
      { type: 'click', selector: '#ideTopRailTab' },
      { type: 'wait-selector', selector: '[data-ide-tree-path="src"]', timeoutMs: UI_TIMEOUT_MS },
      { type: 'pause', ms: 450 },
      { type: 'click', selector: '[data-ide-tree-path="src"]' },
      { type: 'wait-selector', selector: '.ide-tree-row--git-modified[data-ide-tree-path="src/parser.js"]', timeoutMs: UI_TIMEOUT_MS },
      { type: 'click', selector: '[data-ide-tree-path="src/parser.js"]' },
      { type: 'wait-selector', selector: '.ide-tab--active [data-ide-tab-path="src/parser.js"]', timeoutMs: UI_TIMEOUT_MS },
      { type: 'wait-selector', selector: '.ide-gutter-change--modified', timeoutMs: UI_TIMEOUT_MS },
      { type: 'caption', text: 'Workspace IDE · Monaco, LSP & Git gutter' },
      { type: 'pause', ms: 1200 },
      { type: 'caption', text: 'Build targets & built-in debugger' },
      { type: 'click', selector: '[data-wb-tab="debug"]', optional: true },
      { type: 'pause', ms: 900 },
      { type: 'click', selector: '[data-wb-tab="terminal"]' },
      { type: 'wait-selector', selector: '[data-wb-stack][data-state="open"] #wbView-terminal:not([hidden])', timeoutMs: UI_TIMEOUT_MS },
      { type: 'click', selector: '[data-ide-terminal-action="start"]' },
      { type: 'wait-selector', selector: '.ide-terminal-status--running', timeoutMs: UI_TIMEOUT_MS },
      { type: 'pause', ms: 850 },
      { type: 'click', selector: '[data-ide-pty-mount]' },
      { type: 'type', text: 'npm test', delayMs: 75, seed: 5 },
      { type: 'press', key: 'Enter' },
      { type: 'pause', ms: 1800 },
      { type: 'caption', text: 'Docked chat · edits stop for approval' },
      { type: 'click', selector: '[data-wb-strip="chat"]' },
      { type: 'wait-selector', selector: '#ideChatDock:not(.hidden) #chatInput', timeoutMs: UI_TIMEOUT_MS },
      { type: 'pause', ms: 400 },
      { type: 'click', selector: '#chatInput' },
      { type: 'type', text: 'Accept a leading $ sign in parseAmount and show me the diff.', delayMs: PROMPT_TYPING_MS, seed: 17 },
      { type: 'pause', ms: 350 },
      { type: 'press', key: 'Enter' },
      { type: 'wait-selector', selector: APPROVAL_CARD, timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'pause', ms: 700 },
      { type: 'caption', text: 'Docked approval card · Allow once' },
      { type: 'move', selector: APPROVE_ONCE_BUTTON, ms: 700 },
      { type: 'click', selector: APPROVE_ONCE_BUTTON },
      { type: 'caption', text: '' },
      { type: 'wait-selector', selector: EDIT_ROW_COMPLETED, timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'wait-idle', timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'pause', ms: 500 },
      { type: 'click', selector: EDIT_ROW_TOGGLE },
      { type: 'wait-selector', selector: `${EXPANDED_ROW} .file-diff-body`, timeoutMs: UI_TIMEOUT_MS },
      { type: 'screenshot', output: 'hero-workbench.png' },
      { type: 'caption', text: 'Exact diff & live editor sync' },
      { type: 'pause', ms: 2000 },
      { type: 'caption', text: '' },
      { type: 'pause', ms: 300 },
    ]),
  }),

  Object.freeze({
    id: 'team-collab',
    title: 'Zero-cloud multiplayer Team and pooled GPUs',
    outputBasename: 'demo-team-collab',
    view: 'chat',
    replayScript: null,
    replayDelayMs: 30,
    startMockLlm: true,
    targetSeconds: [14, 30],
    leadInMs: 200,
    tailHoldMs: TAIL_HOLD_MS,
    env: Object.freeze({}),
    presentation: Object.freeze({ crossfade: false }),
    steps: Object.freeze([
      ...FRESH_CHAT_PREROLL,
      { type: 'setup-team' },
      { type: 'dom-click', selector: '#teamTopRailTab' },
      { type: 'wait-selector', selector: '[data-team-region="composer"] textarea', timeoutMs: UI_TIMEOUT_MS },
      { type: 'pause', ms: 700 },
      { type: 'record-start' },
      { type: 'caption', text: 'Multiplayer Team · talk to teammates, summon @Jenny' },
      { type: 'pause', ms: 1000 },
      { type: 'click', selector: '[data-team-region="composer"] textarea' },
      { type: 'type', text: 'Agreed — let us have Jenny double-check the comma parser before we edit.', delayMs: 36, seed: 31 },
      { type: 'pause', ms: 350 },
      { type: 'press', key: 'Enter' },
      { type: 'pause', ms: 1100 },
      { type: 'caption', text: '@Jenny runs on your team’s pooled local GPU' },
      { type: 'click', selector: '[data-team-region="composer"] textarea' },
      { type: 'type', text: '@Jenny check src/parser.js for leading $ handling.', delayMs: 38, seed: 33 },
      { type: 'pause', ms: 350 },
      { type: 'press', key: 'Control+Enter' },
      { type: 'pause', ms: 4200 },
      { type: 'caption', text: 'Shared history, Changes & Revert — zero cloud' },
      { type: 'pause', ms: 2000 },
      { type: 'caption', text: '' },
      { type: 'pause', ms: 300 },
    ]),
  }),

  Object.freeze({
    id: 'remote-control',
    title: 'Phone Remote Control PWA approving a desktop edit',
    outputBasename: 'demo-remote-control',
    view: 'chat',
    replayScript: 'remote-control.json',
    replayDelayMs: 32,
    enableRemoteControl: true,
    targetSeconds: [14, 30],
    leadInMs: 200,
    tailHoldMs: TAIL_HOLD_MS,
    env: REPLAY_ENV_PINS,
    presentation: Object.freeze({ crossfade: false }),
    steps: Object.freeze([
      ...FRESH_CHAT_PREROLL,
      { type: 'setup-remote-phone' },
      { type: 'record-start' },
      { type: 'caption', text: 'Phone Remote Control · paired over your private network' },
      ...composerPromptSteps('Update parseAmount to strip a leading $ sign and wait for my approval.', 43),
      { type: 'wait-selector', selector: APPROVAL_CARD, timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'phone-wait-selector', selector: PHONE_ALLOW_ONCE, timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'pause', ms: 900 },
      { type: 'caption', text: 'Approve from your phone — files & keys stay on your PC' },
      { type: 'phone-click', selector: PHONE_ALLOW_ONCE },
      { type: 'caption', text: '' },
      { type: 'wait-selector', selector: EDIT_ROW_COMPLETED, timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'wait-idle', timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'pause', ms: 600 },
      { type: 'click', selector: EDIT_ROW_TOGGLE },
      { type: 'wait-selector', selector: `${EXPANDED_ROW} .file-diff-body`, timeoutMs: UI_TIMEOUT_MS },
      { type: 'caption', text: 'Applied live on Desktop' },
      { type: 'pause', ms: 2200 },
      { type: 'caption', text: '' },
      { type: 'pause', ms: 300 },
    ]),
  }),

  Object.freeze({
    id: 'live-browser-loop',
    title: 'Browser Use and live app edit verification loop',
    outputBasename: 'demo-live-browser-loop',
    view: 'chat',
    replayScript: 'live-browser-loop.json',
    replayDelayMs: 30,
    startFixtureServer: true,
    targetSeconds: [16, 32],
    leadInMs: 200,
    tailHoldMs: TAIL_HOLD_MS,
    env: REPLAY_ENV_PINS,
    presentation: Object.freeze({ crossfade: false }),
    steps: Object.freeze([
      ...FRESH_CHAT_PREROLL,
      { type: 'record-start' },
      { type: 'caption', text: 'Live Browser loop · inspect, edit & verify in place' },
      ...composerPromptSteps(
        'Open {{fixtureUrl}}, click Add lunch to verify the total, promote the Draft badge to Live, and reload.',
        51
      ),
      { type: 'wait-selector', selector: APPROVAL_CARD, timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'pause', ms: 800 },
      { type: 'caption', text: 'Approve the live site & edit step' },
      { type: 'click', selector: APPROVE_ONCE_BUTTON },
      { type: 'pause', ms: 1200 },
      { type: 'click', selector: APPROVE_ONCE_BUTTON, optional: true },
      { type: 'caption', text: '' },
      { type: 'wait-idle', timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'caption', text: 'Verified live in the side panel' },
      { type: 'pause', ms: 2200 },
      { type: 'caption', text: '' },
      { type: 'pause', ms: 300 },
    ]),
  }),

  Object.freeze({
    id: 'board-map',
    title: 'Co-authored Project Board with ghost proposals and Tidy',
    outputBasename: 'demo-board-map',
    view: 'chat',
    replayScript: 'board-map.json',
    replayDelayMs: 30,
    seedBoard: true,
    targetSeconds: [12, 26],
    leadInMs: 200,
    tailHoldMs: TAIL_HOLD_MS,
    env: REPLAY_ENV_PINS,
    presentation: Object.freeze({ crossfade: false }),
    steps: Object.freeze([
      ...FRESH_CHAT_PREROLL,
      { type: 'dom-click', selector: '#boardTopRailTab' },
      { type: 'wait-count', selector: `${BOARD_CARD}`, count: 5, timeoutMs: UI_TIMEOUT_MS },
      { type: 'wait-selector', selector: '#ideChatDock:not(.hidden) #chatInput', timeoutMs: UI_TIMEOUT_MS },
      { type: 'dom-click', selector: BOARD_FIT },
      { type: 'pause', ms: 800 },
      { type: 'record-start' },
      { type: 'caption', text: 'Project Boards · JSON Canvas (.canvas)' },
      { type: 'pause', ms: 1200 },
      ...composerPromptSteps('Add the list and total commands to the board.', 37),
      { type: 'caption', text: '' },
      { type: 'wait-selector', selector: BOARD_ACCEPT, timeoutMs: SETTLE_TIMEOUT_MS },
      { type: 'pause', ms: 600 },
      { type: 'caption', text: 'Jenny proposes cards & arrows, you accept' },
      { type: 'pause', ms: 1000 },
      { type: 'move', selector: BOARD_ACCEPT, ms: 750 },
      { type: 'click', selector: BOARD_ACCEPT },
      { type: 'wait-count', selector: `${BOARD_CARD}`, count: 8, timeoutMs: UI_TIMEOUT_MS },
      { type: 'caption', text: '' },
      { type: 'pause', ms: 1000 },
      { type: 'caption', text: 'Tidy lays it out' },
      { type: 'move', selector: BOARD_TIDY, ms: 650 },
      { type: 'click', selector: BOARD_TIDY },
      { type: 'pause', ms: 850 },
      { type: 'move', selector: BOARD_FIT, ms: 650 },
      { type: 'click', selector: BOARD_FIT },
      { type: 'pause', ms: 2000 },
      { type: 'caption', text: '' },
      { type: 'pause', ms: 300 },
    ]),
  }),
]);

function replayScriptPath(scene) {
  return scene.replayScript ? path.join(REPLAY_SCRIPT_DIR, scene.replayScript) : null;
}

function outputFileName(scene, extension) {
  return `${String(scene.outputBasename)}.${String(extension).replace(/^\./, '')}`;
}

function assertPresentationDefaultsValid(defaults = PRESENTATION_DEFAULTS) {
  const telemetry = defaults && defaults.telemetry;
  for (const key of ['cpu', 'gpu', 'vramUsedGb', 'vramTotalGb', 'seed', 'intervalMs']) {
    if (!(Number.isFinite(telemetry?.[key]) && telemetry[key] > 0)) {
      throw new Error(`presentation defaults: telemetry.${key} must be a positive number`);
    }
  }
  if (!(telemetry.cpu <= 100 && telemetry.gpu <= 100 && telemetry.vramUsedGb < telemetry.vramTotalGb)) {
    throw new Error('presentation defaults: telemetry percentages must be <= 100 and VRAM used below total');
  }
  if (typeof defaults.modelLabel !== 'string' || !defaults.modelLabel.trim()) {
    throw new Error('presentation defaults: modelLabel must be a non-empty string');
  }
  return true;
}

function assertScenesValid(scenes = DEMO_SCENES) {
  if (!Array.isArray(scenes) || scenes.length === 0) {
    throw new Error('demo scenes must be a non-empty array');
  }
  assertPresentationDefaultsValid();
  const paletteIds = new Set(getPalettePresets().map((preset) => preset.id));
  const ids = new Set();
  const basenames = new Set();
  for (const scene of scenes) {
    if (!scene || typeof scene !== 'object') {
      throw new Error('each demo scene must be an object');
    }
    const { id, outputBasename, view, targetSeconds, steps } = scene;
    if (!id || typeof id !== 'string') {
      throw new Error('each demo scene needs a non-empty id');
    }
    if (ids.has(id)) {
      throw new Error(`duplicate demo scene id "${id}"`);
    }
    if (!outputBasename || typeof outputBasename !== 'string' || basenames.has(outputBasename)) {
      throw new Error(`scene ${id}: outputBasename must be a unique non-empty string`);
    }
    if (!VIEW_TAB_ORDER.includes(view)) {
      throw new Error(`scene ${id}: view "${view}" is not a current toprail view`);
    }
    if (!Array.isArray(targetSeconds) || targetSeconds.length !== 2
      || !(targetSeconds[0] >= TARGET_SECONDS_MIN && targetSeconds[1] <= TARGET_SECONDS_MAX
        && targetSeconds[0] < targetSeconds[1])) {
      throw new Error(`scene ${id}: targetSeconds must be [min, max] within ${TARGET_SECONDS_MIN}..${TARGET_SECONDS_MAX}`);
    }
    if (!scene.presentation || typeof scene.presentation.crossfade !== 'boolean') {
      throw new Error(`scene ${id}: presentation.crossfade must be a boolean`);
    }
    if (scene.replayScript !== null && (typeof scene.replayScript !== 'string' || !scene.replayScript.endsWith('.json'))) {
      throw new Error(`scene ${id}: replayScript must be null or a .json basename`);
    }
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error(`scene ${id}: steps must be a non-empty array`);
    }
    const recordStarts = steps.filter((step) => step && step.type === 'record-start').length;
    if (recordStarts !== 1) {
      throw new Error(`scene ${id}: exactly one record-start step is required (found ${recordStarts})`);
    }
    for (const step of steps) {
      if (!step || !STEP_TYPES.includes(step.type)) {
        throw new Error(`scene ${id}: unknown step type "${step && step.type}"`);
      }
      if (step.type === 'select-option' && !paletteIds.has(step.value) && step.selector === '#appearancePaletteSelect') {
        throw new Error(`scene ${id}: select-option targets unknown palette "${step.value}"`);
      }
      if ((step.type === 'click' || step.type === 'phone-click') && step.optional !== undefined && typeof step.optional !== 'boolean') {
        throw new Error(`scene ${id}: ${step.type}.optional must be a boolean when present`);
      }
      if ((step.type === 'type' || step.type === 'phone-type') && !(Number.isInteger(step.seed) && step.seed > 0)) {
        throw new Error(`scene ${id}: ${step.type} steps need a positive integer seed for a reproducible cadence`);
      }
      if (step.type === 'screenshot' && (!step.output || typeof step.output !== 'string' || path.basename(step.output) !== step.output)) {
        throw new Error(`scene ${id}: screenshot.output must be a plain PNG basename`);
      }
    }
    ids.add(id);
    basenames.add(outputBasename);
  }
  return true;
}

module.exports = {
  DEMO_SCENES,
  STEP_TYPES,
  RECORDING,
  PRESENTATION_DEFAULTS,
  REPLAY_ENV_PINS,
  REPLAY_SCRIPT_DIR,
  TARGET_SECONDS_MIN,
  TARGET_SECONDS_MAX,
  APPROVAL_CARD,
  APPROVE_ONCE_BUTTON,
  PHONE_ALLOW_ONCE,
  replayScriptPath,
  outputFileName,
  assertScenesValid,
  assertPresentationDefaultsValid,
};
