# Jenny

**The local-first AI coding workstation that keeps you in the driver's seat.**

[![Release](https://img.shields.io/badge/release-v1.12.1-blue)](https://github.com/SaltyPretz3l/jenny/releases/tag/v1.12.1)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20(exp)%20%7C%20macOS%20(exp)-informational)](#install)
[![Zero Telemetry](https://img.shields.io/badge/telemetry-none-brightgreen)](#privacy-and-local-first-guarantees)

Built for local models first—[Ollama](https://ollama.com/), managed `llama-server` (release-day Hugging Face pulls and direct I/O), [vLLM](https://docs.vllm.ai/), and Strata—while working cleanly with optional cloud API keys, ChatGPT sign-in, and Codex CLI. Jenny pairs a real Monaco IDE (language servers, debugger, build targets, dev containers) with zero-cloud multiplayer Teams and GPU pooling, phone Remote Control, live app/browser verification, and co-authored project boards. Conversations stay on your machine, every step stays visible, and nothing runs without your permission.

**[Download for Windows (`Jenny-Setup-x64.exe`)](https://github.com/SaltyPretz3l/jenny/releases/latest/download/Jenny-Setup-x64.exe)** · **[All Releases & SHA-256 Checksums](https://github.com/SaltyPretz3l/jenny/releases)** · **[Run from Source](#run-from-source)** · **[Release Notes](RELEASE_NOTES.md)**

<!-- HERO_SCREENSHOT_SLOT: After running `npm run demo:record`, commit `docs/media/hero-workbench.png` and embed it here. -->

---

## Why Jenny?

Most local LLM apps stop at a chat box. Most cloud coding agents hide what they are doing behind a subscription wall. Jenny is built as a complete, transparent desktop workstation for developers running models on their own hardware—solo or with a small team.

### 1. A real IDE and toolchains—wired directly to the agent

Chat sits on the same unified workbench as the Workspace IDE and Project Boards: Chats on the left, quiet turn timelines in the center, and one compact right-hand drawer. Inside the Workspace:

- **Real Language Servers (LSP):** hover, completion, go-to-definition, references, cross-file rename with undo, and Outline—discovered on your `PATH` or project (never silently downloaded). The agent queries the same language servers via the `lsp` tool, and every `edit_file` / `write_file` call feeds resulting diagnostics straight back to the model.
- **Built-in Debugger:** breakpoints (`F9`), stepping, call stack, variables, watches, and debug console across Node (built-in adapter), Python (`debugpy`), C/C++, and Rust (`lldb-dap` / `gdb`).
- **Build Targets, Environments & Dev Containers:** auto-detects CMake presets/File API, Cargo, npm workspaces, `pyproject`, justfiles, and `.vscode/tasks.json`; captures `.env`/venv/`vcvarsall` once after trust; opens `devcontainer.json` projects inside Docker.

<!-- DEMO_VIDEO_SLOT: demo-ide-toolchains.mp4
Upload `docs/media/demo-ide-toolchains.mp4` via GitHub drag-and-drop and paste the https://github.com/user-attachments/assets/... URL on its own line below.
-->
*Demo — Workspace IDE: LSP diagnostics, build targets, built-in debugger stepping, and Jenny fixing the bug from the docked chat with a docked approval card and diff.*

### 2. Zero-cloud multiplayer Teams & pooled GPUs

One Jenny hosts and up to **eight teammates** join from their own PC over a local or private network using a short pairing code or QR picture—no cloud servers, no SaaS accounts, no per-seat billing.

- **Pooled local GPUs:** teammates opt in to share their idle local models across the team; Jenny shows clearly which PC served each turn.
- **Multiplayer Project Chats:** plain `Enter` talks to teammates; `@Jenny`, Ask Jenny, or `Ctrl+Enter` brings Jenny into the room with a shared **Next up** queue, side-threads, and a shared **Project Brief & Decisions** brain.
- **Peer-reviewed safety:** configure **Second Eyes** (a second writer must approve edits), protected paths, Deny with guidance, `@Jenny` and daily briefs in channels, and a **Changes** tab with one-click pre-edit **Revert**. *(The host PC can read team data, and the UI states this plainly.)*

<!-- DEMO_VIDEO_SLOT: demo-team-collab.mp4
Upload `docs/media/demo-team-collab.mp4` via GitHub drag-and-drop and paste the https://github.com/user-attachments/assets/... URL on its own line below.
-->
*Demo — Multiplayer Team: human conversation beside `@Jenny` in a Project Chat, Second Eyes peer approval, Changes/Revert history, and pooled team GPUs.*

### 3. Human-in-the-loop control—even from your phone

Every tool call folds cleanly under one readable steps heading, and mutations stop at a docked approval card right above the composer showing the exact diff. Unanswered approvals wait for you **up to 7 days across restarts** instead of timing out.

- **Phone Remote Control (opt-in, off by default):** pair up to 5 phones with a single-use QR code or 8-character code over Tailscale, your own private HTTPS proxy, or home Wi-Fi.
- **Approve and steer from anywhere:** browse chats and Team rooms, send or steer active turns, attach photos or voice notes, switch models and safe run modes (`Ask`, `Plan`, `Plan Plus`), and answer live or parked approvals with digest verification.
- **Fail-closed authority:** chats, files, and keys never leave your PC. A paired phone can never create `Always allow` rules, enter `Auto`, start Computer Use, edit Settings, or see locked chats.

<!-- DEMO_VIDEO_SLOT: demo-remote-control.mp4
Upload `docs/media/demo-remote-control.mp4` via GitHub drag-and-drop and paste the https://github.com/user-attachments/assets/... URL on its own line below.
-->
*Demo — Phone Remote Control: approving a parked edit and steering an active turn from the mobile PWA while Desktop Jenny executes immediately.*

### 4. Visual feedback loop & co-authored Project Boards

- **Live App & Browser Use:** run your project's own app beside chat in the **Live** tab (`run_view_look`, `run_view_restart`), or let Jenny drive the built-in **Browser** panel with a visible gliding cursor and amber approval spotlight so you watch every step before approving. On Windows, opt-in **Computer Use** (`computer` tool) lets a local vision model operate desktop apps you explicitly grant—pausing immediately the moment you move your mouse or press a key.

<!-- DEMO_VIDEO_SLOT: demo-live-browser-loop.mp4
Upload `docs/media/demo-live-browser-loop.mp4` via GitHub drag-and-drop and paste the https://github.com/user-attachments/assets/... URL on its own line below.
-->
*Demo — Visual verification: Jenny inspects the live page with the gliding cursor and amber approval spotlight, edits the source file, and verifies the rendered change in place.*

- **Interactive Project Boards (`.canvas`):** map architecture, tasks, and notes on a visual canvas. Ask Jenny from the docked chat and she proposes new cards and arrows as ghost previews until you accept; **Tidy** organizes the layout automatically, and boards import/export standard **JSON Canvas (`.canvas`)** files.

<!-- DEMO_VIDEO_SLOT: demo-board-map.mp4
Upload `docs/media/demo-board-map.mp4` via GitHub drag-and-drop and paste the https://github.com/user-attachments/assets/... URL on its own line below.
-->
*Demo — Project Boards: Jenny proposes cards and connections as ghosts on the canvas, you accept, and Tidy lays out the graph.*

*Demo note: the showcase clips are recorded from the real desktop app running a scripted replay engine so they stay deterministic and reproducible; file edits, diffs, debugger runs, approvals, and board mutations are real. See [docs/media/README.md](docs/media/README.md) for how they are produced and re-recorded.*

---

## Built for local models first—works with cloud too

| Route | Inference | Conversation storage | Setup |
|---|---|---|---|
| **Local desktop (default)** | Ollama, managed `llama-server`, vLLM, Strata, or any OpenAI-compatible local/LAN endpoint | Desktop profile on your machine | Install or connect a local server; no account or API key required |
| **Optional cloud desktop** | Your own API keys (Anthropic Claude, OpenAI, custom), ChatGPT sign-in, or installed Codex CLI | Desktop profile; turn payloads go to the provider you choose | Configure under **Settings → Models → Cloud models** |
| **Zero-cloud Team host** | Shared local engines & pooled member GPUs (no cloud keys on host) | Dedicated host profile on your PC | Host from Jenny; teammates join by pairing code or QR |
| **Browser host (experimental)** | Your configured model endpoint | Dedicated host profile | Docker setup + owner login ([quick start](docs/operations/HOSTED_QUICKSTART.md)) |

Highlights built specifically for local hardware:

- **Release-day model support:** pull new GGUFs directly from Hugging Face in the Library, run managed `llama-server` with direct I/O for faster model switching, tune launch flags before first load, and scale context ceilings up to **1,048,576 tokens**.
- **Honest GPU & context visibility:** live title-bar Health Popover names which Windows processes hold VRAM on each GPU card, paired with single-path context compaction and a dedicated Context inspector.
- **Cloud cost discipline when you opt in:** Anthropic API support includes a 1-hour prompt cache, 200k compaction, estimated spend tracking, and running credit-left warnings.
- **Storage off your system drive:** move Jenny's profile (`JENNY_PROFILE_DIR`) and your model/engine library onto secondary drives.

---

## Also built in

- **`jenny` CLI & stdio MCP server:** run local-only print mode, interactive terminal sessions, or expose Jenny read-only over MCP (`jenny mcp serve`).
- **Skills & MCP servers:** extend Jenny cleanly with skill folders and MCP servers.
- **Optional Docker command sandbox:** isolate foreground commands offline in disposable workspace copies (desktop or team host).
- **Documents & multimodal input:** Workspace PDF and Word (`.docx`) reader/editor (optional PyMuPDF add-on for model PDF reading), vision with phone HDR/MPO JPEG support, and audio attachments for models that hear.
- **Personal touch & visual craft:** customizable agent name and personality, curated dark/light/XJ-9 palettes with optional background effects (Reactive Grid, Circuit Trace), Home calendar and reminders, and **19 interface languages** (including Arabic RTL).

---

## Install

### Windows (supported desktop platform)

Download **[Jenny-Setup-x64.exe](https://github.com/SaltyPretz3l/jenny/releases/latest/download/Jenny-Setup-x64.exe)** and run it. There are no installer wizard pages; it installs cleanly and adds a **Jenny** desktop shortcut.

> **SmartScreen notice:** Jenny is a free, MIT-licensed solo project and the Windows installer is not code-signed yet. If Windows shows *"Windows protected your PC"*, click **More info → Run anyway**. Every release publishes SHA-256 checksums in [RELEASE_NOTES.md](RELEASE_NOTES.md), and in-app updates verify SHA-512 metadata over HTTPS before you explicitly click install.

#### First launch

Choose a local model route—**Use Ollama on this computer** or **Connect an existing server** (Ollama, `llama-server`, vLLM, Strata, or OpenAI-compatible)—and pick a workspace folder whenever you're ready for file/shell tools (tools stay fail-closed until a project root is bound). You can re-run setup any time from **Settings → Profile, data & updates**.

<details>
<summary><strong>Linux (experimental x64 <code>.deb</code> &amp; AppImage)</strong></summary>

Jenny `1.12.1` publishes experimental **`Jenny-amd64.deb`** and **`Jenny-x86_64.AppImage`** packages on the [release page](https://github.com/SaltyPretz3l/jenny/releases/tag/v1.12.1), targeting Ubuntu 22.04+, Debian 12+, and glibc 2.35+ distributions. Native CI verifies packaged startup; bare-metal qualification remains ongoing.

```sh
# Debian / Ubuntu (.deb — recommended on Ubuntu 24.04 to keep Chromium sandbox on)
sudo apt install ./Jenny-amd64.deb
jenny

# AppImage (keep in a writable folder for self-updates)
chmod +x Jenny-x86_64.AppImage
./Jenny-x86_64.AppImage
```

Saved secrets require an unlocked Secret Service keyring (`gnome-keyring` or `KWallet`); local chat works without one.

</details>

<details>
<summary><strong>macOS Apple Silicon (experimental; untested on real hardware)</strong></summary>

CI builds **`Jenny-arm64.dmg`** and **`Jenny-arm64.zip`** for Apple Silicon on the [releases page](https://github.com/SaltyPretz3l/jenny/releases/tag/v1.12.1). They have not yet been installed or launched on real Mac hardware; [running from source](#run-from-source) remains the recommended path on macOS for now.

- Unsigned builds use macOS **System Settings → Privacy & Security → Open Anyway**.
- Auto-update stays disabled on unsigned macOS builds; download new DMGs manually from Releases.

</details>

<details>
<summary><strong>One-command packaged installers &amp; Docker hosting</strong></summary>

- **Packaged install scripts:** see [docs/BUILDING.md](docs/BUILDING.md#one-command-packaged-installation) for platform commands and qualification status.
- **Docker browser host (experimental):** run `bash docker-setup.sh` or `.\docker-setup.ps1` from a source checkout, then open `http://127.0.0.1:8080`. See [HOSTED_QUICKSTART.md](docs/operations/HOSTED_QUICKSTART.md) and [HOSTED_JENNY.md](docs/operations/HOSTED_JENNY.md).
- **Optional desktop command sandbox:** enable under **Settings → Tools** to run foreground commands offline inside disposable Docker workspace copies. See [DESKTOP_COMMAND_SANDBOX.md](docs/operations/DESKTOP_COMMAND_SANDBOX.md).

</details>

---

## Run from source

Use this route if you want to inspect or hack on Jenny, or run on macOS/Linux from source.

### Prerequisites

- **Node.js** `22.23.2+` (22.x LTS) or `24.19.0+` (24.x LTS), and `npm 10+`
- **Python** `3.11+`
- **A local model server** ([Ollama](https://ollama.com/), `llama-server`, vLLM, or any OpenAI-compatible server) — or use `--existing-server` if you already run one.

### Guided setup

```powershell
# Windows (PowerShell)
npm run setup
```

```sh
# macOS / Linux
bash ./setup.sh
```

Already running your own model server? Pass `--existing-server` (`npm run setup -- --existing-server`, `./setup.sh --existing-server`, or `./setup.ps1 -ExistingServer`) to install dependencies without touching Ollama or downloading a model. Useful flags: `--skip-model`, `--no-launch`, `--model <tag>`, `--yes` (`node scripts/setup/setup.js --help`).

The default guided-setup model is **Ornith 1.5 9B** (`hf.co/ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M`, ~5.6 GB, comfortable on a 12 GB GPU), with **Gemma 4 E4B** available in the picker for vision—and you can swap to any local model you prefer (such as larger MoE or 27B–35B coding models) straight from the Library.

<details>
<summary><strong>Manual setup, starting later, tests &amp; uninstalling</strong></summary>

**Manual setup:**

```powershell
# Windows (PowerShell)
npm install
py -3 -m venv .venv
.\.venv\Scripts\python -m pip install -e .
npm run dev
```

```sh
# macOS / Linux
npm install
python3 -m venv .venv
./.venv/bin/python -m pip install -e .
npm run dev
```

**Starting later:** On Windows, use the **Jenny (Dev)** desktop shortcut or `launch-jenny.cmd`, or run `npm run dev` on any OS (`npm run dev -- --existing-server` suppresses automatic Ollama startup).

**Running tests:**

```sh
npm run test:dist
```

**Removing Jenny:** Use **Settings → Profile, data & updates → Data & removal** in the app, or `npm run uninstall` from a source clone. You can create a verified encrypted or plain backup archive, remove only the app while keeping chats, or purge Jenny data without ever touching shared models or ordinary project files. See [UNINSTALL_AND_DATA_RECOVERY.md](docs/operations/UNINSTALL_AND_DATA_RECOVERY.md).

</details>

---

## Privacy and local-first guarantees

- **Zero telemetry and no analytics.** Crash reporting is opt-in and off by default.
- **Explicit network boundaries.** With a local model, inference and desktop conversation storage stay on your machine. **Settings → Offline → Force local** blocks cloud inference routes, Remote Control listeners, and push/webhook alerts.
- **No silent background updates.** Jenny checks GitHub for updates only when you click **Check for Updates** in Settings; download and restart are separate explicit actions.
- **OS-backed secret storage.** API keys, ChatGPT tokens, and Remote Control device credentials live in Electron `safeStorage` (never plaintext config or environment variables). Conversation files are local JSON—protect your profile with OS disk encryption and use encrypted archives when exporting sensitive data.

---

## What's new in 1.12.1

- **Images, scanned PDFs and dictation in the installers (`1.12.1`):** the public installers now carry the media add-on, so a downloaded Jenny takes image attachments, video as stills, scanned-PDF OCR and voice dictation.
- **Faster start, data and video (`1.12.0`):** chats and Settings ready in about a second and a half while the model loads, a first-run sheet that picks where replies come from, SQL queries over large CSV/Parquet/JSON-lines files, video sent as stills, per-chat Git worktrees, redone question cards, a Changed settings page, and credentials and key files kept out of the model's reach.
- **Multiplayer Team collaboration (`1.11.2`):** Project Chats with human messaging + `@Jenny`, side-threads, shared Next-up queue, Project Brief & Decisions, Second Eyes peer approval, Changes/Revert history, daily channel briefs, folder import, and QR/pairing-code LAN join.
- **Real Workspace toolchains (`1.11.2`):** project environments, CMake/Cargo/npm/pyproject build targets, editor + agent Language Servers (LSP), built-in Debugger, and Dev Containers.
- **Phone Remote Control (`1.11.2`):** opt-in QR-paired mobile PWA over Tailscale, private HTTPS, or home Wi-Fi with strict fail-closed authority.
- **Context, reliability & security (`1.11.2`–`1.11.3`):** rebuilt single-path compaction, 7-day durable approvals across restarts, release-day Hugging Face models + direct I/O `llama-server`, phone MPO HDR JPEG vision support, large-turn stall fixes, and dependency security updates clearing open alerts.

Full history and SHA-256 download manifests live in [RELEASE_NOTES.md](RELEASE_NOTES.md).

---

## Honest expectations & architecture

- **Local model reality:** Jenny is designed to get strong, disciplined work out of local 9B–35B models, but output quality still depends on your chosen model and hardware. Review diffs and commands before relying on them, and do not leave `Auto` mode running unattended.
- **How it's built:** Two processes over stdio JSON-RPC ([`sidecar/protocol.py`](sidecar/protocol.py))—an **Electron** desktop shell (`main.js`, `preload.js`, `services/`, `renderer/`) owning UI, persistence, `safeStorage`, and approvals; an in-repo **Python sidecar** (`sidecar/`) owning engine routing, prompt assembly, tool execution, and MCP; plus small native **Rust** helpers under `native/` for confined file access, toolchains, computer use, and team transport bridging.
- **Project status:** Jenny is an independent, free hobby project maintained by one person. Bug reports and feedback from real daily use are hugely appreciated and directly shape `2.0`. Development happens in a private repository and syncs to this public repo; accepted PRs are credited cleanly. See [CONTRIBUTING.md](CONTRIBUTING.md), [FAQ](docs/support/FAQ.md), [Troubleshooting](docs/support/TROUBLESHOOTING.md), and [SECURITY.md](SECURITY.md).

### Source version 1.12.1

Downloadable installers are published separately on the [releases page](https://github.com/SaltyPretz3l/jenny/releases); a source version alone does not guarantee matching installers have been cut.

## License

MIT License — see [LICENSE](LICENSE) and third-party attributions in [NOTICE](NOTICE).
