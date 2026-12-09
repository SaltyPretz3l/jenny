/* Settings > Remote Control (row 229): every sentence of the page, with the tables that turn the service's code words
 * (phase, error_reason, lan.reason, tailscale.reason, a refused call's reason and detail) into words a person can read.
 * Keys and English defaults are plain literals so the i18n scan finds them. No markup here; the view escapes. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsRemoteStrings = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };

  // ------------------------------------------------------------ page and status

  const heading = () => jt('settings.remote.heading', 'Remote Control');
  const intro = () => jt('settings.remote.intro', 'Only phones you add here can connect. They can chat and answer one-off questions; they cannot change settings, set “always allow” rules or switch a chat to Auto.');
  const statusLabel = () => jt('settings.remote.status.label', 'Remote Control');
  const forceLocal = () => jt('settings.remote.forceLocal', 'Off while Force local is on.');
  const turnOnFirst = () => jt('settings.remote.turnOnFirst', 'Turn on Remote Control first.');
  const notStarted = () => jt('settings.remote.notStarted', 'Remote Control could not start.');
  const starting = () => jt('settings.remote.startingReason', 'Remote Control is still starting.');
  const loading = () => jt('settings.remote.loading', 'Checking Remote Control…');
  const tryAgain = () => jt('settings.remote.status.tryAgain', 'Try again');

  const DISABLED_REASON = {
    flag: () => jt('settings.remote.disabled.flag', 'Remote Control is switched off by JENNY_ENABLE_REMOTE_CONTROL=0.'),
    bridge: () => jt('settings.remote.disabled.bridge', 'Remote Control is not available in this window.'),
  };
  const disabledValue = () => jt('settings.remote.disabled.value', 'Turned off for this install');
  const disabledReason = (kind) => (DISABLED_REASON[kind] || DISABLED_REASON.bridge)();

  const offValue = () => jt('settings.remote.status.off', 'Off');
  const offNote = () => jt('settings.remote.status.offNote', 'Nothing is listening. Your phone cannot reach this PC.');
  const startingValue = () => jt('settings.remote.status.starting', 'Starting…');
  const heldValue = () => jt('settings.remote.status.held', 'Paused by Force local');
  const heldNote = () => jt('settings.remote.status.heldNote', 'Nothing is listening. It starts again when Force local is turned off.');
  const noOriginValue = () => jt('settings.remote.status.noOrigin', 'On, but no phone can reach this PC yet');
  const noOriginNote = () => jt('settings.remote.status.noOriginNote', 'Tailscale is not set up and Wi-Fi is off. Choose one below.');
  const errorValue = () => jt('settings.remote.status.error', 'Could not start');

  // What the service listens on, by the kinds of address it holds (tailscale, lan, custom).
  const RUNNING_ON = {
    tailscale: () => jt('settings.remote.status.runningTailscale', 'Running on Tailscale'),
    lan: () => jt('settings.remote.status.runningLan', 'Running on home Wi-Fi'),
    custom: () => jt('settings.remote.status.runningCustom', 'Running on your own address'),
    'tailscale+lan': () => jt('settings.remote.status.runningTailscaleLan', 'Running on Tailscale and home Wi-Fi'),
    'tailscale+custom': () => jt('settings.remote.status.runningTailscaleCustom', 'Running on Tailscale and your own address'),
    'lan+custom': () => jt('settings.remote.status.runningLanCustom', 'Running on home Wi-Fi and your own address'),
    'tailscale+lan+custom': () => jt('settings.remote.status.runningAll', 'Running on Tailscale, home Wi-Fi and your own address'),
  };
  const runningOn = (key) => (RUNNING_ON[key] || RUNNING_ON.tailscale)();
  const runningNote = (count, max, connected) => jt('settings.remote.status.runningNote', '{count} of {max} phones paired, {connected} connected now', { count, max, connected });

  const ERROR_NOTE = {
    port_in_use: (port) => jt('settings.remote.error.portInUse', 'Another program is using port {port}. Change the port under Advanced, or close that program.', { port }),
    secure_store: () => jt('settings.remote.error.secureStore', 'This PC’s secure store is not available, so phones cannot be remembered.'),
    page_not_built: () => jt('settings.remote.error.pageNotBuilt', 'The phone page is missing from this build.'),
  };
  const errorNote = (reason, port) => (ERROR_NOTE[reason] || notStarted)(port);

  const masterLabel = () => jt('settings.remote.master.label', 'Use Jenny from your phone');
  const masterHelp = () => jt('settings.remote.master.help', 'Use Jenny on this PC from your own phone: read chats, send messages, answer what Jenny is waiting on. Your chats stay on this PC.');

  // ---------------------------------------------------------------------- reach

  const reachHeading = () => jt('settings.remote.reach.heading', 'How your phone reaches this PC');
  const awayLabel = () => jt('settings.remote.reach.awayLabel', 'Away from home');
  const awayHelp = () => jt('settings.remote.reach.awayHelp', 'Works anywhere, over your own private Tailscale network. Encrypted.');
  const setUp = () => jt('settings.remote.reach.setUp', 'Set up');
  const hideDetail = () => jt('settings.remote.reach.hide', 'Hide');
  const TS_STATE = {
    off: () => jt('settings.remote.reach.notCheckedOff', 'Not checked while off'),
    wait: () => jt('settings.remote.reach.notCheckedYet', 'Not checked yet'),
    ready: () => jt('settings.remote.reach.ready', 'Ready'),
    not_installed: () => jt('settings.remote.reach.notFound', 'Tailscale not found'),
    not_running: () => jt('settings.remote.reach.notSignedIn', 'Tailscale is not signed in'),
    funnel_on: () => jt('settings.remote.reach.funnel', 'Open to the internet'),
    probe_failed: () => jt('settings.remote.reach.probeFailed', 'Could not check Tailscale'),
    serve_not_configured: () => jt('settings.remote.reach.needsServe', 'One step left'),
  };
  const tailscaleState = (key) => (TS_STATE[key] || TS_STATE.wait)();
  const TS_DETAIL = {
    not_installed: () => jt('settings.remote.reach.detailNotFound', 'Jenny did not find Tailscale on this PC. Install it from tailscale.com and sign in, then press Check again. Jenny never installs or changes Tailscale for you.'),
    not_running: () => jt('settings.remote.reach.detailNotSignedIn', 'Tailscale is installed but not signed in. Sign in to Tailscale, then press Check again.'),
    funnel_on: () => jt('settings.remote.reach.detailFunnel', 'Tailscale Funnel is on for this address, so Jenny refuses it. Turn Funnel off, then press Check again.'),
    probe_failed: () => jt('settings.remote.reach.detailProbeFailed', 'Jenny could not read Tailscale’s status. Press Check again.'),
    serve_not_configured: () => jt('settings.remote.reach.detailNeedsServe', 'Tailscale is ready, but it does not point at Jenny yet. Run the command below once.'),
  };
  const tailscaleDetail = (key) => (TS_DETAIL[key] || (() => ''))();
  const phoneOpens = () => jt('settings.remote.reach.phoneOpens', 'Your phone opens');
  const runOnce = () => jt('settings.remote.reach.runOnce', 'Run once on this PC, if you have not:');
  const copy = () => jt('settings.remote.copy', 'Copy');
  const copied = () => jt('common.copied', 'Copied');
  const checkAgain = () => jt('settings.remote.reach.checkAgain', 'Check again');
  const customLabel = () => jt('settings.remote.reach.customLabel', 'Or your own private HTTPS address');
  const customPlaceholder = () => jt('settings.remote.reach.customPlaceholder', 'https://jenny.example.home');
  const save = () => jt('settings.remote.save', 'Save');
  const notHttps = () => jt('settings.remote.reach.notHttps', 'That is not an https address.');

  const wifiLabel = () => jt('settings.remote.wifi.label', 'Home Wi-Fi');
  const wifiHelp = () => jt('settings.remote.wifi.help', 'Works only at home, on the same Wi-Fi. No extra app needed.');
  const wifiWarn = () => jt('settings.remote.wifi.warn', 'Not encrypted. Anyone on this Wi-Fi could read what passes between your phone and this PC. Someone on this Wi-Fi who captures the session can prompt Jenny and approve commands on this PC. Use it only on a network you trust. Voice notes and phone alerts need Tailscale.');
  const networkLabel = () => jt('settings.remote.wifi.network', 'Network to use');
  const networkAuto = () => jt('settings.remote.wifi.networkAuto', 'Choose automatically');
  const networkVirtual = (name, address) => jt('settings.remote.wifi.networkVirtual', '{name} · {address} (virtual)', { name, address });
  const networkOption = (name, address) => jt('settings.remote.wifi.networkOption', '{name} · {address}', { name, address });
  const firewall = () => jt('settings.remote.wifi.firewall', 'If the phone cannot connect, Windows Firewall may be blocking it. Allow Jenny on private networks when Windows asks.');
  const LAN_REASON = {
    no_adapter: () => jt('settings.remote.wifi.noAdapter', 'Jenny found no home network on this PC. Connect to your Wi-Fi or router, then choose a network below.'),
    bind_failed: () => jt('settings.remote.wifi.bindFailed', 'Jenny could not use that network, so Wi-Fi is off for now. Choose another network below.'),
  };
  const lanReason = (key) => (LAN_REASON[key] || (() => ''))();

  // --------------------------------------------------------------------- phones

  const phonesHeading = () => jt('settings.remote.phones.heading', 'Your phones');
  const phonesCount = (count, max) => jt('settings.remote.phones.count', '{count} of {max}', { count, max });
  const addLabel = () => jt('settings.remote.phones.addLabel', 'Add a phone');
  const addHelp = () => jt('settings.remote.phones.addHelp', 'Shows a picture to scan. It works once, for three minutes.');
  const addNoOrigin = () => jt('settings.remote.phones.addNoOrigin', 'Choose a way to reach this PC first.');
  const addFull = () => jt('settings.remote.phones.addFull', 'Five phones are paired, which is the most Jenny allows. Remove one to add another.');
  const cancel = () => jt('settings.remote.cancel', 'Cancel');
  const noPhones = () => jt('settings.remote.phones.none', 'No phone is paired yet.');
  const remove = () => jt('settings.remote.phones.remove', 'Remove');
  const removeNamed = (name) => jt('settings.remote.phones.removeNamed', 'Remove {name}', { name });
  const removedHint = () => jt('settings.remote.phones.removed', 'Removed. This phone is signed out now.');
  const removedAllHint = () => jt('settings.remote.phones.removedAll', 'Removed every phone. They are signed out now.');
  const rename = () => jt('settings.remote.phones.rename', 'Rename');
  const renameNamed = (name) => jt('settings.remote.phones.renameNamed', 'Rename {name}', { name });
  const renameField = (name) => jt('settings.remote.phones.renameField', 'Name for {name}', { name });
  const renameFailed = () => jt('settings.remote.phones.renameFailed', 'That name could not be saved.');
  const addAnother = () => jt('settings.remote.phones.another', 'Add another way to connect');
  const addAnotherNamed = (name) => jt('settings.remote.phones.anotherNamed', 'Add another way to connect for {name}', { name });
  const forgetLabel = () => jt('settings.remote.phones.forgetLabel', 'Remove every phone');
  const forgetHelp = () => jt('settings.remote.phones.forgetHelp', 'Signs every phone out at once. Each one has to be added again.');
  const forgetButton = () => jt('settings.remote.phones.forgetButton', 'Remove all');
  const forgetConfirm = () => jt('settings.remote.phones.forgetConfirm', 'Remove every phone? Each one has to be added again.');
  const keepThem = () => jt('settings.remote.phones.keep', 'Keep them');
  const connectedNow = (via) => (via ? jt('settings.remote.phones.connectedVia', 'Connected now · {via}', { via }) : jt('settings.remote.phones.connected', 'Connected now'));
  const lastSeen = (when, via) => (via ? jt('settings.remote.phones.lastSeenVia', 'Last seen {when} · {via}', { when, via }) : jt('settings.remote.phones.lastSeen', 'Last seen {when}', { when }));
  const neverConnected = (via) => (via ? jt('settings.remote.phones.neverVia', 'Never connected · {via}', { via }) : jt('settings.remote.phones.never', 'Never connected'));
  const dayToday = (time) => jt('settings.remote.phones.today', 'today, {time}', { time });
  const dayYesterday = (time) => jt('settings.remote.phones.yesterday', 'yesterday, {time}', { time });
  const VIA = {
    tailscale: () => jt('settings.remote.via.tailscale', 'Tailscale'),
    lan: () => jt('settings.remote.via.lan', 'Home Wi-Fi'),
    custom: () => jt('settings.remote.via.custom', 'Your own address'),
  };
  const via = (kind) => (VIA[kind] || (() => ''))();

  // --------------------------------------------------------------- pairing tray

  const pairStepCamera = () => jt('settings.remote.pair.stepCamera', 'Point your phone’s camera at the picture.');
  const pairStepCode = () => jt('settings.remote.pair.stepCode', 'Or open the address on your phone and type this code:');
  const pairStepCodeOnly = () => jt('settings.remote.pair.stepCodeOnly', 'Open the address on your phone and type this code:');
  const pairCodeLabel = () => jt('settings.remote.pair.codeLabel', 'Pairing code');
  const pairAddressLabel = () => jt('settings.remote.pair.addressLabel', 'Address to open on the phone');
  const pairLeft = (time) => jt('settings.remote.pair.left', 'Works once. {time} left.', { time });
  const pairPictureLabel = () => jt('settings.remote.pair.pictureLabel', 'The pairing address as a QR code');
  const pairWhich = () => jt('settings.remote.pair.which', 'Address for the picture');
  const pairOpening = () => jt('settings.remote.pair.opening', 'Getting a code…');
  const pairEnded = () => jt('settings.remote.pair.ended', 'The window closed. Press Add a phone for a new picture.');
  const pairUsed = () => jt('settings.remote.pair.used', 'A phone was added.');

  // ------------------------------------------------------------ away from the PC

  const awayHeading = () => jt('settings.remote.away.heading', 'When you are away from this PC');
  const trayLabel = () => jt('settings.remote.away.trayLabel', 'Keep Jenny running when I close the window');
  const trayHelp = () => jt('settings.remote.away.trayHelp', 'Closing the window hides Jenny beside the clock, so your phone still works. Quit from that icon stops Jenny.');
  const trayUnavailable = () => jt('settings.remote.away.trayUnavailable', 'Not available on this system.');
  const alertsLabel = () => jt('settings.remote.away.alertsLabel', 'Alerts on your phone');
  const alertsHelp = () => jt('settings.remote.away.alertsHelp', 'A short alert when Jenny is waiting on you or a reply is done. It carries no message text, but it passes through your phone browser’s push service (Apple, Google or Mozilla).');
  const alertsNeedTailscale = () => jt('settings.remote.away.alertsNeedTailscale', 'Needs Tailscale. Phones on home Wi-Fi only cannot get alerts.');
  const alertsEach = () => jt('settings.remote.away.alertsEach', 'Each phone turns alerts on for itself, on its Settings page.');
  const testAlert = () => jt('settings.remote.away.testAlert', 'Send a test alert');
  const testSent = (count, webhook) => {
    const phones = count > 0 ? jtn('settings.remote.away.testPhones', count, {}, 'Test alert sent to {count} phone.', 'Test alert sent to {count} phones.') : '';
    const service = webhook ? jt('settings.remote.away.testService', 'Your own service answered.') : '';
    return phones && service ? phones + ' ' + service : phones || service
      || jt('settings.remote.away.testNone', 'No alert was sent. Check that a phone has turned alerts on, or that your own service address is right.');
  };
  const hookSummary = () => jt('settings.remote.hook.summary', 'Send alerts to your own service instead');
  const hookOn = () => jt('settings.remote.hook.on', 'Send alerts to this address');
  const hookAddress = () => jt('settings.remote.hook.address', 'Address');
  const hookAddressPlaceholder = () => jt('settings.remote.hook.addressPlaceholder', 'https://ntfy.example.home/jenny');
  const hookToken = () => jt('settings.remote.hook.token', 'Token');
  const hookTokenSaved = () => jt('settings.remote.hook.tokenSaved', 'Saved. Type to replace.');
  const hookTokenOptional = () => jt('settings.remote.hook.tokenOptional', 'Optional');
  const hookRemoveToken = () => jt('settings.remote.hook.removeToken', 'Remove token');
  const hookNote = () => jt('settings.remote.hook.note', 'The token is kept in this PC’s secure store and is never shown again.');
  const hookSaved = () => jt('settings.remote.hook.saved', 'Saved.');
  const hookTokenRemoved = () => jt('settings.remote.hook.tokenRemoved', 'The token was removed.');

  // ------------------------------------------------------------------ advanced

  const advancedSummary = () => jt('settings.remote.advanced.summary', 'Advanced');
  const portLabel = () => jt('settings.remote.advanced.portLabel', 'Port');
  const portHelp = () => jt('settings.remote.advanced.portHelp', 'Change this only if another program uses the port.');
  const portRange = (min, max) => jt('settings.remote.advanced.portRange', 'Use a port between {min} and {max}.', { min, max });
  const portSaved = () => jt('settings.remote.advanced.portSaved', 'Saved.');

  // -------------------------------------------------------------- failed calls

  const FAILED = () => jt('settings.remote.failed', 'That did not work. Try again.');
  const BY_DETAIL = {
    bad_bind: () => jt('settings.remote.failed.badBind', 'That network is not available on this PC.'),
    bad_webhook_url: () => jt('settings.remote.failed.badWebhookUrl', 'That address cannot be used. Use an https address. http works only for a private network or Tailscale address.'),
    bad_webhook_token: () => jt('settings.remote.failed.badWebhookToken', 'That token cannot be saved. It can use letters, numbers and symbols, up to 256 characters, with no spaces.'),
    remote_off: () => turnOnFirst(),
    secure_store: () => ERROR_NOTE.secure_store(),
    page_not_built: () => ERROR_NOTE.page_not_built(),
    device_gone: () => jt('settings.remote.failed.deviceGone', 'That phone was already removed.'),
  };
  const BY_REASON = {
    disabled: () => DISABLED_REASON.flag(),
    not_found: () => jt('settings.remote.failed.notFound', 'That phone was already removed.'),
    force_local: () => forceLocal(),
    device_limit: () => addFull(),
    pairing_closed: () => jt('settings.remote.failed.pairingClosed', 'The pairing window closed. Press Add a phone for a new one.'),
    rate_limited: () => jt('settings.remote.failed.rateLimited', 'Too many tries. Wait a moment, then try again.'),
    not_reachable: () => jt('settings.remote.failed.notReachable', 'Remote Control is not answering. Try again in a moment.'),
  };
  // `answer`: what a bridge call came back with. `context.origin`: the call was about an address, so a refused address reads as such.
  // `context.rename`: a refused rename is one fixed sentence, whatever the reason.
  function failure(answer, context = {}) {
    if (context.rename) return renameFailed();
    const detail = answer && typeof answer.detail === 'string' ? answer.detail : '';
    const reason = answer && typeof answer.reason === 'string' ? answer.reason : '';
    if (detail === 'bad_origin') return context.origin === 'custom' ? notHttps() : jt('settings.remote.failed.badOrigin', 'That address is not available any more. Press Check again.');
    return (BY_DETAIL[detail] || BY_REASON[reason] || FAILED)();
  }

  return {
    heading, intro, loading, statusLabel, forceLocal, turnOnFirst, notStarted, starting, tryAgain, disabledValue, disabledReason,
    offValue, offNote, startingValue, heldValue, heldNote, noOriginValue, noOriginNote, errorValue, runningOn, runningNote, errorNote,
    masterLabel, masterHelp,
    reachHeading, awayLabel, awayHelp, setUp, hideDetail, tailscaleState, tailscaleDetail, phoneOpens, runOnce, copy, copied, checkAgain,
    customLabel, customPlaceholder, save, notHttps,
    wifiLabel, wifiHelp, wifiWarn, networkLabel, networkAuto, networkVirtual, networkOption, firewall, lanReason,
    phonesHeading, phonesCount, addLabel, addHelp, addNoOrigin, addFull, cancel, noPhones, remove, removeNamed, removedHint, removedAllHint,
    rename, renameNamed, renameField, renameFailed, advancedSummary, portLabel, portHelp, portRange, portSaved,
    addAnother, addAnotherNamed, forgetLabel, forgetHelp, forgetButton, forgetConfirm, keepThem, connectedNow, lastSeen, neverConnected,
    dayToday, dayYesterday, via,
    pairStepCamera, pairStepCode, pairStepCodeOnly, pairCodeLabel, pairAddressLabel, pairLeft, pairPictureLabel, pairWhich, pairOpening, pairEnded, pairUsed,
    awayHeading, trayLabel, trayHelp, trayUnavailable, alertsLabel, alertsHelp, alertsNeedTailscale, alertsEach, testAlert, testSent,
    hookSummary, hookOn, hookAddress, hookAddressPlaceholder, hookToken, hookTokenSaved, hookTokenOptional, hookRemoveToken, hookNote, hookSaved, hookTokenRemoved,
    failure,
  };
});
