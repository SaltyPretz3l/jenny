'use strict';

// new-test-file: a new surface (renderer/team/renderer-team-common.js, row 223 L56): the helpers the @Jenny, Catch me up, Save as
// decision and find modules shared as four copies. Pure functions; the DOM only to read the fallback line.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const common = require('../renderer/team/renderer-team-common');

const dom = (html) => { const doc = new JSDOM('<body></body>').window.document; doc.body.innerHTML = html; return doc.body; };

test('ordinal: 1st 2nd 3rd 4th, and the teens are all "th"', () => {
  const words = [1, 2, 3, 4, 10, 11, 12, 13, 14, 21, 22, 23, 101, 111, 112, 113].map((n) => common.ordinal(n));
  assert.deepEqual(words, ['1st', '2nd', '3rd', '4th', '10th', '11th', '12th', '13th', '14th', '21st', '22nd', '23rd', '101st', '111th', '112th', '113th']);
});

test('isolate wraps a name in the direction marks and takes nothing for no name', () => {
  assert.equal(common.isolate('Dot'), '⁨Dot⁩');
  assert.equal(common.isolate(null), '⁨⁩');
  assert.equal(common.isolate(undefined), '⁨⁩');
});

test('load finds a module by its file under Node, and answers null for one that is not there', () => {
  assert.equal(common.load('rendererTeamNotThere', './renderer-team-no-such-file'), null);
  assert.equal(common.load('rendererTeamCommon', './renderer-team-common'), require('../renderer/team/renderer-team-common'));
  globalThis.rendererTeamCommonProbe = { here: true };
  try { assert.deepEqual(common.load('rendererTeamCommonProbe', './renderer-team-no-such-file'), { here: true }, 'the global comes first'); } finally { delete globalThis.rendererTeamCommonProbe; }
});

test('the live line: the turn steps\' line when it is there, the same markup when it is not; the label is text and the tail stays markup', () => {
  const steps = globalThis.rendererTeamTurnSteps;
  delete globalThis.rendererTeamTurnSteps;
  require('../renderer/team/renderer-team-turn-steps'); // in the cache, so the swap below is what `load` finds
  const real = require.cache[require.resolve('../renderer/team/renderer-team-turn-steps')];
  const saved = real.exports;
  try {
    // Without the module (a missing file reads as null): the fallback.
    real.exports = null;
    const live = dom(common.liveLineHtml({ state: 'live', label: '<b>Writing</b>', tail: '<button type="button" id="t">x</button>' })).querySelector('.team-live-line');
    assert.equal(live.dataset.state, 'live');
    assert.equal(live.querySelector('.team-live-line__label').textContent, '<b>Writing</b>');
    assert.equal(live.querySelector('.team-live-line__label').classList.contains('shimmer-active'), true);
    assert.equal(live.querySelector('.status-dot--active') !== null, true);
    assert.ok(live.querySelector('#t'), 'the tail is markup');
    const failed = dom(common.liveLineHtml({ state: 'failed', label: 'No' })).querySelector('.team-live-line');
    assert.equal(failed.querySelector('.status-dot--error') !== null, true);
    assert.equal(failed.querySelector('.shimmer-active'), null);
  } finally {
    real.exports = saved;
    if (steps) globalThis.rendererTeamTurnSteps = steps;
  }
  const withSteps = dom(common.liveLineHtml({ state: 'live', label: 'Reading' })).querySelector('.team-live-line');
  assert.equal(withSteps.querySelector('.team-live-line__label').textContent, 'Reading');
});

test('firstLine: the first line that is not blank, whatever the line ends; nothing for blank text', () => {
  const { firstLine } = require('../renderer/team/renderer-team-common');
  assert.deepEqual(['\n\n  one \r\ntwo', 'a\rb', 'only', ' \n ', null].map(firstLine), ['  one ', 'a', 'only', '', '']);
});

test('poolFailText: the channel’s own model that no PC offers has its sentence, and the shared refusals keep theirs', () => {
  assert.equal(common.poolFailText('channel_model_offline'),
    'The model picked for this channel isn’t loaded on any connected PC right now. Pick another model, or ask again when it is.');
  assert.match(common.poolFailText('team_model_not_offered'), /^The team’s model isn’t loaded/);
  assert.equal(common.poolFailText('team_jenny_failed'), '', 'a reason the pool does not own is left to the surface');
});
