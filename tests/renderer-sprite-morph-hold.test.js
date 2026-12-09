'use strict';

// The sprite morph's timing: a shape shows only once its state has lasted a second (approve, error,
// stopped and done show at once), and a tool form that is showing holds 800 ms so a 30 ms write
// still registers; urgent forms cut the hold short, suspend and reset end it.
const test = require('node:test');
const assert = require('node:assert/strict');

const { createSpriteMorph } = require('../renderer/chat/renderer-sprite-morph');
const { createRig, activity, settledIn } = require('./helpers/sprite-morph-rig');

// The rig's engine, rebuilt with the owner's callback for the end of a closing shape.
function closingRig(onRest) {
  const rig = createRig();
  rig.morph.dispose();
  rig.morph = createSpriteMorph(rig.sprite, {
    windowRef: rig.window,
    documentRef: rig.document,
    setTimeout: rig.clock.setTimeout,
    clearTimeout: rig.clock.clearTimeout,
    now: rig.clock.now,
    onRest,
  });
  rig.root = rig.sprite.querySelector('.chat-sprite-dot');
  return rig;
}

test('a shape shows only after its state has lasted 1 second', () => {
  for (const form of ['think', 'write', 'compose', 'check', 'search', 'make', 'run', 'tool', 'compact', 'wait', 'stuck']) {
    const rig = createRig();
    rig.morph.setActivity(form);
    assert.equal(activity(rig), 'rest', `${form} does not show at once`);
    rig.clock.advance(999);
    assert.equal(activity(rig), 'rest', `${form} does not show before a second`);
    rig.clock.advance(2);
    assert.equal(activity(rig), form, `${form} shows after a second`);
    rig.close();
  }
});

test('a state that lasts 400 ms never shows, and a newer state restarts the second', () => {
  const rig = createRig();
  settledIn(rig, 'think');
  rig.morph.setActivity('search');
  rig.clock.advance(400);
  rig.morph.setActivity('think');
  rig.clock.advance(5000);
  assert.equal(activity(rig), 'think', 'the current shape asked for again drops the pending change');

  rig.morph.setActivity('write');
  rig.clock.advance(600);
  rig.morph.setActivity('compose');
  rig.clock.advance(999);
  assert.equal(activity(rig), 'think', 'the second counts from the newest request');
  rig.clock.advance(2);
  assert.equal(activity(rig), 'compose');

  rig.morph.setActivity('write');
  rig.clock.advance(500);
  rig.morph.setActivity('write');
  rig.clock.advance(501);
  assert.equal(activity(rig), 'write', 'asking again for the pending shape does not restart its second');
  rig.close();
});

test('approve, error, stopped and done show at once; rest shows at once unless a done is playing', () => {
  for (const name of ['approve', 'stopped', 'error', 'done']) {
    const rig = createRig();
    settledIn(rig, 'think');
    rig.morph.setActivity(name);
    assert.equal(activity(rig), name, `${name} is immediate`);
    rig.close();
  }
  const rig = createRig();
  settledIn(rig, 'think');
  rig.morph.setActivity('write');
  rig.clock.advance(500);
  rig.morph.setActivity('approve');
  rig.clock.advance(1000);
  assert.equal(activity(rig), 'approve', 'an immediate change cancels the pending shape');
  rig.morph.setActivity('write');
  rig.clock.advance(200);
  rig.morph.setActivity('rest');
  assert.equal(activity(rig), 'rest', 'a turn that ended with nothing to show goes to rest at once');
  rig.clock.advance(5000);
  assert.equal(activity(rig), 'rest', 'and the pending write is gone');
  rig.close();
});

test('a tool form that is showing holds 800 ms, so a 30 ms tool still registers', () => {
  for (const form of ['search', 'make', 'run', 'tool']) {
    const rig = createRig();
    settledIn(rig, 'think');
    rig.morph.setActivity(form);
    rig.clock.advance(1001);
    assert.equal(activity(rig), form);
    rig.morph.setActivity('think');
    rig.clock.advance(700);
    assert.equal(activity(rig), form, `${form} holds past its tool`);
    rig.clock.advance(100);
    assert.equal(activity(rig), form, 'the change has not lasted its second yet');
    rig.clock.advance(201);
    assert.equal(activity(rig), 'think', 'the deferred change shows once it has lasted a second and the hold is over');
    rig.close();
  }
});

test('changes during a hold wait it out and the latest wins; a hold that is not interrupted does nothing', () => {
  const rig = createRig();
  settledIn(rig, 'think');
  rig.morph.setActivity('make');
  rig.clock.advance(1001);
  rig.morph.setActivity('think');
  rig.morph.setActivity('search');
  rig.morph.setActivity('run');
  rig.clock.advance(799);
  assert.equal(activity(rig), 'make');
  rig.clock.advance(202);
  assert.equal(activity(rig), 'run', 'the latest request wins once it has lasted a second and the hold is over');
  rig.clock.advance(900);
  assert.equal(activity(rig), 'run');
  rig.morph.setActivity('make');
  rig.morph.setActivity('run');
  rig.clock.advance(1200);
  assert.equal(activity(rig), 'run', 'asking for the current form again cancels a deferred change');
  rig.morph.setActivity('write');
  rig.clock.advance(1001);
  assert.equal(activity(rig), 'write', 'a hold that has ended defers nothing');
  rig.close();
});

test('approve, stop, error and done cut a hold short; rest and a held-over wait or stuck follow', () => {
  for (const name of ['approve', 'stopped', 'error', 'done', 'rest']) {
    const rig = createRig();
    settledIn(rig, 'think');
    rig.morph.setActivity('run');
    rig.clock.advance(1001);
    rig.morph.setActivity(name);
    assert.equal(activity(rig), name, `${name} is immediate during a hold`);
    rig.clock.advance(900);
    assert.equal(activity(rig), name, `${name} is not undone by the expired hold`);
    rig.close();
  }
  for (const name of ['wait', 'stuck']) {
    const rig = createRig();
    settledIn(rig, 'think');
    rig.morph.setActivity('run');
    rig.clock.advance(1001);
    rig.morph.setActivity(name);
    rig.clock.advance(999);
    assert.equal(activity(rig), 'run', `${name} still needs its second`);
    rig.clock.advance(2);
    assert.equal(activity(rig), name, `${name} ignores the hold once its second is up`);
    rig.close();
  }
});

test('suspend takes a change a hold or a pending second deferred; reset drops them', () => {
  const rig = createRig();
  settledIn(rig, 'think');
  rig.morph.setActivity('make');
  rig.clock.advance(1001);
  rig.morph.setActivity('write');
  rig.morph.suspend();
  assert.equal(activity(rig), 'write', 'the deferred form is taken statically, not lost');
  rig.morph.resume();
  rig.morph.setActivity('compose');
  rig.clock.advance(300);
  rig.morph.suspend();
  assert.equal(activity(rig), 'compose', 'a shape still waiting out its second is taken statically too');
  rig.clock.advance(5000);
  assert.equal(rig.clock.pending, 0, 'no timer runs while suspended');
  rig.morph.resume();
  rig.morph.setActivity('run');
  rig.morph.reset();
  assert.equal(activity(rig), 'rest');
  rig.clock.advance(5000);
  assert.equal(activity(rig), 'rest', 'reset drops the pending shape');
  rig.morph.setActivity('think');
  rig.clock.advance(1001);
  assert.equal(activity(rig), 'think', 'reset leaves no hold behind');
  rig.close();
});

test('a done that ends in rest tells the owner once, after the rest morph; a reset stays silent', () => {
  let rests = 0;
  const rig = closingRig(() => { rests += 1; });
  rig.morph.setActivity('done');
  assert.equal(rig.morph.isClosing(), true);
  rig.clock.advance(300 + 1478);
  assert.equal(rests, 0, 'not while the check is held');
  rig.clock.advance(2);
  assert.equal(activity(rig), 'rest');
  assert.equal(rig.morph.isClosing(), true, 'the rest morph is still part of the closing shape');
  assert.equal(rests, 0);
  rig.clock.advance(300);
  assert.equal(rests, 1);
  assert.equal(rig.morph.isClosing(), false);
  rig.clock.advance(5000);
  assert.equal(rests, 1);

  rig.morph.setActivity('done');
  rig.clock.advance(400);
  rig.morph.reset();
  assert.equal(rig.morph.isClosing(), false);
  rig.clock.advance(5000);
  assert.equal(rests, 1, 'a reset is not a finished closing shape');
  rig.morph.dispose();
  rig.window.close();
});

test('a done that expired while suspended tells the owner when the engine wakes', () => {
  let rests = 0;
  const rig = closingRig(() => { rests += 1; });
  rig.morph.setActivity('done');
  rig.clock.advance(400);
  rig.morph.suspend();
  rig.clock.advance(5000);
  assert.equal(rests, 0);
  rig.morph.resume();
  assert.equal(activity(rig), 'rest');
  assert.equal(rests, 1);
  rig.morph.dispose();
  rig.window.close();
});
