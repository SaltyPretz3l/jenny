---
kind: guide
last_reviewed: 2026-12-14
---

# Installing Jenny

## Windows (supported desktop platform)

Download **[Jenny-Setup-x64.exe](https://github.com/SaltyPretz3l/jenny/releases/latest/download/Jenny-Setup-x64.exe)** and run it. There are no installer wizard pages; it installs cleanly and adds a **Jenny** desktop shortcut.

> The Windows installer is unsigned, so Windows may show a SmartScreen warning. You can compare the downloaded file with the SHA-256 checksums in the [release notes](../../RELEASE_NOTES.md).

### First launch

Choose a local model route—**Use Ollama on this computer** or **Connect an existing server** (Ollama, `llama-server`, vLLM, Strata, or OpenAI-compatible)—and pick a workspace folder whenever you're ready for file/shell tools (tools stay fail-closed until a project root is bound). You can re-run setup any time from **Settings → Readiness → Setup** (**Open setup** / **Resume setup**).

<details>
<summary><strong>Linux (experimental x64 <code>.deb</code> &amp; AppImage)</strong></summary>

Jenny publishes experimental **`Jenny-amd64.deb`** and **`Jenny-x86_64.AppImage`** packages on the [release page](https://github.com/SaltyPretz3l/jenny/releases/latest), targeting Ubuntu 22.04+, Debian 12+, and glibc 2.35+ distributions. Native CI verifies packaged startup; bare-metal qualification remains ongoing.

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

CI builds **`Jenny-arm64.dmg`** and **`Jenny-arm64.zip`** for Apple Silicon on the [releases page](https://github.com/SaltyPretz3l/jenny/releases/latest). They have not yet been installed or launched on real Mac hardware; [running from source](#run-from-source) remains the recommended path on macOS for now.

- Unsigned builds use macOS **System Settings → Privacy & Security → Open Anyway**.
- Auto-update stays disabled on unsigned macOS builds; download new DMGs manually from Releases.

</details>

<details>
<summary><strong>One-command packaged installers &amp; Docker hosting</strong></summary>

- **Packaged install scripts:** see [docs/BUILDING.md](../BUILDING.md#one-command-packaged-installation) for platform commands and qualification status.
- **Docker browser host (experimental):** run `bash docker-setup.sh` or `.\docker-setup.ps1` from a source checkout, then open `http://127.0.0.1:8080`. See [HOSTED_QUICKSTART.md](../operations/HOSTED_QUICKSTART.md) and [HOSTED_JENNY.md](../operations/HOSTED_JENNY.md).
- **Optional desktop command sandbox:** enable under **Settings → Tools** to run foreground commands offline inside disposable Docker workspace copies. See [DESKTOP_COMMAND_SANDBOX.md](../operations/DESKTOP_COMMAND_SANDBOX.md).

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

**Removing Jenny:** Use **Settings → System → Data & privacy → Remove Jenny** in the app, or `npm run uninstall` from a source clone. You can create a verified encrypted or plain backup archive, remove only the app while keeping chats, or purge Jenny data without ever touching shared models or ordinary project files. See [UNINSTALL_AND_DATA_RECOVERY.md](../operations/UNINSTALL_AND_DATA_RECOVERY.md).

</details>
