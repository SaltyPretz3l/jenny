# Settings reference

Open Settings with the gear icon in the title bar or Ctrl+5 (Ctrl+Alt+5 from inside Workspace). A search box at the top of the left rail finds a setting by name or keyword and flashes the row. In a narrow window the rail becomes a section picker above the page. The page remembers the section you last used.

Most settings save as you change them. A row that differs from its default shows a Modified tag and a Revert button. A failed save shows its reason in the row. Some rows are dependent: while the parent switch is off (for example File tools for Rich file reading) they are dimmed and keep their value.

## Sections in order

Two overview pages sit at the top of the rail, followed by four groups: Jenny, App, Work and System.

### Overview

- Readiness: a status board with a count badge showing whether chat has a model, setup is complete, file tools have a folder, Force local inference is healthy and memory is ready, plus Setup with Resume setup (or Open setup once complete).
- Changed settings: every setting that differs from its default, with a count badge in the rail and revert controls.

### Jenny

- Models: Running now, Library, Engines and providers (Ollama, managed llama-server, NInfer, OpenAI-compatible servers, Cloud providers with API keys, Sign in with ChatGPT, Codex CLI), and Local use (Force local inference, which blocks cloud models, web search, page fetch, the browser tool, remote MCP servers, downloads, Team and Remote Control, plus Load model at startup). See setup-and-engines.
- Permissions: How much Jenny asks (Default run mode: Ask, Auto or Plan; Safety mode: Normal, Strict or Paranoid), While Auto runs (Pause Auto when you are away: 5 min to 2 hours or Never; Auto-approval limit: default 250, max 500), File access (per-project read-only access to specific files or folders outside the project, with Leave out... for parts of a folder), Terminal commands and MCP tools (per-project Always allow, Ask before or Never allow for one command or tool), Project hooks (your own scripts around tools and replies, reviewed before they run; see project-hooks), and Saved rules (Always allow rules with Remove). See run-modes-and-approvals.
- Tools: the Workspace folder line, then Files and documents (File tools, Rich file reading, Data file queries, Image and PDF page reads, PDF reading add-on), Web (Web tools, search provider), Computer (Let chats use the computer, Stop key Ctrl+Alt+Shift+F12, Your programs; Windows only), and Code and commands (Terminal commands, Run commands in a sandbox, Where commands run, Python execution, Code intelligence, Worktree tools, Delegated research). See tools-overview.
- Extensions: Skills (user/project switches, per-skill toggles, automatic skill index) and MCP connections. See skills-and-mcp.
- Memory: the Memory page, Forgotten fold (permanently erased after 30 days) and History fold, notes files, and the four How Jenny remembers switches. See memory-and-personality.
- Personality: Name, Voice, Personality note and About you.

### App

- General: Language and text (interface language, 24-hour clock, Check spelling as you type), You (optional local profile name stored on this device; no account needed), Quick capture (Home quick-capture mode and Ctrl+Shift+Space), and Machine status (Show machine load in the title bar, Show performance in the session rail, GPU memory warnings).
- Appearance: Theme (Theme bundle, Palette - Slate is the default for new profiles, including Aurora and Midnight), Text (Typography, Text size, Overall app zoom), Effects (Background effect including Aurora Ridge, Holographic typing border, Startup animation), and Reset Appearance.
- Chat: Layout (Chat width: Narrow, Standard or Wide; Transcript view; Team chat density when in a team; Enhance prompt button), Side panel (Open the artifact panel when an artifact arrives, Show before and after pictures of page changes, Drawing instructions: Short, Full or Mermaid), Long chats (Automatic summarization, Summary guidance), This chat (per-chat Personality and notes, Use memory in this chat, Don't remember this chat), Dictation (push-to-talk / hands-free model), and Jenny chat (model preferences and While you are away digests).
- Editor: Font size, Default tab size, Render whitespace, Column rulers, Word wrap, Minimap, Line numbers, Format on save, Trim trailing whitespace on save, Insert final newline on save, Auto-save files.
- Notifications: General (Desktop notifications, Only when Jenny is in the background, Play sound), Notify me when (a reply is ready, a run fails, Jenny needs permission, Jenny asks a question or a plan is ready, a reminder is due, Jenny finishes a check or an update), Content (Show the first line of the reply or message), and Quiet hours (silences Jenny chat desktop notifications and away digests). Your own Stop never notifies.

### Work

- Projects: your projects, with New project from folder, Open as Workspace, Change folder, Rename, Reveal folder and Delete. See chats-and-projects.
- Team: host or join settings, Project storage, Export this team and Delete team and files (shown when the team flag is on). See team and team-collaboration.
- Remote Control: Use Jenny from your phone (default off), Tailscale / custom HTTPS / Home Wi-Fi, Your phones (up to 5 paired devices), Keep Jenny running when I close the window, Alerts on your phone / webhook, and Advanced port. See remote-control.
- Usage: tokens, speed and outcomes for retained turns, kept on this device. It reads "no recorded turns" until you have chatted.

### System

- Data & privacy: Your data (folder sizes with click to open), Backup and restore (create a verified encrypted or plain archive, restore), Copy a conversation, and Remove Jenny (uninstall assistant).
- About: This copy of Jenny (version, software disclosure, Check for Updates, and the Command-line tool row with Add to PATH on Windows) and Built with (open-source credits).
- Limits: expert engine and runtime limits (One reply, Timeouts, Helpers, Running at once, Runtime limits, and a closed Rarely needed fold). Each limit may have separate Local and Cloud values and a revert control. Reset this page restores defaults in two steps. Most people never need this page.

## The settings people ask about most

- Which model is running, or switch it: the model pill in the composer, or Use on a row of Settings > Jenny > Models.
- How much Jenny asks before acting: Settings > Jenny > Permissions, or the run-mode chip for one chat.
- Turn on or off terminal commands, web search, data file queries or Python: Settings > Jenny > Tools.
- Allow Jenny to read a file or folder outside a project: Settings > Jenny > Permissions > File access.
- Stop Jenny from running a command, or make her always ask first: Settings > Jenny > Permissions > Terminal commands. For a tool of an MCP server: MCP tools, below it.
- Why file tools do nothing: the Workspace folder line at the top of Settings > Jenny > Tools.
- Make memory more or less active: Settings > Jenny > Memory > How Jenny remembers, or Settings > App > Chat > This chat for one chat.
- Keep everything on this computer: Settings > Jenny > Models > Local use > Force local inference. Commands and local MCP servers still run with your approval and can reach the network; Offline lockdown in a chat removes those too.
- Make the text larger: Settings > App > Appearance > Text size, or Ctrl+ plus and Ctrl+ minus to zoom the window.
- Change how Jenny draws diagrams, or go back to Mermaid: Settings > App > Chat > Drawing instructions (Short, Full or Mermaid). See drawing.
- Turn on away digests or quiet hours: Settings > App > Chat > Jenny chat > While you are away, and Settings > App > Notifications > Quiet hours.
- Use Jenny from your phone: Settings > Work > Remote Control.
- Resume or reopen first-run setup: Settings > Readiness > Setup.
- Back up or remove your data: Settings > System > Data & privacy.

## Settings Jenny can change

In the Jenny chat you can ask Jenny to change a few settings for you. She reads them with settings_get and changes them with settings_change. Each change shows a card with the old and new value, and nothing changes until you approve it (except in Full auto). Up to five settings can change in one card, all or none. Jenny can change these:

- Time and language: the 24-hour clock, the interface language.
- Chats: the default run mode (Ask, Plan or Propose), the default transcript view.
- Window: the zoom level.
- Appearance: the palette, the typography, the text size and the chat width.
- Notifications: on or off, sound, only when the window is not focused, and each category (replies, failures, permissions, questions and reminders).
- Memory: take notes, ask before saving, pause saving and use memory in chats.
- Editor: font size, tab size and auto save.

Jenny never changes API keys, models, engines, safety settings or tool permissions, and she cannot make Auto the default run mode. Open Settings yourself for those. She can undo her own settings changes from Activity.

## Language and time

Settings > App > General > Language and text offers many interface languages and an optional 24-hour clock. Language and direction changes need a restart; the 24-hour setting updates times at once. Translations are model-authored, so some wording may stay in English. Arabic mirrors the layout, while code and paths stay left to right.
