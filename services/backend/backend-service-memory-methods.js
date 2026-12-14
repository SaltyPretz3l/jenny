/* services/backend/backend-service-memory-methods.js - BackendService methods for memory (approved/pending memories, the Settings > Memory page and the policy epoch).
 *
 * Installed on BackendService.prototype via installPrototypeMethods so the class
 * surface (and test stubs on prototypes or instances) stays unchanged.
 */
const { bindServiceDelegates } = require('../shared/install-prototype-methods');
const memory = require('./backend-memory');
const memorySettings = require('./backend-memory-settings');

const memoryMethods = {
  ...bindServiceDelegates({
    getMemoryStatus: memory.getMemoryStatus,
    saveMemoryForSession: memory.saveMemoryForSession,
    listApprovedMemories: memory.listApprovedMemories,
    listPendingMemories: memory.listPendingMemories,
    updateApprovedMemory: memory.updateApprovedMemory,
    deleteApprovedMemory: memory.deleteApprovedMemory,
    deletePendingMemory: memory.deletePendingMemory,
    acceptPendingMemory: memory.acceptPendingMemory,
    // Settings > Memory page (row 58 W4); each takes one `{ projectId, ... }` request.
    listArchivedMemories: memorySettings.listArchivedMemories,
    restoreArchivedMemory: memorySettings.restoreArchivedMemory,
    eraseMemory: memorySettings.eraseMemory,
    clearForgottenMemories: memorySettings.clearForgottenMemories,
    listMemoryOperations: memorySettings.listMemoryOperations,
    setMemoryAlwaysOn: memorySettings.setMemoryAlwaysOn,
    exportMemoriesMarkdown: memorySettings.exportMemoriesMarkdown,
    undoApprovedMemoryChange: memory.undoApprovedMemoryChange,
    undoMemoryOperation: memory.undoMemoryOperation,
    archiveProjectMemories: memory.archiveProjectMemories,
    purgeSessionMemories: memory.purgeSessionMemories,
    clearMemorySuppressions: memory.clearMemorySuppressions,
    recallApprovedMemories: memory.recallApprovedMemories,
  }, { async: true }),
  // Memory policy epoch (row 58 W1): in-process, monotonic, starts at 0.
  ...bindServiceDelegates({
    memoryPolicyEpoch: memory.memoryPolicyEpoch,
    bumpMemoryPolicyEpoch: memory.bumpMemoryPolicyEpoch,
  }),
};

module.exports = { memoryMethods };
