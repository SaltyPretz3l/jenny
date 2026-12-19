'use strict';

// Row 170: a member changes their own display name, the label of the device the request came from, or both.
// The caller's member id and device id come from the authenticated connection, never from a payload, so no one
// (the owner included) changes another member's name or another device's label here. The store commits it like
// every transition in member-transitions.js, which exports it from the table the store uses.

const { refuse, activeActor, nameIsFree } = require('./transition-common');
const { isInputText } = require('./member-schema');
const { isAvatarColor, isAvatarIcon } = require('../../shared/team-avatar-constants');

const normalized = (value) => (typeof value === 'string' ? value.normalize('NFC') : value);

function changeProfile(doc, input) {
  const checked = activeActor(doc, input.actorMemberId);
  if (!checked.ok) return checked;
  const member = checked.actor;
  const displayName = normalized(input.displayName);
  const label = normalized(input.label);
  const avatarIcon = input.avatarIcon;
  const avatarColor = input.avatarColor;
  if (displayName !== undefined && !isInputText(displayName)) return refuse('invalid', 'team_display_name_invalid');
  if (label !== undefined && !isInputText(label)) return refuse('invalid', 'team_label_invalid');
  if (avatarIcon !== undefined && !isAvatarIcon(avatarIcon)) return refuse('invalid', 'team_avatar_invalid');
  if (avatarColor !== undefined && !isAvatarColor(avatarColor)) return refuse('invalid', 'team_avatar_invalid');
  const nameChanged = displayName !== undefined && displayName !== member.display_name;
  if (nameChanged && !nameIsFree(doc, displayName, member.member_id)) return refuse('conflict', 'team_display_name_taken');
  const iconChanged = avatarIcon !== undefined && avatarIcon !== member.avatar_icon;
  const colorChanged = avatarColor !== undefined && avatarColor !== member.avatar_color;
  let device = null;
  if (label !== undefined) {
    device = doc.devices.find((entry) => entry.device_id === input.actorDeviceId);
    // A device that is not the caller's, or not active, reads like one that does not exist (as in revokeDevice).
    if (!device || device.member_id !== member.member_id || device.state !== 'active') {
      return refuse('forbidden', 'team_not_found');
    }
  }
  const labelChanged = device !== null && device.label !== label;
  const profileChanged = nameChanged || iconChanged || colorChanged;
  if (!profileChanged && !labelChanged) return { ok: true, noop: true, result: { changed: false, profileChanged: false } };
  if (nameChanged) member.display_name = displayName;
  if (iconChanged) member.avatar_icon = avatarIcon;
  if (colorChanged) member.avatar_color = avatarColor;
  if (labelChanged) device.label = label;
  return {
    ok: true,
    audit: [{
      kind: 'member_profile_changed',
      actor_member_id: member.member_id,
      subject_member_id: member.member_id,
      subject_device_id: labelChanged ? device.device_id : null,
      name: nameChanged ? displayName : null,
      detail: [
        nameChanged ? 'name' : null,
        labelChanged ? 'label' : null,
        iconChanged ? 'icon' : null,
        colorChanged ? 'color' : null,
      ].filter(Boolean).join(','),
    }],
    event: null,
    result: {
      changed: true,
      profileChanged,
      profile: {
        member_id: member.member_id,
        display_name: member.display_name,
        avatar_icon: member.avatar_icon,
        avatar_color: member.avatar_color,
      },
    },
  };
}

module.exports = { changeProfile };
