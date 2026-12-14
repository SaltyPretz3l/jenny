---
kind: operations-doc
last_reviewed: 2026-12-09
---

# Demo clips & media workflow

Short showcase clips and a hero screenshot of Desktop Jenny for the public README (`scripts/packaging/README.dist.md`), Reddit promo edits, and release notes. They are recorded by the owner-run clip recorder (`scripts/demo/`), never by CI or autonomous agents (it launches a real Electron window).

## Current `1.11.3` showcase lineup

| Output basename | Scene id | What it shows |
|---|---|---|
| `demo-ide-toolchains` | `ide-toolchains` | Workspace IDE on the `1.11.3` workbench: Monaco with LSP diagnostics and Git gutter, build target picker, built-in Node debugger session, docked chat asking for a fix, the new docked approval card above the composer, structured diff, and edit completion. |
| `demo-team-collab` | `team-collab` | Zero-cloud multiplayer Team: a live loopback Team host with human teammate messages beside `@Jenny` in a Project Chat, Second Eyes peer-review policy, Changes/Revert visibility, and pooled GPU status. |
| `demo-remote-control` | `remote-control` | Split-frame Desktop + paired Phone Remote Control PWA (`build/remote/`): mobile viewport browsing the live chat, approving a docked/parked edit with bound digest, and Desktop Jenny completing the turn immediately. |
| `demo-live-browser-loop` | `live-browser-loop` | Local web app served from the demo fixture inside the built-in Browser/Live panel: Jenny inspects the live page with the gliding cursor and amber approval spotlight, applies an approved edit, and verifies the live change. |
| `demo-board-map` | `board-map` | Refreshed `1.11.3` Project Board: seeded architecture map, Jenny proposing new cards and arrows as ghosts from the docked chat, accept, Tidy layout, and `.canvas` export cue. |
| `hero-workbench.png` | captured via `--hero` / `ide-toolchains` | High-resolution still frame of the `1.11.3` unified workbench for the top of the public README. |

## Native GitHub MP4 workflow (recommended for public README)

GitHub READMEs render native HTML5 `<video>` players whenever you paste a GitHub-uploaded `.mp4` URL on its own line—delivering crisp 1080p playback with zero 256-color GIF dithering and zero git bloat.

1. Record and encode the 5 MP4 clips (and `docs/media/hero-workbench.png`):

```bash
npm run demo:record
npm run demo:encode -- --mp4-only
```

2. Open any draft issue or PR comment on `SaltyPretz3l/jenny` (no need to submit it), drag-and-drop each `docs/media/demo-*.mp4` file in, and copy the resulting `https://github.com/user-attachments/assets/...` URLs.
3. Replace each `<!-- DEMO_VIDEO_SLOT: demo-<name>.mp4 ... -->` comment in `scripts/packaging/README.dist.md` with its pasted URL on its own line, and uncomment the `docs/media/hero-workbench.png` image line.
4. Once the new MP4 URLs are live, remove the legacy `1.8.7` GIF/MP4 files (`demo-streaming-tools.*`, `demo-assistant-edit.*`, `demo-calendar-week.*`, `demo-ide-tour.*`, `demo-palette-reel.*`) from `docs/media/`.

## Clean raw B-roll export (for the 30s sizzle reel editor)

Pass `--clean` to suppress demo caption chips and cursor overlays during recording, and pass `--sizzle` to `demo:encode` to emit high-bitrate 30 fps H.264 MP4s (`-crf 17`, no fade-in/out baked in) under `artifacts/demo/sizzle/` so you can drop crisp footage straight into your video editor with your own transitions, typography, and music:

```bash
npm run demo:record -- --clean
npm run demo:encode -- --sizzle
```

Pass specific scene ids to record or encode a subset, e.g.:

```bash
npm run demo:record -- ide-toolchains board-map
npm run demo:encode -- --mp4-only demo-ide-toolchains demo-board-map
```

## Honesty note

The scripted showcase clips run the real app (real renderer, real tool loop, real Monaco IDE, real debugger, real loopback Team/Remote Control servers, real file edits, real board mutations), while the chat model behind scripted turns is the sidecar's deterministic `replay` engine so every clip stays reproducible across releases. The sample project (`ledger-cli`) is materialized from `scripts/demo/demo-fixture.js` into a neutral throwaway directory (`%PUBLIC%\ledger-cli-<suffix>` on Windows, or OS temp elsewhere).

The demo presentation layer (`scripts/demo/demo-presentation.js`) is injected only during recording (never part of the shipped app): visible cursor and click pulse, optional caption chips (omitted under `--clean`), hidden replay-only health pill, representative GPU/VRAM telemetry figures in `#metricList`, and the composer model pill relabelled to `qwen4 · 35b-a3b` (matching the local coding tier highlighted in launch material). Nothing else in frame is altered. Real-GPU live footage (with real title-bar VRAM readouts and live tokens/sec) is recorded separately for Reddit/launch posts.

## Prerequisites for regenerating (owner-run)

- `npm install` completed (`playwright-core` installed) and `npm run build:remote-pwa` built (for `remote-control`).
- `ffmpeg` and `ffprobe` on `PATH`.
- Leave the maximized Jenny window unobstructed while `demo:record` runs (`demo:encode` rejects frozen/occluded captures).

## Provenance

| Clip | Target release | Status |
|---|---|---|
| `demo-ide-toolchains` | `1.11.3` | Scene & replay script updated; awaiting owner `npm run demo:record` run |
| `demo-team-collab` | `1.11.3` | Scene & loopback team harness added; awaiting owner `npm run demo:record` run |
| `demo-remote-control` | `1.11.3` | Scene & split-frame phone harness added; awaiting owner `npm run demo:record` run |
| `demo-live-browser-loop` | `1.11.3` | Scene & local web fixture added; awaiting owner `npm run demo:record` run |
| `demo-board-map` | `1.11.3` | Refreshed for `1.11.3` workbench; awaiting owner `npm run demo:record` run |
| `hero-workbench.png` | `1.11.3` | Captured automatically on `ide-toolchains` recording |
