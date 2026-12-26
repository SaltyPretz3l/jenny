'use strict';

// What a phone with Full control adds to the team conversations (row 277, Wave 5), made together so the runtime names
// them once. Each goes through the team proxy's one door (remote-team-proxy.js) with its own closed list of methods.
const { createRemoteTeamAdmin } = require('./remote-team-admin');
const { createRemoteTeamTickets } = require('./remote-team-tickets');
const { createRemoteTeamBoards } = require('./remote-team-boards');
const { createRemoteTeamFiles } = require('./remote-team-files');

function createRemoteTeamAdapters({ door, assets } = {}) {
  if (!door || !assets) throw new TypeError('the team adapters need the team door and the assets');
  const parts = [createRemoteTeamAdmin, createRemoteTeamTickets, createRemoteTeamBoards, createRemoteTeamFiles];
  return Object.freeze({ handlers: Object.freeze(Object.assign({}, ...parts.map((create) => create({ door, assets })))) });
}

module.exports = { createRemoteTeamAdapters };
