'use strict';

// Row 214 S6: where a command ran when its always-allow was given. A grant applies only there.
const GRANT_PROTECTIONS = Object.freeze(['host', 'copy', 'synced']);

// A grant that can let a command run: run_command itself, or a grant on every tool.
function grantCoversCommands(toolName) {
  return toolName === '*' || toolName === 'run_command' || String(toolName || '').startsWith('run_command:');
}

// What a grant's id is made from. A host grant keeps the id it had before protections were recorded.
function grantIdScope(toolName, match, authority, protection) {
  return { tool_name: toolName, match, authority,
    ...(grantCoversCommands(toolName) && protection !== 'host' ? { protection } : {}) };
}

// v2 -> v3, in place: a command grant made before protections were recorded is taken to have been given
// under the protection the profile has now, so nothing changes on the day of the upgrade. Outside the host
// it takes the id a new grant given there gets: its old id is the one a later host grant for the same
// command would be given. Review history follows the new id, and a second grant of the same reach is dropped.
function stampLegacyGrants(document, protection, stableId) {
  const renamed = new Map();
  const taken = new Set(document.scoped_grants.map((grant) => grant?.id));
  document.scoped_grants = document.scoped_grants.filter((grant) => {
    if (!grant || typeof grant !== 'object' || !grantCoversCommands(grant.tool_name)
      || Object.hasOwn(grant, 'protection')) return true;
    grant.protection = protection;
    if (protection === 'host') return true;
    const id = stableId('grant', grantIdScope(grant.tool_name, grant.match, grant.authority, protection));
    renamed.set(grant.id, id);
    if (taken.has(id)) return false;
    taken.add(id);
    grant.id = id;
    return true;
  });
  for (const record of Array.isArray(document.review_history) ? document.review_history : []) {
    if (record && renamed.has(record.scoped_grant_id)) record.scoped_grant_id = renamed.get(record.scoped_grant_id);
  }
}

module.exports = { GRANT_PROTECTIONS, grantCoversCommands, grantIdScope, stampLegacyGrants };
