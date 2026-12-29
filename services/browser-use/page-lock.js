'use strict';

/**
 * Which ports of this PC only the owner may use in the browser (row 285).
 *
 * A local tool can keep some buttons for the person, and a click by the model looks the same to it. So the rule is
 * about the page: while a port is locked, no browser step runs there and nothing the model does leads there. It is a
 * refusal, not a question, so no approval, run mode or earlier grant lifts it.
 *
 * The port is the identity: localhost, 127.0.0.0/8 and ::1 are one lock, so another spelling is no way round it.
 * Locks are saved. Letting Jenny in lasts until the app closes.
 *
 * Verdicts come from url-guard's classifyUrl. Anything that is not an address on this PC is never locked.
 */

const isPort = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;
const localPort = (verdict) => (verdict?.isLoopback === true && isPort(verdict.port) ? verdict.port : 0);

function createPageLock({ load, save } = {}) {
  const locked = new Set();
  const shared = new Set();
  try {
    for (const port of load?.() || []) if (isPort(port)) locked.add(port);
  } catch (_error) { /* opening a page by hand locks it again */ }

  // Every one of them: a lock left out would open that page after a restart (JB-644). There are only so many ports.
  function store() {
    try { save?.([...locked]); } catch (_error) { /* still locked for this run */ }
  }

  const isLocked = (verdict) => locked.has(localPort(verdict));

  function set(verdict, on) {
    const port = localPort(verdict);
    if (!port || locked.has(port) === on) return;
    if (on) {
      shared.delete(port);
      locked.add(port);
    } else {
      locked.delete(port);
      shared.add(port);
    }
    store();
  }

  /** The owner went to a local page themselves. Answers whether it is theirs alone now. */
  function noteOpenedByHand(verdict, { usedByModel = false } = {}) {
    if (!usedByModel && !shared.has(localPort(verdict))) set(verdict, true);
    return isLocked(verdict);
  }

  return { isLocked, noteOpenedByHand, set };
}

module.exports = { createPageLock, isPort };
