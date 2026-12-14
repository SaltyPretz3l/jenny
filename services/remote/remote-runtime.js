'use strict';

// Everything that exists only while Desktop Remote Control runs (row 229):
// the event bus, the chat adapters, the command router, the stream forwarder
// and the HTTP server, wired together once. The service above decides when
// this is made and thrown away; a stopped runtime is never reused, so a new
// start gets a new boot epoch and phones re-read their snapshot.
const crypto = require('node:crypto');
const { createRemoteEventBus } = require('./remote-event-bus');
const { createSessionAccess } = require('./remote-session-access');
const { createRemoteDecisionAdapter } = require('./remote-decision-adapter');
const { createRemoteTeamProxy } = require('./remote-team-proxy');
const { createRemoteTeamEvents } = require('./remote-team-events');
const { createRemoteTurnAdapter } = require('./remote-turn-adapter');
const { createRemotePersonalAdapter } = require('./remote-personal-adapter');
const { createRemoteAssets } = require('./remote-assets');
const { createRemoteCommandRouter } = require('./remote-command-router');
const { createStreamForwarder } = require('./remote-stream-forwarder');
const { createRemoteHttpServer } = require('./remote-http-server');
const { createRemoteAlerts } = require('./remote-alerts');
const { createDesktopEcho } = require('./remote-desktop-echo');
const { projectToolDiff } = require('./remote-diff-projector');

function createRemoteRuntime({
  backendService,
  deviceStore,
  pairing,
  push,
  isAdmitted = () => true,
  // Desktop's Force local, so a team call answers force_local while it holds.
  isForceLocal = () => false,
  // True while the owner is at Desktop (window focused, not minimized, screen not locked): long-run and Team alerts stay quiet then.
  isDesktopActive = () => false,
  // `{ getService, subscribe }` from the main process: Desktop's team service, once it exists, and its pushes.
  team = null,
  onConnectionsChanged,
  getOrigins,
  getStaticAssets,
  serverOptions = {},
} = {}) {
  if (!backendService || !deviceStore || !pairing || !push) throw new TypeError('remote runtime dependencies');
  const bootEpoch = crypto.randomBytes(12).toString('base64url');
  // The team proxy keeps one viewer slot per phone and conversation; a phone with no stream left gives its slots up.
  const teamProxy = createRemoteTeamProxy({ getService: () => team?.getService?.() ?? null, isForceLocal });
  let streaming = new Set();
  const streamsChanged = () => {
    const connected = new Set(eventBus.connectedDeviceIds());
    for (const deviceId of streaming) if (!connected.has(deviceId)) teamProxy.closeDevice(deviceId);
    streaming = connected;
    onConnectionsChanged?.();
  };
  const sessionAccess = createSessionAccess({ backendService });
  // A replay re-asks for every chat, so a chat hidden since its events were stored is not replayed.
  const eventBus = createRemoteEventBus({
    bootEpoch, isAdmitted, onConnectionsChanged: streamsChanged, isVisibleSession: (sessionId) => sessionAccess.isVisible(sessionId),
  });
  const decisions = createRemoteDecisionAdapter({
    backendService, sessionAccess, projectToolDiff, getTeamInboxItems: teamProxy.inboxItems,
  });
  const assets = createRemoteAssets({ backendService, isVisibleSession: (sessionId) => sessionAccess.isVisible(sessionId) });
  const desktopEcho = createDesktopEcho({ backendService });
  const turns = createRemoteTurnAdapter({ backendService, sessionAccess, assets, onTurnStarted: desktopEcho.noteTurn });
  const personal = createRemotePersonalAdapter({
    backendService,
    sessionAccess,
    listPending: decisions.listPending,
    countPending: decisions.countPending,
    getBootEpoch: () => bootEpoch,
    getEventCursor: () => eventBus.cursor(),
    getTeamsSummary: teamProxy.summary,
  });
  const alerts = createRemoteAlerts({
    notify: (input) => push.notify(input),
    countPending: decisions.countPending,
    isWatched: () => eventBus.streamCount() > 0,
    isDesktopActive,
  });
  // The forwarder publishes through this view so alerts see what phones see.
  const observedBus = Object.freeze({
    publish: (type, payload, options) => {
      eventBus.publish(type, payload, options);
      alerts.observe(type, payload);
    },
    publishDelta: eventBus.publishDelta,
    flushDeltas: eventBus.flushDeltas,
    streamCount: eventBus.streamCount,
  });
  const forwarder = createStreamForwarder({ backendService, sessionAccess, eventBus: observedBus });
  // Team pushes are published through the same view, so a Team approval waiting reaches the alerts; a mention is a bare signal.
  const teamEvents = createRemoteTeamEvents({ team, proxy: teamProxy, eventBus: observedBus, onMention: alerts.observeTeamMention });
  const router = createRemoteCommandRouter({
    handlers: {
      ...personal.handlers,
      ...turns.handlers,
      ...decisions.handlers,
      ...teamProxy.handlers,
      ...push.handlers,
      // The HTTP server ends the session after this answer has been sent.
      'device.sign_out': () => ({ signed_out: true }),
    },
    isAdmitted: () => (isAdmitted() ? null : 'not_reachable'),
  });
  const server = createRemoteHttpServer({
    getOrigins,
    deviceStore,
    pairing,
    eventBus,
    dispatch: router.dispatch,
    assets,
    getStaticAssets,
    isAdmitted,
    // Whether THIS phone's subscription is on file, so its Alerts switch shows what Desktop will do (a Remove all deletes it).
    getSessionInfo: (actor) => ({ push_subscribed: hasPushSubscription(actor?.device_id) }),
    ...serverOptions,
  });
  let severed = false;

  function hasPushSubscription(deviceId) {
    try { return deviceStore.listDevices().some((device) => device.device_id === deviceId && device.push === true); } catch { return false; }
  }

  async function listen(options) {
    const bound = await server.listen(options);
    forwarder.start();
    desktopEcho.start();
    teamEvents.start();
    return bound;
  }

  // Synchronous: no event is forwarded and no socket survives this call.
  function sever() {
    if (severed) return;
    severed = true;
    forwarder.stop();
    desktopEcho.stop();
    teamEvents.stop();
    alerts.dispose();
    server.sever();
    eventBus.closeAll();
    // The viewer slots phones held are given back to Desktop.
    teamProxy.closeAll();
  }

  async function close() {
    sever();
    await server.close();
    eventBus.dispose();
    assets.dispose();
    await teamProxy.idle();
  }

  function revokeDevice(deviceId) {
    eventBus.revokeDevice(deviceId);
    server.severDevice(deviceId);
    teamProxy.closeDevice(deviceId);
  }

  // JB-010/JB-014: only the connections on these origins end. A device left with
  // no stream gives its Team viewer slots back through streamsChanged.
  function dropOrigins(origins) {
    server.severOrigins(origins);
  }

  function dropDeviceOrigin(deviceId, origin) {
    server.severDeviceOrigin(deviceId, origin);
  }

  function dropAllDevices() {
    eventBus.closeAll();
    server.dropConnections();
    teamProxy.closeAll();
  }

  return Object.freeze({
    bootEpoch,
    listen,
    sever,
    close,
    revokeDevice,
    dropOrigins,
    dropDeviceOrigin,
    dropAllDevices,
    connectedDeviceIds: () => eventBus.connectedDeviceIds(),
    operations: () => router.operations(),
  });
}

module.exports = { createRemoteRuntime };
