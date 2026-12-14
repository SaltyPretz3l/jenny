'use strict';

// A fixed-window attempt counter for the team host's rate limits (redeem
// attempts per invite key, admin commands per member). Backed by the shared
// policy-free primitive in services/host/http-primitives.js.

const { createRateLimiter: createSharedRateLimiter } = require('../../services/host/http-primitives');

function createRateLimiter({ limit, windowMs, maxKeys, clock = Date.now } = {}) {
  const limiter = createSharedRateLimiter({
    mode: 'fixed',
    limit,
    windowMs,
    maxKeys,
    onFull: 'refuse',
    now: clock,
    requireNonEmptyStringKey: true,
  });
  return { take: limiter.take, size: limiter.size };
}

module.exports = { createRateLimiter };
