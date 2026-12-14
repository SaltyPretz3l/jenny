'use strict';

// The calls that end this device's access when they succeed (leave, revoking the device the call came from), split out of
// connection-manager.js in row 236 (slice W4.2) to keep it under its size cap. The host closes the connection on such a
// call, so a reset means "check again", not failure: two refused dials with the device key, a cooldown apart (the same
// rule as a reconnect, bridge-link.js `createRefusalWindow`), prove the change happened; anything else is unconfirmed. While
// one runs the manager's link loss is held here (`lostWhileBusy`) and replayed if the call failed. The manager owns the
// connection; this holds only the busy mark and the held loss.

const { TeamError, failureOf, teamFailure } = require('./team-errors');

/**
 * `deps`: connect(null) (one dial), waits, refusals, probes (the manager's set of probe links), track(promise), isStopped(),
 * getLink(), send(operation, params), stop(), onLost(reason) (the manager's link loss for its current generation) and
 * onRevoked(). Returns { leave, revokeOwnDevice, lostWhileBusy(reason) -> whether the loss was held }.
 */
function createEndingCalls({ connect, waits, refusals, probes, track, isStopped, getLink, send, stop, onLost, onRevoked }) {
  let busy = false;
  let lossDuringBusy = null;

  // One dial with the device key: 'admitted' (status answered), 'revoked' (status says so), 'refused' (the key was refused) or 'unknown'.
  async function probeOnce() {
    const result = await connect(null);
    if (!result.ok) return result.reason === 'host_refused' ? 'refused' : 'unknown';
    const probe = result.link;
    probes.add(probe);
    try {
      const hello = await probe.session.hello();
      if (!hello.ok) return 'unknown';
      const status = await probe.session.status();
      if (status.ok) return 'admitted';
      return status.error.reason === 'member_revoked' ? 'revoked' : 'unknown';
    } catch {
      return (await probe.offlineReason()) === 'host_refused' ? 'refused' : 'unknown';
    } finally {
      probes.delete(probe);
      await probe.close();
    }
  }

  // After a reset during a change that ends this device's access: did it happen? A refusal is confirmed by a
  // second one past the bridge's cooldown (the same rule as a reconnect); one refusal alone proves nothing.
  async function changeHappened() {
    const first = await probeOnce();
    if (first === 'revoked') return true;
    if (first !== 'refused' || isStopped()) return false;
    await waits.wait(refusals.windowMs);
    if (isStopped()) return false;
    const second = await probeOnce();
    return second === 'refused' || second === 'revoked';
  }

  // Runs a call that ends this device's access when it succeeds (leave, own-device revoke).
  async function endingCall(runCall) {
    if (isStopped()) return { outcome: 'failed', answer: teamFailure('HOST_STOPPED', 'team_connection_stopped') };
    if (busy) return { outcome: 'failed', answer: teamFailure('CONNECTION_FAILED', 'team_busy') };
    busy = true;
    lossDuringBusy = null;
    const target = getLink();
    let outcome;
    let answer;
    try {
      answer = await runCall();
      outcome = answer.ok === true ? 'done' : 'failed';
    } catch (error) {
      answer = failureOf(error);
      outcome = 'failed';
      if (error instanceof TeamError && error.reset) {
        // A key the host refused after greeting it on this very connection is a revoke: no second refusal to wait for.
        const refusal = lossDuringBusy ?? (target ? await target.offlineReason() : null);
        const happened = (refusal === 'host_refused' && target?.greeted === true) || await track(changeHappened());
        outcome = happened ? 'done' : 'failed';
        answer = happened ? { ok: true } : teamFailure('CONNECTION_FAILED', 'team_change_unconfirmed');
      }
    } finally {
      busy = false;
    }
    if (outcome === 'failed' && lossDuringBusy && !isStopped()) {
      const reason = lossDuringBusy;
      lossDuringBusy = null;
      onLost(reason);
    }
    return { outcome, answer };
  }

  async function leave() {
    const { outcome, answer } = await endingCall(async () => {
      const target = getLink();
      if (!target) return teamFailure('CONNECTION_FAILED', 'team_not_connected');
      return target.session.leave();
    });
    if (outcome === 'done') await stop();
    return answer;
  }

  async function revokeOwnDevice(params) {
    const { outcome, answer } = await endingCall(() => send('team.device.revoke', params));
    if (outcome === 'done') onRevoked();
    return answer;
  }

  // The manager's link loss while an ending call runs: held for that call, true when it was.
  function lostWhileBusy(reason) {
    if (!busy) return false;
    lossDuringBusy = reason;
    return true;
  }

  return { leave, revokeOwnDevice, lostWhileBusy };
}

module.exports = { createEndingCalls };
