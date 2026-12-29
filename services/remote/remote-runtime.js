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
const { createRemoteTeamAdapters } = require('./remote-team-adapters');
const { createRemoteTeamEvents } = require('./remote-team-events');
const { createRemoteTurnAdapter } = require('./remote-turn-adapter');
const { createRemotePcAdapter } = require('./remote-pc-adapter');
const { createRemoteQueueAdapter } = require('./remote-queue-adapter');
const { createRemoteChatManageAdapter } = require('./remote-chat-manage-adapter');
const { createRemoteChatWorkAdapter } = require('./remote-chat-work-adapter');
const { createRemoteAppAdapters } = require('./remote-app-adapters');
const { createRemotePersonalAdapter, projectAppearance } = require('./remote-personal-adapter');
const { createRemoteSearchAdapter } = require('./remote-search-adapter');
const { createRemoteBookmarksAdapter } = require('./remote-bookmarks-adapter');
const { createRemoteCodeAdapters } = require('./remote-code-adapters');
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
  // Full control's commands and checks (row 277); the service owns it, so a stop ends every hour.
  fullControl = null,
  isAdmitted = () => true,
  // Desktop's Force local, so a team call answers force_local while it holds.
  isForceLocal = () => false,
  // True while the owner is at Desktop (window focused, not minimized, screen not locked): long-run and Team alerts stay quiet then.
  isDesktopActive = () => false,
  // Whether Windows is locked, when no program can be used with the mouse and keyboard.
  isScreenLocked = () => false,
  // What running Jenny needs from the main process beside the backend service (remote-app-adapters.js).
  appServices = null,
  // The owner's "Phones can open project files" switch, asked on each call.
  isFilesEnabled = () => true,
  // Desktop's appearance preferences, and `(listener) => unsubscribe` for a save that changes them.
  getAppearance = () => null,
  onAppearanceChanged = () => () => {},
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
  // A fetched or framed file carries no phone key (that was checked when the command put it aside), so this asks only
  // that Full control still stands for this address.
  const assets = createRemoteAssets({
    backendService,
    isVisibleSession: (sessionId) => sessionAccess.isVisible(sessionId),
    mayReadStaged: (actor, context) => ['on', 'no_key'].includes(fullControl?.stateFor(actor, context)),
    isFilesEnabled,
  });
  const rightsListeners = new Set();
  const desktopEcho = createDesktopEcho({ backendService });
  // Read once when listening starts and then held: the writer's signal keeps it current.
  let appearance = null;
  let dropAppearance = null;
  const turns = createRemoteTurnAdapter({ backendService, sessionAccess, assets, onTurnStarted: desktopEcho.noteTurn });
  const queue = createRemoteQueueAdapter({ backendService, sessionAccess, turns });
  const chats = createRemoteChatManageAdapter({
    backendService, sessionAccess, hideAround: (sessionId, change) => forwarder.around(sessionId, change),
  });
  const chatWork = createRemoteChatWorkAdapter({ backendService, sessionAccess });
  const app = createRemoteAppAdapters({ backendService, sessionAccess, assets, appServices });
  const teamFull = createRemoteTeamAdapters({ door: teamProxy.door, assets });
  const pc = createRemotePcAdapter({ backendService, sessionAccess, isScreenLocked });
  const personal = createRemotePersonalAdapter({
    pc,
    backendService,
    sessionAccess,
    listPending: decisions.listPending,
    countPending: decisions.countPending,
    getBootEpoch: () => bootEpoch,
    getEventCursor: () => eventBus.cursor(),
    getTeamsSummary: teamProxy.summary,
    isFilesEnabled,
    getAppearance: () => appearance,
  });
  const search = createRemoteSearchAdapter({ backendService, sessionAccess, projectRows: personal.projectRows });
  const bookmarks = createRemoteBookmarksAdapter({ backendService, sessionAccess });
  const code = createRemoteCodeAdapters({ backendService, sessionAccess, assets, isFilesEnabled, onRightsLost });
  const alerts = createRemoteAlerts({
    notify: (input) => push.notify(input),
    countPending: decisions.countPending,
    countTeamRows: async () => (await teamProxy.inboxItems()).length,
    isWatched: () => eventBus.streamCount() > 0,
    isDesktopActive,
    isVisibleSession: (sessionId) => sessionAccess.isVisible(sessionId),
  });
  // The forwarder publishes through this view so alerts see what phones see.
  const observedBus = Object.freeze({
    publish: (type, payload, options) => {
      eventBus.publish(type, payload, options);
      alerts.observe(type, payload, options?.sessionId);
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
      ...search.handlers,
      ...bookmarks.handlers,
      'sessions.snapshot': bookmarks.withMarks(personal.handlers['sessions.snapshot']),
      ...code.handlers,
      ...turns.handlers,
      ...queue.handlers,
      ...chats.handlers,
      ...chatWork.handlers,
      ...pc.handlers,
      ...app.handlers,
      ...decisions.handlers,
      ...teamProxy.handlers,
      ...teamFull.handlers,
      ...push.handlers,
      ...(fullControl ? fullControl.handlers : {}),
      // The HTTP server ends the session after this answer has been sent.
      'device.sign_out': () => ({ signed_out: true }),
    },
    isAdmitted: () => (isAdmitted() ? null : 'not_reachable'),
    fullControl,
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
    // Only a phone with Full control has a use for a whole file, so only its key opens that door.
    hasFullControl: (actor, context) => fullControl?.stateFor(actor, context) === 'on',
    // Whether THIS phone's subscription is on file, so its Alerts switch shows what Desktop will do (a Remove all deletes it).
    getSessionInfo: (actor) => ({ push_subscribed: hasPushSubscription(actor?.device_id) }),
    ...serverOptions,
  });
  let severed = false;

  function hasPushSubscription(deviceId) {
    try { return deviceStore.listDevices().some((device) => device.device_id === deviceId && device.push === true); } catch { return false; }
  }

  // Phones are told only when the palette or "follow the system" really changed, not on every appearance save.
  function appearanceSaved(next) {
    const before = projectAppearance(appearance);
    const after = projectAppearance(next);
    appearance = next;
    if (after && (before?.palette_id !== after.palette_id || before.follow_system !== after.follow_system)) {
      eventBus.publish('appearance_changed', after);
    }
  }

  function followAppearance() {
    if (dropAppearance) return;
    dropAppearance = onAppearanceChanged(appearanceSaved);
    try { appearance = getAppearance(); } catch { appearance = null; }
  }

  async function listen(options) {
    const bound = await server.listen(options);
    forwarder.start();
    desktopEcho.start();
    teamEvents.start();
    followAppearance();
    return bound;
  }

  // Synchronous: no event is forwarded and no socket survives this call.
  function sever() {
    if (severed) return;
    severed = true;
    // Before the forwarder stops: a chat whose delete still waited is kept.
    chats.dispose();
    app.dispose();
    code.dispose();
    forwarder.stop();
    desktopEcho.stop();
    teamEvents.stop();
    dropAppearance?.();
    alerts.dispose();
    server.sever();
    eventBus.closeAll();
    // The viewer slots phones held are given back to Desktop.
    teamProxy.closeAll();
  }

  async function close() {
    sever();
    await Promise.all([server.close(), code.idle()]);
    eventBus.dispose();
    assets.dispose();
    await teamProxy.idle();
  }

  // The one place that says a phone lost rights: `{ reason, deviceId }`, with deviceId null for every phone. Reasons:
  // 'revoked', 'signed_out', 'replaced', 'full_control_removed', 'forgot_all', 'files_disabled'. What waits for that
  // phone is dropped here; anything else still running for it subscribes with onRightsLost.
  function loseRights(reason, deviceId = null) {
    if (reason === 'files_disabled') assets.dropStaged();
    else if (deviceId === null) assets.clear();
    else assets.dropDevice(deviceId);
    for (const listener of [...rightsListeners]) {
      try { listener({ reason, deviceId }); } catch { /* one listener never keeps the others from hearing it */ }
    }
  }

  function onRightsLost(listener) {
    rightsListeners.add(listener);
    return () => rightsListeners.delete(listener);
  }

  function revokeDevice(deviceId) {
    loseRights('revoked', deviceId);
    eventBus.revokeDevice(deviceId);
    server.severDevice(deviceId);
    teamProxy.closeDevice(deviceId);
  }

  // JB-010/JB-014: only the connections on these origins end. A device left with
  // no stream gives its Team viewer slots back through streamsChanged.
  function dropOrigins(origins) {
    server.severOrigins(origins);
  }

  function dropDeviceOrigin(deviceId, origin, reason = 'signed_out') {
    loseRights(reason, deviceId);
    server.severDeviceOrigin(deviceId, origin);
  }

  function dropAllDevices() {
    loseRights('forgot_all');
    eventBus.closeAll();
    server.dropConnections();
    teamProxy.closeAll();
  }

  // Names no phone and says nothing else, so every phone may hear it. Kept for replay: a phone that was away a moment
  // hears it when it is back.
  function tellFullControlChanged() {
    eventBus.publish('full_control_changed', {}, { ephemeral: false });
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
    loseRights,
    onRightsLost,
    tellFullControlChanged,
    connectedDeviceIds: () => eventBus.connectedDeviceIds(),
    operations: () => router.operations(),
  });
}

module.exports = { createRemoteRuntime };
