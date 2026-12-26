'use strict';

// Settings > Team words (row 123, slice 1g-1): every CMP-TEAM code and every
// reason the page can receive (the lists in docs/plans/TEAM_MEMBERSHIP_SPEC.md,
// "Failure reasons", "1f-1 as built" and "1f-2 as built") has its own plain
// sentence; anything else is the generic sentence with the code, never a raw
// reason on its own. The renderer error table carries the eight codes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const strings = require('../renderer/shell/renderer-settings-team-strings');
const { TEAM_ERROR_CODES } = require('../services/backend/error-codes');
const { PROJECT_REASONS } = require('../services/team/project-reasons');
// Slice 6-7: every model sharing reason word (services/team/model-reasons.js); a word with no sentence fails below.
const { MODEL_REASONS } = require('../services/team/model-reasons');

const REASONS = [
  // Failure reasons (host answers)
  'team_name_invalid', 'team_display_name_invalid', 'team_label_invalid', 'team_role_invalid', 'team_invite_malformed',
  // Owner decision E79: a join whose name is taken keeps the invite; the join page says so in the owner's words.
  'team_display_name_taken',
  'team_public_key_invalid', 'team_invite_ttl_invalid', 'team_cursor_invalid',
  'member_pending', 'member_revoked', 'role_forbidden', 'team_not_found', 'invite_not_valid', 'team_hello_required',
  'team_client_too_old', 'team_server_too_old', 'team_member_state_invalid', 'team_last_owner', 'team_owner_transfer_required',
  'team_host_key_mismatch', 'team_unavailable', 'team_transport_down', 'team_transport_missing', 'team_key_timeout', 'team_store_failed',
  'team_store_schema_unsupported', 'team_member_limit', 'team_device_limit', 'team_invite_limit', 'team_rate_limit',
  // 1f-1 as built (refusals in main and the client's own)
  'team_request_invalid', 'team_join_in_progress', 'team_already_joined', 'team_limit_reached', 'team_disposed',
  'team_change_unconfirmed', 'team_connection_stopped', 'device_revoked', 'team_device_key_unavailable',
  'team_device_key_invalid', 'team_device_key_missing',
  // Plan F2: the secure store's keyring cause (SecureStore.getStatus().cause) as the reason word
  'team_keyring_missing', 'team_keyring_locked',
  // 1f-2 as built (the host this Jenny runs)
  'team_host_platform_unavailable', 'team_host_exit_unconfirmed', 'team_host_busy', 'team_host_key_unavailable',
  'team_host_key_invalid', 'team_host_config_write_failed', 'team_host_stopped', 'team_host_not_deployed',
  'team_host_start_timeout', 'team_host_exited', 'team_host_stopped_itself', 'team_host_stop_timeout',
  'team_host_spawn_failed', 'team_host_shutting_down', 'team_owner_recover_needed', 'team_owner_invite_missing',
  'team_owner_join_unavailable', 'team_recover_local_save_failed',
  // TEAM_CHAT_SPEC 2a-4b and 2a-4c as built (the chat reasons the Team tab can receive, slice 2a-5a)
  'team_chat_rate_limit', 'disk_pressure', 'team_chat_not_found', 'team_not_connected', 'team_chat_answer_invalid',
  'team_chat_open_failed',
  // A lost host key (TEAM_INTERNET_SPEC, the reach verdict and lost key section)
  'team_host_key_missing', 'team_host_key_set_aside',
  // The host's internet setting (slice 5-5b): the three hostInternet field refusals
  'team_public_address_invalid', 'team_relay_url_invalid', 'team_relay_token_invalid', 'team_host_port_busy',
  // Member-side saved-team fixes: a saved team file that does not load (a recovery is refused for it)
  'team_client_invalid', 'team_client_schema_unsupported',
  // E49: an admin answer that fails the member-side check (the chat answer's sentence)
  'team_answer_invalid',
  // TEAM_CHAT_SPEC 2d renderer as built: the host's one refusal of a direct conversation
  'team_chat_dm_members_invalid',
  // TEAM_PROJECTS_SPEC 3-9: the shared-project client's own closed list (services/team/project-reasons.js)
  ...PROJECT_REASONS,
  ...MODEL_REASONS,
  // Row 201 (OD-4, OD-5): the sharer's Ollama share set and the owner's pool context length.
  'team_pool_context_invalid', 'team_sharing_invalid',
  // Row 218: a pairing code, on the owner's page and the joiner's.
  'team_pair_code_invalid', 'team_pair_no_network', 'team_pair_not_found', 'team_pair_used', 'team_pair_failed', 'team_pair_port_busy',
  'team_pair_busy', 'team_pair_unavailable', 'team_host_not_running',
  // Row 223 Phase 3: Jenny in channels, a project's sub-channels, Continue in Project Chat (the project settings'
  // three are on PROJECT_REASONS above).
  'team_jenny_forbidden', 'team_jenny_not_in_dm', 'team_jenny_busy', 'team_jenny_unavailable', 'channel_no_audience_node',
  'model_not_in_pool', 'team_jenny_failed', 'team_promote_root_invalid', 'team_psub_cap',
  // Row 223 Phase 4 (also on PROJECT_REASONS): the brain and Catch me up.
  'team_brain_conflict', 'team_brain_full', 'team_catch_up_empty',
];

// Reason-like words in the 3-9 client's source that are event or push names, never failure reasons.
// Row 175: project_notice and project_waiting are team.onProject push kinds; approval_unattended is a host event.
const NOT_REASONS = new Set(['control_changed', 'decision_changed', 'session_changed', 'team_gone', 'team_project_changed',
  'project_notice', 'project_waiting', 'approval_unattended',
  // Row 223 Phase 1: host events the client forwards (typing, the shared queue, the GPU wait).
  'team_conv_typing', 'team_conv_queue_changed', 'team_conv_gpu_wait', 'team_conv_thread_changed',
  // A message kind (project-conversation-copy.js), not a reason.
  'team_message']);

test('every reason word in the shared-project client source is on its closed list (so a missing sentence fails)', () => {
  const dir = path.join(__dirname, '..', 'services', 'team');
  const files = fs.readdirSync(dir).filter((name) => /^(project-|transfer-|team-projects\.js)/u.test(name));
  assert.ok(files.length >= 9, files.join(','));
  const listed = new Set(PROJECT_REASONS);
  for (const name of files) {
    const source = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const [, word] of source.matchAll(/'((?:team|control|approval|decision|revision|project|session|backend)_[a-z_]+)'/gu)) {
      if (!NOT_REASONS.has(word)) assert.ok(listed.has(word), `${name}: ${word} is not in PROJECT_REASONS`);
    }
  }
});

test('every listed reason has its own sentence, never the generic one or the raw reason', () => {
  const generic = strings.errorText({ code: 'CMP-HOST-0001', reason: 'team_reason_nobody_knows' });
  for (const reason of REASONS) {
    const text = strings.errorText({ code: 'CMP-HOST-0001', reason });
    assert.ok(text && text !== generic, `${reason} has a sentence`);
    assert.equal(text.includes(reason), false, `${reason} is not shown raw`);
    assert.match(text, /[.?!]$/, `${reason} is a sentence`);
  }
});

// Row 223 Phase 3: the owner's exact sentences, each its own entry (and the moved chat reasons keep theirs).
test('row 223 Phase 3: the Jenny, sub-channel, promote and settings reasons read the approved sentences', () => {
  const said = (reason) => strings.errorText({ code: 'CMP-HOST-0001', reason });
  assert.deepEqual(Object.entries({
    team_jenny_forbidden: 'Only this project’s writers and admins can ask Jenny here.',
    team_jenny_not_in_dm: 'Jenny can’t be asked in a direct message.',
    team_jenny_busy: 'Jenny is already replying here, or busy with other replies. Ask again in a minute.',
    team_jenny_unavailable: 'Jenny isn’t available in channels on this team.',
    channel_no_audience_node: 'No shared GPU can read this channel right now. Ask again when a teammate’s PC is on.',
    model_not_in_pool: 'No shared model is ready for channel replies. The host can pick one in Team settings.',
    team_jenny_failed: 'Jenny couldn’t finish this reply. Nothing was posted.',
    team_promote_root_invalid: 'This thread can’t be moved any more.',
    team_psub_cap: 'This project has 16 channels, the most it can have.',
    team_settings_conflict: 'Someone changed this just now. Try again.',
    team_settings_unavailable: 'Project settings can’t be read right now. Try again in a moment.',
    team_settings_write_failed: 'The team server could not save the change. Nothing was changed.',
    team_brain_full: 'This project has 30 decisions, the most it can hold. Archive one, or ask an admin to delete an archived one.',
    team_catch_up_empty: 'There is nothing here to catch up on yet.',
  }).filter(([reason, sentence]) => said(reason) !== sentence), []);
  assert.equal(new Set(['team_jenny_forbidden', 'team_jenny_not_in_dm', 'team_jenny_busy', 'team_jenny_unavailable', 'team_jenny_failed']
    .map(said)).size, 5, 'each reason has its own sentence');
  // The chat reasons moved to renderer-settings-team-reasons.js keep their words.
  assert.equal(said('team_chat_archived'), 'This channel is archived.');
  assert.equal(said('team_thread_limit'), 'This thread or chat has reached its limit.');
  assert.equal(said('team_answer_invalid'), said('team_chat_answer_invalid'));
  const moved = require('../renderer/shell/renderer-settings-team-reasons').reasons((_key, fallback) => fallback);
  assert.equal(moved.team_chat_dm_members_invalid(), 'Someone you picked is no longer on the team. Pick again.');
});

test('a regenerate the model has no free place for reaches the member with what to do', () => {
  assert.ok(PROJECT_REASONS.includes('team_redo_model_busy'), 'the client passes the host\'s word on');
  assert.equal(strings.errorText({ reason: 'team_redo_model_busy' }),
    'Jenny is busy with another chat. If that chat waits for an answer to a plan, an approval or a question, answer it there. Then try again.');
});

test('row 223 Phase 6: the Changes tab and inline edit reasons read the approved sentences', () => {
  const said = (reason) => strings.errorText({ code: 'CMP-HOST-0001', reason });
  assert.deepEqual(Object.entries({
    team_change_not_found: 'That change is no longer in the list. Refresh Changes to see what is there now.',
    team_change_not_revertable: 'This change cannot be put back: it was already reverted, or no copy was kept.',
    team_change_conflict: 'This file changed since you opened it. Nothing was saved. Reload it to see what is there now.',
    team_change_pending: 'Jenny is waiting for approval to change this file. Answer that first.',
    team_changes_unavailable: 'The team host cannot read its saved changes right now. Try again shortly.',
    team_changes_off: 'Shared changes are turned off on this team host.',
    team_file_not_text: 'Only text files up to 512 KB can be edited here.',
    team_file_write_failed: 'The team host could not save the file. Try again.',
  }).filter(([reason, sentence]) => said(reason) !== sentence), []);
});

test('a lost host key and a set-aside credentials file each say what happened and that nothing changed', () => {
  assert.equal(strings.errorText({ code: 'CMP-TEAM-0004', reason: 'team_host_key_missing' }),
    'This PC’s key for this team is missing, so the team cannot be started here. Nothing was changed.');
  assert.equal(strings.errorText({ code: 'CMP-TEAM-0004', reason: 'team_host_key_set_aside' }),
    'This PC’s key for this team is missing because Jenny’s saved credentials file was damaged. Jenny kept the damaged '
    + 'file in its data folder, with a name starting secure-state.json.corrupt. Nothing was changed.');
});

test('a missing and a locked keyring each say what to install or unlock, apart from the generic storage sentence', () => {
  const storage = strings.errorText({ code: 'CMP-TEAM-0004', reason: 'team_device_key_unavailable' });
  assert.equal(storage, 'Jenny cannot use this PC’s secure storage right now.');
  assert.equal(strings.errorText({ code: 'CMP-TEAM-0004', reason: 'team_host_key_unavailable' }), storage);
  assert.equal(strings.errorText({ code: 'CMP-TEAM-0004', reason: 'team_keyring_missing' }),
    'This PC has no keyring Jenny can use. Install and start one (GNOME Keyring or KWallet), then restart Jenny.');
  assert.equal(strings.errorText({ code: 'CMP-TEAM-0004', reason: 'team_keyring_locked' }),
    'Jenny cannot open this PC’s keyring. Unlock it when it asks. If there is none, install and start one '
    + '(GNOME Keyring or KWallet). Then restart Jenny.');
});

test('every CMP-TEAM code has a sentence when the reason is unknown', () => {
  const codes = Object.values(TEAM_ERROR_CODES);
  assert.equal(codes.length, 11);
  const seen = new Set();
  for (const code of codes) {
    const text = strings.errorText({ code, reason: 'team_reason_nobody_knows' });
    assert.equal(text.includes('Something went wrong'), false, code);
    seen.add(text);
  }
  assert.equal(seen.size, 11, 'eleven different sentences');
});

test('an unknown code and reason give the generic sentence with the code', () => {
  assert.equal(strings.errorText({ code: 'CMP-HOST-0009', reason: 'team_new' }), 'Something went wrong (CMP-HOST-0009).');
  assert.equal(strings.errorText(null), 'Something went wrong (unknown).');
  assert.equal(strings.errorText({ code: '<b>x</b>', reason: 1 }), 'Something went wrong (unknown).');
});

test('the renderer error table has a sentence for each CMP-TEAM code', (t) => {
  // The table only replaces the backend text outside English; a stub language makes it answer.
  const saved = globalThis.jennyI18n;
  globalThis.jennyI18n = { tag: () => 'de', t: (_key, fallback) => fallback };
  t.after(() => {
    if (saved === undefined) delete globalThis.jennyI18n; else globalThis.jennyI18n = saved;
    delete require.cache[require.resolve('../renderer/shared/i18n-backend-strings')];
  });
  delete require.cache[require.resolve('../renderer/shared/i18n-backend-strings')];
  const table = require('../renderer/shared/i18n-backend-strings');
  for (const code of Object.values(TEAM_ERROR_CODES)) {
    const text = table.errorText(code, 'BACKEND TEXT');
    assert.ok(text !== 'BACKEND TEXT' && text.length > 0, code);
  }
});

// Fault: needs_repair read as unavailable, or a repair row named
// "Unnamed team" (or after anything but its id).
test('a needs-repair team reads as Needs repair and is named by the short form of its id', () => {
  assert.equal(strings.connectionText('needs_repair'), 'Needs repair');
  assert.equal(strings.teamName({ team_id: 'team_RepairAAAAbbbbCCCCdd', state: 'needs_repair' }), 'team_RepairAA…');
  assert.equal(strings.teamName({ team_id: 'team_short', state: 'needs_repair' }), 'team_short');
  assert.equal(strings.teamName({ team_id: 'team_RepairAAAAbbbbCCCCdd', state: 'online', team_name: null }), 'Unnamed team');
});

// Fault: the shared sentence for a file that cannot be read telling the user to remove the team (the chat
// store answers that reason for a draft or outbox write too), or a missing file read as a generic error.
test('the shared saved-file sentences only say what is wrong; the repair row adds the advice', () => {
  assert.equal(strings.errorText({ reason: 'team_client_invalid' }), 'The saved file for this team cannot be read.');
  assert.equal(strings.errorText({ reason: 'team_client_missing' }), 'The saved file for this team is missing.');
  const advice = 'The saved file for this team cannot be read. Remove it from this PC, then join again with a new invite.';
  assert.equal(strings.repairText('team_client_invalid'), advice);
  assert.equal(strings.repairText('team_client_missing'), advice);
  assert.equal(strings.repairText('team_client_schema_unsupported'), strings.errorText({ reason: 'team_client_schema_unsupported' }));
});

test('key fingerprints read in groups of four, upper case', () => {
  assert.equal(strings.formatFingerprint('7f3a91c205'), '7F3A 91C2 05');
  assert.equal(strings.formatFingerprint('nothex!'), '');
  assert.equal(strings.formatFingerprint(null), '');
});

test('formatTime builds one date formatter per locale and options, not one per call', () => {
  const Real = Intl.DateTimeFormat;
  let built = 0;
  Intl.DateTimeFormat = function CountingFormat(...args) { built += 1; return new Real(...args); };
  try {
    const first = strings.formatTime(Date.UTC(2026, 10, 9, 10, 1));
    strings.formatTime(Date.UTC(2026, 10, 9, 10, 2));
    strings.formatTime(Date.UTC(2026, 10, 9, 10, 3));
    assert.ok(first.length > 0);
    assert.ok(built <= 1, `built ${built} formatters`);
  } finally {
    Intl.DateTimeFormat = Real;
  }
});

test('every membership audit kind the host writes has its own activity sentence', () => {
  const { AUDIT_KINDS } = require('../server/team/audit-log');
  const nameOf = () => 'Olive';
  const generic = strings.activityText({ kind: 'not_a_kind' }, nameOf);
  for (const kind of AUDIT_KINDS) {
    assert.notEqual(strings.activityText({ kind }, nameOf), generic, kind);
  }
  assert.ok(AUDIT_KINDS.includes('audit_log_reset'));
  // Row 173: the chat channel kinds sit in their own list and name the channel.
  const { CHAT_AUDIT_KINDS } = require('../server/team/audit-log');
  for (const kind of CHAT_AUDIT_KINDS) assert.notEqual(strings.activityText({ kind }, nameOf), generic, kind);
  assert.equal(strings.activityText({ kind: 'chat_channel_deleted', actor_member_id: 'member_a', name: 'design' }, nameOf), 'Olive deleted #design');
  assert.equal(strings.activityText({ kind: 'audit_log_reset', actor_member_id: null }, nameOf),
    'The audit log could not be read and was set aside. A new log starts here.');
});

test('slice 2b-2: the host\'s three refusals have their own sentences; reactions and pins say role, rate and disk per action only', () => {
  const generic = 'The team server refused this change.';
  const err = (reason) => ({ code: 'CMP-TEAM-0009', reason });
  assert.equal(strings.errorText(err('team_chat_reaction_limit')), 'This message already has 20 different reactions, the most it can have.');
  assert.equal(strings.errorText(err('team_chat_pin_limit')), 'This channel already has 50 pinned messages, the most it can have. Unpin one first.');
  assert.equal(strings.errorText(err('team_chat_emoji_invalid')), 'This team does not accept that reaction.');
  assert.equal(strings.errorText({ code: 'CMP-TEAM-0009', reason: 'unknown' }), generic, 'the generic sentence stays the fallback');
  assert.equal(strings.markErrorText(err('role_forbidden'), 'react'), 'Read-only members cannot react.');
  assert.equal(strings.markErrorText(err('role_forbidden'), 'pin'), 'Read-only members cannot pin.');
  assert.equal(strings.markErrorText({ code: 'CMP-TEAM-0007', reason: 'team_chat_rate_limit' }, 'pin'), 'The team server is busy. Try again in a moment.');
  assert.equal(strings.markErrorText({ code: 'CMP-TEAM-0007', reason: 'disk_pressure' }, 'react'), 'The team server is low on disk space, so nothing can be added right now.');
  assert.equal(strings.markErrorText(err('team_chat_pin_limit'), 'pin'), strings.errorText(err('team_chat_pin_limit')));
  // The old sentences stay for every other action.
  assert.equal(strings.errorText({ reason: 'role_forbidden' }), 'Only the owner can do that.');
  assert.equal(strings.errorText({ reason: 'team_chat_rate_limit' }), 'The team server is busy. Jenny will send this again shortly.');
  assert.equal(strings.errorText({ reason: 'disk_pressure' }), 'The team server is low on disk space. Jenny will send this again once there is room.');
});

test('slice 2c: the upload refusals read the approved sentences on an upload only; the file refusals of the member client have sentences', () => {
  const up = (reason, code = '') => strings.uploadErrorText({ code, reason });
  assert.equal(up('attachment_size_limit'), 'Too large: files can be up to 4 MB.');
  assert.equal(up('team_not_connected'), 'Not uploaded. This Jenny is not connected to the team right now.');
  assert.equal(up('team_upload_limit'), 'Not uploaded. You have 16 files waiting to be sent, the most there can be. Send or remove some first.');
  assert.equal(up('team_chat_storage_limit'), 'Not uploaded. The team’s chat storage is full. Ask the owner to make room.');
  assert.equal(up('disk_pressure'), 'Not uploaded. The team server is low on disk space, so nothing can be added right now.');
  assert.equal(up('display_name_invalid'), 'Not uploaded. Jenny cannot send a file with this name. Rename it and try again.');
  assert.equal(up('team_chat_not_found'), 'That conversation is not available.');
  assert.deepEqual(['team_not_connected', 'team_upload_limit', 'team_chat_storage_limit', 'disk_pressure', 'display_name_invalid', 'attachment_size_limit']
    .map((reason) => strings.uploadRetry({ code: '', reason })), [true, true, true, true, false, false]);
  for (const reason of ['team_attachment_not_image', 'team_attachment_copy_failed', 'team_attachment_not_saved', 'team_download_write_failed']) {
    assert.notEqual(strings.errorText({ code: 'CMP-TEAM-0009', reason }), 'The team server refused this change.', reason);
  }
  // The old sentences stay for every other action.
  assert.equal(strings.errorText({ reason: 'disk_pressure' }), 'The team server is low on disk space. Jenny will send this again once there is room.');
});

// Owner decisions of 2026-11-14 (E81, E73): a damaged settings file and a damaged member list say what to do, in place
// of the generic note; an export that left the backup out says so.
test('E81: a settings file and a member list that do not read each have the owner\'s sentence', () => {
  assert.equal(strings.errorText({ code: 'CMP-HOST-0001', reason: 'team_host_config_unreadable' }),
    'This team’s settings file is damaged or was made by a newer Jenny. Update Jenny, or delete the team and restore it from a backup.');
  assert.equal(strings.errorText({ code: 'CMP-HOST-0001', reason: 'team_members_unreadable' }),
    'This team’s member list is damaged. Delete the team, then restore it from a backup.');
});

test('E73: an export over a member list that does not read says only the readable copy was saved', () => {
  assert.equal(strings.exportLeftOutText(),
    'The member list is damaged, so only the readable copy was saved. This export cannot be restored.');
});

test('an invite made on the server’s own PC says where it was made; one a member made names the member', () => {
  const nameOf = (id) => (id === 'member_a' ? 'Arjun' : '');
  assert.equal(strings.activityText({ kind: 'invite_created', actor_member_id: null }, nameOf), 'An invite was created on the server’s PC');
  assert.equal(strings.activityText({ kind: 'invite_created', actor_member_id: 'member_a' }, nameOf), 'Arjun created an invite');
});

test('row 218: the pairing entries of the activity log; the two reasons the owner and the joiner word differently', () => {
  const { PAIR_AUDIT_KINDS } = require('../server/team/audit-log');
  const nameOf = (id) => (id === 'member_a' ? 'Olive' : '');
  assert.deepEqual(PAIR_AUDIT_KINDS.map((kind) => strings.activityText({ kind, actor_member_id: 'member_a' }, nameOf)),
    ['Olive showed a pairing code.', 'A pairing code was used to ask to join.', 'PCs without the code tried to connect during a pairing.', 'A pairing code was exchanged for an invite.']);
  assert.equal(strings.errorText({ reason: 'team_pair_no_network' }), 'This PC is not on a local network a code can reach. Ask for an invite instead.');
  assert.equal(strings.errorText({ reason: 'team_pair_no_network', host: true }), 'This PC is not on a local network a code can reach. Send an invite instead.');
  assert.equal(strings.errorText({ reason: 'team_pair_failed' }), 'Pairing did not work. Ask for an invite instead.');
  assert.equal(strings.errorText({ reason: 'team_pair_failed', host: true }), 'Pairing did not start. Send an invite instead.');
});

test('row 218: the key sentences; keyed escapes everything and bolds only the key', () => {
  const team = { member_state: 'pending', state: 'pending', device_fingerprint: '7f3a91c205' };
  assert.equal(strings.ownKeyText(team), 'Read this key to the owner: 7F3A 91C2 05. They let you in only if it matches what they see.');
  assert.equal(strings.ownKeyText({ ...team, member_state: 'active', state: 'online' }), '', 'nothing once they are in');
  assert.equal(strings.admitHint('Maya', '7f3a91c205'), 'Ask Maya to read you the key on their screen. Admit only if it is 7F3A 91C2 05.');
  assert.equal(strings.keyOf('7f3a91c205'), 'key 7F3A 91C2 05');
  assert.equal(strings.keyed(strings.ownKeyText(team, strings.KEY_MARK), '7F3A <91C2>'),
    'Read this key to the owner: <b class="team-key">7F3A &lt;91C2&gt;</b>. They let you in only if it matches what they see.');
  assert.equal(strings.keyed('<b>x</b> ' + strings.KEY_MARK, 'k'), '&lt;b&gt;x&lt;/b&gt; <b class="team-key">k</b>');
});

test('a profile change reads right for You and for others, and covers an icon change', () => {
  const nameOf = (id) => (id === 'member_me' ? 'You' : 'Arjun');
  assert.equal(strings.activityText({ kind: 'member_profile_changed', actor_member_id: 'member_me' }, nameOf), 'You updated a name, icon or PC name');
  assert.equal(strings.activityText({ kind: 'member_profile_changed', actor_member_id: 'member_a' }, nameOf), 'Arjun updated a name, icon or PC name');
});
