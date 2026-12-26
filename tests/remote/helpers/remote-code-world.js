'use strict';

// The file, Git, terminal and undo commands over a real folder, for one chat and one project bound to it (row 277, Wave 4).
const { createRemoteAssets } = require('../../../services/remote/remote-assets');
const { createSessionAccess } = require('../../../services/remote/remote-session-access');
const { createRemoteFilesPlace } = require('../../../services/remote/remote-files-place');
const { createDeviceActor } = require('../../../services/remote/remote-policy');
const { WorkspaceGitService } = require('../../../services/workspace-git-service');

const PHONE = createDeviceActor({ deviceId: `rdev_${'A'.repeat(16)}`, label: 'iPhone', transport: 'loopback_https', sessionEpoch: 'e1' });
const OTHER = createDeviceActor({ deviceId: `rdev_${'B'.repeat(16)}`, label: 'Tablet', transport: 'loopback_https', sessionEpoch: 'e1' });

function codeWorld(root, { messages = [], trash = async () => {} } = {}) {
  const state = { enabled: true, revision: 1, messages, trashed: [], openRoot: root, chats: new Map([['s1', { id: 's1', title: 'Chat', project_id: 'p1' }]]) };
  const authorities = new Map();
  const capture = (id) => {
    if (id !== 'p1') throw Object.assign(new Error('gone'), { code: 'CMP-PROJECT-0002' });
    if (!authorities.has(state.revision)) {
      authorities.set(state.revision, Object.freeze({ project_id: 'p1', root_path: root, root_id: 'root_1', root_revision: state.revision }));
    }
    return authorities.get(state.revision);
  };
  const backendService = {
    featureFlags: {},
    configService: { getToolsWorkspaceRoot: () => state.openRoot },
    sessionStore: { getSessionSummary: (id) => state.chats.get(id) || null, listSessions: () => [...state.chats.values()] },
    projectAuthority: {
      captureSession: () => capture('p1'), captureProject: capture,
      requireCurrent: (authority) => { if (authority.root_revision !== state.revision) throw new Error('stale'); return authority; },
    },
    getSessionMessages: async () => ({ data: state.messages }),
    discardFile: async (target) => { await trash(target); state.trashed.push(target); },
    resolveProjectWorkspaceServices: () => ({
      workspaceGitService: new WorkspaceGitService({
        configService: { getToolsWorkspaceRoot: () => root }, featureFlagProvider: () => ({ workspace_git: true }), logger() {},
        trashItemImpl: (target) => backendService.discardFile(target),
      }),
    }),
  };
  const sessionAccess = createSessionAccess({ backendService });
  const assets = createRemoteAssets({ backendService, isVisibleSession: (id) => sessionAccess.isVisible(id) });
  const files = createRemoteFilesPlace({ backendService, sessionAccess, isEnabled: () => state.enabled });
  const wordOf = async (run) => { try { return await run(); } catch (err) { if (!err.reason) throw err; return `${err.reason}/${err.detail}`; } };
  return { state, backendService, sessionAccess, assets, files, wordOf };
}

module.exports = { OTHER, PHONE, codeWorld };
