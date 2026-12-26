'use strict';

// A team member's share of the staged attachment pool, so one member cannot fill the pool for everyone else
// (JB-232). The share is the global caps divided by the most live members a team may have (8, including the
// owner), so even a full team's shares fit the pool together and no member can be starved by the others
// (JB-276); 8 MiB still holds the largest staged image (4 MiB). Records without a member (the single-owner host)
// fall under the global caps in asset-commands.js alone.
// The sources: LIMITS.MAX_LIVE_MEMBERS in server/team/member-schema.js, and MAX_RECORDS and MAX_TOTAL_BYTES in
// asset-commands.js (which imports this file, so the values are restated; tests/server/files-assets.test.js pins
// that the shares add up to the pool).
const TEAM_MAX_MEMBERS = 8;
const MEMBER_MAX_RECORDS = 128 / TEAM_MAX_MEMBERS;
const MEMBER_MAX_BYTES = (64 * 1024 * 1024) / TEAM_MAX_MEMBERS;

/** True when `member` may stage `addBytes` more on top of their own records in `current`. */
function memberHasRoom(current, member, addBytes) {
  const own = current.filter((record) => record.member_id === member);
  return own.length < MEMBER_MAX_RECORDS
    && own.reduce((total, record) => total + record.size_bytes, 0) + addBytes <= MEMBER_MAX_BYTES;
}

/**
 * The records that still count against the pool: a revoked member's staged files stop counting at once instead
 * of holding room until they expire (JB-276). `isActiveMember` is the team host's live membership check; without
 * one (the single-owner host) every record counts.
 */
function countedRecords(current, isActiveMember) {
  if (typeof isActiveMember !== 'function') return current;
  return current.filter((record) => !record.member_id || isActiveMember(record.member_id) === true);
}

module.exports = { MEMBER_MAX_BYTES, MEMBER_MAX_RECORDS, TEAM_MAX_MEMBERS, countedRecords, memberHasRoom };
