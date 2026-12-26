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
  const intro = () => jt('settings.remote.intro', 'Only phones you add here can connect. They can chat and answer one-off questions. A phone with Full control can also change settings, set “always allow” rules and switch a chat to Auto.');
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
  const onlyJenny = () => jt('settings.remote.reach.onlyJenny', 'Use this address only for Jenny: other apps on the same address receive the phone’s sign-in too. They cannot use Full control with it.');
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
    lan_interface_changed: () => jt('settings.remote.wifi.interfaceChanged', 'This PC is now on a different network from the one you chose, so Wi-Fi is off for now. To use this network, choose it below, or turn Home Wi-Fi off and on again.'),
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

  // --------------------------------------------------------------- Full control

  const fullLabel = () => jt('settings.remote.full.label', 'Full control');
  const fullHelpOff = () => jt('settings.remote.full.helpOff', 'Lets this phone do what you can do here: rules, Full Auto, Computer Use, files and the terminal.');
  const fullHelpOn = () => jt('settings.remote.full.helpOn', 'Risky actions ask the phone for Face ID, a fingerprint or its PIN, then stay open for 1 hour.');
  const fullNeedsHttps = () => jt('settings.remote.full.needsHttps', 'Needs Tailscale or your own HTTPS address. Home Wi-Fi is not encrypted.');
  const fullOtherFirst = () => jt('settings.remote.full.otherFirst', 'Finish the other phone first.');
  const fullOpenOn = (name) => jt('settings.remote.full.openOn', 'Open Jenny on {name}.', { name });
  const fullWaiting = (time) => jt('settings.remote.full.waiting', 'It asks you to turn on Full control there. {time} left.', { time });
  const fullClosed = () => jt('settings.remote.full.closed', 'The set-up closed. Turn the switch on again to start over.');
  const fullAsk = (name) => jt('settings.remote.full.ask', 'Does {name} show this code?', { name });
  const fullWrongCode = () => jt('settings.remote.full.wrongCode', 'If it shows another code, or none, press Cancel and remove the phone: someone else answered.');
  const fullYes = () => jt('settings.remote.full.yes', 'Yes, turn it on');
  const fullOn = (name) => jt('settings.remote.full.on', 'Full control is on for {name}.', { name });
  const fullLogSummary = () => jt('settings.remote.full.logSummary', 'What phones did with Full control');
  const fullLogNone = () => jt('settings.remote.full.logNone', 'Nothing yet.');
  const fullLogLine = (name, what) => jt('settings.remote.full.logLine', '{name} {what}', { name, what });
  const FULL_DID = {
    full_control_on: () => jt('settings.remote.full.did.on', 'got Full control'),
    full_control_off: () => jt('settings.remote.full.did.off', 'lost Full control'),
    check_passed: () => jt('settings.remote.full.did.passed', 'passed the check'),
    check_failed: () => jt('settings.remote.full.did.failed', 'failed the check'),
    always_allow: () => jt('settings.remote.full.did.always', 'pressed Always allow'),
    run_mode_auto: () => jt('settings.remote.full.did.auto', 'switched a chat to Auto'),
    full_auto_arm: () => jt('settings.remote.full.did.fullAuto', 'turned on Full Auto'),
    pc_tools: () => jt('settings.remote.full.did.pcTools', 'used the browser or the mouse and keyboard'),
    chat_settings: () => jt('settings.remote.full.did.chatSettings', 'changed how Jenny works in a chat'),
    full_tool: () => jt('settings.remote.full.did.fullTool', 'allowed a tool that changes Jenny or your PC'),
    approval_text: () => jt('settings.remote.full.did.readCard', 'opened a long request'),
    parked_text: () => jt('settings.remote.full.did.readCard', 'opened a long request'),
    pc_picture: () => jt('settings.remote.full.did.picture', 'looked at what Jenny was using'),
    chats_rename: () => jt('settings.remote.full.did.chatRename', 'renamed a chat'),
    chats_pin: () => jt('settings.remote.full.did.chatPin', 'pinned or unpinned a chat'),
    chats_archive: () => jt('settings.remote.full.did.chatArchive', 'archived a chat or brought one back'),
    chats_move: () => jt('settings.remote.full.did.chatMove', 'moved a chat to a project'),
    chats_branch: () => jt('settings.remote.full.did.chatBranch', 'branched a chat'),
    chats_export: () => jt('settings.remote.full.did.chatExport', 'saved a copy of a chat'),
    chats_delete: () => jt('settings.remote.full.did.chatDelete', 'deleted a chat'),
    chats_delete_undo: () => jt('settings.remote.full.did.chatRestore', 'brought back a deleted chat'),
    chat_edit: () => jt('settings.remote.full.did.chatEdit', 'edited a message'),
    chat_regenerate: () => jt('settings.remote.full.did.chatAgain', 'asked for a reply again'),
    chat_compact: () => jt('settings.remote.full.did.chatCompact', 'shortened what Jenny keeps of a chat'),
    chat_helper_stop: () => jt('settings.remote.full.did.workStop', 'stopped something a chat was running'),
    chat_job_stop: () => jt('settings.remote.full.did.workStop', 'stopped something a chat was running'),
    projects_create: () => jt('settings.remote.full.did.projectNew', 'made a project'),
    projects_create_folder: () => jt('settings.remote.full.did.projectFolder', 'gave a project a folder'),
    projects_set_folder: () => jt('settings.remote.full.did.projectFolder', 'gave a project a folder'),
    projects_rename: () => jt('settings.remote.full.did.projectRename', 'renamed a project'),
    projects_delete: () => jt('settings.remote.full.did.projectDelete', 'deleted a project'),
    schedules_create: () => jt('settings.remote.full.did.scheduleNew', 'made a schedule'),
    schedules_update: () => jt('settings.remote.full.did.scheduleChange', 'changed a schedule'),
    schedules_delete: () => jt('settings.remote.full.did.scheduleDelete', 'deleted a schedule'),
    schedules_run_held: () => jt('settings.remote.full.did.scheduleRun', 'ran a waiting check'),
    schedules_skip_held: () => jt('settings.remote.full.did.scheduleSkip', 'skipped a waiting check'),
    settings_change: () => jt('settings.remote.full.did.setting', "changed one of Jenny's settings"),
    settings_looser: () => jt('settings.remote.full.did.settingLooser', 'let Jenny save memories without asking'),
    models_load: () => jt('settings.remote.full.did.modelLoad', 'loaded a model'),
    models_unload: () => jt('settings.remote.full.did.modelUnload', 'unloaded the model'),
    models_set_default: () => jt('settings.remote.full.did.modelDefault', 'changed the default model'),
    models_restart_engine: () => jt('settings.remote.full.did.engineRestart', "restarted Jenny's engine"),
    models_download: () => jt('settings.remote.full.did.modelDownload', 'downloaded a model'),
    models_hf_download: () => jt('settings.remote.full.did.modelDownload', 'downloaded a model'),
    models_download_cancel: () => jt('settings.remote.full.did.modelCancel', 'stopped a download'),
    models_hf_cancel: () => jt('settings.remote.full.did.modelCancel', 'stopped a download'),
    connections_set_enabled: () => jt('settings.remote.full.did.connectionSwitch', 'turned a connection on or off'),
    connections_test: () => jt('settings.remote.full.did.connectionTest', 'tested a connection'),
    connections_approve: () => jt('settings.remote.full.did.connectionApprove', "approved a connection's tools"),
    connections_add: () => jt('settings.remote.full.did.connectionAdd', 'added a connection'),
    connections_remove: () => jt('settings.remote.full.did.connectionRemove', 'removed a connection'),
    files_project: () => jt('settings.remote.full.did.readFiles', 'looked at project files'),
    files_save: () => jt('settings.remote.full.did.fileSave', 'changed a file'),
    files_create: () => jt('settings.remote.full.did.fileCreate', 'made a file or folder'),
    files_move: () => jt('settings.remote.full.did.fileMove', 'renamed or moved a file'),
    files_trash: () => jt('settings.remote.full.did.fileTrash', 'deleted a file'),
    files_put: () => jt('settings.remote.full.did.filePut', 'sent a file to this PC'),
    edits_undo: () => jt('settings.remote.full.did.editsUndo', 'undid an edit of Jenny’s'),
    git_stage: () => jt('settings.remote.full.did.gitStage', 'changed what is staged'),
    git_unstage: () => jt('settings.remote.full.did.gitStage', 'changed what is staged'),
    git_discard: () => jt('settings.remote.full.did.gitDiscard', 'discarded changes'),
    git_commit: () => jt('settings.remote.full.did.gitCommit', 'made a commit'),
    git_fetch: () => jt('settings.remote.full.did.gitFetch', 'checked for new commits'),
    git_pull: () => jt('settings.remote.full.did.gitPull', 'pulled new commits'),
    git_push: () => jt('settings.remote.full.did.gitPush', 'pushed commits'),
    git_switch: () => jt('settings.remote.full.did.gitSwitch', 'switched branches'),
    git_stop: () => jt('settings.remote.full.did.gitStop', 'stopped a Git step'),
    terminal_open: () => jt('settings.remote.full.did.terminal', 'opened a terminal'),
    terminal_close: () => jt('settings.remote.full.did.terminalClose', 'closed a terminal'),
    folders_list: () => jt('settings.remote.full.did.readFolders', 'looked at folder names'),
    projects_list: () => jt('settings.remote.full.did.readSetup', 'looked at how Jenny is set up'),
    schedules_list: () => jt('settings.remote.full.did.readSetup', 'looked at how Jenny is set up'),
    settings_list: () => jt('settings.remote.full.did.readSetup', 'looked at how Jenny is set up'),
    models_status: () => jt('settings.remote.full.did.readSetup', 'looked at how Jenny is set up'),
    models_hf_versions: () => jt('settings.remote.full.did.readSetup', 'looked at how Jenny is set up'),
    connections_list: () => jt('settings.remote.full.did.readSetup', 'looked at how Jenny is set up'),
    rules_list: () => jt('settings.remote.full.did.readSetup', 'looked at how Jenny is set up'),
    files_search: () => jt('settings.remote.full.did.readFiles', 'looked at project files'),
    files_open: () => jt('settings.remote.full.did.readFiles', 'looked at project files'),
    files_get: () => jt('settings.remote.full.did.readFiles', 'looked at project files'),
    artifacts_list: () => jt('settings.remote.full.did.readMade', 'looked at what Jenny made'),
    artifacts_open: () => jt('settings.remote.full.did.readMade', 'looked at what Jenny made'),
    git_status: () => jt('settings.remote.full.did.readGit', 'looked at Git changes'),
    git_diff: () => jt('settings.remote.full.did.readGit', 'looked at Git changes'),
    git_log: () => jt('settings.remote.full.did.readGit', 'looked at Git changes'),
    git_commit_view: () => jt('settings.remote.full.did.readGit', 'looked at Git changes'),
    git_branches: () => jt('settings.remote.full.did.readGit', 'looked at Git changes'),
    edits_list: () => jt('settings.remote.full.did.readEdits', 'looked at Jenny’s edits'),
    edits_preview: () => jt('settings.remote.full.did.readEdits', 'looked at Jenny’s edits'),
    terminal_read: () => jt('settings.remote.full.did.terminalUse', 'used the terminal'),
    terminal_write: () => jt('settings.remote.full.did.terminalUse', 'used the terminal'),
    terminal_resize: () => jt('settings.remote.full.did.terminalUse', 'used the terminal'),
    chats_archived: () => jt('settings.remote.full.did.readArchived', 'looked at archived chats'),
    chat_work: () => jt('settings.remote.full.did.readWork', 'looked at what a chat is running'),
    rules_remove: () => jt('settings.remote.full.did.ruleRemove', 'removed a saved permission'),
    memory_update: () => jt('settings.remote.full.did.memoryChange', 'changed a memory'),
    memory_forget: () => jt('settings.remote.full.did.memoryForget', 'made Jenny forget something'),
    memory_undo: () => jt('settings.remote.full.did.memoryChange', 'changed a memory'),
    memory_decide: () => jt('settings.remote.full.did.memoryDecide', 'decided on a memory Jenny proposed'),
    home_loop_add: () => jt('settings.remote.full.did.homeChange', 'changed Home'),
    home_loop_edit: () => jt('settings.remote.full.did.homeChange', 'changed Home'),
    home_loop_move: () => jt('settings.remote.full.did.homeChange', 'changed Home'),
    home_loop_delete: () => jt('settings.remote.full.did.homeChange', 'changed Home'),
    home_note_save: () => jt('settings.remote.full.did.homeChange', 'changed Home'),
    calendar_create: () => jt('settings.remote.full.did.calendarChange', 'changed the calendar'),
    calendar_update: () => jt('settings.remote.full.did.calendarChange', 'changed the calendar'),
    calendar_delete: () => jt('settings.remote.full.did.calendarChange', 'changed the calendar'),
    boards_create: () => jt('settings.remote.full.did.boardChange', 'changed a board'),
    boards_rename: () => jt('settings.remote.full.did.boardChange', 'changed a board'),
    boards_delete: () => jt('settings.remote.full.did.boardDelete', 'deleted a board'),
    boards_restore: () => jt('settings.remote.full.did.boardChange', 'changed a board'),
    boards_change: () => jt('settings.remote.full.did.boardChange', 'changed a board'),
    boards_undo: () => jt('settings.remote.full.did.boardChange', 'changed a board'),
    boards_decide: () => jt('settings.remote.full.did.boardChange', 'changed a board'),
    team_member_admit: () => jt('settings.remote.full.did.teamAdmit', 'let someone into a team'),
    team_member_set_role: () => jt('settings.remote.full.did.teamRole', 'changed what someone may do in a team'),
    team_member_remove: () => jt('settings.remote.full.did.teamRemove', 'removed someone from a team'),
    team_invite_cancel: () => jt('settings.remote.full.did.teamInvite', 'cancelled an invite'),
    team_project_create: () => jt('settings.remote.full.did.teamProject', 'changed a team project'),
    team_project_rename: () => jt('settings.remote.full.did.teamProject', 'changed a team project'),
    team_project_delete: () => jt('settings.remote.full.did.teamProjectDelete', 'deleted a team project'),
    team_project_member_set: () => jt('settings.remote.full.did.teamRole', 'changed what someone may do in a team'),
    team_project_conversation_create: () => jt('settings.remote.full.did.teamChat', 'changed a team chat'),
    team_project_conversation_rename: () => jt('settings.remote.full.did.teamChat', 'changed a team chat'),
    team_project_conversation_delete: () => jt('settings.remote.full.did.teamChatDelete', 'deleted a team chat'),
    team_project_message_react: () => jt('settings.remote.full.did.teamReact', 'reacted to a team message'),
    team_project_rules_add: () => jt('settings.remote.full.did.teamRule', 'changed what Jenny may do in a team project'),
    team_project_rules_remove: () => jt('settings.remote.full.did.teamRule', 'changed what Jenny may do in a team project'),
    team_project_rules_answer: () => jt('settings.remote.full.did.teamRule', 'changed what Jenny may do in a team project'),
    team_ticket_create: () => jt('settings.remote.full.did.teamTicket', 'changed a team ticket'),
    team_ticket_update: () => jt('settings.remote.full.did.teamTicket', 'changed a team ticket'),
    team_ticket_comment: () => jt('settings.remote.full.did.teamTicket', 'changed a team ticket'),
    team_ticket_follow: () => jt('settings.remote.full.did.teamTicket', 'changed a team ticket'),
    team_ticket_decide: () => jt('settings.remote.full.did.teamTicket', 'changed a team ticket'),
    team_ticket_restore: () => jt('settings.remote.full.did.teamTicket', 'changed a team ticket'),
    team_ticket_delete: () => jt('settings.remote.full.did.teamTicketDelete', 'deleted a team ticket'),
    team_board_create: () => jt('settings.remote.full.did.teamBoard', 'changed a team board'),
    team_board_rename: () => jt('settings.remote.full.did.teamBoard', 'changed a team board'),
    team_board_restore: () => jt('settings.remote.full.did.teamBoard', 'changed a team board'),
    team_board_change: () => jt('settings.remote.full.did.teamBoard', 'changed a team board'),
    team_board_decide: () => jt('settings.remote.full.did.teamBoard', 'changed a team board'),
    team_board_delete: () => jt('settings.remote.full.did.teamBoardDelete', 'deleted a team board'),
    team_channel_send_files: () => jt('settings.remote.full.did.teamFiles', 'sent files to a team'),
    memory_list: () => jt('settings.remote.full.did.readMemory', 'looked at what Jenny remembers'),
    usage_stats: () => jt('settings.remote.full.did.readUsage', 'looked at usage'),
    home_get: () => jt('settings.remote.full.did.readHome', 'looked at Home'),
    calendar_list: () => jt('settings.remote.full.did.readHome', 'looked at Home'),
    boards_list: () => jt('settings.remote.full.did.readBoards', 'looked at boards'),
    boards_get: () => jt('settings.remote.full.did.readBoards', 'looked at boards'),
    boards_picture: () => jt('settings.remote.full.did.readBoards', 'looked at boards'),
    team_members_list: () => jt('settings.remote.full.did.readTeam', 'looked at how a team is set up'),
    team_project_members: () => jt('settings.remote.full.did.readTeam', 'looked at how a team is set up'),
    team_project_rules_list: () => jt('settings.remote.full.did.readTeam', 'looked at how a team is set up'),
    team_tickets_mine: () => jt('settings.remote.full.did.readTickets', 'looked at team tickets'),
    team_tickets_list: () => jt('settings.remote.full.did.readTickets', 'looked at team tickets'),
    team_ticket_get: () => jt('settings.remote.full.did.readTickets', 'looked at team tickets'),
    team_boards_list: () => jt('settings.remote.full.did.readTeamBoards', 'looked at team boards'),
    team_board_get: () => jt('settings.remote.full.did.readTeamBoards', 'looked at team boards'),
    team_board_picture: () => jt('settings.remote.full.did.readTeamBoards', 'looked at team boards'),
    team_channel_file: () => jt('settings.remote.full.did.readTeamFile', 'opened a file in a team'),
  };
  // Any other action is a command's own name.
  const fullDid = (action) => (Object.hasOwn(FULL_DID, action) ? FULL_DID[action]()
    : jt('settings.remote.full.did.used', 'used {action}', { action: action.replace(/_/g, ' ') }));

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
  const awakeLabel = () => jt('settings.remote.away.awakeLabel', 'Keep this PC awake');
  const awakeHelp = () => jt('settings.remote.away.awakeHelp', 'A sleeping PC cannot be reached. The screen may still turn off, and closing a laptop lid may still put it to sleep.');
  const awakeNever = () => jt('settings.remote.away.awakeNever', 'Never');
  const awakePluggedIn = () => jt('settings.remote.away.awakePluggedIn', 'While plugged in');
  const awakeAlways = () => jt('settings.remote.away.awakeAlways', 'Always');
  const trayLabel = () => jt('settings.remote.away.trayLabel', 'Keep Jenny running when I close the window');
  const trayHelp = () => jt('settings.remote.away.trayHelp', 'Closing the window hides Jenny beside the clock, so your phone still works. Quit from that icon stops Jenny.');
  const trayUnavailable = () => jt('settings.remote.away.trayUnavailable', 'Not available on this system.');
  const filesLabel = () => jt('settings.remote.away.filesLabel', 'Phones can open project files');
  const filesHelp = () => jt('settings.remote.away.filesHelp', 'Paired phones can read files in a chat’s project. A phone with Full control can also change them, use Git and open a terminal. Private files such as passwords and keys stay closed in the file list.');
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
  const hookAddressSaved = (display) => jt('settings.remote.hook.addressSaved', 'Saved: {address}. Type to replace.', { address: display });
  const hookRemoveAddress = () => jt('settings.remote.hook.removeAddress', 'Remove address');
  const hookAddressRemoved = () => jt('settings.remote.hook.addressRemoved', 'The address was removed.');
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
  const portHelp = () => jt('settings.remote.advanced.portHelp', 'Change this only if another program uses the port. Phones on home Wi-Fi then have to be added again, and Tailscale has to be pointed at the new port: run the command under Away from home once more.');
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
    full_code_changed: () => jt('settings.remote.failed.codeChanged', 'The code changed. Compare it again.'),
    full_not_open: () => fullClosed(),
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
    customLabel, customPlaceholder, save, notHttps, onlyJenny,
    wifiLabel, wifiHelp, wifiWarn, networkLabel, networkAuto, networkVirtual, networkOption, firewall, lanReason,
    phonesHeading, phonesCount, addLabel, addHelp, addNoOrigin, addFull, cancel, noPhones, remove, removeNamed, removedHint, removedAllHint,
    rename, renameNamed, renameField, renameFailed, advancedSummary, portLabel, portHelp, portRange, portSaved,
    addAnother, addAnotherNamed, forgetLabel, forgetHelp, forgetButton, forgetConfirm, keepThem, connectedNow, lastSeen, neverConnected,
    dayToday, dayYesterday, via,
    fullLabel, fullHelpOff, fullHelpOn, fullNeedsHttps, fullOtherFirst, fullOpenOn, fullWaiting, fullClosed, fullAsk, fullWrongCode, fullYes, fullOn,
    fullLogSummary, fullLogNone, fullLogLine, fullDid, awakeLabel, awakeHelp, awakeNever, awakePluggedIn, awakeAlways,
    pairStepCamera, pairStepCode, pairStepCodeOnly, pairCodeLabel, pairAddressLabel, pairLeft, pairPictureLabel, pairWhich, pairOpening, pairEnded, pairUsed,
    awayHeading, trayLabel, trayHelp, trayUnavailable, filesLabel, filesHelp, alertsLabel, alertsHelp, alertsNeedTailscale, alertsEach, testAlert, testSent,
    hookSummary, hookOn, hookAddress, hookAddressPlaceholder, hookAddressSaved, hookRemoveAddress, hookAddressRemoved, hookToken, hookTokenSaved, hookTokenOptional, hookRemoveToken, hookNote, hookSaved, hookTokenRemoved,
    failure,
  };
});
