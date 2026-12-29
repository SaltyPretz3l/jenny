# Keyboard shortcuts and a tour of the interface

## The title bar

Left to right: the Jenny wordmark with the health indicator beside it, the view tabs Home, Chat, Workspace, plus Board and Team when available, and icon buttons on the right for Diagnostics and Settings. Ctrl+1 through Ctrl+5 switch to Home, Chat, Workspace, Diagnostics and Settings; Ctrl+6 and Ctrl+7 switch to Team and Board when available. Ctrl+K opens the command palette, where actions and skills are searchable.

## The Chat view

- Chats panel (left): search, project filter, the chat groups, the Needs you inbox, and the pinned Jenny chat. Ctrl+B collapses it to a strip; Ctrl+N starts a new chat. See chats-and-projects.
- Timeline (middle): the conversation. Each turn shows Jenny's thinking, then tool rows, then the answer.
- Composer (bottom): where you type.
- Session summary and artifacts (right, optional): the Session rail and the artifact panel. Artifact review replaces the context column and can be maximized.
- Chat tabs: open chats appear as tabs above the conversation.

### The timeline

Thinking appears as a Thinking row ("Thought for 4s" when finished) that opens while streaming and folds when done. Tool calls are one-line rows: a status dot, the tool name, a short summary and a duration, expanding to arguments, output and diffs. Rows waiting for approval, errored or denied rows expand by themselves. A diff card shows a file change. Hovering a message reveals actions such as copy, edit, delete, regenerate and branch (Ctrl+Shift+B branches from the focused message). Jump buttons take you to the top, your last prompt or the bottom; a pinned strip shows your prompt when you scroll away from it.

A small sprite on the left edge shows what Jenny is doing: working, waiting for approval, done or stopped.

### Transcript views

Choose how much of the machinery shows: Answers (replies only; thinking and tool details are tucked away), Thinking (thinking opens while it streams and folds when done), or Everything (thinking and tool details open by default). Settings > App > Chat > Layout > Transcript view sets the default for chats you have not set individually, and the command palette action Cycle transcript view changes the current chat.

### The composer

- Type your message. Enter sends and Shift+Enter inserts a new line. While Jenny replies, Send becomes Queue, and a queued message runs under the mode shown. Stop ends the reply.
- The + menu: Attach files, Capture screen, Add active file (when one is available), Commands (/) and Skills. Typing / opens the same list.
- The tools chip: Tools for this chat, with per-chat tool switches and the project pill. See tools-overview.
- The run-mode chip: Ask, Auto, Plan or Propose. Shift+Tab cycles; Alt+P toggles Plan. See run-modes-and-approvals.
- The model pill: choose the model and the reasoning effort for this chat.
- The context ring: shows how close the chat is to automatic summarization. 100 percent is the auto-compact point, after which Jenny summarizes older messages. Its popover shows the breakdown and a Compact now action.
- Attachments appear in the message box. A message takes up to 20 files. From two pictures, a line says about how many tokens they use; when they do not all fit the model, it says how many do, and you can make them smaller or remove the rest. A sound or video tile says what Jenny gets of it. A model that cannot see images says so before you send.
- Mark up a picture before you send it: point at the picture and click the pencil, or open it and click Mark up. You can crop it, cover private parts in solid black, and add arrows, boxes and words. Only the changed picture is sent. A picture with a covered part is sent as "Picture N", without its file name. Until you send it, open it and click Start over to get the original back. A screen capture opens in Mark up by itself; press Enter to keep it as it is.
- The composer can show a failed-send notice, a queue, background jobs and a turn timer.

### Split view

Ctrl+Shift+\ opens or closes a second pane so you can see two chats side by side. Each pane has its own timeline, composer and session summary.

## Keyboard shortcuts

Press ? outside a text field to open the shortcuts overlay for the Chat view.

- Navigation: Alt+Down and Alt+Up move between messages. Home and End jump to the first and last message. Ctrl+Shift+U jumps to the first unread message.
- Search: Ctrl+F searches the conversation. Enter and Shift+Enter move between matches.
- Editing: Enter on a focused user message edits it. Ctrl+Enter saves and resends. Esc cancels.
- Selection: Shift+Click enters selection mode. Ctrl+A selects all in selection mode. Delete removes the selected messages and everything after. Esc cancels.
- Composer: Enter sends, Shift+Enter inserts a new line, Shift+Tab cycles the run mode, Alt+P toggles Plan mode.
- Dictation: hold Ctrl+Space anywhere in Jenny (outside other text fields) and speak; release to insert the words at the cursor. A quick press starts hands-free listening: Enter inserts, Esc discards. The mic beside Send works the same way. Dictation never sends; the speech model (673 MB, runs on the CPU, European languages) downloads from Settings > App > Chat > Dictation or the mic on first use, and audio never leaves the computer.
- Enhance prompt: the button beside the mic rewrites the draft in the message box more clearly, with the model that is loaded. It reads only the draft, adds nothing, and never sends. Undo or Ctrl+Z puts your own words back; Esc or typing stops it. It is greyed while Jenny is answering in that chat. Turn it off in Settings > App > Chat > Layout.
- Zoom: Ctrl+ plus and Ctrl+ minus zoom; Ctrl+0 resets. Text size in Settings is a separate, persistent scale.
- App: Ctrl+1 to Ctrl+5 switch views (Home, Chat, Workspace, Diagnostics, Settings), Ctrl+6 opens Team and Ctrl+7 opens Board when available, Ctrl+Alt+1 to Ctrl+Alt+7 switch views from anywhere (including inside Workspace where Ctrl+1 to Ctrl+5 switch editor groups), Ctrl+N new chat, Ctrl+B toggle the active view's side panel, Ctrl+K command palette, Ctrl+Shift+\ split view, Ctrl+Alt+W toggle Wide chat width, Ctrl+\ close the open side panel or hide the Session rail in Chat, Ctrl+` toggle the chat Terminal panel in Chat or the bottom panel in Workspace, Ctrl+Alt+B toggle the Board's chat column, Ctrl+Shift+Space quick-capture a note on Home while Jenny has focus.
- Workspace: Ctrl+G go to line, Ctrl+` toggle the bottom panel, Ctrl+Shift+B build active target, F5 debug active C/C++/Rust target, Ctrl+F4 close the tab, Alt+Z word wrap, Ctrl+Alt+K bookmark, F3 and Shift+F3 next and previous find match in a PDF, F4 PDF sidebar, Alt+Enter accept a suggested change.

In the chats panel, Up and Down, Home and End move between rows, Enter or Space opens one, Escape clears the search, and ContextMenu or Shift+F10 opens the focused row's menu.

## Themes and appearance

Settings > App > Appearance controls the look.

- Palette: Slate (the dark default for new profiles), Midnight (dark baseline), Aurora (night snow ridge), Chalk (light), Paper (light), Jenny XJ-9 - Daytime and Night Patrol, Darkroom, Lexicon, Obsidian, Pewter, Retro Teal and Woolly World. A Theme bundle combines a palette, typography, a background effect and the composer effect in one choice.
- Typography and Text size scale all text in Jenny. Overall app zoom scales the whole shell, and Ctrl+ plus and Ctrl+ minus zoom the window.
- Chat width (Settings > App > Chat > Layout): Narrow, Standard or Wide (Ctrl+Alt+W toggles Wide). Open the artifact panel when an artifact arrives is under Settings > App > Chat > Side panel.
- Background effect behind Home and Chat: None, Reactive Grid, Atomic Burst, Circuit Trace, Context Weave, Playlist Scroll or Aurora Ridge (a still painted night scene). Slate and Chalk use no effect by default.
- Holographic typing border: a glowing animated border around the composer while you type.
- Startup animation: a short starfield while Jenny opens, or a plain curtain; it follows your system's reduced-motion setting.
- Language and a 24-hour clock live in Settings > App > General > Language and text.

## Notifications

Settings > App > Notifications controls desktop notifications: master switch (Desktop notifications), Only when Jenny is in the background, Play sound, and Show the first line of the reply or message. Categories under Notify me when are: a reply is ready, a run fails, Jenny needs permission, Jenny asks a question or a plan is ready, a reminder is due, and Jenny finishes a check or an update. Quiet hours in the same section silences Jenny chat desktop notifications and away digests during the chosen window. Your own Stop never notifies. The chats panel and the Needs you inbox show the same waiting items inside the app.
