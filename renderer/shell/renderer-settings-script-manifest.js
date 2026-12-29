/* Ordered Settings scripts, loaded together on first use. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsScriptManifest = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  // Settings > Team (row 123, slice 1g-1): loaded on its own, only while the `team` flag is on and the
  // Team section is shown (renderer-settings-utils.js `syncTeamSettingsSection`), never with the group below.
  // Row 223 Phase 3: the team chat and collaboration reason sentences, read by the strings right after them.
  const teamReasons = Object.freeze(['renderer/shell/renderer-settings-team-reasons.js', 'rendererSettingsTeamReasons']);
  const teamStrings = Object.freeze(['renderer/shell/renderer-settings-team-strings.js', 'rendererSettingsTeamStrings']);
  const teamStoreScript = Object.freeze(['renderer/team/renderer-team-store.js', 'rendererTeamStore']);
  // Shared centered modal host over inventory/step-modal.js for Team overlays (C1).
  const teamModalScript = Object.freeze(['renderer/team/renderer-team-modal.js', 'rendererTeamModal']);
  // Row 173: channel management. The menu holds the rules the channel helpers read, so it loads first wherever they do.
  const teamChannelMenuScript = Object.freeze(['renderer/team/renderer-team-channel-menu.js', 'rendererTeamChannelMenu']);
  // Row 175 (item 14): the column rows' own menu, read by the channel menu when it builds.
  const teamChannelRowMenuScript = Object.freeze(['renderer/team/renderer-team-channel-row-menu.js', 'rendererTeamChannelRowMenu']);
  // Row 259 (C1): shared Team selection/link/code fallback menu and Jenny star icon, before message/project actions.
  const teamContextFallbackScript = Object.freeze(['renderer/team/renderer-team-context-fallback.js', 'rendererTeamContextFallback']);
  const teamChannelsScript = Object.freeze(['renderer/team/renderer-team-channels.js', 'rendererTeamChannels']);
  const teamExportScript = Object.freeze(['renderer/team/renderer-team-export.js', 'rendererTeamExport']);
  const teamView = Object.freeze(['renderer/shell/renderer-settings-team-view.js', 'rendererSettingsTeamView']);
  const teamOwnerView = Object.freeze(['renderer/shell/renderer-settings-team-owner-view.js', 'rendererSettingsTeamOwnerView']);
  // Row 170: the stopped server's page and rows, shared by the tab (before its view and start page) and the Settings page.
  const teamAvatarsScript = Object.freeze(['renderer/team/renderer-team-avatars.js', 'rendererTeamAvatars']);
  const teamServerScript = Object.freeze(['renderer/team/renderer-team-server.js', 'rendererTeamServer']);
  // The chat store (slice 2a-5a): loaded by the gate once this Jenny is a member of a team (the tab's number).
  const teamChatStoreScript = Object.freeze(['renderer/team/renderer-team-chat-store.js', 'rendererTeamChatStore']);
  // Its read marks (E59), loaded right before it wherever it loads.
  const teamChatReadsScript = Object.freeze(['renderer/team/renderer-team-chat-reads.js', 'rendererTeamChatReads']);
  // Its typing and Jenny's stream frames (row 236 W4.2), loaded right before it, after the read marks.
  const teamChatLiveScript = Object.freeze(['renderer/team/renderer-team-chat-live.js', 'rendererTeamChatLive']);
  // Slice 6-7: model sharing's store, with the gate (the tab's number), the tab (its notice) and the page; its words are
  // the team strings' `modelWords`; the Library's rows load with the gate's list only.
  const teamModelStoreScript = Object.freeze(['renderer/team/renderer-team-model-store.js', 'rendererTeamModelStore']);
  const teamShareRowsScript = Object.freeze(['renderer/shell/model-library/model-library-share-rows.js', 'modelLibraryShareRows']);
  // The export (2a-6c) loads with the page too, after the channel helpers it shares with the tab: Leave offers it first.
  const teamSection = Object.freeze([teamReasons, teamStrings, teamStoreScript, teamModalScript, teamChatReadsScript, teamChatLiveScript, teamChatStoreScript, teamChannelRowMenuScript, teamChannelMenuScript, teamChannelsScript, teamExportScript, teamView, teamOwnerView, teamAvatarsScript, teamServerScript,
    Object.freeze(['renderer/shell/renderer-settings-team-pairing.js', 'rendererSettingsTeamPairing']), // row 218: the pairing code, the invite picture, the join box
    Object.freeze(['renderer/shell/renderer-settings-team-gpu.js', 'rendererSettingsTeamGpu']), // slice 4e: the GPU groups
    Object.freeze(['renderer/shell/renderer-settings-team-network.js', 'rendererSettingsTeamNetwork']), // slice 5-6: Network
    Object.freeze(['renderer/shell/renderer-settings-team-lifecycle.js', 'rendererSettingsTeamLifecycle']), // 5-6: delete, export
    teamModelStoreScript, Object.freeze(['renderer/shell/renderer-settings-team-models.js', 'rendererSettingsTeamModels']), // 6-7: Model sharing
    Object.freeze(['renderer/shell/renderer-settings-team-files.js', 'rendererSettingsTeamFiles']), // row 123: Project files (file tools on a team host)
    Object.freeze(['renderer/shell/renderer-settings-team-execution.js', 'rendererSettingsTeamExecution']), // row 145: Project commands, after Project files
    Object.freeze(['renderer/shell/renderer-settings-team-modals.js', 'rendererSettingsTeamModals']), // Team overlays (C8): modal coordinator
    Object.freeze(['renderer/shell/renderer-settings-team-section.js', 'rendererSettingsTeamSection']),
  ]);
  // Settings > Remote Control (row 229): loaded on its own, on the first open of the section (renderer-settings-utils.js
  // `syncRemoteSettingsSection`), never with the group below. The strings come first, the page file last.
  const remoteSection = Object.freeze([
    Object.freeze(['renderer/shell/renderer-settings-remote-strings.js', 'rendererSettingsRemoteStrings']),
    Object.freeze(['renderer/shell/renderer-settings-remote-full.js', 'rendererSettingsRemoteFull']),
    Object.freeze(['renderer/shell/renderer-settings-remote-view.js', 'rendererSettingsRemoteView']),
    Object.freeze(['renderer/shell/renderer-settings-remote-pairing.js', 'rendererSettingsRemotePairing']),
    Object.freeze(['renderer/shell/renderer-settings-remote-section.js', 'rendererSettingsRemoteSection']),
  ]);
  // The Team tab's gate (slice 1g-2): loaded by the top-nav shell after first paint, only while the `team`
  // flag is on. It also holds the one loader for every list here (`ensureTeamAssets`).
  const teamGate = Object.freeze([Object.freeze(['renderer/team/renderer-team-tab-gate.js', 'rendererTeamTabGate'])]);
  // The Team tab (slice 1g-2; the channel since 2a-5a, its composer and actions since 2a-5b): loaded by the gate
  // on the tab's first activation. It shares the strings, the stores and the two Settings views with the page
  // above; each script loads once, search, jump and message links included.
  const teamTab = Object.freeze([teamReasons, teamStrings, teamStoreScript, teamModalScript, teamChatReadsScript, teamChatLiveScript, teamChatStoreScript, teamView, teamOwnerView, teamAvatarsScript, teamServerScript,
    teamChannelRowMenuScript, teamContextFallbackScript, teamChannelMenuScript, teamChannelsScript,
    Object.freeze(['renderer/team/renderer-team-dm-picker.js', 'rendererTeamDmPicker']),
    Object.freeze(['renderer/team/renderer-team-channel-form.js', 'rendererTeamChannelForm']), // row 173: the New channel view
    Object.freeze(['renderer/team/renderer-team-gpus.js', 'rendererTeamGpus']), // slice 4e: the GPUs section
    Object.freeze(['renderer/team/renderer-team-chat-writes.js', 'rendererTeamChatWrites']),
    Object.freeze(['renderer/team/renderer-team-link.js', 'rendererTeamLink']),
    Object.freeze(['renderer/team/renderer-team-set-rows.js', 'rendererTeamSetRows']), // row 273: the settings line of the project page and the Daily summary, before both
    Object.freeze(['renderer/team/renderer-team-common.js', 'rendererTeamCommon']), // row 223 L56: the helpers @Jenny, Catch me up, Save as decision and find shared as copies, before the first of them
    Object.freeze(['renderer/team/renderer-team-stream-markdown.js', 'rendererTeamStreamMarkdown']), // incremental unit Markdown streaming for Team Project Chats and @Jenny channel replies
    Object.freeze(['renderer/team/renderer-team-channel-jenny.js', 'rendererTeamChannelJenny']), // row 223 Phase 3: @Jenny's scope, live and reply lines, Continue, milestone rows
    Object.freeze(['renderer/team/renderer-team-project-data.js', 'rendererTeamProjectData']), // row 223 Phase 7: the one read of a project's settings, brief and decisions, before its first user
    Object.freeze(['renderer/team/renderer-team-decision-save.js', 'rendererTeamDecisionSave']), // row 223 Phase 4: Save as decision, before the message menus
    Object.freeze(['renderer/team/renderer-team-pin.js', 'rendererTeamPin']), // row 223 Phase 7: Pin to board, before the message menus
    Object.freeze(['renderer/team/renderer-team-refs.js', 'rendererTeamRefs']), // row 223 Phase 7: linking things in a message (shapes, staged chips, the # list); after Pin (reuses oneLine), before the composers
    Object.freeze(['renderer/team/renderer-team-ref-chips.js', 'rendererTeamRefChips']), // row 223 Phase 7: the chips under a sent message; after refs
    Object.freeze(['renderer/team/renderer-team-composer-refs.js', 'rendererTeamComposerRefs']), // row 223 Phase 7: the # list, staged chips and sent chips in the channel box and rows; after refs and ref-chips, before the message row and the composers
    Object.freeze(['renderer/team/renderer-team-catch-up.js', 'rendererTeamCatchUp']), // row 223 Phase 4: Catch me up, before the headers that hold it
    Object.freeze(['renderer/team/renderer-team-motion.js', 'rendererTeamMotion']), // row 271: which rows arrived live, before every log that marks them
    Object.freeze(['renderer/team/renderer-team-message-row.js', 'rendererTeamMessageRow']),
    // Slice 2b-2: reactions, pins, earlier versions and "Seen by" load with the tab, the header's button before the tab view.
    Object.freeze(['renderer/team/renderer-team-pop.js', 'rendererTeamPop']),
    Object.freeze(['renderer/team/renderer-team-marks.js', 'rendererTeamMarks']),
    Object.freeze(['renderer/team/renderer-team-receipts.js', 'rendererTeamReceipts']),
    Object.freeze(['renderer/team/renderer-team-panel-menus.js', 'rendererTeamPanelMenus']), // row 259 (C13): shared secondary panel right-click menu helpers
    Object.freeze(['renderer/team/renderer-team-pins.js', 'rendererTeamPins']),
    // Slice 3-10: shared projects; the column before the tab view that draws it, the rest before the tab.
    Object.freeze(['renderer/team/renderer-team-project-store.js', 'rendererTeamProjectStore']),
    Object.freeze(['renderer/team/renderer-team-list-prefs.js', 'rendererTeamListPrefs']), // row 221: a team's list settings on this PC, before the column and the rail
    Object.freeze(['renderer/team/renderer-team-list-rail.js', 'rendererTeamListRail']), // row 221: Hide and Show the list, and the drag edges
    Object.freeze(['renderer/team/renderer-team-project-lifecycle.js', 'rendererTeamProjectLifecycle']), // row 223 Phase 7: the chat list's order, marks and status menu, before the column
    Object.freeze(['renderer/team/renderer-team-project-column.js', 'rendererTeamProjectColumn']),
    Object.freeze(['renderer/team/renderer-team-project-at-work.js', 'rendererTeamProjectAtWork']), // row 271: Jenny at work, before the tab view
    // Row 272: project tickets, after the message row and the avatars and before the tab view (its My tickets row) and the project page.
    Object.freeze(['renderer/team/renderer-team-tickets-data.js', 'rendererTeamTicketsData']),
    Object.freeze(['renderer/team/renderer-team-ticket-suggest.js', 'rendererTeamTicketSuggest']),
    Object.freeze(['renderer/team/renderer-team-ticket-form.js', 'rendererTeamTicketForm']),
    Object.freeze(['renderer/team/renderer-team-ticket-links.js', 'rendererTeamTicketLinks']), // the form and the drafts above
    Object.freeze(['renderer/team/renderer-team-ticket.js', 'rendererTeamTicket']), // the links and the suggestion above
    Object.freeze(['renderer/team/renderer-team-tickets.js', 'rendererTeamTickets']),
    Object.freeze(['renderer/team/renderer-team-tickets-mine.js', 'rendererTeamTicketsMine']),
    Object.freeze(['renderer/team/renderer-team-tab-view.js', 'rendererTeamTabView']),
    Object.freeze(['renderer/team/renderer-team-bookmarks.js', 'rendererTeamBookmarks']), // private bookmarks, before both message menus
    Object.freeze(['renderer/team/renderer-team-message-actions.js', 'rendererTeamMessageActions']),
    Object.freeze(['renderer/team/renderer-team-files.js', 'rendererTeamFiles']),
    Object.freeze(['renderer/team/renderer-team-log-view.js', 'rendererTeamLogView']), // team chat polish: what both logs share, before the timeline and the conversation
    Object.freeze(['renderer/team/renderer-team-timeline.js', 'rendererTeamTimeline']),
    Object.freeze(['renderer/team/renderer-team-attach-chip.js', 'rendererTeamAttachChip']),
    Object.freeze(['renderer/team/renderer-team-attach.js', 'rendererTeamAttach']),
    Object.freeze(['renderer/team/renderer-team-composer-bar.js', 'rendererTeamComposerBar']),
    Object.freeze(['renderer/team/renderer-team-composer.js', 'rendererTeamComposer']),
    Object.freeze(['renderer/team/renderer-team-thread-data.js', 'rendererTeamThreadData']),
    Object.freeze(['renderer/team/renderer-team-thread.js', 'rendererTeamThread']),
    Object.freeze(['renderer/team/renderer-team-project-files.js', 'rendererTeamProjectFiles']), // row 175 (D13): the project file explorer
    Object.freeze(['renderer/team/renderer-team-project-file-edit.js', 'rendererTeamProjectFileEdit']), // row 223 Phase 6: edit, new file, upload and drop, before the file pane
    Object.freeze(['renderer/team/renderer-team-project-file-pane.js', 'rendererTeamProjectFilePane']), // row 175 (D13): its column and workspace panel
    Object.freeze(['renderer/team/renderer-team-preview.js', 'rendererTeamPreview']), // row 167: the file preview column
    Object.freeze(['renderer/team/renderer-team-search-jump.js', 'rendererTeamSearchJump']), // row 221: the "Jump to" group of the search
    Object.freeze(['renderer/team/renderer-team-search-rows.js', 'rendererTeamSearchRows']), // row 223 Phase 7: the unified search's rows
    Object.freeze(['renderer/team/renderer-team-search.js', 'rendererTeamSearch']),
    teamModelStoreScript, // slice 6-7: the notice's model offers
    Object.freeze(['renderer/team/renderer-team-notice.js', 'rendererTeamNotice']),
    Object.freeze(['renderer/team/renderer-team-notify.js', 'rendererTeamNotify']),
    teamExportScript,
    Object.freeze(['renderer/team/renderer-team-project-rules.js', 'rendererTeamProjectRules']),
    Object.freeze(['renderer/team/renderer-team-project-activity.js', 'rendererTeamProjectActivity']),
    Object.freeze(['renderer/team/renderer-team-project-pulse.js', 'rendererTeamProjectPulse']), // row 223 Phase 3: the milestone pulse setting, before the page
    Object.freeze(['renderer/team/renderer-team-project-brain.js', 'rendererTeamProjectBrain']), // row 223 Phase 4: Brief for Jenny and Decisions, before the page
    Object.freeze(['renderer/team/renderer-team-project-review.js', 'rendererTeamProjectReview']), // row 223 Phase 5: Review and Jenny's model, before the page
    Object.freeze(['renderer/team/renderer-team-project-commands.js', 'rendererTeamProjectCommands']), // row 145 C4: the project page's Commands and Dependencies, before the page
    Object.freeze(['renderer/team/renderer-team-project-home-transfer.js', 'rendererTeamProjectHomeTransfer']), // row 236 W4.2: the import and update previews and the transfer line, before Home
    Object.freeze(['renderer/team/renderer-team-project-home.js', 'rendererTeamProjectHome']), // row 223 Phase 7: the page's Home view and the Commands switch, before the page
    Object.freeze(['renderer/team/renderer-team-project-groups.js', 'rendererTeamProjectGroups']), // rows 231 and 273: the Settings groups and their lines, before the page
    Object.freeze(['renderer/team/renderer-team-project-page.js', 'rendererTeamProjectPage']),
    Object.freeze(['renderer/team/renderer-team-approval-review.js', 'rendererTeamApprovalReview']), // row 223 Phase 5: the dock's guidance, ask, review and wait parts, before the box
    Object.freeze(['renderer/team/renderer-team-project-send-state.js', 'rendererTeamProjectSendState']),
    Object.freeze(['renderer/team/renderer-team-project-box.js', 'rendererTeamProjectBox']),
    Object.freeze(['renderer/team/renderer-team-project-timeline.js', 'rendererTeamProjectTimeline']), // row 169: the conversation's timeline builders, before the conversation
    Object.freeze(['renderer/team/renderer-team-project-conversation-parts.js', 'rendererTeamProjectConversationParts']), // row 169: the conversation's controllers, after the timeline
    Object.freeze(['renderer/chat/renderer-approval-dock.js', 'rendererApprovalDock']), // row 221: Local Chat's permission dock (a boot script; skipped when it already ran)
    Object.freeze(['renderer/team/renderer-team-project-approvals.js', 'rendererTeamProjectApprovals']), // row 221: the conversation's approvals and their dock
    Object.freeze(['renderer/team/renderer-team-project-attachments.js', 'rendererTeamProjectAttachments']), // row 223 L73, L74.2: the files of a sent ask and of a thread reply; after the files module, before the conversation and the thread
    Object.freeze(['renderer/team/renderer-team-project-rows.js', 'rendererTeamProjectRows']), // row 171: the channel's rows, after the message row and the timeline
    Object.freeze(['renderer/team/renderer-team-turn-adapter.js', 'rendererTeamTurnAdapter']), // row 171: host messages to the local chat's shape, before the popover
    Object.freeze(['renderer/team/renderer-team-turn-pop-patch.js', 'rendererTeamTurnPopPatch']), // row 175: the popover's in-place patcher and focus keeper
    Object.freeze(['renderer/team/renderer-team-turn-pop-follow.js', 'rendererTeamTurnPopFollow']), // row 175: the popover's scroll follow
    Object.freeze(['renderer/team/renderer-team-turn-pop.js', 'rendererTeamTurnPop']), // row 171: the turn's transcript popover
    Object.freeze(['renderer/team/renderer-team-turn-steps.js', 'rendererTeamTurnSteps']), // row 221: Jenny's steps in her turn, after the popover
    Object.freeze(['renderer/team/renderer-team-project-queue.js', 'rendererTeamProjectQueue']), // row 171: the send queue
    Object.freeze(['renderer/team/renderer-team-thread-marks.js', 'rendererTeamThreadMarks']), // row 223 closeout: what this PC has read of each side-thread, before the panel and the column
    Object.freeze(['renderer/team/renderer-team-thread-parts.js', 'rendererTeamThreadParts']), // row 223 closeout: the side-thread panel's excerpt, markup and @ picker, before the panel
    Object.freeze(['renderer/team/renderer-team-project-thread.js', 'rendererTeamProjectThread']), // row 223 Phase 2: the side-thread panel, before the conversation
    Object.freeze(['renderer/team/renderer-team-project-channel.js', 'rendererTeamProjectChannel']), // row 171: the channel's view model, before the conversation
    Object.freeze(['renderer/team/renderer-team-conversation-controls.js', 'rendererTeamConversationControls']), // row 172: the Tools chip and model pill, before the conversation
    Object.freeze(['renderer/team/renderer-team-channel-controls.js', 'rendererTeamChannelControls']), // row 226: the same chip and pill in a channel's message box, over the channel's Jenny settings (found when used)
    Object.freeze(['renderer/team/renderer-team-channel-brief.js', 'rendererTeamChannelBrief']), // row 226 C12 to C14: the daily brief's setup form, its quiet line and notes (found when used)
    Object.freeze(['renderer/team/renderer-team-project-find.js', 'rendererTeamProjectFind']), // row 175 (D15): find in a project conversation
    Object.freeze(['renderer/team/renderer-team-project-paths.js', 'rendererTeamProjectPaths']), // row 175 (D13): path chips, the Files button and @file
    Object.freeze(['renderer/team/renderer-team-project-plan.js', 'rendererTeamProjectPlan']), // row 175 (D14): the plan row and the Plan chip
    Object.freeze(['renderer/team/renderer-team-project-actions.js', 'rendererTeamProjectActions']), // row 175 (D7, D8, F18): message menu, redo, ask, hand-off
    Object.freeze(['renderer/team/renderer-team-project-drafts.js', 'rendererTeamProjectDrafts']), // row 175 (F6): the box text kept on this PC
    Object.freeze(['renderer/team/renderer-team-project-changes.js', 'rendererTeamProjectChanges']), // row 223 Phase 6: the Changes tab, before the column
    Object.freeze(['renderer/team/renderer-team-project-landing.js', 'rendererTeamProjectLanding']), // row 223 Phase 7: landing on a message (load back, scroll, tint), before the column and the conversation
    Object.freeze(['renderer/features/renderer-ide-preview-assets.js', 'rendererIdePreviewAssets']), // row 271: the IDE Preview's linked-file inliner, shared by the Live tab
    Object.freeze(['renderer/team/renderer-team-project-live-source.js', 'rendererTeamProjectLiveSource']), // row 271: the Live tab: which file, its bytes, before the pane
    Object.freeze(['renderer/team/renderer-team-project-live-stage.js', 'rendererTeamProjectLiveStage']), // row 271: how each kind is drawn, before the pane
    Object.freeze(['renderer/team/renderer-team-project-live-point.js', 'rendererTeamProjectLivePoint']), // row 271: Point and ask, before the pane
    Object.freeze(['renderer/team/renderer-team-project-live.js', 'rendererTeamProjectLive']), // row 271: the Live tab's pane, before the column
    Object.freeze(['renderer/team/renderer-team-project-side-strip.js', 'rendererTeamProjectSideStrip']), // row 271: the column's tab strip, before the column
    Object.freeze(['renderer/team/renderer-team-project-side.js', 'rendererTeamProjectSide']), // row 223 Phase 2: the conversation's right-hand column (Work, Files, Thread)
    Object.freeze(['renderer/team/renderer-team-project-refs.js', 'rendererTeamProjectRefs']), // row 223 Phase 7: links and the Board chip in a Project Chat; after refs, ref-chips and composer-refs, before the conversation
    Object.freeze(['renderer/team/renderer-team-exec-live.js', 'rendererTeamExecLive']), // row 145 C6, C7: a running command's live output, before the conversation
    Object.freeze(['renderer/team/renderer-team-project-outbox.js', 'rendererTeamProjectOutbox']), // team chat polish: your own message on its way, before the conversation
    Object.freeze(['renderer/team/renderer-team-project-conversation-intake.js', 'rendererTeamProjectConversationIntake']), // row 236 W4.2: what a conversation takes in, before the view
    Object.freeze(['renderer/team/renderer-team-project-conversation.js', 'rendererTeamProjectConversation']),
    Object.freeze(['renderer/team/renderer-team-project-tab.js', 'rendererTeamProjectTab']),
    Object.freeze(['renderer/team/renderer-team-tab-focus.js', 'rendererTeamTabFocus']), // slice 3-10: moved out of the tab, unchanged
    Object.freeze(['renderer/team/renderer-team-start.js', 'rendererTeamStart']), // row 168: the start page, with no team yet
    Object.freeze(['renderer/team/renderer-team-overview.js', 'rendererTeamOverview']), // row 168: the Overview page of the column
    Object.freeze(['renderer/team/renderer-team-tab-notify-menu.js', 'rendererTeamTabNotifyMenu']), // row 175: the channel notify-level menu, moved out of the tab
    Object.freeze(['renderer/team/renderer-team-channel-find.js', 'rendererTeamChannelFind']), // row 259 (D4 A): inline Ctrl+F find bar for Channels & DMs
    Object.freeze(['renderer/team/renderer-team-sidebar-menus.js', 'rendererTeamSidebarMenus']), // row 259 (C8): sidebar People, GPU, switcher & section context menus
    Object.freeze(['renderer/team/renderer-team-tab-frame.js', 'rendererTeamTabFrame']), // row 201 (OD-10): the team's frame and its swappable main pane
    Object.freeze(['renderer/team/renderer-team-tab.js', 'rendererTeamTab']),
  ]);
  // The shared store alone: loaded by the gate, which reads the team state and the tab's count through it.
  const teamStore = Object.freeze([teamStoreScript]);
  // The gate loads it after the store, which it needs; presence reports (2a-5b) start with it, and so do the team
  // desktop notifications and the palette's team rows (2a-6c), which read the conversation titles of the channels module.
  // Slice 6-7: model sharing's store (the tab's number counts offers) and the Library's share rows (Settings › Models
  // draws them once they load), with the team words their refusals are said in. The send and accept drawers are
  // `teamShareDrawers`, loaded by the share section on first use.
  const teamChat = Object.freeze([teamChatReadsScript, teamChatLiveScript, teamChatStoreScript, Object.freeze(['renderer/team/renderer-team-presence.js', 'rendererTeamPresence']), teamReasons, teamStrings, teamChannelRowMenuScript, teamChannelMenuScript, teamChannelsScript,
    Object.freeze(['renderer/team/renderer-team-notify.js', 'rendererTeamNotify']), Object.freeze(['renderer/team/renderer-team-palette.js', 'rendererTeamPalette']),
    teamModelStoreScript, teamShareRowsScript,
    Object.freeze(['renderer/shell/model-library/model-library-share-section.js', 'modelLibraryShareSection']),
    // Row 175 (D5): Post to Team… from a local answer; the item says why it is greyed until this loads.
    Object.freeze(['renderer/chat/renderer-chat-post-to-team.js', 'rendererChatPostToTeam'])]);
  const teamShareDrawers = Object.freeze([teamReasons, teamStrings, teamShareRowsScript,
    Object.freeze(['renderer/shell/model-library/model-library-share-send.js', 'modelLibraryShareSend']),
    Object.freeze(['renderer/shell/model-library/model-library-share-accept.js', 'modelLibraryShareAccept'])]);
  // A team project's boards in the Board tab (row 151 slice T7, D30): loaded by the Board page (board-page.js
  // `attachTeam`) through the gate's loader, so only while the `team` flag is on. The Board's own scripts are
  // renderer-board-script-manifest.js; none of these is in it.
  const teamBoard = Object.freeze([teamReasons, teamStrings, teamStoreScript, teamModalScript,
    Object.freeze(['renderer/features/board/board-source-team.js', 'rendererBoardSourceTeam']),
    // The page's team half: its four parts, then the file that joins them (board-team.js, last).
    Object.freeze(['renderer/features/board/board-team-menu.js', 'rendererBoardTeamMenu']),
    Object.freeze(['renderer/features/board/board-team-chat.js', 'rendererBoardTeamChat']),
    Object.freeze(['renderer/features/board/board-team-presence.js', 'rendererBoardTeamPresence']),
    Object.freeze(['renderer/features/board/board-team-history.js', 'rendererBoardTeamHistory']),
    Object.freeze(['renderer/features/board/board-team.js', 'rendererBoardTeam']),
  ]);
  return Object.freeze(Object.assign([
    // Support siblings & adapters deferred from index.html (loaded before Settings renderers).
    Object.freeze(['renderer/shell/renderer-settings-web-search.js', 'rendererSettingsWebSearch']),
    Object.freeze(['renderer/shell/renderer-settings-tool-config.js', 'rendererSettingsToolConfig']),
    Object.freeze(['renderer/shell/renderer-performance-settings.js', 'rendererPerformanceSettings']),
    // Page renderers, in dependency order.
    Object.freeze(['renderer/shell/renderer-settings-control-tower-utils.js', 'rendererSettingsControlTowerUtils']),
    Object.freeze(['renderer/shell/renderer-settings-core-renderers.js', 'rendererSettingsCoreRenderers']),
    Object.freeze(['renderer/shell/renderer-settings-defaults-adoption.js', 'rendererSettingsDefaultsAdoption']), // row 261 CP2: selective defaults adoption preview card
    // row 252: Permissions > the project picker, command and MCP rules, then File access, which renders them all.
    Object.freeze(['renderer/shell/renderer-settings-project-rules-scope.js', 'rendererSettingsProjectRulesScope']),
    Object.freeze(['renderer/shell/renderer-settings-project-rules-form.js', 'rendererSettingsProjectRulesForm']),
    Object.freeze(['renderer/shell/renderer-settings-project-rules.js', 'rendererSettingsProjectRules']),
    Object.freeze(['renderer/shell/renderer-settings-file-access.js', 'rendererSettingsFileAccess']), // row 252: Permissions > File access, before the page that calls it
    Object.freeze(['renderer/shell/renderer-settings-project-hooks.js', 'rendererSettingsProjectHooks']), // row 244: Permissions > Project hooks, before the page that calls it
    Object.freeze(['renderer/shell/renderer-settings-specialist-editor.js', 'rendererSettingsSpecialistEditor']), // row 257 Wave 5: the editor and import preview of the page below
    Object.freeze(['renderer/shell/renderer-settings-specialists.js', 'rendererSettingsSpecialists']), // row 257 Wave 5: Extensions > Specialists
    Object.freeze(['renderer/features/renderer-specialist-notes.js', 'rendererSpecialistNotes']), // row 257 Wave 5: Memory > what specialists noted
    Object.freeze(['renderer/inventory/palette-picker.js', 'inventoryPalettePicker']), // row 260 D3 A: Settings > Appearance grouped mini-theme palette picker primitive
    Object.freeze(['renderer/shell/renderer-settings-appearance-picker.js', 'rendererSettingsAppearancePicker']), // row 260 D3 A: Settings > Appearance palette picker controller
    Object.freeze(['renderer/shell/renderer-settings-lazy-renderers.js', 'rendererSettingsLazyRenderers']),
    Object.freeze(['renderer/shell/renderer-settings-v2-surfaces.js', 'rendererSettingsV2Surfaces']),
    Object.freeze(['renderer/shell/renderer-settings-utils.js', 'rendererSettingsUtils']),
    // Section rendering and search.
    Object.freeze(['renderer/shell/renderer-settings-editor-language-servers.js', 'rendererSettingsEditorLanguageServers']),
    Object.freeze(['renderer/shell/renderer-settings-editor-debug-adapters.js', 'rendererSettingsEditorDebugAdapters']),
    Object.freeze(['renderer/shell/renderer-settings-editor-devcontainer.js', 'rendererSettingsEditorDevcontainer']),
    Object.freeze(['renderer/features/renderer-ide-tool-hints.js', 'rendererIdeToolHints']),
    Object.freeze(['renderer/shell/renderer-settings-editor-setup.js', 'rendererSettingsEditorSetup']),
    Object.freeze(['renderer/shell/renderer-settings-editor-section.js', 'rendererSettingsEditorSection']),
    Object.freeze(['renderer/shell/renderer-settings-home-section.js', 'rendererSettingsHomeSection']),
    Object.freeze(['renderer/shell/renderer-settings-notifications-section.js', 'rendererSettingsNotificationsSection']),
    Object.freeze(['renderer/shell/renderer-settings-dictation-section.js', 'rendererSettingsDictationSection']),
    // Section bindings and runtime.
    Object.freeze(['renderer/shell/renderer-settings-advanced-section.js', 'rendererSettingsAdvancedSection']),
    Object.freeze(['renderer/shell/renderer-settings-session-runtime.js', 'rendererSettingsSessionRuntime']),
    Object.freeze(['renderer/shell/renderer-settings-subagents.js', 'rendererSettingsSubagents']),
    Object.freeze(['renderer/shell/renderer-settings-section-binders.js', 'rendererSettingsSectionBinders']),
    // Row 202: Changed settings (the list's logic, its log view, its page, the wiring the Settings shell creates).
    Object.freeze(['renderer/shell/renderer-settings-changed-model.js', 'rendererSettingsChangedModel']),
    Object.freeze(['renderer/shell/renderer-settings-changed-log.js', 'rendererSettingsChangedLog']),
    Object.freeze(['renderer/shell/renderer-settings-changed-section.js', 'rendererSettingsChangedSection']),
    Object.freeze(['renderer/shell/renderer-settings-changed-page.js', 'rendererSettingsChangedPage']),
    // Settings > Usage: the Settings shell creates its controller once this group has loaded.
    Object.freeze(['renderer/shell/renderer-usage-markup-utils.js', 'rendererUsageMarkupUtils']),
    Object.freeze(['renderer/shell/renderer-usage-controller.js', 'rendererUsageController']),
    // Settings integrations.
    Object.freeze(['renderer/shell/renderer-settings-command-sandbox.js', 'rendererSettingsCommandSandboxUtils']),
    Object.freeze(['renderer/shell/renderer-settings-conversation-transfer.js', 'rendererSettingsConversationTransfer']),
    Object.freeze(['renderer/shell/renderer-settings-cloud-models.js', 'rendererSettingsCloudModels']),
    Object.freeze(['renderer/shell/renderer-settings-api-providers-view.js', 'rendererSettingsApiProvidersView']),
    Object.freeze(['renderer/shell/renderer-settings-api-providers.js', 'rendererSettingsApiProviders']),
    Object.freeze(['renderer/shell/renderer-settings-pdf-addon.js', 'rendererSettingsPdfAddonUtils']),
    Object.freeze(['renderer/shell/renderer-settings-offline-wikipedia.js', 'rendererSettingsOfflineWikipediaUtils']),
    Object.freeze(['renderer/shell/renderer-settings-cli-path.js', 'rendererSettingsCliPath']),
    // Models ▸ Engines and providers: the services table and its shared Manage drawer. Owners resolve it at call time.
    Object.freeze(['renderer/shell/model-library/model-library-services.js', 'modelLibraryServices']),
    // Row 200: the Strata block (Engines row, Manage drawer, Library input) and the Tune drawer's Strata section; both resolve at call time.
    Object.freeze(['renderer/shell/model-library/model-library-strata.js', 'modelLibraryStrata']),
    Object.freeze(['renderer/shell/renderer-model-tuning-strata.js', 'rendererModelTuningStrata']),
    // GGUF folders ▸ Move and add (row 107); the folders row adds in place until it loads.
    Object.freeze(['renderer/shell/model-library/model-library-add-move.js', 'modelLibraryAddMove']),
    // Library ▸ a pasted Hugging Face address lists its versions and downloads one (row 205); the Pull row stays until it loads.
    Object.freeze(['renderer/shell/model-library/model-library-hf.js', 'modelLibraryHf']),
    // llama-server builds (row 142): "Use build N" after a failed load, Get build, the runtime folders list; each stays hidden until it loads.
    Object.freeze(['renderer/shell/model-library/model-library-runtime-builds.js', 'modelLibraryRuntimeBuilds']),
    Object.freeze(['renderer/shell/model-library/model-library-runtime-folders.js', 'modelLibraryRuntimeFolders']),
    // Tune drawer ▸ Engine ▸ Drafter file and Vision rows (row 140); the rows stay hidden until it loads.
    Object.freeze(['renderer/shell/renderer-model-tuning-companions.js', 'rendererModelTuningCompanions']),
    // Tune drawer ▸ Engine ▸ Extra arguments (row 205 S5b); the row stays hidden until it loads.
    Object.freeze(['renderer/shell/renderer-model-tuning-extra-args.js', 'rendererModelTuningExtraArgs']),
    // Tune drawer ▸ Engine ▸ Concurrency & KV memory rows (Chats at once, KV cache format, Skip auto-cap).
    Object.freeze(['renderer/shell/renderer-model-tuning-concurrency.js', 'rendererModelTuningConcurrency']),
    // Image engine ▸ ComfyUI block and Model sets (row 127); kept out of the eager byte budget.
    Object.freeze(['renderer/shell/model-library/model-library-image-engine-comfyui.js', 'modelLibraryImageEngineComfyui']),
  ], { teamSection, teamTab, teamStore, teamChat, teamGate, teamShareDrawers, teamBoard, remoteSection }));
});
