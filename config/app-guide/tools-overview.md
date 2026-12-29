# What Jenny can do with tools

Jenny acts through tools. Each belongs to a family with an approval posture and is offered only when its switch is on, its prerequisites are met (such as a workspace folder), and the run and safety modes allow it. See run-modes-and-approvals.

## When a tool is available

A tool is offered to the model when all of these hold:

- Its feature switch is on (Settings > Jenny > Tools, or the per-chat tools panel).
- It has what it needs. Most file, shell and Git tools need a workspace folder; without one they are blocked on purpose.
- The platform supports it (Python execution, Data file queries, Computer use and the Live tab are Windows-only).
- The safety mode allows it (Strict removes web tools; Paranoid asks on everything).

If a tool is hidden from the model to save context, the model can ask for it with tool_search.

## Tool families

- Files and workspace: read_file, write_file, edit_file, propose_change, delete_file, move_file, glob_files, list_dir, grep_search. Mutations ask (except in Auto/Full auto where policy allows); reads do not. A file must be read before it is overwritten, so Jenny cannot clobber a file it never read. File tools require valid UTF-8 text.
- Git (read-only): git_status, git_log, git_diff, git_show. git_diff can compare two commits, list changed paths and show line counts. Use /review for a read-only review of a change, checkpoint or report. Clear engineering review requests can also select the enabled bundled skill when automatic skill discovery is allowed. New review cards show the evidence for a defect. Fix checks that the cited line still matches before sending a follow-up in chat. An unverified claim or suggestion has no Fix button.
- Search: grep_search and glob_files search the workspace; knowledge_search searches your registered knowledge folders; conversations_search searches earlier chats in the same project; web_search searches the web (off by default).
- Commands: run_command, run_temp_script, background jobs (check_background_job, stop_background_job) and monitors. On by default whenever a project folder is bound (turn off in Settings > Jenny > Tools > Code and commands or per chat). Approval required, with a fail-closed classifier that always asks about interpreters, package managers, compilers, fetchers and destructive commands (except in Full auto).
- Build targets: list_build_targets lists build, run and test targets from the project's files (npm scripts, Cargo, pyproject, justfile, CMake presets, VS Code tasks) with their commands. It starts nothing; to run one, Jenny uses run_command with approval. Unavailable on hosted or team hosts.
- Data files: dataset_inspect and dataset_query inspect and query large CSV, TSV, Parquet, JSON-lines, Excel (.xlsx/.xlsm) and SQLite (.sqlite/.sqlite3/.db) project files with one read-only SQL SELECT at a time. No approval needed. On by default on Windows with a project folder (Settings > Jenny > Tools > Files and documents > Data file queries). The first query sets up Jenny's Python runtime (~94 MB, up to 10 min); Python execution need not be on.
- Python: python_execute runs Python with the same file access as Jenny. Windows-only and off by default; every run asks except in Auto with a project folder (or Full auto); resource-bounded but not a filesystem or network sandbox.
- Seeing images: with a model that can see images, the first chart python_execute draws and an image read_file opens (with Image and PDF page reads on) are shown to the model in its next step. PDF pages are not.
- Artifacts and visualizations: create_artifact makes scratch documents (Markdown, text, JSON, CSV, Mermaid) and HTML pages that preview in a network-isolated frame. Inert documents need no approval; scripts do. Fenced mermaid and sketch blocks draw directly in chat.
- Preview and checks: workspace_present asks the IDE to show a preview, File Map or change. preview_test loads one HTML file in a hidden sandbox and reports render state and console errors. verify runs one of your own saved test configurations.
- Pictures you attach: Jenny sees a picture with the message you attach it to. Later in the same chat, view_picture lets her look at it again when your question needs it; it is not sent again otherwise. This works with models on this PC that can see pictures; with a cloud model, attach the picture again.
- Image generation: image_generate draws one PNG using your local image engine (Settings > Jenny > Models). Nothing leaves the machine.
- Web: web_search and fetch_url. Off by default and read-only, blocking private-network addresses. Settings > Jenny > Tools > Web sets the provider (DuckDuckGo needs no setup; Brave, Google Programmable Search, Serper, Tavily and self-hosted SearXNG are options).
- Offline Wikipedia: wiki_search and wiki_read search and read a local Kiwix Wikipedia .zim file on 127.0.0.1. Read-only, off by default; works offline, under Force local and in Strict mode. Settled facts only.
- Knowledge: knowledge_search, knowledge_view and knowledge_exec read folders registered under Settings > Jenny > Tools > Knowledge folders. Read-only. Optional Search by meaning uses a local embedding model.
- Memory: the memory tool remembers, updates, forgets and recalls durable notes (see memory-and-personality). Earlier chats can be browsed with conversations_recent, conversation_open and conversations_search.
- Home and tasks: home reads and edits the calendar and reminders and reads the scratchpad; task_board manages Home follow-ups. Deletes need a confirmation round-trip. Reminders fire only while Jenny is running.
- Project notes and to-dos: project_notes edits the project's notes page with undo; todo_write and todo_read keep an in-session checklist.
- Helpers: delegate runs 1-3 helper tasks (adds model cost and time). Tasks are read-only unless set to write. A read-only helper can also search the web and open pages when its chat can (Settings > Chat > Helpers > Let helpers use the web). It opens only sites that its task names or that its searches and pages brought up. A writing helper edits files in its own Git worktree, and you merge, keep or discard the result; in a folder without Git it asks you first and edits there. In its own worktree it can also run commands and tests, under the chat's approval rules (Settings > Chat > Helpers > Let helpers run commands): only in the foreground, not while the Docker sandbox or a dev container runs the commands, and no Git command that changes something. It cannot leave a program running. A script that runs Git itself is not noticed, but changes to the project's Git settings or hooks are put back. Commands are not locked inside the worktree, the same as Jenny's own. It never uses the web. A task can run as one of your specialists (see the specialists page). A helper cannot start helpers of its own. A helper can start with a copy of the chat instead of only its task. Helpers working on the same request can send each other short messages. Click a helper to open it: Overview has its report (or why it stopped), Transcript every step it took, Diff its edits.
- Worktrees and code intelligence: worktree_list, worktree_create, worktree_select and worktree_delete manage Git worktrees; lsp gives read-only diagnostics, symbols, definitions and references from Workspace language servers once allowed for the project.
- Paused debugger: debug_read lets Jenny read where a program you paused in the Workspace's Debug tab stopped, its call stack and its variables. See workspace-ide.
- Skills: load_skill reads a skill on demand. See skills-and-mcp.
- Computer and Live tab: computer uses mouse and keyboard in Windows programs you allow; run_view_look and run_view_restart inspect and restart your project's program in the Live tab. See below.
- Questions, plans and proposals: ask_user asks structured questions; exit_plan_mode submits a plan for review (always asks a person, even in Full auto); suggest_next_step adds up to three reply buttons; propose_git_action, propose_command and propose_session hand a decision to you, and propose_helper_merge puts a card in the chat to merge a helper's edits, which only you can press.
- Sessions and messaging: sessions_list, session_status, session_transcript, session_stop and session_message coordinate chats. In the Jenny chat, session_prioritize puts a chat first on the model; chat_organize, chat_configure, projects_list, project_create, app_view, session_export, terminal_read and terminal_run manage chats, projects and the IDE terminal (cards show even in Auto, except in Full auto). See linked-chats-and-messaging and jenny-chat.
- Diagnostics and MCP: jenny_status returns a read-only health snapshot; connections_list reports connections; jenny_help searches this guide; approved MCP tools appear as mcp__server__tool (see skills-and-mcp).

## File access rules and sensitive-path guard

- File access rules: Settings > Jenny > Permissions > File access lets you grant a project read-only access to specific files or folders outside its workspace folder (desktop Settings picker only, up to 200 rules, bound to that project and folder; symlinks, drive roots, Jenny's data folder and credential paths are refused). See run-modes-and-approvals.
- Sensitive-path guard: reads of credential and key files (.env, .env*, .netrc, .pgpass, .npmrc, .pypirc, credentials, auth.json, cookies, cookies.sqlite, login data, id_rsa*, id_dsa*, id_ecdsa*, id_ed25519*, *.pem, *.key, *.p12, *.pfx, *.kdbx) and credential folders (.ssh, .aws, .kube, .docker, .gnupg) are refused by read_file, rich-file, dataset, knowledge and skill readers, and omitted from grep_search, glob_files and Docker sandbox copies (with a count of how many were left out). If Jenny needs a value from one, it asks you for it. Writes and edits to a sensitive path hide their contents on cards and in Changes/diffs. JENNY_ENABLE_SENSITIVE_PATH_GUARD=0 disables the in-project guard (files outside the project stay guarded).

## Per-chat tool switches

The tools chip in the composer opens "Tools for this chat" with switches per family (Files, Git, Terminal, Python, Web, Knowledge, Images, Artifacts and diagrams, Preview and checks, Home and tasks, Helpers, Code intelligence). Always on: questions, to-dos, plan, status and skills. Reset to defaults restores settings values; Full settings opens Settings > Jenny > Tools. Changes apply to your next message.

## The Browser and Computer rows

- Browser: off per chat until switched on. Opens real web pages in a side panel (Browser chip). Jenny asks before opening a new site (lasts for the chat) and before clicks or submits that could buy, send, delete or sign in (one action only). Never types into password or payment fields, keeps no saved sign-ins, and stops at CAPTCHAs. Click or type to take over until Hand back to Jenny. Unavailable in Strict safety mode. JENNY_ENABLE_TOOLS_BROWSER_USE=0 removes the row.
- Computer: off per chat until switched on; main switch is Settings > Jenny > Tools > Computer > Let chats use the computer (on by default). Needs Windows, a local vision model, Safety mode Normal and the command sandbox off. Jenny asks before using a program (lasts for the chat), launching one, and opening a file dialog, even in Full auto. Jenny itself, password managers, installers, remote access programs, programs on a network share and most Windows system tools are never allowed; browsers, terminals, code editors with a terminal, file transfer programs and other AI agents are view-only; Jenny never types in a console window or beside an open Office macro editor; admin programs and password fields are refused. While Jenny controls the mouse, a screen frame and draggable pill appear; touching the mouse or keyboard pauses Jenny (up to 30 min) until Resume; Stop or Ctrl+Alt+Shift+F12 anywhere ends the turn (max 60 steps). Add non-Start-menu apps under Your programs. JENNY_ENABLE_TOOLS_COMPUTER_USE=0 removes the row.

## The Live tab

The Live tab (beside Browser, Windows + project chat) runs your project's program and shows its window. Confirm the build/run command once (re-confirmed if the project folder moves). Controls: Run/Stop, Restart, Show window, Wide, and More (Send behind Jenny, Edit run command). Clicking the preview focuses the real window. Failed builds offer Send the error to Jenny (puts output in the message box without sending). "Restart after Jenny's changes" is on by default. With a vision model, run_view_look and run_view_restart inspect and restart the confirmed command without asking again. JENNY_ENABLE_LIVE_RUN_VIEW=0 removes the tab.

## Where the main switches are

Settings > Jenny > Tools holds: the Workspace folder line, Files and documents (File tools, Rich file reading, Data file queries, Image and PDF page reads, PDF reading add-on), Web (Web tools, search provider), Computer (Let chats use the computer, Stop key, Your programs), and Code and commands (Terminal commands, Run commands in a sandbox, Where commands run, Python execution, Code intelligence, Worktree tools, Delegated research). Permissions, File access and Saved rules live in Settings > Jenny > Permissions.

### The PDF reading add-on

Reading text, tables and scanned pages of a PDF needs the optional PDF reading add-on (PyMuPDF, AGPL-3.0, not bundled). Settings > Jenny > Tools > Files and documents > PDF reading add-on > Set up downloads a pinned file from pypi.org and verifies its fingerprint. Viewing and editing PDFs in Workspace works without it.

## Kill switches

Many features can be turned off for a launch with JENNY_ENABLE_KEY=0 before starting Jenny (for example JENNY_ENABLE_MEMORY_V2=0, JENNY_ENABLE_TOOLS_HOME=0, JENNY_ENABLE_TOOLS_IMAGE_GENERATE=0, JENNY_ENABLE_TOOLS_PREVIEW_TEST=0, JENNY_ENABLE_TOOLS_WORKSPACE_PRESENT=0, JENNY_ENABLE_TOOLS_TASK_BOARD_ENABLED=0, JENNY_ENABLE_TOOLS_PROJECT_NOTES_ENABLED=0, JENNY_ENABLE_SENSITIVE_PATH_GUARD=0, JENNY_ENABLE_SANDBOX_DEFAULT_ON=0, JENNY_ENABLE_SANDBOX_SYNCED_MODE=0, JENNY_ENABLE_REMOTE_CONTROL=0). Desktop secrets and API keys are never read from environment variables.

## The Docker command sandbox

Settings > Jenny > Tools > Code and commands has Run commands in a sandbox (runs foreground Linux /bin/sh commands in a Docker worker with no network; needs Docker with a Linux engine) and Where commands run. New profiles start with the sandbox on by default when Docker answers (JENNY_ENABLE_SANDBOX_DEFAULT_ON=0 disables default-on; existing profiles with it off are offered the choice once).

- Where commands run: Isolated copy runs on a disposable copy (files created or edited are discarded after each run; 64 MiB, 2,048 entries). Synced workspace writes changes back to your project after creating a restore point and omitting sensitive files (JENNY_ENABLE_SANDBOX_SYNCED_MODE=0 forces Isolated copy).
- Commands run up to 120 seconds with combined output capped at 256 KiB. Not available in the sandbox: temporary scripts, Python execution, background jobs, Git subprocess tools, test runners, code intelligence, third-party MCP tools and delegation.
- States include Ready, Busy, Unavailable (start Docker, then Retry) and Recovery required (blocked until Retry proves cleanup). A command never falls back to running on your computer.

## On a team host

A turn in a team project runs on the team's host, which offers far fewer tools than your own Jenny: reading, searching, writing and editing files inside that project's team files (when project files are on), and jenny_help (plus one-off approved run_command only if the host enables the offline Docker command worker and the project opts in). Writes and edits ask a member (honoring Second Eyes and Protected paths), unless a project admin set a rule. Everything else on this page is not offered there, by design: no artifacts, review findings, test summaries or suggested changes, no terminal, Python, web, memory, helpers or MCP tools. See team and team-collaboration.
