'use strict';

// Row 225 (Team project import): the IPC tables of the import, the linked folder and its update, the owner's
// storage preset, and the project path check, split from ipc-methods.js (which spreads them in).
//
//   importPlan { project_id }: an import's preview; the folder is picked in main, nothing is sent.
//   importStart { project_id, token, leave_out, skip }: the previewed import, with the preview's token, the choice and the
//     top folders left out by name ('' for the files at the top).
//   projectLink / projectUnlink { project_id }: what this PC remembers of the folder a project came from.
//   projectLinkStatus { project_id }: row 256, whether that folder and the team still match (the quick check; local side
//     offline, the team's change history when online; never the file listing).
//   updatePlan { project_id } / updateStart { project_id, token }: the one-way update from that folder.
//   hostStorage { preset }: the owner's project storage preset (host/host-storage.js); never a host operation.
//
// `projectPath`: a path relative to the project that passes the host's upload path rules. `.github` and `.vscode`
// pass here (wave 4: a project may carry them, and main does not know which); the host decides.

const { CARRIABLE_KEYS, isOpenPath } = require('../../server/team/path-segments');
const { isStorageName } = require('../../server/team/storage-presets');

const projectPath = (value) => isOpenPath(value, CARRIABLE_KEYS);
const { isSkip } = require('./project-links');
const token = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value);

/** The tables, over the shared project field group of ipc-methods.js. */
function importTables({ PROJECT }) {
  return {
    projectPath,
    methods: {
      importPlan: { fields: { ...PROJECT } },
      importStart: { fields: { ...PROJECT, token, leave_out: (value) => typeof value === 'boolean', skip: isSkip } },
      projectLink: { fields: { ...PROJECT } },
      projectLinkStatus: { fields: { ...PROJECT } },
      projectUnlink: { fields: { ...PROJECT } },
      updatePlan: { fields: { ...PROJECT } },
      updateStart: { fields: { ...PROJECT, token } },
    },
    hostMethods: { hostStorage: { fields: { preset: isStorageName } } },
    operations: Object.freeze({
      importPlan: 'team.project.upload.begin', // local: reads the picked folder, sends nothing
      importStart: 'team.project.upload.begin', // local: the same upload, in parts
      projectLink: null, // local: this PC's own record
      // Local walk of the linked folder; when the team is online it also reads the change history (one or more list calls,
      // never the file listing), so it names that operation as updatePlan names the listing it reads.
      projectLinkStatus: 'team.project.changes.list',
      projectUnlink: null,
      updatePlan: 'team.project.download.manifest', // local: reads the listing and the folder, sends nothing
      updateStart: 'team.project.upload.begin', // local: merge uploads, then PUT .../files/single per changed file
    }),
  };
}

module.exports = { importTables, projectPath };
