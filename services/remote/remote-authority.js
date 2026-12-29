'use strict';

// Who may use which Remote Control command (row 277). Every command of the closed table (remote-contracts.js) has
// exactly one row here; a command without one is refused when this file loads, so a new command cannot be offered
// to every phone by forgetting it.
//
// - `standard`: any paired phone, as since row 229.
// - `full`: only a phone the owner gave Full control on the PC, only on the encrypted address its passkey was made
//   for, and only with the key that phone got at set-up. A session cookie alone is never enough.
// - `check`: also a passkey check on that phone within the last hour.
//
// Pure decisions: the device's state is asked through `access` (remote-full-control.js). The refusals below are the
// stable words a phone turns into "turn it on at your PC", "needs Tailscale" or its own passkey sheet.
const { remoteError } = require('./remote-errors');
const { OPERATION_SCHEMAS } = require('./remote-contracts');

const STANDARD = Object.freeze({ level: 'standard', check: false });
const FULL = Object.freeze({ level: 'full', check: false });
// Changes nothing, so one that repeats is one line of the log for an hour.
const FULL_READ = Object.freeze({ level: 'full', check: false, read: true });
const FULL_CHECKED = Object.freeze({ level: 'full', check: true });
// What goes on many times inside something that was opened with a line of its own.
const FULL_CHECKED_QUIET = Object.freeze({ level: 'full', check: true, read: true });

const STANDARD_OPERATIONS = Object.freeze([
  'remote.bootstrap', 'inbox.list',
  'sessions.list', 'sessions.create', 'sessions.snapshot', 'sessions.preferences', 'chats.search', 'chats.bookmarks',
  'files.list', 'files.find', 'files.read', 'files.changes', 'files.change',
  'chat.send', 'chat.steer', 'chat.stop', 'chat.pause', 'chat.resume',
  // A message that waits for its turn is a message sent, no more.
  'chat.queue_add', 'chat.queue_edit', 'chat.queue_remove',
  // Ending Full Auto only takes power away, like Stop.
  'full_auto.disarm',
  'approval.resolve', 'parked.resolve', 'questions.answer', 'questions.decline', 'plan.decide',
  'device.sign_out', 'push.vapid_key', 'push.subscribe', 'push.unsubscribe',
  // Asking for the state, and answering the set-up the owner opened on the PC: a phone needs them before it has Full control.
  'full.status', 'full.enroll_options', 'full.enroll',
  // The conversation subset of a joined team; the host's own roles decide the rest.
  'team.list', 'team.channels.list', 'team.channel.messages', 'team.channel.post', 'team.channel.react',
  'team.dm.open', 'team.projects.list', 'team.project.conversations', 'team.project.conversation.snapshot',
  'team.project.conversation.close', 'team.project.message.post', 'team.project.ask_jenny',
  'team.project.queue.remove', 'team.project.thread.read', 'team.project.thread.post',
  'team.project.approval.resolve',
]);
const FULL_OPERATIONS = Object.freeze([
  'full.check_options', 'full.check',
  'chats.rename', 'chats.pin', 'chats.archive', 'chats.move', 'chats.branch', 'chats.export', 'chats.delete_undo', 'chats.bookmark',
  'chat.edit', 'chat.regenerate', 'chat.compact', 'chat.helper_stop', 'chat.job_stop',
  'projects.create', 'projects.rename',
  'schedules.create', 'schedules.update', 'schedules.delete', 'schedules.run_held', 'schedules.skip_held',
  'settings.change',
  'models.load', 'models.unload', 'models.set_default', 'models.restart_engine',
  'models.download', 'models.download_cancel', 'models.hf_download', 'models.hf_cancel',
  'connections.set_enabled',
  'git.unstage', 'git.stop',
  'terminal.close',
  'memory.update', 'memory.forget', 'memory.undo', 'memory.decide',
  'home.loop_add', 'home.loop_edit', 'home.loop_move', 'home.loop_delete', 'home.note_save',
  'calendar.create', 'calendar.update', 'calendar.delete',
  'boards.create', 'boards.rename', 'boards.delete', 'boards.restore', 'boards.change', 'boards.undo', 'boards.decide',
  'team.invite.cancel',
  'team.project.create', 'team.project.rename', 'team.project.message.react',
  'team.project.conversation.create', 'team.project.conversation.rename', 'team.project.rules.remove',
  'team.ticket.create', 'team.ticket.update', 'team.ticket.comment', 'team.ticket.follow', 'team.ticket.delete', 'team.ticket.restore', 'team.ticket.decide',
  'team.board.create', 'team.board.rename', 'team.board.delete', 'team.board.restore', 'team.board.change', 'team.board.decide',
  'team.channel.send_files',
]);
const READ_OPERATIONS = Object.freeze([
  'approval.text', 'parked.text', 'pc.picture', 'chats.archived', 'chat.work',
  'folders.list', 'projects.list', 'schedules.list', 'settings.list', 'models.status', 'models.hf_versions', 'connections.list', 'rules.list',
  'files.search', 'files.open', 'files.get', 'artifacts.list', 'artifacts.open',
  'git.status', 'git.diff', 'git.log', 'git.commit_view', 'git.branches', 'edits.list', 'edits.preview',
  'memory.list', 'usage.stats', 'home.get', 'calendar.list', 'boards.list', 'boards.get', 'boards.picture',
  'team.members.list', 'team.project.members', 'team.project.rules.list', 'team.tickets.mine', 'team.tickets.list', 'team.ticket.get',
  'team.boards.list', 'team.board.get', 'team.board.picture', 'team.channel.file',
]);
const CHECKED_OPERATIONS = Object.freeze([
  'full_auto.arm', 'chats.delete',
  'projects.set_folder', 'projects.delete',
  // A test may start a program on the PC; approving one lets Jenny use its tools.
  'connections.test', 'connections.approve', 'connections.add', 'connections.remove',
  'rules.remove',
  'files.save', 'files.create', 'files.move', 'files.trash', 'files.put', 'edits.undo',
  // Commit runs repo hooks (JB-514); fetch runs hooks, helpers and sshCommand; stage runs clean filters (JB-729).
  'git.commit', 'git.fetch', 'git.stage',
  // Each may change files of the project; the last sends work away.
  'git.discard', 'git.switch', 'git.pull', 'git.push',
  'terminal.open',
  // Who is in the team and what they may do, and what is gone for everyone.
  'team.member.admit', 'team.member.set_role', 'team.member.remove', 'team.project.member_set',
  'team.project.delete', 'team.project.conversation.delete', 'team.project.rules.add', 'team.project.rules.answer',
]);
const QUIET_CHECKED_OPERATIONS = Object.freeze(['terminal.read', 'terminal.write', 'terminal.resize']);

function buildRequirements(operations) {
  const table = new Map();
  for (const operation of operations) {
    const rows = [
      STANDARD_OPERATIONS.includes(operation) ? STANDARD : null,
      FULL_OPERATIONS.includes(operation) ? FULL : null,
      READ_OPERATIONS.includes(operation) ? FULL_READ : null,
      CHECKED_OPERATIONS.includes(operation) ? FULL_CHECKED : null,
      QUIET_CHECKED_OPERATIONS.includes(operation) ? FULL_CHECKED_QUIET : null,
    ].filter(Boolean);
    if (rows.length !== 1) throw new Error(`remote operation needs exactly one authority row: ${operation}`);
    table.set(operation, rows[0]);
  }
  return table;
}

const REQUIREMENTS = buildRequirements(Object.keys(OPERATION_SCHEMAS));

// What one command needs. An unknown command has already been refused by the policy; here it needs everything.
function requirementFor(operation) {
  return REQUIREMENTS.get(operation) || FULL_CHECKED;
}

// A standard command that asks for more with some words in it. `off` is what a phone without Full control hears, the
// same refusal it got before Full control existed.
const RAISES_RUN_MODE = Object.freeze({ requirement: FULL_CHECKED, off: 'run_mode', action: 'run_mode_auto' });
const STANDING_RULE = Object.freeze({ requirement: FULL_CHECKED, off: 'always_allow', action: 'always_allow' });
// A chat whose turns may use the browser or the mouse and keyboard, and the card of a tool that changes Jenny herself or
// the PC. A handler asks for these once it knows the chat or the card.
const PC_TOOLS = Object.freeze({ requirement: FULL_CHECKED, off: 'computer_use', action: 'pc_tools' });
// Switching one of them off again needs no check.
const CHANGES_TOOLS = Object.freeze({ requirement: FULL, off: 'computer_use', action: 'chat_settings' });
// How hard Jenny thinks in one chat, and which kinds of tools she has there.
const CHAT_SETTINGS = Object.freeze({ requirement: FULL, off: 'full_off', action: 'chat_settings' });
// More tools, or another project's files, for a chat whose turns run without asking (JB-559).
const WIDENS_AUTO = Object.freeze({ requirement: FULL_CHECKED, off: 'full_off', action: 'chat_settings' });
// A folder given to a project is one Jenny and every phone may read from then on.
const PROJECT_FOLDER = Object.freeze({ requirement: FULL_CHECKED, off: 'full_off', action: 'projects_create_folder' });
// The files of a project without a chat of it.
const PROJECT_FILES = Object.freeze({ requirement: FULL_READ, off: 'full_off', action: 'files_project' });
// The settings that make Jenny ask less.
const LOOSER_SETTING = Object.freeze({ requirement: FULL_CHECKED, off: 'full_off', action: 'settings_looser' });
const LOOSER = Object.freeze({ memory_ask_before_saving: false });
const FULL_TOOL = Object.freeze({ requirement: FULL_CHECKED, off: 'tool', action: 'full_tool' });
// Switching a connection on may start its program and use its stored key; off needs no check (JB-480).
const CONNECTION_ON = Object.freeze({ requirement: FULL_CHECKED, off: 'full_off' });
const ofProject = (params) => (params.project_id === undefined ? [] : [PROJECT_FILES]);
const CONTENT_RULES = Object.freeze({
  'connections.set_enabled': (params) => (params.on === true ? [CONNECTION_ON] : []),
  'files.list': ofProject, 'files.find': ofProject, 'files.read': ofProject,
  'approval.resolve': (params) => (params.decision === 'always_allow' ? [STANDING_RULE] : []),
  'projects.create': (params) => (params.path === undefined ? [] : [PROJECT_FOLDER]),
  'settings.change': (params) => (Object.hasOwn(LOOSER, params.key) && LOOSER[params.key] === params.value ? [LOOSER_SETTING] : []),
  'plan.decide': (params) => (params.decision === 'approve_auto' ? [RAISES_RUN_MODE] : []),
  'sessions.preferences': (params) => [
    ...(params.run_mode === 'auto' ? [RAISES_RUN_MODE] : []),
    ...(params.tools ? [Object.values(params.tools).includes(true) ? PC_TOOLS : CHANGES_TOOLS] : []),
    ...(params.reasoning_effort !== undefined || params.switches ? [CHAT_SETTINGS] : []),
  ],
});

// Asked after the params passed their schema: each thing in them that needs more, so the log names every one.
function contentRules(operation, params) {
  return Object.hasOwn(CONTENT_RULES, operation) ? CONTENT_RULES[operation](params) : [];
}

// Throws unless this phone, on this address, with this check, may run the command.
function assertAuthority(requirement, access, actor, context, off = 'full_off') {
  if (requirement.level !== 'full') return;
  const state = access ? access.stateFor(actor, context) : 'off';
  if (state === 'needs_https') throw remoteError('desktop_only', 'full_needs_https');
  if (state === 'other_address') throw remoteError('desktop_only', 'full_other_address');
  if (state === 'no_key') throw remoteError('desktop_only', 'full_no_key');
  if (state !== 'on') throw remoteError('desktop_only', off);
  if (requirement.check && access.isChecked(actor, context) !== true) throw remoteError('check_needed');
}

// What one request may do, for a handler whose answer depends on the chat or the card it finds (Computer Use switched
// on, a card of a tool that needs Full control). `demand` throws like the router's own check and writes the log line.
function createAuthority(access, actor, context) {
  return Object.freeze({
    isFull: () => Boolean(access) && access.stateFor(actor, context) === 'on',
    // Full control with the check still good: what `demand` would let through, asked without asking the phone.
    isChecked: () => Boolean(access) && access.stateFor(actor, context) === 'on' && access.isChecked(actor, context) === true,
    // `sessionId`: the chat it is about, so that the PC's notice of a phone using the browser or this PC can stop it.
    demand(rule, sessionId = '') {
      const { requirement, off, action } = rule;
      assertAuthority(requirement, access, actor, context, off);
      if (rule === PC_TOOLS && sessionId) access.usedPcIn?.(actor, sessionId);
      if (action) access.noteUse(actor, action, { read: requirement.read === true });
    },
    // Full Auto was turned on by this phone; `end` turns it off when the phone or Remote Control goes.
    armedFullAuto: (end) => access.armedFullAuto(actor, end),
    // A terminal this phone opened; `end` ends it. Returns how to say it ended by itself.
    openedTerminal: (end) => access.openedTerminal(actor, end),
    holdsCheck: () => Boolean(access) && access.holdsCheck(actor),
  });
}

// For a handler that was called without one: any phone, nothing more.
const NO_AUTHORITY = createAuthority(null, null, {});

module.exports = {
  createAuthority, NO_AUTHORITY, contentRules, RAISES_RUN_MODE, WIDENS_AUTO, PC_TOOLS, FULL_TOOL, STANDARD, FULL, FULL_READ, FULL_CHECKED, buildRequirements, requirementFor, assertAuthority,
};
