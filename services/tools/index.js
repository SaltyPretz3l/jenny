'use strict';

const { ToolRegistry } = require('./tool-registry');
const { ToolPathPolicy } = require('./tool-path-policy');
const { ToolPermissionStore } = require('./tool-permission-store');
const { ToolExecutor } = require('./tool-executor');
const { withManifestSchema } = require('./tool-manifest-index');

const jennyStatusTool = require('./builtin/jenny-status-tool');
const worktreeListTool = require('./builtin/worktree-list-tool');
const worktreeCreateTool = require('./builtin/worktree-create-tool');
const worktreeSelectTool = require('./builtin/worktree-select-tool');
const worktreeDeleteTool = require('./builtin/worktree-delete-tool');
const automationListTool = require('./builtin/automation-list-tool');
const workspacePresentTool = require('./builtin/workspace-present-tool');
const previewTestTool = require('./builtin/preview-test-tool');
const verifyTool = require('./builtin/verify-tool');
const homeTool = require('./builtin/home-tool');
const taskBoardTool = require('./builtin/task-board-tool');
const projectNotesTool = require('./builtin/project-notes-tool');
const { conversationsRecentTool, conversationOpenTool, conversationsSearchTool } = require('./builtin/conversations-tool');
const exitPlanModeTool = require('./builtin/exit-plan-mode-tool');
const askUserTool = require('./builtin/ask-user-tool');
const suggestNextStepTool = require('./builtin/suggest-next-step-tool');
const proposeGitActionTool = require('./builtin/propose-git-action-tool');
const proposeCommandTool = require('./builtin/propose-command-tool');
const proposeSessionTool = require('./builtin/propose-session-tool');
const completeSessionHandoffTool = require('./builtin/complete-session-handoff-tool');
const sessionMessageTool = require('./builtin/session-message-tool');
const sessionsListTool = require('./builtin/sessions-list-tool');
const sessionStatusTool = require('./builtin/session-status-tool');
const sessionTranscriptTool = require('./builtin/session-transcript-tool');
const sessionStopTool = require('./builtin/session-stop-tool');
const sessionPrioritizeTool = require('./builtin/session-prioritize-tool');
const settingsGetTool = require('./builtin/settings-get-tool');
const settingsChangeTool = require('./builtin/settings-change-tool');
const chatOrganizeTool = require('./builtin/chat-organize-tool');
const projectCreateTool = require('./builtin/project-create-tool');
const projectsListTool = require('./builtin/projects-list-tool');
const appViewTool = require('./builtin/app-view-tool');
const sessionExportTool = require('./builtin/session-export-tool');
const terminalReadTool = require('./builtin/terminal-read-tool');
const terminalRunTool = require('./builtin/terminal-run-tool');
const chatConfigureTool = require('./builtin/chat-configure-tool');
const scheduleListTool = require('./builtin/schedule-list-tool');
const scheduleChangeTool = require('./builtin/schedule-change-tool');
const awayDigestTool = require('./builtin/away-digest-tool');
const jennyHelpTool = require('./builtin/jenny-help-tool');
const listBuildTargetsTool = require('./builtin/list-build-targets-tool');
const lspTool = require('./builtin/lsp-tool');
const debugReadTool = require('./builtin/debug-read-tool');
const browserTool = require('./builtin/browser-tool');

function createDefaultRegistry(options = {}) {
  const registry = new ToolRegistry();
  registry.registerTool(withManifestSchema(jennyStatusTool));
  registry.registerTool(withManifestSchema(exitPlanModeTool));
  registry.registerTool(withManifestSchema(askUserTool));
  registry.registerTool(withManifestSchema(proposeGitActionTool));
  registry.registerTool(withManifestSchema(proposeCommandTool));
  registry.registerTool(withManifestSchema(proposeSessionTool));
  registry.registerTool(withManifestSchema(require('./builtin/propose-helper-merge-tool'))); // row 286; helper-merge-tool-gate.js decides per turn
  registry.registerTool(withManifestSchema(completeSessionHandoffTool));
  registry.registerTool(withManifestSchema(sessionMessageTool));
  registry.registerTool(withManifestSchema(require('./builtin/message-helper-tool'))); // row 257 Wave 6: helpers only
  // Row 69 W4b: the bundled app guide; flag-less and read-only, so it is always registered.
  registry.registerTool(withManifestSchema(jennyHelpTool));
  // Look again at a picture attached earlier; offered only in a chat that has one (backend/chat-picture-tool-gate.js).
  registry.registerTool(withManifestSchema(require('./builtin/view-picture-tool')));
  // Row 224 B6: read-only, flag-less listing of the project's build, run and test targets.
  registry.registerTool(withManifestSchema(listBuildTargetsTool));
  registry.registerTool(withManifestSchema(debugReadTool)); // row 282; debug-read-tool-gate.js decides per turn
  // Row 224 C8c: read-only language-server questions, answered from the editor's own servers.
  registry.registerTool(withManifestSchema(lspTool));
  if (options.toolsWorktreeEnabled === true) {
    registry.registerTool(withManifestSchema(worktreeListTool));
    registry.registerTool(withManifestSchema(worktreeCreateTool));
    registry.registerTool(withManifestSchema(worktreeSelectTool));
    registry.registerTool(withManifestSchema(worktreeDeleteTool));
  }
  if (options.toolsAutomationsEnabled === true) {
    registry.registerTool(withManifestSchema(automationListTool));
  }
  if (options.toolsWorkspacePresentEnabled === true) {
    registry.registerTool(withManifestSchema(workspacePresentTool));
  }
  if (options.toolsPreviewTestEnabled === true) {
    registry.registerTool(withManifestSchema(previewTestTool));
  }
  if (options.toolsVerifyEnabled === true) {
    registry.registerTool(withManifestSchema(verifyTool));
  }
  // Row 114: the model-driven browser; the caller passes the tools_browser_use_enabled flag.
  if (options.toolsBrowserUseEnabled === true) registry.registerTool(withManifestSchema(browserTool));
  // Row 197: the Live tab's two tools; the caller passes tools_run_view_enabled (and live_run_view).
  if (options.toolsRunViewEnabled === true) {
    registry.registerTool(withManifestSchema(require('./builtin/run-view-look-tool')));
    registry.registerTool(withManifestSchema(require('./builtin/run-view-restart-tool')));
  }
  // Row 196: the real mouse and keyboard; the caller passes tools_computer_use_enabled (Windows only).
  if (options.toolsComputerUseEnabled === true) registry.registerTool(withManifestSchema(require('./builtin/computer-tool')));
  if (options.toolsImageGenerateEnabled === true) {
    registry.registerTool(withManifestSchema(require('./builtin/image-generate-tool')));
  }
  if (options.toolsHomeEnabled === true) {
    registry.registerTool(withManifestSchema(homeTool));
  }
  if (options.toolsNextStepEnabled === true) {
    registry.registerTool(withManifestSchema(suggestNextStepTool));
  }
  if (options.toolsTaskBoardEnabled === true) {
    registry.registerTool(withManifestSchema(taskBoardTool));
  }
  if (options.toolsProjectNotesEnabled === true) {
    registry.registerTool(withManifestSchema(projectNotesTool));
  }
  if (options.toolsConversationsEnabled === true) {
    registry.registerTool(withManifestSchema(conversationsRecentTool));
    registry.registerTool(withManifestSchema(conversationOpenTool));
    registry.registerTool(withManifestSchema(conversationsSearchTool));
  }
  if (options.toolsSessionDirectoryEnabled === true) {
    for (const tool of [sessionsListTool, sessionStatusTool, sessionTranscriptTool, sessionStopTool, sessionPrioritizeTool]) registry.registerTool(withManifestSchema(tool));
  }
  if (options.toolsPrimarySettingsEnabled === true) {
    for (const tool of [settingsGetTool, settingsChangeTool]) registry.registerTool(withManifestSchema(tool));
  }
  if (options.toolsPrimaryChatManageEnabled === true) {
    for (const tool of [chatOrganizeTool, chatConfigureTool]) registry.registerTool(withManifestSchema(tool));
  }
  // Row 94 P2: the caller passes `primary_chat !== false && primary_chat_placement !== false`.
  if (options.toolsPrimaryChatPlacementEnabled === true) {
    for (const tool of [projectCreateTool, projectsListTool]) registry.registerTool(withManifestSchema(tool));
  }
  // Row 94 P3: the caller passes `primary_chat !== false && primary_app_view !== false`.
  if (options.toolsPrimaryAppViewEnabled === true) registry.registerTool(withManifestSchema(appViewTool));
  // Row 94 P4: `primary_chat !== false && primary_chat_export !== false`; the terminal pair needs `terminal_tools !== false`,
  // and terminal_run also the Jenny chat (primary-settings-tool-gate.js denies it to every other chat).
  if (options.toolsPrimaryChatExportEnabled === true) registry.registerTool(withManifestSchema(sessionExportTool));
  if (options.toolsTerminalEnabled === true) registry.registerTool(withManifestSchema(terminalReadTool));
  if (options.toolsTerminalRunEnabled === true) registry.registerTool(withManifestSchema(terminalRunTool));
  if (options.toolsPrimarySchedulesEnabled === true) {
    for (const tool of [scheduleListTool, scheduleChangeTool]) registry.registerTool(withManifestSchema(tool));
  }
  // Row 86: default off; the caller passes `primary_chat !== false && primary_digests === true`.
  if (options.toolsPrimaryDigestsEnabled === true) registry.registerTool(withManifestSchema(awayDigestTool));
  return registry;
}

module.exports = {
  createDefaultRegistry,
  ToolRegistry,
  ToolPathPolicy,
  ToolPermissionStore,
  ToolExecutor,
  withManifestSchema,
};
