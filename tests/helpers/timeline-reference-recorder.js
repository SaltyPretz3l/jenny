'use strict';

// Records one scripted chat through the real main-process stream code, the real bridge and the real
// page (tests/fixtures/timeline-reference/README.md says what each part of a recording means).

const fs = require('node:fs');

const { makeTempDir } = require('./temp-dir');
const { openTimelineHost } = require('./timeline-reference-host');
const { createNormalizer, digestLongText } = require('./timeline-reference-normalize');
const { openTimelinePage } = require('./timeline-reference-page');
const { projectStored } = require('./timeline-reference-rows');

const TERMINAL_TYPES = new Set(['complete', 'error', 'cancelled']);

/* What a scenario's `run(rig)` drives: the person's actions on the page, and the sidecar script of
 * each turn. Payloads reach the page one at a time, each rendered before the next. */
class TimelineRig {
  constructor() {
    this.host = null;
    this.page = null;
    this.closePage = async () => {};
    this.sessionId = '';
    this.checkpoints = [];
    this.scriptError = null;
    this.unsaved = false;
    this.terminals = 0;
  }

  async open(profile) {
    const settle = () => this.deliver();
    this.host = await openTimelineHost({
      profile, hooks: { turnAccepted: settle, settle, until: (predicate, label) => this.page.waitFor(predicate, label) },
    });
    this.sessionId = (await this.host.backend.createSession({ title: 'Reference' })).data.id;
    await this.openPage();
  }

  async openPage() {
    await this.closePage();
    const sessions = (await this.host.backend.listSessions()).data;
    this.page = await openTimelinePage({ ipcMain: this.host.ipcMain, sessions, sessionId: this.sessionId }, this);
    await this.page.quiet();
  }

  // The page registers its teardown here as soon as it exists, so a failed start is closed too.
  after(close) { this.closePage = close; }

  async deliver() {
    while (this.host.queue.length) {
      const payload = this.host.queue.shift();
      await this.page.deliver(payload);
      await this.page.quiet();
      const ends = TERMINAL_TYPES.has(payload.type);
      if (ends) this.terminals += 1;
      if (payload.type !== 'delta') this.checkpoint(payload.type, ends ? 'ending' : 'live');
    }
  }

  checkpoint(after, phase) {
    this.checkpoints.push(structuredClone({ after, phase, ...this.page.readPage() }));
  }

  // Sends a prompt whose turn the script plays, and returns once the turn is over and saved.
  async ask(prompt, script) {
    await this.runTurn(script, () => this.page.send(prompt));
  }

  // A script step that fails (a card that is not there) fails the recording, not only its turn.
  queue(script) {
    this.host.queueTurn(async (wire) => {
      try {
        return await script(wire);
      } catch (error) {
        if (!wire.signal.aborted && !error.rpc) this.scriptError = error;
        throw error;
      }
    });
  }

  waitFor(predicate, label) {
    return this.page.waitFor(() => {
      if (this.scriptError) throw this.scriptError;
      return predicate();
    }, label);
  }

  async runTurn(script, start) {
    const ended = this.terminals;
    this.queue(script);
    await start();
    await this.waitFor(() => this.terminals > ended || this.host.queue.some((payload) => TERMINAL_TYPES.has(payload.type)),
      'the end of the turn');
    await this.settled();
    this.checkpoint('settled', 'terminal');
  }

  // Sends a prompt and returns while its turn waits on the person.
  async askAndWait(prompt, script) {
    let arrived = false;
    this.queue((wire) => script(wire, () => { arrived = true; }));
    await this.page.send(prompt);
    await this.waitFor(() => arrived, 'the turn to wait on the person');
    await this.page.quiet();
  }

  async settled() {
    const { backend } = this.host;
    const busy = () => backend.activeStreams.size > 0 || Boolean(backend.sessionStore.getActiveTurn(this.sessionId))
      || ['pending', 'running'].includes(backend.sessionRuntime.store.listSummaries({ sessionId: this.sessionId, limit: 1 }).items[0]?.status);
    await this.page.waitFor(() => !busy() || this.unsaved, 'the chat to accept another turn');
    await this.deliver();
    await this.page.quiet();
    await this.deliver();
  }

  click(selector, label) { this.page.click(selector, label); }

  /* Presses a button of a decision card. The dock ignores a press on a card that took its place a
   * moment ago (renderer-approval-dock.js), so this waits until a press counts. */
  async answerCard(selector, label) {
    const { window } = this.page;
    const button = () => window.document.querySelector(selector);
    await this.waitFor(() => button() && !window.rendererApprovalDock.tookPlaceJustNow(button()), `the ${label}`);
    button().click();
  }

  stop() { this.click('#stopStreamButton', 'Stop button'); }

  async retry(script) {
    await this.runTurn(script, () => this.click('[data-inv-error-action="retry_turn"]', 'Retry button'));
  }

  async answerQuestion(option) {
    const { document } = this.page.window;
    const choice = [...document.querySelectorAll('.user-questions-option input')].find((input) => input.value === option);
    if (!choice) throw new Error(`The page offers no answer "${option}".`);
    choice.click();
    this.click('.user-questions-submit-btn', 'Send button of the question');
  }

  // Sends while the turn runs, and returns the ids the sidecar was handed.
  async steer(prompt) {
    const { steers } = this.host.sidecar;
    const before = steers.length;
    await this.page.send(prompt);
    await this.page.waitFor(() => steers.length > before, 'the steer to reach the sidecar');
    await this.page.quiet();
    return steers.at(-1).items.map((item) => item.item_id);
  }

  // From here on the disk refuses to save this chat.
  refuseSaves() {
    this.unsaved = true;
    this.host.backend.sessionStore._backend.flushSession = () => false;
  }

  // The app disappears while the turn waits, and starts again on the files it left.
  async restartAfterCrash() {
    this.host.backend.sessionStore.flush();
    await this.host.restartFromDisk();
  }

  async close() {
    await this.closePage();
    this.host?.dispose();
  }
}

async function recordRaw(scenario) {
  const profile = makeTempDir(null, 'jenny-timeline-reference-');
  const rig = new TimelineRig();
  try {
    await rig.open(profile);
    await scenario.run(rig);
    if (scenario.beforeReopen) await scenario.beforeReopen(rig);
    const { payloads } = rig.host;
    const recorded = payloads.length;
    const stored = projectStored(structuredClone(rig.host.backend.sessionStore.getSession(rig.sessionId)));
    await rig.openPage();
    const reopened = rig.page.readPage();
    return { payloads: payloads.slice(0, recorded), checkpoints: [...rig.checkpoints], stored: { rows: stored }, reopened };
  } finally {
    if (scenario.cleanUp) await scenario.cleanUp(rig);
    await rig.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function recordScenario(scenario) {
  const recording = createNormalizer()(await recordRaw(scenario));
  return { ...digestLongText(recording), payloads: recording.payloads };
}

module.exports = { recordScenario };
