'use strict';

const { hostFailure } = require('./api-contract');

/**
 * Single-owner browser host control lease handlers (`control.acquire`,
 * `control.heartbeat`, `control.release`). Team hosts refuse `control.*`
 * via `TEAM_HOST_REFUSED_OPERATIONS` (Row 223 C4 retired the driver seat).
 */
function createControlHandlers({ leases, identity, hasSession, publish }) {
  async function acquire(command, context) {
    const authFailure = identity(command, context);
    if (authFailure) return authFailure;
    if (!hasSession(command.session_id)) return hostFailure('conflict', 'session_not_found', command.request_id);
    const lease = leases.acquire(command.session_id, command.client_id, context.deviceId,
      command.params.takeover === true);
    if (!lease) return hostFailure('conflict', 'control_lease_unavailable', command.request_id, true);
    publish('control_changed', {
      session_id: command.session_id,
      client_id: lease.client_id,
      generation: lease.generation,
      expires_at: lease.expires_at,
    });
    return { ok: true, lease };
  }

  async function heartbeat(command, context) {
    const authFailure = identity(command, context);
    if (authFailure) return authFailure;
    if (!Number.isSafeInteger(command.control_generation)) {
      return hostFailure('forbidden', 'control_generation_required', command.request_id);
    }
    const lease = leases.heartbeat(command.session_id, command.client_id, context.deviceId, command.control_generation);
    if (!lease) return hostFailure('forbidden', 'control_lease_required', command.request_id);
    return { ok: true, lease };
  }

  async function release(command, context) {
    const authFailure = identity(command, context);
    if (authFailure) return authFailure;
    if (!Number.isSafeInteger(command.control_generation)) {
      return hostFailure('forbidden', 'control_generation_required', command.request_id);
    }
    if (!leases.release(command.session_id, command.client_id, context.deviceId, command.control_generation)) {
      return hostFailure('forbidden', 'control_lease_required', command.request_id);
    }
    publish('control_changed', { session_id: command.session_id, state: 'released' });
    return { ok: true, released: true };
  }

  return Object.freeze({ acquire, heartbeat, release });
}

module.exports = { createControlHandlers };
