'use strict';

// Row 223 Phase 6 on the desktop client: the Changes tab's three project methods, each one host operation, checked in
// main before anything is sent (the host's own bounds, server/api-contract.js `team.project.changes.*` and
// `team.project.files.write`):
//   projectChangesList { project_id, scope: 'session'|'project', session_id?, snapshot_id?, before? }
//     (session_id only with the 'session' scope, and then required; snapshot_id and before never together)
//   projectChangeRevert { project_id, snapshot_id }
//   projectFileWrite { project_id, path, text, expected_sha256 } (text at most 512 KiB of UTF-8, no NUL; a null hash is a new file)
//   projectFileUpload { project_id, path, bytes, replace } (local: 1 byte to 64 MiB through PUT .../files/single,
//     transfer-single.js; `replace` false: the file must not exist yet)
// The host decides who may do what and whether the file may be written.

const { isSessionId } = require('../../server/team/ids');
const { LIMITS } = require('../../server/team/collab-contract');

const SNAPSHOT_ID = /^snap_[0-9A-HJKMNP-TV-Z]{26}$/u;
const SHA = /^[a-f0-9]{64}$/u;

const isSnapshotId = (value) => typeof value === 'string' && SNAPSHOT_ID.test(value);
const isSha = (value) => typeof value === 'string' && SHA.test(value);
const wellFormed = (value) => typeof value.isWellFormed !== 'function' || value.isWellFormed();
// Any text file content: tabs and line breaks are fine, NUL is not. The host's bound is in bytes of UTF-8; a string
// longer than the byte bound in UTF-16 units is refused before it is measured.
const fileText = (value) => typeof value === 'string' && value.length <= LIMITS.INLINE_EDIT_MAX_BYTES && wellFormed(value)
  && !value.includes('\u0000') && Buffer.byteLength(value, 'utf8') <= LIMITS.INLINE_EDIT_MAX_BYTES;

/** The IPC tables, over the shared project field group of ipc-methods.js (`PROJECT`), its project path check and its byte check. */
function changesTables({ PROJECT, projectPath, isByteContainer }) {
  const fileBytes = (value) => isByteContainer(value) && value.byteLength <= LIMITS.SINGLE_FILE_MAX_BYTES;
  return {
    methods: {
      projectChangesList: {
        fields: { ...PROJECT, scope: (value) => value === 'session' || value === 'project', session_id: isSessionId, snapshot_id: isSnapshotId, before: isSnapshotId },
        optional: ['session_id', 'snapshot_id', 'before'],
        exclusive: [['snapshot_id', 'before']],
        refine: (value) => (value.scope === 'session') === (value.session_id !== undefined),
      },
      projectChangeRevert: { fields: { ...PROJECT, snapshot_id: isSnapshotId } },
      projectFileWrite: { fields: { ...PROJECT, path: projectPath, text: fileText, expected_sha256: (value) => value === null || isSha(value) } },
      projectFileUpload: { fields: { ...PROJECT, path: projectPath, bytes: fileBytes, replace: (value) => typeof value === 'boolean' } },
    },
    operations: Object.freeze({
      projectChangesList: 'team.project.changes.list',
      projectChangeRevert: 'team.project.changes.revert',
      projectFileWrite: 'team.project.files.write',
      projectFileUpload: 'team.project.files.write', // local: PUT .../files/single (team-projects.js sends it to the transfers)
    }),
  };
}

module.exports = { changesTables, isSha, isSnapshotId };
