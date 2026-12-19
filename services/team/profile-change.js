'use strict';

// Row 170: once the host accepted `profileSet`, the saved record of that team takes the sent display name and/or
// label, then the live record the manager holds (the one adoptDevice handed over), then the state is pushed so the
// team row shows the new names at once. As for the label repair (team-service.js `repairLabel`): a refusal changes
// nothing, a failed write changes nothing in memory and leaves the answer ok, and no name is logged.

const { isAvatarColor, isAvatarIcon } = require('../../shared/team-avatar-constants');

const TEXT_FIELDS = Object.freeze(['display_name', 'label']);

// `held`: the manager that answered is still the team's and no removal of it runs. `save(record)` answers
// saveClientFile's result. Answers true when the record was written.
function keepProfile(answer, sent, { own, held, save, log, push }) {
  if (!answer || answer.ok !== true || !held) return false;
  if (!own) {
    log('WARN', 'team.profile.unsaved', { reason: 'team_record_unavailable' });
    return false;
  }
  const changes = {};
  for (const field of TEXT_FIELDS) {
    if (typeof sent?.[field] === 'string') changes[field] = sent[field].normalize('NFC');
  }
  if (sent && Object.hasOwn(sent, 'avatar_icon') && isAvatarIcon(sent.avatar_icon)) changes.avatar_icon = sent.avatar_icon;
  if (sent && Object.hasOwn(sent, 'avatar_color') && isAvatarColor(sent.avatar_color)) changes.avatar_color = sent.avatar_color;
  const sameValue = (field, next) => (field === 'avatar_icon' || field === 'avatar_color'
    ? (own[field] ?? null) === (next ?? null) : own[field] === next);
  if (Object.keys(changes).every((field) => sameValue(field, changes[field]))) return false;
  const nextRecord = { ...own, ...changes };
  if (nextRecord.avatar_icon === null) delete nextRecord.avatar_icon;
  if (nextRecord.avatar_color === null) delete nextRecord.avatar_color;
  let saved;
  try { saved = save(nextRecord); } catch { saved = null; }
  if (!saved || saved.ok !== true) {
    log('WARN', 'team.client_file.write_failed', { team_id: own.team_id, reason: saved?.reason || 'none' });
    return false;
  }
  Object.assign(own, changes);
  if (own.avatar_icon === null) delete own.avatar_icon;
  if (own.avatar_color === null) delete own.avatar_color;
  push();
  return true;
}

module.exports = { keepProfile };
