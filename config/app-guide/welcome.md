# What Jenny is

Jenny is a lean, local-first harness for a single local model. It is built for coding, data visualizations and bounded tool calls, with a light companion shell around that core: a persistent, customizable personality that is kept deliberately thin. Jenny shows every step it takes, asks before it acts, and puts a real editor beside the chat so you stay the one who understands the work.

Jenny is software, not a living being. A custom name or voice never overrides that, or any permission and safety rule.

## What it is good at

- Coding workflows: reading, searching, editing and testing files in a workspace folder you choose.
- Visualizations: diagrams, charts and HTML pages that open in an artifact panel next to the chat.
- Bounded tool calls: file tools, Git views, web search, commands and more, each inside an approval boundary you control.
- A light companion layer: a name, a voice, notes about you, and memory that carries across chats.

## The main areas

The title bar has tabs for Home, Chat, Workspace, plus Board and Team when available, and icon buttons on the right for Diagnostics (Ctrl+4) and Settings (Ctrl+5). Ctrl+1 to Ctrl+5 jump to Home, Chat, Workspace, Diagnostics and Settings; Ctrl+6 and Ctrl+7 jump to Team and Board.

- Home (Ctrl+1): the landing page. It holds a calendar, reminders, a scratchpad, open follow-ups and a line for asking Jenny something quickly. First-run setup opens on first launch and can be reopened from Settings > Readiness > Setup.
- Chat (Ctrl+2): conversations. A chats panel on the left lists your chats, the timeline and composer sit in the middle, and an optional session summary sits on the right.
- Workspace (Ctrl+3): the built-in IDE with a file explorer, an editor, terminals, Git views, a PDF and Word viewer, and Jenny docked beside the editor.
- Diagnostics (Ctrl+4): Overview, Activity and Runs tabs for engine health, logs and background work.
- Settings (Ctrl+5, the gear icon): every preference, grouped into sections. Memory has no top-level tab; it lives in Settings > Jenny > Memory.

Next to the Jenny wordmark, a small health indicator shows whether the engine and model are ready. Click it for details and quick actions.

## What runs locally

With a local model, inference and your conversation history stay on your computer. Jenny supports Ollama, a managed llama-server, vLLM, and any OpenAI-compatible server you point it at. A local model needs no cloud account and no API key.

- Conversations are stored as local JSON files in Jenny's data folder. Credentials use the operating system's protected storage (Electron safeStorage); the conversation files themselves are not encrypted by it, so protect the profile with your operating system and use the encrypted archive option when you export.
- There is no telemetry, analytics or crash reporting.

## What can leave the machine

Only things you turn on or start yourself:

- A remote model route: Settings > Jenny > Models > Engines and providers offers Cloud providers (your own API keys), Sign in with ChatGPT and a Codex CLI route. Request content then goes to that provider.
- Tools you enable and approve that use the network: web search, fetching pages, and remote MCP servers.
- Team: hosting or joining a team shares team channels, project chats, files and turns with the team's host and whichever member's PC serves a turn. See team and team-collaboration.
- Remote Control: when enabled in Settings > Work > Remote Control, paired phones connect to your desktop Jenny over Tailscale, your own private HTTPS address or home Wi-Fi; optional phone alerts use your phone browser's push service or your webhook. See remote-control.
- Model downloads you start, and an update check you trigger from Settings > System > About. Jenny also downloads its model-recommendation list from GitHub on its own, at most once a day: a plain file, with no user data attached. Force local inference turns that off.

Settings > Jenny > Models > Local use has Force local inference. When it is on, cloud models and the web tools are blocked, downloads stop, and Team and Remote Control are paused until you turn it off.

## Where your data lives

- Windows: %APPDATA%\jenny
- macOS: ~/Library/Application Support/jenny
- Linux: ~/.config/jenny

Inside are the session store (your chats), the memory database, the personality files, MCP configuration, logs and diagnostic dumps. Settings > System > Data & privacy can create a verified archive.

## Platforms

Windows is the supported desktop platform. Experimental Linux x64 AppImage and deb packages exist, and an experimental Apple Silicon build that has not been tested on real hardware. Translations are model-authored, and newer wording can fall back to English.

## Related guide pages

- setup-and-engines: first run, models and engines.
- chats-and-projects: chats, projects and the session summary.
- run-modes-and-approvals: how much Jenny asks before acting.
- jenny-chat: the pinned Jenny chat that can answer questions about the app.
