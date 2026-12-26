'use strict';

/* services/tools/desktop-registry-options.js - which Electron-owned tools the desktop registers for
 * a set of effective feature flags. The desktop composition and the headless qualification host
 * (scripts/eval/core_qualification/) both read it, so the suite tests the tool list the app has. */

function desktopRegistryOptions(flags, { worktreeEnabled = false, platform = process.platform } = {}) {
  const primaryChat = flags.primary_chat !== false;
  const toolsTerminalEnabled = flags.terminal_tools !== false;
  return {
    toolsWorktreeEnabled: worktreeEnabled === true,
    toolsAutomationsEnabled: flags.tools_automations_enabled === true,
    toolsWorkspacePresentEnabled: flags.tools_workspace_present_enabled === true,
    toolsPreviewTestEnabled: flags.tools_preview_test_enabled === true,
    toolsVerifyEnabled: flags.tools_verify_enabled === true,
    toolsBrowserUseEnabled: flags.tools_browser_use_enabled === true,
    toolsRunViewEnabled: flags.tools_run_view_enabled === true && flags.live_run_view !== false, // row 197
    toolsComputerUseEnabled: flags.tools_computer_use_enabled === true && platform === 'win32', // row 196
    toolsImageGenerateEnabled: flags.tools_image_generate_enabled === true,
    toolsHomeEnabled: flags.tools_home_enabled === true,
    toolsNextStepEnabled: flags.tools_next_step_enabled === true,
    toolsTaskBoardEnabled: flags.tools_task_board_enabled === true,
    toolsProjectNotesEnabled: flags.tools_project_notes_enabled === true,
    toolsConversationsEnabled: flags.memory_v2_enabled === true,
    // Rows 69 / 88 / 94 / 85: declared in feature-flags.js, default on; JENNY_ENABLE_TOOLS_SESSION_DIRECTORY_ENABLED=0 / JENNY_ENABLE_PRIMARY_SETTINGS_WRITES=0 / JENNY_ENABLE_PRIMARY_CHAT_MANAGE=0 / JENNY_ENABLE_PRIMARY_CHAT_PLACEMENT=0 / JENNY_ENABLE_PRIMARY_SCHEDULED_CHECKS=0 turn them off.
    toolsSessionDirectoryEnabled: flags.tools_session_directory_enabled !== false,
    toolsPrimarySettingsEnabled: flags.primary_settings_writes !== false,
    toolsPrimaryChatManageEnabled: flags.primary_chat_manage !== false,
    toolsPrimaryChatPlacementEnabled: flags.primary_chat_placement !== false && primaryChat,
    toolsPrimaryAppViewEnabled: flags.primary_app_view !== false && primaryChat,
    toolsPrimaryChatExportEnabled: flags.primary_chat_export !== false && primaryChat,
    toolsTerminalEnabled,
    toolsTerminalRunEnabled: toolsTerminalEnabled && primaryChat,
    toolsPrimarySchedulesEnabled: flags.primary_scheduled_checks !== false && primaryChat,
    toolsPrimaryDigestsEnabled: flags.primary_digests === true && primaryChat, // row 86: default off
  };
}

module.exports = { desktopRegistryOptions };
