'use strict';

// Serialized per-key async task queue. Calls with the same key execute strictly
// in FIFO order while distinct keys proceed concurrently. Each key's entry is
// removed as soon as its latest task settles so idle keys hold zero memory.

function createKeyedQueue() {
  const queues = new Map();

  function run(key, task) {
    const previous = queues.get(key) || Promise.resolve();
    const result = previous.then(task);
    const settled = result.then(() => {}, () => {});
    queues.set(key, settled);
    settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return result;
  }

  function drainMatching(predicate) {
    const tails = [];
    for (const [key, tail] of queues) {
      if (predicate(key)) tails.push(tail);
    }
    return Promise.all(tails);
  }

  return Object.freeze({
    drainMatching,
    run,
  });
}

module.exports = { createKeyedQueue };
