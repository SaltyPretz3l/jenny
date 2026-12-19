'use strict';

// Team chat personal line-art icons & theme-token colors (spec: docs/plans/TEAM_MEMBER_SPRITES_SPEC_2026-12-18.md).
// Covers: schema v4 -> v5 migration & closed allowlists (C1), live team_member_profile broadcast (C2),
// desktop IPC/cache/client.json persistence & older-host compatibility (C3), renderer avatars across
// Settings > Team > You, chat timelines, Project Chats, People sidebar, and Board presence cursors (C4-C9).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

const { AVATAR_COLORS, AVATAR_ICONS, avatarColorIndex, isAvatarColor, isAvatarIcon } = require('../shared/team-avatar-constants');
const { SCHEMA_VERSION } = require('../server/team/member-schema');
const { createTeamCommands } = require('../server/team/team-commands');
const { createFixture } = require('./server/helpers/team-store-fixture');
const { checkedMemberProfile, checkedMembers } = require('../services/team/chat-live');
const { createChatCache } = require('../services/team/chat-cache');
const { loadClientFile } = require('../services/team/client-file');
const { validatePayload } = require('../services/team/ipc-methods');
const { createTeamClientHost, joinAs } = require('./helpers/team-client-host');
const { createChatFakeHost, ME, OTHER, settleChats, startChats, tempDir, writeMembership } = require('./helpers/team-chat-fake-host');
const { DOT, ME: OV_ME, NONE, OTHER: TEAM_OTHER, ROSTER, TEAM, chatMember, flush, harness, hostState, memberTeam, overview, snapshot } = require('./helpers/team-settings-harness');

const avatars = require('../renderer/team/renderer-team-avatars');
const msgRow = require('../renderer/team/renderer-team-message-row');
const channelsMod = require('../renderer/team/renderer-team-channels');
const projectRowsMod = require('../renderer/team/renderer-team-project-rows');
const boardPresence = require('../renderer/features/board/board-team-presence');

test('C1: schema v4 upgrades cleanly to v5 with .v4.bak backup and enforces closed allowlists', async (t) => {
  assert.equal(SCHEMA_VERSION, 5);
  assert.equal(AVATAR_ICONS.length, 12);
  assert.equal(AVATAR_COLORS.length, 8);
  assert.equal(isAvatarIcon('fox'), true);
  assert.equal(isAvatarIcon(null), true);
  assert.equal(isAvatarIcon('<svg>'), false);
  assert.equal(isAvatarColor('cyan'), true);
  assert.equal(isAvatarColor('#ff0000'), false);
  assert.equal(avatarColorIndex('orange'), 7);

  const fx = createFixture(t);
  const store = fx.openStore();
  const owner = await fx.bootstrapOwner(store);
  const doc = store.snapshot();
  // Downgrade on disk to v4 (strip avatar fields from members).
  const v4 = {
    ...doc,
    schema_version: 4,
    members: doc.members.map(({ avatar_icon: _i, avatar_color: _c, ...rest }) => rest),
  };
  fs.writeFileSync(fx.memberFile, JSON.stringify(v4, null, 2));
  const reopened = fx.openStore();
  const snap = reopened.snapshot();
  assert.equal(snap.schema_version, 5);
  assert.deepEqual([snap.members[0].avatar_icon, snap.members[0].avatar_color], [null, null]);
  assert.ok(fs.readdirSync(fx.dir).includes('team-members.json.v4.bak'));

  // Reject hostile icon/color via changeProfile.
  const badIcon = await reopened.changeProfile({ actorMemberId: owner.member_id, avatarIcon: 'javascript:alert(1)' });
  assert.equal(badIcon.ok, false);
  assert.equal(badIcon.error.reason, 'team_avatar_invalid');
  const badColor = await reopened.changeProfile({ actorMemberId: owner.member_id, avatarColor: '#123456' });
  assert.equal(badColor.ok, false);
  assert.equal(badColor.error.reason, 'team_avatar_invalid');

  // Accept valid icon + color and record audit detail.
  const good = await reopened.changeProfile({ actorMemberId: owner.member_id, avatarIcon: 'owl', avatarColor: 'cyan' });
  assert.equal(good.ok, true);
  assert.equal(good.profileChanged, true);
  assert.deepEqual(good.profile, {
    member_id: owner.member_id,
    display_name: snap.members[0].display_name,
    avatar_icon: 'owl',
    avatar_color: 'cyan',
  });
  const latestAudit = reopened.audit.read({ cursor: 0, limit: 20 }).entries.at(-1);
  assert.equal(latestAudit.kind, 'member_profile_changed');
  assert.equal(latestAudit.detail, 'icon,color');
});

test('C2: team.member.profile broadcasts team_member_profile to active members on icon/color/name change only', async (t) => {
  const fx = createFixture(t);
  const store = fx.openStore();
  const owner = await fx.bootstrapOwner(store);
  const peer = await fx.joinMember(store, owner.member_id, { name: 'Peer Active', admit: true });
  await fx.joinMember(store, owner.member_id, { name: 'Pia Pending', admit: false });

  const commands = createTeamCommands({
    store,
    invites: { create: async () => ({ ok: false }), reveal: () => ({ ok: false }) },
    directory: store.directory,
  });
  const published = [];
  const publish = (type, payload, opts) => published.push({ type, payload, opts });
  const runReceipt = async (_cmd, _ctx, fn) => fn();

  // Icon + color change broadcasts to active members only (not pending).
  const res = await commands.dispatch(
    { request_id: 'req_1', operation: 'team.member.profile', params: { avatar_icon: 'rocket', avatar_color: 'coral' } },
    { deviceId: owner.device_id },
    { runReceipt, publish },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(published.length, 1);
  assert.equal(published[0].type, 'team_member_profile');
  assert.deepEqual(published[0].payload, {
    member_id: owner.member_id,
    display_name: store.getMember(owner.member_id).display_name,
    avatar_icon: 'rocket',
    avatar_color: 'coral',
  });
  assert.deepEqual([...published[0].opts.audience].sort(), [owner.member_id, peer.member_id].sort());
  assert.equal(published[0].opts.ephemeral, true);

  // Device-label-only change does NOT broadcast team_member_profile.
  const res2 = await commands.dispatch(
    { request_id: 'req_2', operation: 'team.member.profile', params: { label: 'Workstation' } },
    { deviceId: owner.device_id },
    { runReceipt, publish },
  );
  assert.equal(res2.ok, true);
  assert.equal(published.length, 1);
});

test('C3: IPC profileSet, client.json persistence, older-host members compat, and live chat-client profile patch', async (t) => {
  // IPC allowlist validation.
  const valid = validatePayload('profileSet', { team_id: 'team_aaaaaaaaaaaaaaaaaaaaaa', avatar_icon: 'gem', avatar_color: 'violet' });
  assert.equal(valid.ok, true);
  const resetValid = validatePayload('profileSet', { team_id: 'team_aaaaaaaaaaaaaaaaaaaaaa', avatar_icon: null, avatar_color: null });
  assert.equal(resetValid.ok, true);
  const invalid = validatePayload('profileSet', { team_id: 'team_aaaaaaaaaaaaaaaaaaaaaa', avatar_icon: 'skull' });
  assert.equal(invalid.ok, false);

  // Older-host 5-key member list still accepted and normalized with null avatar fields.
  const legacy = checkedMembers([
    { member_id: ME.member_id, display_name: 'Legacy Member', role: 'member', state: 'online', last_seen_at: null },
  ]);
  assert.deepEqual(legacy, [
    { member_id: ME.member_id, display_name: 'Legacy Member', role: 'member', state: 'online', last_seen_at: null, avatar_icon: null, avatar_color: null },
  ]);
  // Unknown safe-word IDs from a newer host degrade cleanly to null on read (Spec Section 5); hostile values still fail.
  const futureHost = checkedMembers([
    { member_id: ME.member_id, display_name: 'Future', role: 'member', state: 'online', last_seen_at: null, avatar_icon: 'dragon', avatar_color: 'magenta' },
  ]);
  assert.deepEqual([futureHost[0].avatar_icon, futureHost[0].avatar_color], [null, null]);
  assert.equal(checkedMembers([
    { member_id: ME.member_id, display_name: 'Bad', role: 'member', state: 'online', last_seen_at: null, avatar_icon: '<svg>', avatar_color: null },
  ]), null);
  assert.equal(checkedMemberProfile({ member_id: ME.member_id, display_name: 'Ok', avatar_icon: 'cat', avatar_color: 'indigo' }).avatar_icon, 'cat');
  assert.equal(checkedMemberProfile({ member_id: ME.member_id, display_name: 'Ok', avatar_icon: 'dragon', avatar_color: null }).avatar_icon, null);
  assert.equal(checkedMemberProfile({ member_id: ME.member_id, display_name: 'Ok', avatar_icon: 'bad<script>', avatar_color: null }), null);

  // Live chat-client patches member profile on team_member_profile event without resync.
  const fakeHost = await createChatFakeHost(t);
  const userData = tempDir(t, 'jenny-sprites-chat-');
  const teamId = writeMembership(userData).team_id;
  const started = startChats(t, fakeHost, { userData, teamId });
  const ov = await started.chats.handle('chatOverview', { team_id: teamId });
  assert.equal(ov.ok, true);
  await settleChats(started.chats, teamId, started.timers);
  started.manager.deliver({
    event_type: 'team_member_profile',
    member_id: OTHER.member_id,
    display_name: 'Oona Renamed',
    avatar_icon: 'fox',
    avatar_color: 'amber',
    cursor: fakeHost.nextCursor(),
    boot_epoch: fakeHost.bootEpoch(),
  });
  await settleChats(started.chats, teamId, started.timers);
  const lastMembersPush = started.pushes.filter((p) => p.type === 'members').at(-1);
  const updatedOther = lastMembersPush.members.find((m) => m.member_id === OTHER.member_id);
  assert.deepEqual([updatedOther.display_name, updatedOther.avatar_icon, updatedOther.avatar_color], ['Oona Renamed', 'fox', 'amber']);

  // End-to-end profileSet through real team client host persists avatar in client.json and clears back to default.
  const clientHost = await createTeamClientHost(t);
  const service = clientHost.createService();
  t.after(() => service.stopAll());
  const me = await joinAs(clientHost, service, { name: 'Maya' });
  await clientHost.waitForState(me.teamId, 'online');
  const setRes = await service.handle('profileSet', { team_id: me.teamId, avatar_icon: 'coffee', avatar_color: 'emerald' });
  assert.deepEqual(setRes, { ok: true });
  const saved = loadClientFile(clientHost.userData, me.teamId).record;
  assert.deepEqual([saved.avatar_icon, saved.avatar_color], ['coffee', 'emerald']);
  const snapRow = service.snapshot().teams.find((x) => x.team_id === me.teamId);
  assert.deepEqual([snapRow.avatar_icon, snapRow.avatar_color], ['coffee', 'emerald']);

  // Resetting back to null removes optional fields from client.json cleanly.
  const resetRes = await service.handle('profileSet', { team_id: me.teamId, avatar_icon: null, avatar_color: null });
  assert.deepEqual(resetRes, { ok: true });
  const savedReset = loadClientFile(clientHost.userData, me.teamId).record;
  assert.equal(savedReset.avatar_icon, undefined);
  assert.equal(savedReset.avatar_color, undefined);
  const snapReset = service.snapshot().teams.find((x) => x.team_id === me.teamId);
  assert.deepEqual([snapReset.avatar_icon, snapReset.avatar_color], [null, null]);

  // Unknown/future avatar fields in client.json drop cleanly on load rather than breaking membership (Finding #4).
  const rawPath = require('../services/team/client-file').clientFilePath(clientHost.userData, me.teamId);
  const rawJson = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
  rawJson.avatar_icon = 'future_icon';
  rawJson.avatar_color = 'future_hue';
  fs.writeFileSync(rawPath, JSON.stringify(rawJson));
  const loadedFuture = loadClientFile(clientHost.userData, me.teamId);
  assert.equal(loadedFuture.ok, true);
  assert.equal(loadedFuture.record.avatar_icon, undefined);
  assert.equal(loadedFuture.record.avatar_color, undefined);

  // Cache unit check: unchanged profile returns false.
  const cache = createChatCache({ memberId: ME.member_id });
  cache.setMembers([{ member_id: ME.member_id, display_name: 'M', role: 'member', state: 'online', last_seen_at: null, avatar_icon: 'cat', avatar_color: 'cyan' }]);
  assert.equal(cache.patchMemberProfile({ member_id: ME.member_id, display_name: 'M', avatar_icon: 'cat', avatar_color: 'cyan' }), false);
  assert.equal(cache.patchMemberProfile({ member_id: ME.member_id, display_name: 'M', avatar_icon: 'owl', avatar_color: 'cyan' }), true);
});

test('C4/C5/C6/C7/C9: renderer avatars, Settings > Team > You tray + Escape + offline disabled, Project Chat rows, and Board cursors', async (t) => {
  // 1. Line-art SVG & invariants (Jenny, Former, default initial) via avatars helper and rowInnerHtml.
  const customHtml = avatars.avatarHtml({ name: 'Maya', initial: 'M', avatarIcon: 'fox', avatarColor: 'coral' });
  assert.match(customHtml, /data-color="coral"/);
  assert.match(customHtml, /data-icon="fox"/);
  assert.match(customHtml, /<svg viewBox="0 0 16 16"/);
  const jennyHtml = avatars.avatarHtml({ name: 'Jenny', initial: 'J', jenny: true, avatarIcon: 'fox', avatarColor: 'coral' });
  assert.match(jennyHtml, /data-jenny="true"/);
  assert.doesNotMatch(jennyHtml, /<svg/);
  const formerHtml = avatars.avatarHtml({ name: 'Former member', initial: '', former: true });
  assert.match(formerHtml, /data-former="true"/);
  assert.doesNotMatch(formerHtml, /<svg/);
  const rowInner = msgRow.rowInnerHtml(
    { message: { id: 'm0', author: { kind: 'member', member_id: 'member_a' }, created_at: 1700000000000, text: 'hi' }, first: true, body: '<p>hi</p>' },
    { author: () => ({ name: 'Maya', initial: 'M', avatarIcon: 'fox', avatarColor: 'coral' }), nameOf: () => 'Maya' },
  );
  assert.match(rowInner, /data-icon="fox"/);
  assert.match(rowInner, /data-color="coral"/);

  // 2. Channels frameContext & Project Chat createRows propagate avatarIcon/avatarColor/avatarKey.
  const fc = channelsMod.frameContext({
    team: { team_id: 'team_1', member_id: 'member_a', role: 'owner', state: 'online' },
    people: [{ member_id: 'member_a', display_name: 'Maya', role: 'owner', avatar_icon: 'star', avatar_color: 'indigo' }],
    channelId: 'chan_team',
    channels: [],
  });
  const a = fc.author({ kind: 'member', member_id: 'member_a' });
  assert.deepEqual([a.avatarIcon, a.avatarColor, a.avatarKey], ['star', 'indigo', 'star:indigo']);

  let currentAvatar = { icon: 'robot', color: 'cyan' };
  const pRows = projectRowsMod.createRows({
    nameOf: () => 'Devon',
    avatarOf: () => currentAvatar,
    markdown: (s) => '<p>' + s + '</p>',
    timeText: () => '9:12 AM',
    dayLabel: () => 'Today',
  });
  const item = { kind: 'member', message: { id: 'm1', kind: 'team_message', content: 'hi', timestamp: 1700000000000, author: { kind: 'member', member_id: 'member_b' } } };
  const html1 = pRows.html([item], {});
  assert.match(html1, /data-icon="robot"/);
  assert.match(html1, /data-color="cyan"/);
  currentAvatar = { icon: 'flame', color: 'orange' };
  const html2 = pRows.html([item], {});
  assert.match(html2, /data-icon="flame"/);
  assert.match(html2, /data-color="orange"/);

  // 3. Settings > Team > You compact avatar button, inline tray, Save, Escape focus restore, and offline disabled state.
  const h = harness({
    host: NONE,
    teams: [
      snapshot({ team_id: TEAM, team_name: 'Studio Core', state: 'online', display_name: 'Maya', label: 'Desktop', avatar_icon: null, avatar_color: null }),
      memberTeam({ team_id: TEAM_OTHER, team_name: 'Pi Lab', state: 'offline', display_name: 'Maya', label: 'Desktop', avatar_icon: 'owl', avatar_color: 'cyan' }),
    ],
    answers: { profileSet: { ok: true } },
  });
  t.after(h.restore);
  await flush();

  const offlineBtn = h.q(`[data-team-action="profile-avatar-toggle"][data-team-id="${TEAM_OTHER}"]`);
  assert.ok(offlineBtn, 'offline avatar button stays visible');
  assert.equal(offlineBtn.disabled, true, 'offline avatar button is disabled');
  assert.match(offlineBtn.innerHTML, /data-icon="owl"/);
  assert.match(offlineBtn.innerHTML, /data-color="cyan"/);

  const onlineBtn = h.q(`[data-team-action="profile-avatar-toggle"][data-team-id="${TEAM}"]`);
  assert.equal(onlineBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(h.q(`[data-team-avatar-tray="${TEAM}"]`), null);

  onlineBtn.click();
  const tray = h.q(`[data-team-avatar-tray="${TEAM}"]`);
  assert.ok(tray, 'clicking Icon button expands inline tray');
  assert.equal(h.q(`[data-team-action="profile-avatar-toggle"][data-team-id="${TEAM}"]`).getAttribute('aria-expanded'), 'true');

  // Pick fox + coral -> enables Save even when name & PC are unchanged.
  h.q('[data-team-action="profile-avatar-icon"][data-icon="fox"]').click();
  h.q('[data-team-action="profile-avatar-color"][data-color="coral"]').click();
  const saveBtn = h.q(`[data-team-action="profile-save"][data-team-id="${TEAM}"]`);
  assert.equal(saveBtn.disabled, false);

  // Escape inside tray closes it and restores focus to the trigger button.
  const opt = h.q(`[data-team-avatar-tray="${TEAM}"] [data-team-action="profile-avatar-icon"]`);
  const doc = opt.ownerDocument;
  const win = doc.defaultView;
  opt.focus();
  opt.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(h.q(`[data-team-avatar-tray="${TEAM}"]`), null, 'Escape closes tray');
  assert.equal(doc.activeElement.id, onlineBtn.id, 'Escape restores focus to trigger button');

  // Save sends only avatar_icon and avatar_color.
  h.q(`[data-team-action="profile-save"][data-team-id="${TEAM}"]`).click();
  await flush();
  assert.deepEqual(h.sent('profileSet').map((c) => c.payload), [{ team_id: TEAM, avatar_icon: 'fox', avatar_color: 'coral' }]);

  // Explicit null on team row does NOT fall back to stale roster avatar after reset (Finding #2).
  const hReset = harness({
    host: NONE,
    teams: [snapshot({ team_id: TEAM, display_name: 'Maya', label: 'Desktop', avatar_icon: null, avatar_color: null })],
    answers: {
      members: { ok: true, team: { team_id: TEAM, name: 'Studio' }, members: [{ member_id: 'member_owner', display_name: 'Maya', role: 'owner', state: 'active', avatar_icon: 'fox', avatar_color: 'coral' }] },
    },
  });
  t.after(hReset.restore);
  await flush();
  const resetBtnHtml = hReset.q(`[data-team-action="profile-avatar-toggle"][data-team-id="${TEAM}"]`).innerHTML;
  assert.doesNotMatch(resetBtnHtml, /data-icon="fox"/);
  assert.doesNotMatch(resetBtnHtml, /data-color="coral"/);

  // 4. Board presence cursor honors member's chosen avatar_color (coral -> hue 4), falls back when unset.
  const layer = doc.createElement('div');
  const rootEl = doc.createElement('div');
  doc.body.appendChild(layer);
  doc.body.appendChild(rootEl);
  let presenceCb = null;
  let boardState = { cursors: [], holds: [] };
  const source = {
    scope: { teamId: 'team_1' },
    presence: {
      subscribe(cb) { presenceCb = cb; return () => {}; },
      get() { return boardState; },
      sendCursor() {},
    },
  };
  const pres = boardPresence.createTeamPresence({
    ctx: {
      document: doc,
      rootEl,
      getTeamSource: () => source,
      getOpenBoardId: () => 'board_1',
      canvas: { surface: { layer, getView: () => ({ zoom: 1 }) } },
      editor: { onChange: () => () => {} },
    },
    windowRef: win,
    jt: (_k, d) => d,
    data: {
      selfId: () => 'member_self',
      nameOrFormer: (id) => (id === 'member_coral' ? 'Maya' : 'Sam'),
      iso: (s) => s,
      ctxOf: () => ({
        roster: [
          { member_id: 'member_coral', display_name: 'Maya', avatar_color: 'coral' },
          { member_id: 'member_plain', display_name: 'Sam', avatar_color: null },
        ],
      }),
    },
  });
  pres.sync();
  boardState = {
    cursors: [
      { member_id: 'member_coral', x: 10, y: 20 },
      { member_id: 'member_plain', x: 30, y: 40 },
    ],
    holds: [],
  };
  presenceCb();
  const cursors = [...layer.querySelectorAll('.board-team-cursor')];
  assert.equal(cursors.length, 2);
  assert.equal(cursors[0].getAttribute('data-hue'), String(avatars.colorIndex('coral')), 'coral maps to data-hue 4');
  pres.dispose();
});

test('D1 B: Team Overview People "Change icon" opens modal for owners and members, saves via profileSet, retains draft on error, and disables offline', async (t) => {
  // 1. Owner flow: button appears on self row in Overview People only (not peers, not left sidebar).
  const h = harness({
    show: false,
    host: hostState(),
    teams: [snapshot({ avatar_icon: 'ghost', avatar_color: 'emerald' })],
    answers: {
      members: { ok: true, members: ROSTER },
      chatOverview: overview({
        members: [
          chatMember(OV_ME, 'Olive Owner', { role: 'owner', avatar_icon: 'ghost', avatar_color: 'emerald' }),
          chatMember(DOT, 'Dot', { avatar_icon: 'fox', avatar_color: 'indigo' }),
        ],
      }),
    },
  });
  t.after(h.restore);
  h.showTab();
  await flush();
  h.view.click('[data-team-tab-action="overview"]');
  await flush();

  const peopleSec = h.view.q('[data-ov-sec="people"]');
  const editBtns = [...peopleSec.querySelectorAll('[data-team-action="ov-avatar"]')];
  assert.equal(editBtns.length, 1, 'exactly one Change icon button on own Overview People row');
  assert.equal(editBtns[0].closest('[data-ov-key]').dataset.ovKey, OV_ME);
  assert.equal(h.view.q('.team-people [data-team-action="ov-avatar"]'), null, 'left sidebar People has no inline Change icon button');

  // Open modal, verify tray renders flush (--modal) with current saved ghost/emerald and Save disabled until changed.
  editBtns[0].click();
  await flush();
  const dialog = h.modal('[role="dialog"]');
  assert.ok(dialog, 'Overview chat icon modal opens');
  assert.ok(dialog.querySelector('.team-avatar-tray--modal'), 'uses flush modal tray');
  assert.equal(h.modal('[data-step-modal-action="avatar-save"]').disabled, true, 'Save disabled when unchanged');

  // Pick a new icon & color -> preview updates & Save enables; Cancel discards without calling profileSet.
  h.modal('[data-team-action="profile-avatar-icon"][data-icon="rocket"]').click();
  h.modal('[data-team-action="profile-avatar-color"][data-color="cyan"]').click();
  assert.equal(h.modal('[data-step-modal-action="avatar-save"]').disabled, false, 'Save enabled once changed');
  assert.ok(h.modal('.team-avatar-tray__preview .team-avatar[data-icon="rocket"][data-color="cyan"]'));
  h.modal('[data-step-modal-action="cancel"]').click();
  await flush();
  assert.equal(h.modal(), null, 'Cancel closes modal');
  assert.equal(h.sent('profileSet').length, 0, 'Cancel sends nothing');

  // Reopen, pick owl + violet, Reset to initial, then Save -> sends explicit null/null.
  h.view.q('[data-ov-sec="people"] [data-team-action="ov-avatar"]').click();
  await flush();
  h.modal('[data-team-action="profile-avatar-reset"]').click();
  assert.equal(h.modal('[data-step-modal-action="avatar-save"]').disabled, false, 'Reset enables Save');
  h.modal('[data-step-modal-action="avatar-save"]').click();
  await flush();
  assert.equal(h.modal(), null, 'Save closes modal on success');
  assert.deepEqual(h.sent('profileSet').map((c) => c.payload), [{ team_id: TEAM, avatar_icon: null, avatar_color: null }]);

  // 2. Non-owner read-only member can ALSO open and save from Overview; failed save keeps draft + shows note.
  let failOnce = true;
  const memberHarness = harness({
    show: false,
    host: NONE,
    teams: [memberTeam({ role: 'read_only', avatar_icon: null, avatar_color: null })],
    answers: {
      members: { ok: true, members: ROSTER.filter((m) => m.state === 'active').map(({ devices: _d, ...m }) => m) },
      chatOverview: overview({
        members: [
          chatMember(OV_ME, 'Olive Owner', { role: 'owner' }),
          chatMember(DOT, 'Dot', { role: 'read_only' }),
        ],
      }),
      profileSet: () => {
        if (failOnce) { failOnce = false; return { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_offline' } }; }
        return { ok: true };
      },
    },
  });
  t.after(memberHarness.restore);
  memberHarness.showTab();
  await flush();
  memberHarness.view.click('[data-team-tab-action="overview"]');
  await flush();
  const memberEdit = memberHarness.view.q('[data-ov-sec="people"] [data-team-action="ov-avatar"]');
  assert.ok(memberEdit && !memberEdit.disabled, 'read-only member can change own icon in Overview');
  memberEdit.click();
  await flush();
  memberHarness.modal('[data-team-action="profile-avatar-icon"][data-icon="cat"]').click();
  memberHarness.modal('[data-team-action="profile-avatar-color"][data-color="amber"]').click();
  memberHarness.modal('[data-step-modal-action="avatar-save"]').click();
  await flush();
  assert.ok(memberHarness.modal('[role="dialog"]'), 'failed save keeps modal open');
  assert.ok(memberHarness.modal('.team-set-note'), 'failed save displays error note');
  assert.ok(memberHarness.modal('.team-avatar-tray__preview .team-avatar[data-icon="cat"][data-color="amber"]'), 'draft preserved for retry');
  // Retry succeeds and closes.
  memberHarness.modal('[data-step-modal-action="avatar-save"]').click();
  await flush();
  assert.equal(memberHarness.modal(), null, 'retry closes modal on success');
  assert.deepEqual(memberHarness.sent('profileSet')[1].payload, { team_id: TEAM_OTHER, avatar_icon: 'cat', avatar_color: 'amber' });

  // 3. Going offline keeps "Change icon" visible and disabled with explanation (disabled, not hidden).
  memberHarness.listeners.state({ teams: [memberTeam({ role: 'read_only', state: 'offline', since: Date.now() })] });
  await flush();
  const offBtn = memberHarness.view.q('[data-ov-sec="people"] [data-team-action="ov-avatar"]');
  assert.ok(offBtn, 'offline team keeps Change icon visible (disabled, not hidden)');
  assert.equal(offBtn.disabled, true);
  assert.match(offBtn.getAttribute('title') || '', /Connect to the team to change this/);
});
