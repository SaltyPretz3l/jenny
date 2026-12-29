'use strict';

// A project's files and what is done with them from a phone (rows 229 and 277, Wave 4), made together so the runtime
// names them once: reading, changing, Git, the terminal, what Jenny made, and undoing her edits. They share one boundary
// (remote-files-place.js), and a change by one is seen by the next find.
const { createRemoteFilesPlace } = require('./remote-files-place');
const { createRemoteFilesAdapter } = require('./remote-files-adapter');
const { createRemoteFilesEditAdapter } = require('./remote-files-edit-adapter');
const { createRemoteGitAdapter } = require('./remote-git-adapter');
const { createRemoteTerminalAdapter } = require('./remote-terminal-adapter');
const { createRemoteArtifactsAdapter } = require('./remote-artifacts-adapter');
const { createRemoteUndoAdapter } = require('./remote-undo-adapter');

function createRemoteCodeAdapters({ backendService, sessionAccess, assets, isFilesEnabled = () => true, onRightsLost } = {}) {
  const files = createRemoteFilesPlace({ backendService, sessionAccess, isEnabled: isFilesEnabled });
  const reading = createRemoteFilesAdapter({ backendService, sessionAccess, files });
  const onChanged = reading.changed;
  const git = createRemoteGitAdapter({ backendService, files, onChanged, onRightsLost });
  const terminal = createRemoteTerminalAdapter({ backendService, files });
  const parts = [
    reading, git, terminal,
    createRemoteFilesEditAdapter({ backendService, files, assets, onChanged }),
    createRemoteArtifactsAdapter({ backendService, sessionAccess, assets }),
    createRemoteUndoAdapter({ backendService, files, onChanged }),
  ];
  return Object.freeze({
    handlers: Object.freeze(Object.assign({}, ...parts.map((part) => part.handlers))),
    // At once, with the sockets: a terminal and a Git step never outlive Remote Control.
    dispose() {
      terminal.dispose();
      git.dispose();
      reading.dispose();
    },
    idle: () => terminal.idle(),
  });
}

module.exports = { createRemoteCodeAdapters };
