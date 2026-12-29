'use strict';

/* services/settings-change-log-ids.js - The settings whose changes may be written to the log (JB-333).
 *
 * The log is a plain file, so a setting is recorded only when it is named here; one that holds a secret must never be.
 * tests/settings-change-log-store.test.js compares this list with renderer/shell/renderer-settings-field-descriptors.js.
 */

const FIELDS = [
  'safetyModeSelect', 'defaultRunModeSelect', 'unattendedGuardMinutesInput', 'autoApproveStreakCapInput',
  'settings-tool-config-imageRead', 'settings-tool-config-fileTools', 'settings-tool-config-richFiles',
  'settings-tool-config-dataset', 'settings-tool-config-web', 'settings-tool-config-pythonRuntime',
  'settings-tool-config-worktree', 'settings-tool-config-subagents', 'settings-tool-config-bash',
  'settings-tool-config-computer', 'settings-tool-config-lsp', 'computerUseMaxStepsPerTurnInput',
  'webSearchProviderSelect', 'webSearchSearxngUrlField', 'commandSandboxEnabled', 'commandSandboxMode',
  'modelStartupLoadToggle', 'chatgptModelsEnabledToggle', 'contextIncludePersonalityToggle',
  'contextIncludeMemoryToggle', 'contextMemoryOptOutToggle', 'contextCompactionToggle', 'compactionPromptField',
  'skillsUserToggle', 'skillsProjectToggle', 'skillsAutoIndexToggle', 'appearanceThemeBundleSelect',
  'appearancePaletteSelect', 'appearanceFollowSystemThemeToggle', 'appearanceTypographySelect',
  'appearanceFontScaleSelect', 'appearanceChatWidthSelect', 'appearanceSurfaceEffectSelect',
  'appearanceComposerHoloToggle', 'appearanceStartupAnimationToggle', 'appearanceTitlebarLoadToggle',
  'appearanceArtifactAutoOpenToggle', 'performanceShowCounterToggle', 'performanceGpuWarningsToggle',
  'appearanceSpellcheckToggle', 'changePicturesToggle', 'promptEnhanceToggle', 'appearanceAppZoomSelect', 'appearanceTeamDensitySelect',
  'uiLanguageSelect', 'use24HourTime', 'transcriptViewDefaultSelect', 'drawingInstructionsSelect',
  'helpersWakeJennyToggle', 'helpersModelResumeToggle', 'helpersWriteToggle', 'helpersMessageToggle', 'helpersWebToggle', 'helpersCommandsToggle',
  'specialistMemoryReviewToggle', 'editorFontSizeSelect', 'editorTabSizeSelect', 'editorRenderWhitespaceSelect',
  'editorRulersSelect', 'editorTerminalScrollbackInput', 'editorTerminalProfileSelect',
  'editorTerminalStartFolderField', 'editorLspProgramCppField', 'editorLspProgramPythonField',
  'editorLspProgramTypescriptField', 'editorLspProgramRustField', 'editorDebugAdapterPythonField',
  'editorDebugAdapterLldbField', 'editorDebugAdapterGdbField', 'editorWordWrapToggle', 'editorMinimapToggle',
  'editorLineNumbersToggle', 'editorFormatOnSaveToggle', 'editorTrimTrailingWhitespaceToggle',
  'editorInsertFinalNewlineToggle', 'editorFontFamilyField', 'editorCursorStyleSelect', 'editorCursorBlinkingSelect',
  'editorSmoothCaretToggle', 'editorFontLigaturesToggle', 'editorInsertSpacesToggle', 'editorDetectIndentationToggle',
  'editorAutoSaveModeSelect', 'editorAutoSaveDelayInput', 'editorBracketPairColorizationToggle',
  'editorIndentGuidesToggle', 'editorStickyScrollToggle', 'editorFoldingToggle', 'editorScrollBeyondLastLineToggle',
  'editorMouseWheelZoomToggle', 'editorInlineBlameToggle', 'homeScratchpadCaptureSelect',
  'homeScratchpadGlobalCaptureToggle', 'notificationsEnabledToggle', 'notificationsBackgroundOnlyToggle',
  'notificationsSoundToggle', 'dictationEnabledToggle', 'primaryDigestsToggle', 'digestQuietStartSelect',
  'digestQuietEndSelect', 'notificationsCategoryRepliesToggle', 'notificationsCategoryFailuresToggle',
  'notificationsCategoryPermissionsToggle', 'notificationsCategoryQuestionsToggle',
  'notificationsCategoryRemindersToggle', 'notificationsCategoryJennyToggle', 'notificationsCategoryTeamToggle',
  'notificationsCategoryTeamProjectToggle', 'notificationsReplyPreviewToggle', 'offlineLocalOnlyToggle',
  'memoryTakeNotes', 'memoryAskBeforeSaving', 'memoryPauseSaving', 'memoryUseInChats',
];
// Settings > Advanced: engine tuning and runtime limits.
const TUNING = [
  'maxToolsPerTurn', 'maxChatLoopIterations', 'maxTaskLoopIterations', 'cloudMaxChatLoopIterations',
  'cloudMaxTaskLoopIterations', 'cloudMaxToolsPerTurn', 'maxSubAgentConcurrency', 'maxCloudSubAgentConcurrency',
  'maxSubAgentLoopIterations', 'maxToolCallsPerSession', 'maxWebToolCallsPerTurn',
  'maxCodeIntelligenceToolCallsPerTurn', 'maxInlinePayloadBytes', 'cloudMaxToolCallsPerSession',
  'cloudMaxWebToolCallsPerTurn', 'toolsExecutionTimeoutSeconds', 'cloudToolsExecutionTimeoutSeconds',
  'maxLoopWallSeconds', 'modelLoadGraceSeconds', 'ollamaRequestTimeoutSeconds', 'toolsPythonRuntimeTimeoutSeconds',
  'toolsPythonRuntimeMaxMemoryMb', 'toolsDatasetTimeoutSeconds', 'toolsDatasetMaxMemoryMb', 'toolsDatasetMaxSpillGb',
  'toolsGitTimeoutSeconds', 'tokenBudgetWarningRatio',
];
const LIMITS = [
  'local_runnable_turns', 'cloud_runnable_turns', 'local_inference_requests', 'cloud_inference_requests',
  'local_descendants', 'cloud_descendants', 'resources_tool_operations', 'resources_native_processes',
  'resources_tests',
];

const LOGGED_SETTING_IDS = new Set([
  ...FIELDS,
  ...TUNING.map((key) => `advancedTuningField-${key}`),
  ...LIMITS.map((key) => `runtime_limit_${key}`),
]);

module.exports = { LOGGED_SETTING_IDS };
