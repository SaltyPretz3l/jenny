'use strict';

// The one list of the channel kinds that carry a profile (a name, a topic, a creator and change records): the team
// channel, a custom channel and a project's sub-channel. The overview rows, the channel header reads and `updateChannel`
// all take their profile from exactly these; the other kinds (a project's main channel, a direct message) have none.

const PROFILE_KINDS = new Set(['team', 'channel', 'project_sub']);

module.exports = { PROFILE_KINDS };
